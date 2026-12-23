# dsh-local-models

在 DSH（DeepSeek Harness）里托管本地 GGUF 模型的插件仓库：
管理 `llama.cpp` 引擎与模型库、启停 `llama-server` 进程，并通过 OpenAI 兼容适配器把本地模型接入 DSH 对话。

> **当前状态（2026-12-23）：Phase 1、Phase 2 的显存预算/完整模型设置、Phase 3 精简层与新版面板均已完成，测试 137/137 通过；引擎下载与 GGUF/Ollama 导入仍待后续。**
> 实现契约见 [`docs/CONTRACT-phase1.md`](docs/CONTRACT-phase1.md)（Phase 1 历史契约），阶段报告见 [`docs/phase1-report.md`](docs/phase1-report.md)；
> 新版界面的视觉基准见 [`docs/ui-preview-horizontal.html`](docs/ui-preview-horizontal.html)。

## 两个插件包

| 包 | 目录 | 作用 | 状态 |
|---|---|---|---|
| `dsh-local-models` | `packages/dsh-local-models/` | **运行时**：注册 `llm` 适配器 `local-native`、`llama-server` 进程管理、模型库配置、HTTP bridge，以及插件页的「本地模型」标签页 | **已实现**（含 2026-12-23 新面板） |
| `dsh-local-profile` | `packages/dsh-local-profile/` | **精简层**：按模型裁剪本地模型的工具集与系统提示词说明段、屏蔽 skill 目录、采集运行时清单 | **已实现**，可独立安装/卸载 |

## 仓库结构

```text
dsh-local-models/
├─ packages/
│  ├─ dsh-local-models/            运行时插件
│  │  ├─ lib/                      host 端：index.js（装配）/ adapter.js（local-native）/ supervisor.js（进程）/
│  │  │                            bridge.js（HTTP 路由）/ store.js（配置读写与校验）/ config.js（schemastery Config）/
│  │  │                            gguf.js（GGUF 与显存预算）/ gpu.js（nvidia-smi）/ whitelist.js（白名单默认值/校验/词典）/
│  │  │                            catalog.js（读取运行时清单并注解）/ logrotate.js（日志轮转）
│  │  ├─ client.js                 浏览器端「本地模型」标签页（只 require('react')；样式为 .dsh-lm-* 作用域 CSS）
│  │  ├─ client.dev.html           旧静态预览壳（已改为迁移提示页，指向 docs/ui-preview-horizontal.html）
│  │  ├─ locale/                   zh.json / en.json（插件清单标题与描述）
│  │  ├─ test/                     verify.mjs + *.test.mjs（假 llama-server，不碰真实模型/端口/profile）
│  │  ├─ node_modules/@deepseek-ai/  vendored 的 schemastery 与 cosmokit（需提交，见下文）
│  │  ├─ cordis.patch.yml          把插件 insert 进 profile 的 layer 栈
│  │  └─ README.md                 插件说明（设置页、bridge 路由、配置字段、启动参数、排障）
│  └─ dsh-local-profile/           精简层：工具集/说明段白名单、skill 目录屏蔽、catalog.json 采集
├─ scripts/
│  ├─ link-dev.mjs                 把两个包以 link: 形式登记到 DSH 桌面 profile（默认 dry-run）
│  └─ seed-dev-state.mjs           生成开发用 ~/.dsh/local-models/config.json（默认 dry-run）
├─ docs/
│  ├─ CONTRACT-phase1.md           Phase 1 契约（历史，只读）
│  ├─ phase1-report.md             Phase 1 报告
│  └─ ui-preview-horizontal.html   2026-12-23 面板定稿视觉基准（静态 HTML）
├─ shared/                         预留：Node/浏览器共用纯函数（Phase 1 未使用，暂为空）
├─ THIRD_PARTY_NOTICES.md          第三方声明（vendored schemastery / cosmokit）
├─ .gitignore
└─ package.json                    npm workspaces 根；scripts：verify / link-dev / seed-dev
```

## 当前能力

