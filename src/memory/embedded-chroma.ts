/** Embedded Chroma adapter: JSON-lines over a provisioned Python bridge, started on first use and idled out. */

import type { EmbeddedRuntimeManager, RuntimeStatus } from './runtime.js';
import { formatSemanticDocument } from './semantic-index.js';
import type { Observation, SemanticHit, SemanticIndex, SemanticQueryOptions } from './types.js';

const DEFAULT_COLLECTION = 'dsh-mem';
const COLD_TIMEOUT_MS = 45_000; // first request imports chromadb and loads the embedding model from disk
const PREPARE_TIMEOUT_MS = 180_000; // prepare() may finish an embedding-model download, so it gets its own budget
const OP_TIMEOUT_MS = 8_000; // warm requests must not stall a memory search
const CLOSE_TIMEOUT_MS = 1_000; // close is best-effort; terminate() follows anyway
const DEFAULT_IDLE_TIMEOUT_MS = 300_000; // 5 min: release the Python heap between sessions
const SPAWN_GRACE_MS = 3_000;
const STDERR_MAX_BYTES = 32_768;
const STDERR_LOG_CHARS = 2_000;
const DOC_MAX = 8_000; // same bound as the remote index, so both clients send comparable documents

/** The slice of the host `subprocess` service this adapter needs; typed locally until dsh/types has it. */
export interface SpawnedProcessLike {
  readonly stdin: { write(chunk: string): unknown } | null;
  readonly stdout: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null;
  readonly stderr: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null;
  readonly done: Promise<unknown>;
  terminate(): void;
  waitForExit(): Promise<unknown>;
}

export interface SubprocessLike {
  resolveExecutable(command: string, env?: Record<string, string>, signal?: AbortSignal): string | Promise<string>;
  spawn(options: {
    argv: string[];
    cwd: string;
    stdio: {
      stdin: 'pipe';
      stdout: 'pipe';
      stderr: { maxBytes: number };
    };
    graceMs: number;
    env?: Record<string, string>;
  }): SpawnedProcessLike;
}

export interface EmbeddedSemanticIndexOptions {
  runtime: EmbeddedRuntimeManager;
  collection?: string;
  subprocess?: SubprocessLike;
  /** Tests can inject a channel when they run without the host service. */
  spawnFallback?: SubprocessLike;
  idleTimeoutMs?: number;
  logger?: { warn(message: string): void };
}

