// Assert-based self-check: drives the real plugin through a fake ctx (SQLite store, 11 tools, route).
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { apply } from '../dist/plugin.js';
import { createEmbeddedSemanticIndex } from '../dist/memory/embedded-chroma.js';
import { createEmbeddedRuntimeManager } from '../dist/memory/runtime.js';
import { createSemanticIndex } from '../dist/memory/semantic-index.js';
import { openMemoryStore } from '../dist/memory/store.js';
import { createMemoryTools } from '../dist/memory/tools.js';
import { registerViewApi } from '../dist/memory/api.js';
import { loadSettingsOverrides, saveSettingsOverrides } from '../dist/memory/settings.js';
import { backfillSessions } from '../dist/session/backfill.js';
import { capture } from '../dist/session/capture.js';
import { observeTurn, flushObserver, stopObservers } from '../dist/session/observer.js';
import { recallBlockFor } from '../dist/session/recall.js';
import { classifyPair, exactTitleMatch } from '../dist/memory/dedup.js';
import { clamp, clean, setRedactEnabled } from '../dist/shared/text.js';

const home = mkdtempSync(join(tmpdir(), 'dsh-mem-'));
process.env.DSH_HOME = home;

const assert = (ok, label) => {
  if (!ok) throw new Error(`FAIL ${label}`);
  console.log(`ok   ${label}`);
};

// Legacy JSON cache from 0.1.0 must be imported once.
mkdirSync(join(home, 'dsh-mem'), { recursive: true });
writeFileSync(
  join(home, 'dsh-mem', 'memory.json'),
  JSON.stringify({ version: 1, nextId: 9, records: [{ project: 'legacy', kind: 'decision', title: 'old note', text: '', facts: [], files: [], reads: [], cmds: [], source: 'agent', createdAt: Date.now() - 86400000 }], sessions: {}, watermark: {} }),
);

const backfillEvents = [
  { type: 'turn/start', seq: 1, time: 1_700_000_000_000, data: { turn: 1 } },
  { type: 'user/message', seq: 2, time: 1_700_000_000_001, data: { content: [{ type: 'text', text: '历史会话：整理旧数据' }] } },
  { type: 'tool/call', seq: 3, time: 1_700_000_000_002, data: { name: 'write', arguments: JSON.stringify({ file_path: 'old/import.ts' }) } },
  { type: 'turn/end', seq: 4, time: 1_700_000_000_003, data: { turn: 1, reason: { kind: 'completed' } } },
];
const fakeQuery = {
  listSessions: async () => [{ header: { id: 's-old', cwd: 'C:\\work\\alpha', createdAt: 1_700_000_000_000 }, persisted: true }],
  observeSession: async () => ({ events: backfillEvents }),
};

let onEvent = null;
const tools = new Map();
const routes = [];
const skills = [];
const disposers = [];
let recallProvider = null;
const ctx = {
  on(name, handler) {
    if (name === 'session/event') onEvent = handler;
  },
  effect(fn) {
    const dispose = fn();
    if (typeof dispose === 'function') disposers.push(dispose);
  },
  logger: { warn() {} },
  tools: { register(definition) { tools.set(definition.name, definition); } },
  skills: { register(skill) { skills.push(skill); } },
  systemPrompt: { section() {}, context(entry) { recallProvider = entry.text; } },
  webServer: { register(route) { routes.push(route); } },
  connection: { requestRejection: () => undefined },
  sessionQuery: fakeQuery,
};

apply(ctx, {});

assert(
  [...tools.keys()].join(',') === 'mem_search,mem_timeline,mem_get_observations,mem_save,mem_context,mem_delete,mem_update,mem_merge,mem_backfill,mem_export,mem_import',
  'registers the eleven memory tools',
);
assert(skills[0]?.name === 'mem-search' && skills[0].source === 'bundled', 'registers the mem-search skill');
assert(routes[0]?.path === '/dsh-mem', 'registers the read route');
assert(existsSync(join(home, 'dsh-mem', 'memory.db')), 'opens memory.db');
assert(existsSync(join(home, 'dsh-mem', 'memory.json.migrated')), 'retires the legacy JSON cache');

const session = { id: 's1', header: { cwd: 'C:\\work\\alpha' } };
const emit = (type, data, seq) => onEvent(session, { type, seq, time: Date.now(), data });
const tool = (name, args) => ({ name, arguments: JSON.stringify(args), callId: `c-${Math.random()}`, turn: 1, step: 0 });
let seq = 0;

emit('turn/start', { turn: 1 }, ++seq);
emit('user/message', { role: 'user', content: [{ type: 'text', text: '修复连接池泄漏 <private>密钥</private>' }] }, ++seq);
emit('tool/call', tool('edit', { file_path: 'src/db.ts' }), ++seq);
emit('tool/result', { turn: 1, step: 0, message: { role: 'tool', isError: true, content: [{ type: 'text', text: 'TypeError: pool closed' }] } }, ++seq);
emit('turn/end', { turn: 1, reason: { kind: 'completed' } }, ++seq);

emit('turn/start', { turn: 2 }, ++seq);
emit('tool/call', tool('read', { file_path: 'src/pool.ts' }), ++seq);
emit('turn/end', { turn: 2, reason: { kind: 'completed' } }, ++seq);

emit('turn/start', { turn: 3 }, ++seq);
emit('tool/call', tool('todo_write', { todos: [{ content: '补 README', status: 'pending' }, { content: '已完成项', status: 'completed' }] }), ++seq);
emit('turn/end', { turn: 3, reason: { kind: 'completed' } }, ++seq);

const search = tools.get('mem_search');
const timeline = tools.get('mem_timeline');
const get = tools.get('mem_get_observations');
const save = tools.get('mem_save');
const context = tools.get('mem_context');
const removeTool = tools.get('mem_delete');
const exportTool = tools.get('mem_export');
const importTool = tools.get('mem_import');

assert(
  Array.isArray(search.parameters?.properties?.type?.enum) &&
    search.parameters.properties.type.enum.includes('prompts'),
  'mem_search schema type enum includes prompts',
);
assert(
  Array.isArray(search.parameters?.properties?.orderBy?.enum) &&
    search.parameters.properties.orderBy.enum.includes('relevance'),
  'mem_search schema orderBy enum includes relevance',
);

const newest = await search.execute({});
assert(newest.total === 3 && newest.items[0].id === 3 && newest.items[1].id === 2, 'newest first, legacy row counted');
assert(typeof newest.items[0].id === 'number', 'ids are integers');
assert(newest.content.includes('修复连接池泄漏'), 'title keeps the intent');
assert(!newest.content.includes('密钥'), 'private content stripped');

const cjk = await search.execute({ query: '修复连接' });
assert(cjk.total === 1 && cjk.items[0].id === 2, 'trigram MATCH on CJK');
const short = await search.execute({ query: '修复' });
assert(short.total === 1, 'two-character CJK falls back to LIKE');
const latin = await search.execute({ query: 'pool' });
assert(latin.total >= 1, 'latin substring');
const filtered = await search.execute({ obsType: 'bugfix' });
assert(filtered.total === 1 && filtered.items[0].id === 2, 'obsType filter');
const legacyOnly = await search.execute({ project: 'legacy' });
assert(legacyOnly.total === 1 && legacyOnly.items[0].id === 1, 'project filter');
const paged = await search.execute({ limit: 1, offset: 1 });
assert(paged.items.length === 1 && paged.total === 3 && paged.items[0].id === 2, 'offset paging');
const older = await search.execute({ orderBy: 'date_asc' });
assert(older.items[0].id === 1, 'date_asc order');

const around = await timeline.execute({ anchor: 2, depthBefore: 1, depthAfter: 1 });
assert(around.items.map((item) => item.id).join(',') === '2,3', 'timeline around an anchor');
const byQuery = await timeline.execute({ query: 'pool' });
assert(byQuery.items.some((item) => item.id === 2 || item.id === 3), 'timeline resolves a query anchor');

const detail = await get.execute({ ids: [2, 999] });
assert(detail.items.length === 1 && detail.content.includes('src/db.ts') && detail.content.includes('TypeError'), 'full record by id');

const saved = await save.execute({ text: '采用 SQLite 存储', kind: 'decision' }, { agent: { session } });
assert(saved.items[0].id === 4 && saved.items[0].project === 'alpha', 'mem_save uses the calling session');
const savedHit = await search.execute({ query: 'SQLite' });
assert(savedHit.total === 1 && savedHit.items[0].id === 4, 'mem_save is searchable');

const merged = await save.execute(
  { title: '采用 SQLite 存储', text: '改用 SQLite + FTS5 存储', kind: 'decision' },
  { agent: { session } },
);
assert(merged.items[0].id === saved.items[0].id, 'mem_save refreshes the same project+title instead of duplicating');
assert(merged.content.startsWith('Updated #'), 'dedupe reports an update');
assert((await search.execute({ query: 'FTS5' })).total === 1, 'dedupe leaves one searchable row');

const sessions = await search.execute({ type: 'sessions' });
assert(sessions.items.length === 1 && sessions.items[0].sessionId === 's1', 'type=sessions folds the digest');

const block = recallProvider({ agent: { session: { id: 's2', header: { cwd: 'C:\\work\\alpha' } } } });
assert(block.includes('#3') && block.includes('last session'), 'recall block for a new session');
assert(block.includes('- did:') && block.includes('- learned:'), 'recall reads the session summary, not just the first prompt');
assert(block.includes('- open: 补 README'), 'recall carries the open work items');
const prompts = await search.execute({ type: 'prompts', query: '修复连接' });
assert(prompts.total >= 1 && prompts.content.includes('修复'), 'type=prompts searches stored prompts');
assert((await context.execute({}, { agent: { session: { id: 's2', header: { cwd: 'C:\\work\\alpha' } } } })).content === block, 'mem_context returns the same block');
assert(recallProvider({ agent: { session: { id: 's9', header: { origin: 'subagent', cwd: 'C:\\work\\alpha' } } } }) === '', 'subagents are skipped');

const handler = routes[0].handler;
const makeRpc = (routeHandler) => async (method, payload) => {
  const req = Readable.from([JSON.stringify({ rpcId: 'rpc-7', method, payload })]);
  const res = { status: 0, body: '', writeHead(status) { this.status = status; }, end(body) { this.body = body ?? ''; } };
  await routeHandler(req, res);
  return JSON.parse(res.body);
};
const rpc = makeRpc(handler);
const records = await rpc('records', { limit: 5 });
assert(records.result.ok === true && records.rpcId === 'rpc-7', 'route echoes rpcId');
assert(records.result.value.rows.length === 4 && Number.isFinite(records.result.value.rows[0].createdAt), 'route rows carry createdAt');
assert((await rpc('detail', { ids: [2] })).result.value.records[0].files[0] === 'src/db.ts', 'route detail');
assert((await rpc('stats', { days: 7 })).result.value.days.length === 7, 'route stats');
const sessionsPage = await rpc('sessions', { limit: 5 });
assert(
  sessionsPage.result.value.sessions.some((entry) => entry.sessionId === 's1' && entry.records >= 2),
  'route sessions lists digests with record counts',
);
// A subagent Session must never enter the index or the switcher.
const subagent = { id: 'ab12cd34-0000-4000-8000-000000000000', header: { cwd: 'C:\\work\\alpha', origin: 'subagent' } };
onEvent(subagent, { type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1 } });
onEvent(subagent, { type: 'tool/call', seq: 2, time: Date.now(), data: { name: 'read', arguments: JSON.stringify({ file_path: 'x.ts' }) } });
onEvent(subagent, { type: 'turn/end', seq: 3, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } });
const afterSubagent = await rpc('sessions', { limit: 10 });
assert(!afterSubagent.result.value.sessions.some((entry) => entry.sessionId.startsWith('ab12')), 'subagent sessions never reach the list');
assert(clean('<system-reminder>catalog changed</system-reminder> 真实意图') === '真实意图', 'clean strips host reminders from intents');
const scoped = await rpc('records', { sessionId: 's1', limit: 20 });
assert(scoped.result.value.rows.every((row) => row.sessionId === 's1') && scoped.result.value.total >= 2, 'route records filters by session');

// Auto-redaction: high-confidence secrets become <redacted type='...'/> without mangling file paths.
const secretSample = [
  'openai=sk-1234567890abcdefghijklmnop',
  'gh=ghp_1234567890abcdefghijklmnop',
  'pat=github_pat_1234567890abcdefghijklmnop',
  'aws=AKIAIOSFODNN7EXAMPLE',
  'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
  'pem=-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----',
  'auth=Bearer abcdefghijklmnopqrstuvwxyz012345',
  'API_KEY=super_secret_token_123456',
].join(' ');
const redacted = clean(secretSample);
assert(redacted.includes("<redacted type='openai_key'/>"), 'redacts OpenAI key');
assert(redacted.includes("gh=<redacted type='github_pat'/>"), 'redacts GitHub classic PAT');
assert(redacted.includes("pat=<redacted type='github_pat'/>"), 'redacts GitHub fine-grained PAT');
assert(redacted.includes("<redacted type='aws_access_key'/>"), 'redacts AWS access key');
assert(redacted.includes("<redacted type='jwt'/>"), 'redacts JWT');
assert(redacted.includes("<redacted type='private_key_pem'/>"), 'redacts PEM private key');
assert(redacted.includes("Bearer <redacted type='bearer_token'/>"), 'redacts Bearer token');
assert(redacted.includes("API_KEY=<redacted type='secret_assignment'/>"), 'redacts API_KEY= assignment');
const safePaths = 'C:\\Users\\alice\\work\\dsh-mem\\src\\plugin.ts /usr/local/lib/dsh-mem/config.json API_KEY=./local/dev/key.txt 修复连接池超时';
assert(clean(safePaths) === safePaths, 'redaction preserves Windows/Unix paths and plain text');
setRedactEnabled(false);
assert(clean('sk-1234567890abcdefghijklmnop') === 'sk-1234567890abcdefghijklmnop', 'setRedactEnabled(false) disables redaction');
setRedactEnabled(true);
assert(clean('sk-1234567890abcdefghijklmnop') === "<redacted type='openai_key'/>", 'setRedactEnabled(true) re-enables redaction');

