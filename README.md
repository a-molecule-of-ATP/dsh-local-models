# dsh-local-models

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

在 DSH（DeepSeek Harness）里托管本地 GGUF 模型的插件仓库：
管理 `llama.cpp` 引擎与模型库、启停 `llama-server` 进程，并通过 OpenAI 兼容适配器把本地模型接入 DSH 对话。

> **当前状态（2026-12-30）：`dsh-local-models` 一个包通过 `cordis:group` 提供 `local-models`（运行时+面板）、`local-profile`（精简层）与 `local-tune`（调优工具）三个可独立启停的组件；原独立包 `dsh-local-profile` 与 `dsh-local-tune` 均已并入本包并删除。`local-tune` 提供 7 个按用途拆分的 Agent 工具（`local_model_status` / `local_model_diagnose` / `local_model_logs` / `local_model_history` / `local_model_tune` / `local_model_search` / `local_model_eval`），通过 `localModelsTuner` Cordis 服务调用本包后端。`npm run verify` 38/38 测试文件（377 例）通过。**
> 历史契约见 [`docs/archive/CONTRACT-phase1.md`](docs/archive/CONTRACT-phase1.md)，阶段报告见 [`docs/archive/phase1-report.md`](docs/archive/phase1-report.md)（均已归档）；
> 新版界面的视觉基准见 [`docs/ui-preview-horizontal.html`](docs/ui-preview-horizontal.html)（2026-12-29 同步：显存预算四段条、一键实测/推荐最大、上下文档位滑轨与运行中实测使用条示例）；
> 全部文档的职责边界、阅读顺序与同步约定见 [`docs/README.md`](docs/README.md)（文档索引）。

**目录**

