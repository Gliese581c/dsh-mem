/**
 * The model-facing memory tools: claude-mem's search → timeline → details chain,
 * plus save/context, corrections, and maintenance paths (merge, backfill, export/import).
 */
import { KINDS } from './types.js';
import { backfillSessions } from '../session/backfill.js';
import { LIST_MAX, TEXT_MAX } from '../shared/limits.js';
import { clamp, clean, isoDate, projectOf, stamp } from '../shared/text.js';
import { recallBlock } from '../session/recall.js';
const TEXT_OUTPUT = {
    schema: { type: 'object' },
    render: (_args, value) => [{ type: 'text', text: value.content }],
};
export function createMemoryTools(store, chroma, query, recallOptions, 
// A getter keeps a settings-panel switch visible to `mem_backfill` without re-registering tools.
captureMode) {
    return [
        {
            name: 'mem_search',
            description: 'Step 1 of recall: search this profile\'s memory index and return compact rows with ids, kinds, project, time and file counts. Then use mem_timeline for context and mem_get_observations only for the ids you selected.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'Words matched against title, text and file paths. Omit to browse the newest rows.' },
                    limit: { type: 'integer', description: 'Rows to return, default 20, max 200.' },
                    offset: { type: 'integer', description: 'Pagination offset, default 0.' },
                    project: { type: 'string', description: 'Limit to one project (its directory name).' },
                    type: {
                        type: 'string',
                        enum: ['observations', 'sessions', 'prompts'],
                        description: 'What to search: observations (default), sessions, or prompts.',
                    },
                    obsType: { type: 'string', description: 'Comma-separated kinds: decision, bugfix, feature, refactor, discovery, change.' },
                    dateStart: { type: 'string', description: 'Only rows at or after this ISO date (YYYY-MM-DD).' },
                    dateEnd: { type: 'string', description: 'Only rows at or before this ISO date.' },
                    orderBy: {
                        type: 'string',
                        enum: ['date_desc', 'date_asc', 'relevance'],
                        description: 'Sort order: date_desc (default), date_asc, or relevance (hybrid RRF when query and Chroma are active).',
                    },
                },
                additionalProperties: false,
            },
            output: TEXT_OUTPUT,
            isConcurrencySafe: () => true,
            async execute(args) {
                const input = readArgs(args);
                if (input.type === 'prompts')
                    return searchPromptPage(store, input);
                const request = normalizeSearch(input);
                if (request.type === 'sessions')
                    return searchSessions(store, request);
                const ranked = await rankedPage(store, chroma, request);
                return indexPage(ranked.rows, ranked.total, ranked.mode);
            },
        },
        {
            name: 'mem_timeline',
            description: 'Step 2 of recall: the observations immediately before and after one anchor id (same project), so you can see what was happening around a hit.',
            parameters: {
                type: 'object',
                properties: {
                    anchor: { type: 'integer', description: 'Observation id to center on.' },
                    query: { type: 'string', description: 'Resolve the anchor from this search query instead of an id.' },
                    depthBefore: { type: 'integer', description: 'Rows before the anchor, default 3.' },
                    depthAfter: { type: 'integer', description: 'Rows after the anchor, default 3.' },
                    project: { type: 'string', description: 'Project to search when resolving the anchor from a query.' },
                },
                additionalProperties: false,
            },
            output: TEXT_OUTPUT,
            isConcurrencySafe: () => true,
            async execute(args) {
                const input = readArgs(args);
                const rawAnchor = input.anchor;
                let anchor = typeof rawAnchor === 'number' && Number.isFinite(rawAnchor) ? rawAnchor : undefined;
                if (anchor === undefined && typeof input.query === 'string' && input.query !== '') {
                    const query = input.query;
                    const project = typeof input.project === 'string' ? input.project : '';
                    const hit = store
                        .list({ query, type: 'observations', kinds: [], project, limit: 1, offset: 0, orderBy: 'date_desc' })
                        .rows.at(0);
                    if (hit === undefined)
                        return { items: [], content: `No observation matched "${query}".` };
                    anchor = hit.id;
                }
                if (anchor === undefined)
                    return { items: [], content: 'Pass an anchor id or a query.' };
                const rows = store.timeline({ anchor, depthBefore: readDepth(input.depthBefore), depthAfter: readDepth(input.depthAfter) });
                if (rows.length === 0)
                    return { items: [], content: `No observation with id ${anchor}.` };
                const items = rows.map(toIndexItem);
                return { items, content: `Around #${anchor}:\n${items.map(indexLine).join('\n')}` };
            },
        },
        {
            name: 'mem_get_observations',
            description: 'Step 3 of recall: open the full records for the ids you selected, including text, files, reads, commands and the session coordinates behind them.',
            parameters: {
                type: 'object',
                properties: { ids: { type: 'array', items: { type: 'integer' }, description: 'Ids from mem_search or mem_timeline, at most 20.' } },
                required: ['ids'],
                additionalProperties: false,
            },
            output: TEXT_OUTPUT,
            isConcurrencySafe: () => true,
            async execute(args) {
                const input = readArgs(args);
                const raw = Array.isArray(input.ids) ? input.ids : [];
                const ids = raw.slice(0, 20).map(Number).filter((id) => Number.isInteger(id) && id > 0);
                const records = store.get(ids);
                return {
                    items: records,
                    content: records.length === 0 ? `No record for ${ids.join(', ') || '(no ids)'}.` : records.map(renderRecord).join('\n\n'),
                };
            },
        },
        {
            name: 'mem_save',
            description: 'Record one durable memory in your own words: a decision, a conclusion, or context the next Session cannot reconstruct from the turn log. Call it once when the work settles.',
            parameters: {
                type: 'object',
                properties: {
                    text: { type: 'string', description: 'What was decided or learned, and why.' },
                    title: { type: 'string', description: 'One scannable line. Defaults to the first line of text.' },
                    kind: { type: 'string', enum: KINDS, description: 'Default decision.' },
                    files: { type: 'array', items: { type: 'string' }, description: 'Paths this memory is about.' },
                    facts: { type: 'array', items: { type: 'string' }, description: 'Short standalone facts.' },
                    project: { type: 'string', description: 'Override the project (defaults to the calling session directory).' },
                },
                required: ['text'],
                additionalProperties: false,
            },
            output: TEXT_OUTPUT,
            async execute(args, exec) {
                const input = readArgs(args);
                const rawText = String(input.text ?? '');
                // clean() collapses newlines, so the default title must come from the raw first line, not the cleaned body.
                const firstLine = rawText.split(/\r?\n/, 1)[0];
                const text = clamp(clean(rawText), TEXT_MAX);
                if (text === '')
                    return { content: 'mem_save needs non-empty text.' };
                const session = exec.agent?.session;
                const fallback = session !== undefined ? projectOf(session) : { cwd: '', project: 'unknown' };
                const facts = Array.isArray(input.facts) ? input.facts : [];
                const files = Array.isArray(input.files) ? input.files : [];
                const record = {
                    project: typeof input.project === 'string' && input.project !== '' ? input.project : fallback.project,
                    cwd: fallback.cwd,
                    sessionId: session !== undefined ? String(session.id) : '',
                    turn: 0,
                    kind: isKind(input.kind) ? input.kind : 'decision',
                    title: clamp(clean(String(input.title ?? '')) || clean(firstLine) || clamp(text, 120), 120),
                    text,
                    facts: facts.slice(0, 8).map((fact) => clamp(clean(String(fact)), 200)),
                    files: files.slice(0, LIST_MAX).map((file) => clamp(String(file), 200)),
                    reads: [],
                    cmds: [],
                    source: 'agent',
                    createdAt: Date.now(),
                };
                // Tier-0 (same normalized wording + identifiers) is the only silent merge.
                const near = store.nearNote(record.project, record.title);
                if (near.exact !== undefined) {
                    const existing = near.exact;
                    store.update(existing.id, { text: record.text, facts: record.facts, files: record.files });
                    const updated = { ...existing, text: record.text, facts: record.facts, files: record.files };
                    void chroma.upsert([updated]);
                    return { items: [updated], content: `Updated #${updated.id} (${updated.kind}) in ${updated.project}: ${updated.title}` };
                }
                const id = store.insert(record);
                const saved = { ...record, id };
                if (saved.sessionId !== '') {
                    store.saveSession(saved.sessionId, {
                        project: fallback.project,
                        cwd: saved.cwd,
                        intent: saved.title,
                        origin: session?.header.origin ?? '',
                    });
                }
                void chroma.upsert([saved]);
                const nearNote = near.candidate === undefined ? '' : ` Near-duplicate of #${near.candidate.id}; review it in the Memory view.`;
                return { items: [saved], content: `Saved #${id} (${saved.kind}) in ${saved.project}: ${saved.title}${nearNote}` };
            },
        },
        {
            name: 'mem_context',
            description: 'Return the memory block an earlier turn would have injected for this session, without side effects. Use it after a compaction or when you suspect recall was skipped.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
            output: TEXT_OUTPUT,
            isConcurrencySafe: () => true,
            async execute(_args, exec) {
                const session = exec.agent?.session;
                const block = session === undefined ? '' : recallBlock(store, session, recallOptions);
                return { content: block === '' ? 'No earlier-session memory applies to this directory yet.' : block };
            },
        },
        {
            name: 'mem_delete',
            description: 'Delete memory rows by id, for wrong, duplicated or obsolete entries. Local and permanent.',
            parameters: {
                type: 'object',
                properties: { ids: { type: 'array', items: { type: 'integer' }, description: 'Ids to delete, at most 20.' } },
                required: ['ids'],
                additionalProperties: false,
            },
            output: TEXT_OUTPUT,
            async execute(args) {
                const input = readArgs(args);
                const raw = Array.isArray(input.ids) ? input.ids : [];
                const ids = raw.slice(0, 20).map(Number).filter((id) => Number.isInteger(id) && id > 0);
                const removed = store.remove(ids);
                void chroma.remove(ids);
                return { items: ids, content: `Deleted ${removed} of ${ids.length} record(s).` };
            },
        },
        {
            name: 'mem_update',
            description: 'Correct one memory row: its title, its text, or both. Use mem_delete instead when the row is not worth keeping.',
            parameters: {
                type: 'object',
                properties: {
                    id: { type: 'integer', description: 'Record id to edit.' },
                    title: { type: 'string', description: 'Replacement title.' },
                    text: { type: 'string', description: 'Replacement text.' },
                },
                required: ['id'],
                additionalProperties: false,
            },
            output: TEXT_OUTPUT,
            async execute(args) {
                const input = readArgs(args);
                const id = Number(input.id);
                if (!Number.isInteger(id) || id <= 0)
                    return { items: [], content: `No record ${String(input.id)}.` };
                const [current] = store.get([id]);
                if (current === undefined)
                    return { items: [], content: `No record ${String(input.id)}.` };
                const patch = {};
                // An empty string is a valid text replacement; a whitespace-only title is not.
                if (typeof input.title === 'string' && clean(input.title) !== '')
                    patch.title = clamp(clean(input.title), 120);
                if (typeof input.text === 'string')
                    patch.text = clamp(clean(input.text), TEXT_MAX);
                if (patch.title === undefined && patch.text === undefined)
                    return { items: [], content: 'Pass a title or text to update.' };
                store.update(id, patch);
                const [updated] = store.get([id]);
                if (updated !== undefined)
                    void chroma.upsert([updated]);
                return { items: updated === undefined ? [] : [updated], content: `Updated #${id}.` };
            },
        },
        {
            name: 'mem_merge',
            description: 'Merge duplicate memory rows: keep one id, fold the others (facts and files) into it, delete them.',
            parameters: {
                type: 'object',
                properties: {
                    keep: { type: 'integer', description: 'Id to keep.' },
                    drop: { type: 'array', items: { type: 'integer' }, description: 'Ids to fold in and delete.' },
                },
                required: ['keep', 'drop'],
                additionalProperties: false,
            },
            output: TEXT_OUTPUT,
            async execute(args) {
                const input = readArgs(args);
                const keep = Number(input.keep);
                const drop = (Array.isArray(input.drop) ? input.drop : []).map(Number).slice(0, 50);
                const cleanDrop = drop.filter((id) => Number.isInteger(id) && id > 0 && id !== keep);
                if (!Number.isInteger(keep) || keep <= 0 || cleanDrop.length === 0) {
                    return { items: [], content: 'Pass keep and at least one drop id.' };
                }
                const removed = store.mergeNotes(keep, cleanDrop);
                if (removed > 0) {
                    const [kept] = store.get([keep]);
                    if (kept !== undefined) {
                        await chroma.remove(cleanDrop);
                        await chroma.upsert([kept]);
                    }
                }
                return { items: [keep], content: `Kept #${keep}, removed ${removed} duplicate(s).` };
            },
        },
        {
            name: 'mem_backfill',
            description: 'Index earlier Sessions in this workspace that predate the plugin: replays their logs through the same capture path. Bounded, newest first.',
            parameters: {
                type: 'object',
                properties: {
                    limit: { type: 'integer', description: 'Sessions to scan, default 50, max 200.' },
                    project: { type: 'string', description: 'Only this project (directory name).' },
                },
                additionalProperties: false,
            },
            output: TEXT_OUTPUT,
            async execute(args) {
                const input = readArgs(args);
                if (query === undefined)
                    return { items: [], content: 'Backfill is unavailable: the session query service is not mounted.' };
                const result = await backfillSessions(store, query, {
                    limit: Number(input.limit) || 50,
                    project: typeof input.project === 'string' && input.project !== '' ? input.project : undefined,
                    chroma,
                    captureMode: typeof captureMode === 'function' ? captureMode() : captureMode,
                });
                return {
                    ...result,
                    content: `Scanned ${result.scanned} session(s): imported ${result.imported}, skipped ${result.skipped} already indexed, ${result.failed} failed.`,
                };
            },
        },
        {
            name: 'mem_export',
            description: 'Export observations, sessions, summaries, and prompts as a portable version-1 JSON bundle.',
            parameters: {
                type: 'object',
                properties: {
                    project: { type: 'string', description: 'Limit export to one project (its directory name).' },
                    query: { type: 'string', description: 'Optional text query to filter exported observations and related session data.' },
                },
                additionalProperties: false,
            },
            output: TEXT_OUTPUT,
            isConcurrencySafe: () => true,
            async execute(args) {
                const input = readArgs(args);
                const bundle = store.exportBundle({
                    project: typeof input.project === 'string' && input.project !== '' ? input.project : undefined,
                    query: typeof input.query === 'string' && input.query !== '' ? input.query : undefined,
                });
                return {
                    bundle,
                    content: `Exported ${bundle.observations.length} observation(s), ${bundle.sessions.length} session(s), ${bundle.summaries.length} summary(s), ${bundle.prompts.length} prompt(s) as portable JSON (version ${bundle.version}):\n${JSON.stringify(bundle)}`,
                };
            },
        },
        {
            name: 'mem_import',
            description: 'Import a portable version-1 JSON memory bundle produced by mem_export, skipping duplicates.',
            parameters: {
                type: 'object',
                properties: {
                    bundle: {
                        oneOf: [{ type: 'object' }, { type: 'string' }],
                        description: 'Export bundle object or JSON string (version 1 with an observations array).',
                    },
                },
                required: ['bundle'],
                additionalProperties: false,
            },
            output: TEXT_OUTPUT,
            async execute(args) {
                const input = readArgs(args);
                let parsed = input.bundle;
                if (typeof parsed === 'string') {
                    try {
                        parsed = JSON.parse(parsed);
                    }
                    catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        return { imported: 0, skipped: 0, content: `Invalid JSON bundle: ${message}` };
                    }
                }
                if (!isValidBundle(parsed)) {
                    return {
                        imported: 0,
                        skipped: 0,
                        content: 'Invalid bundle: expected a version 1 object with an observations array.',
                    };
                }
                const result = store.importBundle(parsed);
                if (result.importedIds.length > 0 && chroma.enabled())
                    await chroma.upsert(store.get(result.importedIds));
                return {
                    ...result,
                    content: `Imported ${result.imported} observation(s), skipped ${result.skipped} duplicate(s).`,
                };
            },
        },
    ];
}
export function normalizeSearch(args) {
    const kinds = String(args.obsType ?? '')
        .split(',')
        .map((kind) => kind.trim())
        .filter(isKind);
    return {
        query: clean(String(args.query ?? '')),
        type: args.type === 'sessions' ? 'sessions' : 'observations',
        kinds,
        project: String(args.project ?? ''),
        sessionId: typeof args.sessionId === 'string' ? args.sessionId : '',
        from: isoDate(args.dateStart, false),
        to: isoDate(args.dateEnd, true),
        limit: Math.max(1, Math.min(200, Math.floor(Number(args.limit) || 20))),
        offset: Math.max(0, Math.floor(Number(args.offset) || 0)),
        orderBy: args.orderBy === 'date_asc' ? 'date_asc' : args.orderBy === 'relevance' ? 'relevance' : 'date_desc',
    };
}
export function toIndexItem(record) {
    return {
        id: record.id,
        kind: record.kind,
        title: record.title,
        project: record.project,
        createdAtEpoch: record.createdAt,
        files: record.files.length,
        sessionId: record.sessionId,
        turn: record.turn,
    };
}
/** Tool `execute` receives unknown; the parameter schema guarantees an object at the boundary. */
function readArgs(args) {
    return args !== null && typeof args === 'object' ? args : {};
}
function isKind(value) {
    return KINDS.some((kind) => kind === value);
}
/** Depth is optional in the schema; anything non-numeric keeps the store's default. */
function readDepth(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function isValidBundle(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return false;
    const candidate = value;
    return candidate.version === 1 && Array.isArray(candidate.observations);
}
function matchesRequest(record, request) {
    if (request.project !== '' && record.project !== request.project)
        return false;
    if (request.sessionId !== undefined && request.sessionId !== '' && record.sessionId !== request.sessionId)
        return false;
    if (request.kinds.length > 0 && !request.kinds.includes(record.kind))
        return false;
    if (request.from !== undefined && record.createdAt < request.from)
        return false;
    if (request.to !== undefined && record.createdAt > request.to)
        return false;
    return true;
}
/** Reciprocal-rank fusion of the keyword page and the semantic hits (claude-mem's hybrid order). */
async function rankedPage(store, chroma, request) {
    // The schema's default is date_desc; only an explicit relevance request pays for Chroma.
    if (request.query === '' || request.orderBy !== 'relevance' || !chroma.enabled()) {
        const found = store.list(request);
        return { rows: found.rows, total: found.total, mode: request.query === '' ? 'newest' : 'keyword' };
    }
    const fetchLimit = Math.min(200, (request.offset + request.limit) * 2);
    const found = store.list({ ...request, offset: 0, limit: fetchLimit });
    const hits = await chroma.query(request.query, {
        limit: fetchLimit,
        project: request.project || undefined,
        kinds: request.kinds.length > 0 ? request.kinds : undefined,
        from: request.from,
        to: request.to,
    });
    if (hits.length === 0) {
        return { rows: found.rows.slice(request.offset, request.offset + request.limit), total: found.total, mode: 'keyword' };
    }
    const score = new Map();
    const add = (id, index) => {
        score.set(id, (score.get(id) ?? 0) + 1 / (60 + index));
    };
    found.rows.forEach((row, index) => add(row.id, index));
    hits.forEach((hit, index) => add(hit.id, index));
    const known = new Set(found.rows.map((row) => row.id));
    const extra = store
        .get(hits.map((hit) => hit.id).filter((id) => !known.has(id)))
        .filter((record) => matchesRequest(record, request));
    const rows = [...found.rows, ...extra].sort((a, b) => (score.get(b.id) ?? 0) - (score.get(a.id) ?? 0) || b.createdAt - a.createdAt || b.id - a.id);
    // Keyword rows cut off by fetchLimit still exist; semantic extras add on top of that total.
    const total = found.rows.length === found.total ? rows.length : found.total + extra.length;
    return { rows: rows.slice(request.offset, request.offset + request.limit), total, mode: 'relevance' };
}
function searchPromptPage(store, args) {
    const found = store.searchPrompts({
        query: clean(String(args.query ?? '')),
        project: String(args.project ?? ''),
        from: isoDate(args.dateStart, false),
        to: isoDate(args.dateEnd, true),
        orderBy: args.orderBy === 'date_asc' ? 'date_asc' : 'date_desc',
        limit: Math.max(1, Math.min(200, Math.floor(Number(args.limit) || 20))),
        offset: Math.max(0, Math.floor(Number(args.offset) || 0)),
    });
    const items = found.rows.map((row) => ({
        id: row.seq,
        sessionId: row.session_id,
        project: row.project,
        text: clamp(clean(row.text), 160),
        createdAtEpoch: row.created_at,
    }));
    return {
        items,
        total: found.total,
        content: items.length === 0
            ? 'No prompt matched.'
            : `${found.total} prompt(s) matched, ${items.length} shown:\n${items.map((item) => `${stamp(item.createdAtEpoch)}  ${item.project}  ${item.text}`).join('\n')}`,
    };
}
function searchSessions(store, request) {
    const found = store.list(request);
    const sessions = new Map();
    for (const row of found.rows) {
        if (row.sessionId === '' || sessions.has(row.sessionId))
            continue;
        const digest = store.session(row.sessionId);
        sessions.set(row.sessionId, {
            sessionId: row.sessionId,
            project: row.project,
            intent: digest?.intent ?? row.title,
            updatedAt: digest?.updated_at ?? row.createdAt,
        });
    }
    const items = [...sessions.values()];
    return {
        items,
        content: items.length === 0 ? 'No session matched.' : items.map((item) => `${item.sessionId}  ${item.project}  ${item.intent}`).join('\n'),
    };
}
function indexLine(item) {
    const files = item.files > 0 ? ` (${item.files} files)` : '';
    return `#${item.id}  ${item.kind}  ${stamp(item.createdAtEpoch)}  ${item.project}  ${item.title}${files}`;
}
function indexPage(rows, total, mode) {
    const items = rows.map(toIndexItem);
    return {
        items,
        total,
        content: items.length === 0 ? 'No memory rows matched.' : `${total} matched (${mode}), ${items.length} shown:\n${items.map(indexLine).join('\n')}`,
    };
}
function renderRecord(record) {
    const lines = [`#${record.id} ${record.kind} · ${record.project} · ${stamp(record.createdAt)} · turn ${record.turn}`, record.title];
    if (record.text !== '')
        lines.push(record.text);
    if (record.facts.length > 0)
        lines.push(`facts: ${record.facts.join(' / ')}`);
    if (record.files.length > 0)
        lines.push(`files: ${record.files.join(', ')}`);
    if (record.reads.length > 0)
        lines.push(`reads: ${record.reads.join(', ')}`);
    if (record.cmds.length > 0)
        lines.push(`commands: ${record.cmds.join(' | ')}`);
    if (record.sessionId !== '')
        lines.push(`session: ${record.sessionId} @turn ${record.turn}`);
    return lines.join('\n');
}
