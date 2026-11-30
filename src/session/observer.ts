/**
 * Observer: one bounded model call per session window that turns the recent rows
 * into a short narrative. Off unless `observer` is enabled — this is the only
 * place the plugin spends tokens on its own.
 */

import type { PluginContext, PluginSession } from '../dsh/types.js';
import type { MemoryStore, Observation } from '../memory/types.js';
import { clamp, clean } from '../shared/text.js';

/** Real money: at most one call per session per window, and a hard output cap. */
const MIN_INTERVAL_MS = 60_000;
const MAX_CHARS = 400;
const MAX_ROWS = 8;
/** A hung model must not hold session teardown (`flushObserver`) forever. */
const OBSERVE_TIMEOUT_MS = 30_000;

export interface ObserveOptions {
  readonly immediate?: boolean;
}

interface PendingTask {
  readonly ctx: PluginContext;
  readonly store: MemoryStore;
  readonly session: PluginSession;
  readonly records: readonly Observation[];
  readonly timer: ReturnType<typeof setTimeout>;
}

const lastRun = new Map<string, number>();
const pending = new Map<string, PendingTask>();
/** The run currently writing this session's narrative; a newer run waits for it. */
const inFlight = new Map<string, Promise<void>>();
/** Bumped per run so a superseded run drops its stale narrative instead of overwriting. */
const generations = new Map<string, number>();

export async function observeTurn(
  ctx: PluginContext,
  store: MemoryStore,
  session: PluginSession,
  records: readonly Observation[],
  options?: ObserveOptions,
): Promise<void> {
  if (records.length === 0) return;
  const selection = ctx.agentDefaultModel?.currentSelection();
  if (selection === undefined || ctx.llm === undefined) return;

  const sessionId = String(session.id);
  const now = Date.now();
  const elapsed = now - (lastRun.get(sessionId) ?? 0);
  if (!options?.immediate && elapsed < MIN_INTERVAL_MS) {
    const prev = pending.get(sessionId);
    if (prev !== undefined) clearTimeout(prev.timer);
    const remaining = Math.max(1, MIN_INTERVAL_MS - elapsed);
    const timer = setTimeout(() => {
      void runPending(sessionId);
    }, remaining);
    timer.unref?.();
    pending.set(sessionId, { ctx, store, session, records, timer });
    return;
  }

  const queued = pending.get(sessionId);
  if (queued !== undefined) {
    clearTimeout(queued.timer);
    pending.delete(sessionId);
  }
  await runObserve(ctx, store, session, records);
}

/** Flush any trailing debounced observer task(s) now, e.g. on session end. */
export async function flushObserver(sessionId?: string, options?: { readonly end?: boolean }): Promise<void> {
  if (sessionId !== undefined) {
    const task = pending.get(sessionId);
    if (task !== undefined) {
      clearTimeout(task.timer);
      pending.delete(sessionId);
      await runWithLatest(sessionId, task);
    }
    const running = inFlight.get(sessionId);
    if (running !== undefined) await running;
    // Only a real session end retires the cooldown; a mid-session flush must keep it.
    if (options?.end === true) {
      lastRun.delete(sessionId);
      generations.delete(sessionId);
    }
    return;
  }
  const tasks = [...pending.entries()];
  for (const [id, task] of tasks) {
    clearTimeout(task.timer);
    pending.delete(id);
  }
  await Promise.all(tasks.map(([id, task]) => runWithLatest(id, task)));
  if (inFlight.size > 0) await Promise.all(inFlight.values());
}

/** Cancel all pending observer timers and reset throttle state on unload. */
export function stopObservers(): void {
  for (const task of pending.values()) clearTimeout(task.timer);
  pending.clear();
  lastRun.clear();
  generations.clear();
  inFlight.clear();
}

async function runPending(sessionId: string): Promise<void> {
  const task = pending.get(sessionId);
  if (task === undefined) return;
  pending.delete(sessionId);
  await runWithLatest(sessionId, task);
}

async function runWithLatest(sessionId: string, task: PendingTask): Promise<void> {
  let latest: readonly Observation[];
  try {
    const fresh = task.store.sessionRecords(sessionId, MAX_ROWS);
    latest = fresh.length > 0 ? fresh : task.records;
  } catch {
    return; // Store may already be closed when a trailing timer fires late.
  }
  await runObserve(task.ctx, task.store, task.session, latest);
}

function runObserve(
  ctx: PluginContext,
  store: MemoryStore,
  session: PluginSession,
  records: readonly Observation[],
): Promise<void> {
  if (records.length === 0) return Promise.resolve();
  const selection = ctx.agentDefaultModel?.currentSelection();
  const llm = ctx.llm;
  if (selection === undefined || llm === undefined) return Promise.resolve();

  const sessionId = String(session.id);
  const generation = (generations.get(sessionId) ?? 0) + 1;
  generations.set(sessionId, generation);
  const previous = inFlight.get(sessionId);

  const prompt = [
    'Summarize the work below for the memory of a future session in the same directory.',
    'Write 2-3 short sentences: what was requested, what was actually done, and what is still open.',
    'No headings, no bullet points, no code fences. Same language as the request.',
    '',
    ...records.slice(0, MAX_ROWS).map((record) => `- ${record.kind}: ${record.title}${record.files.length > 0 ? ` (${record.files.length} files)` : ''}`),
  ].join('\n');

  const task = (async (): Promise<void> => {
    if (previous !== undefined) await previous;
    if (generations.get(sessionId) !== generation) return; // a newer run owns the narrative slot
    lastRun.set(sessionId, Date.now());

    let text = '';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OBSERVE_TIMEOUT_MS);
    try {
      const stream = llm.stream({
        provider: selection.provider,
        model: selection.model,
        maxTokens: 300,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        signal: controller.signal,
      });
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
      }
    } catch {
      return; // Observer failures never surface: memory keeps working without it.
    } finally {
      clearTimeout(timer);
    }

    // A timed-out stream leaves partial prose, and a superseded one must not overwrite the newer run.
    if (controller.signal.aborted || generations.get(sessionId) !== generation) return;
    const narrative = clamp(clean(text), MAX_CHARS);
    if (narrative === '') return;
    try {
      const base = store.summary(sessionId);
      store.saveSummary({
        session_id: sessionId,
        request: base?.request ?? clean(session.header.cwd ?? ''),
        did: base?.did ?? '',
        learned: base?.learned ?? '',
        next: base?.next ?? '',
        narrative,
      });
    } catch {
      // Store closed mid-flight: ignore silently.
    }
  })();

  inFlight.set(sessionId, task);
  const cleanup = (): void => {
    if (inFlight.get(sessionId) === task) inFlight.delete(sessionId);
  };
  void task.then(cleanup, cleanup);
  return task;
}
