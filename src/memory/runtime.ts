/** Provision the optional embedded runtime: locate, download, verify and unpack relocatable Python + Chroma. */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

const DEFAULT_MANIFEST_URL = 'https://github.com/Gliese581c/dsh-mem/releases/latest/download/runtime-manifest.json';
const MANIFEST_TIMEOUT_MS = 30_000; // a small JSON file; a hung metadata fetch must not block forever
const DOWNLOAD_TIMEOUT_MS = 600_000; // 10 min: large runtime over a slow link should fail, not hang
const HEADER_SIZE = 512;

export type RuntimeState = 'unprepared' | 'downloading' | 'extracting' | 'ready' | 'error';

export interface RuntimeStatus {
  state: RuntimeState;
  runtimeVersion?: string;
  error?: string;
  platformKey: string;
}

/** Absolute paths the bridge subprocess needs once provisioning finished. */
export interface EmbeddedRuntimeReady {
  python: string;
  bridge: string;
  chromaDir: string;
  modelsDir: string;
}

export interface EmbeddedRuntimeManager {
  /** Model mirror forwarded to the bridge, so runtime config and spawn env stay one setting. */
  readonly hfEndpoint?: string;
  status(): RuntimeStatus;
  resolveReady(): EmbeddedRuntimeReady | null;
  prepare(expectedVersion?: string): Promise<EmbeddedRuntimeReady>;
}

export interface EmbeddedRuntimeOptions {
  dataDir: string;
  manifestUrl?: string;
  pythonPath?: string;
  bridgeFallbackPath: string;
  hfEndpoint?: string;
}

interface RuntimeAsset {
  url: string;
  sha256: string;
  size?: number;
  python: string;
}

interface RuntimeManifest {
  runtimeVersion: string;
  assets: Record<string, RuntimeAsset>;
}

interface RuntimeLock {
  runtimeVersion: string;
  python: string;
  bridge: string;
  sha256: string;
  preparedAt: number;
}

