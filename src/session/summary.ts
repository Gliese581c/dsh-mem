/**
 * Deterministic session digest: folds one Session's rows into the four lines the
 * next Session in the same directory reads. No model call — if this gets better,
 * it will be a separate observer, not a bigger prompt here.
 */

import type { PluginSession } from '../dsh/types.js';
import type { MemoryStore, SummaryInput } from '../memory/types.js';
import { clamp, clean } from '../shared/text.js';

const FIELD_MAX = 200;
const TITLE_MAX = 60;

export function buildSummary(store: MemoryStore, session: PluginSession): SummaryInput {
  const sessionId = String(session.id);
  const records = store.sessionRecords(sessionId, 50);
  const digest = store.session(sessionId);

  const request = clamp(clean(digest?.intent ?? ''), FIELD_MAX);
  const did = records.slice(0, 3).map((record) => clamp(clean(record.title), TITLE_MAX)).join(' → ');
  const learned = records
    .filter((record) => record.kind === 'decision' || record.kind === 'discovery')
    .slice(-2)
    .map((record) => clamp(clean(record.title), TITLE_MAX))
    .join(' → ');
  const last = records[records.length - 1];
  const next = last !== undefined && last.kind === 'bugfix' ? clamp(clean(last.title), 90) : '';

  return { session_id: sessionId, request, did, learned, next };
}
