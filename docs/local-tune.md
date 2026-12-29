# 本地模型调优工具（local-tune 组件）

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](../LICENSE)

`local-tune` 是 `dsh-local-models` 单包三组件之一（`exports["./tune"] → ./lib/tune/index.js`）。它把本地模型的「状态 / 诊断 / 日志 / 历史 / 调参 / 自动评测」以及「在线模型搜索」按用途拆成 **7 个专注的 DSH Agent 工具**：5 个调优工具 + 1 个在线搜索工具 + 1 个自动评测工具。

它不直接读写配置，也不重复实现显存预算：通过 Cordis 服务 `localModelsTuner` 调用同一插件卡里 `local-models` 运行时组件的后端能力，让对话里的 Agent 完成 **搜索 → 检查下载器 / ask 确认 → 诊断 → 自定义调参 → 试启动 → 批量评测 → 再诊断** 的闭环，预设只作为起点。

![单包三组件架构](assets/architecture.svg)

## 依赖与启用

- 需要同一插件卡内 `local-models` 运行时组件启用：它通过 `ctx.provide('localModelsTuner', { list, diagnose, logs, history, preview, apply, search, evaluate, defaultModelsDir })` 提供服务。
- `lib/tune/index.js` 声明 `inject = ['tools', 'localModelsTuner']`：运行时组件未启用、或服务缺少 `list / diagnose / logs / history / preview / apply` 时，本组件不会注册悬空工具；服务缺少 `evaluate` / `search` 时对应工具不注册。
- `cordis.patch.yml` 的 `cordis:group` 把 `local-models`、`local-profile`、`local-tune` 聚合在同一张插件卡下，三者可分别启停。
- 开发期在仓库根执行 `node scripts/link-dev.mjs --apply` 会把 `dsh-local-models`（含 `local-tune` 组件）以 `link:` 登记到 DSH 桌面 profile，随后在 profile 目录执行 `pnpm install` 并重启 DSH。
- 组件行展示元信息：`lib/tune/icon.svg`（自绘滑杆图标）、`locale/tune/zh.json` / `locale/tune/en.json`（标题「本地模型调优工具」与描述），在 `package.json` 里分别通过 `exports["./tune/icon"]` 与 `exports["./tune/locale/*.json"]` 暴露；工具标题/用途/模型说明同时写在 `package.json` 的 `dsh.tools`。

## 7 个工具

| 工具 | 用途 | 必填参数 | 可选参数（范围 / 默认） | 行为 |
|---|---|---|---|---|
| `local_model_status` | 状态总览 | — | `modelId` | 返回实时显存（名称/总量/空闲/后端）、可用预设起点，以及已配置模型的当前参数、运行状态、原生上下文上限和当前预算。只读 |
| `local_model_diagnose` | 诊断 | `modelId` | `historyLimit`（1–50，默认 10）、`logBytes`（256–65536，默认 8192） | 汇总当前参数/GPU/预算/实测曲线、中文**诊断信号**（OOM 日志、启动失败/崩溃、低速度或高 TTFT、预算超限、FA 关闭、kv=f16、parallel>1 等）、最近运行与请求错误、日志尾部及错误/OOM 行。只读 |
| `local_model_logs` | 读日志 | `modelId` | `logBytes`（256–65536，默认 8192）、`logGrep`（不区分大小写的正则）、`logLines`（1–200，默认 80） | 读取/过滤该模型日志尾部：字节数、正则过滤、最近 N 行、错误行与 OOM 探测。只读 |
| `local_model_history` | 运行历史 | — | `modelId`、`historyLimit`（1–100，默认 20）、`requestLimit`（0–20，默认 3） | 返回运行性能历史：状态/停止原因/错误、参数快照、用时、TTFT/速度 tokens/s、显存峰值、输入输出 tokens、最近请求错误。只读 |
| `local_model_tune` | 调参 | `modelId` | `preset`（`low-vram` / `balanced` / `long-context`）、`params`、`contextWindow`（快捷参数）、`maxTokens`（快捷参数）、`dryRun`、`start` | 不传 `preset`/`params` 时对比全部三个预设；传 `preset` 和/或 `params` + `dryRun:true` 只预览预算与改动；不设 `dryRun` 则保存配置（运行中会先停），`start:true` 保存后试启动并返回结果/启动日志尾部；`feasible=false` 拒绝写入 |
| `local_model_search` | 在线搜索模型 | `query` | `source`（`all` / `modelscope` / `huggingface`，默认 `all`）、`limit`（1–10，默认 5） | 搜索 ModelScope/HuggingFace GGUF 仓库，返回候选、量化档位、分片、mmproj，并补充 `destination`（默认目录）、`preDownloadCheck`、`instruction` 与 `ask` 选项；结果要求模型先检查当前可用工具/插件是否有下载器，没有必须先调用 `ask` 询问用户 |
| `local_model_eval` | 自动调参评测 | `modelId` | `candidates`（最多 8 个 `{label?, preset?, params?}`，缺省三预设）、`runs`（1–5，默认 2）、`prompt`、`maxTokens`（16–1024，默认 128） | 逐个预算校验→应用→启动→发固定基准提示→收集平均速度/TTFT/显存峰值/成功率，排序输出报告和推荐，落盘 `<stateDir>/tune-eval.json`，结束后恢复原参数与原运行状态；评测会真实起停模型并写入运行历史 |

