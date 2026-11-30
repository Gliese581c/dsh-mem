/**
 * dsh-mem — Client half.
 *
 * One Conversation View ("记忆") with a session list, a timeline, a session rail
 * (30-day strip + current session) and a record drawer. Data comes from the Host's
 * `/dsh-mem` route through the authenticated connection RPC.
 */

// The loader types live in globals.d.ts; a triple-slash reference keeps this
// entry a plain script (it must run as the factory body, never as a module).
/// <reference path="../globals.d.ts" />

// `import(...)` type queries keep this file a plain script — an `import` statement
// would make tsc emit `export {}`, and the DSH loader evaluates this bundle as a
// classic script, where a module marker is a syntax error.
type BackfillPayload = import('../memory/contract.js').BackfillPayload;
type DetailPayload = import('../memory/contract.js').DetailPayload;
type DuplicatesPayload = import('../memory/contract.js').DuplicatesPayload;
type ExportPayload = import('../memory/contract.js').ExportPayload;
type FilesPayload = import('../memory/contract.js').FilesPayload;
type FileStatRow = FilesPayload['rows'][number];
type ImportPayload = import('../memory/contract.js').ImportPayload;
type MergePayload = import('../memory/contract.js').MergePayload;
type PreviewPayload = import('../memory/contract.js').PreviewPayload;
type RecordsPayload = import('../memory/contract.js').RecordsPayload;
type RpcMethod = import('../memory/contract.js').RpcMethod;
type RuntimePreparePayload = import('../memory/contract.js').RuntimePreparePayload;
type RuntimeStatusPayload = import('../memory/contract.js').RuntimeStatusPayload;
type SessionRow = SessionsPayload['sessions'][number];
type SessionsPayload = import('../memory/contract.js').SessionsPayload;
type SettingsPayload = import('../memory/contract.js').SettingsPayload;
type EditableSettings = SettingsPayload['settings'];
type StatsPayload = import('../memory/contract.js').StatsPayload;
type UpdatePayload = import('../memory/contract.js').UpdatePayload;
type ViewRow = import('../memory/contract.js').ViewRow;
type Observation = DetailPayload['records'][number];

interface ReactApi {
  createElement: (type: any, props?: any, ...children: any[]) => any;
  useState: <S>(initial: S) => [S, (next: S | ((current: S) => S)) => void];
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => void;
  useCallback: <F extends (...args: any[]) => any>(fn: F, deps: readonly unknown[]) => F;
  useRef: <S>(initial: S) => { current: S };
}

/** Only the field a React change handler reads; React's own types are not importable here. */
interface FieldChange {
  target: { value: string };
}

/** Only the field a React checkbox handler reads. */
interface CheckChange {
  target: { checked: boolean };
}

/** Only the fields a React file-input change handler reads. */
interface FileInputChange {
  target: { files: FileList | null; value: string };
}

/** The slice of React's focus event the drawer reads to keep its ring while focus is inside. */
interface FocusEventLike {
  currentTarget: HTMLElement;
  relatedTarget: EventTarget | null;
}

/** The slice of React's click event the "click blank space to close" rule reads. */
interface ClickEventLike {
  target: EventTarget | null;
}

interface ViewContext {
  effect(callback: () => unknown, label?: string): unknown;
  locale: {
    register(ns: string, dictionaries: Record<string, Record<string, string>>): unknown;
    bind(ns: string): (key: string) => string;
  };
  slots: {
    inject(slot: string, register: () => unknown): unknown;
    register(options: Record<string, unknown>, component: (props: any) => any): unknown;
  };
  connection: { rpc: { call(channel: string, method: string, payload: unknown): Promise<unknown> } };
}

type Envelope = Record<string, unknown>;
type Rpc = <T>(method: RpcMethod, payload?: unknown) => Promise<T>;
type ViewMode = 'timeline' | 'sessions' | 'files';
type Fold = '' | 'cmds' | 'reads' | 'nearby';

function isEnvelope(value: unknown): value is Envelope {
  return value !== null && typeof value === 'object';
}

function reason(error: unknown): string {
  const message = isEnvelope(error) ? error.message : undefined;
  return message === undefined ? String(error) : String(message);
}

let t: (key: string) => string = (key) => key;
let rpc: Rpc | null = null;
let slotsApi: ViewContext['slots'] | null = null;
let composerDisposer: (() => void) | null = null;

/** `conversation.composer` is a chain slot where the first non-null `select` wins, so the takeover
 * must be registered only while the memory tab is mounted: other views keep their own composer. */
function setComposerHidden(hidden: boolean): void {
  if (!hidden) {
    composerDisposer?.();
    composerDisposer = null;
    return;
  }
  const slots = slotsApi;
  if (slots === null || composerDisposer !== null) return;
  composerDisposer = slots.register(
    { name: 'conversation.composer', select: () => ({ hidden: true }) },
    () => null,
  ) as () => void;
}

const RANGES = [7, 30, 90];
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
/** Mirrors the Host route's body cap (`memory/api.ts`): a larger import is refused before it is read. */
const MAX_IMPORT_BYTES = 16 * 1024 * 1024;

const KIND_TOKEN: Record<string, string> = {
  decision: 'var(--dsw-alias-brand-primary)',
  bugfix: 'var(--dsw-alias-state-error-primary)',
  feature: 'var(--dsw-alias-state-success-primary)',
  refactor: 'var(--dsw-alias-state-idle-primary)',
  discovery: 'var(--dsw-alias-state-warn-primary)',
  change: 'var(--dsw-alias-label-secondary)',
};

function tokenOf(kind: string): string {
  return KIND_TOKEN[kind] ?? 'var(--dsw-alias-label-secondary)';
}

function kindLabel(kind: string): string {
  return t(kind);
}

function fmt(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_match: string, key: string) => String(values[key] ?? ''));
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function hhmm(epoch: number): string {
  const date = new Date(epoch);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function stamp(epoch: number): string {
  return new Date(epoch).toLocaleString();
}

function dayKeyOf(epoch: number): string {
  const date = new Date(epoch);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function dateText(epoch: number): string {
  const date = new Date(epoch);
  return fmt(t('dayFormat'), { m: date.getMonth() + 1, d: date.getDate() });
}

function dayTag(epoch: number): string {
  const key = dayKeyOf(epoch);
  const now = new Date();
  if (key === dayKeyOf(now.getTime())) return t('today');
  const yesterday = new Date(now.getTime());
  yesterday.setDate(yesterday.getDate() - 1);
  return key === dayKeyOf(yesterday.getTime()) ? t('yesterday') : dateText(epoch);
}

/** Local calendar date the Host's `dateStart` parses; includes today. */
function isoDay(days: number): string {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - (days - 1));
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** A file row shows a long path; the directory shrinks so the file name stays readable. */
function splitPath(value: string): { dir: string; name: string } {
  const cut = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  return cut < 0 ? { dir: '', name: value } : { dir: value.slice(0, cut + 1), name: value.slice(cut + 1) };
}

interface SessionGroup {
  sessionId: string;
  rows: ViewRow[];
  newest: ViewRow;
  count: number;
  files: number;
  kind: string;
}

function dominantKind(rows: readonly ViewRow[]): string {
  const counts = new Map<string, number>();
  let best = 'change';
  let most = 0;
  for (const row of rows) {
    const next = (counts.get(row.kind) ?? 0) + 1;
    counts.set(row.kind, next);
    if (next > most) {
      most = next;
      best = row.kind;
    }
  }
  return best;
}

function sessionGroups(rows: readonly ViewRow[]): SessionGroup[] {
  const bySession = new Map<string, ViewRow[]>();
  for (const row of rows) {
    const list = bySession.get(row.sessionId);
    if (list === undefined) bySession.set(row.sessionId, [row]);
    else list.push(row);
  }
  const groups: SessionGroup[] = [];
  for (const [sessionId, list] of bySession) {
    const newest = list.reduce((best, row) => (row.createdAtEpoch > best.createdAtEpoch ? row : best));
    groups.push({
      sessionId,
      rows: list,
      newest,
      count: list.length,
      files: list.reduce((sum, row) => sum + row.files, 0),
      kind: dominantKind(list),
    });
  }
  return groups;
}

interface DayGroup<T> {
  key: string;
  tag: string;
  date: string;
  items: T[];
}

function groupByDay<T>(items: readonly T[], epochOf: (item: T) => number): DayGroup<T>[] {
  const groups: DayGroup<T>[] = [];
  for (const item of items) {
    const epoch = epochOf(item);
    const key = dayKeyOf(epoch);
    const last = groups[groups.length - 1];
    if (last !== undefined && last.key === key) {
      last.items.push(item);
      continue;
    }
    groups.push({ key, tag: dayTag(epoch), date: dateText(epoch), items: [item] });
  }
  return groups;
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable
  );
}

function isButtonLike(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === 'BUTTON' || target.tagName === 'A' || target.getAttribute('role') === 'button')
  );
}

function isControl(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    target.closest('button, a, input, select, textarea, [role="button"]') !== null
  );
}

const BTN = {
  height: 30,
  padding: '0 11px',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  boxSizing: 'border-box',
  border: '1px solid transparent',
  borderRadius: 7,
  background: 'transparent',
  color: 'var(--dsw-alias-label-secondary)',
  font: 'inherit',
  fontSize: 12,
  cursor: 'pointer',
};

