/**
 * Recall: what a fresh Session is told about earlier work in the same directory.
 * `mem_context` returns this same block on demand, and the view previews it.
 */

import type { PluginContext, PluginSession } from '../dsh/types.js';
import type { Kind, MemoryStore, Observation } from '../memory/types.js';
import { basename, clamp, clean } from '../shared/text.js';

/** Default title lines included in one recall block; user-configurable up to 10. */
const RECALL_RECORDS = 3;
const RECALL_LIMIT_MAX = 10;
/** Recent other-session pool considered before value ranking. */
const CANDIDATE_POOL = 40;
/** Open work items worth carrying into a fresh Session. */
const RECALL_WORK = 3;
/** Whole recall block, characters — roughly 300 tokens. */
const RECALL_CHARS = 1200;
const DAY_MS = 86_400_000;
const HALF_LIFE_DAYS = 7;
/** 6 clears scoreRecord's 4.5 ceiling (decision 3.0 + agent 1.5), so the best prompt match is always shown. */
const SEMANTIC_TOP_WEIGHT = 6;

const KIND_WEIGHT: Record<Kind, number> = {
  decision: 3.0,
  bugfix: 2.5,
  feature: 1.5,
  refactor: 1.3,
  discovery: 1.1,
  change: 1.0,
};
const AGENT_BONUS = 1.5;

export interface RecallOptions {
  /** Number of record lines to include (default 3, clamped to 1–10). */
  readonly limit?: number;
  /** Restrict candidate records to the last N days; omit for no limit. */
  readonly recencyDays?: number;
  /** Ids the semantic index matched for the current prompt, best first. */
  readonly semanticIds?: readonly number[];
}

/** Read on every assembly, so a settings switch applies without a reload. */
export interface RecallSettings {
  readonly limit?: number;
  readonly recencyDays?: number;
  readonly enabled?: boolean;
  readonly semanticIds?: (sessionId: string) => readonly number[] | undefined;
}

export interface RecallInput extends RecallOptions {
  readonly project: string;
  readonly excludeSessionId?: string;
}

export function registerRecall(
  ctx: PluginContext,
  store: MemoryStore,
  optionsOrGetter?: RecallOptions | (() => RecallSettings),
): void {
  ctx.effect(
    // systemPrompt hands its disposer back as `unknown`; the effect takes it as the cleanup.
    () =>
      ctx.systemPrompt.section({
        name: 'dsh-mem:usage',
        order: 5000,
        text: 'This profile keeps a memory index of earlier Sessions (mem_search → mem_timeline → mem_get_observations; mem_save to record a decision; mem_update/mem_delete to correct one). Recall is injected automatically; verify a row with mem_get_observations before relying on it.',
      }) as (() => void) | void,
    'dsh-mem: usage',
  );

  let warned = false;
  ctx.effect(
    () =>
      ctx.systemPrompt.context({
        name: 'dsh-mem:recall',
        order: 5000,
        text: (context) => {
          const session = context.agent?.session;
          if (session === undefined) {
            if (!warned) {
              warned = true;
              ctx.logger?.warn('dsh-mem: recall context received no agent session; memory injection stays inactive until assembly provides one');
            }
            return '';
          }
          if (typeof optionsOrGetter === 'function') {
            const live = optionsOrGetter();
            if (live.enabled === false) return '';
            return recallBlock(store, session, {
              limit: live.limit,
              recencyDays: live.recencyDays,
              semanticIds: live.semanticIds?.(String(session.id)),
            });
          }
          return recallBlock(store, session, optionsOrGetter);
        },
      }) as (() => void) | void,
    'dsh-mem: recall',
  );
}

/** The bounded block for one Session; empty for subagents and unknown directories. */
export function recallBlock(store: MemoryStore, session: PluginSession, options?: RecallOptions): string {
  const header = session.header;
  if (header.origin === 'subagent') return '';
  const cwd = header.cwd ?? '';
  if (cwd === '') return '';
  return recallBlockFor(store, { project: basename(cwd), excludeSessionId: String(session.id), ...options });
}

