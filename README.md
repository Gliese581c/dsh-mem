# dsh-mem

DeepSeek Harness 记忆插件：把本 profile 的会话日志折叠成可检索的记忆条目，注入到新会话开头，并在对话视图里用一个「记忆」标签页浏览。

## 目录

```
dsh-mem/
├── src/                          TypeScript 源码，按业务分目录
│   ├── plugin.ts                 入口：apply()，把各模块装起来
│   ├── memory/                   记忆本体
│   │   ├── store.ts              存储与检索：node:sqlite + FTS5 trigram + 导出/导入
│   │   ├── tools.ts              十一个记忆工具（检索链 + 修正 + 合并 + 回填 + 导出/导入）
│   │   ├── dedup.ts              Tier-0 / Tier-1 标题去重与 IDF 否决
│   │   ├── api.ts                /dsh-mem 视图 RPC 路由（读写、文件统计、导出/导入、运行时）
│   │   ├── contract.ts           视图契约：路由与视图共用的唯一类型来源
│   │   ├── types.ts              记忆域类型（记录、检索请求、存储接口）
│   │   ├── semantic-index.ts     可选：外部 Chroma（HTTP）语义检索适配器
│   │   ├── runtime.ts            嵌入式运行时：定位 / 下载 / sha256 校验 / 解包 / runtime.lock.json
│   │   └── embedded-chroma.ts    嵌入式适配器：ctx.subprocess 起 Python 桥 + stdio JSON-lines + 空闲回收
│   ├── ui/                       浏览器侧
│   │   └── view.ts               「记忆」标签：时间线 / 会话 / 文件 / 详情抽屉 / 筛选 / 导出导入
│   ├── session/                  会话侧
│   │   ├── capture.ts            采集：session/event → 记录、提问、待办（支持 normal / chill）
│   │   ├── summary.ts            规则折叠出四段式会话摘要
│   │   ├── observer.ts           可选：尾随防抖的模型调用写召回叙述
│   │   ├── backfill.ts           历史回填：重放旧会话日志
│   │   └── recall.ts             召回：价值加权排序 + token 估算，注入新会话开头
│   ├── skill/
│   │   └── mem-search.ts         随包登记的 mem-search 技能
│   ├── dsh/
│   │   └── types.ts              DSH 接口面类型（ctx / tool / skill）
│   ├── shared/
│   │   ├── text.ts               文本、自动脱敏、路径、会话坐标小工具
│   │   └── limits.ts             跨模块的文本预算
│   └── globals.d.ts              window 模块加载器 / chromadb 声明
├── dist/                         构建产物（插件实际加载这里）
├── docs/
│   ├── DETAIL.md                 插件详情页正文（功能 / 用法 / 配置 / 限制）
│   └── design/
│       ├── DESIGN.md             设计决策与对照 claude-mem 的取舍
│       ├── frame-a..d.png        三屏 + 状态与交互的渲染图
│       └── board.png             2×2 整板
├── locale/                       Plugins 页显示用的标题与描述（en / zh）
├── tests/smoke.mjs               断言式自检：假 ctx 驱动真实插件
├── python/
│   ├── chroma_bridge.py          Python 侧桥：stdin/stdout 单行 JSON 协议
│   └── requirements.txt          Python 依赖（chromadb）
├── scripts/
│   └── build-runtime.mjs         打包各平台自包含 Python + Chroma 运行时，合并 manifest
├── .github/workflows/
│   └── release-runtime.yml       tag dsh-mem-v* → 构建各平台运行时 → 发布 runtime-manifest.json
├── assets/icon.svg               图标
├── cordis.patch.yml              插件行与配置
├── AGENTS.md                     项目规范
└── package.json                  bundle 清单（main → dist/plugin.js）
```

## 能力概览

