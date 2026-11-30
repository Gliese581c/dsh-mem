/**
 * dsh-mem entry: `apply` wires one module per responsibility —
 * session-capture → memory-store → memory-tools / session-recall / view-api,
 * with semantic-index and mem-search-skill alongside.
 */

import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PluginConfig, PluginContext, PluginSession, SessionEventLike } from './dsh/types.js';
import { registerViewApi } from './memory/api.js';
import { createEmbeddedSemanticIndex, type SubprocessLike } from './memory/embedded-chroma.js';
import { createEmbeddedRuntimeManager } from './memory/runtime.js';
import { createSemanticIndex } from './memory/semantic-index.js';
import { openMemoryStore } from './memory/store.js';
import { createMemoryTools } from './memory/tools.js';
import type { SemanticIndex, SemanticRuntime, TurnBuffer } from './memory/types.js';
import { capture } from './session/capture.js';
import { flushObserver, observeTurn, stopObservers } from './session/observer.js';
import { registerRecall, type RecallOptions } from './session/recall.js';
import { setRedactEnabled } from './shared/text.js';
import { memSearchSkill } from './skill/mem-search.js';

export const name = 'dsh-mem';
export const inject = ['agentDefaultModel', 'connection', 'llm', 'sessionQuery', 'skills', 'systemPrompt', 'tools', 'webServer'];

export function apply(ctx: PluginContext, config: PluginConfig = {}): void {
  const chromaUrl = typeof config.chromaUrl === 'string' ? config.chromaUrl : '';
  const settings = {
    recall: config.recall !== false,
    route: config.route !== false,
    maxRecords:
      typeof config.maxRecords === 'number' && Number.isFinite(config.maxRecords) && config.maxRecords >= 1
        ? Math.floor(config.maxRecords)
        : 5000,
    chromaUrl,
    // A URL still selects the http backend when the mode is left out, so old configs keep working.
    chromaMode:
      config.chromaMode === 'embedded'
        ? ('embedded' as const)
        : config.chromaMode === 'http' || (config.chromaMode === undefined && chromaUrl !== '')
          ? ('http' as const)
          : ('off' as const),
    chromaCollection:
      typeof config.chromaCollection === 'string' && config.chromaCollection !== '' ? config.chromaCollection : 'dsh-mem',
    runtimeManifestUrl:
      typeof config.runtimeManifestUrl === 'string' && config.runtimeManifestUrl !== '' ? config.runtimeManifestUrl : undefined,
    pythonPath: typeof config.pythonPath === 'string' && config.pythonPath !== '' ? config.pythonPath : undefined,
    hfEndpoint: typeof config.hfEndpoint === 'string' && config.hfEndpoint !== '' ? config.hfEndpoint : undefined,
    chromaIdleTimeoutMs:
      typeof config.chromaIdleTimeoutMs === 'number' &&
      Number.isFinite(config.chromaIdleTimeoutMs) &&
      config.chromaIdleTimeoutMs >= 0
        ? config.chromaIdleTimeoutMs
        : 300_000,
    observer: config.observer === true,
    redact: config.redact !== false,
    captureMode: config.captureMode === 'chill' ? ('chill' as const) : ('normal' as const),
    recallLimit:
      typeof config.recallLimit === 'number' && Number.isFinite(config.recallLimit) && config.recallLimit > 0
        ? config.recallLimit
        : undefined,
    recallRecencyDays:
      typeof config.recallRecencyDays === 'number' && Number.isFinite(config.recallRecencyDays) && config.recallRecencyDays > 0
        ? config.recallRecencyDays
        : undefined,
  };

  setRedactEnabled(settings.redact);
  const recallOptions: RecallOptions = {
    limit: settings.recallLimit,
    recencyDays: settings.recallRecencyDays,
  };

  const store = openMemoryStore({ dir: storeDir(), maxRecords: settings.maxRecords });
  const embedded =
    settings.chromaMode === 'embedded'
      ? createEmbeddedSemanticIndex({
          runtime: createEmbeddedRuntimeManager({
            dataDir: storeDir(),
            manifestUrl: settings.runtimeManifestUrl,
            pythonPath: settings.pythonPath,
            // The bridge ships inside this package, next to dist/.
            bridgeFallbackPath: join(dirname(fileURLToPath(import.meta.url)), '..', 'python', 'chroma_bridge.py'),
            hfEndpoint: settings.hfEndpoint,
          }),
          collection: settings.chromaCollection,
          subprocess: ctx.get?.('subprocess') as SubprocessLike | undefined,
          idleTimeoutMs: settings.chromaIdleTimeoutMs,
          logger: ctx.logger,
        })
      : undefined;
  const chroma: SemanticIndex =
    embedded ??
    createSemanticIndex({
      url: settings.chromaMode === 'http' ? settings.chromaUrl : '',
      collection: settings.chromaCollection,
    });
  // Only the embedded backend can provision itself; http and off report an unprepared runtime.
  const semanticRuntime: SemanticRuntime =
    embedded !== undefined
      ? { mode: 'embedded', status: () => embedded.status(), prepare: () => embedded.prepare() }
      : {
          mode: settings.chromaMode === 'http' ? 'http' : 'off',
          status: () => ({ state: 'unprepared', platformKey: `${process.platform}-${process.arch}` }),
          prepare: async () => false,
        };
  const turns = new Map<string, TurnBuffer>();
  const seen = new Map<string, number>();

  const sessionQuery = ctx.sessionQuery;
  ctx.on('session/event', (session: PluginSession, event: SessionEventLike) => {
    capture(store, turns, seen, session, event, chroma, { mode: settings.captureMode });
    // Runs after the capture flush above, so it sees this turn's rows.
    if (settings.observer && event.type === 'turn/end') {
      void observeTurn(ctx, store, session, store.sessionRecords(session.id, 8));
    }
    if (settings.observer && event.type === 'session/end') {
      void flushObserver(session.id, { end: true });
    }
  });
  ctx.effect(() => () => {
    // The embedded bridge owns a Python child process that must not outlive the plugin.
    if (embedded !== undefined) void embedded.close();
    stopObservers();
    store.close();
  }, 'dsh-mem: store');
  ctx.skills.register(memSearchSkill);
  for (const definition of createMemoryTools(store, chroma, sessionQuery, recallOptions, settings.captureMode)) {
    ctx.tools.register(definition);
  }

  if (settings.recall) registerRecall(ctx, store, recallOptions);
  if (settings.route) registerViewApi(ctx, store, sessionQuery, chroma, settings.captureMode, semanticRuntime);
}

/** `$DSH_HOME/dsh-mem` — where the 0.1.0 JSON cache lived too. */
function storeDir(): string {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-mem');
}