工具输出同时有结构化 `data`（`{ ok, tool, data }`）与中文渲染文本（诊断信号、日志行、历史指标、参数改动、预算、试启动结果、搜索结果、评测报告），便于 Agent 直接引用。

### 在线模型搜索流程

1. `local_model_search` 只搜索不下载，返回 `candidates`（仓库、量化选项、文件列表、mmproj）和 `destination.directory`（默认 `<stateDir>/models/<suggestedId>/`，`suggestedId` 取首个候选仓库名 slug）。
2. 返回结果附带 `preDownloadCheck` 与 `instruction`：模型必须先检查当前可用工具/插件/本机命令里有没有下载器类能力；**有则按该下载器规范调用**，没有则**必须先调用 `ask` 工具询问用户**如何处理。`ask.options` 直接给出可选仓库/量化档位（最多 12 项），并附 mmproj 与目录两个追加问题。
3. 本包不提供内置下载工具；下载动作由已有的下载器工具或用户处理。

### 自定义参数 `params`（`local_model_tune`）

Agent 可只传自己判断需要改的字段（会校验类型与范围，未知字段拒绝）：

| 字段 | 取值 | 说明 |
|---|---|---|
| `contextWindow` | 2048–1048576 整数 | 上下文窗口 `-c` |
| `maxTokens` | 256–32768 整数 | 最大输出 tokens |
| `kvType` | `q8_0` / `f16` | KV 缓存量化 |
| `flashAttention` | `on` / `off` / `auto` | Flash Attention |
| `parallel` | 1–8 整数 | 并行槽位 `-np` |
| `ngl` | 0–999 整数 | GPU 层数 `-ngl` |
| `fit` | boolean | 是否启用自动适配 `--fit` |
| `extraArgs` | 字符串数组，首项须 `--` 开头、最多 32 项 | 追加给 llama-server 的启动参数（语义化字段优先） |
| `cpuMoe` | boolean | `--cpu-moe`：全部 MoE 专家放 CPU |
| `nCpuMoe` | 0–999 整数 | `--n-cpu-moe N`：前 N 层 MoE 专家放 CPU（`>0` 生效，与 `cpuMoe` 互斥） |
| `moeCacheMiB` | 0–1048576 整数 | `--moe-cache-mib N`：CPU 侧 MoE 专家的 GPU 缓存（MiB） |
| `moeCacheCpuShare` | 0–1 数字 | `--moe-cache-cpu-share F`：缓存满后未命中改由 CPU 计算的比例（需 `moeCacheMiB>0`） |
| `specType` | `none` 或投机类型/逗号组合 | `--spec-type`：`draft-mtp` / `draft-dflash` / `draft-dspark` / `draft-simple` / `draft-eagle3` / `draft-dflash2` / `draft-lilicorr` / `ngram-*` |
| `specDraftModel` | 字符串路径 | `-md` 草稿模型；`draft-simple/eagle3/dflash/dspark/dflash2/lilicorr` 必填，`draft-mtp` 可空 |
| `specDraftMax` / `specDraftMin` | 1–64 / 0–64 整数 | `--spec-draft-n-max` / `--spec-draft-n-min` |
| `specDraftNgl` / `specDraftUbatch` | 0–999 / 32–4096 整数 | `--spec-draft-ngl` / `--spec-draft-n-ubatch` |
| `specDraftCpuMoe` | boolean | `--spec-draft-cpu-moe`：草稿模型 MoE 专家放 CPU |
| `cacheRamMiB` | -1–1048576 整数 | `--cache-ram N`：主机内存提示缓存上限 MiB（-1 不限 / 0 关闭） |
| `ctxCheckpoints` | 0–1024 整数 | `--ctx-checkpoints N`：每路上下文检查点数量（0 关闭） |

