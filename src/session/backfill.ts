/**
 * History backfill: replays persisted Sessions through the same capture path the
 * live feed uses, so old work lands in the index with its original timestamps.
 */

import type { PluginSession, SessionEventLike, SessionHeaderLike, SessionQueryLike } from '../dsh/types.js';
import type { MemoryStore, SemanticIndex, TurnBuffer } from '../memory/types.js';
import { basename } from '../shared/text.js';
import { capture, type CaptureMode } from './capture.js';
import { buildSummary } from './summary.js';

export interface BackfillResult {
  scanned: number;
  imported: number;
  skipped: number;
  failed: number;
}

const NO_CHROMA: SemanticIndex = {
  enabled: () => false,
  available: async () => false,
  upsert: async () => false,
  query: async () => [],
  remove: async () => false,
};

/** Replay at most `limit` unindexed sessions; never throws per session. */
export async function backfillSessions(
  store: MemoryStore,
  query: SessionQueryLike,
  options: {
    limit?: number;
    project?: string;
    signal?: AbortSignal;
    chroma?: SemanticIndex;
    captureMode?: CaptureMode;
  } = {},
): Promise<BackfillResult> {
  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  const result: BackfillResult = { scanned: 0, imported: 0, skipped: 0, failed: 0 };
  const sessions = await query.listSessions(options.signal);

  // Newest first: recent work is what the next Session needs most.
  const candidates = sessions
    .filter((entry) => entry.persisted && entry.header.origin !== 'subagent')
    .filter((entry) => (options.project === undefined ? true : basename(entry.header.cwd ?? '') === options.project))
    .sort((a, b) => (b.header.createdAt ?? 0) - (a.header.createdAt ?? 0));

  for (const entry of candidates) {
    if (result.imported + result.skipped >= limit) break;
    result.scanned += 1;
    const sessionId = String(entry.header.id);
    if (store.session(sessionId) !== undefined) {
      result.skipped += 1;
      continue;
    }
    try {
      const observation = await query.observeSession(sessionId, { projectionMode: 'none', signal: options.signal });
      try {
        const { session, ids } = replay(store, entry.header, observation.events, options.captureMode);
        // Neither a captured row nor an intent: a summary here would be an orphan row re-scanned forever.
        if (ids.length === 0 && (store.session(sessionId)?.intent ?? '') === '') {
          result.skipped += 1;
          continue;
        }
        store.saveSummary(buildSummary(store, session));
        const chroma = options.chroma;
        if (ids.length > 0 && chroma !== undefined && chroma.enabled()) await chroma.upsert(store.get(ids));
        result.imported += 1;
      } finally {
        observation[Symbol.dispose]?.();
      }
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

function replay(
  store: MemoryStore,
  header: SessionHeaderLike,
  events: readonly SessionEventLike[],
  captureMode: CaptureMode | undefined,
): { session: PluginSession; ids: number[] } {
  const session: PluginSession = {
    id: String(header.id),
    header: header.origin === 'subagent' ? { cwd: header.cwd, origin: 'subagent' } : { cwd: header.cwd },
  };
  const inserted: number[] = [];
  // capture fires one fire-and-forget chroma call per turn; backfill batches a single awaited upsert instead.
  const sink: MemoryStore = {
    ...store,
    insert: (record) => {
      const id = store.insert(record);
      inserted.push(id);
      return id;
    },
  };
  const turns = new Map<string, TurnBuffer>();
  const seen = new Map<string, number>();
  const captureOptions = { mode: captureMode };
  for (const event of events) capture(sink, turns, seen, session, event, NO_CHROMA, captureOptions);
  // A persisted log can end without `turn/end`; the synthetic end flushes that turn and drops per-session state.
  const lastSeq = events.length > 0 ? events[events.length - 1].seq : -1;
  capture(sink, turns, seen, session, { type: 'session/end', seq: lastSeq + 1, data: {} }, NO_CHROMA, captureOptions);
  const alive = new Set(store.get(inserted).map((record) => record.id));
  return { session, ids: inserted.filter((id) => alive.has(id)) };
}
