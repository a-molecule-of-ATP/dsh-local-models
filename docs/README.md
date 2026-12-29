# 文档索引

本仓库的文档按「项目总览 / 包级实现 / 贡献规范 / 历史归档 / 视觉稿」分层，避免同一事实在多处出现不一致。改行为前先确认对应文档的职责边界。

## 文档地图

| 文档 | 位置 | 读者 | 主要内容 | 状态 |
|---|---|---|---|---|
| 根 README | [`../README.md`](../README.md) | 新用户、评估者 | 项目定位、快速开始、单包三组件（`local-models` + `local-profile` + `local-tune`）、展示元信息、仓库结构、当前能力、安装/开发/发布/自测步骤、vendored 依赖、当前限制 | 主入口，随功能同步 |
| 本地模型包 README | [`../packages/dsh-local-models/README.md`](../packages/dsh-local-models/README.md) | 使用者、二次开发者 | 安装、数据目录与配置字段、显存预算（含语义化参数估算）、一键实测曲线、外部 `baseUrl` 模型、默认启动参数、DSH 适配器、preset/长会话压缩、面板与白名单、`local-profile`、引擎托管下载、模型库/导入、bridge 路由表、故障排查、测试 | 配置/路由/启动参数的单一来源 |
| 调优工具说明 | [`local-tune.md`](local-tune.md) | Agent 工具使用者、调优开发者 | 5 个调优工具、1 个在线搜索工具、1 个自动评测工具 `local_model_eval`、`params` 全部字段范围、三个预设、可行性判定、Agent 调用示例、文件与测试 | 工具 schema 与调优/搜索/评测行为说明 |
| 贡献指南 | [`../CONTRIBUTING.md`](../CONTRIBUTING.md) | 贡献者 | 环境要求、禁止重建 vendored `node_modules`、开发与 `npm run verify`、文档同步规则、提交/PR 规范、许可证 | 流程规范 |
| 第三方声明 | [`../THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) | 贡献者、发布者 | vendored 组件版本/来源/许可证、`sharp` 仅内嵌 win32-x64、与 `.gitignore` 放行规则的关系 | 与包内同名文件保持同步 |
| 包内第三方声明 | [`../packages/dsh-local-models/THIRD_PARTY_NOTICES.md`](../packages/dsh-local-models/THIRD_PARTY_NOTICES.md) | npm 包使用者 | 同根 THIRD_PARTY_NOTICES.md，随 npm 包发布 | 必须与根副本一致 |
| 精简层参考模板 | [`../packages/dsh-local-models/presets/profiles.default.yml`](../packages/dsh-local-models/presets/profiles.default.yml) 及 `presets/prompts/*.md` | `local-profile` 使用者 | 默认 profile 映射与提示词参考片段（`daily-text` / `math-reason` / `subagent-suffix` / `vision-fast`） | 参考配置，非运行时默认值 |
| 架构与流程图 | [`assets/architecture.svg`](assets/architecture.svg)、[`assets/request-flow.svg`](assets/request-flow.svg)、[`assets/quick-start.svg`](assets/quick-start.svg) | 新用户、贡献者、设计评审 | 单包三组件架构、对话请求与 Agent 调优链路、三步上手（纯 SVG，可离线查看） | 随组件/链路变化同步 |
| 视觉基准 | [`ui-preview-horizontal.html`](ui-preview-horizontal.html) | 前端开发者、设计评审 | 2026-12-29 面板视觉基准：显存预算四段条、一键实测/推荐最大、上下文档位滑轨、运行中实测使用条 | 静态参考，非行为契约 |
| 早期视觉稿 | [`ui-preview-v2.html`](ui-preview-v2.html)、[`ui-preview-v3.html`](ui-preview-v3.html) | 设计回溯 | 早期界面视觉稿 | 历史参考 |
| Phase 1 契约（归档） | [`archive/CONTRACT-phase1.md`](archive/CONTRACT-phase1.md) | 追溯早期设计 | 2026-12-20 的路径/配置、7 条 bridge 路由、state 形状、验收口径 | 只读归档，已被当前包 README 取代 |
| Phase 1 报告（归档） | [`archive/phase1-report.md`](archive/phase1-report.md) | 追溯验收记录 | 2026-12-20 实现范围、87/87 自测、RTX 5060 + llama.cpp b13526 真机结果、当时已知限制 | 只读归档 |

## 推荐阅读顺序

### 第一次了解项目

1. [根 README](../README.md)：看项目做什么、快速开始、三个组件怎么分工、当前能力与限制。
2. [架构图](assets/architecture.svg) 与 [请求链路图](assets/request-flow.svg)：一眼看清组件边界、数据目录与请求/调优链路。
3. [本地模型包 README](../packages/dsh-local-models/README.md)：看配置、显存预算、引擎/模型库、面板和 bridge。
4. [调优工具说明](local-tune.md)：看 Agent 如何诊断和迭代调参。

### 准备开发或改代码

1. [CONTRIBUTING.md](../CONTRIBUTING.md)：环境、vendored 依赖红线、`npm run verify`、文档同步要求。
2. [根 README「仓库结构 / 安装与开发步骤」](../README.md#仓库结构)：目录、前端源码构建、`link-dev`、`seed-dev`、`release`。
3. 对应包 README 的配置、路由、测试章节。

### 追溯历史或查看界面稿

- 设计契约与验收记录看 `docs/archive/`（只读，不改写）。
- 界面视觉基准看 `docs/ui-preview-horizontal.html`；`v2`/`v3` 仅作历史参考。
- 结构/流程示意图看 `docs/assets/` 下的 SVG（本仓库自绘，可直接嵌入 Markdown 或离线查看）。

## 单一来源与同步约定

- **行为、配置字段、bridge 路由、启动参数**：以 [`packages/dsh-local-models/README.md`](../packages/dsh-local-models/README.md) 为准；改这些内容时同步根 README 的概览与限制。
- **Agent 工具名、参数范围、预设、可行性判定**：以 [`local-tune.md`](local-tune.md) 为准。
- **仓库结构、安装/发布步骤、测试计数**：以根 README 为准，目录调整或验证计数变化时同步更新。
- **展示元信息（组件图标与 locale）**：以 `packages/dsh-local-models/package.json` 的 `exports` 与 `cordis.patch.yml` 为准；新增子路径组件时必须同时导出 `./<subpath>/icon` 与 `./<subpath>/locale/*.json`（DSH 不会为子路径组件回退读包根 `package.json`），并同步本节、根 README 与包 README。
- **第三方依赖**：增删/升级 vendored 依赖时同步更新两份 `THIRD_PARTY_NOTICES.md`。
- **历史文档**：`docs/archive/` 只读，不再改写；如需纠正，在新文档中说明并链接归档。
- **界面稿**：`docs/ui-preview-*.html` 是视觉参考，不构成实现契约。

## 当前快照（2026-12-30）

- 仓库：`dsh-local-models`（npm workspaces），一个可发布包：`packages/dsh-local-models`（内含 `local-models`、`local-profile`、`local-tune` 三个组件，由 `cordis:group` 挂到同一张插件卡）。
- 组件职责：
  - `local-models`：运行时 + 面板 + 20 条 bridge 路由 + 引擎/模型库/显存预算/一键实测/运行历史，并对外提供 `localModelsTuner` Cordis 服务。
  - `local-profile`：精简层，按模型裁剪工具白名单与系统提示词说明段、过滤 skill-catalog 与工作区指令注入、采集 `catalog.json`。
  - `local-tune`：注册 7 个 Agent 工具（`local_model_status`、`local_model_diagnose`、`local_model_logs`、`local_model_history`、`local_model_tune`、`local_model_search`、`local_model_eval`），全部经 `localModelsTuner` 服务调用后端。
- 展示元信息：三个组件各有自绘 64×64 SVG 图标（`icon.svg`、`lib/profile/icon.svg`、`lib/tune/icon.svg`）与中英文 locale（包根 `locale/{zh,en}.json`、子路径 `locale/profile/{zh,en}.json` 与 `locale/tune/{zh,en}.json`，均从 `exports` 导出）。
- 验证：`npm run verify` 通过 38/38 测试文件、377 例（运行时、精简层与调优工具全部在 `packages/dsh-local-models/test` 下）；`npm run verify:stress` 通过 9 组压力校验。
- 工具归属交接单：`docs/handoff-dsh-tool-ownership-issue.md`，可直接交给另一个 AI 整理并提交 DSH 官方 Issue。
- 功能边界：在线模型下载明确不做（只保留 `local_model_search`）；仅本机回环访问、无多用户隔离，其余已知限制以根 README「当前限制」为准。