- `preset` 与 `params` 可同时传入：先按预设生成参数，再由 `params` 覆盖；也可以不传 `preset` 纯自定义。
- 预算与可行性始终按最终参数重新计算（含 `kvType` / `flashAttention` / `parallel`），正式应用只接受 `feasible=true` 的方案。
- `contextWindow` / `maxTokens` 也可作为顶层快捷参数传给 `local_model_tune`，等价于 `params.contextWindow` / `params.maxTokens`。

### 三个预设（起点与对比项）

| id | 名称 | 基础参数 | 上下文 | 最大输出 |
|---|---|---|---|---|
| `low-vram` | 省显存 | `kvType=q8_0`、`flashAttention=on`、`parallel=1` | `min(8192, 可容纳上限)` | ≤ 2048 |
| `balanced` | 均衡 | 同上 | `min(32768, 可容纳上限)` | ≤ 4096 |
| `long-context` | 长上下文优先 | 同上 | 当前空闲显存能容纳的最大档（不超过原生上下文；原生未知时最多 262144） | ≤ 4096 |

- 预设只改 `kvType` / `flashAttention` / `parallel` / `contextWindow` / `maxTokens`，保留 `ngl`、`fit`、`extraArgs`、新增的 MoE/投机解码/缓存等语义化参数、`thinking`、`vision`、`mmproj`。
- 推荐上下文按 1024 对齐、下限 4096（原生上下文更小时按原生）；`maxTokens` 不超过上下文的 1/4 且 256–32768。
- 目标模型正在运行时，预算按「保存配置会先停掉它，从而回收自身显存占用」的口径计算；正式应用会真正先停模型再保存。

### 可行性判定

| 情况 | 预览 | 正式应用 |
|---|---|---|
| 显存预算可算出且放得下 | `feasible=true`，给出 `recommendedContextWindow` | 保存配置并返回改动/预算 |
| 显存预算可算出但连最低档也放不下 | `feasible=false`，`recommendedContextWindow=null`，`reason` 说明最多只能容纳多少 token | 抛出错误，不写配置、不停模型 |
| 显存预算或 GGUF 元数据不可用 | `feasible=false`，`reason=无法获取显存预算…`（`contextWindow` 给保守目标值供参考） | 拒绝写入 |
| 自定义 `contextWindow` 超出可容纳上限 | `feasible=false`，`budget.fits=false` | 拒绝写入 |
| 外部模型（配置了 `baseUrl`） | 不估算、不校验显存，明确拒绝调优 | 拒绝写入；`status`/`diagnose` 提示由外部程序管理 |

边界校验：`contextWindow` 必须为 2048–1048576 的整数；`maxTokens` 必须为 256–32768 的整数；`params` 未知字段/越界值都会返回明确错误；未知预设/未知模型/缺少 `modelId` 都会返回明确错误。

### 调用示例（Agent 视角）