export interface EmbeddedSemanticIndex extends SemanticIndex {
  close(): Promise<void>;
  status(): RuntimeStatus;
  prepare(): Promise<boolean>;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface BridgeResponse {
  id?: number;
  ok?: boolean;
  error?: string;
  ids?: string[];
  distances?: number[];
}

export function createEmbeddedSemanticIndex(options: EmbeddedSemanticIndexOptions): EmbeddedSemanticIndex {
  const runtime = options.runtime;
  const collection = options.collection ?? DEFAULT_COLLECTION;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const channel = options.subprocess ?? options.spawnFallback;
  const pending = new Map<number, PendingRequest>();
  let child: SpawnedProcessLike | null = null;
  let starting: Promise<SpawnedProcessLike | null> | null = null;
  let buffer = '';
  let nextId = 1;
  let cold = true;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let warnedMissingChannel = false;

  function clearIdle(): void {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  }

  function armIdle(): void {
    clearIdle();
    if (child === null || !(idleTimeoutMs > 0)) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (pending.size === 0) void shutdown();
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  function rejectPending(error: Error): void {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  function onExit(exited: SpawnedProcessLike): void {
    if (child !== exited) return;
    child = null;
    cold = true;
    buffer = '';
    clearIdle();
    rejectPending(new Error('chroma bridge exited'));
  }

  function drain(): void {
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (line === '') continue;
      let message: BridgeResponse;
      try {
        message = JSON.parse(line) as BridgeResponse;
      } catch {
        continue;
      }
      if (typeof message.id !== 'number') continue;
      const entry = pending.get(message.id);
      if (entry === undefined) continue;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok === false) entry.reject(new Error(message.error ?? 'chroma bridge error'));
      else entry.resolve(message);
    }
  }

  function ensureProcess(): Promise<SpawnedProcessLike | null> {
    if (child !== null) return Promise.resolve(child);
    if (starting !== null) return starting;
    const ready = runtime.resolveReady();
    if (ready === null) return Promise.resolve(null); // not provisioned yet: never download here
    if (channel === undefined) {
      if (!warnedMissingChannel) {
        warnedMissingChannel = true;
        options.logger?.warn('[dsh-mem] embedded chroma needs the host subprocess service; semantic search stays off');
      }
      return Promise.resolve(null);
    }
    starting = (async () => {
      try {
        const python = await channel.resolveExecutable(ready.python);
        const spawned = channel.spawn({
          argv: [python, '-u', ready.bridge, ready.chromaDir, collection], // -u keeps the line protocol unbuffered
          cwd: ready.chromaDir,
          stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: STDERR_MAX_BYTES } },
          graceMs: SPAWN_GRACE_MS,
          env: {
            PYTHONIOENCODING: 'utf-8',
            PYTHONUNBUFFERED: '1',
            ...(runtime.hfEndpoint !== undefined ? { HF_ENDPOINT: runtime.hfEndpoint } : {}),
            DSH_MEM_MODELS_DIR: ready.modelsDir,
            DSH_MEM_CHROMA_CACHE_DIR: ready.chromaCacheDir,
          },
        });
        child = spawned;
        cold = true;
        buffer = '';
        spawned.stdout?.on('data', (chunk) => {
          buffer += chunk.toString();
          drain();
        });
        spawned.stderr?.on('data', (chunk) => {
          const text = chunk.toString().trim();
          if (text !== '') options.logger?.warn(`[dsh-mem] chroma bridge: ${text.slice(-STDERR_LOG_CHARS)}`);
        });
        void spawned.done.then(
          () => onExit(spawned),
          () => onExit(spawned),
        );
        armIdle();
        return spawned;
      } catch (caught) {
        const reason = caught instanceof Error ? caught.message : String(caught);
        options.logger?.warn(`[dsh-mem] embedded chroma failed to start: ${reason}`);
        return null;
      } finally {
        starting = null;
      }
    })();
    return starting;
  }

  async function shutdown(): Promise<void> {
    clearIdle();
    const exited = child;
    child = null;
    cold = true;
    buffer = '';
    rejectPending(new Error('chroma bridge stopped'));
    if (exited === null) return;
    try {
      exited.terminate();
    } catch {}
    try {
      await exited.waitForExit();
    } catch {}
  }

  function request<T>(op: string, args: Record<string, unknown>, timeout?: number): Promise<T> {
    const spawned = ensureProcess();
    return spawned.then((process) => {
      if (process === null || process.stdin === null) throw new Error('embedded chroma bridge is not running');
      const id = nextId++;
      const line = `${JSON.stringify({ id, op, ...args })}\n`;
      const wait = timeout ?? (cold ? COLD_TIMEOUT_MS : OP_TIMEOUT_MS);
      return new Promise<T>((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectPromise(new Error(`${op} timed out after ${wait}ms`));
          // A wedged bridge must not poison the next request.
          void shutdown();
        }, wait);
        timer.unref?.();
        pending.set(id, {
          resolve: (value) => {
            cold = false;
            resolvePromise(value as T);
          },
          reject: rejectPromise,
          timer,
        });
        clearIdle();
        try {
          process.stdin?.write(line);
        } catch (caught) {
          pending.delete(id);
          clearTimeout(timer);
          rejectPromise(caught instanceof Error ? caught : new Error(String(caught)));
        }
      });
    }).finally(() => {
      if (pending.size === 0) armIdle();
    });
  }

  async function available(): Promise<boolean> {
    if (runtime.resolveReady() === null) return false;
    try {
      // A stdin handle proves nothing: only a real round trip shows the bridge imported chromadb and answers.
      await request('ping', {});
      return true;
    } catch {
      return false;
    }
  }

  async function upsert(records: readonly Observation[]): Promise<boolean> {
    if (runtime.resolveReady() === null) return false;
    const rows = records.filter((record) => Number.isFinite(Number(record.id)));
    if (rows.length === 0) return false;
    try {
      await request('upsert', {
        ids: rows.map((record) => String(Number(record.id))), // Chroma ids are strings, the plugin's are numbers
        documents: rows.map((record) => formatSemanticDocument(record, DOC_MAX)),
        metadatas: rows.map((record) => ({ project: record.project, kind: record.kind, createdAt: record.createdAt || 0 })),
      });
      return true;
    } catch {
      return false;
    }
  }

  async function query(text: string, queryOptions: SemanticQueryOptions = {}): Promise<SemanticHit[]> {
    if (runtime.resolveReady() === null || text.trim() === '') return [];
    const nResults = Math.max(1, Math.floor(Number(queryOptions.limit) || 20));
    const where = buildWhere(queryOptions);
    try {
      const result = await request<BridgeResponse>('query', {
        text,
        n_results: nResults,
        ...(where !== undefined ? { where } : {}),
      });
      const ids = result.ids ?? [];
      const distances = result.distances ?? [];
      // Chroma returns a distance (lower is closer); callers rank score high-first.
      return ids
        .map((id, index) => ({
          id: Number(id),
          score: Number.isFinite(Number(distances[index])) ? 1 - Number(distances[index]) : 0,
        }))
        .filter((hit) => Number.isFinite(hit.id));
    } catch {
      return [];
    }
  }

  async function remove(ids: readonly number[]): Promise<boolean> {
    if (runtime.resolveReady() === null) return false;
    const list = ids.filter((id) => Number.isFinite(id)).map((id) => String(id));
    if (list.length === 0) return false;
    try {
      await request('delete', { ids: list });
      return true;
    } catch {
      return false;
    }
  }

  async function close(): Promise<void> {
    clearIdle();
    if (child !== null) {
      try {
        await request('close', {}, CLOSE_TIMEOUT_MS);
      } catch {}
    }
    await shutdown();
  }

  async function prepare(): Promise<boolean> {
    try {
      await options.runtime.prepare();
      // Provisioned files are not a working engine: force the chromadb import and default embedding model now,
      // so the first search never pays the cold start and a broken install surfaces here instead of silently.
      await request('ping', { warm: true }, PREPARE_TIMEOUT_MS);
      return true;
    } catch (caught) {
      const reason = caught instanceof Error ? caught.message : String(caught);
      options.logger?.warn(`[dsh-mem] embedded runtime preparation failed: ${reason}`);
      return false;
    }
  }

  return {
    // Creating the embedded index is the opt-in, so downloads may still be pending here.
    enabled: () => true,
    available,
    upsert,
    query,
    remove,
    close,
    status: () => options.runtime.status(),
    prepare,
  };
}

function buildWhere(options: SemanticQueryOptions): Record<string, unknown> | undefined {
  const clauses: Array<Record<string, unknown>> = [];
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
  if (clauses.length === 0) return undefined;
  return clauses.length === 1 ? clauses[0] : { $and: clauses };
}