/** Project-scoped block, independent of any one Session — also the view's preview. */
export function recallBlockFor(store: MemoryStore, input: RecallInput): string {
  if (input.project === '') return '';
  const limit = clampLimit(input.limit);
  const now = Date.now();
  const from =
    typeof input.recencyDays === 'number' && Number.isFinite(input.recencyDays) && input.recencyDays > 0
      ? now - input.recencyDays * DAY_MS
      : undefined;

  const others = store.list({
    query: '',
    type: 'observations',
    kinds: [],
    project: input.project,
    excludeSessionId: input.excludeSessionId,
    from,
    limit: CANDIDATE_POOL,
    offset: 0,
    orderBy: 'date_desc',
  }).rows;
  const semantic = semanticMatches(store, input, from);
  const open = store.openWork(input.project, RECALL_WORK);
  if (others.length === 0 && semantic.length === 0 && open.length === 0) return '';

  const lines = ['[memory] Earlier work recorded in this directory. Open a row only when it is relevant:'];
  // Anchor the session summary to the chronologically latest other-session row before value reranking.
  const latest = others[0];
  const digest = latest?.sessionId === undefined || latest.sessionId === '' ? undefined : store.session(latest.sessionId);
  const summary = digest === undefined ? undefined : store.summary(digest.session_id);
  if (summary !== undefined && (summary.narrative !== '' || summary.request !== '')) {
    lines.push(`- last session: ${clamp(clean(summary.narrative !== '' ? summary.narrative : summary.request), 320)}`);
    if (summary.narrative === '' && summary.did !== '') lines.push(`- did: ${clamp(clean(summary.did), 110)}`);
    if (summary.narrative === '' && summary.learned !== '') lines.push(`- learned: ${clamp(clean(summary.learned), 110)}`);
    if (summary.next !== '') lines.push(`- next: ${clamp(clean(summary.next), 90)}`);
  } else if (digest !== undefined && digest.intent !== '') {
    lines.push(`- last session: ${clamp(clean(digest.intent), 110)}`);
  }
  if (open.length > 0) {
    lines.push(`- open: ${open.map((item) => clamp(clean(item.item), 70)).join(' · ')}`);
  }

  // A prompt-matched row is appended to the recency pool, then weighted by its semantic rank so the
  // tail of the semantic list still competes with value ranking instead of flooding the window.
  const boost = new Map<number, number>();
  semantic.forEach((record, index) => boost.set(record.id, SEMANTIC_TOP_WEIGHT / (1 + index)));
  const pool = [...others];
  const known = new Set(others.map((record) => record.id));
  for (const record of semantic) {
    if (known.has(record.id)) continue;
    known.add(record.id);
    pool.push(record);
  }
  const ranked = pool
    .map((record) => ({ record, score: scoreRecord(record, now) + (boost.get(record.id) ?? 0) }))
    .sort((a, b) => b.score - a.score || b.record.createdAt - a.record.createdAt || b.record.id - a.record.id)
    .slice(0, limit);

  const footer = 'Call mem_get_observations with these ids for details; mem_search covers the rest.';
  let usedChars = lines.join('\n').length;
  let added = false;
  for (const { record } of ranked) {
    const files = record.files.length > 0 ? ` (${record.files.length} files)` : '';
    const tokens = Math.max(10, Math.ceil((record.title.length + record.text.length) / 3));
    const line = `- #${record.id} ${record.kind} ${clamp(clean(record.title), 90)}${files} (~${tokens} tok)`;
    if (usedChars + 1 + line.length + 1 + footer.length > RECALL_CHARS) break;
    lines.push(line);
    added = true;
    usedChars += 1 + line.length;
  }
  // The footer only makes sense when an id above can actually be opened.
  if (added) lines.push(footer);
  return clamp(lines.join('\n'), RECALL_CHARS);
}

/** The prompt's semantic hits that still belong to this project, session scope and recency window. */
function semanticMatches(store: MemoryStore, input: RecallInput, from: number | undefined): Observation[] {
  const ids = input.semanticIds ?? [];
  if (ids.length === 0) return [];
  const byId = new Map(store.get(ids).map((record) => [record.id, record]));
  const matches: Observation[] = [];
  // Iterate the ids, not the rows: their order is the semantic rank the boost below depends on.
  for (const id of ids) {
    const record = byId.get(id);
    if (record === undefined || record.project !== input.project) continue;
    if (input.excludeSessionId !== undefined && record.sessionId === input.excludeSessionId) continue;
    if (from !== undefined && record.createdAt < from) continue;
    matches.push(record);
  }
  return matches;
}

function clampLimit(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return RECALL_RECORDS;
  return Math.max(1, Math.min(RECALL_LIMIT_MAX, Math.floor(value)));
}

function scoreRecord(record: Observation, now: number): number {
  const base = (KIND_WEIGHT[record.kind] ?? 1.0) + (record.source === 'agent' ? AGENT_BONUS : 0);
  const ageDays = Math.max(0, (now - record.createdAt) / DAY_MS);
  const recency = 1 / (1 + ageDays / HALF_LIFE_DAYS);
  // Keep 40% floor so high-value decisions outrank routine changes for weeks while still decaying.
  return base * (0.4 + 0.6 * recency);
}
