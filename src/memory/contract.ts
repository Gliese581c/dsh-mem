/** The view contract: the only place the route payloads are defined.
 * Both the Host route and the browser view import these types.
 */

import type {
  ChromaMode,
  DuplicateGroup,
  EditableSettings,
  ExportBundle,
  FileStatRow,
  ImportResult,
  IndexItem,
  Observation,
  OrderBy,
  SessionRow,
  StoreStats,
} from './types.js';
import type { RuntimeState } from './runtime.js';

export type RpcMethod =
  | 'records'
  | 'detail'
  | 'stats'
  | 'sessions'
  | 'delete'
  | 'update'
  | 'preview'
  | 'duplicates'
  | 'merge'
  | 'backfill'
  | 'files'
  | 'export'
  | 'import'
  | 'runtime_status'
  | 'runtime_prepare'
  | 'settings_get'
  | 'settings_save';

/** A record row plus the epoch the view formats in the list. */
export interface ViewRow extends IndexItem {
  createdAt: number;
}

export interface RecordsQuery {
  query?: string;
  kind?: string;
  obsType?: string;
  project?: string;
  /** Scope the page to one Session; omitted = every Session in the project. */
  sessionId?: string;
  limit?: number;
  offset?: number;
  dateStart?: string;
  dateEnd?: string;
  orderBy?: OrderBy;
}

export interface DetailQuery {
  ids: number[];
}

export interface StatsQuery {
  days?: number;
}

export interface DeleteQuery {
  ids: number[];
}

export interface UpdateQuery {
  id: number;
  title?: string;
  text?: string;
}

export interface UpdatePayload {
  record: Observation | null;
}

export interface SessionsQuery {
  limit?: number;
}

export interface SessionsPayload {
  sessions: SessionRow[];
}

export interface PreviewQuery {
  project?: string;
  sessionId?: string;
}

export interface PreviewPayload {
  text: string;
}

export interface DuplicatesPayload {
  groups: DuplicateGroup[];
}

export interface MergeQuery {
  keep: number;
  drop: number[];
}

export interface MergePayload {
  removed: number;
}

export interface BackfillQuery {
  limit?: number;
  project?: string;
}

export interface BackfillPayload {
  scanned: number;
  imported: number;
  skipped: number;
  failed: number;
}

export interface RecordsPayload {
  rows: ViewRow[];
  total: number;
  projects: Array<{ project: string; count: number }>;
}

export interface DetailPayload {
  records: Observation[];
}

export type StatsPayload = StoreStats;

export interface DeletePayload {
  removed: number;
}

export interface FilesQuery {
  project?: string;
  query?: string;
  /** Scope the file activity to one Session; omitted = every Session in the project. */
  sessionId?: string;
  /** Comma list of kinds; `obsType` is the tools' name for the same filter. */
  kind?: string;
  obsType?: string;
  limit?: number;
  dateStart?: string;
}

export interface FilesPayload {
  rows: FileStatRow[];
  total: number;
}

export interface ExportQuery {
  project?: string;
  query?: string;
}

export interface ExportPayload {
  bundle: ExportBundle;
}

export interface ImportQuery {
  bundle: ExportBundle;
}

export interface ImportPayload extends ImportResult {}

export interface RuntimeStatusPayload {
  mode: ChromaMode;
  state: RuntimeState;
  runtimeVersion?: string;
  error?: string;
  platformKey?: string;
}

export interface RuntimePreparePayload extends RuntimeStatusPayload {
  backfilled: number;
}

export interface SettingsPayload {
  settings: EditableSettings;
}

export interface SettingsSaveQuery {
  patch: Partial<EditableSettings>;
}

/** Envelope the Host route answers with, matching the connection RPC. */
export type RpcEnvelope<T> =
  | { type: 'server-response'; rpcId: string; result: { ok: true; value: T } }
  | { type: 'server-response'; rpcId: string; result: { ok: false; error: { message: string } } };
