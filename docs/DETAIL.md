# dsh-mem 使用说明

## 这个插件做什么

监听 DSH 的会话事件，把每一轮工作折叠成一条记忆记录写入本地 SQLite；新会话开始时把高价值相关记录注入系统提示，让智能体不必让你重新解释上下文。默认不调用额外模型，索引可以随时删除重建或通过 JSON 包导出迁移。

## 十一个工具

- `mem_search`：第一层，返回紧凑索引行（id、kind、标题、时间、项目、文件数）。支持 `query` / `limit` / `offset` / `project` / `type`（`observations`、`sessions` 或 `prompts`）/ `obsType` / `dateStart` / `dateEnd` / `orderBy`（`date_desc`、`date_asc` 或 `relevance`，配置 Chroma 后启用语义+关键词 RRF 融合排序）。
- `mem_timeline`：第二层，给一个 `anchor` id（或 `query`），返回同项目里前后各 N 条。
- `mem_get_observations`：第三层，按 `ids` 批量取全文。
- `mem_save`：智能体主动写一条 decision 或结论。标题只差标点/大小写时会更新原记录；措辞相近时会提示「与 #id 近似，去记忆视图确认」，不会自动合并。
- `mem_context`：按需重读当前会话本应拿到的注入块（含每条 `(~N tok)` 估算）。
- `mem_delete`：按 `ids` 删除记错的、重复的或过时的记录（同步从 Chroma 移除）。
- `mem_update`：改一条记录的标题或正文（同步更新 Chroma）。
- `mem_merge`：把重复记录并进一条（保留一个 id，其余删除）。
- `mem_backfill`：把插件安装之前的历史会话补进索引（有界、最新优先，`limit` 默认 50）。
- `mem_export`：导出 `observations`、`sessions`、`summaries`、`prompts` 为可移植的 version-1 JSON 包，支持按 `project` 或 `query` 过滤。
- `mem_import`：导入 `mem_export` 导出的 version-1 JSON 包（支持对象或 JSON 字符串），校验结构并自动跳过重复记录。

随包还注册了 `mem-search` 技能，说明这三层流程该什么时候用。

## 「记忆」标签页

对话视图里的「记忆」标签：

- **左栏三视图**：支持切换 `时间线` / `会话` / `文件`；近 30 天柱状条展示每日记录量；会话切换器提供 `本会话`（默认）/ `全部会话` / 最近会话。
- **「文件」视图**：聚合当前项目或全局记录中的文件路径（`src\foo.ts` / `src/foo.ts` / `./src/foo.ts` 归一为同一条），统计写次数与读次数、最后更新时间及最近一条关联记录；跟随工具栏的范围、搜索、`筛选` 与会话切换联动，点击「筛选记录」把该路径填进搜索框并切回会话列表，点击卡片打开最近关联记录的详情抽屉。
- **主区与工具栏**：记录/文件总数、7/30/90 天范围、搜索（200ms 防抖）、`筛选` 弹层（按 kind 计数多选 + 项目 + 清除）、`预览` 注入，以及在存在重复记录时一键 `合并重复`。工具栏最右的「⚙ 设置」把导出（下载 `dsh-mem-export.json`）、导入（选择 JSON 文件导入并去重）、补全历史与实时配置收进同一个弹层。
- **「⚙ 设置」面板**：上半是快速操作（`导出 JSON` / `导入 JSON` / `补全历史`），下半是插件配置：`recall` / `redact` / `observer` / `semanticInject` 开关，`captureMode`（normal / chill）与 `chromaMode`（off / http / embedded）下拉，`recallLimit`（1–10）与回溯天数（0 = 不限）数字输入；`chromaMode: 'http'` 时显示 Chroma 地址，`embedded` 时显示 GitHub 镜像前缀。`保存设置` 写 `$DSH_HOME/dsh-mem/settings.json` 并立即生效：召回、脱敏、采集模式、语义预取直接改内存值，切换 `chromaMode` / `chromaUrl` / `runtimeMirror` 会串行重建后端并关闭旧的嵌入式桥。Host 未挂载设置接口时面板显示不可用，快速操作仍然可用。
- **「启用语义」按钮**：只在 `chromaMode: 'embedded'` 时出现，位于工具栏右侧（`⚙ 设置` 之前）。点击后进入 `准备语义中…`（下载 / 校验 / 解包运行时，期间禁用），准备完成会提示 `已同步 N 条语义索引` 并把已有观测批量补进向量库，按钮变成 `语义就绪` 标记；失败时按钮变 `重试语义`，悬停可看错误原因。`http` / `off` 模式下不显示这个按钮。
- **详情抽屉**：展示标题、正文、`facts`（要点）、写入文件（`files`）、可折叠的 `reads`、可折叠的命令（`cmds`）、同会话前后记录，以及第 N 轮；不显示 `sessionId` 原值。底部可编辑、两步确认删除、`打开原会话 →` 或复制 id。点 `打开原会话 →` 时，同会话记录直接跳到该轮的轨迹（`turn > 0`）或聊天，跨会话记录则把列表范围切到该会话并选中它。这个标签里不显示输入框。

## 配置

