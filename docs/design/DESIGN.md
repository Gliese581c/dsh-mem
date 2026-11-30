# dsh-mem 设计

> 文件与目录职责见仓库根目录 `README.md`。

## 定位

DSH 的会话日志是唯一事实来源。本插件不移植 claude-mem 的 worker / HTTP 服务 / MCP server，但**存储与检索对齐它**：SQLite + FTS5，语义检索走可选 Chroma（外部 HTTP，或 CI 预打包、按需下载的嵌入式运行时）。索引是可重建的派生缓存，删掉不损失事实，也支持通过 version-1 JSON 包跨 profile 导出迁移。

## 与 claude-mem 的对照

| claude-mem | dsh-mem |
| --- | --- |
| hooks 拦截会话 | 监听 Host `session/event`（`turn/start`、`user/message`、`tool/call`、`tool/result`、`turn/end`、`session/end`） |
| observer 用额外模型总结 | 确定性抽取为主，`mem_save` 让智能体自己补一条；可选 `observer` 带 60s 尾随防抖 |
| SQLite + Chroma（常驻 worker 内） | `node:sqlite` + FTS5 trigram，语义走两个可选后端：`http`（外部 Chroma）或 `embedded`（见下） |
| `uvx` 拉起 `chroma-mcp` 常驻服务 | 不装 `uvx`、不起 HTTP/MCP 服务：`embedded` 后端用 CI 预打包的独立 Python + `chromadb` 运行时，经 `ctx.subprocess` 以 stdio 单行 JSON 桥接，空闲超时即回收，失败一律退回关键词 |
| 检索 + 管理工具 + mem-search skill | 11 个 `mem_*` 工具（检索链 + 管理 + 回填 + 导入导出）+ 同内容 skill |
| SessionStart 注入 | `ctx.systemPrompt.context` 每轮动态渲染（价值加权 + token 估算） |
| `/viewer` 独立页面 | 注册到 `conversation.view` 的标签页 |
| 观察没有坐标 | 每条记录带 `sessionId` + `turn`，可回溯到原始轮次 |

## 数据模型

一条记录 = 一轮会话折叠后的结果（`observations` 表）。

| 字段 | 说明 |
| --- | --- |
| `id` | `INTEGER PRIMARY KEY`，全局递增 |
| `project` / `cwd` | `cwd` 的目录名 + 完整路径 |
| `sessionId` / `turn` | 回溯坐标 |
| `kind` | `decision` / `bugfix` / `feature` / `refactor` / `discovery` / `change` |
| `title` / `text` | 标题 80 字符（`mem_save` 120 字符）、正文 600 字符 |
| `facts[]` | 结论性事实（`mem_save` 写入） |
| `files[]` / `reads[]` / `cmds[]` | 写入文件 / 读过文件 / 命令（命令 160 字符） |
| `source` | `auto`（宿主抽取）或 `agent`（`mem_save`） |
| `createdAt` | 写入时间 |

`sessions` 表按 `session_id` 存首条意图和 `origin`（子代理会话标记）；`summaries` 存四段式摘要（request / did / learned / next）加可选的观察者叙述；`prompts` 存用户提问（FTS trigram 可搜）；`work_state` 按项目存待办的最后状态；`meta` 存 schema 版本。

`kind` 的确定性规则：本轮有报错 → `bugfix`；有写入或命令 → `change`；只读 → `discovery`。`decision` / `feature` / `refactor` 主要来自 `mem_save`。

抽取来源固定：`read` / `read_image` → `reads`；`write` / `edit` / `apply_patch` → `files`；`bash` / `pwsh` / `shell` → `cmds`；`grep` / `glob` → 模式；`tool/result` 的报错是 `bugfix` 的依据。纯对话轮次不落库；配置 `captureMode: 'chill'` 时，还会丢弃无用户意图或只读 ≤1 个目标且无写入/命令/报错的纯只读轮次。

蒸馏与读取前统一经过 `clean()`：剥离 `<private>…</private>`（替换成 `[private]`）与 host 注入的 `<system-reminder>…</system-reminder>`（不会进标题/意图）；在 `redact: true`（默认）时按高置信规则（PEM 私钥、AWS/GitHub/GitLab/Anthropic/OpenAI/Google/Slack 密钥、JWT、Bearer token、`API_KEY=` 等显式赋值）就地替换为 `<redacted type='...'/>`，同时避免误伤 Windows/Unix 文件路径与相对路径赋值，再按上面的长度截断。子代理会话（`origin: subagent`）整车跳过，不进索引、不进会话切换器；早期误入的行由一次性的 `purged-subagents` 迁移清掉。

