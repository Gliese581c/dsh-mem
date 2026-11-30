/** Provision the optional embedded runtime: locate, download, verify and unpack relocatable Python + Chroma. */
import { createHash } from 'node:crypto';
import { chmodSync, createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
const DEFAULT_MANIFEST_URL = 'https://github.com/Gliese581c/dsh-mem/releases/latest/download/runtime-manifest.json';
const MANIFEST_TIMEOUT_MS = 30_000; // a small JSON file; a hung metadata fetch must not block forever
const DOWNLOAD_TIMEOUT_MS = 600_000; // 10 min: large runtime over a slow link should fail, not hang
const HEADER_SIZE = 512;
const MAX_METADATA_BYTES = 1_048_576; // a PAX or GNU longname record is a path, so a megabyte is abuse
export function createEmbeddedRuntimeManager(options) {
    const platformKey = `${process.platform}-${process.arch}`;
    const dataDir = resolve(options.dataDir);
    const runtimeDir = join(dataDir, 'runtime');
    const modelsDir = join(dataDir, 'models');
    const chromaDir = join(dataDir, 'chroma');
    const lockPath = join(dataDir, 'runtime.lock.json');
    const tmpDir = join(dataDir, 'tmp');
    const manifestUrl = options.manifestUrl ?? DEFAULT_MANIFEST_URL;
    const configuredPython = typeof options.pythonPath === 'string' && options.pythonPath !== '' ? resolve(options.pythonPath) : undefined;
    const bridgeFallback = resolve(options.bridgeFallbackPath);
    let state = 'unprepared';
    let runtimeVersion;
    let error;
    let ready = null;
    let pending = null;
    function ensureDirs() {
        mkdirSync(modelsDir, { recursive: true });
        mkdirSync(chromaDir, { recursive: true });
    }
    function makeReady(python, bridge) {
        ensureDirs();
        // CI archives ship a pre-baked embedding cache next to the runtime; otherwise models/ doubles as the cache.
        const bakedCache = join(runtimeDir, 'chroma-cache');
        const chromaCacheDir = isDirectory(bakedCache) ? bakedCache : modelsDir;
        mkdirSync(chromaCacheDir, { recursive: true });
        return { python, bridge, chromaDir, modelsDir, chromaCacheDir };
    }
    function adoptReady(python, bridge, version) {
        ready = makeReady(python, bridge);
        runtimeVersion = version;
        return ready;
    }
    // An old runtime may still serve while a new one downloads, so reads never mask the busy state.
    function settle(adopted) {
        if (state !== 'downloading' && state !== 'extracting') {
            state = 'ready';
            error = undefined;
        }
        return adopted;
    }
    function forceReady(python, bridge, version) {
        const adopted = adoptReady(python, bridge, version);
        state = 'ready';
        error = undefined;
        return adopted;
    }
    function resolveReady() {
        if (configuredPython !== undefined) {
            if (!isFile(configuredPython)) {
                ready = null;
                if (state === 'ready')
                    state = 'unprepared';
                return null;
            }
            return settle(adoptReady(configuredPython, bridgeFallback, runtimeVersion));
        }
        if (ready !== null && isFile(ready.python) && isFile(ready.bridge))
            return ready;
        if (ready !== null) {
            ready = null;
            if (state === 'ready')
                state = 'unprepared';
        }
        const lock = readLock();
        if (lock !== null && isFile(lock.python) && isFile(lock.bridge)) {
            return settle(adoptReady(lock.python, lock.bridge, lock.runtimeVersion));
        }
        return null;
    }
    function status() {
        resolveReady();
        return {
            state,
            ...(runtimeVersion !== undefined ? { runtimeVersion } : {}),
            ...(error !== undefined ? { error } : {}),
            platformKey,
        };
    }
    function prepare(expectedVersion) {
        if (pending !== null)
            return pending;
        pending = runPrepare(expectedVersion).finally(() => {
            pending = null;
        });
        return pending;
    }
    async function runPrepare(expectedVersion) {
        error = undefined;
        try {
            if (configuredPython !== undefined) {
                if (!isFile(configuredPython))
                    throw new Error(`configured pythonPath not found: ${configuredPython}`);
                if (!isFile(bridgeFallback))
                    throw new Error(`chroma_bridge.py not found: ${bridgeFallback}`);
                return forceReady(configuredPython, bridgeFallback, runtimeVersion);
            }
            const lock = readLock();
            if (lock !== null &&
                isFile(lock.python) &&
                isFile(lock.bridge) &&
                (expectedVersion === undefined || lock.runtimeVersion === expectedVersion)) {
                return forceReady(lock.python, lock.bridge, lock.runtimeVersion);
            }
            const manifest = await fetchManifest();
            if (expectedVersion !== undefined && manifest.runtimeVersion !== expectedVersion) {
                throw new Error(`runtime ${manifest.runtimeVersion} does not match expected ${expectedVersion}`);
            }
            const asset = manifest.assets[platformKey];
            if (asset === undefined)
                throw new Error(`no runtime asset for ${platformKey}`);
            validateAsset(asset);
            mkdirSync(tmpDir, { recursive: true });
            const archive = join(tmpDir, `runtime-${Date.now()}-${process.pid}.tar.gz`);
            let extractDir;
            try {
                state = 'downloading';
                await download(asset, archive);
                state = 'extracting';
                extractDir = join(tmpDir, `extract-${Date.now()}-${process.pid}`);
                mkdirSync(extractDir, { recursive: true });
                await extractTarGzStream(archive, extractDir);
                const extractedPython = containedPath(extractDir, asset.python);
                if (!isFile(extractedPython))
                    throw new Error(`runtime archive has no python at ${asset.python}`);
                const extractedBridge = join(extractDir, 'chroma_bridge.py');
                if (!isFile(extractedBridge))
                    throw new Error('runtime archive has no chroma_bridge.py');
                const relativePython = relative(extractDir, extractedPython);
                swapRuntime(extractDir);
                extractDir = undefined;
                const finalPython = resolve(runtimeDir, relativePython);
                const finalBridge = join(runtimeDir, 'chroma_bridge.py');
                if (!isFile(finalPython) || !isFile(finalBridge))
                    throw new Error('runtime swap lost files');
                writeLock({
                    runtimeVersion: manifest.runtimeVersion,
                    python: finalPython,
                    bridge: finalBridge,
                    sha256: asset.sha256,
                    preparedAt: Date.now(),
                });
                return forceReady(finalPython, finalBridge, manifest.runtimeVersion);
            }
            finally {
                rmSync(archive, { force: true });
                if (extractDir !== undefined)
                    rmSync(extractDir, { recursive: true, force: true });
                rmSync(tmpDir, { recursive: true, force: true });
            }
        }
        catch (caught) {
            state = 'error';
            error = caught instanceof Error ? caught.message : String(caught);
            throw caught instanceof Error ? caught : new Error(error);
        }
    }
    function readLock() {
        try {
            const parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
            if (typeof parsed.runtimeVersion !== 'string' ||
                typeof parsed.python !== 'string' ||
                typeof parsed.bridge !== 'string' ||
                typeof parsed.sha256 !== 'string' ||
                typeof parsed.preparedAt !== 'number') {
                return null;
            }
            return parsed;
        }
        catch {
            return null;
        }
    }
    function writeLock(lock) {
        mkdirSync(dataDir, { recursive: true });
        const tmp = `${lockPath}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(lock, null, 2)}\n`);
        renameSync(tmp, lockPath);
    }
    /** Mirror first when the user configured one: waiting out a direct timeout is exactly what the mirror avoids. */
    function candidateUrls(original) {
        const mirror = options.mirrorUrl?.trim();
        if (mirror === undefined || mirror === '')
            return [original];
        // Release proxies only rewrite GitHub URLs, so anything else goes direct.
        if (!/^https?:\/\/(?:[^/]+\.)?github(?:usercontent)?\.com\//i.test(original))
            return [original];
        const proxied = mirror.includes('{url}')
            ? mirror.replace('{url}', original)
            : `${mirror.replace(/\/+$/, '')}/${original}`;
        return proxied === original ? [original] : [proxied, original];
    }
    async function fetchManifest() {
        const failures = [];
        for (const url of candidateUrls(manifestUrl)) {
            try {
                const response = await fetch(url, { signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) });
                if (!response.ok)
                    throw new Error(`HTTP ${response.status}`);
                const parsed = (await response.json());
                if (typeof parsed.runtimeVersion !== 'string' || parsed.assets === null || typeof parsed.assets !== 'object') {
                    throw new Error('runtime manifest is malformed');
                }
                return parsed;
            }
            catch (caught) {
                failures.push(`${url}: ${describeError(caught)}`);
            }
        }
        throw new Error(`runtime manifest fetch failed (${failures.join('; ')})`);
    }
    async function download(asset, target) {
        // Resolve against the configured manifest URL, not a mirror, so the release path stays canonical.
        const absolute = new URL(asset.url, manifestUrl).toString();
        const failures = [];
        for (const url of candidateUrls(absolute)) {
            try {
                await downloadArchive(url, asset, target);
                return;
            }
            catch (caught) {
                failures.push(`${url}: ${describeError(caught)}`);
            }
        }
        throw new Error(`runtime download failed (${failures.join('; ')})`);
    }
    async function downloadArchive(url, asset, target) {
        const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
        if (!response.ok || response.body === null)
            throw new Error(`HTTP ${response.status}`);
        // 'w' truncates whatever an earlier candidate left; runPrepare's finally removes the file either way.
        const handle = await open(target, 'w');
        const hash = createHash('sha256');
        let size = 0;
        try {
            const reader = response.body.getReader();
            for (;;) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                if (value === undefined)
                    continue;
                hash.update(value);
                size += value.byteLength;
                await handle.write(value);
            }
        }
        finally {
            await handle.close();
        }
        if (asset.size !== undefined && size !== asset.size) {
            throw new Error(`runtime size mismatch: expected ${asset.size}, got ${size}`);
        }
        const digest = hash.digest('hex');
        if (digest !== asset.sha256.toLowerCase()) {
            throw new Error(`runtime sha256 mismatch: expected ${asset.sha256}, got ${digest}`);
        }
    }
    function swapRuntime(from) {
        const old = join(dataDir, 'runtime.old');
        rmSync(old, { recursive: true, force: true });
        const hadOld = existsSync(runtimeDir);
        if (hadOld)
            renameSync(runtimeDir, old);
        try {
            renameSync(from, runtimeDir);
        }
        catch (caught) {
            if (hadOld)
                renameSync(old, runtimeDir);
            throw caught;
        }
        rmSync(old, { recursive: true, force: true });
    }
    return {
        hfEndpoint: options.hfEndpoint,
        status,
        resolveReady,
        prepare,
    };
}
function validateAsset(asset) {
    if (typeof asset.url !== 'string' ||
        asset.url === '' ||
        typeof asset.sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/i.test(asset.sha256) ||
        typeof asset.python !== 'string' ||
        asset.python === '') {
        throw new Error('runtime manifest asset is malformed');
    }
}
function isFile(path) {
    try {
        return statSync(path).isFile();
    }
    catch {
        return false;
    }
}
function isDirectory(path) {
    try {
        return statSync(path).isDirectory();
    }
    catch {
        return false;
    }
}
/** Resolve an archive path below `root`, rejecting absolute paths and every `..` escape. */
function containedPath(root, name) {
    if (name === '' || name.includes('\0'))
        throw new Error('unsafe tar path: empty');
    const normalized = name.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
        throw new Error(`absolute tar path rejected: ${name}`);
    }
    const segments = normalized.split('/').filter((segment) => segment !== '' && segment !== '.');
    if (segments.length === 0 || segments.includes('..')) {
        throw new Error(`escaping tar path rejected: ${name}`);
    }
    const target = resolve(root, ...segments);
    const rel = relative(root, target);
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error(`tar path escapes the runtime: ${name}`);
    }
    return target;
}
/** Symlink targets may be `..`-relative but must still resolve inside the runtime. */
function containedLink(root, target, link) {
    if (link === '' || link.includes('\0'))
        throw new Error('unsafe symlink target');
    const normalized = link.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
        throw new Error(`absolute symlink rejected: ${link}`);
    }
    const resolved = resolve(dirname(target), normalized);
    const rel = relative(root, resolved);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error(`symlink escapes the runtime: ${link}`);
    }
    return normalized;
}
function headerField(header, offset, length) {
    const end = header.indexOf(0, offset);
    const stop = end === -1 || end > offset + length ? offset + length : end;
    return header.toString('utf8', offset, stop);
}
function headerNumber(header, offset, length) {
    const text = headerField(header, offset, length).trim();
    const value = text === '' ? 0 : Number.parseInt(text, 8);
    if (!Number.isFinite(value) || value < 0)
        throw new Error(`invalid tar number: ${text}`);
    return value;
}
function headerName(header) {
    const name = headerField(header, 0, 100);
    const prefix = headerField(header, 345, 155);
    return prefix === '' ? name : `${prefix}/${name}`;
}
function parsePax(data) {
    const fields = {};
    let offset = 0;
    while (offset < data.length) {
        const space = data.indexOf(0x20, offset);
        if (space < 0)
            break;
        const length = Number(data.toString('utf8', offset, space));
        if (!Number.isInteger(length) || length <= 0 || offset + length > data.length)
            break;
        const record = data.toString('utf8', offset, offset + length);
        const eq = record.indexOf('=', space - offset + 1);
        if (eq > 0)
            fields[record.slice(space - offset + 1, eq).trim()] = record.slice(eq + 1).replace(/\n$/, '');
        offset += length;
    }
    return fields;
}
/**
 * Pulls gunzip chunks on demand and never concatenates them, so a 350 MB tar no longer needs to fit in RAM.
 * Only headers, metadata records and alignment bytes are buffered here; file bodies stream straight to disk.
 */
