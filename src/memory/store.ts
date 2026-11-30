/**
 * SQLite store: observations, per-session digests, and FTS5 trigram search.
 * Derived data only — delete memory.db and the next turns rebuild it.
 */

import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { KINDS } from './types.js';
import type {
  DuplicateGroup,
  ExportBundle,
  FileStatRow,
  ImportResult,
  Kind,
  MemoryStore,
  NewObservation,
  Observation,
  PromptRow,
  SearchRequest,
  SessionDigest,
  SessionRow,
  StoreStats,
  Summary,
  SummaryInput,
  WorkItem,
  WorkStatus,
} from './types.js';
import { COSINE_THRESHOLD, MIN_PROJECT_DOCS, MIN_SHARED_TOKENS, VETO_DF, classifyPair, exactTitleMatch, idf, tokenizeTitle } from './dedup.js';
import { LIST_MAX } from '../shared/limits.js';
import { clean } from '../shared/text.js';
/** Hard cap on stored rows; oldest rows are pruned first. */
const MAX_RECORDS = 5000;
/** Bound fileStats aggregation to the newest rows so large stores stay fast. */
const FILE_STATS_SCAN_LIMIT = 2000;
const FILE_STATS_DEFAULT_LIMIT = 50;
const FILE_STATS_MAX_LIMIT = 200;
/** Chunk size for SQLite IN clauses to stay well below host parameter limits. */
const SQL_IN_CHUNK = 500;

const SCHEMA_VERSION = 1;
const JSON_COLUMNS = ['facts', 'files', 'reads', 'cmds'] as const;
type Param = string | number | null;

const DDL = `
CREATE TABLE IF NOT EXISTS observations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project    TEXT    NOT NULL,
  cwd        TEXT    NOT NULL DEFAULT '',
  session_id TEXT    NOT NULL DEFAULT '',
  turn       INTEGER NOT NULL DEFAULT 0,
  kind       TEXT    NOT NULL,
  title      TEXT    NOT NULL,
  text       TEXT    NOT NULL DEFAULT '',
  facts      TEXT    NOT NULL DEFAULT '[]',
  files      TEXT    NOT NULL DEFAULT '[]',
  reads      TEXT    NOT NULL DEFAULT '[]',
  cmds       TEXT    NOT NULL DEFAULT '[]',
  source     TEXT    NOT NULL DEFAULT 'auto',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS observations_project ON observations(project, created_at DESC);
CREATE INDEX IF NOT EXISTS observations_kind    ON observations(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS observations_session ON observations(session_id);
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  project    TEXT    NOT NULL DEFAULT '',
  cwd        TEXT    NOT NULL DEFAULT '',
  intent     TEXT    NOT NULL DEFAULT '',
  watermark  INTEGER NOT NULL DEFAULT -1,
  updated_at INTEGER NOT NULL DEFAULT 0,
  origin     TEXT    NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS summaries (
  session_id TEXT PRIMARY KEY,
  request    TEXT    NOT NULL DEFAULT '',
  did        TEXT    NOT NULL DEFAULT '',
  learned    TEXT    NOT NULL DEFAULT '',
  next_step  TEXT    NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS prompts (
  session_id TEXT    NOT NULL,
  seq        INTEGER NOT NULL,
  project    TEXT    NOT NULL DEFAULT '',
  text       TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, seq)
);
CREATE INDEX IF NOT EXISTS prompts_project ON prompts(project, created_at DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS prompts_fts USING fts5(
  text, content='prompts', content_rowid='rowid', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS prompts_ai AFTER INSERT ON prompts BEGIN
  INSERT INTO prompts_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TABLE IF NOT EXISTS work_state (
  project    TEXT    NOT NULL,
  item       TEXT    NOT NULL,
  status     TEXT    NOT NULL,
  session_id TEXT    NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project, item)
);
CREATE TABLE IF NOT EXISTS dedup_df (
  project TEXT    NOT NULL,
  token   TEXT    NOT NULL,
  df      INTEGER NOT NULL,
  PRIMARY KEY (project, token)
);
CREATE TABLE IF NOT EXISTS dedup_docs (
  project TEXT PRIMARY KEY,
  docs    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS observations_fts USING fts5(
  title, text, files, reads,
  content='observations', content_rowid='id',
  tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS observations_ai AFTER INSERT ON observations BEGIN
  INSERT INTO observations_fts(rowid, title, text, files, reads)
  VALUES (new.id, new.title, new.text, new.files, new.reads);
END;
CREATE TRIGGER IF NOT EXISTS observations_ad AFTER DELETE ON observations BEGIN
  INSERT INTO observations_fts(observations_fts, rowid, title, text, files, reads)
  VALUES ('delete', old.id, old.title, old.text, old.files, old.reads);
END;
CREATE TRIGGER IF NOT EXISTS observations_au AFTER UPDATE ON observations BEGIN
  INSERT INTO observations_fts(observations_fts, rowid, title, text, files, reads)
  VALUES ('delete', old.id, old.title, old.text, old.files, old.reads);
  INSERT INTO observations_fts(rowid, title, text, files, reads)
  VALUES (new.id, new.title, new.text, new.files, new.reads);
END;
`;

/** One raw row as node:sqlite hands it back; decoded below. */
type DbRow = Record<string, string | number | null>;