## 存储与检索

- SQLite 走 `node:sqlite`（Host 运行时自带，无需原生依赖），WAL 模式，每轮一次事务写入。
- 全文检索用 FTS5 **trigram** 分词：CJK 与英文子串都能命中；查询短于 3 字符时退回 `LIKE` 扫描（trigram 的下限）。
- 过滤与分页在 SQL 层完成：`project`、`kind`、`dateStart`/`dateEnd`、`limit`/`offset`、`orderBy`。
- 关键词与语义用 RRF 融合排序（`1/(60+rank)` 两路相加）：只有显式传 `orderBy: 'relevance'` 且配了 Chroma 才跑两路，其余（默认 `date_desc`、显式 `date_asc` / `date_desc`）走时间序；没有语义后端时就是关键词序。`type: 'prompts'` 单独查提问表。
- Chroma 过滤与同步：`semantic-index.ts` 按 `project` / `kind` / `createdAt` 构建 Chroma `where` 条件；`tools.ts` 的 `rankedPage` 还会对 `store.get` 回补的语义命中执行 `matchesRequest` 二次校验，防止跨项目或越界命中混入结果。视图路由 `api.ts` 的 `delete` / `update` / `merge` / `backfill` / `import` 与 `tools.ts` / `capture.ts` 一样同步更新或删除 Chroma 索引；`merge` 只在 `removed > 0` 时才 remove 被并条目并 upsert 保留项，避免把 `keep` 自己从向量库删掉。
- 去重对齐 claude-mem 的分层：Tier-0 归一化标题 + 符号标识完全一致时**静默合并**（`mem_save` 更新原行）；Tier-1 用每项目的 IDF 加权余弦（阈值 0.80）判定近似，且有 **IDF 否决**（稀有词只出现在一边就不合并）与冷启动门槛（项目不足 10 条不算 Tier-1）。Tier-1 只产出待审候选，由视图里的合并按钮人工确认。
- 文件聚合（`fileStats`）：扫描最近 2000 条记录，过滤掉 `reads` 里的 grep/glob 模式，先把 `src\foo.ts` / `src/foo.ts` / `./src/foo.ts` 归一成同一条路径，再统计写/读次数与最近关联记录（默认前 50、上限 200）。视图侧一次请求 100 条，并带上当前范围（`dateStart`）、`kind`、`sessionId` 与搜索词。
- 可移植导入导出（`exportBundle` / `importBundle`）：在单一事务内导入 `version: 1` JSON 包，按 `(project, sessionId, turn, title)`、无 `sessionId` 的 `auto` 行按 `(project, turn, title, createdAt)`、以及 `agent` 笔记 `exactTitleMatch` 自动跳过重复记录；导入内容同样过 `clean()`（含自动脱敏），`null` 时间戳回退到当前时间，返回值带 `importedIds`，超出 `maxRecords` 被裁剪的 id 会从该列表里剔除。
- 超过 `maxRecords` 就从最旧的行开始删。
- Chroma 是可选第二后端，由 `chromaMode` 三态选择：`off`（默认，纯关键词）、`http`（`chromaUrl` 指向外部 Chroma 服务）、`embedded`（本地运行时）。`http` 适配器惰性 `import('chromadb')`，heartbeat 1.5 s 超时、结果缓存 60 s，任何失败都退化为纯关键词。
- `embedded` 后端：`runtime.ts` 负责取运行时——读 `runtime.lock.json` 命中即复用；否则拉 `runtime-manifest.json`（默认本仓库 release 的最新清单）→ 按 `${platform}-${arch}` 取资产 → 下载 → 校验 `sha256`/`size` → 内置 POSIX ustar **流式**解包（`createReadStream → createGunzip → TarReader`，只缓存 header 与元数据，350 MB 的 tar 不必进内存；支持 PAX 与 GNU longname，逐条拒绝绝对路径、`..` 逃逸与出界符号链接）→ 换入 `runtime/`（旧的先改名为 `runtime.old`，失败回滚）→ 写锁。配置 `runtimeMirror` 时，GitHub 的清单与归档 URL 先按「前缀 + 原 URL」或 `{url}` 模板改写成镜像候选，失败再回退直连（非 GitHub URL 不代理）；`pythonPath` 可直通本机解释器跳过下载。CI 归档可能带 `chroma-cache/all-MiniLM-L6-v2/`（`build-runtime.mjs` 用默认嵌入函数预热并删掉 `onnx.tar.gz`），`makeReady` 检测到就把 `chromaCacheDir` 指到 `runtime/chroma-cache`，否则退回 `models/`。`embedded-chroma.ts` 用 `ctx.subprocess` 以 `argv = [python, '-u', bridge, chromaDir, collection]` 起桥，`stdio: stdin/stdout pipe`，每行一个 `{id, op, ...}` JSON 请求（`ping` / `upsert` / `query` / `delete` / `close`），`HF_ENDPOINT`、`DSH_MEM_MODELS_DIR` 与 `DSH_MEM_CHROMA_CACHE_DIR` 经环境变量转给 Python；`available()` 必须收到真实 `ping` 回包，`prepare()` 在运行时就绪后再发 `ping { warm: true }` 强制导入 `chromadb` 并加载嵌入模型（180 秒），失败即 `false`。冷启动 45 秒、热请求 8 秒超时，空闲 `chromaIdleTimeoutMs`（默认 5 分钟）后 `terminate()` 回收，下次请求自动重启。没有 subprocess 服务时只 warn 一次并保持关键词检索。
- 视图设置走 `memory/settings.ts`：`settings.json` 用 `tmp + rename` 原子写入，启动时 `loadSettingsOverrides` 合并到 config 之上（坏 JSON / 错类型只丢那一项）。`plugin.ts` 的 `settingsManager.update` 先归一化并落盘，再让内存设置生效：`redact` 直接改全局开关，`recall` / `captureMode` / `semanticInject` 由 getter 在下次读取时生效（`mem_backfill` 也通过 getter 拿到最新 `captureMode`），`chromaMode` / `chromaUrl` / `runtimeMirror` 变化则串行 `switchBackend`：先 `close()` 旧嵌入式桥再重建，避免两个 Python 子进程抢同一数据目录。
- 每轮语义预取（`semanticInject: true`）：`capture` 在 `user/message` 回调里用当轮提问查 Chroma（最多 3 条，带项目与 `recallRecencyDays` 窗口），命中 id 按 Session 暂存；下一次 `systemPrompt.context` 渲染时作为 `semanticIds` 传入 `recallBlockFor`，过滤跨项目 / 当前会话 / 窗口外 id 后以 `6 / (1 + rank)` 加权并入候选池，仍受 1200 字符上限约束。查询失败只清空该 Session 的 ids，不影响采集。
- 两个后端共用同一份文档形态：`formatSemanticDocument` 依次拼 `title` / `text` / `facts` / `files`（各 8000 字符截断），让结论性事实与文件路径也进嵌入，而不只是标题和散文。查询侧的 `where`（`project` / `kind $in` / `createdAt $gte|$lte`）与「distance → `1 - distance` 的高分优先 score」在两条路径上一致。