- **插件页「本地模型」标签**：在 DSH 的「插件」页新增「本地模型」标签（`plugins.tab` 槽位，order 30）。
  页头与引擎状态卡（实时 GPU 空闲值）、引擎与自动启动设置、全局空闲卸载；**横向模型条**（三张模型小卡）点击切换下方详情与白名单；
  详情卡包含显存预算条与建议、上下文 `-c`、可展开的高级模型设置、启动/停止/删除。
  下半部分是**勾选式白名单**：「允许的工具」「保留的说明段」两张卡，清单来自运行时采集的 `catalog.json`，
  按来源分组（原生 / 各第三方插件）、组头三态复选框、折叠、搜索、只看已勾选、按用途预设与用户自定义预设（保存 / 改名 / 删除，存 `config.json`）。
  **没有**导入向导、引擎下载和模型下载。
- **显存预算**：按“没有本地模型运行时的空闲显存”估算（切换模型会先停旧再起新）——把本插件运行中模型的估算占用加回实时空闲值；
  引擎卡仍显示实时空闲。`budget` 同时返回 `basisFreeMiB` / `liveFreeMiB`。
- **引擎 / 模型库**：状态目录为 `DSH_LOCAL_MODELS_STATE_DIR`，否则 `${DSH_HOME:-~/.dsh}/local-models`；
  配置文件 `<stateDir>/config.json` 保存 `enginePath`、`idleMinutes`、`autoStartOnRequest`、`models[]`、`toolProfiles`、`toolPresets`、`sectionPresets`。
  修改经插件写入（整文件原子替换），也可手改或用 `scripts/seed-dev-state.mjs` 生成。
- **启动 / 停止**：每个模型用随机空闲端口在 `127.0.0.1` 拉起 `llama-server`，带 `-m`、`-c`（上下文）、
  `-ngl 99 -fa on -ctk q8_0 -ctv q8_0 -np 1 --jinja --no-webui --metrics`，有 `mmproj` 时加 `--mmproj`；
  启动后轮询 `/v1/models` 直到就绪（最多 120 秒）。支持手动停止、按空闲分钟数自动卸载、插件卸载时停掉全部进程。
- **适配器 `local-native`**（显示名「本地模型（llama.cpp）」）：把模型登记进 DSH 模型列表，支持流式文本、
  思考模式（`toggle` / `always` / `none`）、工具调用、图片输入（`vision` 且带 mmproj 的模型）、
  `contextWindow` 与 `maxTokens`。开启「首条消息自动启动」时，对未启动的模型发消息会自动拉起引擎。
- **HTTP bridge**：`/api/dsh-local-models/{state,start,stop,save-model,delete-model,save-settings,log-tail}`，
  供「本地模型」标签页读写；只接受本机回环请求，全部 `POST` + JSON。路由表见
  [`packages/dsh-local-models/README.md`](packages/dsh-local-models/README.md)。
- **精简层 `dsh-local-profile`**：按模型写 `tools.restrict({ allow })` 白名单；`system-prompt/assemble` 用
  「静态白名单 ∩ `toolStep.declarations`」保留说明段、其余置空撤回（支持 `keepMeta: []` 撤回全部独立段）；
  过滤 `skill-catalog` 目录消息；同时把已安装/可见工具与说明段写入 `<stateDir>/catalog.json` 供面板勾选。
  不注入任何自写提示词。

## 安装 / 开发步骤

前置：Node.js >= 22、pnpm、DSH 桌面端（插件声明 `dsh.engines.dsh >= 0.3.0-rc.1`）、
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

`link-dev.mjs` 只改 profile `package.json` 的两处：`dependencies` 里的两条 link 依赖，以及
`dsh.profile.bundles` 激活列表（包名已存在则不动）：

```json
"dsh-local-models":  "link:<仓库绝对路径>/packages/dsh-local-models",
"dsh-local-profile": "link:<仓库绝对路径>/packages/dsh-local-profile"
```

其余字段一律不动。脚本**不会**运行 pnpm 或 DSH，只打印后续步骤：

1. 在 profile 目录执行 `pnpm install`（`link:` 只建链接，不复制文件，改代码后无需重新安装）；
2. 保存后重启 DSH 桌面端（外部修改 profile 不会保证触发热重载）；
3. 刷新插件页，应出现「本地模型」标签。两个包都已写入 `dsh.profile.bundles`；`dsh-local-profile` 可独立停用/卸载。

