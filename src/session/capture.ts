/**
 * Turn capture: folds DSH `session/event` traffic into one observation per
 * working turn. Observes the log and never appends to it.
 */

import type { ContentBlock, PluginSession } from '../dsh/types.js';
import type { MemoryStore, SemanticIndex, TurnBuffer } from '../memory/types.js';
import { CMD_MAX, LIST_MAX, TEXT_MAX } from '../shared/limits.js';
import { clamp, clean, parseArgs, pickPath, projectOf, textOf } from '../shared/text.js';
import { buildSummary } from './summary.js';

const READ_TOOLS = new Set(['read', 'read_image']);
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch']);
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'shell']);
const SEARCH_TOOLS = new Set(['grep', 'glob']);
// Our own tools must not feed the memory they read from.
const OUR_TOOLS = new Set(['mem_search', 'mem_get_observations', 'mem_save', 'mem_timeline', 'mem_context']);

export type CaptureMode = 'normal' | 'chill';

export interface CaptureOptions {
  readonly mode?: CaptureMode;
  /** Runs on every non-empty user prompt, so a caller can prefetch semantic hits before assembly. */
  readonly onUserPrompt?: (sessionId: string, project: string, text: string) => void;
}

export interface SessionEventLike {
  readonly type: string;
  readonly seq: number;
  readonly data: unknown;
  readonly time?: number;
}

interface TurnStartData {
  readonly turn?: number;
}

interface UserMessageData {
  readonly content?: ContentBlock[];
}

interface ToolCallData {
  readonly name: string;
  readonly arguments: unknown;
}

interface ToolResultData {
  readonly message?: { readonly isError?: boolean; readonly content?: ContentBlock[] };
  readonly error?: { readonly message?: string };
}

export function capture(
  store: MemoryStore,
  turns: Map<string, TurnBuffer>,
  seen: Map<string, number>,
  session: PluginSession,
  event: SessionEventLike,
  chroma: SemanticIndex,
  options?: CaptureOptions,
): void {
  const sid = session.id;
  if (session.header.origin === 'subagent') return;
  if (event.seq <= (seen.get(sid) ?? -1)) return;
  seen.set(sid, event.seq);
  const mode: CaptureMode = options?.mode === 'chill' ? 'chill' : 'normal';

  switch (event.type) {
    case 'turn/start': {
      const previous = turns.get(sid);
      const previousAt = typeof event.time === 'number' && event.time > 0 ? event.time : Date.now();
      if (previous !== undefined) flushTurn(store, session, previous, chroma, previousAt, mode);
      const data = event.data as TurnStartData;
      turns.set(sid, newTurn(typeof data?.turn === 'number' ? data.turn : 0, event.seq));
      return;
    }
    case 'user/message': {
      const turn = buffer(turns, sid, event.seq);
      const data = event.data as UserMessageData;
      const text = clamp(clean(textOf(data?.content)), 2000);
      if (turn.intent === '') turn.intent = clamp(text, 200);
      if (text !== '') {
        const project = projectOf(session).project;
        store.savePrompt(sid, event.seq, project, text);
        options?.onUserPrompt?.(sid, project, text);
      }
      return;
    }
    case 'tool/call': {
      const data = event.data as ToolCallData;
      if (data?.name === 'todo_write') noteWork(store, session, data);
      noteCall(buffer(turns, sid, event.seq), data);
      return;
    }
    case 'tool/result': {
      const turn = turns.get(sid);
      if (turn !== undefined) noteResult(turn, event.data as ToolResultData);
      return;
    }
    case 'turn/end': {
      const turn = turns.get(sid);
      turns.delete(sid);
      const at = typeof event.time === 'number' && event.time > 0 ? event.time : Date.now();
      if (turn !== undefined) flushTurn(store, session, turn, chroma, at, mode);
      return;
    }
    case 'session/end': {
      // Flush a trailing turn that never saw `turn/end`; drop per-session state either way.
      const turn = turns.get(sid);
      turns.delete(sid);
      seen.delete(sid);
      const at = typeof event.time === 'number' && event.time > 0 ? event.time : Date.now();
      if (turn !== undefined) flushTurn(store, session, turn, chroma, at, mode);
      return;
    }
    default:
      return;
  }
}

function newTurn(turn: number, seq: number): TurnBuffer {
  return { turn, seq, intent: '', reads: new Set(), writes: new Set(), cmds: [], errors: [] };
}

function buffer(turns: Map<string, TurnBuffer>, sid: string, seq: number): TurnBuffer {
  let turn = turns.get(sid);
  if (turn === undefined) {
    turn = newTurn(0, seq);
    turns.set(sid, turn);
  }
  return turn;
}