class TarReader {
    chunks;
    chunk = Buffer.alloc(0);
    offset = 0;
    constructor(source) {
        this.chunks = source[Symbol.asyncIterator]();
    }
    /** Bytes available right now, waiting for a chunk when the current one is drained; empty at archive end. */
    async peek() {
        while (this.offset >= this.chunk.length) {
            const step = await this.chunks.next();
            if (step.done === true) {
                this.chunk = Buffer.alloc(0);
                this.offset = 0;
                return this.chunk;
            }
            this.chunk = Buffer.isBuffer(step.value) ? step.value : Buffer.from(step.value);
            this.offset = 0;
        }
        return this.chunk.subarray(this.offset);
    }
    /** Exactly `count` bytes, or null when the archive ends on a block boundary. */
    async read(count) {
        if (count === 0)
            return Buffer.alloc(0);
        const head = await this.peek();
        if (head.length === 0)
            return null;
        if (head.length >= count) {
            this.offset += count;
            return head.subarray(0, count);
        }
        const out = Buffer.allocUnsafe(count);
        head.copy(out);
        this.offset += head.length;
        let filled = head.length;
        while (filled < count) {
            const next = await this.peek();
            if (next.length === 0)
                throw new Error('truncated tar archive');
            const take = Math.min(count - filled, next.length);
            next.copy(out, filled, 0, take);
            this.offset += take;
            filled += take;
        }
        return out;
    }
    /** Up to `count` bytes, short at a chunk boundary; empty only at archive end. */
    async readSome(count) {
        const head = await this.peek();
        if (head.length === 0)
            return head;
        const take = Math.min(count, head.length);
        this.offset += take;
        return take === head.length ? head : head.subarray(0, take);
    }
    async skip(count) {
        let remaining = count;
        while (remaining > 0) {
            const head = await this.peek();
            if (head.length === 0)
                throw new Error('truncated tar archive');
            const take = Math.min(remaining, head.length);
            this.offset += take;
            remaining -= take;
        }
    }
}
/**
 * POSIX ustar reader with GNU longname and PAX support. Site-packages paths routinely exceed the
 * 100-byte name field, so dropping PAX would silently truncate chromadb into the wrong directory.
 */