export function createEmbeddedRuntimeManager(options: EmbeddedRuntimeOptions): EmbeddedRuntimeManager {
  const platformKey = `${process.platform}-${process.arch}`;
  const dataDir = resolve(options.dataDir);
  const runtimeDir = join(dataDir, 'runtime');
  const modelsDir = join(dataDir, 'models');
  const chromaDir = join(dataDir, 'chroma');
  const lockPath = join(dataDir, 'runtime.lock.json');
  const tmpDir = join(dataDir, 'tmp');
  const manifestUrl = options.manifestUrl ?? DEFAULT_MANIFEST_URL;
  const configuredPython =
    typeof options.pythonPath === 'string' && options.pythonPath !== '' ? resolve(options.pythonPath) : undefined;
  const bridgeFallback = resolve(options.bridgeFallbackPath);

  let state: RuntimeState = 'unprepared';
  let runtimeVersion: string | undefined;
  let error: string | undefined;
  let ready: EmbeddedRuntimeReady | null = null;
  let pending: Promise<EmbeddedRuntimeReady> | null = null;

  function ensureDirs(): void {
    mkdirSync(modelsDir, { recursive: true });
    mkdirSync(chromaDir, { recursive: true });
  }

  function makeReady(python: string, bridge: string): EmbeddedRuntimeReady {
    ensureDirs();
    return { python, bridge, chromaDir, modelsDir };
  }

  function adoptReady(python: string, bridge: string, version: string | undefined): EmbeddedRuntimeReady {
    ready = makeReady(python, bridge);
    runtimeVersion = version;
    return ready;
  }

  // An old runtime may still serve while a new one downloads, so reads never mask the busy state.
  function settle(adopted: EmbeddedRuntimeReady): EmbeddedRuntimeReady {
    if (state !== 'downloading' && state !== 'extracting') {
      state = 'ready';
      error = undefined;
    }
    return adopted;
  }

  function forceReady(python: string, bridge: string, version: string | undefined): EmbeddedRuntimeReady {
    const adopted = adoptReady(python, bridge, version);
    state = 'ready';
    error = undefined;
    return adopted;
  }

  function resolveReady(): EmbeddedRuntimeReady | null {
    if (configuredPython !== undefined) {
      if (!isFile(configuredPython)) {
        ready = null;
        if (state === 'ready') state = 'unprepared';
        return null;
      }
      return settle(adoptReady(configuredPython, bridgeFallback, runtimeVersion));
    }
    if (ready !== null && isFile(ready.python) && isFile(ready.bridge)) return ready;
    if (ready !== null) {
      ready = null;
      if (state === 'ready') state = 'unprepared';
    }
    const lock = readLock();
    if (lock !== null && isFile(lock.python) && isFile(lock.bridge)) {
      return settle(adoptReady(lock.python, lock.bridge, lock.runtimeVersion));
    }
    return null;
  }

  function status(): RuntimeStatus {
    resolveReady();
    return {
      state,
      ...(runtimeVersion !== undefined ? { runtimeVersion } : {}),
      ...(error !== undefined ? { error } : {}),
      platformKey,
    };
  }

  function prepare(expectedVersion?: string): Promise<EmbeddedRuntimeReady> {
    if (pending !== null) return pending;
    pending = runPrepare(expectedVersion).finally(() => {
      pending = null;
    });
    return pending;
  }

  async function runPrepare(expectedVersion?: string): Promise<EmbeddedRuntimeReady> {
    error = undefined;
    try {
      if (configuredPython !== undefined) {
        if (!isFile(configuredPython)) throw new Error(`configured pythonPath not found: ${configuredPython}`);
        if (!isFile(bridgeFallback)) throw new Error(`chroma_bridge.py not found: ${bridgeFallback}`);
        return forceReady(configuredPython, bridgeFallback, runtimeVersion);
      }

      const lock = readLock();
      if (
        lock !== null &&
        isFile(lock.python) &&
        isFile(lock.bridge) &&
        (expectedVersion === undefined || lock.runtimeVersion === expectedVersion)
      ) {
        return forceReady(lock.python, lock.bridge, lock.runtimeVersion);
      }

      const manifest = await fetchManifest();
      if (expectedVersion !== undefined && manifest.runtimeVersion !== expectedVersion) {
        throw new Error(`runtime ${manifest.runtimeVersion} does not match expected ${expectedVersion}`);
      }
      const asset = manifest.assets[platformKey];
      if (asset === undefined) throw new Error(`no runtime asset for ${platformKey}`);
      validateAsset(asset);

      mkdirSync(tmpDir, { recursive: true });
      const archive = join(tmpDir, `runtime-${Date.now()}-${process.pid}.tar.gz`);
      let extractDir: string | undefined;
      try {
        state = 'downloading';
        await download(asset, archive);
        state = 'extracting';
        extractDir = join(tmpDir, `extract-${Date.now()}-${process.pid}`);
        mkdirSync(extractDir, { recursive: true });
        extractTarGz(readFileSync(archive), extractDir);

        const extractedPython = containedPath(extractDir, asset.python);
        if (!isFile(extractedPython)) throw new Error(`runtime archive has no python at ${asset.python}`);
        const extractedBridge = join(extractDir, 'chroma_bridge.py');
        if (!isFile(extractedBridge)) throw new Error('runtime archive has no chroma_bridge.py');
        const relativePython = relative(extractDir, extractedPython);

        swapRuntime(extractDir);
        extractDir = undefined;
        const finalPython = resolve(runtimeDir, relativePython);
        const finalBridge = join(runtimeDir, 'chroma_bridge.py');
        if (!isFile(finalPython) || !isFile(finalBridge)) throw new Error('runtime swap lost files');
        writeLock({
          runtimeVersion: manifest.runtimeVersion,
          python: finalPython,
          bridge: finalBridge,
          sha256: asset.sha256,
          preparedAt: Date.now(),
        });
        return forceReady(finalPython, finalBridge, manifest.runtimeVersion);
      } finally {
        rmSync(archive, { force: true });
        if (extractDir !== undefined) rmSync(extractDir, { recursive: true, force: true });
        rmSync(tmpDir, { recursive: true, force: true });
      }
    } catch (caught) {
      state = 'error';
      error = caught instanceof Error ? caught.message : String(caught);
      throw caught instanceof Error ? caught : new Error(error);
    }
  }

  function readLock(): RuntimeLock | null {
    try {
      const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<RuntimeLock>;
      if (
        typeof parsed.runtimeVersion !== 'string' ||
        typeof parsed.python !== 'string' ||
        typeof parsed.bridge !== 'string' ||
        typeof parsed.sha256 !== 'string' ||
        typeof parsed.preparedAt !== 'number'
      ) {
        return null;
      }
      return parsed as RuntimeLock;
    } catch {
      return null;
    }
  }

  function writeLock(lock: RuntimeLock): void {
    mkdirSync(dataDir, { recursive: true });
    const tmp = `${lockPath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(lock, null, 2)}\n`);
    renameSync(tmp, lockPath);
  }

  async function fetchManifest(): Promise<RuntimeManifest> {
    const response = await fetch(manifestUrl, { signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`runtime manifest fetch failed: HTTP ${response.status}`);
    const parsed = (await response.json()) as Partial<RuntimeManifest>;
    if (typeof parsed.runtimeVersion !== 'string' || parsed.assets === null || typeof parsed.assets !== 'object') {
      throw new Error('runtime manifest is malformed');
    }
    return parsed as RuntimeManifest;
  }

  async function download(asset: RuntimeAsset, target: string): Promise<void> {
    const response = await fetch(new URL(asset.url, manifestUrl), {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok || response.body === null) throw new Error(`runtime download failed: HTTP ${response.status}`);
    const handle = await open(target, 'w');
    const hash = createHash('sha256');
    let size = 0;
    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        hash.update(value);
        size += value.byteLength;
        await handle.write(value);
      }
    } finally {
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

  function swapRuntime(from: string): void {
    const old = join(dataDir, 'runtime.old');
    rmSync(old, { recursive: true, force: true });
    const hadOld = existsSync(runtimeDir);
    if (hadOld) renameSync(runtimeDir, old);
    try {
      renameSync(from, runtimeDir);
    } catch (caught) {
      if (hadOld) renameSync(old, runtimeDir);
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

function validateAsset(asset: RuntimeAsset): void {
  if (
    typeof asset.url !== 'string' ||
    asset.url === '' ||
    typeof asset.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(asset.sha256) ||
    typeof asset.python !== 'string' ||
    asset.python === ''
  ) {
    throw new Error('runtime manifest asset is malformed');
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Resolve an archive path below `root`, rejecting absolute paths and every `..` escape. */
function containedPath(root: string, name: string): string {
  if (name === '' || name.includes('\0')) throw new Error('unsafe tar path: empty');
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
function containedLink(root: string, target: string, link: string): string {
  if (link === '' || link.includes('\0')) throw new Error('unsafe symlink target');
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

function headerField(header: Buffer, offset: number, length: number): string {
  const end = header.indexOf(0, offset);
  const stop = end === -1 || end > offset + length ? offset + length : end;
  return header.toString('utf8', offset, stop);
}

function headerNumber(header: Buffer, offset: number, length: number): number {
  const text = headerField(header, offset, length).trim();
  const value = text === '' ? 0 : Number.parseInt(text, 8);
  if (!Number.isFinite(value) || value < 0) throw new Error(`invalid tar number: ${text}`);
  return value;
}

function headerName(header: Buffer): string {
  const name = headerField(header, 0, 100);
  const prefix = headerField(header, 345, 155);
  return prefix === '' ? name : `${prefix}/${name}`;
}

function parsePax(data: Buffer): Record<string, string> {
  const fields: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) break;
    const length = Number(data.toString('utf8', offset, space));
    if (!Number.isInteger(length) || length <= 0 || offset + length > data.length) break;
    const record = data.toString('utf8', offset, offset + length);
    const eq = record.indexOf('=', space - offset + 1);
    if (eq > 0) fields[record.slice(space - offset + 1, eq).trim()] = record.slice(eq + 1).replace(/\n$/, '');
    offset += length;
  }
  return fields;
}

/**
 * POSIX ustar reader with GNU longname and PAX support. Site-packages paths routinely exceed the
 * 100-byte name field, so dropping PAX would silently truncate chromadb into the wrong directory.
 * shortcut: the whole gzip sits in memory; stream `createGunzip` if runtimes outgrow available RAM.
 */
function extractTarGz(archive: Buffer, dest: string): void {
  const tar = gunzipSync(archive);
  let offset = 0;
  let pendingName: string | undefined;
  let pendingLink: string | undefined;
  let nextPax: Record<string, string> = {};
  let globalPax: Record<string, string> = {};

  while (offset + HEADER_SIZE <= tar.length) {
    const header = tar.subarray(offset, offset + HEADER_SIZE);
    if (header.every((byte) => byte === 0)) break;
    const type = header.toString('latin1', 156, 157);
    const baseSize = headerNumber(header, 124, 12);

    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
      const dataStart = offset + HEADER_SIZE;
      const dataEnd = dataStart + baseSize;
      if (dataEnd > tar.length) throw new Error('truncated tar metadata entry');
      const data = tar.subarray(dataStart, dataEnd);
      offset = dataStart + Math.ceil(baseSize / HEADER_SIZE) * HEADER_SIZE;
      if (type === 'x') nextPax = parsePax(data);
      else if (type === 'g') globalPax = parsePax(data);
      else if (type === 'L') pendingName = data.toString('utf8').replace(/\0+$/, '');
      else pendingLink = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }

    const pax = { ...globalPax, ...nextPax };
    nextPax = {};
    const size = pax.size !== undefined ? Number(pax.size) : baseSize;
    if (!Number.isInteger(size) || size < 0) throw new Error(`invalid tar entry size: ${pax.size}`);
    const dataStart = offset + HEADER_SIZE;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error('truncated tar entry');
    const data = tar.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / HEADER_SIZE) * HEADER_SIZE;

    const name = pendingName ?? pax.path ?? headerName(header);
    pendingName = undefined;
    const link = pendingLink ?? pax.linkpath ?? headerField(header, 157, 100);
    pendingLink = undefined;

    if (type === '5') {
      mkdirSync(containedPath(dest, name), { recursive: true });
    } else if (type === '0' || type === '') {
      const target = containedPath(dest, name);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data);
      const mode = headerNumber(header, 100, 8) & 0o777;
      if (mode !== 0) chmodSync(target, mode);
    } else if (type === '2') {
      const target = containedPath(dest, name);
      const relativeLink = containedLink(dest, target, link);
      mkdirSync(dirname(target), { recursive: true });
      symlinkSync(relativeLink, target);
    } else {
      throw new Error(`unsupported tar entry type: ${type === '' ? '(empty)' : type}`);
    }
  }
}