function noteCall(turn: TurnBuffer, data: ToolCallData): void {
  if (typeof data?.name !== 'string' || OUR_TOOLS.has(data.name)) return;
  const args = parseArgs(data.arguments);
  const file = pickPath(args);
  if (READ_TOOLS.has(data.name) && file !== '') turn.reads.add(file);
  else if (WRITE_TOOLS.has(data.name) && file !== '') turn.writes.add(file);
  else if (SHELL_TOOLS.has(data.name) && typeof args.command === 'string') turn.cmds.push(clamp(clean(args.command), CMD_MAX));
  else if (SEARCH_TOOLS.has(data.name) && typeof args.pattern === 'string') turn.reads.add(clamp(clean(args.pattern), 80));
}

function noteResult(turn: TurnBuffer, data: ToolResultData): void {
  if (data?.error === undefined && data?.message?.isError !== true) return;
  const text = clean(textOf(data?.message?.content)) || clean(data?.error?.message ?? 'error') || 'error';
  turn.errors.push(clamp(text, CMD_MAX));
}

function flushTurn(
  store: MemoryStore,
  session: PluginSession,
  turn: TurnBuffer,
  chroma: SemanticIndex,
  at: number,
  mode: CaptureMode,
): void {
  const writes = [...turn.writes];
  const reads = [...turn.reads];
  if (writes.length === 0 && reads.length === 0 && turn.cmds.length === 0) return;
  // Chill mode drops pure read-only turns that lack user intent or touch at most one target.
  if (
    mode === 'chill' &&
    writes.length === 0 &&
    turn.cmds.length === 0 &&
    turn.errors.length === 0 &&
    (turn.intent === '' || reads.length <= 1)
  ) {
    return;
  }
  const { cwd, project } = projectOf(session);
  if (project === '') return;

  const title = titleOf(turn);
  const record = {
    project,
    cwd,
    sessionId: session.id,
    turn: turn.turn,
    kind: kindOf(turn),
    title,
    text: textOfTurn(turn, title),
    facts: [] as string[],
    files: writes.slice(0, LIST_MAX),
    reads: reads.slice(0, LIST_MAX),
    cmds: turn.cmds.slice(0, 10),
    source: 'auto' as const,
    createdAt: at,
  };
  const recordId = store.insert(record);
  store.saveSession(record.sessionId, { project, cwd, intent: turn.intent, origin: session.header.origin ?? '' });
  store.saveSummary(buildSummary(store, session));
  void chroma.upsert([{ ...record, id: recordId }]);
}

/** `todo_write` is the agent publishing its own open work; keep it until it is closed. */
function noteWork(store: MemoryStore, session: PluginSession, data: ToolCallData): void {
  const args = parseArgs(data.arguments);
  if (!Array.isArray(args.todos)) return;
  const project = projectOf(session).project;
  for (const raw of args.todos.slice(0, 30)) {
    if (raw === null || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const item = clamp(clean(entry.content), 120);
    const status = entry.status === 'completed' ? 'completed' : entry.status === 'in_progress' ? 'in_progress' : 'pending';
    store.setWorkItem(project, item, status, String(session.id));
  }
}

function kindOf(turn: TurnBuffer): 'bugfix' | 'change' | 'discovery' {
  if (turn.errors.length > 0) return 'bugfix';
  if (turn.writes.size > 0 || turn.cmds.length > 0) return 'change';
  return 'discovery';
}

function titleOf(turn: TurnBuffer): string {
  if (turn.intent !== '') return clamp(turn.intent, 80);
  if (turn.writes.size > 0) {
    const [first] = turn.writes;
    const name = String(first).split(/[\\/]/).filter(Boolean).pop() ?? String(first);
    return turn.writes.size > 1 ? `改动 ${name} 等 ${turn.writes.size} 个文件` : `改动 ${name}`;
  }
  if (turn.cmds.length > 0) return `运行 ${clamp(turn.cmds[0], 60)}`;
  if (turn.errors.length > 0) return `排查 ${clamp(turn.errors[0], 60)}`;
  return `查阅 ${clamp([...turn.reads][0] ?? '', 60)}`;
}

function textOfTurn(turn: TurnBuffer, title: string): string {
  const lines: string[] = [];
  if (turn.intent !== '' && turn.intent !== title) lines.push(`意图: ${clamp(turn.intent, 180)}`);
  if (turn.writes.size > 0) lines.push(`写入: ${[...turn.writes].slice(0, 8).join(', ')}`);
  if (turn.cmds.length > 0) lines.push(`命令: ${turn.cmds.slice(0, 3).join(' | ')}`);
  if (turn.errors.length > 0) lines.push(`报错: ${turn.errors.slice(0, 3).join(' | ')}`);
  if (turn.reads.size > 0) lines.push(`读取: ${[...turn.reads].slice(0, 8).join(', ')}`);
  return clamp(lines.join('\n'), TEXT_MAX);
}