const S = {
  root: {
    height: '100%',
    minHeight: 0,
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
    background: 'var(--dsw-alias-bg-base)',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    fontSize: 13,
    lineHeight: 1.5,
  },
  toolbar: {
    flex: 'none',
    minHeight: 52,
    boxSizing: 'border-box',
    display: 'flex',
    // The panel can be narrower than the toolbar's single-line width; wrapping keeps every action reachable.
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    rowGap: 6,
    padding: '8px 18px',
    background: 'var(--dsw-alias-bg-layer-1)',
    borderBottom: '1px solid var(--dsw-alias-border-l1)',
  },
  toolbarTitle: { margin: 0, fontSize: 15, fontWeight: 600, lineHeight: '30px' },
  toolbarCount: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' },
  toolbarScope: {
    fontSize: 12,
    color: 'var(--dsw-alias-label-secondary)',
    maxWidth: 220,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  spacer: { flex: 1, minWidth: 8 },
  rangeGroup: { display: 'flex', gap: 1, flex: 'none' },
  rangeChip: {
    height: 30,
    padding: '0 9px',
    border: 0,
    borderRadius: 6,
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
    font: 'inherit',
    fontSize: 12,
    cursor: 'pointer',
  },
  rangeOn: { background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', fontWeight: 600 },
  searchWrap: {
    flex: '0 1 210px',
    minWidth: 132,
    height: 30,
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: 7,
    padding: '0 9px',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: 8,
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-secondary)',
  },
  searchIcon: { fontSize: 13, lineHeight: 1 },
  searchInput: {
    flex: 1,
    minWidth: 0,
    width: '100%',
    height: '100%',
    padding: 0,
    border: 0,
    background: 'transparent',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    fontSize: 12,
  },
  filterWrap: { position: 'relative', flex: 'none' },
  pip: { width: 6, height: 6, borderRadius: 999, background: 'var(--dsw-alias-brand-primary)', flex: 'none' },
  popover: {
    position: 'absolute',
    top: 36,
    right: 0,
    zIndex: 20,
    width: 250,
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    padding: 10,
    borderRadius: 10,
    background: 'var(--dsw-alias-bg-layer-1)',
    border: '1px solid var(--dsw-alias-border-l2)',
    boxShadow: '0 8px 24px color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent)',
  },
  popLabel: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' },
  option: {
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    padding: '4px 6px',
    border: 0,
    borderRadius: 5,
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
    font: 'inherit',
    fontSize: 12,
    textAlign: 'left',
    cursor: 'pointer',
  },
  optionOn: { background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)' },
  optionCheck: { width: 12, flex: 'none', fontSize: 12, lineHeight: 1, color: 'var(--dsw-alias-brand-primary)' },
  optionCount: { marginLeft: 'auto', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
  popSelect: {
    width: '100%',
    height: 30,
    boxSizing: 'border-box',
    padding: '0 8px',
    borderRadius: 7,
    border: '1px solid var(--dsw-alias-border-l2)',
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    fontSize: 12,
  },
  settingsPop: {
    position: 'absolute',
    top: 38,
    right: 0,
    zIndex: 30,
    width: 336,
    maxHeight: '72vh',
    overflowY: 'auto',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    padding: 12,
    borderRadius: 10,
    background: 'var(--dsw-alias-bg-layer-1)',
    border: '1px solid var(--dsw-alias-border-l2)',
    boxShadow: '0 8px 24px color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent)',
  },
  panelLabel: { fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' },
  setRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    justifyContent: 'space-between',
    minHeight: 26,
    fontSize: 12,
    color: 'var(--dsw-alias-label-primary)',
  },
  setFieldLabel: { flex: '1 1 auto', minWidth: 0 },
  setStack: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--dsw-alias-label-primary)' },
  setField: {
    width: 92,
    height: 26,
    boxSizing: 'border-box',
    padding: '0 7px',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: 6,
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    fontSize: 12,
  },
  setWide: { width: '100%' },
  setSelect: {
    height: 26,
    boxSizing: 'border-box',
    padding: '0 6px',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: 6,
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    fontSize: 12,
  },
  setCheck: { width: 14, height: 14, margin: 0, accentColor: 'var(--dsw-alias-brand-primary)', flex: 'none' },
  activeLine: { fontSize: 12, color: 'var(--dsw-alias-brand-primary)', wordBreak: 'break-word' },
  clear: {
    alignSelf: 'flex-start',
    padding: 0,
    border: 0,
    background: 'transparent',
    color: 'var(--dsw-alias-brand-primary)',
    font: 'inherit',
    fontSize: 12,
    fontWeight: 600,
    cursor: 'pointer',
  },
  statusLine: { flex: 'none', padding: '6px 18px 0', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
  body: { flex: 1, minHeight: 0, boxSizing: 'border-box', display: 'flex', gap: 14, padding: 14 },
  rail: { width: 200, flex: 'none', minHeight: 0, display: 'flex', flexDirection: 'column', gap: 10, overflow: 'auto' },
  nav: { display: 'flex', flexDirection: 'column', gap: 1 },
  navItem: {
    height: 32,
    display: 'flex',
    alignItems: 'center',
    gap: 9,
    padding: '0 9px',
    border: '1px solid transparent',
    borderRadius: 7,
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
    font: 'inherit',
    fontSize: 12,
    textAlign: 'left',
    cursor: 'pointer',
  },
  navOn: {
    background: 'var(--dsw-alias-bg-layer-1)',
    border: '1px solid var(--dsw-alias-border-l2)',
    color: 'var(--dsw-alias-label-primary)',
    fontWeight: 600,
  },
  glyph: {
    width: 13,
    height: 13,
    boxSizing: 'border-box',
    borderRadius: 3,
    border: '1.5px solid var(--dsw-alias-label-secondary)',
    flex: 'none',
  },
  glyphOn: { borderColor: 'var(--dsw-alias-brand-primary)', background: 'var(--dsw-alias-brand-primary)' },
  card: {
    flex: 'none',
    boxSizing: 'border-box',
    background: 'var(--dsw-alias-bg-layer-1)',
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: 9,
  },
  mini: { padding: 11 },
  cap: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
  bars: { display: 'flex', alignItems: 'flex-end', gap: 2, height: 38, marginTop: 9 },
  bar: { flex: 1, minWidth: 2, borderRadius: 2, background: 'var(--dsw-alias-state-idle-primary)' },
  barHot: { background: 'var(--dsw-alias-brand-primary)' },
  sideNote: { padding: 11, display: 'flex', flexDirection: 'column', gap: 2 },
  scopeItem: {
    width: '100%',
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'baseline',
    gap: 6,
    padding: '5px 7px',
    border: '1px solid transparent',
    borderRadius: 6,
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
    font: 'inherit',
    fontSize: 12,
    textAlign: 'left',
    cursor: 'pointer',
  },
  scopeOn: {
    background: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-1))',
    border: '1px solid var(--dsw-alias-brand-primary)',
    color: 'var(--dsw-alias-label-primary)',
    fontWeight: 600,
  },
  scopeTitle: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  scopeMeta: { flex: 'none', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
  main: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    overflow: 'auto',
  },
  group: { display: 'flex', alignItems: 'baseline', gap: 7, padding: '4px 2px 0' },
  groupTag: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
  groupMeta: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
  groupLine: { flex: 1, height: 1, background: 'var(--dsw-alias-border-l1)', marginLeft: 6 },
  list: { display: 'flex', flexDirection: 'column', gap: 8, margin: 0, padding: 0, listStyle: 'none' },
  dayGroup: { display: 'flex', flexDirection: 'column', gap: 8 },
  sessionCard: {
    position: 'relative',
    minHeight: 72,
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    background: 'var(--dsw-alias-bg-layer-1)',
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: 9,
    transition: 'background-color 120ms ease-out, border-color 120ms ease-out',
  },
  cardOn: {
    borderColor: 'var(--dsw-alias-brand-primary)',
    background: 'var(--dsw-alias-bg-layer-2)',
    boxShadow: '0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 6%, transparent)',
  },
  cardHover: { background: 'var(--dsw-alias-bg-layer-2)' },
  sessionMain: {
    width: '100%',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 7,
    padding: '11px 12px',
    border: 0,
    background: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
  },
  r1: { display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 },
  rowTitle: {
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: 13,
    fontWeight: 600,
  },
  when: {
    flex: 'none',
    marginLeft: 'auto',
    fontSize: 12,
    color: 'var(--dsw-alias-label-secondary)',
    whiteSpace: 'nowrap',
  },
  meta: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    minHeight: 18,
    paddingRight: 92,
    boxSizing: 'border-box',
    fontSize: 12,
    color: 'var(--dsw-alias-label-secondary)',
  },
  metaKind: { color: 'var(--dsw-alias-label-secondary)' },
  dot: { width: 7, height: 7, borderRadius: 999, flex: 'none' },
  ticks: { display: 'flex', gap: 1, height: 3, borderRadius: 999, overflow: 'hidden' },
  tick: { flex: 1, minWidth: 1 },
  openAction: {
    position: 'absolute',
    right: 12,
    bottom: 21,
    height: 20,
    padding: '0 2px',
    border: 0,
    background: 'transparent',
    color: 'var(--dsw-alias-brand-primary)',
    font: 'inherit',
    fontSize: 12,
    fontWeight: 600,
    cursor: 'pointer',
    transition: 'opacity 120ms ease-out',
  },
  timelineRow: { display: 'flex', alignItems: 'stretch', gap: 11, minHeight: 52 },
  timelineTime: {
    width: 48,
    flex: 'none',
    paddingTop: 9,
    textAlign: 'right',
    fontSize: 12,
    color: 'var(--dsw-alias-label-secondary)',
  },
  timelineLine: { position: 'relative', width: 1, flex: 'none', background: 'var(--dsw-alias-border-l1)' },
  timelineDot: {
    position: 'absolute',
    top: 12,
    left: -3,
    width: 7,
    height: 7,
    boxSizing: 'content-box',
    borderRadius: 999,
    border: '2px solid var(--dsw-alias-bg-base)',
  },
  timelineCard: {
    flex: 1,
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
    padding: '8px 11px',
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: 8,
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    transition: 'background-color 120ms ease-out, border-color 120ms ease-out',
  },
  timelineTitle: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: 13,
    fontWeight: 600,
  },
  timelineMeta: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
  filePath: {
    flex: '1 1 auto',
    minWidth: 0,
    display: 'flex',
    alignItems: 'baseline',
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    fontFamily: MONO,
    fontSize: 13,
    fontWeight: 600,
  },
  fileDir: {
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 400,
    color: 'var(--dsw-alias-label-secondary)',
  },
  fileName: { flex: '0 0 auto', whiteSpace: 'nowrap' },
  fileCounts: {
    flex: 'none',
    padding: '1px 6px',
    borderRadius: 5,
    background: 'var(--dsw-alias-bg-layer-2)',
    color: 'var(--dsw-alias-label-secondary)',
    fontFamily: MONO,
    fontSize: 11,
    whiteSpace: 'nowrap',
  },
  fileCountsOn: { background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)' },
  fileLatest: {
    flex: '1 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  fileFilterAction: {
    position: 'absolute',
    right: 12,
    bottom: 11,
    height: 20,
    padding: '0 2px',
    border: 0,
    background: 'transparent',
    color: 'var(--dsw-alias-brand-primary)',
    font: 'inherit',
    fontSize: 12,
    fontWeight: 600,
    cursor: 'pointer',
    transition: 'opacity 120ms ease-out',
  },
  errorBar: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    padding: '9px 11px',
    boxSizing: 'border-box',
    border: '1px solid var(--dsw-alias-state-error-primary)',
    borderRadius: 9,
    background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, var(--dsw-alias-bg-layer-1))',
    color: 'var(--dsw-alias-state-error-primary)',
    fontSize: 12,
  },
  errorText: { flex: 1, minWidth: 0, wordBreak: 'break-word' },
  loading: { padding: '22px 12px', textAlign: 'center', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
  stateCard: {
    alignSelf: 'center',
    maxWidth: 360,
    margin: '24px auto',
    padding: 22,
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 7,
    border: '1px dashed var(--dsw-alias-border-l2)',
    borderRadius: 10,
    background: 'var(--dsw-alias-bg-layer-1)',
    textAlign: 'center',
  },
  stateTitle: { fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
  stateCopy: { fontSize: 12, lineHeight: 1.55, color: 'var(--dsw-alias-label-secondary)' },
  previewBlock: {
    margin: 0,
    padding: '10px 12px',
    boxSizing: 'border-box',
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: 9,
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    fontSize: 12,
    lineHeight: 1.7,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    maxHeight: 180,
    overflow: 'auto',
  },
  previewEmpty: { color: 'var(--dsw-alias-label-secondary)' },
  drawerWrap: { flex: 'none', width: 0, overflow: 'hidden' },
  drawer: {
    width: 360,
    height: '100%',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    background: 'var(--dsw-alias-bg-layer-1)',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: 10,
    boxShadow: '0 8px 28px color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent)',
    overflow: 'hidden',
  },
  drawerInner: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
  drawerHead: {
    flex: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 7,
    padding: '13px 14px 11px',
    borderBottom: '1px solid var(--dsw-alias-border-l1)',
  },
  drow: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 7,
    fontSize: 12,
    color: 'var(--dsw-alias-label-secondary)',
  },
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 20,
    padding: '0 7px',
    borderRadius: 5,
    fontSize: 12,
    fontWeight: 600,
  },
  drawerTitle: { margin: 0, fontSize: 16, fontWeight: 600, lineHeight: 1.4 },
  drawerBody: {
    flex: 1,
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: 13,
    padding: '13px 14px',
    overflow: 'auto',
  },
  para: { margin: 0, fontSize: 13, lineHeight: 1.6, color: 'var(--dsw-alias-label-primary)' },
  clamp3: { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 3, overflow: 'hidden' },
  more: {
    alignSelf: 'flex-start',
    padding: 0,
    border: 0,
    background: 'transparent',
    color: 'var(--dsw-alias-brand-primary)',
    font: 'inherit',
    fontSize: 12,
    fontWeight: 600,
    cursor: 'pointer',
  },
  secLabel: { marginBottom: 4, fontSize: 10, color: 'var(--dsw-alias-label-secondary)' },
  fileLine: { fontFamily: MONO, fontSize: 12, lineHeight: 1.65, color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-all' },
  factList: {
    margin: 0,
    padding: '0 0 0 16px',
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    fontSize: 12,
    lineHeight: 1.6,
    color: 'var(--dsw-alias-label-primary)',
  },
  factItem: { wordBreak: 'break-word' },
  fold: {
    width: '100%',
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    padding: '7px 9px',
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: 7,
    background: 'var(--dsw-alias-bg-layer-2)',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    fontSize: 12,
    textAlign: 'left',
    cursor: 'pointer',
  },
  foldChev: { marginLeft: 'auto', color: 'var(--dsw-alias-label-secondary)', transition: 'transform 160ms ease-out' },
  foldBody: { display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 },
  cmdLine: {
    display: 'block',
    padding: '2px 0',
    font: 'inherit',
    fontSize: 12,
    lineHeight: 1.6,
    color: 'var(--dsw-alias-label-secondary)',
    wordBreak: 'break-all',
    whiteSpace: 'pre-wrap',
  },
  neighbor: {
    width: '100%',
    display: 'flex',
    alignItems: 'baseline',
    gap: 6,
    padding: '4px 2px',
    border: 0,
    background: 'transparent',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    fontSize: 12,
    textAlign: 'left',
    cursor: 'pointer',
  },
  neighborTime: { flex: 'none', color: 'var(--dsw-alias-label-secondary)' },
  neighborTitle: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  detailHint: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
  drawerFoot: {
    flex: 'none',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 7,
    padding: '11px 14px',
    borderTop: '1px solid var(--dsw-alias-border-l1)',
  },
  editField: {
    width: '100%',
    boxSizing: 'border-box',
    padding: '6px 9px',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: 7,
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    fontSize: 13,
  },
  editArea: {
    width: '100%',
    boxSizing: 'border-box',
    minHeight: 90,
    padding: '6px 9px',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: 7,
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    font: 'inherit',
    fontSize: 13,
    resize: 'vertical',
  },
  editActions: { display: 'flex', gap: 7 },
  btnGhost: {
    ...BTN,
    border: '1px solid var(--dsw-alias-border-l2)',
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
  },
  btnPrimary: {
    ...BTN,
    border: '1px solid var(--dsw-alias-brand-primary)',
    background: 'var(--dsw-alias-brand-primary)',
    color: 'var(--dsw-alias-label-primary-inverted)',
    fontWeight: 600,
  },
  btnOn: {
    ...BTN,
    border: '1px solid var(--dsw-alias-border-l2)',
    background: 'var(--dsw-alias-bg-layer-2)',
    color: 'var(--dsw-alias-brand-primary)',
  },
  btnDanger: {
    ...BTN,
    border: '1px solid var(--dsw-alias-state-error-primary)',
    background: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-state-error-primary)',
  },
  btnDisabled: { opacity: 0.5, cursor: 'default' },
};