- **11 个工具**：三层检索链（`mem_search` / `mem_timeline` / `mem_get_observations`）、主动记录与读取（`mem_save` / `mem_context`）、修正与整理（`mem_update` / `mem_delete` / `mem_merge` / `mem_backfill`）及可移植包导入导出（`mem_export` / `mem_import`）。
- **自动脱敏与隐私剥离**：默认剥离 `<private>…</private>` 与 `<system-reminder>…</system-reminder>`，并将高置信密钥（OpenAI / Anthropic / GitHub / GitLab / AWS / Google / Slack / JWT / PEM 私钥 / Bearer token / 密钥赋值）替换为 `<redacted type='...'/>`，不误伤本地文件路径。
- **可调采集与加权召回**：支持 `captureMode: 'chill'` 过滤无意图单读轮次；召回块按类型权重、`agent` 来源加成与 7 天时间半衰期排序，每行附 `(~N tok)` 估算，总长不超过 1200 字符。
- **「记忆」标签页**：提供「时间线 / 会话 / 文件」三视图（文件视图随范围、筛选与会话切换联动）、近 30 天柱状条、预览注入、重复合并与 JSON 导出/导入（单包上限 16 MiB）。
- **可选嵌入式语义检索**：`chromaMode: 'embedded'` 时用 CI 预打包的自包含 Python + `chromadb` 运行时，通过 `ctx.subprocess` 走 stdio JSON-lines 桥接，不要求另装 Python 或常驻 Chroma 服务。

## 安装与运行时

插件本体零构建、装上即用：`package.json` 的 `main` 直接指向随包发布的 `dist/plugin.js`，安装过程不跑编译脚本。只有改源码时才需要 `npm run build`。

嵌入式 Python / Chroma 运行时**不在安装时编译**，而是由 CI 按 tag `dsh-mem-v*` 用 `scripts/build-runtime.mjs` 打包成各平台（`win32-x64` / `darwin-arm64` / `linux-x64`）的自包含 `dsh-mem-v<x.x.x>-<platform>-<arch>.tar.gz`，连同 `runtime-manifest.json` 一起发到 GitHub Releases。插件在 `chromaMode: 'embedded'` 且用户点「启用语义」（或调用 `runtime_prepare`）时才按需拉取：清单 → 下载 → sha256 校验 → 解包到 `$DSH_HOME/dsh-mem/runtime` → 写 `runtime.lock.json`；之后直接复用锁文件，不再联网。`pythonPath` 可直通本机已有的解释器跳过下载。

## 配置（`cordis.patch.yml`）

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `recall` | `true` | 是否在每轮注入动态召回 |
| `route` | `true` | 是否注册 `/dsh-mem` 路由 |
| `maxRecords` | `5000` | 保留记录上限，超出从最旧开始删 |
| `redact` | `true` | 写入前自动脱敏高置信密钥/token/PEM 私钥 |
| `captureMode` | `normal` | `normal` 全量落库；`chill` 跳过无意图且读目标 ≤1 的纯只读轮次 |
| `recallLimit` | `3` | 注入的精选记录条数（1–10） |
| `recallRecencyDays` | 未设置 | 可选。限制召回候选的最近天数；省略或 0 表示不限 |
| `observer` | `false` | 是否让观察者用带 60s 尾随防抖的模型调用写召回叙述 |
| `chromaUrl` | `''` | `chromaMode: 'http'` 时填运行中的 Chroma 地址；留空即纯关键词 |
| `chromaCollection` | `dsh-mem` | Chroma 集合名 |
| `chromaMode` | 未设置 | 语义后端：`off` 关闭；`http` 连 `chromaUrl`；`embedded` 用按需下载的本地运行时。省略时按 `chromaUrl` 是否为空推断 |
| `runtimeManifestUrl` | 本仓库 release 的最新 `runtime-manifest.json` | 可选。`embedded` 模式下载运行时的清单地址；相对 `url` 按它解析 |
| `pythonPath` | 未设置 | 可选。直通一个已有的 Python 解释器，跳过下载（桥仍用包内 `python/chroma_bridge.py`） |
| `hfEndpoint` | 未设置 | 可选。Hugging Face 镜像地址，作为 `HF_ENDPOINT` 转给 Python 桥 |
| `chromaIdleTimeoutMs` | `300000` | 嵌入式桥空闲多久后回收（0 表示不回收）；下次请求自动重启 |

## 构建与自检

```sh
npm run build     # tsc → dist/
npm test          # 构建 + 跑自检
```

## 数据

`$DSH_HOME/dsh-mem/memory.db`（SQLite，WAL）。可删除，下一轮起重建。旧版 `memory.json` 会在首次启动时导入并改名为 `memory.json.migrated`。

同一目录下还有嵌入式运行时的产物：`runtime/`（Python + `chromadb` + `chroma_bridge.py`）、`chroma/`（向量库）、`models/`（嵌入模型缓存）、`runtime.lock.json`（版本、路径与 sha256）。这几个都可以删，下次准备时重新拉取。