- [快速开始](#快速开始)
- [单包三组件](#单包三组件)
- [仓库结构](#仓库结构)
- [当前能力](#当前能力)
- [安装 / 开发步骤](#安装--开发步骤)
- [vendored 依赖（需要提交）](#vendored-依赖需要提交)
- [当前限制](#当前限制)
- [贡献](#贡献)
- [许可证](#许可证)
- [文档索引](docs/README.md)

## 快速开始

![三步上手 dsh-local-models](docs/assets/quick-start.svg)

1. **链接插件包**：`node scripts/link-dev.mjs --apply` → 在 profile 目录执行 `pnpm install` → 重启 DSH。
2. **配置引擎与模型**：插件页「本地模型」→「引擎」页填写 `llama-server` 路径或使用托管下载；「模型」页编辑现有模型，或使用导入向导导入本机 GGUF / Ollama。
3. **启动并对话**：在「模型」页核对上下文与显存预算并点「启动」；需要限制模型可用能力时切到「工具权限」保存白名单；在对话中选择「本地模型（llama.cpp）」下的模型发消息。

> 首次开发可再执行 `node scripts/seed-dev-state.mjs --apply` 生成示例配置；完整步骤见「安装 / 开发步骤」，架构与请求链路见 [docs/README.md](docs/README.md)。

## 单包三组件

`dsh-local-models` 一个 npm 包通过 `cordis.patch.yml` 的 `cordis:group` 行提供三个组件（插件卡「包含的组件」显示 3 项，可各自启停）：

| 组件 | 行 id | 模块入口 | 作用 |
|---|---|---|---|
| 运行时 | `local-models` | `dsh-local-models`（`lib/index.js`） | 注册 `llm` 适配器 `local-native`、`llama-server` 进程管理、模型库配置、HTTP bridge，以及插件页的「本地模型」标签页 |
| 精简层 | `local-profile` | `dsh-local-models/profile`（`lib/profile/index.js`） | 按模型裁剪本地模型的工具集与系统提示词说明段、屏蔽 `skill-catalog` 与工作区指令注入、采集 `catalog.json` |
| 调优工具 | `local-tune` | `dsh-local-models/tune`（`lib/tune/index.js`） | 通过 `inject: ['tools', 'localModelsTuner']` 注入本包提供的 Cordis 服务，按用途注册 7 个 Agent 工具 |

> 2026-12-28 起原先独立的 `dsh-local-profile` 包并入本包（`exports["./profile"]` 子路径入口）；2026-12-30 起原先独立的 `dsh-local-tune` 包并入本包（`exports["./tune"]` 子路径入口）。两个旧包均不再单独安装。

**组件展示元信息（图标与中英文文案）**：三个组件共用一张插件卡，但 DSH 对子路径组件不会回退读取包根 `package.json`，因此每个子路径组件都独立导出图标与 locale：

- 图标（本仓库自绘 SVG，不复制任何第三方图标）：`./icon` → `icon.svg`（模型面板）、`./profile/icon` → `lib/profile/icon.svg`（漏斗 = 精简）、`./tune/icon` → `lib/tune/icon.svg`（滑杆 = 调优）。
- 文案：包根 `locale/zh.json` / `locale/en.json`；组件行读取 `locale/profile/{zh,en}.json` 与 `locale/tune/{zh,en}.json`，分别经 `exports["./profile/locale/*.json"]`、`exports["./tune/locale/*.json"]` 暴露。

![单包三组件架构](docs/assets/architecture.svg)

**调优工具组件 `local-tune`**：
注入本包提供的 Cordis 服务并按用途注册 7 个 Agent 工具：
`local_model_status`（模型/参数/预算总览）、`local_model_diagnose`（诊断信号/最近运行/日志尾部）、`local_model_logs`（过滤日志与 OOM 探测）、`local_model_history`（运行性能历史）、`local_model_tune`（预设对比、自定义 `params` 预览/应用与 `start:true` 试启动）、`local_model_search`（ModelScope/HuggingFace 在线搜索）、`local_model_eval`（自动调参评测）；预设 `low-vram` / `balanced` / `long-context` 仅作起点与对比。
本包 `lib/tuner.js` 负责预设与自定义参数校验、预算重算，`manager.tuneDiagnose/tuneLogs/tuneHistory` 汇总诊断信号与日志/历史、`tuneList/tunePreview/tuneApply` 提供调优接口；
三个组件同包发布、各自启停；`local-models` 运行时组件未启用时，`local-tune` 因注入缺失不会激活注册悬空工具。

## 仓库结构

```text
dsh-local-models/
├─ packages/
│  ├─ dsh-local-models/            本地模型插件包（bundle：运行时 + 精简层 + 调优工具三个组件）
│  │  ├─ lib/                      host 端：index.js（运行时装配 + 提供 localModelsTuner 服务）/ adapter.js（local-native）/ supervisor.js（进程）/
│  │  │                            bridge.js（HTTP 路由）/ store.js（配置读写与校验）/ config.js（schemastery Config）/
│  │  │                            gguf.js（门面：GGUF 解析 gguf-parse.js / 显存预算 vram-budget.js / 日志解析 server-log.js）/
│  │  │                            gpu.js（跨平台 GPU/显存探测）/ whitelist.js（白名单默认值与校验）/ tool-dictionary.js（静态来源与中文词典）/
│  │  │                            catalog.js（读取运行时清单并注解）/ logrotate.js（日志轮转）/
│  │  │                            context-probe.js（一键实测选档与二分收敛）/ probe-manager.js（逐档真机起停 job 控制器）/
│  │  │                            probe-results.js（实测显存曲线拟合与预测，落盘 probe-results.json）/
│  │  │                            run-history.js（运行性能历史：启动参数/请求聚合/显存峰值，落盘 run-history.json）/
│  │  │                            tuner.js（预设定义 + 自定义 params 校验、预算重算；manager 提供 tuneDiagnose/tuneLogs/tuneHistory/tuneList/tunePreview/tuneApply/tuneEvaluate）/ tune-eval.js（评测候选聚合与排序）/
│  │  │                            model-inspect.js（GGUF 检视：根目录/分片/mmproj 探测）/ model-import.js（Ollama 清单扫描、硬链接/复制、入库与移入模型库）/
│  │  │                            model-search.js（ModelScope/HuggingFace 在线搜索与文件列表解析）/
│  │  │                            model-library.js（模型库门面、目录管理、磁盘占用盘点/孤儿清理）/ engine-*.js（引擎托管下载安装）
│  │  ├─ lib/profile/              精简层组件（`exports["./profile"]`）：index.js（apply 装配、工具集/说明段白名单与消息过滤）/
│  │  │                            collector.js（采集、映射、默认配置与白名单选择）/ owner-discovery.js（发现工具归属与插件图标，缓存 owner-cache.json）/ icon.svg
│  │  ├─ lib/tune/                 调优工具组件（`exports["./tune"]`）：index.js（7 个工具 schema、转发 localModelsTuner、中文渲染）/ icon.svg
│  │  ├─ presets/                  精简层参考模板（profiles.default.yml + prompts/）
│  │  ├─ client.js                 浏览器端「本地模型」标签页（**生成产物**，源在仓库根 client-src/dsh-local-models/）
│  │  ├─ client.dev.html           旧静态预览壳（已改为迁移提示页，指向 docs/ui-preview-horizontal.html）
│  │  ├─ icon.svg                  插件卡 / local-models 组件图标（64×64，自绘 SVG）
│  │  ├─ locale/                   包根 zh.json / en.json，以及子组件 locale/profile/*.json、locale/tune/*.json
│  │  ├─ test/                     verify.mjs + *.test.mjs（运行时 + 精简层 + 调优工具全部测试；假 llama-server，不碰真实模型/端口/profile）
│  │  ├─ node_modules/             vendored 依赖（@deepseek-ai/*、sharp 及 @img/* 等，需提交，见下文）
│  │  ├─ cordis.patch.yml          `cordis:group` 聚合 local-models、local-profile 与 local-tune 三个组件
│  │  └─ README.md                 插件说明（设置页、精简层、调优工具、bridge 路由、配置字段、启动参数、排障）
├─ client-src/dsh-local-models/    前端源码（按职责拆分的片段，manifest.json 定序；不进 npm 包）
├─ scripts/
│  ├─ build-client.mjs             按 manifest 把 client-src 拼成 client.js（--check / --watch）
│  ├─ link-dev.mjs                 把插件包以 link: 形式登记到 DSH 桌面 profile（默认 dry-run）
│  ├─ seed-dev-state.mjs           生成开发用 ~/.dsh/local-models/config.json（默认 dry-run）
│  ├─ audit-catalog.mjs            按面板同款标注逻辑列出 catalog 中仍未归类的工具
│  └─ release.mjs                  verify + 打包 tgz 到 dist/ 并校验内容（默认 dry-run）
├─ dist/                           发布产物（*.tgz + SHA256SUMS，已 gitignore）
├─ docs/
│  ├─ README.md                    文档索引（各文档职责、阅读顺序、同步约定与当前快照）
│  ├─ assets/                      文档 SVG 图（architecture / request-flow / quick-start）
│  ├─ local-tune.md                调优工具组件与 7 个 Agent 工具说明
│  ├─ archive/                     历史文档（Phase 1 契约与报告，只读）
│  ├─ ui-preview-horizontal.html   2026-12-29 面板视觉基准（静态 HTML，含运行中示例切换/实测控件/上下文滑轨）
│  └─ ui-preview-v2.html / ui-preview-v3.html  早期界面视觉稿
├─ THIRD_PARTY_NOTICES.md          第三方声明（vendored schemastery / cosmokit / sharp 及其依赖）
├─ CONTRIBUTING.md                 贡献指南（开发约定、提交前检查、文档同步）
├─ LICENSE                         MIT 许可证全文
├─ .gitignore
└─ package.json                    npm workspaces 根；scripts：verify / build:client / watch:client / link-dev / seed-dev / release
```

## 当前能力

- **插件页「本地模型」标签**：在 DSH 的「插件」页新增「本地模型」标签（`plugins.tab` 槽位，order 30）。
  面板按两级页签组织：一级为 **引擎 / 模型 / 模型库 / 历史**（下划线样式、宽度收缩为内容宽度，默认落在「模型」；切换只切 `hidden` 显隐、卡片保持挂载，不丢草稿）；「模型」页内再分 **运行与上下文 / 工具权限** 两个二级页签：
  - **运行与上下文**：「横向模型条」（每个已配置模型一张小卡，点击切换）→ 选中模型详情（显存预算条与建议、上下文 `-c`、可展开的高级模型设置、启动 / 停止 / 删除）→ 本地模型 preset 卡（注册状态与自动切换说明）。
  - **工具权限**：**勾选式白名单**「允许的工具」「保留的说明段」两张卡与底部保存操作条。清单来自运行时采集的 `catalog.json`，按来源分组（原生 / 各第三方插件）、组头三态复选框、折叠、搜索、只看已勾选、按用途预设与用户自定义预设（保存 / 改名 / 删除，存 `config.json`）；工具网格按容器宽度 1 / 2 / 3 列自适应，长工具名不会撑出横向滚动。
  - **引擎**：引擎状态卡（实时 GPU 空闲值、托管引擎列表与「使用此引擎」、下载引擎弹窗）以及引擎路径、自动启动、预热引擎、全局空闲卸载设置（加载中 / 空态 / 错误提示条仍常驻页头下方）。
  - **模型库**：模型库磁盘管理卡片（目录盘点、孤儿清理确认、外部模型移入）。
  - **历史**：运行性能历史卡片（时间列表 + 按参数分组对比）。
  面板还提供**导入向导**（本机 GGUF 与 mmproj、扫描本机 Ollama；步骤为选择 → 检查能力与上下文 → 导入）和**引擎下载弹窗**（选择后端、确认下载、进度 / 取消 / 重试、sha256 校验与错误码提示）；暂不提供从在线模型仓库直接下载模型的入口。
- **显存预算**：停着的模型按当前实时空闲显存估算（`basisFreeMiB = liveFreeMiB = 实时空闲`；显存预算允许时可同时驻留多个托管模型，启动新模型前按此刻剩余空闲校验，放不下才拒绝并保留旧模型；运行中模型占用已在实时空闲里扣除、不再加回估算占用）；配置 `baseUrl` 的外部进程模型不做显存预算校验；
  运行中的当前模型按 PID 实测显存展示显存使用情况（权重 / KV / 计算与运行 / 其他占用 / 空闲），可重启容纳的推荐档按「实时空闲 + 本模型实测占用」估算。
  引擎卡仍显示实时空闲。`budget` 同时返回 `basisFreeMiB` / `liveFreeMiB`。
- **一键实测上下文**：详情卡上下文行可填「可用线 ≥ N token/s」（默认 30），点「一键实测」后真实逐档起停
  `llama-server`（先保守锚点、再指数上探、窄区间二分收敛）求「用了绝不超预算」的最大上下文，自动回填并保存；
  每档真发一次短生成请求测吞吐，低于可用线或 GPU 层未全量 offload 判不可行。逐档实测点会拟合为显存曲线落盘
  `<stateDir>/probe-results.json`，换显存时直接按实时空闲反推推荐档，不必重测；曲线摘要见 `models[].budget.probeCurve`，最近一次实测曲线见 `state.probeJob.curve`。
  实测中 `state.probeJob` 为 `probing` 快照（`tested/total/bestContext/currentContext`），`done` 时可带 `envWarning`
  （失败档测速没过线且起服瞬间空闲显存低于外推需求时，提示疑似其他程序占显存，关掉后重测）。
- **引擎 / 模型库**：状态目录为 `DSH_LOCAL_MODELS_STATE_DIR`，否则 `${DSH_HOME:-~/.dsh}/local-models`；导入的模型存 `<stateDir>/models/<id>/`（`model.gguf` 或分片原名、可选 `mmproj.gguf`、`model.json`），同盘默认硬链接、跨盘回退复制并检查剩余空间；支持本机 GGUF（含 `-00001-of-0000N` 分片）与扫描本机 Ollama（不启动 Ollama、不调用其 API）。
  配置文件 `<stateDir>/config.json` 保存 `enginePath`、`idleMinutes`、`autoStartOnRequest`、`prewarmEngine`、`models[]`（含可选 `profileId`）、`toolProfiles`、`toolPresets`、`sectionPresets`。
  修改经插件写入（整文件原子替换），也可手改或用 `scripts/seed-dev-state.mjs` 生成。
- **模型库磁盘管理**：面板新增「模型库磁盘管理」卡片，按目录盘点 `<stateDir>/models/` 的 GGUF / 分片 / mmproj / `model.json` 与其他文件、
  总占用、已配置目录、孤儿目录（未被任何模型配置引用，含损坏/缺失 `model.json` 的中断导入目录）；孤儿目录可在二次确认弹窗后删除（后端会重新盘点确认未被引用、拒绝符号链接/越界）。
  未入库的外部模型可在弹窗选择搬运方式（`auto` 硬链接优先 / `copy` / `link`）移入 `models/<id>/`，配置路径自动更新、id 保持不变；可选“成功后删除外部原文件”（默认关闭并提示不可恢复）。
  删除模型时，若模型位于库内（或后端 `inLibrary` 标记为 true），确认弹窗可勾选同时删除库内文件；外部 GGUF 永不删除。
- **运行性能历史**：每次启动（`manual` / `request` 触发，调优试启动与评测也按 `manual` 记入；上下文探测不记录）到停止/异常退出/启动失败记录一条：
  启动参数快照（`contextWindow` / `maxTokens` / `kvType` / `parallel` / `flashAttention` / `fit` / `ngl` / `vision` / `extraArgs`）、
  上下文档位、请求数、TTFT（最近/平均）、生成速度 tokens/s（优先 llama-server 响应 `timings.predicted_per_second`，否则按首字后耗时估算）、显存峰值（校准值与请求结束按 PID 实测取最大）、输入/输出 tokens、用时、停止原因与异常退出原因；
  按时间倒序展示全部保留记录（磁盘最多保留 1000 条），并按参数组合分组对比平均速度、平均 TTFT、显存峰值与最近运行。落盘 `<stateDir>/run-history.json`（临时文件 + 原子替换，损坏文件容错为空）。
- **Agent 工具（`local-tune` 组件）**：按用途拆成 7 个专注工具，避免单工具堆多个 action：
  - `local_model_status`（状态总览）、`local_model_diagnose`（诊断信号 + 最近运行 + 日志尾部）、`local_model_logs`（读取/过滤日志尾部并探测 OOM）、`local_model_history`（运行性能历史）、`local_model_tune`（不传 `preset`/`params` 时对比三个预设；传 `preset` 和/或 `params` + `dryRun:true` 只预览；正式调用保存配置并按需 `start:true` 试启动，失败返回 `startError` 与启动日志尾部且保留已保存配置，便于再诊断调参）。
  - `local_model_search`（只搜索不下载：搜索 ModelScope / HuggingFace，结果附带 `destination`、`preDownloadCheck` 与 `ask` 选项，要求 Agent 先检查现有下载器或询问用户）；`local_model_eval`（候选批量试跑并排序推荐，报告落盘 `<stateDir>/tune-eval.json`，结束后恢复原参数与原运行状态）。
  - `params` 可调 `contextWindow`（2048–1048576）、`maxTokens`（256–32768）、`kvType`（`q8_0`/`f16`）、`flashAttention`（`on`/`off`/`auto`）、`parallel`（1–8）、`ngl`（0–999）、`fit`（boolean）、`extraArgs`（`--` 开头的字符串数组，≤32 项），以及一等语义化高级参数：MoE 专家放置/缓存（`cpuMoe` / `nCpuMoe` / `moeCacheMiB` / `moeCacheCpuShare`）、投机解码 MTP/DFlash/DSpark/ngram（`specType` / `specDraftModel` / `specDraftMax` / `specDraftMin` / `specDraftNgl` / `specDraftUbatch` / `specDraftCpuMoe`）、主机提示缓存（`cacheRamMiB` / `ctxCheckpoints`）；可同时传 `preset` + `params`（`params` 覆盖预设）。
  - 预设——`low-vram` 省显存（`kv q8_0` + FA on + parallel 1，上下文≤8K、输出≤2048）、`balanced` 均衡（同基础参数，上下文≤32K、输出≤4096）、`long-context` 长上下文优先（同基础参数，上下文取可容纳最大档、原生未知时最多 262144，输出≤4096），保留 `ngl` / `fit` / `extraArgs` / `thinking` / `vision` / `mmproj`。
  - 预算复用实时 GPU 探测 + 实测校准 + 实测曲线；目标模型运行中时按“停止后回收自身占用”的口径估算空闲。`local-models` 运行时组件通过 `ctx.provide('localModelsTuner', { list, diagnose, logs, history, preview, apply, search, evaluate, defaultModelsDir })` 暴露服务，`local-tune` 组件注入后注册 7 个工具（本地模型运行时组件未启用或服务方法不全时不会注册悬空工具）。详见 [`docs/local-tune.md`](docs/local-tune.md)。
- **启动 / 停止**：每个模型用随机空闲端口在 `127.0.0.1` 拉起 `llama-server`，带 `-m`、`-c`（上下文）、
  `-ngl 99 -fa on -ctk q8_0 -ctv q8_0 -np 1 --jinja --no-webui --metrics`，有 `mmproj` 时加 `--mmproj`；
  启动后轮询 `/v1/models` 直到就绪（最多 120 秒）。支持手动停止、按空闲分钟数自动卸载、插件卸载时停掉全部进程。
- **适配器 `local-native`**（显示名「本地模型（llama.cpp）」）：把模型登记进 DSH 模型列表，支持流式文本、
  思考模式（`toggle` / `always` / `none`）、工具调用、图片输入（`vision` 且带 mmproj 的模型）、
  `contextWindow` 与 `maxTokens`。开启「首条消息自动启动」时，对未启动的模型发消息会自动拉起引擎。
- **HTTP bridge**：`/api/dsh-local-models/{state,start,stop,save-model,delete-model,save-settings,engine-install,engine-cancel,models-scan-ollama,models-inspect,models-import,models-import-cancel,models-probe,models-probe-cancel,log-tail,run-history,run-history-clear,library-adopt-model,library-remove-orphan,plugin-icon}`（共 20 条），
  供「本地模型」标签页读写；只接受本机回环请求，全部 `POST` + JSON。路由表见
  [`packages/dsh-local-models/README.md`](packages/dsh-local-models/README.md)。
- **精简层组件 `local-profile`**（`dsh-local-models/profile`，原 `dsh-local-profile` 包）：按模型写 `tools.restrict({ allow })` 白名单；`system-prompt/assemble` 用
  「静态白名单 ∩ `toolStep.declarations`」保留说明段、其余置空撤回（支持 `keepMeta: []` 撤回全部独立段）；
  过滤 `skill-catalog` 目录消息；同时把已安装/可见工具与说明段写入 `<stateDir>/catalog.json` 供面板勾选。
  不注入任何自写提示词。

## 安装 / 开发步骤

前置：Node.js >= 20（插件 `package.json` 的 `engines.node`；开发验证使用 Node.js 22）、pnpm、DSH 桌面端（插件声明 `engines.dsh >= 0.3.0-rc.1 < 0.4.0-0 || ^0.4.0-rc.1`）、
`llama-server.exe` 可执行文件，以及自备的 GGUF 模型文件。

### 1. 链接到 DSH 桌面 profile

```bash
# 默认 dry-run：只打印将要做的事，不写任何文件
node scripts/link-dev.mjs            # 等价于 npm run link-dev

# 真正写入（先备份 package.json 为 package.json.bak-link-dev-<时间戳>）
node scripts/link-dev.mjs --apply

# 指定其它 profile 目录（默认 ${DSH_HOME:-~/.dsh}/profiles/desktop）
node scripts/link-dev.mjs --profile "C:/path/to/profile" --apply
```

`link-dev.mjs` 只改 profile `package.json` 的两处：`dependencies` 里的 `dsh-local-models` 一条 link 依赖，以及
`dsh.profile.bundles` 激活列表（包名已存在则不动）：

```json
"dsh-local-models": "link:<仓库绝对路径>/packages/dsh-local-models"
```

其余字段一律不动。脚本**不会**运行 pnpm 或 DSH，只打印后续步骤：

1. 在 profile 目录执行 `pnpm install`（`link:` 只建链接，不复制文件，改代码后无需重新安装）；
2. 保存后重启 DSH 桌面端（外部修改 profile 不会保证触发热重载）；
3. 刷新插件页，应出现「本地模型」标签；插件详情页「包含的组件」显示 `local-models`、`local-profile` 与 `local-tune` 三项，可分别启停（`local-tune` 需与 `local-models` 运行时同时启用才会注册工具）。

回滚：用备份的 `package.json.bak-link-dev-*` 覆盖回去（或删掉这条依赖），把 `dsh-local-models`
从 `dsh.profile.bundles` 移除，再执行一次 `pnpm install`。

### 开发期热重载（HMR）

DSH 0.3 自带两层热重载，`link:` 开发时不必每次重启或 F5：

- **浏览器面板**：`@deepseek-ai/dsh-client-hmr` 每 500ms stat 每个插件的浏览器 bundle（本项目为 `client.js`），
  变化后自动把新面板替换进已打开的页面（不刷新页面；被重载插件的 React 状态会重置）。
  Host 半侧若不可用（报错 / 未运行），退回按 `F12` → `F5`。
- **Host 插件**：`@deepseek-ai/dsh-hmr` 默认只监听 profile 配置（`root: []`），不监听源码。
  在 profile 的 `cordis.patch.yml` 追加监听根后**重启一次 DSH** 生效，之后改 `lib/*.js` 自动重载：

  ```yaml
  - id: hmr
    config:
      base: "file:///<仓库绝对路径>"
      root:
        - "packages"
  ```

  实测（DSH 0.3.0-rc.4 / chokidar 5）：只写绝对路径 `root` 不会触发重载，必须用 `base`（仓库根的 file URL）+ 相对 `root`；
  生效后改 `lib/*.js` 约 1 秒内会自动重载（`~/.dsh/local-llm/profile.log`、`~/.dsh/local-models/plugin.log` 出现新的 apply）。
  不配置时，改 Host 代码需重启 DSH（或在插件页做一次会触发 profile 重组的操作）。

### 前端源码与构建（client-src → client.js）

DSH 浏览器侧只加载单个 `packages/dsh-local-models/client.js`，但源码按职责拆在仓库根
`client-src/dsh-local-models/`（`manifest.json` 定序）：

```text
00-prelude.js           模块头、factory(require)、常量、错误码与文案模板
10-css.js               CSS_TEXT（.dsh-lm-* 作用域）
20-pure.js              纯函数：错误文案、上下文档位、state 归一化、保存/校验
30-ui-atoms.js          通用 UI 原子：pill / 按钮 / 下拉 / 显存预算条
40-advanced-editor.js   高级模型设置编辑器
50-tab.js               主面板 LocalModelsTab（状态/副作用/回调 + 页面骨架）
61-model-strip.js       加载/空态/横向模型条（纯渲染）
62-detail-card.js       模型详情卡（预算/上下文滑轨/高级设置入口）
63-whitelist.js         工具与说明段白名单卡（分组/预设/注入开关）
64-import-wizard.js     GGUF / Ollama 三步骤导入向导
65-engine-card.js       引擎卡 + 引擎下载弹窗
66-dialogs.js           说明段预览 / 删除模型 / 移入模型库 / 孤儿目录清理 / 未保存拦截弹窗
67-library-card.js      模型库磁盘管理卡片（目录文件清单、孤儿清理、外部模型移入入口）
68-history-card.js      运行性能历史卡片（按时间列表 + 按参数分组对比）
60-mount.js             模块闭合与 window.__ModuleLoader__.load
```

- 改前端：编辑 `client-src/dsh-local-models/*.js`，执行 `npm run build:client`
  （或 `npm run watch:client` 持续重建）生成 `packages/dsh-local-models/client.js`；
  产物变化后由 `dsh-client-hmr` 自动替换页面（必要时 F12→F5）。
- 不要在 `client.js` 里直接改代码：头部写着 `AUTO-GENERATED`，下次构建会被覆盖。
- 校验：`npm run verify` 会先跑 `build-client.mjs --check`，产物与源不一致直接失败。
- 各片段仍属于同一个 `factory(require)` 函数体、共享作用域，没有 import/export 转译；
  构建脚本零依赖、纯文本拼接。
- `client-src/` 不进入 npm 包（`package.json` 的 `files` 不含它），tgz 里仍只有 `client.js`。

### 发布与快照安装（tgz）

`scripts/release.mjs` 把当前工作树变成可分发快照（默认 dry-run，不写文件）：

```bash
node scripts/release.mjs --version 0.2.0 --apply   # verify → 写版本 → npm pack → 校验 tgz → SHA256SUMS
node scripts/release.mjs --apply --overwrite       # 同版本重打
node scripts/release.mjs --out "<其他目录>" --apply # 输出到别处
```

- 输出到 `dist/`（gitignored）：`dsh-local-models-<v>.tgz`、`SHA256SUMS`。
- 校验白名单：只允许 `lib/`、`locale/`、`presets/`、`client.js`、`cordis.patch.yml`、`icon.svg`、`README.md` 等；
  `test/`、`scripts/`、`docs/` 或白名单外的 `node_modules` 一旦进了 tgz 立即失败。`lib/tune/` 无额外依赖，随本包 `lib/` 一起打包。
- `dsh-local-models` 的 `package.json` 把 `@deepseek-ai/schemastery@3.21.0`、`@deepseek-ai/cosmokit@1.11.0`
  与 `sharp@0.35.6`（及 `@img/colour`、`@img/sharp-win32-x64`、`detect-libc`、`semver`）写在
  `dependencies` + `bundledDependencies` 里，tgz 自带这些 vendored 依赖，装到 profile 后可直接 import。
- 安装快照到 profile（把 `link:` 切成 `file:` 的 tgz 解包副本，改仓库不再影响运行中的 DSH）：

  ```bash
  cd ~/.dsh/profiles/desktop
  pnpm add "file:<仓库绝对路径>/dist/dsh-local-models-0.2.0.tgz"
  ```

- 切回开发 `link:`：`node scripts/link-dev.mjs --apply && cd ~/.dsh/profiles/desktop && pnpm install`。
- 发布到 npm：`npm publish <tgz>`（无 scope 的公开包名，发布前确认归属）；或把 tgz 作为
  GitHub Release 附件上传；别人安装用 `pnpm add file:<tgz>` 即可。

### 2. 生成开发用模型配置

```bash
# 默认 dry-run：只读检查引擎/模型文件是否存在，并打印将写入的 config.json
node scripts/seed-dev-state.mjs      # 等价于 npm run seed-dev

# 写入 ~/.dsh/local-models/config.json（已存在则先备份为 config.json.bak-<时间戳>）
node scripts/seed-dev-state.mjs --apply

# 可选：覆盖状态目录（也可用环境变量 DSH_LOCAL_MODELS_STATE_DIR）
node scripts/seed-dev-state.mjs --state-dir "C:/tmp/lm-state" --apply
```

写入的三个模型（文件不存在只警告、不崩溃）：

| id | 名称 | gguf | mmproj | 上下文 | thinking |
|---|---|---|---|---|---|
| `qwen3.5-4b` | Qwen3.5 4B 视觉 | `qwen3.5-4b.gguf` | `qwen3.5-4b-mmproj.gguf` | 32768 | `toggle` |
| `qwen3.5-9b` | Qwen3.5 9B 纯文本 | `qwen3.5-9b.gguf` | 无（纯文本） | 32768 | `toggle` |
| `deepseek-r1-8b` | DeepSeek R1 8B 推理 | `deepseek-r1-8b.gguf` | 无（纯文本） | 24576 | `always` |

- 模型目录：`C:/Users/a_mol/WorkBuddy/2026-12-19-18-49-26/.poc/models/`（路径写死在脚本顶部的 `MODEL_DIR`）
- 引擎路径：`D:/llama-poc/engine/llama-server.exe`
- 其余字段：`maxTokens: 4096`、`extraArgs: []`、`idleMinutes: 10`、`autoStartOnRequest: true`

### 3. 自测（verify）

```bash
npm run verify
# 等价于：node packages/dsh-local-models/test/verify.mjs（含三个组件的全部测试）

npm run verify:stress
# 发布前暴力随机测试：固定种子；纯临时目录，不联网不启动真实模型
```

测试用 `DSH_LOCAL_MODELS_STATE_DIR` 指向临时目录、用 `node:http` 在 `127.0.0.1:0` 起假 llama-server：
不启动真实模型、不占用 DSH 端口、不写用户 profile。

### 4. 端到端验证

重启 DSH 桌面端 → 插件页 → 「本地模型」→ 启动一个模型（如 `qwen3.5-4b`）→ 在对话里选择
「本地模型（llama.cpp）」下的对应模型发消息。实际验证记录见 `docs/archive/phase1-report.md`。

## vendored 依赖（需要提交）

`packages/dsh-local-models/node_modules/` 下的 `@deepseek-ai/schemastery`、`@deepseek-ai/cosmokit`
（从 DSH 0.4.0-rc.1 原样复制，让插件在宿主之外也能解析同一套 schema 实现）与
`sharp@0.35.6` + `@img/colour` + `@img/sharp-win32-x64` + `detect-libc` + `semver`（视觉模型的
WebP/GIF/动图转码，随包内嵌仅覆盖 win32-x64；其他平台由 `sharp` 动态加载失败后降级为文本占位）。
来源与许可证见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)（同一份也在
`packages/dsh-local-models/THIRD_PARTY_NOTICES.md`，会随 npm 包一起发布）。

- **应提交**：仓库 `.gitignore` 先忽略所有 `node_modules/`，再逐层 `!` 放行上述目录，
  因此这些包里的文件在 `git status` 里可见、会入库；其余 `node_modules` 仍被忽略。
  提交前可用 `git check-ignore -v <路径>` 或 `git status --ignored` 确认。
- **注意**：不要在仓库根随意执行 `pnpm install` / `npm install`，它可能重建 `node_modules`
  并清掉 vendored 文件（已入库时可用 `git checkout -- packages/dsh-local-models/node_modules`
  恢复）。

## 当前限制

- **不提供在线模型下载**：当前仅提供在线搜索工具 `local_model_search`（搜索 ModelScope/HuggingFace，返回候选与默认目录，要求模型先检查已有下载器，否则用 `ask` 询问用户），不做内置下载器和面板下载按钮；新增模型仍通过面板导入向导（本机 GGUF 或本机 Ollama）、手改 `config.json` 或用
  `scripts/seed-dev-state.mjs` 生成。界面支持修改 GGUF/mmproj 路径、上下文、输出上限、GPU 层数、
  Flash Attention、KV 类型、并行槽数、图片 token、思考模式与额外参数。
- **元数据以导入探测与保存配置为准**：导入向导会先调用 `models-inspect` 读取 GGUF / Ollama 元数据并给出上下文、`thinking`、`vision` 等建议；保存后运行时按模型卡字段工作，不会在每次启动时重新读取 GGUF 头覆盖配置。
- **仅本机可用**：bridge 只接受回环地址请求；无鉴权、无远程访问、无多用户隔离。
- **进程生命周期简单**：运行时状态在内存里，重启 DSH 默认不恢复上次运行的模型（有任务发消息会按 `autoStartOnRequest` 自动拉起；`prewarmEngine` 默认开启，启动时仅预热 llama-server 可执行文件与 GPU 后端，不加载模型、不占显存）；
  同一模型只保留一个运行实例，但显存允许时可同时运行多个模型（不同模型各自独立进程/端口）；配置 `baseUrl` 的外部模型直接路由到已有 OpenAI 兼容服务（如 llama-server / Ollama / LM Studio），插件不启动/不结束外部进程、不校验其显存预算；删除模型默认只删配置、不动磁盘上的 GGUF，仅当模型位于模型库内并勾选「同时删除模型库内文件」时才清理 `models/<id>/`，外部 GGUF 永不删除；模型库里的孤儿目录需在磁盘管理卡片中单独确认清理。
- **运行历史边界**：最多保留 1000 条（面板与 `/api/dsh-local-models/run-history` 默认返回全部保留记录），每次运行仅保留最近 30 条请求明细、其余按累计值聚合；显存峰值依赖启动校准与请求结束时的按 PID 实测采样，
  取不到 GPU 进程显存时只显示已拿到校准值的峰值；上下文探测（`origin=probe`）不写入历史。
- **调优工具边界**：`local_model_tune` 的推荐上下文是预算口径（静态 GGUF 估算 / 实测校准 / 实测曲线），已计入草稿模型、MoE 卸载/缓存估算与主机内存提示；MoE 省显存按保守比例估算，真机启动仍以 llama-server 实测为准；对比全部预设时会按当前空闲显存计算，显存被其它程序占用时推荐档会相应变低；正式应用会停止正在运行的目标模型，`start: true` 时会按新参数试启动，`start` 失败会保留已保存配置并返回启动日志尾部；诊断信号基于日志关键词与历史统计，不会自动改参数，也不提供后台自动调优，参数选择与迭代由 Agent 在对话中决定。
- **日志轮转**：`<stateDir>/plugin.log` 超 2 MiB、`<stateDir>/logs/<id>.log` 或 profile 日志在下次启动前超 5 MiB 时按 `.1` → `.2` → `.3` 轮转，最多保留 3 份备份；不是按天/按大小实时切分，长期运行可定期清理旧备份。
- **白名单限制**：`tools.restrict()` 只过滤 inherited tools，宿主 agent scope 自注册的工具（如 `cua_run_code`）由宿主直接注册、当前 DSH API 无移除入口，面板只能标注「不可移除」并撤回其说明段；白名单至少保留一个工具。工具归属与中文名优先使用宿主 Loader `pluginInventory.list()` 的已加载模块与解析后的标题，其次使用插件 `package.json` 的 `dsh.tools` 声明、`locale/zh.json`、源码 `name` 字面量扫描和静态/自动学习词典，归属来源会标为「声明 / MCP / 推断 / 词典」。
- **平台**：GPU/显存探测已按平台接入 provider：Windows/Linux NVIDIA（`nvidia-smi`）、Linux AMD（`rocm-smi` → DRM sysfs）、macOS Apple Silicon 统一内存（`vm_stat` + 系统内存，预算安全余量提高到 12% / 2048–8192 MiB）；Windows 非 NVIDIA 仅当安装 `rocm-smi` 时可探测，否则返回未探测。POSIX 停止进程走独立进程组 `SIGTERM` → 8 秒超时 `SIGKILL`，Windows 仍走 `taskkill /T /F`。当前真机验证仍在 Windows + NVIDIA；其他平台已有解析 fixture 与进程信号单测，未做真机端到端验证。
- **精简层组件 `local-profile` 行为边界**：只控制工具集与说明段白名单、屏蔽 skill 目录与工作区指令注入，不注入自写提示词，也不改写 DSH 的工具 schema。

## 贡献

欢迎提 issue 与 PR。开发环境、vendored 依赖注意事项、提交前检查与文档同步约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可证

本仓库代码以 MIT 许可证发布，全文见 [LICENSE](LICENSE)。第三方组件与运行时外部依赖见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