window.__ModuleLoader__.load({
  id: '@local/dsh-mem',
  factory(require) {
    const React = require('react') as ReactApi;
    const h = React.createElement;

    const NS = 'dsh-mem';
    const CHANNEL = '/dsh-mem';

    const en: Record<string, string> = {
      view: 'Memory',
      heading: 'Memory',
      switchView: 'Views',
      dateRange: 'Date range',
      totalMeta: '{n} records',
      range7: '7 days',
      range30: '30 days',
      range90: '90 days',
      search: 'Search titles, text and paths',
      filter: 'Filter',
      type: 'Kind',
      project: 'Project',
      allProjects: 'All projects',
      activeNow: 'Active',
      activeLine: '{range} · {project}',
      clearFilters: 'Clear filters',
      last30: 'Last 30 days',
      thisSession: 'This session',
      allSessions: 'All sessions',
      switchSession: 'Switch session',
      sessionsLoading: 'Reading sessions…',
      timeline: 'Timeline',
      sessions: 'Sessions',
      filesTotalMeta: '{n} files',
      filesLoading: 'Reading files…',
      fileCounts: 'W {w} · R {r}',
      filterByFile: 'Filter records',
      filesEmpty: 'No file activity recorded in this scope yet.',
      exported: 'Exported {n} records to dsh-mem-export.json',
      exportFailed: 'Could not export memory bundle',
      fileTooLarge: 'The file is larger than 16 MiB; pick a smaller export.',
      imported: 'Imported {imported}, skipped {skipped}',
      today: 'Today',
      yesterday: 'Yesterday',
      dayFormat: '{m}/{d}',
      sessionMeta: '{r} records · {f} files',
      dayMeta: '{r} records · {s} sessions',
      timelineMeta: '{n} records',
      timelineDayMeta: '{n} records',
      barTitle: '{day} · {n} records',
      openSession: 'Open session →',
      preview: 'Preview',
      previewEmpty: 'No earlier memory applies yet.',
      mergeCount: 'Merge duplicates {n}',
      merged: 'Merged duplicates, removed {n}',
      loading: 'Reading the memory index…',
      detailLoading: 'Reading this memory…',
      detailHint: 'Pick a memory to read it.',
      detailMissing: 'This memory no longer exists.',
      dismiss: 'Dismiss',
      detailLabel: 'Memory detail',
      loadError: 'Could not read the memory index',
      retry: 'Retry',
      offline: 'The Host is not reachable, so memory reads are unavailable right now.',
      emptyTitle: 'No memory yet',
      empty: 'Work a turn in this directory and come back. Records are automatic; you never save them by hand.',
      noMatchTitle: 'No matching memory',
      noMatchQuery: 'The keyword “{q}” found nothing in the last {days} days.',
      noMatchFilters: 'No memory matches these filters.',
      round: 'Turn {n}',
      files: 'Files',
      commandsFold: 'Commands ({n})',
      nearbyFold: 'Earlier/later in this session ({n})',
      expand: 'Show full text',
      edit: 'Edit',
      editTitle: 'Title',
      editText: 'Text',
      save: 'Save',
      cancel: 'Cancel',
      delete: 'Delete',
      confirmDelete: 'Delete permanently',
      copyId: 'Copy id',
      copied: 'Copied #{id}',
      copyFailed: 'Could not copy the id',
      decision: 'Decision',
      bugfix: 'Bugfix',
      feature: 'Feature',
      refactor: 'Refactor',
      discovery: 'Discovery',
      change: 'Change',
      semanticReady: 'Semantic ready',
      semanticPreparing: 'Preparing…',
      semanticEnable: 'Enable semantic',
      semanticRetry: 'Retry semantic',
      semanticSynced: 'Semantic index synced {n} records',
      settings: 'Settings',
      quickActions: 'Quick actions',
      exportJson: 'Export JSON',
      importJson: 'Import JSON',
      backfillAction: 'Backfill history',
      backfillRunning: 'Backfilling…',
      backfillDone: 'Scanned {scanned} sessions: imported {imported} / skipped {skipped}',
      pluginConfig: 'Plugin config',
      settingsUnavailable: 'The Host did not mount the settings API; export, import and backfill still work.',
      settingsLoadFailed: 'Could not read the settings.',
      recallLabel: 'Auto recall (recall)',
      redactLabel: 'Auto redact (redact)',
      observerLabel: 'Observer summary (observer)',
      semanticInjectLabel: 'Per-turn semantic inject (semanticInject)',
      captureModeLabel: 'Capture mode (normal / chill)',
      chromaModeLabel: 'Vector backend (off / http / embedded)',
      recallLimitLabel: 'Recall limit (1–10)',
      recallRecencyLabel: 'Recency days (0 = unlimited)',
      chromaUrlLabel: 'Chroma URL',
      runtimeMirrorLabel: 'GitHub mirror prefix',
      runtimeMirrorPlaceholder: 'https://gh-proxy.com/',
      saveSettings: 'Save settings',
      settingsSaved: 'Settings saved and applied',
      facts: 'Facts',
      readsFold: 'Read files ({n})',
    };

    const zh: Record<string, string> = {
      view: '记忆',
      heading: '记忆',
      switchView: '视图',
      dateRange: '时间范围',
      totalMeta: '{n} 条',
      range7: '7 天',
      range30: '30 天',
      range90: '90 天',
      search: '搜索标题、正文、路径',
      filter: '筛选',
      type: '类型',
      project: '项目',
      allProjects: '全部项目',
      activeNow: '已生效',
      activeLine: '{range} · {project}',
      clearFilters: '清除筛选',
      last30: '近 30 天',
      thisSession: '本会话',
      allSessions: '全部会话',
      switchSession: '切换会话',
      sessionsLoading: '正在读取会话…',
      timeline: '时间线',
      sessions: '会话',
      filesTotalMeta: '{n} 个文件',
      filesLoading: '正在统计文件…',
      fileCounts: '写 {w} · 读 {r}',
      filterByFile: '筛选记录',
      filesEmpty: '当前范围还没有记录到文件读写。',
      exported: '已导出 {n} 条记录到 dsh-mem-export.json',
      exportFailed: '导出记忆失败',
      fileTooLarge: '文件超过 16 MiB，请选择更小的导出文件。',
      imported: '已导入 {imported} 条，跳过 {skipped} 条',
      today: '今天',
      yesterday: '昨天',
      dayFormat: '{m} 月 {d} 日',
      sessionMeta: '{r} 条记录 · {f} 个文件',
      dayMeta: '{r} 条记录 · {s} 次会话',
      timelineMeta: '{n} 条记录',
      timelineDayMeta: '{n} 条记录',
      barTitle: '{day} · {n} 条记录',
      openSession: '打开原会话 →',
      preview: '预览',
      previewEmpty: '还没有可用的早期记忆。',
      mergeCount: '合并重复 {n}',
      merged: '已合并重复，已删除 {n}',
      loading: '正在读取记忆索引…',
      detailLoading: '正在读取这条记忆…',
      detailHint: '选一条记录看详情。',
      detailMissing: '这条记录不存在或已删除。',
      dismiss: '关闭',
      detailLabel: '记忆详情',
      loadError: '读取记忆失败',
      retry: '重试',
      offline: '当前连不上 Host，暂时读不到记忆。',
      emptyTitle: '还没有记忆',
      empty: '在这个目录做一轮工作再回来。记录是自动的，不需要手动保存。',
      noMatchTitle: '没有匹配的记忆',
      noMatchQuery: '关键词「{q}」在最近 {days} 天没有命中。',
      noMatchFilters: '没有符合筛选条件的记忆。',
      round: '第 {n} 轮',
      files: '文件',
      commandsFold: '命令 {n} 条',
      nearbyFold: '同一会话前后 {n} 条',
      expand: '展开全文',
      edit: '编辑',
      editTitle: '标题',
      editText: '正文',
      save: '保存',
      cancel: '取消',
      delete: '删除',
      confirmDelete: '确认删除',
      copyId: '复制 id',
      copied: '已复制 #{id}',
      copyFailed: '复制失败',
      decision: '决策',
      bugfix: '修复',
      feature: '特性',
      refactor: '重构',
      discovery: '发现',
      change: '改动',
      semanticReady: '语义就绪',
      semanticPreparing: '准备语义中…',
      semanticEnable: '启用语义',
      semanticRetry: '重试语义',
      semanticSynced: '已同步 {n} 条语义索引',
      settings: '设置',
      quickActions: '快速操作',
      exportJson: '导出 JSON',
      importJson: '导入 JSON',
      backfillAction: '补全历史',
      backfillRunning: '补全中…',
      backfillDone: '已扫描 {scanned} 个会话：导入 {imported} / 跳过 {skipped}',
      pluginConfig: '插件配置',
      settingsUnavailable: 'Host 未挂载设置接口；导出、导入与补全历史仍可用。',
      settingsLoadFailed: '读取设置失败。',
      recallLabel: '自动召回 (recall)',
      redactLabel: '自动脱敏 (redact)',
      observerLabel: '观察者摘要 (observer)',
      semanticInjectLabel: '每轮语义注入 (semanticInject)',
      captureModeLabel: '采集模式 (normal / chill)',
      chromaModeLabel: '向量后端 (off / http / embedded)',
      recallLimitLabel: '召回条数 (1–10)',
      recallRecencyLabel: '回溯天数 (0 = 不限)',
      chromaUrlLabel: 'Chroma 地址',
      runtimeMirrorLabel: 'GitHub 镜像前缀',
      runtimeMirrorPlaceholder: 'https://gh-proxy.com/',
      saveSettings: '保存设置',
      settingsSaved: '设置已保存并生效',
      facts: '要点',
      readsFold: '已读文件 {n} 个',
    };

    function MemoryView(props: any) {
      // The owner passes `sessionId`; when a shell only supplies the selector, its snapshot carries the id.
      const snapshot = typeof props?.useSession === 'function' ? props.useSession((state: any) => state) : undefined;
      const currentSessionId =
        typeof props?.sessionId === 'string' && props.sessionId !== ''
          ? props.sessionId
          : typeof snapshot?.id === 'string'
            ? snapshot.id
            : '';
      const [rows, setRows] = React.useState<ViewRow[]>([]);
      const [total, setTotal] = React.useState(0);
      const [projects, setProjects] = React.useState<RecordsPayload['projects']>([]);
      const [stats, setStats] = React.useState<StatsPayload | null>(null);
      const [groups, setGroups] = React.useState<DuplicatesPayload['groups']>([]);
      const [query, setQuery] = React.useState('');
      const [kinds, setKinds] = React.useState<string[]>([]);
      const [project, setProject] = React.useState('');
      const [days, setDays] = React.useState(30);
      const [scope, setScope] = React.useState(currentSessionId);
      const scopeTouched = React.useRef(false);
      React.useEffect(() => {
        if (!scopeTouched.current && currentSessionId !== '') setScope(currentSessionId);
      }, [currentSessionId]);
      const [recentSessions, setRecentSessions] = React.useState<SessionRow[]>([]);
      const [sessionsLoading, setSessionsLoading] = React.useState(true);
      const [fileRows, setFileRows] = React.useState<FileStatRow[]>([]);
      const [fileTotal, setFileTotal] = React.useState(0);
      const [filesLoading, setFilesLoading] = React.useState(false);
      const [transferBusy, setTransferBusy] = React.useState(false);
      const [backfillBusy, setBackfillBusy] = React.useState(false);
      const [settingsOpen, setSettingsOpen] = React.useState(false);
      const [settings, setSettings] = React.useState<EditableSettings | null>(null);
      const [settingsSupported, setSettingsSupported] = React.useState(true);
      // Starts true so the first paint of the panel says "reading", not "failed".
      const [settingsLoading, setSettingsLoading] = React.useState(true);
      const [settingsSaving, setSettingsSaving] = React.useState(false);
      const [mode, setMode] = React.useState<ViewMode>('sessions');
      const [selected, setSelected] = React.useState<number | ''>('');
      // File rows can share one `latestId` (same turn touched several files), so files track their path.
      const [selectedFile, setSelectedFile] = React.useState('');
      const [openId, setOpenId] = React.useState<number | ''>('');
      const [drawerOn, setDrawerOn] = React.useState(false);
      const [detail, setDetail] = React.useState<Observation | null>(null);
      const [detailLoading, setDetailLoading] = React.useState(false);
      const [confirming, setConfirming] = React.useState(false);
      const [editing, setEditing] = React.useState(false);
      const [saving, setSaving] = React.useState(false);
      const [draftTitle, setDraftTitle] = React.useState('');
      const [draftText, setDraftText] = React.useState('');
      const [expanded, setExpanded] = React.useState(false);
      const [fold, setFold] = React.useState<Fold>('');
      const [hovered, setHovered] = React.useState('');
      const [filterOpen, setFilterOpen] = React.useState(false);
      const [busy, setBusy] = React.useState(true);
      const [loadError, setLoadError] = React.useState('');
      const [opError, setOpError] = React.useState('');
      const [status, setStatus] = React.useState('');
      const [runtimeInfo, setRuntimeInfo] = React.useState<RuntimeStatusPayload | null>(null);
      const [preparing, setPreparing] = React.useState(false);
      const [previewOn, setPreviewOn] = React.useState(false);
      const [previewText, setPreviewText] = React.useState('');
      const [drawerFocus, setDrawerFocus] = React.useState(false);
      // Neighbors fetched for a record the current list cannot see, e.g. opened from the files view.
      const [nearRows, setNearRows] = React.useState<ViewRow[]>([]);

      const runRef = React.useRef(0);
      const fileRunRef = React.useRef(0);
      const searchRef = React.useRef<HTMLInputElement | null>(null);
      const drawerRef = React.useRef<HTMLDivElement | null>(null);
      const filterRef = React.useRef<HTMLDivElement | null>(null);
      const settingsRef = React.useRef<HTMLDivElement | null>(null);
      const importRef = React.useRef<HTMLInputElement | null>(null);

      const loadSessions = React.useCallback(async () => {
        const call = rpc;
        if (call === null) {
          setSessionsLoading(false);
          return;
        }
        setSessionsLoading(true);
        try {
          const read = await call<SessionsPayload | null>('sessions', { limit: 20 });
          setRecentSessions(read?.sessions ?? []);
        } catch {
          // The switcher keeps its last known list; a failed session read must not fail the page.
        } finally {
          setSessionsLoading(false);
        }
      }, []);

      const loadRuntimeStatus = React.useCallback(async () => {
        const call = rpc;
        if (call === null) return;
        try {
          // A Host without the runtime methods, or a transient failure, must not disturb the list.
          setRuntimeInfo((await call<RuntimeStatusPayload | null>('runtime_status', {})) ?? null);
        } catch {
          setRuntimeInfo(null);
        }
      }, []);

      const load = React.useCallback(async () => {
        const run = (runRef.current += 1);
        const call = rpc;
        if (call === null) {
          setLoadError(t('offline'));
          setBusy(false);
          return;
        }
        setBusy(true);
        void loadSessions();
        void loadRuntimeStatus();
        try {
          // The route maps `kind` onto `obsType`, which splits a comma list, so multi-select stays one call.
          const [read, nextStats, dups] = await Promise.all([
            call<RecordsPayload | null>('records', {
              query,
              kind: kinds.join(','),
              project,
              sessionId: scope,
              limit: 40,
              dateStart: isoDay(days),
            }),
            call<StatsPayload | null>('stats', { days: 30 }),
            call<DuplicatesPayload | null>('duplicates', {}),
          ]);
          if (run !== runRef.current) return;
          const list = read?.rows ?? [];
          const newestIds = new Set(sessionGroups(list).map((group) => group.newest.id));
          setRows(list);
          setTotal(read?.total ?? 0);
          setProjects(read?.projects ?? []);
          setStats(nextStats);
          setGroups(dups?.groups ?? []);
          setSelected((current) => (current !== '' && newestIds.has(current) ? current : ''));
          setLoadError('');
        } catch (caught) {
          if (run === runRef.current) setLoadError(reason(caught));
        } finally {
          if (run === runRef.current) setBusy(false);
        }
      }, [query, kinds, project, days, scope, loadSessions, loadRuntimeStatus]);

      React.useEffect(() => {
        setComposerHidden(true);
        return () => setComposerHidden(false);
      }, []);

      const loadFiles = React.useCallback(async () => {
        const run = (fileRunRef.current += 1);
        const call = rpc;
        if (call === null) {
          setLoadError(t('offline'));
          setFilesLoading(false);
          return;
        }
        setFilesLoading(true);
        try {
          const read = await call<FilesPayload | null>('files', {
            project: project === '' ? undefined : project,
            query: query === '' ? undefined : query,
            sessionId: scope === '' ? undefined : scope,
            kind: kinds.join(','),
            dateStart: isoDay(days),
            limit: 100,
          });
          if (run !== fileRunRef.current) return;
          setFileRows(read?.rows ?? []);
          setFileTotal(read?.total ?? 0);
          setLoadError('');
        } catch (caught) {
          if (run === fileRunRef.current) setLoadError(reason(caught));
        } finally {
          if (run === fileRunRef.current) setFilesLoading(false);
        }
      }, [project, query, scope, kinds, days]);

      React.useEffect(() => {
        const timer = setTimeout(() => void load(), 200);
        return () => clearTimeout(timer);
      }, [load]);

      React.useEffect(() => {
        if (mode !== 'files') return;
        const timer = setTimeout(() => void loadFiles(), 120);
        return () => clearTimeout(timer);
      }, [mode, loadFiles]);

      // The preview has no polling: it only changes when the toggle or the filters do.
      React.useEffect(() => {
        if (!previewOn) return;
        const call = rpc;
        if (call === null) return;
        let alive = true;
        call<PreviewPayload | null>('preview', {
          project: project === '' ? undefined : project,
          sessionId: scope === '' ? undefined : scope,
        })
          .then((read) => {
            if (alive) setPreviewText(read?.text ?? '');
          })
          .catch((caught: unknown) => {
            if (alive) setStatus(reason(caught));
          });
        return () => {
          alive = false;
        };
      }, [previewOn, project, scope]);

      const sessions = sessionGroups(rows);
      const dayGroups = groupByDay(sessions, (group) => group.newest.createdAtEpoch);
      const displayTitle = (value: string): string =>
        value
          .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
          .replace(/\s+/gu, ' ')
          .trim();
      const intentOf = (sessionId: string): string => {
        const entry = recentSessions.find((row) => row.sessionId === sessionId);
        if (entry === undefined) return '';
        return displayTitle(entry.intent) || sessionId;
      };
      const scopeLabel =
        scope === '' ? t('allSessions') : scope === currentSessionId ? t('thisSession') : intentOf(scope) || scope;
      const peak = stats === null ? 1 : Math.max(1, ...stats.days.map((day) => day.count));
      const activeFilters = kinds.length + (project === '' ? 0 : 1);
      const hasFilters = query !== '' || activeFilters > 0;
      const nothingMatches = total === 0 && (hasFilters || (stats !== null && stats.total > 0));
      const drawerVisible = drawerOn && openId !== '';
      const record = detail;
      const runtimeMode = runtimeInfo === null ? '' : runtimeInfo.mode;
      const runtimeState = runtimeInfo === null ? '' : runtimeInfo.state;
      const runtimeError = runtimeInfo === null ? '' : (runtimeInfo.error ?? '');
      const runtimeBusy = preparing || runtimeState === 'downloading' || runtimeState === 'extracting';

      const closeDrawer = () => {
        setDrawerOn(false);
        setEditing(false);
        setConfirming(false);
      };

      const openSession = (newestId: number) => {
        setSelected(newestId);
        setOpenId(newestId);
        setDrawerOn(true);
      };

      const newestIdOf = (sessionId: string, fallback: number): number => {
        const hit = rows.find((row) => row.sessionId === sessionId);
        return hit === undefined ? fallback : hit.id;
      };

      const openFile = (row: FileStatRow) => {
        setSelectedFile(row.path);
        openSession(row.latestId);
      };

      /** "Open original session" from the drawer: jump to this turn in the shell, or move the list's scope. */
      const openRecordSession = (current: Observation) => {
        const open = props?.openView;
        if (current.sessionId === currentSessionId && typeof open === 'function') {
          open(current.turn > 0 ? 'trajectory' : 'chat', String(current.turn));
          closeDrawer();
          return;
        }
        scopeTouched.current = true;
        setScope(current.sessionId);
        setMode('sessions');
        setSelected(newestIdOf(current.sessionId, current.id));
      };

      React.useEffect(() => {
        if (!filterOpen) return;
        const onDown = (event: MouseEvent) => {
          if (filterRef.current !== null && !filterRef.current.contains(event.target as Node)) setFilterOpen(false);
        };
        document.addEventListener('mousedown', onDown);
        return () => document.removeEventListener('mousedown', onDown);
      }, [filterOpen]);

      React.useEffect(() => {
        if (!settingsOpen) return;
        const onDown = (event: MouseEvent) => {
          if (settingsRef.current !== null && !settingsRef.current.contains(event.target as Node)) setSettingsOpen(false);
        };
        document.addEventListener('mousedown', onDown);
        return () => document.removeEventListener('mousedown', onDown);
      }, [settingsOpen]);

      React.useEffect(() => {
        if (!settingsOpen) return;
        let alive = true;
        const call = rpc;
        if (call === null) {
          setSettingsSupported(false);
          setSettingsLoading(false);
          return;
        }
        setSettingsLoading(true);
        call<SettingsPayload | null>('settings_get', {})
          .then((read) => {
            if (!alive) return;
            setSettings(read?.settings ?? null);
            setSettingsSupported(read?.settings !== undefined && read?.settings !== null);
          })
          .catch(() => {
            // A Host without the settings route keeps the quick actions usable.
            if (alive) setSettingsSupported(false);
          })
          .finally(() => {
            if (alive) setSettingsLoading(false);
          });
        return () => {
          alive = false;
        };
      }, [settingsOpen]);

      const toggleKind = (kind: string) => {
        setKinds((current) =>
          current.includes(kind) ? current.filter((entry) => entry !== kind) : [...current, kind],
        );
      };

      const clearFilters = () => {
        setQuery('');
        setKinds([]);
        setProject('');
        setFilterOpen(false);
      };

      const copyId = (id: number) => {
        const clipboard = navigator.clipboard;
        const task = clipboard === undefined ? undefined : clipboard.writeText(String(id));
        if (task === undefined) {
          setStatus(t('copyFailed'));
          return;
        }
        void task
          .then(() => setStatus(fmt(t('copied'), { id })))
          .catch(() => setStatus(t('copyFailed')));
      };

      const prepareRuntime = React.useCallback(async () => {
        const call = rpc;
        if (call === null) {
          setOpError(t('offline'));
          return;
        }
        setStatus('');
        setOpError('');
        setPreparing(true);
        try {
          const read = await call<RuntimePreparePayload | null>('runtime_prepare', {});
          setRuntimeInfo(read ?? null);
          if (read !== null) setStatus(fmt(t('semanticSynced'), { n: read.backfilled }));
        } catch (caught) {
          setOpError(reason(caught));
          // A failed prepare leaves the runtime in `error`, so re-read to offer the retry button.
          void loadRuntimeStatus();
        } finally {
          setPreparing(false);
        }
      }, [loadRuntimeStatus]);

      const exportBundle = React.useCallback(async () => {
        const call = rpc;
        if (call === null) {
          setOpError(t('offline'));
          return;
        }
        setStatus('');
        setOpError('');
        setTransferBusy(true);
        try {
          const read = await call<ExportPayload | null>('export', {
            project: project === '' ? undefined : project,
            query: query === '' ? undefined : query,
          });
          const bundle = read?.bundle;
          if (bundle === undefined || bundle === null) throw new Error(t('exportFailed'));
          const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = 'dsh-mem-export.json';
          document.body.appendChild(link);
          link.click();
          link.remove();
          URL.revokeObjectURL(url);
          setStatus(fmt(t('exported'), { n: bundle.observations.length }));
        } catch (caught) {
          setOpError(reason(caught));
        } finally {
          setTransferBusy(false);
        }
      }, [project, query]);

      const onImportFile = React.useCallback(
        async (event: FileInputChange) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file === undefined) return;
          setStatus('');
          setOpError('');
          if (file.size > MAX_IMPORT_BYTES) {
            setOpError(t('fileTooLarge'));
            return;
          }
          const call = rpc;
          if (call === null) {
            setOpError(t('offline'));
            return;
          }
          setTransferBusy(true);
          try {
            const text = await file.text();
            const bundle: unknown = JSON.parse(text);
            const result = await call<ImportPayload | null>('import', { bundle });
            await load();
            if (mode === 'files') await loadFiles();
            setStatus(fmt(t('imported'), { imported: result?.imported ?? 0, skipped: result?.skipped ?? 0 }));
          } catch (caught) {
            setOpError(reason(caught));
          } finally {
            setTransferBusy(false);
          }
        },
        [load, loadFiles, mode],
      );

      const patchSettings = (patch: Partial<EditableSettings>) => {
        setSettings((current) => (current === null ? current : { ...current, ...patch }));
      };

      const saveSettings = React.useCallback(async () => {
        const call = rpc;
        const draft = settings;
        if (call === null || draft === null || settingsSaving) return;
        setStatus('');
        setOpError('');
        setSettingsSaving(true);
        try {
          const read = await call<SettingsPayload | null>('settings_save', { patch: draft });
          if (read?.settings !== undefined) setSettings(read.settings);
          setStatus(t('settingsSaved'));
          // Backend, capture mode and recall bounds all change what the page reads next.
          void loadRuntimeStatus();
          void load();
        } catch (caught) {
          setOpError(reason(caught));
        } finally {
          setSettingsSaving(false);
        }
      }, [settings, settingsSaving, loadRuntimeStatus, load]);

      const runBackfill = React.useCallback(async () => {
        const call = rpc;
        if (call === null || backfillBusy) return;
        setStatus('');
        setOpError('');
        setBackfillBusy(true);
        try {
          const read = await call<BackfillPayload | null>('backfill', {});
          await load();
          if (mode === 'files') await loadFiles();
          setStatus(
            fmt(t('backfillDone'), {
              scanned: read?.scanned ?? 0,
              imported: read?.imported ?? 0,
              skipped: read?.skipped ?? 0,
            }),
          );
        } catch (caught) {
          setOpError(reason(caught));
        } finally {
          setBackfillBusy(false);
        }
      }, [backfillBusy, load, loadFiles, mode]);

      const merge = React.useCallback(async () => {
        const call = rpc;
        if (call === null || groups.length === 0) return;
        setStatus('');
        setOpError('');
        try {
          let removed = 0;
          for (const group of groups) {
            const result = await call<MergePayload | null>('merge', {
              keep: group.ids[0],
              drop: group.ids.slice(1),
            });
            removed += result?.removed ?? 0;
          }
          // load() does not clear the status line, so report only after the refresh.
          await load();
          if (mode === 'files') void loadFiles();
          if (openId !== '') {
            const read = await call<DetailPayload | null>('detail', { ids: [openId] });
            const next = read?.records?.[0] ?? null;
            setDetail(next);
            if (next === null) {
              setOpenId('');
              setDrawerOn(false);
            }
          }
          setStatus(fmt(t('merged'), { n: removed }));
        } catch (caught) {
          setOpError(reason(caught));
        }
      }, [groups, load, loadFiles, mode, openId]);

      const save = React.useCallback(async () => {
        const call = rpc;
        const current = detail;
        if (call === null || current === null || saving) return;
        setStatus('');
        setOpError('');
        setSaving(true);
        try {
          const written = await call<UpdatePayload | null>('update', {
            id: current.id,
            title: draftTitle,
            text: draftText,
          });
          setDetail(written?.record ?? null);
          setEditing(false);
          void load();
          if (mode === 'files') void loadFiles();
        } catch (caught) {
          setOpError(reason(caught));
        } finally {
          setSaving(false);
        }
      }, [detail, draftTitle, draftText, saving, load, loadFiles, mode]);

      const remove = React.useCallback(
        async (id: number) => {
          const call = rpc;
          if (call === null) return;
          setStatus('');
          setOpError('');
          try {
            await call('delete', { ids: [id] });
            setConfirming(false);
            setEditing(false);
            setDrawerOn(false);
            setOpenId('');
            setDetail(null);
            setSelected((current) => (current === id ? '' : current));
            await load();
            if (mode === 'files') void loadFiles();
          } catch (caught) {
            setOpError(reason(caught));
          }
        },
        [load, loadFiles, mode],
      );

      const startEdit = () => {
        if (record === null) return;
        setDraftTitle(record.title);
        setDraftText(record.text);
        setEditing(true);
      };

      React.useEffect(() => {
        // Esc still dismisses while editing; other shortcuts stand down inside fields.
        const onKey = (event: KeyboardEvent) => {
          if (event.key === 'Escape') {
            if (settingsOpen) {
              setSettingsOpen(false);
              return;
            }
            if (filterOpen) {
              setFilterOpen(false);
              return;
            }
            if (drawerVisible) {
              closeDrawer();
            }
            return;
          }
          if (isTyping(event.target)) return;
          if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey) {
            event.preventDefault();
            setFilterOpen(false);
            searchRef.current?.focus();
            return;
          }
          if (filterOpen) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            if (mode === 'files') {
              const paths = fileRows.map((row) => row.path);
              if (paths.length === 0) return;
              event.preventDefault();
              setSelectedFile((current) => {
                const index = paths.indexOf(current);
                const step = event.key === 'ArrowDown' ? 1 : -1;
                return paths[Math.max(0, Math.min(paths.length - 1, index + step))];
              });
              return;
            }
            const ids = sessionGroups(rows).map((group) => group.newest.id);
            if (ids.length === 0) return;
            event.preventDefault();
            setSelected((current) => {
              const index = current === '' ? -1 : ids.indexOf(current);
              const step = event.key === 'ArrowDown' ? 1 : -1;
              return ids[Math.max(0, Math.min(ids.length - 1, index + step))];
            });
            return;
          }
          if (event.key === 'Enter') {
            if (isButtonLike(event.target)) return;
            if (mode === 'files') {
              if (selectedFile === '') return;
              const hit = fileRows.find((row) => row.path === selectedFile);
              if (hit === undefined) return;
              event.preventDefault();
              setOpenId(hit.latestId);
              setDrawerOn(true);
              return;
            }
            if (selected === '') return;
            event.preventDefault();
            setOpenId(selected);
            setDrawerOn(true);
          }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [rows, fileRows, mode, selected, selectedFile, filterOpen, settingsOpen, drawerVisible]);

      React.useEffect(() => {
        if (openId === '' || !drawerOn) return;
        let alive = true;
        const call = rpc;
        setEditing(false);
        setConfirming(false);
        setExpanded(false);
        setFold('');
        setDetail(null);
        setDetailLoading(true);
        if (call === null) {
          setOpError(t('offline'));
          setDetailLoading(false);
          return;
        }
        call<DetailPayload | null>('detail', { ids: [openId] })
          .then(async (read) => {
            const next = read?.records?.[0] ?? null;
            if (!alive) return;
            setDetail(next);
            setNearRows([]);
            if (next === null || next.sessionId === '') return;
            // The open list can be filtered or file-scoped, so ask the route for the session itself;
            // `rows` stays untouched. It is not a dependency: a list refresh must not reset the drawer.
            const hasSiblings = rows.some((row) => row.sessionId === next.sessionId && row.id !== next.id);
            if (hasSiblings) return;
            try {
              const siblings = await call<RecordsPayload | null>('records', { sessionId: next.sessionId, limit: 20 });
              if (alive) setNearRows((siblings?.rows ?? []).filter((row) => row.id !== next.id));
            } catch {
              // Losing the neighbor list must not fail the record that did load.
            }
          })
          .catch((caught: unknown) => {
            if (alive) setOpError(reason(caught));
          })
          .finally(() => {
            if (alive) setDetailLoading(false);
          });
        return () => {
          alive = false;
        };
      }, [drawerOn, openId]);

      React.useEffect(() => {
        if (!drawerVisible) {
          setDrawerFocus(false);
          drawerRef.current?.blur();
          return;
        }
        drawerRef.current?.focus();
      }, [drawerVisible, openId]);

      const navItem = (id: ViewMode, label: string) =>
        h(
          'button',
          {
            key: id,
            type: 'button',
            style: mode === id ? { ...S.navItem, ...S.navOn } : S.navItem,
            'aria-pressed': mode === id,
            onClick: () => setMode(id),
          },
          h('span', { style: mode === id ? { ...S.glyph, ...S.glyphOn } : S.glyph, 'aria-hidden': true }),
          label,
        );

      const rangeChip = (value: number) =>
        h(
          'button',
          {
            key: value,
            type: 'button',
            style: days === value ? { ...S.rangeChip, ...S.rangeOn } : S.rangeChip,
            'aria-pressed': days === value,
            onClick: () => setDays(value),
          },
          t(`range${value}`),
        );

      const scopeItem = (id: string, label: string, count: string) =>
        h(
          'button',
          {
            key: `scope:${id}`,
            type: 'button',
            style: scope === id ? { ...S.scopeItem, ...S.scopeOn } : S.scopeItem,
            'aria-pressed': scope === id,
            title: label,
            onClick: () => {
              scopeTouched.current = true;
              setScope(id);
            },
          },
          h('span', { style: S.scopeTitle }, label),
          count === '' ? null : h('span', { style: S.scopeMeta }, count),
        );

      const kindOptions = [...(stats?.kinds ?? [])].sort(
        (left, right) => right.count - left.count || left.kind.localeCompare(right.kind),
      );

      const popover = h(
        'div',
        { style: S.popover, role: 'dialog', 'aria-label': t('filter') },
        h('div', { style: S.popLabel }, t('type')),
        kindOptions.map((entry) =>
          h(
            'button',
            {
              key: entry.kind,
              type: 'button',
              style: kinds.includes(entry.kind) ? { ...S.option, ...S.optionOn } : S.option,
              'aria-pressed': kinds.includes(entry.kind),
              onClick: () => toggleKind(entry.kind),
            },
            h('span', { style: S.optionCheck, 'aria-hidden': true }, kinds.includes(entry.kind) ? '✓' : ''),
            h('span', { style: { ...S.dot, width: 6, height: 6, background: tokenOf(entry.kind) }, 'aria-hidden': true }),
            h('span', null, kindLabel(entry.kind)),
            h('span', { style: S.optionCount }, String(entry.count)),
          ),
        ),
        h('div', { style: { ...S.popLabel, marginTop: 4 } }, t('project')),
        h(
          'select',
          {
            style: S.popSelect,
            value: project,
            'aria-label': t('project'),
            onChange: (event: FieldChange) => setProject(event.target.value),
          },
          h('option', { value: '' }, t('allProjects')),
          projects.map((entry) => h('option', { key: entry.project, value: entry.project }, `${entry.project} (${entry.count})`)),
        ),
        h('div', { style: { ...S.popLabel, marginTop: 4 } }, t('activeNow')),
        h(
          'div',
          { style: S.activeLine },
          fmt(t('activeLine'), {
            range: t(`range${days}`),
            project: project === '' ? t('allProjects') : project,
          }),
        ),
        h('button', { type: 'button', style: S.clear, onClick: clearFilters }, t('clearFilters')),
      );

      const semanticPill = h(
        'span',
        {
          style: {
            ...S.badge,
            color: 'var(--dsw-alias-state-success-primary)',
            background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent)',
          },
        },
        h('span', {
          style: { ...S.dot, width: 6, height: 6, background: 'var(--dsw-alias-state-success-primary)' },
          'aria-hidden': true,
        }),
        t('semanticReady'),
      );

      const numberValue = (value: string, min: number, max: number): number => {
        const parsed = Math.floor(Number(value));
        if (!Number.isFinite(parsed)) return min;
        return Math.min(max, Math.max(min, parsed));
      };

      const switchRow = (key: string, checked: boolean, onChange: (checked: boolean) => void) =>
        h(
          'label',
          { style: S.setRow },
          h('span', { style: S.setFieldLabel }, t(key)),
          h('input', {
            type: 'checkbox',
            style: S.setCheck,
            checked,
            onChange: (event: CheckChange) => onChange(event.target.checked),
          }),
        );

      const selectRow = (key: string, value: string, options: string[], onChange: (value: string) => void) =>
        h(
          'label',
          { style: S.setRow },
          h('span', { style: S.setFieldLabel }, t(key)),
          h(
            'select',
            { style: S.setSelect, value, onChange: (event: FieldChange) => onChange(event.target.value) },
            options.map((option) => h('option', { key: option, value: option }, option)),
          ),
        );

      const settingsPanel = !settingsOpen
        ? null
        : h(
            'div',
            { style: S.settingsPop, role: 'dialog', 'aria-label': t('settings') },
            h('div', { style: S.panelLabel }, t('quickActions')),
            h(
              'div',
              { style: S.editActions },
              h(
                'button',
                {
                  type: 'button',
                  style: transferBusy ? { ...S.btnGhost, ...S.btnDisabled } : S.btnGhost,
                  disabled: transferBusy,
                  onClick: () => void exportBundle(),
                },
                t('exportJson'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: transferBusy ? { ...S.btnGhost, ...S.btnDisabled } : S.btnGhost,
                  disabled: transferBusy,
                  onClick: () => importRef.current?.click(),
                },
                t('importJson'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: backfillBusy ? { ...S.btnGhost, ...S.btnDisabled } : S.btnGhost,
                  disabled: backfillBusy,
                  onClick: () => void runBackfill(),
                },
                backfillBusy ? t('backfillRunning') : t('backfillAction'),
              ),
            ),
            h('div', { style: { ...S.panelLabel, marginTop: 4 } }, t('pluginConfig')),
            settingsLoading && settings === null
              ? h('div', { style: S.cap, role: 'status' }, t('loading'))
              : !settingsSupported
                ? h('div', { style: S.cap }, t('settingsUnavailable'))
                : settings === null
                  ? h('div', { style: S.cap }, t('settingsLoadFailed'))
                  : h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                      switchRow('recallLabel', settings.recall, (recall) => patchSettings({ recall })),
                      switchRow('redactLabel', settings.redact, (redact) => patchSettings({ redact })),
                      switchRow('observerLabel', settings.observer, (observer) => patchSettings({ observer })),
                      switchRow('semanticInjectLabel', settings.semanticInject, (semanticInject) =>
                        patchSettings({ semanticInject }),
                      ),
                      selectRow('captureModeLabel', settings.captureMode, ['normal', 'chill'], (value) =>
                        patchSettings({ captureMode: value === 'chill' ? 'chill' : 'normal' }),
                      ),
                      selectRow('chromaModeLabel', settings.chromaMode, ['off', 'http', 'embedded'], (value) =>
                        patchSettings({ chromaMode: value === 'embedded' ? 'embedded' : value === 'http' ? 'http' : 'off' }),
                      ),
                      h(
                        'label',
                        { style: S.setRow },
                        h('span', { style: S.setFieldLabel }, t('recallLimitLabel')),
                        h('input', {
                          type: 'number',
                          min: 1,
                          max: 10,
                          style: S.setField,
                          value: String(settings.recallLimit),
                          onChange: (event: FieldChange) =>
                            patchSettings({ recallLimit: numberValue(event.target.value, 1, 10) }),
                        }),
                      ),
                      h(
                        'label',
                        { style: S.setRow },
                        h('span', { style: S.setFieldLabel }, t('recallRecencyLabel')),
                        h('input', {
                          type: 'number',
                          min: 0,
                          style: S.setField,
                          value: String(settings.recallRecencyDays),
                          onChange: (event: FieldChange) =>
                            patchSettings({
                              recallRecencyDays: numberValue(event.target.value, 0, Number.MAX_SAFE_INTEGER),
                            }),
                        }),
                      ),
                      settings.chromaMode === 'http'
                        ? h(
                            'label',
                            { style: S.setStack },
                            h('span', null, t('chromaUrlLabel')),
                            h('input', {
                              type: 'text',
                              style: { ...S.setField, ...S.setWide },
                              value: settings.chromaUrl,
                              placeholder: 'http://localhost:8000',
                              onChange: (event: FieldChange) => patchSettings({ chromaUrl: event.target.value }),
                            }),
                          )
                        : null,
                      settings.chromaMode === 'embedded'
                        ? h(
                            'label',
                            { style: S.setStack },
                            h('span', null, t('runtimeMirrorLabel')),
                            h('input', {
                              type: 'text',
                              style: { ...S.setField, ...S.setWide },
                              value: settings.runtimeMirror,
                              placeholder: t('runtimeMirrorPlaceholder'),
                              onChange: (event: FieldChange) => patchSettings({ runtimeMirror: event.target.value }),
                            }),
                          )
                        : null,
                      h(
                        'button',
                        {
                          type: 'button',
                          style: settingsSaving ? { ...S.btnPrimary, ...S.btnDisabled } : S.btnPrimary,
                          disabled: settingsSaving,
                          onClick: () => void saveSettings(),
                        },
                        t('saveSettings'),
                      ),
                    ),
          );

      const toolbar = h(
        'div',
        { style: S.toolbar },
        h('h1', { style: S.toolbarTitle }, t('heading')),
        h(
          'span',
          { style: S.toolbarCount },
          fmt(t(mode === 'files' ? 'filesTotalMeta' : 'totalMeta'), { n: mode === 'files' ? fileTotal : total }),
        ),
        h('span', { style: S.toolbarScope, title: scope === '' ? t('allSessions') : scope }, scopeLabel),
        h('span', { style: S.spacer }),
        h(
          'div',
          { style: S.rangeGroup, role: 'group', 'aria-label': t('dateRange') },
          RANGES.map((value) => rangeChip(value)),
        ),
        h(
          'div',
          { style: S.searchWrap },
          h('span', { style: S.searchIcon, 'aria-hidden': true }, '⌕'),
          h('input', {
            ref: searchRef,
            style: S.searchInput,
            type: 'search',
            value: query,
            placeholder: t('search'),
            'aria-label': t('search'),
            onChange: (event: FieldChange) => setQuery(event.target.value),
          }),
        ),
        h(
          'div',
          { style: S.filterWrap, ref: filterRef },
          h(
            'button',
            {
              type: 'button',
              style: activeFilters > 0 || filterOpen ? S.btnOn : S.btnGhost,
              'aria-expanded': filterOpen,
              'aria-haspopup': 'dialog',
              onClick: () => setFilterOpen(!filterOpen),
            },
            activeFilters > 0 ? h('span', { style: S.pip, 'aria-hidden': true }) : null,
            t('filter'),
            activeFilters > 0 ? h('span', null, ` ${activeFilters}`) : null,
          ),
          filterOpen ? popover : null,
        ),
        h(
          'button',
          {
            type: 'button',
            style: previewOn ? S.btnOn : S.btnGhost,
            'aria-pressed': previewOn,
            onClick: () => setPreviewOn(!previewOn),
          },
          t('preview'),
        ),
        h('input', {
          ref: importRef,
          type: 'file',
          accept: 'application/json,.json',
          style: { display: 'none' },
          onChange: (event: FileInputChange) => void onImportFile(event),
        }),
        runtimeMode !== 'embedded'
          ? null
          : runtimeState === 'ready'
            ? semanticPill
            : h(
                'button',
                {
                  type: 'button',
                  style: runtimeBusy ? { ...S.btnGhost, ...S.btnDisabled } : S.btnGhost,
                  disabled: runtimeBusy,
                  title: runtimeState === 'error' ? runtimeError : undefined,
                  onClick: () => void prepareRuntime(),
                },
                runtimeBusy
                  ? t('semanticPreparing')
                  : runtimeState === 'error'
                    ? t('semanticRetry')
                    : t('semanticEnable'),
              ),
        groups.length === 0
          ? null
          : h(
              'button',
              { type: 'button', style: S.btnGhost, onClick: () => void merge() },
              fmt(t('mergeCount'), { n: groups.length }),
            ),
        h(
          'div',
          { style: S.filterWrap, ref: settingsRef },
          h(
            'button',
            {
              type: 'button',
              style: settingsOpen ? S.btnOn : S.btnGhost,
              'aria-expanded': settingsOpen,
              'aria-haspopup': 'dialog',
              onClick: () => setSettingsOpen(!settingsOpen),
            },
            `⚙ ${t('settings')}`,
          ),
          settingsPanel,
        ),
      );

      const rail = h(
        'aside',
        { style: S.rail },
        h(
          'div',
          { style: S.nav, role: 'group', 'aria-label': t('switchView') },
          navItem('timeline', t('timeline')),
          navItem('sessions', t('sessions')),
          navItem('files', t('files')),
        ),
        h(
          'div',
          { style: { ...S.card, ...S.mini } },
          h('div', { style: S.cap }, t('last30')),
          h(
            'div',
            { style: S.bars },
            (stats?.days ?? []).map((day) =>
              h('div', {
                key: day.day,
                style: {
                  ...S.bar,
                  height: `${Math.max(2, Math.round((day.count / peak) * 38))}px`,
                  ...(day.count > 0 ? S.barHot : {}),
                },
                title: fmt(t('barTitle'), { day: day.day, n: day.count }),
              }),
            ),
          ),
        ),
        h(
          'div',
          { style: { ...S.card, ...S.sideNote }, role: 'group', 'aria-label': t('switchSession') },
          h('div', { style: { ...S.cap, marginBottom: 4 } }, t('switchSession')),
          currentSessionId === ''
            ? null
            : scopeItem(currentSessionId, t('thisSession'), ''),
          scopeItem('', t('allSessions'), ''),
          sessionsLoading && recentSessions.length === 0
            ? h('div', { style: S.cap }, t('sessionsLoading'))
            : recentSessions
                // The current session already has its own entry above.
                .filter((entry) => entry.sessionId !== currentSessionId)
                .slice(0, 8)
                .map((entry) =>
                  scopeItem(
                    entry.sessionId,
                    displayTitle(entry.intent) || entry.sessionId,
                    fmt(t('totalMeta'), { n: entry.records }),
                  ),
                ),
        ),
      );

      const sessionCard = (session: SessionGroup) => {
        const key = `s:${session.sessionId}`;
        const selectedHere = selected === session.newest.id;
        const hoveredHere = hovered === key;
        const showAction = hoveredHere || selectedHere;
        return h(
          'div',
          {
            style: selectedHere
              ? { ...S.sessionCard, ...S.cardOn }
              : hoveredHere
                ? { ...S.sessionCard, ...S.cardHover }
                : S.sessionCard,
            onMouseEnter: () => setHovered(key),
            onMouseLeave: () => setHovered((current) => (current === key ? '' : current)),
          },
          h(
            'button',
            { type: 'button', style: S.sessionMain, onClick: () => openSession(session.newest.id) },
            h(
              'span',
              { style: S.r1 },
              h('span', { style: S.rowTitle }, displayTitle(session.newest.title) || session.newest.title),
              h('span', { style: S.when }, hhmm(session.newest.createdAtEpoch)),
            ),
            h(
              'span',
              { style: S.meta },
              h('span', {
                style: { ...S.dot, background: tokenOf(session.kind) },
                'aria-hidden': true,
              }),
              h('span', { style: S.metaKind }, kindLabel(session.kind)),
              h('span', null, fmt(t('sessionMeta'), { r: session.count, f: session.files })),
            ),
            h(
              'span',
              { style: S.ticks, 'aria-hidden': true },
              session.rows.map((row) =>
                h('span', { key: row.id, style: { ...S.tick, background: tokenOf(row.kind) } }),
              ),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              style: { ...S.openAction, opacity: showAction ? 1 : 0, pointerEvents: showAction ? 'auto' : 'none' },
              'aria-label': `${t('openSession')} ${session.newest.title}`,
              onFocus: () => setHovered(key),
              onBlur: () => setHovered((current) => (current === key ? '' : current)),
              onClick: () => openSession(session.newest.id),
            },
            t('openSession'),
          ),
        );
      };

      const timelineRow = (session: SessionGroup) => {
        const key = `t:${session.newest.id}`;
        const selectedHere = selected === session.newest.id;
        const hoveredHere = hovered === key;
        return h(
          'div',
          { style: S.timelineRow },
          h('div', { style: S.timelineTime }, hhmm(session.newest.createdAtEpoch)),
          h(
            'div',
            { style: S.timelineLine },
            h('span', {
              style: { ...S.timelineDot, background: tokenOf(session.kind) },
              'aria-hidden': true,
            }),
          ),
          h(
            'button',
            {
              type: 'button',
              style: selectedHere
                ? { ...S.timelineCard, ...S.cardOn }
                : hoveredHere
                  ? { ...S.timelineCard, ...S.cardHover }
                  : S.timelineCard,
              onClick: () => openSession(session.newest.id),
              onMouseEnter: () => setHovered(key),
              onMouseLeave: () => setHovered((current) => (current === key ? '' : current)),
            },
            h('span', { style: S.timelineTitle }, displayTitle(session.newest.title) || session.newest.title),
            h(
              'span',
              { style: S.timelineMeta },
              h('span', null, kindLabel(session.kind)),
              h('span', { 'aria-hidden': true }, '·'),
              h('span', null, fmt(t('timelineMeta'), { n: session.count })),
            ),
          ),
        );
      };

      const recordCount = (items: SessionGroup[]): number =>
        items.reduce((sum, session) => sum + session.count, 0);

      const list = h(
        'div',
        { role: 'list', style: S.list },
        dayGroups.map((group) =>
          h(
            'div',
            { key: group.key, role: 'group', 'aria-label': group.tag, style: S.dayGroup },
            h(
              'div',
              { style: S.group },
              h(
                'span',
                { style: S.groupTag },
                mode === 'timeline'
                  ? group.tag === t('today')
                    ? `${t('today')} · ${group.date}`
                    : group.date
                  : group.tag,
              ),
              h(
                'span',
                { style: S.groupMeta },
                mode === 'timeline'
                  ? fmt(t('timelineDayMeta'), { n: recordCount(group.items) })
                  : fmt(t('dayMeta'), { r: recordCount(group.items), s: group.items.length }),
              ),
              h('span', { style: S.groupLine }),
            ),
            group.items.map((session) =>
              h(
                'div',
                { key: session.sessionId, role: 'listitem' },
                mode === 'timeline' ? timelineRow(session) : sessionCard(session),
              ),
            ),
          ),
        ),
      );

      const fileCard = (row: FileStatRow) => {
        const key = `f:${row.path}`;
        const selectedHere = selectedFile === row.path;
        const hoveredHere = hovered === key;
        const showAction = hoveredHere || selectedHere;
        const file = splitPath(row.path);
        return h(
          'div',
          {
            style: selectedHere
              ? { ...S.sessionCard, ...S.cardOn }
              : hoveredHere
                ? { ...S.sessionCard, ...S.cardHover }
                : S.sessionCard,
            onMouseEnter: () => setHovered(key),
            onMouseLeave: () => setHovered((current) => (current === key ? '' : current)),
          },
          h(
            'button',
            { type: 'button', style: S.sessionMain, onClick: () => openFile(row) },
            h(
              'span',
              { style: S.r1 },
              h(
                'span',
                { style: S.filePath, title: row.path },
                file.dir === '' ? null : h('span', { style: S.fileDir }, file.dir),
                h('span', { style: S.fileName }, file.name),
              ),
              h(
                'span',
                { style: showAction ? { ...S.fileCounts, ...S.fileCountsOn } : S.fileCounts },
                fmt(t('fileCounts'), { w: row.writes, r: row.reads }),
              ),
              h('span', { style: S.when, title: stamp(row.lastAt) }, `${dayTag(row.lastAt)} ${hhmm(row.lastAt)}`),
            ),
            h(
              'span',
              { style: { ...S.meta, paddingRight: 110 } },
              h('span', {
                style: { ...S.dot, background: tokenOf(row.kind) },
                'aria-hidden': true,
              }),
              h('span', { style: S.fileLatest }, displayTitle(row.latestTitle) || row.latestTitle),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              style: { ...S.fileFilterAction, opacity: showAction ? 1 : 0.72 },
              'aria-label': `${t('filterByFile')} ${row.path}`,
              onFocus: () => setHovered(key),
              onBlur: () => setHovered((current) => (current === key ? '' : current)),
              onClick: () => {
                scopeTouched.current = true;
                setScope('');
                setQuery(row.path);
                setMode('sessions');
                // The 200 ms list debounce would otherwise paint the stale session rows first.
                setRows([]);
                setBusy(true);
              },
            },
            t('filterByFile'),
          ),
        );
      };

      const fileList = h(
        'div',
        { role: 'list', style: S.list },
        fileRows.map((row) => h('div', { key: row.path, role: 'listitem' }, fileCard(row))),
      );

      const filesHaveFilter = query !== '' || project !== '' || kinds.length > 0;
      const emptyState = h(
        'div',
        { style: S.stateCard },
        h(
          'div',
          { style: S.stateTitle },
          mode === 'files'
            ? filesHaveFilter
              ? t('noMatchTitle')
              : t('emptyTitle')
            : nothingMatches
              ? t('noMatchTitle')
              : t('emptyTitle'),
        ),
        h(
          'div',
          { style: S.stateCopy },
          mode === 'files'
            ? filesHaveFilter
              ? t('noMatchFilters')
              : t('filesEmpty')
            : nothingMatches
              ? query !== ''
                ? fmt(t('noMatchQuery'), { q: query, days })
                : t('noMatchFilters')
              : t('empty'),
        ),
        (mode === 'files' ? filesHaveFilter : nothingMatches)
          ? h('button', { type: 'button', style: S.btnGhost, onClick: clearFilters }, t('clearFilters'))
          : null,
      );

      const mainParts: unknown[] = [];
      if (previewOn) {
        mainParts.push(
          h(
            'pre',
            { key: 'preview', style: previewText === '' ? { ...S.previewBlock, ...S.previewEmpty } : S.previewBlock },
            previewText === '' ? t('previewEmpty') : previewText,
          ),
        );
      }
      if (opError !== '') {
        mainParts.push(
          h(
            'div',
            { key: 'op-error', role: 'alert', style: S.errorBar },
            h('span', { style: S.errorText }, opError),
            h(
              'button',
              { type: 'button', style: S.btnGhost, 'aria-label': t('dismiss'), onClick: () => setOpError('') },
              '×',
            ),
          ),
        );
      }
      if (loadError !== '') {
        const retrying = mode === 'files' ? filesLoading : busy;
        mainParts.push(
          h(
            'div',
            { key: 'error', role: 'alert', style: S.errorBar },
            h('span', { style: S.errorText }, `${t('loadError')} · ${loadError}`),
            h(
              'button',
              {
                type: 'button',
                style: retrying ? { ...S.btnGhost, ...S.btnDisabled } : S.btnGhost,
                disabled: retrying,
                onClick: () => {
                  void load();
                  if (mode === 'files') void loadFiles();
                },
              },
              t('retry'),
            ),
          ),
        );
      }
      if (mode === 'files') {
        if (filesLoading && fileRows.length === 0) {
          mainParts.push(h('div', { key: 'loading', role: 'status', style: S.loading }, t('filesLoading')));
        } else if (fileRows.length === 0 && loadError === '') {
          mainParts.push(h('div', { key: 'empty' }, emptyState));
        } else if (fileRows.length > 0) {
          mainParts.push(h('div', { key: 'file-list' }, fileList));
        }
      } else if (busy && rows.length === 0) {
        mainParts.push(h('div', { key: 'loading', role: 'status', style: S.loading }, t('loading')));
      } else if (rows.length === 0 && loadError === '') {
        mainParts.push(h('div', { key: 'empty' }, emptyState));
      } else if (rows.length > 0) {
        mainParts.push(h('div', { key: 'list' }, list));
      }
      const main = h(
        'div',
        {
          style: {
            ...S.main,
            opacity: drawerVisible ? 0.45 : 1,
            transition: 'opacity 300ms ease-out',
          },
          onClick: (event: ClickEventLike) => {
            if (drawerVisible && !editing && !isControl(event.target)) closeDrawer();
          },
        },
        ...mainParts,
      );

      const siblings =
        record === null
          ? []
          : rows.filter((row) => row.sessionId === record.sessionId && row.id !== record.id);
      const near = siblings.length > 0 ? siblings : nearRows;

      const detailBody =
        record === null
          ? null
          : h(
              'div',
              { style: S.drawerBody },
              record.text === ''
                ? null
                : h('p', { style: expanded ? S.para : { ...S.para, ...S.clamp3 } }, record.text),
              record.text !== '' && !expanded
                ? h('button', { type: 'button', style: S.more, onClick: () => setExpanded(true) }, t('expand'))
                : null,
              record.facts.length === 0
                ? null
                : h(
                    'div',
                    null,
                    h('div', { style: S.secLabel }, t('facts')),
                    h(
                      'ul',
                      { style: S.factList },
                      record.facts.map((fact, index) => h('li', { key: `fact${index}`, style: S.factItem }, fact)),
                    ),
                  ),
              record.files.length === 0
                ? null
                : h(
                    'div',
                    null,
                    h('div', { style: S.secLabel }, t('files')),
                    record.files.map((file) => h('div', { key: file, style: S.fileLine }, file)),
                  ),
              record.reads.length === 0
                ? null
                : h(
                    'div',
                    null,
                    h(
                      'button',
                      {
                        type: 'button',
                        style: S.fold,
                        'aria-expanded': fold === 'reads',
                        onClick: () => setFold(fold === 'reads' ? '' : 'reads'),
                      },
                      fmt(t('readsFold'), { n: record.reads.length }),
                      h('span', { style: { ...S.foldChev, transform: fold === 'reads' ? 'rotate(90deg)' : 'none' }, 'aria-hidden': true }, '›'),
                    ),
                    fold === 'reads'
                      ? h(
                          'div',
                          { style: S.foldBody },
                          record.reads.map((file, index) => h('div', { key: `r${index}`, style: S.fileLine }, file)),
                        )
                      : null,
                  ),
              record.cmds.length === 0
                ? null
                : h(
                    'div',
                    null,
                    h(
                      'button',
                      {
                        type: 'button',
                        style: S.fold,
                        'aria-expanded': fold === 'cmds',
                        onClick: () => setFold(fold === 'cmds' ? '' : 'cmds'),
                      },
                      fmt(t('commandsFold'), { n: record.cmds.length }),
                      h('span', { style: { ...S.foldChev, transform: fold === 'cmds' ? 'rotate(90deg)' : 'none' }, 'aria-hidden': true }, '›'),
                    ),
                    fold === 'cmds'
                      ? h(
                          'div',
                          { style: S.foldBody },
                          record.cmds.map((command, index) => h('span', { key: `c${index}`, style: S.cmdLine }, command)),
                        )
                      : null,
                  ),
              near.length === 0
                ? null
                : h(
                    'div',
                    null,
                    h(
                      'button',
                      {
                        type: 'button',
                        style: S.fold,
                        'aria-expanded': fold === 'nearby',
                        onClick: () => setFold(fold === 'nearby' ? '' : 'nearby'),
                      },
                      fmt(t('nearbyFold'), { n: near.length }),
                      h('span', { style: { ...S.foldChev, transform: fold === 'nearby' ? 'rotate(90deg)' : 'none' }, 'aria-hidden': true }, '›'),
                    ),
                    fold === 'nearby'
                      ? h(
                          'div',
                          { style: S.foldBody },
                          near.map((row) =>
                            h(
                              'button',
                              {
                                key: row.id,
                                type: 'button',
                                style: S.neighbor,
                                onClick: () => setOpenId(row.id),
                              },
                              h('span', { style: S.neighborTime }, hhmm(row.createdAtEpoch)),
                              h('span', {
                                style: { ...S.dot, width: 6, height: 6, background: tokenOf(row.kind) },
                                'aria-hidden': true,
                              }),
                              h('span', { style: S.neighborTitle }, row.title),
                            ),
                          ),
                        )
                      : null,
                  ),
            );

      const editBody = h(
        'div',
        { style: S.drawerBody },
        h('input', {
          type: 'text',
          style: S.editField,
          value: draftTitle,
          'aria-label': t('editTitle'),
          onChange: (event: FieldChange) => setDraftTitle(event.target.value),
        }),
        h('textarea', {
          rows: 5,
          style: S.editArea,
          value: draftText,
          'aria-label': t('editText'),
          onChange: (event: FieldChange) => setDraftText(event.target.value),
        }),
        h(
          'div',
          { style: S.editActions },
          h(
            'button',
            {
              type: 'button',
              style: saving ? { ...S.btnPrimary, ...S.btnDisabled } : S.btnPrimary,
              disabled: saving,
              onClick: () => void save(),
            },
            t('save'),
          ),
          h('button', { type: 'button', style: S.btnGhost, onClick: () => setEditing(false) }, t('cancel')),
        ),
      );

      const detailFooter =
        record === null || editing
          ? null
          : h(
              'div',
              { style: S.drawerFoot },
              h(
                'button',
                {
                  type: 'button',
                  style: S.btnPrimary,
                  onClick: () => openRecordSession(record),
                },
                t('openSession'),
              ),
              h('button', { type: 'button', style: S.btnGhost, onClick: () => copyId(record.id) }, t('copyId')),
              h('button', { type: 'button', style: S.btnGhost, onClick: startEdit }, t('edit')),
              h(
                'button',
                {
                  type: 'button',
                  style: confirming ? S.btnDanger : S.btnGhost,
                  onClick: () => {
                    if (confirming) void remove(record.id);
                    else setConfirming(true);
                  },
                },
                confirming ? t('confirmDelete') : t('delete'),
              ),
            );

      const drawer = h(
        'div',
        {
          style: {
            ...S.drawerWrap,
            width: drawerVisible ? 360 : 0,
            marginLeft: drawerVisible ? 0 : -14,
            visibility: drawerVisible ? 'visible' : 'hidden',
            pointerEvents: drawerVisible ? 'auto' : 'none',
            transition: 'width 300ms ease-out, margin-left 300ms ease-out, visibility 300ms',
          },
        },
        // Render the panel while it collapses so the 300 ms slide-out keeps its content.
        h(
          'div',
          {
            ref: drawerRef,
            tabIndex: -1,
            role: 'dialog',
            'aria-label': t('detailLabel'),
            style: {
              ...S.drawer,
              transform: drawerVisible ? 'translateX(0)' : 'translateX(16px)',
              opacity: drawerVisible ? 1 : 0,
              boxShadow: drawerFocus
                ? 'inset 0 0 0 2px var(--dsw-alias-brand-primary), 0 8px 28px color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent)'
                : S.drawer.boxShadow,
              transition: 'transform 300ms ease-out, opacity 300ms ease-out',
            },
            onFocus: () => setDrawerFocus(true),
            onBlur: (event: FocusEventLike) => {
              const next = event.relatedTarget instanceof Node ? event.relatedTarget : null;
              if (!event.currentTarget.contains(next)) setDrawerFocus(false);
            },
          },
          record === null
            ? h(
                'div',
                { style: { ...S.drawerBody, ...S.detailHint }, role: 'status' },
                detailLoading ? t('detailLoading') : openId === '' ? t('detailHint') : t('detailMissing'),
              )
            : h(
                'div',
                { style: S.drawerInner },
                h(
                  'div',
                  { style: S.drawerHead },
                  h(
                    'div',
                    { style: S.drow },
                    h(
                      'span',
                      {
                        style: {
                          ...S.badge,
                          color: tokenOf(record.kind),
                          background: `color-mix(in srgb, ${tokenOf(record.kind)} 12%, transparent)`,
                        },
                      },
                      h('span', {
                        style: { ...S.dot, width: 6, height: 6, background: tokenOf(record.kind) },
                        'aria-hidden': true,
                      }),
                      kindLabel(record.kind),
                    ),
                    h('span', { title: stamp(record.createdAt) }, hhmm(record.createdAt)),
                    h('span', { 'aria-hidden': true }, '·'),
                    h('span', null, fmt(t('round'), { n: record.turn })),
                  ),
                  h('h2', { style: S.drawerTitle }, record.title),
                ),
                editing ? editBody : detailBody,
                detailFooter,
              ),
        ),
      );

      return h(
        'div',
        { style: S.root },
        toolbar,
        status === '' ? null : h('div', { style: S.statusLine, role: 'status' }, status),
        h('div', { style: S.body }, rail, main, drawer),
      );
    }

    return {
      inject: ['slots', 'locale', 'connection'],
      apply(ctx: ViewContext) {
        slotsApi = ctx.slots;
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'dsh-mem: dictionaries');
        t = ctx.locale.bind(NS);
        rpc = async <T>(method: string, payload?: unknown): Promise<T> => {
          let result: unknown = await ctx.connection.rpc.call(CHANNEL, method, payload ?? {});
          if (isEnvelope(result) && isEnvelope(result.result)) {
            result = result.result;
          }
          if (isEnvelope(result) && result.ok === true) return result.value as T;
          if (isEnvelope(result) && result.ok === false) {
            const message = isEnvelope(result.error) ? result.error.message : undefined;
            throw new Error(String(message ?? 'memory read failed'));
          }
          return result as T;
        };
        ctx.effect(
          () =>
            ctx.slots.inject('conversation.view', () =>
              ctx.slots.register(
                { name: 'conversation.view', id: 'memory', order: 15, label: () => t('view'), locale: NS },
                MemoryView,
              ),
            ),
          'dsh-mem: view',
        );
        // Unload must never leave the composer takeover behind.
        ctx.effect(() => () => setComposerHidden(false), 'dsh-mem: composer');
      },
    };
  },
});