// File stats, exportBundle/importBundle, mem_export/mem_import, and /dsh-mem files/export/import routes.
const filesRes = await rpc('files', { project: 'alpha' });
assert(
  filesRes.result.ok === true &&
    filesRes.result.value.rows.some((row) => row.path === 'src/db.ts' && row.writes >= 1) &&
    filesRes.result.value.rows.some((row) => row.path === 'src/pool.ts' && row.reads >= 1),
  'route files aggregates read/write counts per path',
);
const exportedTool = await exportTool.execute({ project: 'alpha' }, {});
assert(
  exportedTool.bundle?.version === 1 &&
    exportedTool.bundle.observations.length >= 3 &&
    exportedTool.bundle.sessions.length >= 1,
  'mem_export builds a version-1 bundle',
);
const invalidToolImport = await importTool.execute({ bundle: '{"version":2}' }, {});
assert(invalidToolImport.imported === 0 && invalidToolImport.content.includes('Invalid'), 'mem_import rejects unsupported bundle versions');
const invalidRpcImport = await rpc('import', { bundle: { version: 2, observations: [] } });
assert(invalidRpcImport.result.ok === false && invalidRpcImport.result.error.message.includes('Invalid'), 'route import rejects invalid bundle structure');
const dupToolImport = await importTool.execute({ bundle: JSON.stringify(exportedTool.bundle) }, {});
assert(dupToolImport.imported === 0 && dupToolImport.skipped === exportedTool.bundle.observations.length, 'mem_import skips duplicates');
const exportedRoute = await rpc('export', { project: 'alpha' });
assert(exportedRoute.result.ok === true && exportedRoute.result.value.bundle.version === 1, 'route export returns bundle');
const dupRouteImport = await rpc('import', { bundle: exportedRoute.result.value.bundle });
assert(
  dupRouteImport.result.ok === true &&
    dupRouteImport.result.value.imported === 0 &&
    dupRouteImport.result.value.skipped === exportedRoute.result.value.bundle.observations.length,
  'route import skips duplicates',
);

const second = await save.execute({ title: '独立笔记', text: '另一条结论' }, { agent: { session } });
assert(second.items[0].id === 5, 'second note saved');
const edited = await tools.get('mem_update').execute({ id: 5, title: '采用 SQLite 存储' }, {});
assert(edited.content.startsWith('Updated #5'), 'mem_update edits a row');
const dupes = await rpc('duplicates', {});
assert(dupes.result.value.groups.length === 1 && dupes.result.value.groups[0].ids.length === 2, 'route duplicates finds the pair');
const mergedNote = await tools.get('mem_merge').execute({ keep: 4, drop: [5] }, {});
assert(mergedNote.content.includes('removed 1'), 'mem_merge folds duplicates');
assert((await rpc('duplicates', {})).result.value.groups.length === 0, 'merge clears the duplicate group');
const preview = await rpc('preview', { project: 'alpha' });
assert(preview.result.value.text.startsWith('[memory]'), 'route preview renders the recall block');
const routeUpdate = await rpc('update', { id: 4, title: '采用 SQLite 存储（已确认）' });
assert(routeUpdate.result.value.record.title === '采用 SQLite 存储（已确认）', 'route update edits a row');
const backfill = await tools.get('mem_backfill').execute({ limit: 5 }, {});
assert(backfill.imported === 1 && backfill.skipped === 0, 'mem_backfill imports a persisted session');
const backfilled = await search.execute({ query: '整理旧数据' });
assert(backfilled.total === 1 && backfilled.items[0].createdAtEpoch === 1_700_000_000_003, 'backfilled row keeps its original timestamp');
const again = await tools.get('mem_backfill').execute({ limit: 5 }, {});
assert(again.imported === 0 && again.skipped === 1, 'backfill skips an already indexed session');

// Fresh store import check: exported bundle restores cleanly into an empty database.
const restoreStore = openMemoryStore({ dir: join(home, 'restore') });
try {
  const restored = restoreStore.importBundle(exportedRoute.result.value.bundle);
  assert(restored.imported === exportedRoute.result.value.bundle.observations.length && restored.skipped === 0, 'importBundle restores into a fresh store');
  const fileStatRes = restoreStore.fileStats({ project: 'alpha', query: 'db.ts' });
  assert(fileStatRes.total === 1 && fileStatRes.rows[0].path === 'src/db.ts', 'fileStats filters by query');
} finally {
  restoreStore.close();
}

// The observer is off by default; exercise immediate run, 60s trailing debounce, flushObserver, and stopObservers.
const unitStore = openMemoryStore({ dir: join(home, 'unit') });
try {
  unitStore.saveSession('s-observe', { project: 'alpha', cwd: 'C:\\work\\alpha', intent: '观察者测试' });
  const unitRecord = {
    project: 'alpha',
    cwd: 'C:\\work\\alpha',
    sessionId: 's-observe',
    turn: 1,
    kind: 'change',
    title: '改了 src/x.ts',
    text: '',
    facts: [],
    files: ['src/x.ts'],
    reads: [],
    cmds: [],
    source: 'auto',
    createdAt: Date.now(),
  };
  const observedId = unitStore.insert(unitRecord);
  let llmCalls = 0;
  const observerCtx = {
    logger: { warn() {} },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    llm: {
      async *stream() {
        llmCalls += 1;
        yield { type: 'text-delta', text: `观察者第 ${llmCalls} 次叙述。` };
      },
    },
  };
  await observeTurn(observerCtx, unitStore, { id: 's-observe', header: { cwd: 'C:\\work\\alpha' } }, unitStore.get([observedId]));
  assert(llmCalls === 1 && unitStore.summary('s-observe')?.narrative === '观察者第 1 次叙述。', 'observer stores its narrative');

  // Second turn inside 60s cooldown queues a trailing run rather than dropping it.
  const observedId2 = unitStore.insert({ ...unitRecord, turn: 2, title: '改了 src/y.ts' });
  await observeTurn(observerCtx, unitStore, { id: 's-observe', header: { cwd: 'C:\\work\\alpha' } }, unitStore.get([observedId, observedId2]));
  assert(llmCalls === 1, 'observer debounces second turn within 60s cooldown');
  await flushObserver('s-observe');
  assert(llmCalls === 2 && unitStore.summary('s-observe')?.narrative === '观察者第 2 次叙述。', 'flushObserver executes the queued trailing run');

  // Queuing again and calling stopObservers must cancel pending timers with no handle leak.
  await observeTurn(observerCtx, unitStore, { id: 's-observe', header: { cwd: 'C:\\work\\alpha' } }, unitStore.get([observedId2]));
  stopObservers();
  await flushObserver('s-observe');
  assert(llmCalls === 2, 'stopObservers clears queued observer timers');
} finally {
  unitStore.close();
}

// Chroma filtering in tools.ts rankedPage and sync calls in api.ts delete/update/merge/backfill.
const chromaStore = openMemoryStore({ dir: join(home, 'chroma-sync') });
try {
  const now = Date.now();
  const alphaIn = chromaStore.insert({
    project: 'alpha',
    cwd: 'C:\\work\\alpha',
    sessionId: 's-c1',
    turn: 1,
    kind: 'decision',
    title: '数据库连接超时配置',
    text: '设置 socket timeout',
    facts: [],
    files: ['src/conn.ts'],
    reads: [],
    cmds: [],
    source: 'agent',
    createdAt: now,
  });
  const alphaOld = chromaStore.insert({
    project: 'alpha',
    cwd: 'C:\\work\\alpha',
    sessionId: 's-c1',
    turn: 2,
    kind: 'change',
    title: '过期改动记录',
    text: '旧的调整',
    facts: [],
    files: [],
    reads: [],
    cmds: [],
    source: 'auto',
    createdAt: now - 30 * 86_400_000,
  });
  const betaOther = chromaStore.insert({
    project: 'beta',
    cwd: 'C:\\work\\beta',
    sessionId: 's-c2',
    turn: 1,
    kind: 'decision',
    title: '跨项目语义命中',
    text: '不该出现在 alpha',
    facts: [],
    files: [],
    reads: [],
    cmds: [],
    source: 'agent',
    createdAt: now,
  });
  const alphaSecond = chromaStore.insert({
    project: 'alpha',
    cwd: 'C:\\work\\alpha',
    sessionId: 's-c1',
    turn: 3,
    kind: 'decision',
    title: '另一条笔记',
    text: '等待合并',
    facts: [],
    files: ['src/extra.ts'],
    reads: [],
    cmds: [],
    source: 'agent',
    createdAt: now,
  });

  const chromaCalls = { upsert: [], remove: [], query: [] };
  const mockChroma = {
    enabled: () => true,
    available: async () => true,
    async upsert(recs) {
      chromaCalls.upsert.push(recs.map((r) => r.id));
      return true;
    },
    async query(text, options) {
      chromaCalls.query.push({ text, options });
      // Return valid in-range hit + out-of-range + cross-project ids to test rankedPage filtering.
      return [
        { id: betaOther, score: 0.99 },
        { id: alphaOld, score: 0.95 },
        { id: alphaIn, score: 0.9 },
      ];
    },
    async remove(ids) {
      chromaCalls.remove.push([...ids]);
      return true;
    },
  };

  const todayIso = new Date(now).toISOString().slice(0, 10);
  const chromaTools = new Map(createMemoryTools(chromaStore, mockChroma, fakeQuery).map((t) => [t.name, t]));
  const semanticRes = await chromaTools.get('mem_search').execute({
    query: '语义同义词查询',
    project: 'alpha',
    dateStart: todayIso,
    orderBy: 'relevance',
  });
  assert(
    semanticRes.items.length === 1 && semanticRes.items[0].id === alphaIn,
    'rankedPage filters out cross-project and out-of-date semantic hits',
  );

  let syncRoute = null;
  registerViewApi(
    {
      effect(fn) { fn(); },
      webServer: { register(route) { syncRoute = route; } },
      connection: { requestRejection: () => undefined },
    },
    chromaStore,
    fakeQuery,
    mockChroma,
  );
  const syncRpc = makeRpc(syncRoute.handler);
  await syncRpc('update', { id: alphaIn, title: '数据库连接超时配置（已更新）' });
  assert(chromaCalls.upsert.some((ids) => ids.includes(alphaIn)), 'api update syncs upsert to chroma');
  await syncRpc('merge', { keep: alphaIn, drop: [alphaSecond] });
  assert(
    chromaCalls.remove.some((ids) => ids.includes(alphaSecond)) &&
      chromaCalls.upsert.filter((ids) => ids.includes(alphaIn)).length >= 2,
    'api merge syncs remove and kept upsert to chroma',
  );
  await syncRpc('delete', { ids: [alphaOld] });
  assert(chromaCalls.remove.some((ids) => ids.includes(alphaOld)), 'api delete syncs remove to chroma');
  await syncRpc('backfill', { limit: 5 });
  assert(chromaCalls.upsert.length >= 3, 'api backfill passes chroma and syncs upserts');
} finally {
  chromaStore.close();
}

// captureMode='chill' skips single-file read-only turns without intent, while normal keeps them.
const modeStore = openMemoryStore({ dir: join(home, 'capture-mode') });
try {
  const noChroma = createSemanticIndex({});
  const chillSession = { id: 's-chill', header: { cwd: 'C:\\work\\modeproj' } };
  const normalSession = { id: 's-normal', header: { cwd: 'C:\\work\\modeproj' } };
  const chillTurns = new Map();
  const chillSeen = new Map();
  capture(modeStore, chillTurns, chillSeen, chillSession, { type: 'turn/start', seq: 1, data: { turn: 1 } }, noChroma, { mode: 'chill' });
  capture(modeStore, chillTurns, chillSeen, chillSession, { type: 'tool/call', seq: 2, data: { name: 'read', arguments: JSON.stringify({ file_path: 'a.ts' }) } }, noChroma, { mode: 'chill' });
  capture(modeStore, chillTurns, chillSeen, chillSession, { type: 'turn/end', seq: 3, data: { turn: 1 } }, noChroma, { mode: 'chill' });
  assert(modeStore.sessionRecords('s-chill', 10).length === 0, 'captureMode=chill drops single-read turn without intent');

  const normalTurns = new Map();
  const normalSeen = new Map();
  capture(modeStore, normalTurns, normalSeen, normalSession, { type: 'turn/start', seq: 1, data: { turn: 1 } }, noChroma, { mode: 'normal' });
  capture(modeStore, normalTurns, normalSeen, normalSession, { type: 'tool/call', seq: 2, data: { name: 'read', arguments: JSON.stringify({ file_path: 'a.ts' }) } }, noChroma, { mode: 'normal' });
  capture(modeStore, normalTurns, normalSeen, normalSession, { type: 'turn/end', seq: 3, data: { turn: 1 } }, noChroma, { mode: 'normal' });
  assert(modeStore.sessionRecords('s-normal', 10).length === 1, 'captureMode=normal stores single-read turn');
} finally {
  modeStore.close();
}