## 生命周期

1. 采集：订阅 `session/event` 的事件，按轮次累积，`turn/end` 时按 `captureMode` 折叠成一条记录。
2. 蒸馏：剥离私有段与自动脱敏、确定性抽取、判定 `kind`、截断，写入 SQLite，并刷新该会话的四段式摘要（无模型调用）；同时记下用户提问与 `todo_write` 的待办状态。
   可选观察者：`observer: true` 时每会话 60 s 冷却窗口内首次立即调用模型（输出 ≤400 字符）替摘要里的 `did`/`learned`；冷却期内再次触发时改为**尾随防抖**排队等待（不丢弃最近一轮），在 `session/end` 时通过 `flushObserver` 立即冲刷，插件卸载时 `stopObservers` 清理全部定时器。
3. 召回：`ctx.systemPrompt.context` 每轮渲染「上次会话摘要（request / did / learned / next）+ 价值排序的精选记录（带 id 与 `(~N tok)` 估算）」，上限 1200 字符；跳过 subagent 会话，只取**其他会话**在同目录的记录，避免自我复述。排序从最近 40 条候选中按 `(KIND_WEIGHT + AGENT_BONUS) * (0.4 + 0.6 / (1 + ageDays / 7))` 打分（`decision: 3.0`、`bugfix: 2.5`、`feature: 1.5`、`refactor: 1.3`、`discovery: 1.1`、`change: 1.0`，`agent` 来源 `+1.5`），受 `recallLimit`（1–10，默认 3）与 `recallRecencyDays` 约束；`recall` 关闭时注入块为空。`semanticInject` 开启时，上一轮提问预取的语义命中按 rank 加权（`6 / (1 + index)`）并入同一候选池，跨项目 / 当前会话 / 窗口外的 id 先被过滤，1200 字符上限不变。
4. 展示：`conversation.view` 标签页经 `/dsh-mem` 路由读写记录、文件统计与导入导出，并能预览注入块、编辑、合并重复。
5. 回填：`mem_backfill` 通过 `ctx.sessionQuery` 重放尚未索引的持久会话（最新优先、有界、可跳过），保留原始时间戳并同步写入 Chroma。
6. 语义准备（仅 `embedded`）：工具栏「启用语义」→ `runtime_prepare` → 下载/校验/流式解包运行时（镜像优先、失败回退直连）→ `ping { warm: true }` 预热 `chromadb` 与默认嵌入模型（180 秒）→ 把已有观测按 100 条一批补进向量库 → 返回 `{ mode: 'embedded', state, backfilled }`，视图提示「已同步 N 条语义索引」。之后桥在首次检索时启动（冷启动 45 秒），空闲后回收。