回滚：用备份的 `package.json.bak-link-dev-*` 覆盖回去（或删掉这两条依赖），把 `dsh-local-models`
从 `dsh.profile.bundles` 移除，再执行一次 `pnpm install`。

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
# 等价于：node packages/dsh-local-models/test/verify.mjs && node packages/dsh-local-profile/test/verify.mjs
```

测试用 `DSH_LOCAL_MODELS_STATE_DIR` 指向临时目录、用 `node:http` 在 `127.0.0.1:0` 起假 llama-server：
不启动真实模型、不占用 DSH 端口、不写用户 profile。

### 4. 端到端验证

重启 DSH 桌面端 → 插件页 → 「本地模型」→ 启动一个模型（如 `qwen3.5-4b`）→ 在对话里选择
「本地模型（llama.cpp）」下的对应模型发消息。实际验证记录见 `docs/phase1-report.md`。

## vendored 依赖（需要提交）

`packages/dsh-local-models/node_modules/@deepseek-ai/schemastery` 与
`packages/dsh-local-models/node_modules/@deepseek-ai/cosmokit` 是从 DSH 0.3.0-rc.4 原样复制的
vendored 包，让插件在宿主之外（如 `npm run verify`）也能解析到同一套 schema 实现。来源与 MIT
许可证见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)（同一份也在
`packages/dsh-local-models/THIRD_PARTY_NOTICES.md`，会随 npm 包一起发布）。

- **应提交**：仓库 `.gitignore` 先忽略所有 `node_modules/`，再逐层 `!` 放行
  `packages/dsh-local-models/node_modules/` → `@deepseek-ai/` → `schemastery/`、`cosmokit/`，
  因此这两个包里的文件在 `git status` 里可见、会入库；其余 `node_modules` 仍被忽略。
  提交前可用 `git check-ignore -v <路径>` 或 `git status --ignored` 确认。
- **注意**：不要在仓库根随意执行 `pnpm install` / `npm install`，它可能重建 `node_modules`
  并清掉 vendored 文件（已入库时可用 `git checkout -- packages/dsh-local-models/node_modules/@deepseek-ai`
  恢复）。

## 当前限制（Phase 1）

- **不做导入向导 / 引擎下载 / 模型下载**：新增模型目前只能手改 `config.json` 或用
  `scripts/seed-dev-state.mjs` 生成；界面支持修改 GGUF/mmproj 路径、上下文、输出上限、GPU 层数、
  Flash Attention、KV 类型、并行槽数、图片 token、思考模式与额外参数。
- **不做模型元数据探测**：`contextWindow`、`maxTokens`、`vision`、`thinking` 都取自配置，不读 GGUF 头。
- **仅本机可用**：bridge 只接受回环地址请求；无鉴权、无远程访问、无多用户隔离。
- **进程生命周期简单**：运行时状态在内存里，重启 DSH 不会自动恢复上次运行的模型（需要在面板或对话里重新触发）；
  同一模型只保留一个运行实例；删除模型只删配置，不动磁盘上的 GGUF。
- **日志轮转**：`<stateDir>/plugin.log` 超 2 MiB、`<stateDir>/logs/<id>.log` 在下次启动前超 5 MiB 时改名为 `.1` 备份；不是按天/按大小实时切分，长时间运行仍建议定期清理 `.1`。
- **白名单限制**：`tools.restrict()` 只过滤 inherited tools，宿主 agent scope 自注册的工具（如 `cua_run_code`）去不掉，面板只能标注「不可移除」并撤回其说明段；白名单至少保留一个工具；来源/中文词典是静态表，新装插件未命中归「其他 / 未归类」。
- **平台**：主要在 Windows + DSH 桌面端开发验证；其它平台未验证（停止进程在 Windows 走 `taskkill /T /F`，
  其它平台走 `SIGTERM`）。
- **`dsh-local-profile` 行为边界**：只控制工具集与说明段白名单、屏蔽 skill 目录，不注入自写提示词，也不改写 DSH 的工具 schema。
- **`shared/` 为空**：Phase 1 的共享纯函数都放在 `packages/dsh-local-models/lib/` 内。

## 许可证

本仓库代码为 MIT。第三方组件与运行时外部依赖见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
