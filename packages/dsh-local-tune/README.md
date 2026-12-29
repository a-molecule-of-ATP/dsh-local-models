# dsh-local-tune

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](../../LICENSE)

把「会自己看日志调参的本地模型调优 Agent 工具」`local_model_tune` 包装成独立 DSH 插件包。它不直接读写配置，也不重复实现显存预算：通过 Cordis 服务 `localModelsTuner` 调用 `dsh-local-models` 的后端能力（实时 GPU 探测 + 实测校准 + 实测曲线 + 日志/运行历史），让对话里的 Agent 能完成 **诊断 → 自定义调参 → 试启动 → 再诊断** 的闭环，预设只作为起点与对比项。

## 依赖与安装

- 需要同时启用同仓库的 `dsh-local-models` 包（其运行时组件通过 `ctx.provide('localModelsTuner', { list, diagnose, logs, history, preview, apply })` 提供服务）。
- `lib/index.js` 声明 `inject = ['tools', 'localModelsTuner']`：本地模型插件未启用/未安装、或服务方法不全时本插件不会注册悬空工具。
- 开发期在仓库根执行 `node scripts/link-dev.mjs --apply` 会把 `dsh-local-models` 与 `dsh-local-tune` 一起以 `link:` 登记到 DSH 桌面 profile，随后在 profile 目录执行 `pnpm install` 并重启 DSH。

## 工具 `local_model_tune`

| action | 必填参数 | 可选参数 | 行为 |
|---|---|---|---|
| `list` | — | `modelId` | 返回实时显存（名称/总量/空闲/后端）、预设起点，以及每个已配置模型的当前参数（`contextWindow` / `maxTokens` / `kvType` / `flashAttention` / `parallel` / `ngl` / `fit` / `extraArgs`）、运行状态、原生上下文上限和当前预算 |
| `diagnose` | `modelId` | `historyLimit`、`logBytes`、`logLines`、`requestLimit` | 汇总诊断信息：当前模型参数、GPU/显存预算、实测曲线、可由 Agent 主动判断的中文**诊断信号**（OOM 日志、启动失败、低 TTFT/速度、超限预算、FA 关闭、kv=f16、parallel>1 等）、最近 N 条运行性能与最近请求错误、日志尾部及错误/OOM 关键词行、可调 `params` 字段说明。**不写配置** |
| `logs` | `modelId` | `logBytes`、`logGrep`、`logLines` | 读取/过滤该模型 llama-server 日志尾部：支持字节数、正则过滤、最近 N 行、错误/警告关键词行与 OOM/显存分配失败探测 |
| `history` | — | `modelId`、`historyLimit` | 返回运行性能历史：每次运行的状态/停止原因/错误、启动参数快照、用时、TTFT/速度 tokens/s、显存峰值、输入输出 tokens 与最近请求错误 |
| `preview` | `modelId` | `preset`、`params`、`contextWindow`、`maxTokens` | 计算目标方案但不写配置：给 `preset` 按预设生成，给 `params` 以当前参数为基底做自定义补丁（可与 `preset` 叠加，`params` 覆盖预设）；两者都不给时对比全部三个预设。返回推荐上下文、可调字段、改动明细、显存预算与 `feasible` 原因 |
| `apply` | `modelId`，且 `preset` / `params` / `contextWindow` 至少一项 | `maxTokens`、`dryRun`、`start` | 写入配置（复用 `saveModel`，运行中会先停再存）；`dryRun: true` 只预览不写不停；`start: true` 保存后在显存预算允许时试启动并等待就绪，成功返回 PID/端口/运行状态，失败返回 `startError` 与启动日志尾部（**配置保留**，便于再调参）。`feasible=false` 一律拒绝写入 |

工具输出同时有结构化 `data` 与中文渲染文本（诊断信号、日志行、历史指标、参数改动、预算、试启动结果），便于 Agent 直接引用并按需自定义调参。

### 自定义参数 `params`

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
| `extraArgs` | 字符串数组，首项须 `--` 开头、最多 32 项 | 追加给 llama-server 的启动参数 |

- `preset` 与 `params` 可同时传入：先按预设生成参数，再由 `params` 覆盖；也可以不传 `preset` 纯自定义。
- 预算与可行性始终按最终参数重新计算（含 `kvType` / `flashAttention` / `parallel`），`apply` 只接受 `feasible=true` 的方案。