静态使用说明走 `ctx.systemPrompt.section`，不占动态预算。

## 工具（十一个 `mem_*` 工具）

`mem_search`（索引：query / limit / offset / project / type[observations|sessions|prompts] / obsType / dateStart / dateEnd / orderBy[date_desc|date_asc|relevance]）、
`mem_timeline`（anchor 或 query + depthBefore / depthAfter）、
`mem_get_observations`（批量 ids）、
`mem_save`（text / title / kind / files / facts / project）、
`mem_context`（按需重读注入块）、`mem_delete`（按 id 删除）、`mem_update`（改标题/正文）、`mem_merge`（合并重复）、`mem_backfill`（历史回填）、
`mem_export`（导出 version-1 JSON 包，支持 project / query 过滤）、`mem_import`（校验并导入 version-1 JSON 包，自动去重）。

随包注册 `mem-search` skill（`ctx.skills.register`），把「索引 → 时间线 → 只取选中 id」三层流程与新工具说明写进技能正文。

## 界面

`conversation.view` 标签：id `memory`，order 15，label 走 `ctx.locale.bind('dsh-mem')`。

布局按 `docs/design/memory-ui.fig`（A 会话 / B 详情抽屉 / C 时间线 / D 状态与交互）实现，并补齐了文件视图、导出/导入、历史补全与实时设置：

- 左栏 200px：`时间线` / `会话` / `文件` 切换、近 30 天柱状条（`stats.days`）、会话切换（`本会话` 默认 / `全部会话` / 最近会话，`sessions` 路由带记录数）。`本会话` 取视图的 `sessionId` 属性，属性缺失时回退到 `useSession` 快照的 id；再拿不到就不显示这一项。
- 主区头部：记录/文件总数、7/30/90 天范围、搜索（200ms 防抖）、`筛选` 弹层（按 kind 计数多选 + 项目 + 清除）、`预览` 注入、`合并重复`；`chromaMode: 'embedded'` 时最右多一个语义按钮（`启用语义` → `准备语义中…` → 就绪后变 `语义就绪` 标记，失败变 `重试语义`，`http` / `off` 不显示），状态来自 `runtime_status`、动作走 `runtime_prepare`。再往右是「⚙ 设置」弹层：快速操作（导出 `dsh-mem-export.json` / 导入 JSON / 补全历史）与插件配置（`recall` / `redact` / `observer` / `semanticInject` 开关，`captureMode` / `chromaMode` 下拉，`recallLimit` 与回溯天数，`http` 显示 Chroma 地址、`embedded` 显示镜像前缀），`保存设置` 走 `settings_save` 写盘并立即生效。
- 会话视图：按 `sessionId` 聚合成卡片（最新标题、`N 条记录 · M 个文件`、主 kind 色点、hover 露出的「打开原会话 →」），按天分组。
- 时间线视图：按天分组 + 左列时间 + `kind · N 条记录`。
- 文件视图：按归一化路径聚合写入/读取次数（`写 W · 读 R`）、最后时间、最近关联记录标题；随范围 / 搜索 / `筛选` / 会话切换联动（请求带 `dateStart`、`kind`、`sessionId`，一次 100 条）；「筛选记录」把路径填入搜索框并切回会话列表，点击卡片可打开最近关联记录的详情抽屉。
- 详情抽屉 360px / 300ms 滑入：正文三行折叠、`facts`（要点列表）、文件、可折叠的 `reads`、可折叠的命令与同会话前后记录、编辑、两步删除、`打开原会话 →`、复制 id；`Esc` 关闭。同会话记录的 `打开原会话 →` 用 `openView('trajectory' | 'chat', turn)` 跳到对应轮次，跨会话记录则把列表范围切到该会话并选中最新行。
- 状态：行 default/hover/selected、空态、无匹配、Host 不可用错误条（保留上次结果 + 重试）；键盘 `↑↓` / `Enter` / `Esc` / `/`。
- 输入框：进入本视图时接管 `conversation.composer` chain 槽为空渲染，离开即释放；别的视图的输入框不受影响。