| 键 | 作用 |
| --- | --- |
| `recall` | 是否在每轮注入动态召回，默认开 |
| `route` | 是否注册 `/dsh-mem` 视图路由，默认开 |
| `maxRecords` | 保留记录上限，默认 5000，超出从最旧开始删 |
| `redact` | 是否在写入前自动脱敏高置信密钥/token/PEM 私钥为 `<redacted type='...'/>`，默认开 |
| `captureMode` | 采集模式：`normal`（默认）保留所有有效轮次；`chill` 丢弃无用户意图或仅读 ≤1 个目标的纯只读轮次 |
| `recallLimit` | 新会话开头注入的记录条数上限（1–10），默认 3 |
| `recallRecencyDays` | 可选。只从最近 N 天内的候选中排序；不填或 0 表示不限制时间窗 |
| `observer` | 是否让观察者用一次模型调用写召回叙述，默认关；开启后 60 秒冷却窗口内采用尾随防抖并在会话结束时冲刷 |
| `semanticInject` | 每轮语义注入，默认关。开启且语义后端可用时，收到用户提问先异步检索最多 3 条命中，下一次注入把它们合入召回块 |
| `chromaUrl` | `chromaMode: 'http'` 时填一个运行中的 Chroma 地址（如 `http://127.0.0.1:8000`）才启用语义检索；留空即纯关键词 |
| `chromaCollection` | Chroma 集合名，默认 `dsh-mem` |
| `chromaMode` | 语义后端：`off` 关闭 / `http` 连 `chromaUrl` / `embedded` 用按需下载的本地 Python + Chroma 运行时。省略时按 `chromaUrl` 是否为空推断（有 URL 即 `http`，否则 `off`） |
| `runtimeManifestUrl` | 可选。`embedded` 模式的运行时清单地址，默认本仓库 release 的最新 `runtime-manifest.json` |
| `pythonPath` | 可选。直通本机已有的 Python 解释器，跳过运行时下载；此时仍需 `chroma_bridge.py`（包内 `python/chroma_bridge.py`） |
| `runtimeMirror` | 可选。GitHub release 代理前缀（或含 `{url}` 的模板）；清单与归档先试镜像，失败或非 2xx 再回退直连 GitHub |
| `chromaIdleTimeoutMs` | 嵌入式桥的空闲回收时间，默认 `300000`（5 分钟）；0 表示不回收，下次请求会自动重启 |

视图「⚙ 设置」保存的值写到 `$DSH_HOME/dsh-mem/settings.json`，启动时覆盖上表同名项（上表仍是首次安装的默认值）。文件缺失、坏 JSON 或字段类型不对时只忽略对应覆盖项，不会阻塞插件加载；写入用 `settings.json.tmp` + rename 原子替换。

## 限制

- 默认只索引本 profile、插件安装之后产生的轮次；安装前的历史需要主动 `mem_backfill`。
- 检索用 SQLite FTS5 trigram：中文与英文都能子串命中，但 2 个字以内的查询会退回 `LIKE` 扫描。
- 语义检索是可选项：`chromaMode` 为 `off`（或没配 `chromaUrl`）时就是纯关键词；`http` 模式下服务端没配嵌入函数时，语义召回会安静返回空。`rankedPage` 会二次过滤跨项目/越界语义命中，确保不越权返回。
- 嵌入式运行时（`chromaMode: 'embedded'`）不在安装时编译，由 CI 预打包成 `win32-x64` / `darwin-arm64` / `linux-x64` 三份 `tar.gz`；首次准备要下载几十 MB，边下边流式解包（不把整包读进内存）到 `$DSH_HOME/dsh-mem`，期间按钮显示 `准备语义中…`。配置 `runtimeMirror` 时 GitHub 的清单与归档先走镜像，非 2xx（如 503）再回退直连 GitHub。下载、`sha256` 校验或解包任一失败都会停在 `error` 状态（不写 `runtime.lock.json`、清掉临时文件），语义检索退回关键词，其余功能不受影响；无网络环境建议改用 `pythonPath` 直通本地解释器。
- `embedded` 后端的默认向量模型由 CI 预烘焙：归档内有 `chroma-cache/all-MiniLM-L6-v2/` 时它就是 `chromaCacheDir`（经 `DSH_MEM_CHROMA_CACHE_DIR` 传给桥），没有则退回 `$DSH_HOME/dsh-mem/models`（`DSH_MEM_MODELS_DIR`）。`prepare` 在校验运行时后会发 `ping { warm: true }` 真正导入 `chromadb` 并加载默认嵌入模型（超时 180 秒），失败即返回 `false`；`available()` 也发真实 `ping`，子进程存在但无法应答就算不可用。首次检索的冷启动超时 45 秒，之后热请求 8 秒。桥空闲超过 `chromaIdleTimeoutMs` 会被回收，下次请求自动重启；没有 `ctx.subprocess` 服务时只 warn 一次并保持关键词检索。
- 自动脱敏只覆盖高置信模式（常见云/API 密钥、JWT、PEM 私钥、Bearer token、显式密钥赋值），不是通用 PII 识别；`<private>…</private>` 会被替换成 `[private]`。
- 召回注入上限为 1200 字符；当条目较长时可能会少于 `recallLimit`。
- 「文件」视图：store 扫描最近 2000 条记录，默认返回前 50 个路径（上限 200），视图一次请求 100 条；导入只接受 `version: 1` 且含 `observations` 数组的对象包（数组或其它版本直接拒绝），单个请求体上限 16 MiB，超过回 `413`。`mem_import` / 视图 `import` 成功后把新行 upsert 进 Chroma；`mem_merge` / 视图 `merge` 只在确实删掉行时才 remove 被并条目并 upsert 保留项；`mem_backfill` 同步 upsert 新行。

## 数据位置

`$DSH_HOME/dsh-mem/memory.db`（SQLite，WAL；`DSH_HOME` 缺省为 `~/.dsh`）。可直接删除，插件会重建空索引。旧版 0.1.0 的 `memory.json` 会在首次启动时导入，然后改名为 `memory.json.migrated`。同目录的 `settings.json` 保存视图「⚙ 设置」的覆盖值，可删除以回到 `cordis.patch.yml` 的配置。