// Value-weighted recall, token estimate (~N tok), <= 1200 chars cap, recallLimit and recallRecencyDays.
const rankStore = openMemoryStore({ dir: join(home, 'recall-rank') });
try {
  const now = Date.now();
  const day = 86_400_000;
  rankStore.saveSession('s-rank-old', { project: 'rankproj', cwd: 'C:\\work\\rankproj', intent: '架构选型' });
  const decId = rankStore.insert({
    project: 'rankproj',
    cwd: 'C:\\work\\rankproj',
    sessionId: 's-rank-old',
    turn: 1,
    kind: 'decision',
    title: '重要架构决策：采用 WAL 模式',
    text: '避免锁表并提高并发读性能',
    facts: [],
    files: ['src/db.ts'],
    reads: [],
    cmds: [],
    source: 'agent',
    createdAt: now - 5 * day,
  });
  const bugId = rankStore.insert({
    project: 'rankproj',
    cwd: 'C:\\work\\rankproj',
    sessionId: 's-rank-old',
    turn: 2,
    kind: 'bugfix',
    title: '修复高频连接泄漏',
    text: '释放超时连接',
    facts: [],
    files: [],
    reads: [],
    cmds: [],
    source: 'auto',
    createdAt: now - 4 * day,
  });
  const ancientId = rankStore.insert({
    project: 'rankproj',
    cwd: 'C:\\work\\rankproj',
    sessionId: 's-rank-old',
    turn: 3,
    kind: 'decision',
    title: '二十天前的远古决策',
    text: '用于测试时间窗过滤',
    facts: [],
    files: [],
    reads: [],
    cmds: [],
    source: 'agent',
    createdAt: now - 20 * day,
  });
  for (let i = 0; i < 4; i += 1) {
    rankStore.insert({
      project: 'rankproj',
      cwd: 'C:\\work\\rankproj',
      sessionId: 's-rank-old',
      turn: 4 + i,
      kind: 'change',
      title: `常规小改动 ${i}`,
      text: '微调',
      facts: [],
      files: [],
      reads: [],
      cmds: [],
      source: 'auto',
      createdAt: now - i * 1000,
    });
  }

  const weighted = recallBlockFor(rankStore, { project: 'rankproj', excludeSessionId: 's-new', limit: 2, recencyDays: 10 });
  assert(weighted.length <= 1200, 'recallBlock stays within 1200 characters');
  assert(weighted.includes(`#${decId} decision`) && weighted.includes(`#${bugId} bugfix`), 'value-weighted recall keeps older decision/bugfix over newer routine changes');
  assert(!weighted.includes(`#${ancientId}`), 'recallRecencyDays filters out records older than window');
  const recordLines = weighted.split('\n').filter((line) => /^- #\d+ /.test(line));
  assert(recordLines.length === 2 && recordLines.every((line) => /\(~\d+ tok\)$/.test(line)), 'recallLimit caps record lines and appends (~N tok)');
} finally {
  rankStore.close();
}

const removed = await removeTool.execute({ ids: [1, 9999] }, {});
assert(removed.content.includes('Deleted 1'), 'mem_delete reports the removed count');
assert((await search.execute({ project: 'legacy' })).total === 0, 'deleted row leaves the index');
assert((await rpc('delete', { ids: [2] })).result.value.removed === 1, 'route delete');
assert((await rpc('detail', { ids: [2] })).result.value.records.length === 0, 'deleted row leaves the detail route');

// Tier-0 merges a punctuation-only variant; Tier-1 only produces review candidates.
const flatIdf = () => 1;
assert(!exactTitleMatch('Fix C++ bug.', 'fix c + + bug'), 'identifiers keep C++ apart from prose');
assert(
  classifyPair('alpha beta gamma', 'gamma beta alpha', flatIdf, { cosineThreshold: 0.8, vetoThetaIdf: 2, minSharedTokens: 2 }) ===
    'candidate',
  'reordered tokens are a review candidate',
);
assert(
  classifyPair('fix rdlp-api leak', 'fix rdlp-plugin leak', (token) => (token.startsWith('rdlp-') ? 3 : 0.5), {
    cosineThreshold: 0.8,
    vetoThetaIdf: 2,
    minSharedTokens: 1,
  }) === 'none',
  'a rare discriminating token vetoes the merge',
);
const labA = await save.execute({ title: 'dedup alpha beta', text: 'first', project: 'dedup-lab' }, {});
const labB = await save.execute({ title: 'dedup alpha beta.', text: 'second', project: 'dedup-lab' }, {});
assert(labB.content.startsWith('Updated #') && labB.items[0].id === labA.items[0].id, 'tier-0 merges a punctuation-only variant');
for (let index = 0; index < 9; index += 1) {
  await save.execute({ title: `lab note ${index} token${index}`, text: 'noise', project: 'dedup-lab' }, {});
}
const reorderA = await save.execute({ title: 'alpha beta gamma delta', text: 'reword a', project: 'dedup-lab' }, {});
const reorderB = await save.execute({ title: 'gamma delta alpha beta', text: 'reword b', project: 'dedup-lab' }, {});
assert(reorderB.items[0].id !== reorderA.items[0].id, 'a Tier-1 reword is not silently merged');
assert(reorderB.content.includes('Near-duplicate of #'), 'the saved row points at its review candidate');
const candidateGroups = await rpc('duplicates', {});
const candidateGroup = candidateGroups.result.value.groups.find((group) => group.ids.includes(reorderA.items[0].id));
assert(candidateGroup !== undefined && candidateGroup.ids.length === 2, 'route duplicates clusters the Tier-1 pair');
const mergedCandidate = await tools.get('mem_merge').execute({ keep: reorderA.items[0].id, drop: [reorderB.items[0].id] }, {});
assert(mergedCandidate.content.includes('removed 1'), 'the review candidate can be merged explicitly');
assert((await rpc('duplicates', {})).result.value.groups.length === 0, 'merging clears the candidate group');

// The client bundle is injected as a classic <script>: any module marker breaks it and the tab vanishes.
const viewBundle = readFileSync(new URL('../dist/ui/view.js', import.meta.url), 'utf8');
assert(!/^(?:export|import)\b/m.test(viewBundle), 'client bundle stays a classic script');
const registered = [];
new Function('window', viewBundle)({ __ModuleLoader__: { load: (spec) => registered.push(spec) } });
assert(registered[0]?.id === '@local/dsh-mem', 'client bundle registers its module id');
const reactStub = {
  createElement: () => ({}),
  useState: (value) => [value, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useRef: (value) => ({ current: value }),
};
const viewModule = registered[0].factory(() => reactStub);
const slots = [];
viewModule.apply({
  effect: (fn) => fn(),
  locale: { register: () => {}, bind: () => (key) => key },
  slots: { inject: (_slot, fn) => fn(), register: (options) => slots.push(options) },
  connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
});
assert(slots[0]?.id === 'memory' && slots[0]?.order === 15, 'client bundle registers the memory view');

const quarantine = createSemanticIndex({});
assert(quarantine.enabled() === false && (await quarantine.available()) === false, 'chroma stays off without a URL');
assert((await quarantine.query('x')).length === 0 && (await quarantine.upsert([])) === false, 'chroma failures are swallowed');

// --- Regression coverage for the redaction, store, tools, observer and route fixes ---

/** One record with the defaults filled in, so each fixture states only what it asserts. */
const obs = (patch) => ({
  project: 'p',
  cwd: '',
  sessionId: '',
  turn: 0,
  kind: 'change',
  title: '',
  text: '',
  facts: [],
  files: [],
  reads: [],
  cmds: [],
  source: 'auto',
  createdAt: Date.now(),
  ...patch,
});
const pad2 = (value) => String(value).padStart(2, '0');
const nowDate = new Date();
const localDay = `${nowDate.getFullYear()}-${pad2(nowDate.getMonth() + 1)}-${pad2(nowDate.getDate())}`;
const listAll = (store, query, project) =>
  store.list({ query, type: 'observations', kinds: [], project, limit: 20, offset: 0, orderBy: 'date_desc' });

// Bearer tokens are base64: the token class must keep `+`, `/` and `=`.
assert(
  clean('Bearer dGhpcyBpcyBhIHJlYWwgYmFzZTY0K3Rva2VuLz0=') === "Bearer <redacted type='bearer_token'/>",
  'redacts a base64 Bearer token containing +, / and =',
);
assert(
  clean('SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY') ===
    "SECRET_ACCESS_KEY=<redacted type='secret_assignment'/>",
  'redacts a SECRET_ACCESS_KEY assignment',
);
const cutAtTag = `${'x'.repeat(10)}<redacted type='bearer_token'/>${'y'.repeat(10)}`;
assert(clamp(cutAtTag, 30) === `${'x'.repeat(10)}…`, 'clamp truncates before an unfinished <redacted tag');
assert(
  clamp(`${'x'.repeat(5)}<redacted type='jwt'/>`, 50) === `${'x'.repeat(5)}<redacted type='jwt'/>`,
  'clamp keeps a redaction tag that fits',
);

// capture redacts grep patterns and tool/result errors; session/end flushes a residue turn.
const captureStore = openMemoryStore({ dir: join(home, 'capture-redact') });
try {
  const noChroma = createSemanticIndex({});
  const redactSession = { id: 's-redact', header: { cwd: 'C:\\work\\redactproj' } };
  const redactTurns = new Map();
  const redactSeen = new Map();
  const fire = (type, data, seq) =>
    capture(captureStore, redactTurns, redactSeen, redactSession, { type, seq, data }, noChroma, { mode: 'normal' });
  fire('turn/start', { turn: 1 }, 1);
  fire('tool/call', { name: 'grep', arguments: JSON.stringify({ pattern: 'sk-1234567890abcdefghijklmnop' }) }, 2);
  fire('tool/result', { turn: 1, step: 0, message: { role: 'tool', isError: true, content: [{ type: 'text', text: 'auth failed: API_KEY=super_secret_token_123456' }] } }, 3);
  fire('turn/end', { turn: 1, reason: { kind: 'completed' } }, 4);
  fire('turn/start', { turn: 2 }, 5);
  fire('tool/call', { name: 'write', arguments: JSON.stringify({ file_path: 'src/z.ts' }) }, 6);
  fire('tool/result', { turn: 2, step: 0, error: { message: 'SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' } }, 7);
  fire('session/end', {}, 8);
  const captured = captureStore.sessionRecords('s-redact', 10);
  assert(captured.length === 2, 'session/end flushes a turn that never saw turn/end');
  assert(captured[0].reads.includes("<redacted type='openai_key'/>"), 'capture redacts a grep pattern');
  assert(
    captured[0].text.includes("<redacted type='secret_assignment'/>") && !captured[0].text.includes('super_secret_token_123456'),
    'capture redacts a tool/result error body',
  );
  assert(
    captured[1].kind === 'bugfix' && captured[1].text.includes("<redacted type='secret_assignment'/>"),
    'capture redacts a tool/result error.message',
  );
} finally {
  captureStore.close();
}

// sessionRecords must return the newest N rows, not the oldest.
const latestStore = openMemoryStore({ dir: join(home, 'session-records') });
try {
  const latestAt = Date.now() - 10_000;
  const latestIds = [1, 2, 3].map((turn) =>
    latestStore.insert(obs({ project: 'recentproj', sessionId: 's-recent', turn, title: `第 ${turn} 轮`, createdAt: latestAt + turn * 1000 })),
  );
  const newestTwo = latestStore.sessionRecords('s-recent', 2);
  assert(
    newestTwo.map((row) => row.id).join(',') === `${latestIds[1]},${latestIds[2]}`,
    'sessionRecords returns the newest N rows in ascending order',
  );
} finally {
  latestStore.close();
}

// FTS indexes reads, and a slash-form path query matches the JSON-escaped Windows path.
const readStore = openMemoryStore({ dir: join(home, 'fts-reads') });
try {
  readStore.insert(obs({ project: 'ftsproj', sessionId: 's-fts', title: '只读过这个文件', reads: ['D:\\dev\\proj\\notes.ts'] }));
  assert(listAll(readStore, 'notes.ts', '').total === 1, 'observations_fts indexes the reads column');
  assert(listAll(readStore, 'D:/dev/proj/notes.ts', '').total === 1, 'list matches a slash path against the escaped reads column');
} finally {
  readStore.close();
}

// An old observations_fts without the reads column must be rebuilt in place on open.
const upgradeDir = join(home, 'fts-upgrade');
const firstOpen = openMemoryStore({ dir: upgradeDir });
firstOpen.insert(obs({ project: 'upgradeproj', sessionId: 's-upgrade', title: '升级前的记录', reads: ['docs/upgraded-target.md'] }));
firstOpen.close();
const rawDb = new DatabaseSync(join(upgradeDir, 'memory.db'));
rawDb.exec(`
  DROP TRIGGER IF EXISTS observations_ai;
  DROP TRIGGER IF EXISTS observations_ad;
  DROP TRIGGER IF EXISTS observations_au;
  DROP TABLE IF EXISTS observations_fts;
  CREATE VIRTUAL TABLE observations_fts USING fts5(title, text, files, content='observations', content_rowid='id', tokenize='trigram');
  CREATE TRIGGER observations_ai AFTER INSERT ON observations BEGIN
    INSERT INTO observations_fts(rowid, title, text, files) VALUES (new.id, new.title, new.text, new.files);
  END;
  CREATE TRIGGER observations_ad AFTER DELETE ON observations BEGIN
    INSERT INTO observations_fts(observations_fts, rowid, title, text, files) VALUES ('delete', old.id, old.title, old.text, old.files);
  END;
  CREATE TRIGGER observations_au AFTER UPDATE ON observations BEGIN
    INSERT INTO observations_fts(observations_fts, rowid, title, text, files) VALUES ('delete', old.id, old.title, old.text, old.files);
    INSERT INTO observations_fts(rowid, title, text, files) VALUES (new.id, new.title, new.text, new.files);
  END;
  INSERT INTO observations_fts(observations_fts) VALUES('rebuild');
`);
const staleColumns = rawDb.prepare('PRAGMA table_info(observations_fts)').all();
rawDb.close();
assert(!staleColumns.some((column) => column.name === 'reads'), 'fixture rewinds observations_fts to the three-column layout');
const upgraded = openMemoryStore({ dir: upgradeDir });
try {
  assert(listAll(upgraded, 'upgraded-target.md', '').total === 1, 'an old observations_fts is rebuilt with reads on open');
} finally {
  upgraded.close();
}

// fileStats folds path spellings, keeps bracket routes, and honours sessionId / kinds / from.
const fileStore = openMemoryStore({ dir: join(home, 'file-stats') });
try {
  const fsAt = Date.now();
  fileStore.insert(
    obs({
      project: 'fsproj',
      sessionId: 's-fs1',
      kind: 'change',
      title: '三个路径写法',
      files: ['src\\foo.ts', 'src/foo.ts', './src/foo.ts'],
      reads: ['src/pages/[id].tsx'],
      createdAt: fsAt,
    }),
  );
  fileStore.insert(
    obs({ project: 'fsproj', sessionId: 's-fs2', kind: 'decision', title: '又改了一次', files: ['src/foo.ts'], createdAt: fsAt - 60_000 }),
  );
  const allFiles = fileStore.fileStats({ project: 'fsproj' });
  assert(
    allFiles.total === 2 && allFiles.rows.find((row) => row.path === 'src/foo.ts')?.writes === 2,
    'fileStats merges \\, / and ./ spellings of one path',
  );
  assert(
    allFiles.rows.some((row) => row.path === 'src/pages/[id].tsx' && row.reads === 1),
    'fileStats keeps bracket route paths from reads',
  );
  const scopedFiles = fileStore.fileStats({ project: 'fsproj', sessionId: 's-fs2' });
  assert(scopedFiles.total === 1 && scopedFiles.rows[0].writes === 1, 'fileStats filters by sessionId');
  const kindFiles = fileStore.fileStats({ project: 'fsproj', kinds: ['decision'] });
  assert(kindFiles.total === 1 && kindFiles.rows[0].path === 'src/foo.ts', 'fileStats filters by kind');
  const recentFiles = fileStore.fileStats({ project: 'fsproj', from: fsAt - 1000 });
  assert(
    recentFiles.total === 2 && recentFiles.rows.find((row) => row.path === 'src/foo.ts')?.writes === 1,
    'fileStats filters by from',
  );
} finally {
  fileStore.close();
}

// Below MIN_PROJECT_DOCS duplicateGroups must compare exact titles only.
const coldDupStore = openMemoryStore({ dir: join(home, 'dup-cold') });
try {
  const coldAt = Date.now();
  const coldInsert = (title) =>
    coldDupStore.insert(obs({ project: 'coldproj', sessionId: 's-cold', kind: 'decision', title, source: 'agent', createdAt: coldAt }));
  coldInsert('alpha beta gamma delta');
  coldInsert('gamma delta alpha beta');
  assert(coldDupStore.duplicateGroups(50).length === 0, 'duplicateGroups skips Tier-1 below MIN_PROJECT_DOCS');
  const exactA = coldInsert('unique same title');
  const exactB = coldInsert('unique same title.');
  const coldGroups = coldDupStore.duplicateGroups(50);
  assert(
    coldGroups.length === 1 && coldGroups[0].ids.includes(exactA) && coldGroups[0].ids.includes(exactB),
    'duplicateGroups still matches exact titles below MIN_PROJECT_DOCS',
  );
} finally {
  coldDupStore.close();
}

// importBundle: clean()/redaction, null timestamps, sessionless auto dedupe, maxRecords trimming.
const importStore = openMemoryStore({ dir: join(home, 'import-rules') });
try {
  const importBundle = (observations) =>
    importStore.importBundle({ version: 1, exportedAt: 0, observations, sessions: [], summaries: [], prompts: [] });
  const firstImport = importBundle([
    obs({
      project: 'importproj',
      sessionId: 's-import',
      turn: 1,
      kind: 'decision',
      title: 'SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      text: 'key material',
      createdAt: 1_700_000_000_000,
    }),
    obs({ project: 'importproj', sessionId: 's-import', turn: 2, kind: 'change', title: '无时间戳的记录', createdAt: null }),
  ]);
  const importedRows = importStore.get(firstImport.importedIds);
  assert(firstImport.imported === 2 && importedRows.length === 2, 'importBundle reports the ids it actually inserted');
  assert(
    importedRows.some((row) => row.title === "SECRET_ACCESS_KEY=<redacted type='secret_assignment'/>"),
    'importBundle redacts imported content',
  );
  assert(importedRows.every((row) => row.createdAt > 0), 'importBundle keeps a null timestamp out of 0');
  const autoRow = obs({
    project: 'importproj',
    sessionId: '',
    source: 'auto',
    turn: 9,
    title: '无会话自动记录',
    createdAt: 1_700_000_000_100,
  });
  assert(importBundle([autoRow]).imported === 1, 'importBundle stores a sessionless auto row');
  const autoAgain = importBundle([autoRow]);
  assert(autoAgain.imported === 0 && autoAgain.skipped === 1, 'importBundle dedupes a sessionless auto row by timestamp');
} finally {
  importStore.close();
}

const capStore = openMemoryStore({ dir: join(home, 'import-cap'), maxRecords: 2 });
try {
  const capBundle = Array.from({ length: 5 }, (_unused, index) =>
    obs({ project: 'capproj', sessionId: 's-cap', turn: index + 1, title: `cap ${index + 1}`, createdAt: 1_700_000_000_000 + index * 1000 }),
  );
  const capped = capStore.importBundle({ version: 1, exportedAt: 0, observations: capBundle, sessions: [], summaries: [], prompts: [] });
  assert(
    capped.imported === 2 && capped.importedIds.length === 2 && capped.skipped === 0,
    'importBundle drops pruned ids from importedIds',
  );
  assert(capStore.get(capped.importedIds).length === 2, 'every returned importedId still exists after pruning');
  assert(
    listAll(capStore, '', 'capproj').rows.map((row) => row.title).join(',') === 'cap 5,cap 4',
    'pruning keeps the newest imported rows',
  );
} finally {
  capStore.close();
}

// mem_save titles, mem_merge/mem_import chroma sync, and mem_search ordering.
const toolCalls = { removed: [], upserted: [] };
const toolChroma = {
  enabled: () => true,
  available: async () => true,
  async upsert(records) {
    toolCalls.upserted.push(records.map((record) => record.id));
    return true;
  },
  query: async () => [],
  async remove(ids) {
    toolCalls.removed.push([...ids]);
    return true;
  },
};
const toolStore = openMemoryStore({ dir: join(home, 'tool-rules') });
try {
  const ruleTools = new Map(createMemoryTools(toolStore, toolChroma, fakeQuery).map((entry) => [entry.name, entry]));
  const toolSession = { id: 's-tools', header: { cwd: 'C:\\work\\toolsproj' } };
  const multiLine = await ruleTools.get('mem_save').execute({ text: '第一行结论\n第二行细节\n第三行' }, { agent: { session: toolSession } });
  assert(multiLine.items[0].title === '第一行结论', 'mem_save defaults the title to the first line of a multi-line body');
  const sessionless = await ruleTools.get('mem_save').execute({ text: '无会话笔记', project: 'toolsproj' }, {});
  assert(
    sessionless.items[0].sessionId === '' && toolStore.session('') === undefined,
    'mem_save without a session writes no empty session row',
  );

  const keepId = multiLine.items[0].id;
  const dropNote = await ruleTools.get('mem_save').execute({ text: '待合并条目', project: 'toolsproj' }, {});
  const dropId = dropNote.items[0].id;
  const merged = await ruleTools.get('mem_merge').execute({ keep: keepId, drop: [keepId, dropId] }, {});
  assert(merged.content.includes('removed 1'), 'mem_merge ignores keep inside drop');
  assert(
    toolCalls.removed.at(-1).includes(dropId) && !toolCalls.removed.at(-1).includes(keepId),
    'mem_merge removes only the folded ids from chroma',
  );
  assert(toolCalls.upserted.at(-1).includes(keepId), 'mem_merge re-upserts the kept row');

  const importUpserts = toolCalls.upserted.length;
  const toolImported = await ruleTools.get('mem_import').execute(
    {
      bundle: {
        version: 1,
        observations: [obs({ project: 'chromaimport', sessionId: 's-ci', turn: 1, kind: 'decision', title: '导入后同步向量' })],
      },
    },
    {},
  );
  assert(toolImported.imported === 1 && toolImported.importedIds.length === 1, 'mem_import reports the imported ids');
  assert(
    toolCalls.upserted.length === importUpserts + 1 && toolCalls.upserted.at(-1)[0] === toolImported.importedIds[0],
    'mem_import upserts imported rows to chroma',
  );
} finally {
  toolStore.close();
}

// Relevance paging must not hand back page 1's hits; an explicit date_desc never touches Chroma.
const orderStore = openMemoryStore({ dir: join(home, 'search-order') });
try {
  const orderAt = Date.now();
  const orderIds = [0, 1, 2].map((index) =>
    orderStore.insert(
      obs({ project: 'orderproj', sessionId: 's-order', kind: 'decision', title: `alpha 记录 ${index}`, createdAt: orderAt - (3 - index) * 1000 }),
    ),
  );
  let orderQueries = 0;
  const orderChroma = {
    enabled: () => true,
    available: async () => true,
    upsert: async () => true,
    remove: async () => true,
    async query() {
      orderQueries += 1;
      return [
        { id: orderIds[1], score: 0.9 },
        { id: orderIds[0], score: 0.8 },
      ];
    },
  };
  const orderTools = new Map(createMemoryTools(orderStore, orderChroma, fakeQuery).map((entry) => [entry.name, entry]));
  const firstPage = await orderTools
    .get('mem_search')
    .execute({ query: 'alpha', project: 'orderproj', orderBy: 'relevance', limit: 2, offset: 0 });
  const secondPage = await orderTools
    .get('mem_search')
    .execute({ query: 'alpha', project: 'orderproj', orderBy: 'relevance', limit: 2, offset: 2 });
  assert(
    firstPage.items.length === 2 &&
      secondPage.items.length > 0 &&
      secondPage.items.every((item) => !firstPage.items.some((earlier) => earlier.id === item.id)),
    'relevance paging with offset does not repeat the first page hits',
  );
  const relevanceQueries = orderQueries;
  const newestFirst = await orderTools
    .get('mem_search')
    .execute({ query: 'alpha', project: 'orderproj', orderBy: 'date_desc', limit: 5 });
  assert(
    newestFirst.items.map((item) => item.id).join(',') === `${orderIds[2]},${orderIds[1]},${orderIds[0]}`,
    'explicit date_desc keeps reverse-chronological order',
  );
  assert(orderQueries === relevanceQueries, 'explicit date_desc never consults Chroma');
} finally {
  orderStore.close();
}

// type=prompts honours dateStart / dateEnd / orderBy.
const promptStore = openMemoryStore({ dir: join(home, 'prompt-range') });
try {
  promptStore.savePrompt('s-prompt', 1, 'promptproj', '第一条提问');
  promptStore.savePrompt('s-prompt', 2, 'promptproj', '第二条提问');
  const promptTools = new Map(createMemoryTools(promptStore, createSemanticIndex({}), fakeQuery).map((entry) => [entry.name, entry]));
  const promptAsc = await promptTools
    .get('mem_search')
    .execute({ type: 'prompts', project: 'promptproj', dateStart: localDay, dateEnd: localDay, orderBy: 'date_asc', limit: 5 });
  assert(
    promptAsc.total === 2 && promptAsc.items.map((item) => item.id).join(',') === '1,2',
    'type=prompts honours dateStart/dateEnd and date_asc',
  );
  const promptDesc = await promptTools
    .get('mem_search')
    .execute({ type: 'prompts', project: 'promptproj', orderBy: 'date_desc', limit: 5 });
  assert(promptDesc.items[0]?.id === 2, 'type=prompts honours date_desc');
  const promptFuture = await promptTools.get('mem_search').execute({ type: 'prompts', project: 'promptproj', dateStart: '2099-01-01' });
  assert(promptFuture.total === 0, 'type=prompts applies dateStart as a real bound');
} finally {
  promptStore.close();
}

// Recall keeps working past the 60-record mark, and prints no ids footer when it prints no ids.
const recallManyStore = openMemoryStore({ dir: join(home, 'recall-many') });
try {
  const recallAt = Date.now();
  for (let index = 0; index < 64; index += 1) {
    recallManyStore.insert(
      obs({ project: 'manyproj', sessionId: 's-current', kind: 'change', title: `当前会话改动 ${index}`, createdAt: recallAt - index * 1000 }),
    );
  }
  recallManyStore.insert(
    obs({ project: 'manyproj', sessionId: 's-earlier', kind: 'decision', title: '其他会话决策 甲', createdAt: recallAt - 90_000 }),
  );
  recallManyStore.insert(
    obs({ project: 'manyproj', sessionId: 's-earlier', kind: 'decision', title: '其他会话决策 乙', createdAt: recallAt - 91_000 }),
  );
  const manyBlock = recallBlockFor(recallManyStore, { project: 'manyproj', excludeSessionId: 's-current', limit: 3 });
  assert(
    manyBlock.includes('其他会话决策 甲') && manyBlock.includes('其他会话决策 乙'),
    'recall still finds other-session rows past the 60-record mark',
  );
  assert(!manyBlock.includes('当前会话改动'), 'recall never quotes the current session');
} finally {
  recallManyStore.close();
}
const openWorkStore = openMemoryStore({ dir: join(home, 'recall-open') });
try {
  openWorkStore.setWorkItem('openproj', '待办一', 'pending', 's-open');
  const openBlock = recallBlockFor(openWorkStore, { project: 'openproj', excludeSessionId: 's-open' });
  assert(
    openBlock.includes('- open: 待办一') && !openBlock.includes('with these ids'),
    'recall skips the ids footer when no record line was printed',
  );
} finally {
  openWorkStore.close();
}

// Backfill forwards captureMode, and a pure-chat session is never counted as imported.
const backfillStore = openMemoryStore({ dir: join(home, 'backfill-chill') });
const normalBackfillStore = openMemoryStore({ dir: join(home, 'backfill-normal') });
try {
  const chatEvents = [
    { type: 'turn/start', seq: 1, time: 1_700_000_100_000, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: 1_700_000_100_001, data: { content: [{ type: 'text', text: '只是问了句话' }] } },
    { type: 'turn/end', seq: 3, time: 1_700_000_100_002, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const singleReadEvents = [
    { type: 'turn/start', seq: 1, time: 1_700_000_200_000, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: 1_700_000_200_001, data: { content: [{ type: 'text', text: '看一眼日志' }] } },
    { type: 'tool/call', seq: 3, time: 1_700_000_200_002, data: { name: 'read', arguments: JSON.stringify({ file_path: 'logs/app.log' }) } },
    { type: 'turn/end', seq: 4, time: 1_700_000_200_003, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const workEvents = [
    { type: 'turn/start', seq: 1, time: 1_700_000_300_000, data: { turn: 1 } },
    { type: 'tool/call', seq: 2, time: 1_700_000_300_001, data: { name: 'write', arguments: JSON.stringify({ file_path: 'src/bf.ts' }) } },
    { type: 'turn/end', seq: 3, time: 1_700_000_300_002, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const backfillQuery = {
    listSessions: async () => [
      { header: { id: 'session-chat', cwd: 'C:\\work\\bfproj', createdAt: 1_700_000_100_000 }, persisted: true },
      { header: { id: 'session-single-read', cwd: 'C:\\work\\bfproj', createdAt: 1_700_000_200_000 }, persisted: true },
      { header: { id: 'session-work', cwd: 'C:\\work\\bfproj', createdAt: 1_700_000_300_000 }, persisted: true },
    ],
    observeSession: async (id) => ({
      events: id === 'session-chat' ? chatEvents : id === 'session-single-read' ? singleReadEvents : workEvents,
    }),
  };
  const chilled = await backfillSessions(backfillStore, backfillQuery, { limit: 10, captureMode: 'chill' });
  assert(
    chilled.scanned === 3 && chilled.imported === 1 && chilled.skipped === 2,
    'backfill passes captureMode=chill and never reports an empty chat session as imported',
  );
  assert(
    listAll(backfillStore, '', 'bfproj').rows.every((row) => row.title !== '看一眼日志'),
    'chill backfill drops a single-read turn',
  );
  const normalised = await backfillSessions(normalBackfillStore, backfillQuery, { limit: 10, captureMode: 'normal' });
  assert(normalised.imported === 2 && normalised.skipped === 1, 'backfill passes captureMode=normal through to capture');
} finally {
  backfillStore.close();
  normalBackfillStore.close();
}

// Two concurrent immediate observer runs: the older one must not overwrite the newer narrative.
const raceStore = openMemoryStore({ dir: join(home, 'observer-race') });
try {
  raceStore.saveSession('s-race', { project: 'raceproj', cwd: 'C:\\work\\raceproj', intent: '并发观察' });
  raceStore.insert(obs({ project: 'raceproj', sessionId: 's-race', turn: 1, kind: 'change', title: '并发观察记录' }));
  let releaseFirst = () => {};
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let raceCalls = 0;
  const raceCtx = {
    logger: { warn() {} },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    llm: {
      async *stream() {
        raceCalls += 1;
        const call = raceCalls;
        if (call === 1) await firstGate;
        yield { type: 'text-delta', text: call === 1 ? '旧叙述' : '新叙述' };
      },
    },
  };
  const raceSession = { id: 's-race', header: { cwd: 'C:\\work\\raceproj' } };
  const raceRecords = raceStore.sessionRecords('s-race', 8);
  const firstRun = observeTurn(raceCtx, raceStore, raceSession, raceRecords, { immediate: true });
  const secondRun = observeTurn(raceCtx, raceStore, raceSession, raceRecords, { immediate: true });
  assert(raceCalls === 1, 'a concurrent immediate observer run waits for the in-flight one');
  releaseFirst();
  await Promise.all([firstRun, secondRun]);
  assert(
    raceCalls === 2 && raceStore.summary('s-race')?.narrative === '新叙述',
    'a superseded observer run cannot overwrite the newer narrative',
  );
} finally {
  stopObservers();
  raceStore.close();
}

// Route fencing, envelope shape, body cap, and the view-mutation contracts.
const rawRpc = async (routeHandler, body) => {
  const req = Readable.from([typeof body === 'string' ? body : JSON.stringify(body)]);
  const res = {
    status: 0,
    body: '',
    writeHead(status) {
      this.status = status;
    },
    end(value) {
      this.body = value ?? '';
    },
  };
  await routeHandler(req, res);
  return res;
};

let noConnectionRoute = null;
const noConnStore = openMemoryStore({ dir: join(home, 'api-noconn') });
try {
  registerViewApi({ effect(fn) { fn(); }, webServer: { register(route) { noConnectionRoute = route; } } }, noConnStore, fakeQuery);
  const denied = await rawRpc(noConnectionRoute.handler, { rpcId: 'r-1', method: 'records', payload: {} });
  assert(denied.status === 403, 'route fails closed with 403 when ctx.connection is missing');
  const unknown = await rawRpc(handler, { rpcId: 'r-unknown', method: 'no-such-method', payload: {} });
  const unknownEnvelope = JSON.parse(unknown.body);
  assert(
    unknown.status === 404 && unknownEnvelope.rpcId === 'r-unknown' && unknownEnvelope.result.ok === false,
    'unknown route methods answer 404 with a JSON envelope',
  );
  const tooLarge = await rawRpc(handler, 'x'.repeat(16 * 1024 * 1024 + 1));
  assert(tooLarge.status === 413, 'route rejects a request body above 16 MiB');
} finally {
  noConnStore.close();
}

const apiCalls = { removed: [], upserted: [] };
const apiChroma = {
  enabled: () => true,
  available: async () => true,
  query: async () => [],
  async upsert(records) {
    apiCalls.upserted.push(records.map((record) => record.id));
    return true;
  },
  async remove(ids) {
    apiCalls.removed.push([...ids]);
    return true;
  },
};
const apiStore = openMemoryStore({ dir: join(home, 'api-rules') });
try {
  const apiAt = Date.now();
  const recordA = apiStore.insert(
    obs({ project: 'apiproj', sessionId: 's-api1', kind: 'decision', title: '接口记录 A', text: '原始正文', files: ['src/api.ts'], createdAt: apiAt }),
  );
  const recordB = apiStore.insert(
    obs({
      project: 'apiproj',
      sessionId: 's-api2',
      kind: 'change',
      title: '接口记录 B',
      files: ['src/b.ts'],
      createdAt: apiAt - 5 * 86_400_000,
    }),
  );
  const recordC = apiStore.insert(
    obs({ project: 'apiproj', sessionId: 's-api1', kind: 'decision', title: '接口记录 C', createdAt: apiAt - 1000 }),
  );
  let apiRoute = null;
  registerViewApi(
    {
      effect(fn) {
        fn();
      },
      webServer: {
        register(route) {
          apiRoute = route;
        },
      },
      connection: { requestRejection: () => undefined },
    },
    apiStore,
    fakeQuery,
    apiChroma,
  );
  const apiRpc = makeRpc(apiRoute.handler);

  assert((await apiRpc('update', { id: 'not-an-id', title: 'x' })).result.ok === false, 'route update rejects a non-numeric id');
  assert((await apiRpc('update', { id: 0, text: 'x' })).result.ok === false, 'route update rejects id 0');
  const blankTitle = await apiRpc('update', { id: recordA, title: '   ' });
  assert(
    blankTitle.result.ok === false && blankTitle.result.error.message.includes('Title must not be empty'),
    'route update rejects a whitespace-only title',
  );
  const cleared = await apiRpc('update', { id: recordA, text: '' });
  assert(
    cleared.result.ok === true && cleared.result.value.record.text === '' && apiStore.get([recordA])[0].text === '',
    'route update accepts text:"" as a deliberate clear',
  );

  const mergedApi = await apiRpc('merge', { keep: recordB, drop: [recordB, recordC] });
  assert(mergedApi.result.ok === true && mergedApi.result.value.removed === 1, 'route merge filters keep out of drop');
  assert(
    apiCalls.removed.at(-1).includes(recordC) && !apiCalls.removed.at(-1).includes(recordB),
    'route merge removes only the folded ids',
  );
  const upsertsAfterMerge = apiCalls.upserted.length;
  const removalsAfterMerge = apiCalls.removed.length;
  const noopMerge = await apiRpc('merge', { keep: 999_999, drop: [recordA] });
  assert(
    noopMerge.result.value.removed === 0 &&
      apiCalls.removed.length === removalsAfterMerge &&
      apiCalls.upserted.length === upsertsAfterMerge,
    'route merge with removed=0 leaves Chroma alone',
  );

  const previewUnspecified = await apiRpc('preview', { project: 'apiproj', sessionId: '' });
  const previewDefault = await apiRpc('preview', { project: 'apiproj' });
  assert(
    previewUnspecified.result.value.text === previewDefault.result.value.text &&
      previewUnspecified.result.value.text.includes('#'),
    'route preview treats sessionId:"" as unspecified',
  );

  const filesBySession = await apiRpc('files', { project: 'apiproj', sessionId: 's-api2' });
  assert(
    filesBySession.result.value.rows.length === 1 && filesBySession.result.value.rows[0].path === 'src/b.ts',
    'route files forwards sessionId',
  );
  const filesByKind = await apiRpc('files', { project: 'apiproj', kind: 'decision' });
  assert(
    filesByKind.result.value.rows.length === 1 && filesByKind.result.value.rows[0].path === 'src/api.ts',
    'route files forwards kind',
  );
  const filesByDate = await apiRpc('files', { project: 'apiproj', dateStart: localDay });
  assert(
    filesByDate.result.value.rows.length === 1 && filesByDate.result.value.rows[0].path === 'src/api.ts',
    'route files forwards dateStart',
  );

  const arrayImport = await apiRpc('import', { bundle: [] });
  assert(
    arrayImport.result.ok === false && arrayImport.result.error.message.includes('Invalid export bundle'),
    'route import rejects an array bundle',
  );
  const importUpserts = apiCalls.upserted.length;
  const apiImported = await apiRpc('import', {
    bundle: {
      version: 1,
      observations: [obs({ project: 'apiproj2', sessionId: 's-api3', turn: 1, kind: 'decision', title: '路由导入记录' })],
      sessions: [],
      summaries: [],
      prompts: [],
    },
  });
  assert(
    apiImported.result.value.imported === 1 && apiCalls.upserted.length === importUpserts + 1,
    'route import upserts imported rows to chroma',
  );
  assert(
    apiCalls.upserted.at(-1)[0] === apiImported.result.value.importedIds[0],
    'route import upserts exactly the newly imported ids',
  );
  assert(
    viewBundle.includes('selectedFile') && viewBundle.includes('opError') && viewBundle.includes('splitPath'),
    'client bundle carries the file-view fix identifiers',
  );
} finally {
  apiStore.close();
}

// --- Embedded Python/Chroma runtime: download → sha256 → tar.gz extract → lock, and the bridge adapter ---

/** Minimal POSIX ustar writer, enough for the reader in runtime.ts (files, dirs, PAX and GNU long names). */
const tarBlock = (name, data, type = '0', mode = 0o644) => {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8);
  header.write('0000000\0', 108, 8);
  header.write('0000000\0', 116, 8);
  header.write(`${payload.length.toString(8).padStart(11, '0')}\0`, 124, 12);
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12);
  header.write('        ', 148, 8);
  header.write(type, 156, 1);
  header.write('ustar\u000000', 257, 8);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  const body = Buffer.alloc(Math.ceil(payload.length / 512) * 512);
  payload.copy(body);
  return [header, body];
};

/** PAX record "<len> key=value\n", where the length counts its own digits. */
const paxRecord = (key, value) => {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (Buffer.byteLength(`${length}${body}`) !== length) length = Buffer.byteLength(`${length}${body}`);
  return `${length}${body}`;
};

const PAX_LONG_PATH = `python/Lib/site-packages/${'deep'.repeat(30)}/module.py`;
const GNU_LONG_PATH = `python/Lib/site-packages/${'gnu'.repeat(30)}/mod.py`;
const PLATFORM_KEY = `${process.platform}-${process.arch}`;

const makeRuntimeArchive = () =>
  gzipSync(
    Buffer.concat([
      ...tarBlock('python/', '', '5'),
      ...tarBlock('python/bin/', '', '5'),
      ...tarBlock('python/bin/python3', '#!/bin/sh\nexit 1\n', '0', 0o755),
      ...tarBlock('chroma_bridge.py', '# stub bridge\n'),
      // Site-packages paths exceed the 100-byte name field, so both long-name formats must survive.
      ...tarBlock('PaxEntry', paxRecord('path', PAX_LONG_PATH), 'x'),
      ...tarBlock(PAX_LONG_PATH.slice(0, 90), 'pax payload'),
      ...tarBlock('LongNameEntry', `${GNU_LONG_PATH}\0`, 'L'),
      ...tarBlock('LongNameFallback', 'gnu payload'),
      Buffer.alloc(1024),
    ]),
  );

/** Escapes the extract dir into the data dir, which survives the cleanup — so a containment bug is visible. */
const makeEscapingArchive = () =>
  gzipSync(
    Buffer.concat([
      ...tarBlock('chroma_bridge.py', '# stub bridge\n'),
      ...tarBlock('../../escape.txt', 'pwned'),
      Buffer.alloc(1024),
    ]),
  );

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const runtimeManifest = (archive, digest = sha256(archive)) => ({
  runtimeVersion: '0.4.0-test',
  assets: { [PLATFORM_KEY]: { url: 'runtime.tar.gz', sha256: digest, size: archive.length, python: 'python/bin/python3' } },
});

const installFetch = (handler) => {
  const original = globalThis.fetch;
  const state = { calls: 0 };
  globalThis.fetch = async (url) => {
    state.calls += 1;
    return handler(String(url));
  };
  return {
    state,
    restore() {
      globalThis.fetch = original;
    },
  };
};
const manifestResponse = (manifest) => ({ ok: true, status: 200, json: async () => manifest });
const archiveResponse = (archive) => ({
  ok: true,
  status: 200,
  body: new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(archive));
      controller.close();
    },
  }),
});
const runtimeFetch = (manifest, archive) => (url) =>
  url.endsWith('runtime-manifest.json') ? manifestResponse(manifest) : archiveResponse(archive);

const downloadDir = join(home, 'runtime-download');
const goodArchive = makeRuntimeArchive();
const goodManifest = runtimeManifest(goodArchive);
const downloadFetch = installFetch(runtimeFetch(goodManifest, goodArchive));
try {
  const manager = createEmbeddedRuntimeManager({
    dataDir: downloadDir,
    manifestUrl: 'https://stub.test/runtime-manifest.json',
    bridgeFallbackPath: join(downloadDir, 'missing-bridge.py'),
  });
  assert(manager.status().state === 'unprepared', 'embedded runtime starts unprepared');
  const provisioned = await manager.prepare();
  assert(manager.status().state === 'ready', 'prepare downloads, verifies and unpacks the runtime to ready');
  assert(downloadFetch.state.calls === 2, 'prepare fetches the manifest and the archive once');
  assert(
    existsSync(provisioned.python) &&
      provisioned.python === join(downloadDir, 'runtime', 'python', 'bin', 'python3') &&
      existsSync(provisioned.bridge),
    'the unpacked python and bridge live under runtime/',
  );
  const lock = JSON.parse(readFileSync(join(downloadDir, 'runtime.lock.json'), 'utf8'));
  assert(
    lock.runtimeVersion === '0.4.0-test' && lock.sha256 === goodManifest.assets[PLATFORM_KEY].sha256 && lock.python === provisioned.python,
    'runtime.lock.json records the verified runtime',
  );
  assert(
    provisioned.chromaCacheDir === join(downloadDir, 'models'),
    'without a baked chroma-cache the model cache falls back to models/',
  );
  assert(!existsSync(join(downloadDir, 'tmp')), 'a successful prepare leaves no temp files behind');
  assert(
    readFileSync(join(downloadDir, 'runtime', 'python', 'Lib', 'site-packages', 'deep'.repeat(30), 'module.py'), 'utf8') === 'pax payload',
    'a PAX long path past the 100-byte name field is extracted',
  );
  assert(
    readFileSync(join(downloadDir, 'runtime', 'python', 'Lib', 'site-packages', 'gnu'.repeat(30), 'mod.py'), 'utf8') === 'gnu payload',
    'a GNU longname path past the 100-byte name field is extracted',
  );
} finally {
  downloadFetch.restore();
}

// A CI archive may ship chroma-cache/ next to the runtime: the bridge must use that cache, not models/.
const cacheDir = join(home, 'runtime-cache');
const cachedArchive = gzipSync(
  Buffer.concat([
    ...tarBlock('python/', '', '5'),
    ...tarBlock('python/bin/', '', '5'),
    ...tarBlock('python/bin/python3', '#!/bin/sh\nexit 1\n', '0', 0o755),
    ...tarBlock('chroma_bridge.py', '# stub bridge\n'),
    ...tarBlock('chroma-cache/', '', '5'),
    ...tarBlock('chroma-cache/all-MiniLM-L6-v2/', '', '5'),
    ...tarBlock('chroma-cache/all-MiniLM-L6-v2/model.onnx', 'onnx payload'),
    Buffer.alloc(1024),
  ]),
);
const cacheFetch = installFetch(runtimeFetch(runtimeManifest(cachedArchive), cachedArchive));
try {
  const manager = createEmbeddedRuntimeManager({
    dataDir: cacheDir,
    manifestUrl: 'https://stub.test/runtime-manifest.json',
    bridgeFallbackPath: join(cacheDir, 'missing-bridge.py'),
  });
  const provisioned = await manager.prepare();
  assert(
    provisioned.chromaCacheDir === join(cacheDir, 'runtime', 'chroma-cache') &&
      existsSync(join(provisioned.chromaCacheDir, 'all-MiniLM-L6-v2', 'model.onnx')),
    'a baked chroma-cache/ in the archive becomes chromaCacheDir',
  );
} finally {
  cacheFetch.restore();
}

// A configured mirror is tried first for the manifest and the asset; a 503 falls back to direct GitHub.
const mirrorDir = join(home, 'runtime-mirror');
const mirrorArchive = makeRuntimeArchive();
const mirrorManifest = runtimeManifest(mirrorArchive);
const GITHUB_MANIFEST = 'https://github.com/Gliese581c/dsh-mem/releases/latest/download/runtime-manifest.json';
const GITHUB_ASSET = 'https://github.com/Gliese581c/dsh-mem/releases/latest/download/runtime.tar.gz';
const MIRROR = 'https://mirror.test/';
const mirrorSeen = [];
const mirrorFetch = installFetch((url) => {
  mirrorSeen.push(url);
  // The mirror forwards to GitHub but answers 503: only the direct candidate can succeed.
  if (url.startsWith(MIRROR)) return { ok: false, status: 503, json: async () => ({}) };
  return runtimeFetch(mirrorManifest, mirrorArchive)(url);
});
try {
  const manager = createEmbeddedRuntimeManager({
    dataDir: mirrorDir,
    manifestUrl: GITHUB_MANIFEST,
    mirrorUrl: MIRROR,
    bridgeFallbackPath: join(mirrorDir, 'missing-bridge.py'),
  });
  const provisioned = await manager.prepare();
  assert(
    manager.status().state === 'ready' && existsSync(provisioned.python),
    'a 503ing mirror falls back to direct GitHub and still reaches ready',
  );
  assert(
    mirrorSeen.join(',') ===
      [`${MIRROR}${GITHUB_MANIFEST}`, GITHUB_MANIFEST, `${MIRROR}${GITHUB_ASSET}`, GITHUB_ASSET].join(','),
    'manifest and asset both try the mirror before the direct GitHub URL',
  );
} finally {
  mirrorFetch.restore();
}

const reuseFetch = installFetch(() => {
  throw new Error('a ready lock must not hit the network');
});
try {
  const reused = createEmbeddedRuntimeManager({
    dataDir: downloadDir,
    manifestUrl: 'https://stub.test/runtime-manifest.json',
    bridgeFallbackPath: join(downloadDir, 'missing-bridge.py'),
  });
  assert(reused.status().state === 'ready', 'a new manager reuses runtime.lock.json and reports ready');
  const reusedReady = await reused.prepare();
  assert(
    reusedReady.python === join(downloadDir, 'runtime', 'python', 'bin', 'python3') && reuseFetch.state.calls === 0,
    'prepare reuses the lock without any network call',
  );
} finally {
  reuseFetch.restore();
}

const escapingDir = join(home, 'runtime-escaping');
const escapingArchive = makeEscapingArchive();
const escapingFetch = installFetch(runtimeFetch(runtimeManifest(escapingArchive), escapingArchive));
try {
  const manager = createEmbeddedRuntimeManager({
    dataDir: escapingDir,
    manifestUrl: 'https://stub.test/runtime-manifest.json',
    bridgeFallbackPath: join(escapingDir, 'missing-bridge.py'),
  });
  let rejected = false;
  try {
    await manager.prepare();
  } catch {
    rejected = true;
  }
  assert(rejected, 'a tar entry escaping the extract dir is rejected');
  assert(
    manager.status().state === 'error' && !existsSync(join(escapingDir, 'escape.txt')),
    'the rejected archive writes nothing outside the runtime dir',
  );
  assert(!existsSync(join(escapingDir, 'tmp')), 'the rejected archive leaves no temp files behind');
} finally {
  escapingFetch.restore();
}

const hashDir = join(home, 'runtime-hash');
const hashFetch = installFetch(runtimeFetch(runtimeManifest(goodArchive, 'f'.repeat(64)), goodArchive));
try {
  const manager = createEmbeddedRuntimeManager({
    dataDir: hashDir,
    manifestUrl: 'https://stub.test/runtime-manifest.json',
    bridgeFallbackPath: join(hashDir, 'missing-bridge.py'),
  });
  let rejected = false;
  try {
    await manager.prepare();
  } catch (error) {
    rejected = String(error?.message ?? error).includes('sha256');
  }
  assert(rejected, 'a sha256 mismatch rejects the download');
  assert(manager.status().state === 'error' && (manager.status().error ?? '').includes('sha256'), 'the runtime status carries the hash failure');
  assert(
    !existsSync(join(hashDir, 'tmp')) && !existsSync(join(hashDir, 'runtime.lock.json')),
    'a hash failure removes the partial download and writes no lock',
  );
} finally {
  hashFetch.restore();
}

const directDir = join(home, 'runtime-direct');
const fakePython = join(directDir, 'python3');
const fakeBridge = join(directDir, 'chroma_bridge.py');
mkdirSync(directDir, { recursive: true });
writeFileSync(fakePython, '#!/bin/sh\n');
writeFileSync(fakeBridge, '# bridge\n');
const directFetch = installFetch(() => {
  throw new Error('a configured pythonPath must not hit the network');
});
try {
  const manager = createEmbeddedRuntimeManager({
    dataDir: join(directDir, 'data'),
    pythonPath: fakePython,
    bridgeFallbackPath: fakeBridge,
  });
  const directReady = await manager.prepare();
  assert(directReady.python === fakePython && directReady.bridge === fakeBridge && directFetch.state.calls === 0, 'pythonPath skips the download entirely');
  assert(manager.status().state === 'ready', 'a configured pythonPath is reported ready without a lock');
  const missing = createEmbeddedRuntimeManager({
    dataDir: join(directDir, 'data-missing'),
    pythonPath: join(directDir, 'nope', 'python3'),
    bridgeFallbackPath: fakeBridge,
  });
  assert(missing.status().state === 'unprepared' && missing.resolveReady() === null, 'a missing pythonPath resolves to unprepared');
} finally {
  directFetch.restore();
}

/**
 * Fake host `subprocess` service: answers one ndjson line per request through the stdout listener,
 * so the adapter's line protocol, timeouts and lifecycle all run for real.
 */
const makeBridge = (respond = (message) => ({ id: message.id, ok: true })) => {
  const requests = [];
  const spawns = [];
  const channel = {
    async resolveExecutable(command) {
      return command;
    },
    spawn(options) {
      const listeners = [];
      let finishExit = () => {};
      const done = new Promise((resolveDone) => {
        finishExit = resolveDone;
      });
      const child = {
        exited: false,
        waitedForExit: false,
        stdin: {
          write(chunk) {
            const message = JSON.parse(chunk);
            requests.push(message);
            const reply = respond(message);
            if (reply === undefined) return;
            const line = `${JSON.stringify(reply)}\n`;
            setImmediate(() => {
              for (const listener of listeners) listener(line);
            });
          },
        },
        stdout: {
          on(_event, listener) {
            listeners.push(listener);
          },
        },
        stderr: { on() {} },
        done,
        terminate() {
          child.exited = true;
          finishExit();
        },
        async waitForExit() {
          child.waitedForExit = true;
        },
      };
      spawns.push({ options, child });
      return child;
    },
  };
  return { channel, requests, spawns };
};

const waitFor = async (predicate, timeoutMs = 3_000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((done) => setTimeout(done, 10));
  }
  return false;
};

const embeddedReady = {
  python: join(home, 'runtime-python', 'python3'),
  bridge: join(home, 'runtime-python', 'chroma_bridge.py'),
  chromaDir: join(home, 'runtime-python', 'chroma'),
  modelsDir: join(home, 'runtime-python', 'models'),
  chromaCacheDir: join(home, 'runtime-python', 'chroma-cache'),
};
const readyRuntime = {
  hfEndpoint: 'https://hf.example',
  status: () => ({ state: 'ready', platformKey: 'test-arch' }),
  resolveReady: () => embeddedReady,
  prepare: async () => true,
};
const unpreparedRuntime = {
  status: () => ({ state: 'unprepared', platformKey: 'test-arch' }),
  resolveReady: () => null,
  prepare: async () => {
    throw new Error('prepare must only run when the view asks for it');
  },
};

const unpreparedBridge = makeBridge();
const unpreparedIndex = createEmbeddedSemanticIndex({
  runtime: unpreparedRuntime,
  spawnFallback: unpreparedBridge.channel,
  idleTimeoutMs: 60_000,
});
assert((await unpreparedIndex.available()) === false, 'embedded index is unavailable before the runtime is provisioned');
assert((await unpreparedIndex.query('anything')).length === 0, 'query before provisioning returns an empty list');
assert(unpreparedBridge.spawns.length === 0, 'query before provisioning never spawns the bridge');

const bridge = makeBridge((message) =>
  message.op === 'query' ? { id: message.id, ok: true, ids: ['42', '43'], distances: [0.25, 0.5] } : { id: message.id, ok: true },
);
const index = createEmbeddedSemanticIndex({ runtime: readyRuntime, spawnFallback: bridge.channel, idleTimeoutMs: 60_000, logger: { warn() {} } });
const embedRecord = {
  id: 42,
  project: 'p',
  cwd: '',
  sessionId: 's-embed',
  turn: 1,
  kind: 'decision',
  title: '嵌入式语义',
  text: '正文',
  facts: ['事实甲'],
  files: ['src/embed.ts'],
  reads: [],
  cmds: [],
  source: 'agent',
  createdAt: 1_700_000_000_000,
};
assert((await index.available()) === true, 'a provisioned runtime starts the bridge and reports available');
assert((await index.upsert([embedRecord])) === true, 'upsert over the bridge succeeds');
const upsertRequest = bridge.requests.find((request) => request.op === 'upsert');
assert(
  upsertRequest.ids[0] === '42' &&
    upsertRequest.documents[0].includes('事实甲') &&
    upsertRequest.documents[0].includes('src/embed.ts'),
  'the embedded document carries facts and files',
);
assert(
  upsertRequest.metadatas[0].project === 'p' &&
    upsertRequest.metadatas[0].kind === 'decision' &&
    upsertRequest.metadatas[0].createdAt === embedRecord.createdAt,
  'metadatas stay flat scalars',
);
const spawnOptions = bridge.spawns[0].options;
assert(
  spawnOptions.argv[1] === '-u' &&
    spawnOptions.argv[2] === embeddedReady.bridge &&
    spawnOptions.argv[3] === embeddedReady.chromaDir &&
    spawnOptions.env.HF_ENDPOINT === 'https://hf.example' &&
    spawnOptions.env.DSH_MEM_MODELS_DIR === embeddedReady.modelsDir &&
    spawnOptions.env.DSH_MEM_CHROMA_CACHE_DIR === embeddedReady.chromaCacheDir,
  'the bridge spawn forwards the interpreter, models dir, model cache and HF mirror',
);
const hits = await index.query('语义查询', { project: 'p', kinds: ['decision'], from: 10, to: 99, limit: 2 });
assert(
  hits.length === 2 && Math.abs(hits[0].score - 0.75) < 1e-9 && Math.abs(hits[1].score - 0.5) < 1e-9,
  'query maps Chroma distances to high-first scores',
);
const queryRequest = bridge.requests.find((request) => request.op === 'query');
assert(
  queryRequest.n_results === 2 &&
    JSON.stringify(queryRequest.where) ===
      JSON.stringify({
        $and: [
          { project: 'p' },
          { kind: { $in: ['decision'] } },
          { createdAt: { $gte: 10 } },
          { createdAt: { $lte: 99 } },
        ],
      }),
  'query forwards the where filters and n_results',
);
assert((await index.remove([42, 43])) === true, 'remove over the bridge succeeds');
assert(
  JSON.stringify(bridge.requests.filter((request) => request.op === 'delete').at(-1).ids) === JSON.stringify(['42', '43']),
  'remove sends a delete op with string ids',
);

const errorBridge = makeBridge((message) => ({ id: message.id, ok: false, error: 'boom' }));
const errorIndex = createEmbeddedSemanticIndex({ runtime: readyRuntime, spawnFallback: errorBridge.channel, idleTimeoutMs: 60_000 });
assert((await errorIndex.upsert([embedRecord])) === false, 'a bridge error makes upsert report false');
await errorIndex.close();

// available() must be a real round trip: a spawned child that rejects its ping is still unavailable.
const pingFailBridge = makeBridge((message) => ({ id: message.id, ok: false, error: 'chromadb import failed' }));
const pingFailIndex = createEmbeddedSemanticIndex({
  runtime: readyRuntime,
  spawnFallback: pingFailBridge.channel,
  idleTimeoutMs: 60_000,
  logger: { warn() {} },
});
assert((await pingFailIndex.available()) === false, 'available() is false when the bridge rejects its ping');
assert(
  pingFailBridge.spawns.length === 1 && pingFailBridge.requests.some((request) => request.op === 'ping'),
  'available() spawns the bridge and sends a ping instead of trusting the child handle',
);
await pingFailIndex.close();

// A wedged bridge never answers; the process exiting unblocks available() here (the real cold budget is
// 45 s, too long for a self-check, so this stands in for the timeout branch).
const silentBridge = makeBridge((message) => (message.op === 'ping' ? undefined : { id: message.id, ok: true }));
const silentChannel = {
  ...silentBridge.channel,
  spawn(options) {
    const child = silentBridge.channel.spawn(options);
    setImmediate(() => child.terminate());
    return child;
  },
};
const silentIndex = createEmbeddedSemanticIndex({ runtime: readyRuntime, spawnFallback: silentChannel, idleTimeoutMs: 60_000 });
const silentStarted = Date.now();
assert(
  (await silentIndex.available()) === false && Date.now() - silentStarted < 3_000,
  'an unanswered ping reports unavailable without waiting the cold timeout',
);
await silentIndex.close();

// prepare() must warm the embedding model, so a failed warm ping is a failed prepare.
const warmBridge = makeBridge();
const warmIndex = createEmbeddedSemanticIndex({ runtime: readyRuntime, spawnFallback: warmBridge.channel, idleTimeoutMs: 60_000 });
assert((await warmIndex.prepare()) === true, 'prepare succeeds when the warm ping succeeds');
assert(
  warmBridge.requests.some((request) => request.op === 'ping' && request.warm === true),
  'prepare sends ping { warm: true } to force the chromadb import and model load',
);
await warmIndex.close();

const warmFailBridge = makeBridge((message) =>
  message.op === 'ping' ? { id: message.id, ok: false, error: 'model download failed' } : { id: message.id, ok: true },
);
const warmFailIndex = createEmbeddedSemanticIndex({
  runtime: readyRuntime,
  spawnFallback: warmFailBridge.channel,
  idleTimeoutMs: 60_000,
  logger: { warn() {} },
});
assert((await warmFailIndex.prepare()) === false, 'prepare reports false when the warm ping fails');
await warmFailIndex.close();

const idleBridge = makeBridge();
const idleIndex = createEmbeddedSemanticIndex({ runtime: readyRuntime, spawnFallback: idleBridge.channel, idleTimeoutMs: 60, logger: { warn() {} } });
assert((await idleIndex.upsert([embedRecord])) === true && idleBridge.spawns.length === 1, 'the first request spawns the bridge');
assert(await waitFor(() => idleBridge.spawns[0].child.exited), 'an idle bridge is terminated after chromaIdleTimeoutMs');
assert(
  (await idleIndex.upsert([embedRecord])) === true && idleBridge.spawns.length === 2,
  'the next request after an idle recycle restarts the bridge',
);
await idleIndex.close();

const closeBridge = makeBridge();
const closeIndex = createEmbeddedSemanticIndex({ runtime: readyRuntime, spawnFallback: closeBridge.channel, idleTimeoutMs: 60_000 });
await closeIndex.upsert([embedRecord]);
const closeChild = closeBridge.spawns[0].child;
await closeIndex.close();
assert(
  closeBridge.requests.some((request) => request.op === 'close') && closeChild.exited && closeChild.waitedForExit,
  'close sends the close op, terminates and waits for exit',
);
const coldBridge = makeBridge();
await createEmbeddedSemanticIndex({ runtime: readyRuntime, spawnFallback: coldBridge.channel, idleTimeoutMs: 60 }).close();
assert(coldBridge.spawns.length === 0, 'close on a never-started index spawns nothing');

// --- Wiring: apply(chromaMode: 'embedded') and the runtime_status / runtime_prepare routes ---
const embeddedHome = join(home, 'embedded-home');
const previousHome = process.env.DSH_HOME;
process.env.DSH_HOME = embeddedHome;
const embeddedRoutes = [];
const embeddedDisposers = [];
try {
  apply(
    {
      get: () => undefined,
      on() {},
      effect(fn) {
        const dispose = fn();
        if (typeof dispose === 'function') embeddedDisposers.push(dispose);
      },
      logger: { warn() {} },
      tools: { register() {} },
      skills: { register() {} },
      systemPrompt: { section() {}, context() {} },
      webServer: {
        register(route) {
          embeddedRoutes.push(route);
        },
      },
      connection: { requestRejection: () => undefined },
      sessionQuery: fakeQuery,
    },
    { chromaMode: 'embedded' },
  );
  assert(embeddedRoutes[0]?.path === '/dsh-mem', 'apply registers the read route in embedded mode');
  const statusRead = await makeRpc(embeddedRoutes[0].handler)('runtime_status', {});
  assert(
    statusRead.result.ok === true && statusRead.result.value.mode === 'embedded' && statusRead.result.value.state === 'unprepared',
    'runtime_status reports the unprepared embedded runtime',
  );
} finally {
  for (const dispose of embeddedDisposers.reverse()) {
    try {
      dispose();
    } catch {}
  }
  if (previousHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousHome;
}

const runtimeApiStore = openMemoryStore({ dir: join(home, 'runtime-api') });
try {
  const seeded = [
    runtimeApiStore.insert(obs({ project: 'runtimeproj', sessionId: 's-rt1', kind: 'decision', title: '准备前已有记录一' })),
    runtimeApiStore.insert(obs({ project: 'runtimeproj', sessionId: 's-rt2', kind: 'change', title: '准备前已有记录二' })),
  ];
  const openRuntimeRoute = (chroma, semanticRuntime) => {
    let route = null;
    registerViewApi(
      {
        effect(fn) {
          fn();
        },
        webServer: {
          register(registered) {
            route = registered;
          },
        },
        connection: { requestRejection: () => undefined },
      },
      runtimeApiStore,
      fakeQuery,
      chroma,
      'normal',
      semanticRuntime,
    );
    return makeRpc(route.handler);
  };

  const offRpc = openRuntimeRoute(undefined, undefined);
  assert((await offRpc('runtime_status', {})).result.value.mode === 'off', 'runtime_status reports off when no runtime is wired');
  assert((await offRpc('runtime_prepare', {})).result.ok === false, 'runtime_prepare fails closed without a runtime');

  const httpRpc = openRuntimeRoute(undefined, {
    mode: 'http',
    status: () => ({ state: 'unprepared', platformKey: 'test-arch' }),
    prepare: async () => true,
  });
  const httpStatus = await httpRpc('runtime_status', {});
  assert(
    httpStatus.result.value.mode === 'http' && httpStatus.result.value.state === 'unprepared',
    'runtime_status reports the http backend without a local runtime',
  );
  const httpPrepare = await httpRpc('runtime_prepare', {});
  assert(
    httpPrepare.result.ok === false && httpPrepare.result.error.message.includes('not enabled'),
    'runtime_prepare is refused when the mode is http',
  );

  const backfillBatches = [];
  const backfillChroma = {
    enabled: () => true,
    available: async () => true,
    query: async () => [],
    async upsert(records) {
      backfillBatches.push(records.map((entry) => entry.id));
      return true;
    },
    remove: async () => true,
  };
  const embeddedRpc = openRuntimeRoute(backfillChroma, {
    mode: 'embedded',
    status: () => ({ state: 'ready', platformKey: 'test-arch', runtimeVersion: '0.4.0-test' }),
    prepare: async () => true,
  });
  const prepared = await embeddedRpc('runtime_prepare', {});
  assert(
    prepared.result.ok === true && prepared.result.value.backfilled === seeded.length && prepared.result.value.state === 'ready',
    'runtime_prepare backfills existing observations and reports the count',
  );
  assert(
    backfillBatches.flat().length === seeded.length && seeded.every((id) => backfillBatches.flat().includes(id)),
    'every existing observation reaches the embedded index',
  );

  const failedBatches = [];
  const failingRpc = openRuntimeRoute(
    {
      ...backfillChroma,
      async upsert(records) {
        failedBatches.push(records);
        return true;
      },
    },
    {
      mode: 'embedded',
      status: () => ({ state: 'error', platformKey: 'test-arch', error: 'download failed' }),
      prepare: async () => false,
    },
  );
  const failedPrepare = await failingRpc('runtime_prepare', {});
  assert(
    failedPrepare.result.ok === true &&
      failedPrepare.result.value.backfilled === 0 &&
      failedPrepare.result.value.state === 'error' &&
      failedBatches.length === 0,
    'a failed prepare reports zero backfilled and touches no vectors',
  );
} finally {
  runtimeApiStore.close();
}

// --- Persisted settings: atomic settings.json, range clamping, and live hot switching through /dsh-mem ---
const settingsJsonDir = join(home, 'settings-json');
const sampleSettings = {
  recall: false,
  captureMode: 'chill',
  observer: true,
  redact: false,
  semanticInject: true,
  recallLimit: 7,
  recallRecencyDays: 14,
  chromaMode: 'embedded',
  chromaUrl: 'http://127.0.0.1:8000',
  runtimeMirror: 'https://gh-proxy.example/',
};
saveSettingsOverrides(settingsJsonDir, sampleSettings);
assert(
  JSON.stringify(loadSettingsOverrides(settingsJsonDir)) === JSON.stringify(sampleSettings) &&
    !existsSync(join(settingsJsonDir, 'settings.json.tmp')),
  'saveSettingsOverrides writes settings.json atomically and loadSettingsOverrides reads it back',
);
saveSettingsOverrides(settingsJsonDir, { ...sampleSettings, recallLimit: 2 });
assert(loadSettingsOverrides(settingsJsonDir).recallLimit === 2, 'a second save replaces settings.json in place');
writeFileSync(join(settingsJsonDir, 'settings.json'), '{ broken json');
assert(Object.keys(loadSettingsOverrides(settingsJsonDir)).length === 0, 'broken settings.json falls back to no overrides');
writeFileSync(
  join(settingsJsonDir, 'settings.json'),
  JSON.stringify({ recallLimit: 'many', chromaMode: 'sideways', unknownKey: 1 }),
);
const droppedOverrides = loadSettingsOverrides(settingsJsonDir);
assert(
  droppedOverrides.recallLimit === undefined &&
    droppedOverrides.chromaMode === undefined &&
    droppedOverrides.unknownKey === undefined,
  'ill-typed and unknown settings overrides are dropped',
);

const cmodeQuery = {
  listSessions: async () => [
    { header: { id: 's-cmode-normal', cwd: 'C:\\work\\cmode-normal', createdAt: 2_000_000 }, persisted: true },
    { header: { id: 's-cmode-chill', cwd: 'C:\\work\\cmode-chill', createdAt: 1_000_000 }, persisted: true },
  ],
  // One read-only turn without intent or writes: normal keeps it, chill drops it.
  observeSession: async () => ({
    events: [
      { type: 'turn/start', seq: 1, data: { turn: 1 } },
      { type: 'tool/call', seq: 2, data: { name: 'read', arguments: JSON.stringify({ file_path: 'only-read.ts' }) } },
      { type: 'turn/end', seq: 3, data: { turn: 1 } },
    ],
  }),
};

const settingsHome = join(home, 'settings-home');
const previousSettingsHome = process.env.DSH_HOME;
process.env.DSH_HOME = settingsHome;
const settingsRoutes = [];
const settingsTools = new Map();
const settingsDisposers = [];
let settingsRecall = null;
try {
  apply(
    {
      get: () => undefined,
      on() {},
      effect(fn) {
        const dispose = fn();
        if (typeof dispose === 'function') settingsDisposers.push(dispose);
      },
      logger: { warn() {} },
      tools: { register(definition) { settingsTools.set(definition.name, definition); } },
      skills: { register() {} },
      systemPrompt: { section() {}, context(entry) { settingsRecall = entry.text; } },
      webServer: { register(route) { settingsRoutes.push(route); } },
      connection: { requestRejection: () => undefined },
      sessionQuery: cmodeQuery,
    },
    {},
  );
  const settingsRpc = makeRpc(settingsRoutes[0].handler);

  const defaults = await settingsRpc('settings_get', {});
  assert(
    defaults.result.ok === true &&
      defaults.result.value.settings.captureMode === 'normal' &&
      defaults.result.value.settings.chromaMode === 'off' &&
      defaults.result.value.settings.recallLimit === 3 &&
      defaults.result.value.settings.recall === true,
    'settings_get returns the config defaults before any override',
  );

  const clamped = await settingsRpc('settings_save', { patch: { recallLimit: 99, recallRecencyDays: -5 } });
  assert(
    clamped.result.ok === true &&
      clamped.result.value.settings.recallLimit === 10 &&
      clamped.result.value.settings.recallRecencyDays === 0,
    'settings_save clamps recallLimit 99->10 and recallRecencyDays -5->0',
  );
  const persistedSettings = JSON.parse(readFileSync(join(settingsHome, 'dsh-mem', 'settings.json'), 'utf8'));
  assert(
    persistedSettings.recallLimit === 10 && persistedSettings.recallRecencyDays === 0,
    'settings_save persists the clamped values to $DSH_HOME/dsh-mem/settings.json',
  );

  await settingsRpc('settings_save', { patch: { redact: false } });
  assert(clean('sk-1234567890abcdefghijklmnop') === 'sk-1234567890abcdefghijklmnop', 'settings_save redact:false disables redaction immediately');
  await settingsRpc('settings_save', { patch: { redact: true } });
  assert(
    clean('sk-1234567890abcdefghijklmnop') === "<redacted type='openai_key'/>",
    'settings_save redact:true re-enables redaction immediately',
  );

  const settingsSession = { id: 's-fresh', header: { cwd: 'C:\\work\\setproj' } };
  const savedForRecall = await settingsTools.get('mem_save').execute(
    { text: '设置面板可实时切换的召回记录', project: 'setproj' },
    { agent: { session: { id: 's-store', header: { cwd: 'C:\\work\\setproj' } } } },
  );
  assert(
    settingsRecall({ agent: { session: settingsSession } }).includes(`#${savedForRecall.items[0].id}`),
    'recall starts enabled and injects the stored row',
  );
  await settingsRpc('settings_save', { patch: { recall: false } });
  assert(settingsRecall({ agent: { session: settingsSession } }) === '', 'settings_save recall:false empties the injected block at once');
  await settingsRpc('settings_save', { patch: { recall: true } });
  assert(
    settingsRecall({ agent: { session: settingsSession } }).includes(`#${savedForRecall.items[0].id}`),
    'settings_save recall:true restores the injected block at once',
  );

  const normalBackfill = await settingsTools.get('mem_backfill').execute({ project: 'cmode-normal' }, {});
  assert(
    normalBackfill.imported === 1 && normalBackfill.scanned === 1,
    'mem_backfill imports a read-only turn while captureMode is normal',
  );
  const chillSaved = await settingsRpc('settings_save', { patch: { captureMode: 'chill' } });
  assert(
    chillSaved.result.value.settings.captureMode === 'chill' &&
      JSON.parse(readFileSync(join(settingsHome, 'dsh-mem', 'settings.json'), 'utf8')).captureMode === 'chill',
    'settings_save captureMode:chill is persisted',
  );
  const chillBackfill = await settingsTools.get('mem_backfill').execute({ project: 'cmode-chill' }, {});
  assert(
    chillBackfill.imported === 0 && chillBackfill.skipped === 1,
    'mem_backfill honours captureMode:chill switched after the plugin loaded',
  );

  assert((await settingsRpc('runtime_status', {})).result.value.mode === 'off', 'runtime_status starts off');
  for (const mode of ['embedded', 'http', 'off']) {
    const saved = await settingsRpc('settings_save', { patch: { chromaMode: mode } });
    const status = await settingsRpc('runtime_status', {});
    assert(
      saved.result.ok === true && saved.result.value.settings.chromaMode === mode && status.result.value.mode === mode,
      `settings_save chromaMode:${mode} switches runtime_status.mode immediately`,
    );
  }
} finally {
  for (const dispose of settingsDisposers.reverse()) {
    try {
      dispose();
    } catch {}
  }
  if (previousSettingsHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousSettingsHome;
  setRedactEnabled(true);
}

// --- semanticIds merge into recall with project/session/recency fences and the 1200-char cap ---
const semrankStore = openMemoryStore({ dir: join(home, 'semantic-recall') });
try {
  const now = Date.now();
  const day = 86_400_000;
  const semanticTarget = semrankStore.insert(
    obs({ project: 'semrank', sessionId: 's-other', kind: 'change', source: 'auto', title: '语义命中的低权重改动', createdAt: now - 1000 }),
  );
  for (let index = 1; index <= 3; index += 1) {
    semrankStore.insert(
      obs({
        project: 'semrank',
        sessionId: 's-other',
        kind: 'decision',
        source: 'agent',
        title: `高价值决策 ${index}`,
        text: '正文'.repeat(20),
        createdAt: now - index * day,
      }),
    );
  }
  const foreignId = semrankStore.insert(
    obs({ project: 'semrank-other', sessionId: 's-other', kind: 'decision', source: 'agent', title: '跨项目命中', createdAt: now - 1000 }),
  );
  const currentSessionId = semrankStore.insert(
    obs({ project: 'semrank', sessionId: 's-current', kind: 'decision', source: 'agent', title: '当前会话命中', createdAt: now - 1000 }),
  );
  const outOfWindowId = semrankStore.insert(
    obs({ project: 'semrank', sessionId: 's-other', kind: 'decision', source: 'agent', title: '窗口外命中', createdAt: now - 30 * day }),
  );
  const block = recallBlockFor(semrankStore, {
    project: 'semrank',
    excludeSessionId: 's-current',
    limit: 1,
    recencyDays: 10,
    semanticIds: [foreignId, currentSessionId, outOfWindowId, semanticTarget],
  });
  assert(
    block.length <= 1200 && block.includes(`#${semanticTarget}`),
    'a semanticId enters recall first while the block stays within 1200 characters',
  );
  assert(
    !block.includes(`#${foreignId}`) && !block.includes(`#${currentSessionId}`) && !block.includes(`#${outOfWindowId}`),
    'semanticIds outside the project, the current session or the recency window are filtered',
  );
} finally {
  semrankStore.close();
}

// --- semanticInject: a user prompt prefetches hits that the next recall assembly injects ---
const semanticHome = join(home, 'semantic-inject');
const previousSemanticHome = process.env.DSH_HOME;
process.env.DSH_HOME = semanticHome;
const semanticRoutes = [];
const semanticTools = new Map();
const semanticDisposers = [];
let semanticRecall = null;
let semanticOnEvent = null;
let semanticTargetId = 0;
const semanticBridge = makeBridge((message) =>
  message.op === 'query'
    ? { id: message.id, ok: true, ids: [String(semanticTargetId)], distances: [0.1] }
    : { id: message.id, ok: true },
);
try {
  const pythonFile = join(semanticHome, 'python3');
  mkdirSync(semanticHome, { recursive: true });
  writeFileSync(pythonFile, '#!/bin/sh\n');
  apply(
    {
      get(name) {
        return name === 'subprocess' ? semanticBridge.channel : undefined;
      },
      on(name, handler) {
        if (name === 'session/event') semanticOnEvent = handler;
      },
      effect(fn) {
        const dispose = fn();
        if (typeof dispose === 'function') semanticDisposers.push(dispose);
      },
      logger: { warn() {} },
      tools: { register(definition) { semanticTools.set(definition.name, definition); } },
      skills: { register() {} },
      systemPrompt: { section() {}, context(entry) { semanticRecall = entry.text; } },
      webServer: { register(route) { semanticRoutes.push(route); } },
      connection: { requestRejection: () => undefined },
      sessionQuery: { listSessions: async () => [], observeSession: async () => ({ events: [] }) },
    },
    { semanticInject: true, chromaMode: 'embedded', pythonPath: pythonFile },
  );
  assert(
    (await makeRpc(semanticRoutes[0].handler)('runtime_status', {})).result.value.mode === 'embedded',
    'semanticInject with pythonPath wires an embedded runtime that is ready without a download',
  );
  const semanticSaved = await semanticTools.get('mem_save').execute(
    { text: '语义命中：共享缓存策略', project: 'semproj' },
    { agent: { session: { id: 's-store', header: { cwd: 'C:\\work\\semproj' } } } },
  );
  semanticTargetId = semanticSaved.items[0].id;
  semanticOnEvent(
    { id: 's-sem', header: { cwd: 'C:\\work\\semproj' } },
    { type: 'user/message', seq: 1, time: Date.now(), data: { content: [{ type: 'text', text: '缓存策略怎么定' }] } },
  );
  assert(
    await waitFor(() => semanticBridge.requests.some((request) => request.op === 'query')),
    'a user prompt prefetches semantic hits when semanticInject is on',
  );
  const prefetchRequest = semanticBridge.requests.find((request) => request.op === 'query');
  assert(
    prefetchRequest.text === '缓存策略怎么定' && prefetchRequest.where?.project === 'semproj',
    'the prefetch queries this project with the prompt text',
  );
  assert(
    await waitFor(() =>
      semanticRecall({ agent: { session: { id: 's-sem', header: { cwd: 'C:\\work\\semproj' } } } }).includes(`#${semanticTargetId}`),
    ),
    'the next recall assembly injects the prefetched semantic hit',
  );
} finally {
  for (const dispose of semanticDisposers.reverse()) {
    try {
      dispose();
    } catch {}
  }
  if (previousSemanticHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousSemanticHome;
}

assert(
  !/^(?:export|import)\b/m.test(viewBundle) &&
    viewBundle.includes('runtime_status') &&
    viewBundle.includes('runtime_prepare') &&
    viewBundle.includes('启用语义') &&
    viewBundle.includes('settings_get') &&
    viewBundle.includes('settings_save') &&
    viewBundle.includes('backfill') &&
    viewBundle.includes('openView') &&
    viewBundle.includes('facts') &&
    viewBundle.includes('reads'),
  'client bundle stays a classic script and carries the embedded runtime, settings and drawer controls',
);

// The plugin's own effect owns the store handle; releasing it lets Windows delete the temp dir.
for (const dispose of disposers.reverse()) {
  try {
    dispose();
  } catch {
    // A route/section disposer that already ran is harmless.
  }
}
try {
  rmSync(home, { recursive: true, force: true });
  assert(!existsSync(home), 'temp store directory is removed after the run');
} catch {
  // Windows can still hold the WAL file until the process exits; the temp dir is disposable.
}
console.log('\nall checks passed');