颜色只用 `--dsw-alias-*` 主题令牌，不写字面色值。

设计稿与渲染：`docs/design/memory-ui.fig`、`board.png`、`frame-a..d.png`、`memory-ui.html`。A–D 帧仍是布局基准；抽屉后来补了 `facts` 与可折叠 `reads`，工具栏把导出 / 导入 / 补全历史与实时配置收进「⚙ 设置」弹层，这两处是设计稿之后的增量，`.fig` 尚未重画。设计稿中的「文件」视图已通过 `/dsh-mem` `files` 接口实现，但针对单文件的系统级「在文件中显示」动作仍未接入宿主文件定位接口。

### UI 设计稿

设计稿直接画在 OpenPencil 里（文档 `tab-2`），2×2 平铺、帧间距 160/120，OpenPencil lint 全部 0 error / 0 warning；渲染图在 `docs/design/`：

| 帧 | 内容 | 节点 |
| --- | --- | --- |
| A | 会话视图（列表，重点是最近一次） | `403975105:5` |
| B | 选中详情（抽屉，重点是这条记录的结论） | `403975105:2023` |
| C | 时间线（重点是今天） | `403975105:2234` |
| D | 状态与交互（行三态、按钮、筛选、空/错、流程、键盘、动效、规格） | `403975105:5121` |

信息架构按「一屏只回答一个问题」拆：

| 层 | 显示 | 隐藏 | 折叠 |
| --- | --- | --- | --- |
| 会话 | 意图、时间、`5 条记录 · 2 个文件`、主 kind 色点、今日分组 | 命令、facts 全文、逐类计数、记录 id | 命令、前后记录、筛选面板 |
| 详情 | 标题、三行正文、文件、一个主操作 | 全部命令、完整 facts、来源坐标 | 「命令 3 条 ›」「前后记录 2 条 ›」 |
| 时间线 | 日期分组、时间列、标题、kind 色点 | 文件数、命令数 | 点开进入详情抽屉 |

交互约定（D 帧）：行 hover 露出「打开原会话 ›」、选中描边 + 抽屉滑入 300ms；`↑↓` 移动、`Enter` 打开、`Esc` 关闭、`/` 聚焦搜索；搜索 200ms 防抖；筛选多选即时生效，`筛选 N` 显示生效数；Host 不可用时列表顶部一条错误条 + 重试，不清空上次结果。

## 用到的 DSH 机制

