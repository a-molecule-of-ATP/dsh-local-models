# dsh-local-tune

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](../../LICENSE)

把本地模型的「状态 / 诊断 / 日志 / 历史 / 调参」以及「在线搜索 / 下载」按用途拆成专注的 DSH Agent 工具：5 个调优工具 + 4 个在线模型工具。它不直接读写配置，也不重复实现显存预算：通过 Cordis 服务 `localModelsTuner` 调用 `dsh-local-models` 的后端能力（实时 GPU 探测 + 实测校准 + 实测曲线 + 日志/运行历史 + 本地下载器），让对话里的 Agent 完成 **搜索 → ask 确认 → 下载 → 诊断 → 自定义调参 → 试启动 → 再诊断** 的闭环，预设只作为起点。

## 依赖与安装

- 需要同时启用同仓库的 `dsh-local-models` 包（其运行时组件通过 `ctx.provide('localModelsTuner', { list, diagnose, logs, history, preview, apply })` 提供服务）。
- `lib/index.js` 声明 `inject = ['tools', 'localModelsTuner']`：本地模型插件未启用/未安装、或服务方法不全时本插件不会注册悬空工具。
- 开发期在仓库根执行 `node scripts/link-dev.mjs --apply` 会把 `dsh-local-models` 与 `dsh-local-tune` 一起以 `link:` 登记到 DSH 桌面 profile，随后在 profile 目录执行 `pnpm install` 并重启 DSH。

## 5 个工具

| 工具 | 用途 | 必填参数 | 可选参数 | 行为 |
|---|---|---|---|---|
| `local_model_status` | 状态总览 | — | `modelId` | 返回实时显存（名称/总量/空闲/后端）、可用预设起点，以及已配置模型的当前参数、运行状态、原生上下文上限和当前预算。只读 |
| `local_model_diagnose` | 诊断 | `modelId` | `historyLimit`、`logBytes` | 汇总当前参数/GPU/预算/实测曲线、中文**诊断信号**（OOM 日志、启动失败/崩溃、低速度或高 TTFT、预算超限、FA 关闭、kv=f16、parallel>1 等）、最近运行与请求错误、日志尾部及错误/OOM 行。只读 |
| `local_model_logs` | 读日志 | `modelId` | `logBytes`、`logGrep`、`logLines` | 读取/过滤该模型日志尾部：字节数、正则过滤、最近 N 行、错误行与 OOM 探测。只读 |
| `local_model_history` | 运行历史 | — | `modelId`、`historyLimit`、`requestLimit` | 返回运行性能历史：状态/停止原因/错误、参数快照、用时、TTFT/速度 tokens/s、显存峰值、输入输出 tokens、最近请求错误。只读 |
| `local_model_tune` | 调参 | `modelId` | `preset`、`params`、`contextWindow`、`maxTokens`、`dryRun`、`start` | 不传 `preset`/`params` 时对比全部三个预设；传 `preset` 和/或 `params` + `dryRun:true` 只预览预算与改动；不设 `dryRun` 则保存配置（运行中会先停），`start:true` 保存后试启动并返回结果/启动日志尾部；`feasible=false` 拒绝写入 |
| `local_model_search` | 在线搜索模型 | `query` | `source`（all/modelscope/huggingface）、`limit` | 搜索 ModelScope/HuggingFace GGUF 仓库，返回候选、量化档位、分片、mmproj 与默认下载目录；结果要求模型先检查当前可用工具/插件是否有下载器，没有必须先调用 `ask` 询问用户 |
| `local_model_download` | 下载模型 | `source`、`repo`、`files`、`confirmed` | `mmproj`、`modelId`、`dest` | 在用户通过 `ask` 确认后传 `confirmed:true`，调用本地后台下载器；默认落 `<stateDir>/models/<modelId>/`，主模型 `model.gguf`、分片保留原名、mmproj 存 `mmproj.gguf`；支持 `.part` 断点续传 |
| `local_model_download_status` | 下载进度 | — | `jobId` | 查看指定或最近下载任务状态、进度与错误 |
| `local_model_download_cancel` | 取消下载 | — | `jobId` | 取消进行中的下载任务，保留 `.part` 以便续传 |

工具输出同时有结构化 `data` 与中文渲染文本（诊断信号、日志行、历史指标、参数改动、预算、试启动结果、搜索结果与下载进度），便于 Agent 直接引用。

### 在线模型搜索与下载流程

1. `local_model_search` 只搜索不下载，返回 `candidates`（仓库、量化选项、文件列表、mmproj）和 `destination.directory`（默认 `<stateDir>/models/<id>/`）。
2. 返回结果附带 `preDownloadCheck` 与 `instruction`：模型必须先检查当前可用工具/插件里有没有下载器类能力；**有则按该下载器规范调用，没有则必须先调用 `ask` 工具询问用户**如何处理。返回的 `ask.options` 直接给出可选仓库/量化档位。
3. 用户通过 `ask` 确认仓库、文件、是否包含 mmproj 和目录后，调用 `local_model_download` 并传 `confirmed:true`；未确认会直接拒绝。
4. 用 `local_model_download_status` 查看进度；取消用 `local_model_download_cancel`。下载器支持 `.part` 断点续传与文件大小校验。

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
```

## 文件

- `lib/index.js`：插件导出（`name` / `inject` / `apply`）、5 个工具的 schema、参数转发与中文渲染。
- `cordis.patch.yml`：bundle 层，插入 `local-tune` 组件。
- `locale/zh.json`、`locale/en.json`：插件清单标题与描述。

## 测试

```bash
node packages/dsh-local-tune/test/verify.mjs
# 或在仓库根一次跑完两个包
npm run verify
```

- `test/tool.test.mjs`（5 项）：导出契约与 5 个工具 schema、注册与参数转发、服务缺失/禁用路径、status/tune 渲染、diagnose/logs/history 与 tune 试启动成功/失败渲染。
- `test/integration.test.mjs`（1 项）：真实 `dsh-local-models` manager + 临时配置/GGUF + 假 GPU 的端到端 `status → tune(对比/预览/应用) → diagnose / logs / history → 自定义 params`。