### 三个预设（起点与对比项）

| id | 名称 | 基础参数 | 上下文 | 最大输出 |
|---|---|---|---|---|
| `low-vram` | 省显存 | `kvType=q8_0`、`flashAttention=on`、`parallel=1` | `min(8192, 可容纳上限)` | ≤ 2048 |
| `balanced` | 均衡 | 同上 | `min(32768, 可容纳上限)` | ≤ 4096 |
| `long-context` | 长上下文优先 | 同上 | 当前空闲显存能容纳的最大档（不超过原生上下文；原生未知时最多 262144） | ≤ 4096 |

- 预设只改 `kvType` / `flashAttention` / `parallel` / `contextWindow` / `maxTokens`，保留 `ngl`、`fit`、`extraArgs`、`thinking`、`vision`、`mmproj`。
- 推荐上下文按 1024 对齐、下限 4096（原生上下文更小时按原生）；`maxTokens` 不超过上下文的 1/4 且 256–32768。
- 目标模型正在运行时，预算按「保存配置会先停掉它，从而回收自身显存占用」的口径计算；`apply` 会真正先停模型再保存。

### 可行性判定

| 情况 | `preview` | `apply` |
|---|---|---|
| 显存预算可算出且放得下 | `feasible=true`，给出 `recommendedContextWindow` | 保存配置并返回改动/预算 |
| 显存预算可算出但连最低档也放不下 | `feasible=false`，`recommendedContextWindow=null`，`reason` 说明最多只能容纳多少 token | 抛出错误，不写配置、不停模型 |
| 显存预算或 GGUF 元数据不可用 | `feasible=false`，`reason=无法获取显存预算…`（`contextWindow` 给保守目标值供参考） | 拒绝写入 |
| 自定义 `contextWindow` 超出可容纳上限 | `feasible=false`，`budget.fits=false` | 拒绝写入 |

边界校验：`contextWindow` 必须为 2048–1048576 的整数；`maxTokens` 必须为 256–32768 的整数；`params` 未知字段/越界值都会返回明确错误；未知预设/未知模型/缺少 `modelId` 或调参参数都会返回明确错误。

### 调用示例（Agent 视角）

```jsonc
// 1. 看看有哪些模型
{ "action": "list" }
// 2. 诊断：看信号 + 最近运行 + 日志尾部
{ "action": "diagnose", "modelId": "qwen3.5-4b" }
// 3. 过滤日志（只要 error/oom）
{ "action": "logs", "modelId": "qwen3.5-4b", "logGrep": "error|oom|out of memory" }
// 4. 查运行性能历史，对比速度/显存峰值
{ "action": "history", "modelId": "qwen3.5-4b", "historyLimit": 10 }
// 5. 按诊断结果自定义调参并预览预算
{ "action": "preview", "modelId": "qwen3.5-4b", "params": { "contextWindow": 16384, "kvType": "q8_0", "flashAttention": "on", "parallel": 1 } }
// 6. 应用自定义参数并试启动验证；失败会返回启动日志尾部，再回到 diagnose 迭代
{ "action": "apply", "modelId": "qwen3.5-4b", "params": { "contextWindow": 16384 }, "start": true }
// 7. 以预设为起点再覆盖参数
{ "action": "apply", "modelId": "qwen3.5-4b", "preset": "balanced", "params": { "maxTokens": 2048 }, "dryRun": true }
```

## 文件

- `lib/index.js`：插件导出（`name` / `inject` / `apply`）、`local_model_tune` 工具 schema、参数转发与中文渲染（list/diagnose/logs/history/preview/apply）。
- `cordis.patch.yml`：bundle 层，插入 `local-tune` 组件。
- `locale/zh.json`、`locale/en.json`：插件清单标题与描述。

## 测试

```bash
node packages/dsh-local-tune/test/verify.mjs
# 或在仓库根一次跑完两个包
npm run verify
```

- `test/tool.test.mjs`（5 项）：导出契约与 schema、注册与 6 个 action 参数转发、服务缺失/禁用路径、list/preview/apply 渲染、diagnose/logs/history 与 apply 试启动成功/失败渲染。
- `test/integration.test.mjs`（1 项）：真实 `dsh-local-models` manager + 临时配置/GGUF + 假 GPU 的端到端 `list → preview → apply`，以及写日志后的 `diagnose / logs / history` 与自定义 `params` 预览/应用。