```jsonc
// 1. 看有哪些模型和当前预算
{}  // local_model_status
// 2. 诊断：看信号 + 最近运行 + 日志尾部
{ "modelId": "qwen3.5-4b" }  // local_model_diagnose
// 3. 过滤日志（只要 error/oom）
{ "modelId": "qwen3.5-4b", "logGrep": "error|oom|out of memory" }  // local_model_logs
// 4. 查运行性能历史，对比速度/显存峰值
{ "modelId": "qwen3.5-4b", "historyLimit": 10 }  // local_model_history
// 5. 对比三个预设
{ "modelId": "qwen3.5-4b" }  // local_model_tune
// 6. 按诊断结果自定义调参并预览预算
{ "modelId": "qwen3.5-4b", "params": { "contextWindow": 16384, "kvType": "q8_0", "flashAttention": "on", "parallel": 1 }, "dryRun": true }  // local_model_tune
// 7. 应用自定义参数并试启动验证；失败会返回启动日志尾部，再回到 diagnose 迭代
{ "modelId": "qwen3.5-4b", "params": { "contextWindow": 16384 }, "start": true }  // local_model_tune
// 8. 以预设为起点再覆盖参数
{ "modelId": "qwen3.5-4b", "preset": "balanced", "params": { "maxTokens": 2048 }, "dryRun": true }  // local_model_tune
// 9. 在线搜索候选 GGUF（只搜索不下载，随后按 preDownloadCheck 检查下载器或 ask 用户）
{ "query": "Qwen3 4B GGUF", "limit": 5 }  // local_model_search
// 10. 批量评测三个预设各 2 次并排序
{ "modelId": "qwen3.5-4b", "runs": 2 }  // local_model_eval
```

## 文件

- `packages/dsh-local-models/lib/tune/index.js`：组件导出（`name = 'local-tune'` / `inject = ['tools', 'localModelsTuner']` / `apply`）、7 个工具的 schema、参数转发与中文渲染。
- `packages/dsh-local-models/lib/tune/icon.svg`：组件行图标（自绘滑杆）。
- `packages/dsh-local-models/locale/tune/zh.json`、`locale/tune/en.json`：组件行标题与描述。
- `packages/dsh-local-models/cordis.patch.yml`：`cordis:group` 中注册 `local-tune` 子组件。
- `packages/dsh-local-models/package.json`：`exports["./tune"]`、`exports["./tune/icon"]`、`exports["./tune/locale/*.json"]` 与 `dsh.tools` 工具清单。
- `packages/dsh-local-models/lib/manager.js`：`tuneList` / `tuneDiagnose` / `tuneLogs` / `tuneHistory` / `tunePreview` / `tuneApply` / `tuneEvaluate` / `modelSearch`。
- `packages/dsh-local-models/lib/tuner.js`：三个预设、自定义参数校验、预算重算。
- `packages/dsh-local-models/lib/tune-eval.js`：评测候选规范化、聚合统计与排序。

## 测试

```bash
node packages/dsh-local-models/test/verify.mjs tune
# 或在仓库根一次跑完全部（单包）测试
npm run verify
```

- `test/tune-tool.test.mjs`（5 项）：导出契约与 7 个工具 schema、注册与参数转发、服务缺失/禁用路径、status/tune 渲染、diagnose/logs/history 与 tune 试启动成功/失败渲染。
- `test/tune-integration.test.mjs`（1 项）：真实 `local-models` manager + 临时配置/GGUF + 假 GPU 的端到端 `status → tune(对比/预览/应用) → diagnose / logs / history → 自定义 params`。
- `test/tune-discovery.test.mjs`（1 项）：`local_model_search` 只注册搜索工具，结果附带 `preDownloadCheck`、`ask` 要求与默认目录。
- `test/tune-eval.test.mjs`（1 项）：自动调参评测的候选规范化、聚合统计与排序推荐。
- `test/tuner.test.mjs`（10 项）：预设解析、自定义参数覆盖、预算可行性、试启动与诊断/日志/历史集成。