/** Memory domain types: what a record is, how it is searched, where it lives. */

import type { RuntimeStatus } from './runtime.js';

export const KINDS = ['decision', 'bugfix', 'feature', 'refactor', 'discovery', 'change'] as const;
export type Kind = (typeof KINDS)[number];
export type OrderBy = 'date_asc' | 'date_desc' | 'relevance';
export type SearchType = 'observations' | 'sessions';

export interface Observation {
  id: number;
  project: string;
  cwd: string;
  sessionId: string;
  turn: number;
  kind: Kind;
  title: string;
  text: string;
  facts: string[];
  files: string[];
  reads: string[];
  cmds: string[];
  source: 'auto' | 'agent';
  createdAt: number;
}

export type NewObservation = Omit<Observation, 'id'>;

export interface SearchRequest {
  query: string;
  type: SearchType;
  kinds: Kind[];
  project: string;
  sessionId?: string;
  excludeSessionId?: string;
  from?: number;
  to?: number;
  limit: number;
  offset: number;
  orderBy: OrderBy;
}

export interface SessionDigest {
  session_id: string;
  project: string;
  cwd: string;
  intent: string;
  watermark: number;
  updated_at: number;
  /** '' for a top-level Session, 'subagent' for a child run. */
  origin: string;
}

export interface DayBucket {
  day: string;
  count: number;
}

export interface StoreStats {
  days: DayBucket[];
  kinds: Array<{ kind: Kind; count: number }>;
  total: number;
}

export interface FileStatRow {
  path: string;
  writes: number;
  reads: number;
  lastAt: number;
  latestId: number;
  latestTitle: string;
  kind: Kind;
}

export interface ExportBundle {
  version: 1;
  exportedAt: number;
  observations: Observation[];
  sessions: SessionDigest[];
  summaries: Summary[];
  prompts: PromptRow[];
}

export interface ImportResult {
  imported: number;
  skipped: number;
  importedIds: number[];
}

export interface MemoryStore {
  readonly file: string;
  insert(record: NewObservation): number;
  get(ids: readonly number[]): Observation[];
  list(request: SearchRequest): { rows: Observation[]; total: number };
  timeline(input: { anchor: number; depthBefore?: number; depthAfter?: number }): Observation[];
  stats(days: number): StoreStats;
  projects(): Array<{ project: string; count: number }>;
  fileStats(request?: {
    project?: string;
    sessionId?: string;
    kinds?: Kind[];
    from?: number;
    query?: string;
    limit?: number;
  }): { rows: FileStatRow[]; total: number };
  exportBundle(request?: { project?: string; query?: string }): ExportBundle;
  importBundle(bundle: ExportBundle): ImportResult;
  saveSession(sessionId: string, patch: { project?: string; cwd?: string; intent?: string; origin?: string }): void;
  session(sessionId: string): SessionDigest | undefined;
  remove(ids: readonly number[]): number;
  mergeNotes(keepId: number, dropIds: readonly number[]): number;
  duplicateGroups(limit: number): DuplicateGroup[];
  savePrompt(sessionId: string, seq: number, project: string, text: string): void;
  searchPrompts(request: {
    query: string;
    project: string;
    from?: number;
    to?: number;
    orderBy?: 'date_asc' | 'date_desc';
    limit: number;
    offset: number;
  }): { rows: PromptRow[]; total: number };
  setWorkItem(project: string, item: string, status: WorkStatus, sessionId: string): void;
  openWork(project: string, limit: number): WorkItem[];
  sessionSummaries(limit: number): SessionRow[];
  update(id: number, patch: { title?: string; text?: string; facts?: string[]; files?: string[] }): void;
  nearNote(project: string, title: string): { exact?: Observation; candidate?: Observation };
  sessionRecords(sessionId: string, limit: number): Observation[];
  saveSummary(summary: SummaryInput): void;
  summary(sessionId: string): Summary | undefined;
  close(): void;
}

/** Per-session digest shown to the next Session: four deterministic fields plus an optional observed narrative. */
export interface Summary {
  session_id: string;
  request: string;
  did: string;
  learned: string;
  next: string;
  /** One screen of prose written by the observer model when `observer` is on. */
  narrative: string;
  updated_at: number;
}

export type SummaryInput = Omit<Summary, 'updated_at' | 'narrative'> & { narrative?: string };

export type WorkStatus = 'pending' | 'in_progress' | 'completed';

export interface WorkItem {
  project: string;
  item: string;
  status: WorkStatus;
  updated_at: number;
}

/** One Session as the view's switcher lists it. */
export interface SessionRow {
  sessionId: string;
  project: string;
  intent: string;
  updatedAt: number;
  records: number;
}

export interface PromptRow {
  session_id: string;
  seq: number;
  project: string;
  text: string;
  created_at: number;
}

/** Agent notes that normalize to the same title. */
export interface DuplicateGroup {
  title: string;
  ids: number[];
}

export interface SemanticHit {
  id: number;
  score: number;
}

export interface SemanticQueryOptions {
  limit?: number;
  project?: string;
  kinds?: Kind[];
  from?: number;
  to?: number;
}

export interface SemanticIndex {
  enabled(): boolean;
  available(): Promise<boolean>;
  upsert(records: readonly Observation[]): Promise<boolean>;
  query(text: string, options?: SemanticQueryOptions): Promise<SemanticHit[]>;
  remove(ids: readonly number[]): Promise<boolean>;
}

export type ChromaMode = 'off' | 'http' | 'embedded';

/** What the view may ask about the backend without knowing which one was chosen. */
export interface SemanticRuntime {
  readonly mode: ChromaMode;
  status(): RuntimeStatus;
  prepare(): Promise<boolean>;
}

/** The settings the view may change at runtime; `settings.json` persists them next to the store. */
export interface EditableSettings {
  recall: boolean;
  captureMode: 'normal' | 'chill';
  observer: boolean;
  redact: boolean;
  semanticInject: boolean;
  recallLimit: number;
  recallRecencyDays: number;
  chromaMode: ChromaMode;
  chromaUrl: string;
  runtimeMirror: string;
}

export interface SettingsManager {
  get(): EditableSettings;
  update(patch: Partial<EditableSettings>): Promise<EditableSettings> | EditableSettings;
}

/** Compact row every index-shaped tool returns. */
export interface IndexItem {
  id: number;
  kind: Kind;
  title: string;
  project: string;
  createdAtEpoch: number;
  files: number;
  sessionId: string;
  turn: number;
}

/** One turn's accumulated activity, flushed at `turn/end`. */
export interface TurnBuffer {
  turn: number;
  seq: number;
  intent: string;
  reads: Set<string>;
  writes: Set<string>;
  cmds: string[];
  errors: string[];
}












