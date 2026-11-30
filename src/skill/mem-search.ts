/** The `mem-search` runtime skill: three-layer recall over the `mem_*` tools. */

import type { SkillDefinition } from '../dsh/types.js';

export const memSearchSkill: SkillDefinition = {
  name: 'mem-search',
  description:
    'Smart search (default). Recall what earlier sessions did. Use when the user asks "did we already fix this?", "how did we solve X last time?", or needs work from previous sessions.',
  source: 'bundled',
  content: `# Smart Search (Default)

Search past work across sessions. Follow three layers: index, then timeline, then details for selected ids only. Reason over the index before choosing records.

## When to Use

Use when the user asks about PREVIOUS sessions, not the current conversation:

- "Did we already fix this?"
- "How did we solve X last time?"
- "What happened last week?"

## 3-Layer Workflow (Always Follow)

NEVER fetch full details without filtering first: an index row is a few dozen tokens, roughly a tenth of a full record, so filtering decides how many records you fetch.

### Step 1: Index — \`mem_search\`

Pass a free-text \`query\`. It returns ids, titles, kinds, project, and time. Narrow with \`type\` (\`observations\` default, \`sessions\`, or \`prompts\` to search past user prompts), \`project\`, \`obsType\` (decision, bugfix, feature, refactor, discovery, change), \`dateStart\`/\`dateEnd\` (ISO dates), \`orderBy\` (\`date_desc\` default, \`date_asc\`, or \`relevance\` for hybrid semantic + keyword RRF ranking when Chroma is enabled), \`limit\`, \`offset\`.

There is no \`platformSource\` filter: this plugin indexes its own host only, so every row already comes from this machine.

### Step 2: Timeline — \`mem_timeline\`

Take the ids that look promising, then ask for context around an anchor id, or around the hit of a query when you have no anchor yet. Read the timeline with the index, then keep only the ids that answer the question.

### Step 3: Details — \`mem_get_observations\`

Pass only the surviving ids, batched in one call. Every record carries \`sessionId\` and a turn number, so each detail traces back to the conversation that produced it: verifying a memory is cheap, skipping the filter is not.

Record settled work with \`mem_save\` — a decision or conclusion worth carrying forward. Use \`mem_context\` to re-read what was injected at session start, and \`mem_delete\` to drop a wrong or duplicate row. For backup or cross-profile migration, export a portable version-1 JSON bundle with \`mem_export\` and restore it with \`mem_import\`.
`,
};