export function openMemoryStore(options: { dir: string; maxRecords?: number }): MemoryStore {
  mkdirSync(options.dir, { recursive: true });
  const file = join(options.dir, 'memory.db');
  const maxRecords = options.maxRecords ?? MAX_RECORDS;
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 3000');
  db.exec(DDL);
  const ftsColumns = statement('PRAGMA table_info(observations_fts)').all() as DbRow[];
  if (!ftsColumns.some((column) => column.name === 'reads')) {
    // Rebuild before any startup DELETE/UPDATE on `observations` fires the new `reads`-aware triggers.
    db.exec(`
      DROP TRIGGER IF EXISTS observations_ai;
      DROP TRIGGER IF EXISTS observations_ad;
      DROP TRIGGER IF EXISTS observations_au;
      DROP TABLE IF EXISTS observations_fts;
      CREATE VIRTUAL TABLE observations_fts USING fts5(
        title, text, files, reads,
        content='observations', content_rowid='id',
        tokenize='trigram'
      );
      CREATE TRIGGER observations_ai AFTER INSERT ON observations BEGIN
        INSERT INTO observations_fts(rowid, title, text, files, reads)
        VALUES (new.id, new.title, new.text, new.files, new.reads);
      END;
      CREATE TRIGGER observations_ad AFTER DELETE ON observations BEGIN
        INSERT INTO observations_fts(observations_fts, rowid, title, text, files, reads)
        VALUES ('delete', old.id, old.title, old.text, old.files, old.reads);
      END;
      CREATE TRIGGER observations_au AFTER UPDATE ON observations BEGIN
        INSERT INTO observations_fts(observations_fts, rowid, title, text, files, reads)
        VALUES ('delete', old.id, old.title, old.text, old.files, old.reads);
        INSERT INTO observations_fts(rowid, title, text, files, reads)
        VALUES (new.id, new.title, new.text, new.files, new.reads);
      END;
      INSERT INTO observations_fts(observations_fts) VALUES('rebuild');
    `);
  }
  const sessionColumns = statement('PRAGMA table_info(sessions)').all() as DbRow[];
  if (!sessionColumns.some((column) => column.name === 'origin')) {
    db.exec("ALTER TABLE sessions ADD COLUMN origin TEXT NOT NULL DEFAULT ''");
  }
  // One-off: before the capture skip existed, subagent child Sessions (bare UUID ids)
  // were indexed. Top-level Sessions always use the `session-` prefix.
  if (get("SELECT value FROM meta WHERE key = 'purged-subagents'") === undefined) {
    const removed = statement("DELETE FROM observations WHERE session_id NOT LIKE 'session-%'").run();
    statement("DELETE FROM sessions WHERE session_id NOT LIKE 'session-%'").run();
    run("INSERT INTO meta (key, value) VALUES ('purged-subagents', ?)", String(removed.changes ?? 0));
  }
  const summaryColumns = statement('PRAGMA table_info(summaries)').all() as DbRow[];
  if (!summaryColumns.some((column) => column.name === 'narrative')) {
    db.exec("ALTER TABLE summaries ADD COLUMN narrative TEXT NOT NULL DEFAULT ''");
  }
  if (get("SELECT value FROM meta WHERE key = 'schema'") === undefined) {
    run("INSERT INTO meta (key, value) VALUES ('schema', ?)", String(SCHEMA_VERSION));
  }

  const store: MemoryStore = {
    file,
    insert,
    get: read,
    list,
    timeline,
    stats,
    projects,
    fileStats,
    exportBundle,
    importBundle,
    saveSession,
    session,
    remove,
    update,
    mergeNotes,
    duplicateGroups,
    nearNote,
    sessionRecords,
    savePrompt,
    searchPrompts,
    setWorkItem,
    openWork,
    sessionSummaries,
    saveSummary,
    summary,
    close: () => db.close(),
  };
  migrateJsonCache(store, options.dir);
  return store;

  function statement(sql: string): StatementSync {
    return db.prepare(sql);
  }

  function get(sql: string, ...params: Param[]): DbRow | undefined {
    return statement(sql).get(...params) as DbRow | undefined;
  }

  function run(sql: string, ...params: Param[]): { lastInsertRowid: number } {
    const info = statement(sql).run(...params);
    return { lastInsertRowid: Number(info.lastInsertRowid) };
  }

  function deleteByIds(ids: readonly number[]): number {
    let changes = 0;
    for (let index = 0; index < ids.length; index += SQL_IN_CHUNK) {
      const chunk = ids.slice(index, index + SQL_IN_CHUNK);
      const marks = chunk.map(() => '?').join(',');
      const info = statement(`DELETE FROM observations WHERE id IN (${marks})`).run(...chunk);
      changes += Number(info.changes);
    }
    return changes;
  }

  function insertRaw(record: NewObservation): number {
    const { lastInsertRowid } = run(
      `INSERT INTO observations (project, cwd, session_id, turn, kind, title, text, facts, files, reads, cmds, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.project,
      record.cwd,
      record.sessionId,
      record.turn,
      record.kind,
      record.title,
      record.text,
      JSON.stringify(record.facts),
      JSON.stringify(record.files),
      JSON.stringify(record.reads),
      JSON.stringify(record.cmds),
      record.source,
      record.createdAt,
    );
    if (record.source === 'agent') indexTitle(record.project, record.title);
    return lastInsertRowid;
  }

  function pruneExcess(): number[] {
    const excess = Number(get('SELECT count(*) AS n FROM observations')?.n ?? 0) - maxRecords;
    if (excess <= 0) return [];
    const doomed = statement('SELECT * FROM observations ORDER BY created_at ASC, id ASC LIMIT ?').all(
      Math.floor(excess),
    ) as DbRow[];
    const doomedIds: number[] = [];
    for (const row of doomed) {
      const dropped = decode(row);
      if (dropped.source === 'agent') unindexTitle(dropped.project, dropped.title);
      doomedIds.push(dropped.id);
    }
    deleteByIds(doomedIds);
    return doomedIds;
  }

  function insert(record: NewObservation): number {
    const id = insertRaw(record);
    pruneExcess();
    return id;
  }

  function read(ids: readonly number[]): Observation[] {
    if (ids.length === 0) return [];
    if (ids.length <= SQL_IN_CHUNK) {
      const marks = ids.map(() => '?').join(',');
      const rows = statement(`SELECT * FROM observations WHERE id IN (${marks}) ORDER BY created_at DESC`).all(
        ...ids,
      ) as DbRow[];
      return rows.map(decode);
    }
    const rows: DbRow[] = [];
    for (let index = 0; index < ids.length; index += SQL_IN_CHUNK) {
      const chunk = ids.slice(index, index + SQL_IN_CHUNK);
      const marks = chunk.map(() => '?').join(',');
      rows.push(...(statement(`SELECT * FROM observations WHERE id IN (${marks})`).all(...chunk) as DbRow[]));
    }
    return rows.map(decode).sort((a, b) => b.createdAt - a.createdAt);
  }

  function list(request: SearchRequest): { rows: Observation[]; total: number } {
    const where: string[] = [];
    const params: Param[] = [];
    let from = 'observations o';
    let rank: string | null = null;

    if (request.query !== '') {
      // Rows keep files as JSON-escaped Windows paths, so a path query compares slash-normalized columns.
      const normalized = /[\\/]/.test(request.query) ? normalizeFilePath(request.query).toLowerCase() : '';
      const pathNeedle = normalized === '' ? '' : `%${escapeLike(normalized)}%`;
      if (request.query.length >= 3) {
        if (pathNeedle !== '') {
          // MATCH cannot be OR-ed inside a join: keep it as a rowid subquery and leave rank null for date order.
          where.push(
            "(o.id IN (SELECT rowid FROM observations_fts WHERE observations_fts MATCH ?) OR lower(replace(replace(o.files, '\\', '/'), '//', '/')) LIKE ? ESCAPE '\\' OR lower(replace(replace(o.reads, '\\', '/'), '//', '/')) LIKE ? ESCAPE '\\')",
          );
          params.push(`"${request.query.replaceAll('"', '""')}"`, pathNeedle, pathNeedle);
        } else {
          // Trigram MATCH covers CJK and latin substrings; quote so FTS cannot parse the query as syntax.
          from = 'observations o JOIN observations_fts f ON f.rowid = o.id';
          where.push('observations_fts MATCH ?');
          params.push(`"${request.query.replaceAll('"', '""')}"`);
          rank = 'bm25(observations_fts)';
        }
      } else {
        // Trigram needs three characters, so a two-character CJK term scans instead.
        const pattern = `%${escapeLike(request.query)}%`;
        const fileNeedle = pathNeedle === '' ? pattern : pathNeedle;
        if (pathNeedle === '') {
          where.push("(o.title LIKE ? ESCAPE '\\' OR o.text LIKE ? ESCAPE '\\' OR o.files LIKE ? ESCAPE '\\' OR o.reads LIKE ? ESCAPE '\\')");
        } else {
          where.push("(o.title LIKE ? ESCAPE '\\' OR o.text LIKE ? ESCAPE '\\' OR lower(replace(replace(o.files, '\\', '/'), '//', '/')) LIKE ? ESCAPE '\\' OR lower(replace(replace(o.reads, '\\', '/'), '//', '/')) LIKE ? ESCAPE '\\')");
        }
        params.push(pattern, pattern, fileNeedle, fileNeedle);
      }
    }
    if (request.project !== '') {
      where.push('o.project = ?');
      params.push(request.project);
    }
    if (request.sessionId !== undefined && request.sessionId !== '') {
      where.push('o.session_id = ?');
      params.push(request.sessionId);
    }
    if (request.excludeSessionId !== undefined && request.excludeSessionId !== '') {
      where.push('o.session_id <> ?');
      params.push(request.excludeSessionId);
    }
    if (request.kinds.length > 0) {
      where.push(`o.kind IN (${request.kinds.map(() => '?').join(',')})`);
      params.push(...request.kinds);
    }
    if (request.from !== undefined) {
      where.push('o.created_at >= ?');
      params.push(request.from);
    }
    if (request.to !== undefined) {
      where.push('o.created_at <= ?');
      params.push(request.to);
    }

    const clause = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`;
    const total = Number(get(`SELECT count(*) AS n FROM ${from}${clause}`, ...params)?.n ?? 0);
    const order =
      rank !== null && request.orderBy === 'relevance'
        ? `${rank} ASC, o.created_at DESC`
        : request.orderBy === 'date_asc'
          ? 'o.created_at ASC, o.id ASC'
          : 'o.created_at DESC, o.id DESC';
    const rows = statement(`SELECT o.* FROM ${from}${clause} ORDER BY ${order} LIMIT ? OFFSET ?`).all(
      ...params,
      request.limit,
      request.offset,
    ) as DbRow[];
    return { rows: rows.map(decode), total };
  }

  function timeline(input: { anchor: number; depthBefore?: number; depthAfter?: number }): Observation[] {
    const center = get('SELECT * FROM observations WHERE id = ?', input.anchor);
    if (center === undefined) return [];
    const before = statement(
      `SELECT * FROM observations WHERE project = ? AND (created_at < ? OR (created_at = ? AND id < ?))
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    ).all(
      String(center.project),
      Number(center.created_at),
      Number(center.created_at),
      Number(center.id),
      Math.max(0, input.depthBefore ?? 3),
    ) as DbRow[];
    const after = statement(
      `SELECT * FROM observations WHERE project = ? AND (created_at > ? OR (created_at = ? AND id > ?))
       ORDER BY created_at ASC, id ASC LIMIT ?`,
    ).all(
      String(center.project),
      Number(center.created_at),
      Number(center.created_at),
      Number(center.id),
      Math.max(0, input.depthAfter ?? 3),
    ) as DbRow[];
    return [...before.reverse(), center, ...after].map(decode);
  }

  function stats(days: number): StoreStats {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const buckets = [];
    for (let index = days - 1; index >= 0; index -= 1) {
      buckets.push({ day: dayKey(today.getTime() - index * 86_400_000), count: 0 });
    }
    const byDay = new Map(buckets.map((bucket) => [bucket.day, bucket]));
    const from = today.getTime() - (days - 1) * 86_400_000;
    const rows = statement('SELECT created_at FROM observations WHERE created_at >= ?').all(from) as DbRow[];
    for (const row of rows) {
      const bucket = byDay.get(dayKey(Number(row.created_at)));
      if (bucket !== undefined) bucket.count += 1;
    }
    return {
      days: buckets,
      kinds: statement('SELECT kind, count(*) AS count FROM observations GROUP BY kind').all() as Array<{
        kind: Kind;
        count: number;
      }>,
      total: Number(get('SELECT count(*) AS n FROM observations')?.n ?? 0),
    };
  }

  function projects(): Array<{ project: string; count: number }> {
    return statement('SELECT project, count(*) AS count FROM observations GROUP BY project ORDER BY count DESC').all() as Array<{
      project: string;
      count: number;
    }>;
  }

  function fileStats(
    request: { project?: string; sessionId?: string; kinds?: Kind[]; from?: number; query?: string; limit?: number } = {},
  ): {
    rows: FileStatRow[];
    total: number;
  } {
    const where: string[] = [];
    const params: Param[] = [];
    if (typeof request.project === 'string' && request.project !== '') {
      where.push('project = ?');
      params.push(request.project);
    }
    if (typeof request.sessionId === 'string' && request.sessionId !== '') {
      where.push('session_id = ?');
      params.push(request.sessionId);
    }
    if (Array.isArray(request.kinds) && request.kinds.length > 0) {
      where.push(`kind IN (${request.kinds.map(() => '?').join(',')})`);
      params.push(...request.kinds);
    }
    if (typeof request.from === 'number' && Number.isFinite(request.from)) {
      where.push('created_at >= ?');
      params.push(request.from);
    }
    const clause = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`;
    const rows = statement(`SELECT * FROM observations${clause} ORDER BY created_at DESC, id DESC LIMIT ?`).all(
      ...params,
      FILE_STATS_SCAN_LIMIT,
    ) as DbRow[];

    const byPath = new Map<string, FileStatRow>();
    const touch = (key: string, displayPath: string, record: Observation, field: 'writes' | 'reads'): void => {
      let entry = byPath.get(key);
      if (entry === undefined) {
        entry = {
          path: displayPath,
          writes: 0,
          reads: 0,
          lastAt: record.createdAt,
          latestId: record.id,
          latestTitle: record.title,
          kind: record.kind,
        };
        byPath.set(key, entry);
      } else if (record.createdAt > entry.lastAt || (record.createdAt === entry.lastAt && record.id > entry.latestId)) {
        entry.lastAt = record.createdAt;
        entry.latestId = record.id;
        entry.latestTitle = record.title;
        entry.kind = record.kind;
      }
      entry[field] += 1;
    };

    for (const raw of rows) {
      const record = decode(raw);
      const seenWrites = new Set<string>();
      for (const rawFile of record.files) {
        const normalized = normalizeFilePath(rawFile);
        if (normalized === '') continue;
        const key = filePathKey(normalized);
        if (seenWrites.has(key)) continue;
        seenWrites.add(key);
        touch(key, normalized, record, 'writes');
      }
      const seenReads = new Set<string>();
      // `reads` also holds grep/glob patterns; keep only path-like entries here.
      for (const rawRead of record.reads) {
        const normalized = normalizeFilePath(rawRead);
        if (!looksLikePath(normalized)) continue;
        const key = filePathKey(normalized);
        if (seenReads.has(key)) continue;
        seenReads.add(key);
        touch(key, normalized, record, 'reads');
      }
    }

    const needle = (request.query ?? '').trim().toLowerCase();
    const matched = [...byPath.values()]
      .filter((entry) => needle === '' || entry.path.toLowerCase().includes(needle))
      .sort((a, b) => b.lastAt - a.lastAt || b.latestId - a.latestId);
    const limit = Math.max(1, Math.min(FILE_STATS_MAX_LIMIT, Math.floor(Number(request.limit) || FILE_STATS_DEFAULT_LIMIT)));
    return { rows: matched.slice(0, limit), total: matched.length };
  }

  function bySessionIds(table: 'sessions' | 'summaries' | 'prompts', orderBy: string, sessionIds: readonly string[]): DbRow[] {
    if (sessionIds.length === 0) return [];
    const rows: DbRow[] = [];
    for (let index = 0; index < sessionIds.length; index += SQL_IN_CHUNK) {
      const chunk = sessionIds.slice(index, index + SQL_IN_CHUNK);
      const marks = chunk.map(() => '?').join(',');
      rows.push(
        ...(statement(`SELECT * FROM ${table} WHERE session_id IN (${marks}) ORDER BY ${orderBy}`).all(...chunk) as DbRow[]),
      );
    }
    return rows;
  }

  function exportBundle(request: { project?: string; query?: string } = {}): ExportBundle {
    const project = typeof request.project === 'string' ? request.project.trim() : '';
    const query = typeof request.query === 'string' ? request.query.trim() : '';
    if (project === '' && query === '') {
      return {
        version: 1,
        exportedAt: Date.now(),
        observations: (statement('SELECT * FROM observations ORDER BY created_at ASC, id ASC').all() as DbRow[]).map(decode),
        sessions: (statement('SELECT * FROM sessions ORDER BY updated_at ASC').all() as DbRow[]).map(decodeSession),
        summaries: (statement('SELECT * FROM summaries ORDER BY updated_at ASC').all() as DbRow[]).map(decodeSummary),
        prompts: (statement('SELECT * FROM prompts ORDER BY created_at ASC, seq ASC').all() as DbRow[]).map(decodePrompt),
      };
    }

    const observations = list({
      query,
      type: 'observations',
      kinds: [],
      project,
      limit: Math.max(maxRecords, 100_000),
      offset: 0,
      orderBy: 'date_asc',
    }).rows;
    const sessionIds = [...new Set(observations.map((row) => row.sessionId).filter((sid) => sid !== ''))];
    return {
      version: 1,
      exportedAt: Date.now(),
      observations,
      sessions: bySessionIds('sessions', 'updated_at ASC', sessionIds).map(decodeSession),
      summaries: bySessionIds('summaries', 'updated_at ASC', sessionIds).map(decodeSummary),
      prompts: bySessionIds('prompts', 'created_at ASC, seq ASC', sessionIds).map(decodePrompt),
    };
  }

  function importBundle(bundle: ExportBundle): ImportResult {
    if (bundle === null || typeof bundle !== 'object' || bundle.version !== 1) {
      throw new Error(`Unsupported export bundle version: ${String((bundle as { version?: unknown } | null)?.version)}`);
    }
    const insertedIds: number[] = [];
    let skipped = 0;
    let inTx = false;

    try {
      db.exec('BEGIN IMMEDIATE');
      inTx = true;
      const insertSession = statement(
        `INSERT OR IGNORE INTO sessions (session_id, project, cwd, intent, watermark, updated_at, origin)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const item of Array.isArray(bundle.sessions) ? bundle.sessions : []) {
        if (item === null || typeof item !== 'object' || typeof item.session_id !== 'string' || item.session_id === '') continue;
        insertSession.run(
          item.session_id,
          typeof item.project === 'string' ? item.project : '',
          typeof item.cwd === 'string' ? item.cwd : '',
          typeof item.intent === 'string' ? clean(item.intent) : '',
          finiteNumber(item.watermark, -1),
          finiteNumber(item.updated_at, Date.now()),
          typeof item.origin === 'string' ? item.origin : '',
        );
      }

      const insertSummary = statement(
        `INSERT OR IGNORE INTO summaries (session_id, request, did, learned, next_step, narrative, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const item of Array.isArray(bundle.summaries) ? bundle.summaries : []) {
        if (item === null || typeof item !== 'object' || typeof item.session_id !== 'string' || item.session_id === '') continue;
        insertSummary.run(
          item.session_id,
          typeof item.request === 'string' ? clean(item.request) : '',
          typeof item.did === 'string' ? clean(item.did) : '',
          typeof item.learned === 'string' ? clean(item.learned) : '',
          typeof item.next === 'string' ? clean(item.next) : '',
          typeof item.narrative === 'string' ? clean(item.narrative) : '',
          finiteNumber(item.updated_at, Date.now()),
        );
      }

      const insertPrompt = statement(
        `INSERT INTO prompts (session_id, seq, project, text, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id, seq) DO NOTHING`,
      );
      for (const item of Array.isArray(bundle.prompts) ? bundle.prompts : []) {
        if (
          item === null ||
          typeof item !== 'object' ||
          typeof item.session_id !== 'string' ||
          item.session_id === '' ||
          typeof item.seq !== 'number' ||
          !Number.isFinite(item.seq)
        ) {
          continue;
        }
        insertPrompt.run(
          item.session_id,
          item.seq,
          typeof item.project === 'string' ? item.project : '',
          typeof item.text === 'string' ? clean(item.text) : '',
          finiteNumber(item.created_at, Date.now()),
        );
      }

      const dupBySession = statement(
        'SELECT 1 FROM observations WHERE project = ? AND session_id = ? AND turn = ? AND title = ? LIMIT 1',
      );
      const dupAutoNoSession = statement(
        "SELECT 1 FROM observations WHERE project = ? AND session_id = '' AND source = 'auto' AND turn = ? AND title = ? AND created_at = ? LIMIT 1",
      );
      const agentTitlesByProject = new Map<string, string[]>();
      const agentTitlesFor = (project: string): string[] => {
        let titles = agentTitlesByProject.get(project);
        if (titles === undefined) {
          titles = (
            statement("SELECT title FROM observations WHERE project = ? AND source = 'agent'").all(project) as DbRow[]
          ).map((row) => String(row.title));
          agentTitlesByProject.set(project, titles);
        }
        return titles;
      };

      for (const item of Array.isArray(bundle.observations) ? bundle.observations : []) {
        if (item === null || typeof item !== 'object' || typeof item.project !== 'string' || typeof item.title !== 'string') {
          skipped += 1;
          continue;
        }
        const project = item.project;
        const sessionId = typeof item.sessionId === 'string' ? item.sessionId : '';
        const turn = finiteNumber(item.turn, 0);
        const title = clean(item.title);
        const source: 'auto' | 'agent' = item.source === 'agent' ? 'agent' : 'auto';
        const createdAt = finiteNumber(item.createdAt, Date.now());

        if (sessionId !== '' && dupBySession.get(project, sessionId, turn, title) !== undefined) {
          skipped += 1;
          continue;
        }
        if (
          sessionId === '' &&
          source === 'auto' &&
          dupAutoNoSession.get(project, turn, title, createdAt) !== undefined
        ) {
          skipped += 1;
          continue;
        }
        if (source === 'agent' && agentTitlesFor(project).some((existing) => exactTitleMatch(existing, title))) {
          skipped += 1;
          continue;
        }

        const kind = KINDS.includes(item.kind) ? item.kind : 'change';
        const id = insertRaw({
          project,
          cwd: typeof item.cwd === 'string' ? item.cwd : '',
          sessionId,
          turn,
          kind,
          title,
          text: typeof item.text === 'string' ? clean(item.text) : '',
          facts: Array.isArray(item.facts) ? item.facts.filter(isString).map((fact) => clean(fact)) : [],
          files: Array.isArray(item.files) ? item.files.filter(isString) : [],
          reads: Array.isArray(item.reads) ? item.reads.filter(isString) : [],
          cmds: Array.isArray(item.cmds) ? item.cmds.filter(isString) : [],
          source,
          createdAt,
        });
        if (source === 'agent') agentTitlesFor(project).push(title);
        insertedIds.push(id);
      }

      const pruned = new Set(pruneExcess());
      const importedIds = insertedIds.filter((id) => !pruned.has(id));
      db.exec('COMMIT');
      inTx = false;
      return { imported: importedIds.length, skipped, importedIds };
    } catch (error) {
      if (inTx) db.exec('ROLLBACK');
      throw error;
    }
  }

  function saveSession(
    sessionId: string,
    patch: { project?: string; cwd?: string; intent?: string; origin?: string },
  ): void {
    run(
      `INSERT INTO sessions (session_id, project, cwd, intent, watermark, updated_at, origin)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         project = excluded.project,
         cwd = excluded.cwd,
         intent = CASE WHEN sessions.intent = '' THEN excluded.intent ELSE sessions.intent END,
         updated_at = excluded.updated_at,
         origin = CASE WHEN excluded.origin = '' THEN sessions.origin ELSE excluded.origin END`,
      sessionId,
      patch.project ?? '',
      patch.cwd ?? '',
      patch.intent ?? '',
      -1,
      Date.now(),
      patch.origin ?? '',
    );
  }

  function session(sessionId: string): SessionDigest | undefined {
    return get('SELECT * FROM sessions WHERE session_id = ?', sessionId) as SessionDigest | undefined;
  }

  function remove(ids: readonly number[]): number {
    if (ids.length === 0) return 0;
    const unique = [...new Set(ids)];
    for (const record of read(unique)) {
      if (record.source === 'agent') unindexTitle(record.project, record.title);
    }
    return deleteByIds(unique);
  }

  function update(id: number, patch: { title?: string; text?: string; facts?: string[]; files?: string[] }): void {
    const [current] = read([id]);
    if (current === undefined) return;
    const renamed = current.source === 'agent' && patch.title !== undefined && patch.title !== current.title;
    if (renamed) unindexTitle(current.project, current.title);
    run(
      'UPDATE observations SET title = ?, text = ?, facts = ?, files = ? WHERE id = ?',
      patch.title ?? current.title,
      patch.text ?? current.text,
      JSON.stringify(patch.facts ?? current.facts),
      JSON.stringify(patch.files ?? current.files),
      id,
    );
    if (renamed && patch.title !== undefined) indexTitle(current.project, patch.title);
  }

  function projectDocs(project: string): number {
    return Number(get('SELECT docs FROM dedup_docs WHERE project = ?', project)?.docs ?? 0);
  }

  function idfFnFor(project: string): (token: string) => number {
    const docs = projectDocs(project);
    const dfMap = new Map<string, number>();
    for (const row of statement('SELECT token, df FROM dedup_df WHERE project = ?').all(project) as DbRow[]) {
      dfMap.set(String(row.token), Number(row.df));
    }
    return (token) => idf(dfMap.get(token) ?? 0, docs);
  }

  function thresholdsFor(project: string): { cosineThreshold: number; vetoThetaIdf: number; minSharedTokens: number } {
    return {
      cosineThreshold: COSINE_THRESHOLD,
      vetoThetaIdf: idf(VETO_DF, projectDocs(project)),
      minSharedTokens: MIN_SHARED_TOKENS,
    };
  }

  /** Titles are indexed only for agent notes: those are the only merge candidates. */
  function indexTitle(project: string, title: string): void {
    run(
      `INSERT INTO dedup_docs (project, docs) VALUES (?, 1)
       ON CONFLICT(project) DO UPDATE SET docs = docs + 1`,
      project,
    );
    for (const token of new Set(tokenizeTitle(title))) {
      run(
        `INSERT INTO dedup_df (project, token, df) VALUES (?, ?, 1)
         ON CONFLICT(project, token) DO UPDATE SET df = df + 1`,
        project,
        token,
      );
    }
  }

  function unindexTitle(project: string, title: string): void {
    run('UPDATE dedup_docs SET docs = max(docs - 1, 0) WHERE project = ?', project);
    for (const token of new Set(tokenizeTitle(title))) {
      run('UPDATE dedup_df SET df = max(df - 1, 0) WHERE project = ? AND token = ?', project, token);
    }
  }

  function nearNote(project: string, title: string): { exact?: Observation; candidate?: Observation } {
    const notes = (
      statement("SELECT * FROM observations WHERE project = ? AND source = 'agent' ORDER BY created_at DESC LIMIT 200").all(
        project,
      ) as DbRow[]
    ).map(decode);
    const exact = notes.find((note) => exactTitleMatch(title, note.title));
    if (exact !== undefined) return { exact };
    if (projectDocs(project) < MIN_PROJECT_DOCS) return {};
    const thresholds = thresholdsFor(project);
    const idfFn = idfFnFor(project);
    const candidate = notes.find((note) => classifyPair(title, note.title, idfFn, thresholds) === 'candidate');
    return candidate === undefined ? {} : { candidate };
  }

  function sessionRecords(sessionId: string, limit: number): Observation[] {
    const rows = statement('SELECT * FROM observations WHERE session_id = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(
      sessionId,
      limit,
    ) as DbRow[];
    return rows.reverse().map(decode);
  }

  function saveSummary(entry: SummaryInput): void {
    run(
      `INSERT INTO summaries (session_id, request, did, learned, next_step, narrative, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         request = excluded.request, did = excluded.did, learned = excluded.learned,
         next_step = excluded.next_step,
         narrative = CASE WHEN excluded.narrative = '' THEN summaries.narrative ELSE excluded.narrative END,
         updated_at = excluded.updated_at`,
      entry.session_id,
      entry.request,
      entry.did,
      entry.learned,
      entry.next,
      entry.narrative ?? '',
      Date.now(),
    );
  }

  function summary(sessionId: string): Summary | undefined {
    const row = get('SELECT * FROM summaries WHERE session_id = ?', sessionId);
    return row === undefined ? undefined : decodeSummary(row);
  }

  function mergeNotes(keepId: number, dropIds: readonly number[]): number {
    const targets = [...new Set(dropIds.filter((id) => id !== keepId))];
    if (targets.length === 0) return 0;
    let inTx = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      inTx = true;
      const [keep] = read([keepId]);
      if (keep === undefined) {
        db.exec('COMMIT');
        inTx = false;
        return 0;
      }
      const dropped = read(targets);
      const facts = [...new Set([...keep.facts, ...dropped.flatMap((record) => record.facts)])].slice(0, 16);
      const files = [...new Set([...keep.files, ...dropped.flatMap((record) => record.files)])].slice(0, LIST_MAX);
      update(keepId, { facts, files });
      const removed = remove(targets);
      db.exec('COMMIT');
      inTx = false;
      return removed;
    } catch (error) {
      if (inTx) db.exec('ROLLBACK');
      throw error;
    }
  }

  function duplicateGroups(limit: number): DuplicateGroup[] {
    const notes = (
      statement("SELECT * FROM observations WHERE source = 'agent' ORDER BY created_at DESC LIMIT 400").all() as DbRow[]
    ).map(decode);
    const byProject = new Map<string, Observation[]>();
    for (const note of notes) {
      const list = byProject.get(note.project) ?? [];
      list.push(note);
      byProject.set(note.project, list);
    }
    const groups: DuplicateGroup[] = [];
    for (const [project, list] of byProject) {
      const parent = new Map<number, number>(list.map((note) => [note.id, note.id]));
      const find = (id: number): number => {
        let current = id;
        while (parent.get(current) !== current) current = parent.get(current) as number;
        return current;
      };
      if (projectDocs(project) < MIN_PROJECT_DOCS) {
        for (let left = 0; left < list.length; left += 1) {
          for (let right = left + 1; right < list.length; right += 1) {
            if (exactTitleMatch(list[left].title, list[right].title)) {
              parent.set(find(list[left].id), find(list[right].id));
            }
          }
        }
      } else {
        const idfFn = idfFnFor(project);
        const thresholds = thresholdsFor(project);
        for (let left = 0; left < list.length; left += 1) {
          for (let right = left + 1; right < list.length; right += 1) {
            if (classifyPair(list[left].title, list[right].title, idfFn, thresholds) !== 'none') {
              parent.set(find(list[left].id), find(list[right].id));
            }
          }
        }
      }
      const clusters = new Map<number, Observation[]>();
      for (const note of list) {
        const root = find(note.id);
        const members = clusters.get(root) ?? [];
        members.push(note);
        clusters.set(root, members);
      }
      for (const members of clusters.values()) {
        if (members.length > 1) groups.push({ title: members[0].title, ids: members.map((note) => note.id) });
      }
    }
    return groups.slice(0, limit);
  }

  function savePrompt(sessionId: string, seq: number, project: string, text: string): void {
    run(
      `INSERT INTO prompts (session_id, seq, project, text, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id, seq) DO NOTHING`,
      sessionId,
      seq,
      project,
      text,
      Date.now(),
    );
  }

  function searchPrompts(request: {
    query: string;
    project: string;
    from?: number;
    to?: number;
    orderBy?: 'date_asc' | 'date_desc';
    limit: number;
    offset: number;
  }): {
    rows: PromptRow[];
    total: number;
  } {
    const where: string[] = [];
    const params: Param[] = [];
    let from = 'prompts p';
    if (request.query.length >= 3) {
      from = 'prompts p JOIN prompts_fts f ON f.rowid = p.rowid';
      where.push('prompts_fts MATCH ?');
      params.push(`"${request.query.replaceAll('"', '""')}"`);
    } else if (request.query !== '') {
      where.push("p.text LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(request.query)}%`);
    }
    if (request.project !== '') {
      where.push('p.project = ?');
      params.push(request.project);
    }
    if (request.from !== undefined) {
      where.push('p.created_at >= ?');
      params.push(request.from);
    }
    if (request.to !== undefined) {
      where.push('p.created_at <= ?');
      params.push(request.to);
    }
    const clause = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`;
    const total = Number(get(`SELECT count(*) AS n FROM ${from}${clause}`, ...params)?.n ?? 0);
    const order = request.orderBy === 'date_asc' ? 'p.created_at ASC, p.seq ASC' : 'p.created_at DESC, p.seq DESC';
    const rows = statement(`SELECT p.* FROM ${from}${clause} ORDER BY ${order} LIMIT ? OFFSET ?`).all(
      ...params,
      request.limit,
      request.offset,
    ) as unknown as PromptRow[];
    return { rows, total };
  }

  function setWorkItem(project: string, item: string, status: WorkStatus, sessionId: string): void {
    if (project === '' || item === '') return;
    run(
      `INSERT INTO work_state (project, item, status, session_id, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project, item) DO UPDATE SET status = excluded.status, session_id = excluded.session_id,
         updated_at = excluded.updated_at`,
      project,
      item,
      status,
      sessionId,
      Date.now(),
    );
  }

  function openWork(project: string, limit: number): WorkItem[] {
    return statement(
      `SELECT * FROM work_state WHERE project = ? AND status <> 'completed' ORDER BY updated_at DESC LIMIT ?`,
    ).all(project, limit) as unknown as WorkItem[];
  }

  function sessionSummaries(limit: number): SessionRow[] {
    const rows = statement(
      `SELECT s.session_id, s.project, s.intent, s.updated_at, count(o.id) AS records
       FROM sessions s LEFT JOIN observations o ON o.session_id = s.session_id
       WHERE s.origin <> 'subagent'
       GROUP BY s.session_id ORDER BY s.updated_at DESC LIMIT ?`,
    ).all(limit) as unknown as Array<Record<string, string | number>>;
    return rows.map((row) => ({
      sessionId: String(row.session_id),
      project: String(row.project),
      intent: String(row.intent),
      updatedAt: Number(row.updated_at),
      records: Number(row.records),
    }));
  }
}

function decode(row: DbRow): Observation {
  const record: Observation = {
    id: Number(row.id),
    project: String(row.project),
    cwd: String(row.cwd),
    sessionId: String(row.session_id),
    turn: Number(row.turn),
    kind: String(row.kind) as Kind,
    title: String(row.title),
    text: String(row.text),
    facts: [],
    files: [],
    reads: [],
    cmds: [],
    source: row.source === 'agent' ? 'agent' : 'auto',
    createdAt: Number(row.created_at),
  };
  for (const column of JSON_COLUMNS) {
    try {
      const parsed: unknown = JSON.parse(String(row[column] ?? '[]'));
      record[column] = Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      record[column] = [];
    }
  }
  return record;
}

/** Import the 0.1.0 JSON cache once, then keep the file as `<name>.migrated`. */
function migrateJsonCache(store: MemoryStore, dir: string): void {
  const legacy = join(dir, 'memory.json');
  if (!existsSync(legacy)) return;
  try {
    const parsed = JSON.parse(readFileSync(legacy, 'utf8')) as {
      records?: Array<Partial<NewObservation>>;
      sessions?: Record<string, Partial<SessionDigest>>;
    };
    let imported = 0;
    for (const record of parsed.records ?? []) {
      if (typeof record.project !== 'string' || typeof record.title !== 'string') continue;
      store.insert({
        project: record.project,
        cwd: record.cwd ?? '',
        sessionId: record.sessionId ?? '',
        turn: record.turn ?? 0,
        kind: (record.kind ?? 'change') as Kind,
        title: record.title,
        text: record.text ?? '',
        facts: record.facts ?? [],
        files: record.files ?? [],
        reads: record.reads ?? [],
        cmds: record.cmds ?? [],
        source: record.source === 'agent' ? 'agent' : 'auto',
        createdAt: record.createdAt ?? Date.now(),
      });
      imported += 1;
    }
    for (const digest of Object.values(parsed.sessions ?? {})) {
      if (typeof digest.session_id !== 'string') continue;
      store.saveSession(digest.session_id, { project: digest.project, cwd: digest.cwd, intent: digest.intent });
    }
    console.warn(`[dsh-mem] imported ${imported} record(s) from memory.json into memory.db`);
  } catch (error) {
    console.warn('[dsh-mem] could not import memory.json:', error instanceof Error ? error.message : String(error));
  }
  try {
    renameSync(legacy, `${legacy}.migrated`);
  } catch {
    // A read-only or already-renamed file is harmless.
  }
}

function decodeSession(row: DbRow): SessionDigest {
  return {
    session_id: String(row.session_id),
    project: String(row.project),
    cwd: String(row.cwd),
    intent: String(row.intent),
    watermark: Number(row.watermark),
    updated_at: Number(row.updated_at),
    origin: String(row.origin ?? ''),
  };
}

function decodeSummary(row: DbRow): Summary {
  return {
    session_id: String(row.session_id),
    request: String(row.request),
    did: String(row.did),
    learned: String(row.learned),
    next: String(row.next_step),
    narrative: String(row.narrative ?? ''),
    updated_at: Number(row.updated_at),
  };
}

function decodePrompt(row: DbRow): PromptRow {
  return {
    session_id: String(row.session_id),
    seq: Number(row.seq),
    project: String(row.project),
    text: String(row.text),
    created_at: Number(row.created_at),
  };
}

function escapeLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function normalizeFilePath(raw: string): string {
  return raw.trim().replaceAll('\\', '/').replace(/\/+/g, '/').replace(/^(?:\.\/)+/, '');
}

function filePathKey(normalized: string): string {
  return /^[A-Za-z]:/.test(normalized) ? `${normalized[0].toLowerCase()}${normalized.slice(1)}` : normalized;
}

function looksLikePath(value: string): boolean {
  if (value === '' || /[\x00-\x1f\x7f*?<>|{}]/.test(value) || /\.\*|\.\+|\\\|/.test(value)) return false;
  return /[/\\]/.test(value) || (!/\s/.test(value) && /\.[a-z0-9]{1,10}$/i.test(value));
}

function dayKey(epoch: number): string {
  const date = new Date(epoch);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}