- `session/event`：采集入口（含 `session/end` 触发观察者尾随冲刷）。
- `ctx.systemPrompt.section` / `ctx.systemPrompt.context`：静态说明 + 动态价值加权召回。
- `ctx.tools.register`：十一个 `mem_*` 工具。
- `ctx.sessionQuery`：回填时重放持久会话。
- `ctx.llm` + `ctx.agentDefaultModel`：观察者的带防抖模型调用（默认关闭）。
- `ctx.skills.register`：`mem-search` 技能。
- `ctx.webServer.register({ kind: 'prefix', path: '/dsh-mem' })`：Host 视图 RPC 接口，方法 `records` / `detail` / `stats` / `sessions` / `delete` / `update` / `preview` / `duplicates` / `merge` / `backfill` / `files` / `export` / `import` / `runtime_status` / `runtime_prepare` / `settings_get` / `settings_save`；缺 `ctx.connection`（或 `requestRejection`）时 fail-closed 回 `403`，请求体超过 16 MiB 回 `413`，未知方法回 `404` + JSON 错误封套。`runtime_prepare` 只在 `mode === 'embedded'` 时工作（`http` / `off` 回错误），成功后按 100 条一批 upsert 已有观测并返回 `backfilled`；`runtime_status` 在没接后端时回 `{ mode: 'off', state: 'unprepared' }`；`settings_save` 只接受对象 patch，经 `settingsManager.update` 归一化、落盘后才返回新值。
- `ctx.subprocess`（可选服务，经 `ctx.get('subprocess')` 取）：`embedded` 后端用它起并持有 Python 桥，转发 `HF_ENDPOINT` / `DSH_MEM_MODELS_DIR` / `DSH_MEM_CHROMA_CACHE_DIR`；缺这个服务时只 warn 一次，语义检索保持关闭。
- `ctx.connection.requestRejection`：Host / Origin 围栏。
- `ctx.connection.rpc.call('/dsh-mem', method, payload)`：浏览器侧调用。
- `ctx.slots.register` / `ctx.locale`：视图注册与文案。

## v1 边界

明确不做：关系图、历史全量自动重建、团队实时共享、通用 NLP PII 脱敏。自动脱敏仅覆盖高置信密钥模式；语义检索只在 `http`（外部 Chroma）或 `embedded`（运行时已准备）时可用，CI 目前只产出 `win32-x64` / `darwin-arm64` / `linux-x64` 三份运行时，其它平台用 `pythonPath` 直通本机解释器。

## 风险与限制

- SQLite 是单文件 + WAL，第二个进程同时写会退化为一方失败；本插件假定同一进程独占。
- FTS5 trigram 对 2 字符查询无能（退回 `LIKE` 全表扫），记录量很大时会慢。
- Chroma 适配器验证过「不可用时安静退化」与元数据/越界过滤逻辑，但尚未对着真实外部 Chroma 服务端做端到端集成测试；Chroma JS 客户端默认依赖服务端或本地嵌入配置，服务端未配嵌入函数时语义召回会返回空。
- 嵌入式运行时只到「线路级」验证：`tests/smoke.mjs` 用本地构造的 ustar `tar.gz` + stub `fetch` 覆盖下载/`sha256`/流式解包/PAX 与 GNU 长名/路径逃逸拒绝/锁复用/`pythonPath` 直通、镜像优先且 503 回退直连、归档有无 `chroma-cache/` 两种 `chromaCacheDir`，用 mock `subprocess` 覆盖 ndjson 请求、`where`、`distance → score`、`ping` 失败/无应答时 `available()` 为 false、`ping { warm: true }` 失败时 `prepare()` 为 false、空闲回收与 `close`；**CI 预打包的真实 Python + `chromadb` 尚未在本仓库自检里真正跑过**，首次真机准备仍可能卡在解释器缺陷或模型下载上。运行时占几十 MB 磁盘与一次下载流量；无网络时准备失败但关键词检索不受影响。
- 设置热切换有覆盖：`settings.json` 原子写/坏 JSON 兜底、越界值钳位、`redact` / `recall` / `captureMode` / `chromaMode` 的实时生效都在自检里跑过；`semanticInject` 用 mock 桥验证「提问预取 → 下一轮注入命中」，未对真实嵌入模型做端到端语义质量评估。
- 召回依赖 assembly 提供 agent：取不到 agent 会话时注入不生效，只留一条 warn。
- 摘要没有模型参与：四段内容只是对已有记录的规则折叠，读起来会偏干；质量要靠可选观察者，而不是把规则写复杂。
- 去重分两层：Tier-0（归一化标题 + 标识符一致）自动合并；Tier-1（IDF 余弦 ≥0.80 且无 IDF 否决）只列成待审候选，不静默合并——冷启动期（项目 <10 条）Tier-1 关闭。
- 观察者会花真钱：每个会话 60s 冷却窗口最多一次（冷却期内尾随防抖合并、会话结束时冲刷）、输出 ≤400 字符，默认关闭。
- 回填按会话重放，事件多时是 O(事件数) 的同步 SQL；一次最多 200 个会话，且只回填没有摘要行的会话。
- 派生缓存：`memory.db` 可随时删除重建，只丢历史索引，不影响会话日志本身；也可通过 `mem_export` / `mem_import` 或视图按钮迁移。
