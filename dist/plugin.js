/**
 * dsh-mem entry: `apply` wires one module per responsibility —
 * session-capture → memory-store → memory-tools / session-recall / view-api,
 * with semantic-index and mem-search-skill alongside.
 */
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerViewApi } from './memory/api.js';
import { createEmbeddedSemanticIndex } from './memory/embedded-chroma.js';
import { createEmbeddedRuntimeManager } from './memory/runtime.js';
import { createSemanticIndex } from './memory/semantic-index.js';
import { loadSettingsOverrides, saveSettingsOverrides } from './memory/settings.js';
import { openMemoryStore } from './memory/store.js';
import { createMemoryTools } from './memory/tools.js';
import { capture } from './session/capture.js';
import { flushObserver, observeTurn, stopObservers } from './session/observer.js';
import { registerRecall } from './session/recall.js';
import { setRedactEnabled } from './shared/text.js';
import { memSearchSkill } from './skill/mem-search.js';
export const name = 'dsh-mem';
export const inject = ['agentDefaultModel', 'connection', 'llm', 'sessionQuery', 'skills', 'systemPrompt', 'tools', 'webServer'];
const DAY_MS = 86_400_000;
/** Prompt matches mixed into one recall block; the plugin's own cap, independent of Chroma's default. */
const SEMANTIC_HITS = 3;
const DEFAULT_RECALL_LIMIT = 3;
/** Mirrors the 1–10 clamp in `session/recall.ts`, so the view cannot save a limit recall would ignore. */
const RECALL_LIMIT_MIN = 1;
const RECALL_LIMIT_MAX = 10;
/** The bridge ships inside this package, next to dist/. */
const BRIDGE_FALLBACK = join(dirname(fileURLToPath(import.meta.url)), '..', 'python', 'chroma_bridge.py');
export function apply(ctx, config = {}) {
    const chromaUrl = typeof config.chromaUrl === 'string' ? config.chromaUrl : '';
    const base = {
        recall: config.recall !== false,
        captureMode: config.captureMode === 'chill' ? 'chill' : 'normal',
        observer: config.observer === true,
        redact: config.redact !== false,
        semanticInject: config.semanticInject === true,
        recallLimit: typeof config.recallLimit === 'number' ? config.recallLimit : DEFAULT_RECALL_LIMIT,
        recallRecencyDays: typeof config.recallRecencyDays === 'number' ? config.recallRecencyDays : 0,
        // A URL still selects the http backend when the mode is left out, so old configs keep working.
        chromaMode: config.chromaMode === 'embedded'
            ? 'embedded'
            : config.chromaMode === 'http' || (config.chromaMode === undefined && chromaUrl !== '')
                ? 'http'
                : 'off',
        chromaUrl,
        runtimeMirror: typeof config.runtimeMirror === 'string' ? config.runtimeMirror : '',
    };
    // settings.json wins over config: the view saves there so a change needs no DSH restart.
    const settings = normalizeSettings({ ...base, ...loadSettingsOverrides(storeDir()) });
    setRedactEnabled(settings.redact);
    // Read once at load; only the fields in `settings` above are live.
    const fixed = {
        route: config.route !== false,
        maxRecords: typeof config.maxRecords === 'number' && Number.isFinite(config.maxRecords) && config.maxRecords >= 1
            ? Math.floor(config.maxRecords)
            : 5000,
        chromaCollection: typeof config.chromaCollection === 'string' && config.chromaCollection !== '' ? config.chromaCollection : 'dsh-mem',
        runtimeManifestUrl: typeof config.runtimeManifestUrl === 'string' && config.runtimeManifestUrl !== '' ? config.runtimeManifestUrl : undefined,
        pythonPath: typeof config.pythonPath === 'string' && config.pythonPath !== '' ? config.pythonPath : undefined,
        hfEndpoint: typeof config.hfEndpoint === 'string' && config.hfEndpoint !== '' ? config.hfEndpoint : undefined,
        chromaIdleTimeoutMs: typeof config.chromaIdleTimeoutMs === 'number' &&
            Number.isFinite(config.chromaIdleTimeoutMs) &&
            config.chromaIdleTimeoutMs >= 0
            ? config.chromaIdleTimeoutMs
            : 300_000,
    };
    const store = openMemoryStore({ dir: storeDir(), maxRecords: fixed.maxRecords });
    function buildBackend() {
        if (settings.chromaMode === 'embedded') {
            const embedded = createEmbeddedSemanticIndex({
                runtime: createEmbeddedRuntimeManager({
                    dataDir: storeDir(),
                    manifestUrl: fixed.runtimeManifestUrl,
                    mirrorUrl: settings.runtimeMirror,
                    pythonPath: fixed.pythonPath,
                    bridgeFallbackPath: BRIDGE_FALLBACK,
                    hfEndpoint: fixed.hfEndpoint,
                }),
                collection: fixed.chromaCollection,
                subprocess: ctx.get?.('subprocess'),
                idleTimeoutMs: fixed.chromaIdleTimeoutMs,
                logger: ctx.logger,
            });
            return {
                chroma: embedded,
                embedded,
                runtime: { mode: 'embedded', status: () => embedded.status(), prepare: () => embedded.prepare() },
            };
        }
        const http = settings.chromaMode === 'http';
        return {
            chroma: createSemanticIndex({ url: http ? settings.chromaUrl : '', collection: fixed.chromaCollection }),
            // Only the embedded backend can provision itself; http and off report an unprepared runtime.
            runtime: {
                mode: http ? 'http' : 'off',
                status: () => ({ state: 'unprepared', platformKey: `${process.platform}-${process.arch}` }),
                prepare: async () => false,
            },
        };
    }
    let current = buildBackend();
    // One handle for the whole plugin life: a backend switch swaps the target, never the registration.
    const chroma = {
        enabled: () => current.chroma.enabled(),
        available: () => current.chroma.available(),
        upsert: (records) => current.chroma.upsert(records),
        query: (text, options) => current.chroma.query(text, options),
        remove: (ids) => current.chroma.remove(ids),
    };
    const semanticRuntime = {
        get mode() {
            return current.runtime.mode;
        },
        status: () => current.runtime.status(),
        prepare: () => current.runtime.prepare(),
    };
    let switching = Promise.resolve();
    // Serialize rebuilds: two fast settings saves must not leave the first bridge running.
    function switchBackend() {
        switching = switching
            .then(async () => {
            const previous = current;
            // Close first: a new runtime download must not race a live Python child on the same data dir.
            if (previous.embedded !== undefined)
                await previous.embedded.close();
            current = buildBackend();
        })
            // Keep the chain alive: one failed rebuild must not block every later settings save.
            .catch((caught) => {
            const reason = caught instanceof Error ? caught.message : String(caught);
            ctx.logger?.warn(`dsh-mem: semantic backend switch failed: ${reason}`);
        });
    }
    const settingsManager = {
        get: () => ({ ...settings }),
        update(patch) {
            const next = normalizeSettings({ ...settings, ...patch });
            const backendChanged = next.chromaMode !== settings.chromaMode ||
                next.chromaUrl !== settings.chromaUrl ||
                next.runtimeMirror !== settings.runtimeMirror;
            Object.assign(settings, next);
            setRedactEnabled(settings.redact);
            try {
                saveSettingsOverrides(storeDir(), settings);
            }
            catch (caught) {
                const reason = caught instanceof Error ? caught.message : String(caught);
                ctx.logger?.warn(`dsh-mem: settings stay in memory, settings.json was not written: ${reason}`);
            }
            if (!backendChanged)
                return { ...settings };
            switchBackend();
            return switching.then(() => ({ ...settings }));
        },
    };
    const turns = new Map();
    const seen = new Map();
    /** Prompt-matched ids per Session, read back by recall on the next assembly. */
    const semanticHits = new Map();
    function prefetchSemantic(sessionId, project, text) {
        if (!settings.semanticInject || !chroma.enabled())
            return;
        // The same window recall applies keeps a stale match from being prefetched at all.
        const from = settings.recallRecencyDays > 0 ? Date.now() - settings.recallRecencyDays * DAY_MS : undefined;
        void chroma
            .query(text, { project, limit: SEMANTIC_HITS, from })
            .then((hits) => {
            semanticHits.set(sessionId, hits.map((hit) => hit.id));
        })
            // A failing backend must not break capture; recall then runs without semantic ids.
            .catch(() => {
            semanticHits.delete(sessionId);
        });
    }
    const sessionQuery = ctx.sessionQuery;
    ctx.on('session/event', (session, event) => {
        capture(store, turns, seen, session, event, chroma, {
            mode: settings.captureMode,
            onUserPrompt: (sid, project, text) => prefetchSemantic(sid, project, text),
        });
        // Runs after the capture flush above, so it sees this turn's rows.
        if (settings.observer && event.type === 'turn/end') {
            void observeTurn(ctx, store, session, store.sessionRecords(session.id, 8));
        }
        if (settings.observer && event.type === 'session/end') {
            void flushObserver(session.id, { end: true });
        }
        if (event.type === 'session/end')
            semanticHits.delete(session.id);
    });
    ctx.effect(() => () => {
        // The embedded bridge owns a Python child process that must not outlive the plugin.
        const leaving = current;
        if (leaving.embedded !== undefined)
            void leaving.embedded.close();
        stopObservers();
        store.close();
    }, 'dsh-mem: store');
    ctx.skills.register(memSearchSkill);
    // Getters, not snapshots: `mem_context` reads them on every call, so a saved limit applies at once.
    // captureMode is a getter too, so `mem_backfill` follows the settings panel instead of load-time config.
    const recallOptions = {
        get limit() {
            return settings.recallLimit;
        },
        get recencyDays() {
            return settings.recallRecencyDays;
        },
    };
    for (const definition of createMemoryTools(store, chroma, sessionQuery, recallOptions, () => settings.captureMode)) {
        ctx.tools.register(definition);
    }
    // Always registered: `enabled` is what the view's recall switch flips, and it is read live.
    registerRecall(ctx, store, () => ({
        limit: settings.recallLimit,
        recencyDays: settings.recallRecencyDays,
        enabled: settings.recall,
        semanticIds: (sessionId) => semanticHits.get(sessionId),
    }));
    if (fixed.route) {
        registerViewApi(ctx, store, sessionQuery, chroma, () => settings.captureMode, semanticRuntime, settingsManager);
    }
}
/** Keep every value the view or `settings.json` sends inside the range the rest of the plugin assumes. */
function normalizeSettings(input) {
    return {
        recall: input.recall !== false,
        captureMode: input.captureMode === 'chill' ? 'chill' : 'normal',
        observer: input.observer === true,
        redact: input.redact !== false,
        semanticInject: input.semanticInject === true,
        recallLimit: typeof input.recallLimit === 'number' && Number.isFinite(input.recallLimit)
            ? Math.min(RECALL_LIMIT_MAX, Math.max(RECALL_LIMIT_MIN, Math.floor(input.recallLimit)))
            : DEFAULT_RECALL_LIMIT,
        recallRecencyDays: typeof input.recallRecencyDays === 'number' && Number.isFinite(input.recallRecencyDays) && input.recallRecencyDays > 0
            ? Math.floor(input.recallRecencyDays)
            : 0,
        chromaMode: input.chromaMode === 'embedded' ? 'embedded' : input.chromaMode === 'http' ? 'http' : 'off',
        chromaUrl: typeof input.chromaUrl === 'string' ? input.chromaUrl.trim() : '',
        runtimeMirror: typeof input.runtimeMirror === 'string' ? input.runtimeMirror.trim() : '',
    };
}
/** `$DSH_HOME/dsh-mem` — where the 0.1.0 JSON cache lived too. */
function storeDir() {
    return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-mem');
}
