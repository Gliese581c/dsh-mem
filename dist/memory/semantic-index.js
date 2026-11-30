/** Optional semantic search over Chroma: opt-in, and may be absent, down, slow or misconfigured. */
const PROBE_TIMEOUT_MS = 1_500; // available() must stay cheap
const OP_TIMEOUT_MS = 5_000; // a stuck server must not stall a memory query
const AVAILABLE_TTL_MS = 60_000; // probe once a minute, not once per search
const DOC_MAX = 8_000;
/** Findings and file paths belong in the embedding too, not just the title and prose. */
export function formatSemanticDocument(record, maxChars) {
    const parts = [record.title, record.text];
    const facts = record.facts.filter((fact) => fact !== '');
    if (facts.length > 0)
        parts.push(facts.join('\n'));
    const files = record.files.filter((file) => file !== '');
    if (files.length > 0)
        parts.push(files.join('\n'));
    return parts.join('\n').slice(0, maxChars);
}
function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('chroma timeout')), ms);
        timer.unref?.();
    });
    // Clear on either outcome so a fast call does not leave a live timer behind.
    return Promise.race([promise, timeout]).finally(() => {
        if (timer !== undefined)
            clearTimeout(timer);
    });
}
export function createSemanticIndex({ url = '', collection = 'dsh-mem' } = {}) {
    const enabled = () => url.trim() !== '';
    let connection = null; // import + client, failure included
    let handle = null; // collection handle; a failed lookup is retried on the next call
    let availability = { value: false, until: 0 };
    let warned = false;
    function connect() {
        if (connection === null) {
            connection = (async () => {
                const chroma = await import('chromadb').catch((error) => {
                    if (!warned) {
                        warned = true;
                        const reason = error instanceof Error ? error.message : String(error);
                        console.warn(`[dsh-mem] chromadb is not installed, semantic search disabled: ${reason}`);
                    }
                    return null;
                });
                if (chroma === null)
                    return null;
                try {
                    const target = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `http://${url}`);
                    return new chroma.ChromaClient({
                        host: target.hostname,
                        port: Number(target.port) || (target.protocol === 'https:' ? 443 : 8000),
                        ssl: target.protocol === 'https:',
                    });
                }
                catch {
                    return null;
                }
            })();
        }
        return connection;
    }
    async function getCollection() {
        if (handle !== null)
            return handle;
        const client = await connect();
        if (client === null)
            return null;
        try {
            // No embeddingFunction: the collection must embed with its own default.
            handle = await withTimeout(client.getOrCreateCollection({ name: collection }), OP_TIMEOUT_MS);
        }
        catch { }
        return handle;
    }
    async function available() {
        if (!enabled())
            return false;
        if (Date.now() < availability.until)
            return availability.value;
        let ok = false;
        try {
            const client = await connect();
            if (client !== null) {
                await withTimeout(client.heartbeat(), PROBE_TIMEOUT_MS);
                ok = true;
            }
        }
        catch { }
        availability = { value: ok, until: Date.now() + AVAILABLE_TTL_MS };
        return ok;
    }
    async function upsert(records) {
        if (!enabled())
            return false;
        const rows = records.filter((record) => Number.isFinite(Number(record.id)));
        if (rows.length === 0)
            return false;
        // Chroma metadata must be flat scalars; undefined or nested values are rejected.
        const metadatas = rows.map((record) => ({ project: record.project, kind: record.kind, createdAt: record.createdAt || 0 }));
        try {
            const target = await getCollection();
            if (target === null)
                return false;
            await withTimeout(target.upsert({
                ids: rows.map((record) => String(Number(record.id))), // Chroma ids are strings, the plugin's are numbers
                documents: rows.map((record) => formatSemanticDocument(record, DOC_MAX)),
                metadatas,
            }), OP_TIMEOUT_MS);
            return true;
        }
        catch {
            return false;
        }
    }
    async function query(text, options = {}) {
        if (!enabled() || text.trim() === '')
            return [];
        const nResults = Math.max(1, Math.floor(Number(options.limit) || 20));
        const where = buildWhere(options);
        try {
            const target = await getCollection();
            if (target === null)
                return [];
            const result = await withTimeout(target.query({
                queryTexts: [text],
                nResults,
                ...(where !== undefined ? { where } : {}),
                include: ['distances'],
            }), OP_TIMEOUT_MS);
            const ids = result?.ids?.[0] ?? [];
            const distances = result?.distances?.[0] ?? [];
            // Chroma returns a distance (lower is closer); callers rank score high-first.
            return ids
                .map((id, index) => ({ id: Number(id), score: Number.isFinite(Number(distances[index])) ? 1 - Number(distances[index]) : 0 }))
                .filter((hit) => Number.isFinite(hit.id));
        }
        catch {
            return [];
        }
    }
    async function remove(ids) {
        if (!enabled())
            return false;
        const list = ids.filter((id) => Number.isFinite(id)).map((id) => String(id));
        if (list.length === 0)
            return false;
        try {
            const target = await getCollection();
            if (target === null)
                return false;
            await withTimeout(target.delete({ ids: list }), OP_TIMEOUT_MS);
            return true;
        }
        catch {
            return false;
        }
    }
    return { enabled, available, upsert, query, remove };
}
function buildWhere(options) {
    const clauses = [];
    if (typeof options.project === 'string' && options.project !== '') {
        clauses.push({ project: options.project });
    }
    if (Array.isArray(options.kinds) && options.kinds.length > 0) {
        clauses.push({ kind: { $in: [...options.kinds] } });
    }
    if (typeof options.from === 'number' && Number.isFinite(options.from)) {
        clauses.push({ createdAt: { $gte: options.from } });
    }
    if (typeof options.to === 'number' && Number.isFinite(options.to)) {
        clauses.push({ createdAt: { $lte: options.to } });
    }
    if (clauses.length === 0)
        return undefined;
    return clauses.length === 1 ? clauses[0] : { $and: clauses };
}
