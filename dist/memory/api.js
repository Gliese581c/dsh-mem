/**
 * Read route for the "记忆" Conversation view: `/dsh-mem`, fenced by the shared
 * Host/Origin trust check, speaking the same `{rpcId, ok, value}` envelope the
 * client connection expects. Payload shapes come from `contract.ts`.
 */
import { backfillSessions } from '../session/backfill.js';
import { recallBlockFor } from '../session/recall.js';
import { normalizeSearch, toIndexItem } from './tools.js';
import { clean, clamp, basename, isoDate } from '../shared/text.js';
import { TEXT_MAX } from '../shared/limits.js';
/** 16 MiB: a full export bundle for the default 5000-record cap stays far below it, and the view
 *  enforces the same ceiling before it reads an import file. */
const MAX_BODY_BYTES = 16 * 1024 * 1024;
/** 100 records per bridge call: one embedding request stays far below any timeout, and the view
 *  learns about a slow runtime from the prepare call's own latency rather than from a dead route. */
const SEMANTIC_BATCH = 100;
/** The default `maxRecords` in `plugin.ts`; the route cannot see the configured cap, so it reloads
 *  at most what the store keeps by default. */
const SEMANTIC_BACKFILL_LIMIT = 5000;
export function registerViewApi(ctx, store, query, chroma, 
// A getter lets `backfill` see the capture mode the settings panel saved after startup.
captureMode, semanticRuntime, settingsManager) {
    ctx.effect(
    // webServer.register hands its disposer back as `unknown`; the effect takes it as the cleanup.
    () => ctx.webServer.register({
        kind: 'prefix',
        path: '/dsh-mem',
        handler: async (req, res) => {
            const connection = ctx.connection;
            // Without the Host/Origin check the route cannot tell a local view from a remote page.
            if (connection === undefined || typeof connection.requestRejection !== 'function') {
                res.writeHead(403);
                res.end('connection unavailable');
                return;
            }
            const rejection = connection.requestRejection(req);
            if (rejection !== undefined) {
                res.writeHead(rejection);
                res.end();
                return;
            }
            let rpcId = '';
            let method = '';
            try {
                const raw = await readBody(req);
                if (raw === null) {
                    res.writeHead(413, { 'content-type': 'text/plain' });
                    res.end(`request body exceeds ${MAX_BODY_BYTES} bytes`);
                    return;
                }
                const body = JSON.parse(raw || '{}');
                rpcId = String(body.rpcId ?? '');
                method = String(body.method ?? '');
                const payload = (body.payload ?? body);
                const value = await handleRpc(store, query, chroma, captureMode, semanticRuntime, settingsManager, method, payload);
                if (value === undefined) {
                    const envelope = {
                        type: 'server-response',
                        rpcId,
                        result: { ok: false, error: { message: `unknown method: ${method}` } },
                    };
                    res.writeHead(404, { 'content-type': 'application/json' });
                    res.end(JSON.stringify(envelope));
                    return;
                }
                const envelope = { type: 'server-response', rpcId, result: { ok: true, value } };
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(envelope));
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                const envelope = { type: 'server-response', rpcId, result: { ok: false, error: { message } } };
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(envelope));
            }
        },
    }), 'dsh-mem: read route');
}
async function handleRpc(store, query, chroma, captureMode, semanticRuntime, settingsManager, method, payload) {
    if (method === 'records') {
        const query = payload;
        const found = store.list(normalizeSearch({ ...query, obsType: query.obsType ?? query.kind }));
        const rows = found.rows.map((record) => ({ ...toIndexItem(record), createdAt: record.createdAt }));
        return { rows, total: found.total, projects: store.projects() };
    }
    if (method === 'detail') {
        const query = payload;
        const ids = Array.isArray(query.ids) ? query.ids.map(Number).filter((id) => Number.isFinite(id)) : [];
        return { records: store.get(ids) };
    }
    if (method === 'delete') {
        const query = payload;
        const ids = Array.isArray(query.ids) ? query.ids.filter((id) => Number.isInteger(id) && id > 0) : [];
        const removed = store.remove(ids);
        void chroma?.remove(ids);
        return { removed };
    }
    if (method === 'update') {
        const input = payload;
        const id = Number(input.id);
        if (!Number.isInteger(id) || id <= 0)
            throw new Error('Invalid record id.');
        const patch = {};
        if (typeof input.title === 'string') {
            const title = clamp(clean(input.title), 120);
            if (title === '')
                throw new Error('Title must not be empty.');
            patch.title = title;
        }
        // An empty text is a deliberate clear, not a missing field.
        if (typeof input.text === 'string')
            patch.text = clamp(clean(input.text), TEXT_MAX);
        store.update(id, patch);
        const [record] = store.get([id]);
        if (record !== undefined)
            void chroma?.upsert([record]);
        return { record: record ?? null };
    }
    if (method === 'preview') {
        const input = payload;
        const sessionId = input.sessionId === '' ? undefined : input.sessionId;
        const project = input.project ?? (sessionId === undefined ? '' : (store.session(sessionId)?.project ?? ''));
        return { text: recallBlockFor(store, { project: project === '' ? '' : basename(project), excludeSessionId: sessionId }) };
    }
    if (method === 'duplicates') {
        return { groups: store.duplicateGroups(50) };
    }
    if (method === 'merge') {
        const input = payload;
        const keep = Number(input.keep);
        if (!Number.isInteger(keep) || keep <= 0)
            throw new Error('Invalid keep id.');
        const cleanDrop = (Array.isArray(input.drop) ? input.drop : [])
            .map(Number)
            .filter((id) => Number.isInteger(id) && id > 0 && id !== keep);
        const removed = store.mergeNotes(keep, cleanDrop);
        // Removing `keep` itself from Chroma would lose the merged row; only drop what really went away.
        if (removed > 0) {
            await chroma?.remove(cleanDrop);
            const [kept] = store.get([keep]);
            if (kept !== undefined)
                await chroma?.upsert([kept]);
        }
        return { removed };
    }
    if (method === 'backfill') {
        if (query === undefined)
            return { scanned: 0, imported: 0, skipped: 0, failed: 0 };
        const input = payload;
        return (await backfillSessions(store, query, {
            limit: Number(input.limit) || 50,
            project: typeof input.project === 'string' && input.project !== '' ? input.project : undefined,
            chroma,
            captureMode: typeof captureMode === 'function' ? captureMode() : captureMode,
        }));
    }
    if (method === 'sessions') {
        const input = payload;
        return { sessions: store.sessionSummaries(Math.max(1, Math.min(100, Math.floor(Number(input.limit) || 20)))) };
    }
    if (method === 'stats') {
        const query = payload;
        return store.stats(Math.max(1, Math.min(90, Math.floor(Number(query.days) || 30))));
    }
    if (method === 'files') {
        const input = payload;
        return store.fileStats({
            project: typeof input.project === 'string' && input.project !== '' ? input.project : undefined,
            query: typeof input.query === 'string' && input.query !== '' ? input.query : undefined,
            sessionId: typeof input.sessionId === 'string' && input.sessionId !== '' ? input.sessionId : undefined,
            kinds: normalizeSearch({ obsType: input.obsType ?? input.kind }).kinds,
            from: isoDate(input.dateStart, false),
            limit: Number.isFinite(Number(input.limit)) ? Number(input.limit) : undefined,
        });
    }
    if (method === 'export') {
        const input = payload;
        return {
            bundle: store.exportBundle({
                project: typeof input.project === 'string' && input.project !== '' ? input.project : undefined,
                query: typeof input.query === 'string' && input.query !== '' ? input.query : undefined,
            }),
        };
    }
    if (method === 'import') {
        const input = payload;
        const bundle = input.bundle;
        if (bundle === null ||
            typeof bundle !== 'object' ||
            Array.isArray(bundle) ||
            bundle.version !== 1 ||
            !Array.isArray(bundle.observations)) {
            throw new Error('Invalid export bundle: expected version 1 with an observations array.');
        }
        const result = store.importBundle(bundle);
        // Keep the vector index in step with rows the relational store just inserted.
        if (result.importedIds.length > 0 && chroma?.enabled() === true) {
            await chroma.upsert(store.get(result.importedIds));
        }
        return result;
    }
    if (method === 'runtime_status') {
        // No runtime wired means semantic search is off in this build, not that the read failed.
        if (semanticRuntime === undefined)
            return { mode: 'off', state: 'unprepared' };
        return { mode: semanticRuntime.mode, ...semanticRuntime.status() };
    }
    if (method === 'runtime_prepare') {
        if (semanticRuntime === undefined || semanticRuntime.mode !== 'embedded') {
            throw new Error('Embedded Chroma runtime is not enabled.');
        }
        const ok = await semanticRuntime.prepare();
        let backfilled = 0;
        if (ok && chroma !== undefined && chroma.enabled()) {
            const found = store.list({
                query: '',
                type: 'observations',
                kinds: [],
                project: '',
                limit: SEMANTIC_BACKFILL_LIMIT,
                offset: 0,
                orderBy: 'date_desc',
            });
            // A failed batch stops the sweep: the rest would fail the same way, and the count stays honest.
            for (let offset = 0; offset < found.rows.length; offset += SEMANTIC_BATCH) {
                const batch = found.rows.slice(offset, offset + SEMANTIC_BATCH);
                if (!(await chroma.upsert(batch)))
                    break;
                backfilled += batch.length;
            }
        }
        return { mode: 'embedded', ...semanticRuntime.status(), backfilled };
    }
    if (method === 'settings_get') {
        if (settingsManager === undefined)
            throw new Error('Settings manager is not available.');
        return { settings: settingsManager.get() };
    }
    if (method === 'settings_save') {
        if (settingsManager === undefined)
            throw new Error('Settings manager is not available.');
        const input = payload;
        const patch = input.patch;
        // A malformed patch must fail before the manager writes anything.
        if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
            throw new Error('Invalid settings patch: expected an object.');
        }
        return { settings: await settingsManager.update(patch) };
    }
    return undefined;
}
/** `null` means the body crossed `MAX_BODY_BYTES`; the route answers 413 instead of buffering it. */
async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size > MAX_BODY_BYTES)
            return null;
        chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
}