async function extractTarGzStream(archive, dest) {
    // pipeline closes both streams (and their fds) before returning, so the caller can delete the archive on Windows.
    await pipeline(createReadStream(archive), createGunzip(), async (source) => {
        await extractEntries(new TarReader(source), dest);
    });
}
async function extractEntries(reader, dest) {
    let pendingName;
    let pendingLink;
    let nextPax = {};
    let globalPax = {};
    for (;;) {
        const header = await reader.read(HEADER_SIZE);
        if (header === null || header.every((byte) => byte === 0))
            break;
        const type = header.toString('latin1', 156, 157);
        const baseSize = headerNumber(header, 124, 12);
        if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
            if (baseSize > MAX_METADATA_BYTES)
                throw new Error(`tar metadata entry too large: ${baseSize}`);
            const data = await reader.read(baseSize);
            if (data === null)
                throw new Error('truncated tar metadata entry');
            await reader.skip(Math.ceil(baseSize / HEADER_SIZE) * HEADER_SIZE - baseSize);
            if (type === 'x')
                nextPax = parsePax(data);
            else if (type === 'g')
                globalPax = parsePax(data);
            else if (type === 'L')
                pendingName = data.toString('utf8').replace(/\0+$/, '');
            else
                pendingLink = data.toString('utf8').replace(/\0+$/, '');
            continue;
        }
        const pax = { ...globalPax, ...nextPax };
        nextPax = {};
        const size = pax.size !== undefined ? Number(pax.size) : baseSize;
        if (!Number.isInteger(size) || size < 0)
            throw new Error(`invalid tar entry size: ${pax.size}`);
        const block = Math.ceil(size / HEADER_SIZE) * HEADER_SIZE;
        const name = pendingName ?? pax.path ?? headerName(header);
        pendingName = undefined;
        const link = pendingLink ?? pax.linkpath ?? headerField(header, 157, 100);
        pendingLink = undefined;
        if (type === '5') {
            mkdirSync(containedPath(dest, name), { recursive: true });
            await reader.skip(block);
        }
        else if (type === '0' || type === '') {
            const target = containedPath(dest, name);
            mkdirSync(dirname(target), { recursive: true });
            const handle = await open(target, 'w');
            try {
                let remaining = size;
                while (remaining > 0) {
                    const chunk = await reader.readSome(remaining);
                    if (chunk.length === 0)
                        throw new Error('truncated tar entry');
                    await handle.write(chunk);
                    remaining -= chunk.length;
                }
            }
            finally {
                await handle.close();
            }
            const mode = headerNumber(header, 100, 8) & 0o777;
            if (mode !== 0)
                chmodSync(target, mode);
            await reader.skip(block - size);
        }
        else if (type === '2') {
            const target = containedPath(dest, name);
            const relativeLink = containedLink(dest, target, link);
            mkdirSync(dirname(target), { recursive: true });
            symlinkSync(relativeLink, target);
            await reader.skip(block);
        }
        else {
            throw new Error(`unsupported tar entry type: ${type === '' ? '(empty)' : type}`);
        }
    }
}
function describeError(caught) {
    return caught instanceof Error ? caught.message : String(caught);
}
