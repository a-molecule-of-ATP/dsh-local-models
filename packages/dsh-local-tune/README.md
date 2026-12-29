# dsh-local-tune

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](../../LICENSE)

把「参数预设 / 一键调优」包装成面向 Agent 的工具 `local_model_tune` 的 DSH 插件包。它不直接读写配置，也不重复实现显存预算：通过 Cordis 服务 `localModelsTuner` 调用 `dsh-local-models` 的后端能力（实时 GPU 探测 + 实测校准 + 实测曲线），让对话里的 Agent 能自主完成「看模型 → 比预算 → 应用预设」。

## 依赖与安装

- 需要同时启用同仓库的 `dsh-local-models` 包（其运行时组件通过 `ctx.provide('localModelsTuner', ...)` 提供服务）。
- `lib/index.js` 声明 `inject = ['tools', 'localModelsTuner']`：本地模型插件未启用/未安装时本插件不会激活，不会出现「工具已注册但调用时服务不存在」的悬空状态。
- 开发期在仓库根执行 `node scripts/link-dev.mjs --apply` 会把 `dsh-local-models` 与 `dsh-local-tune` 一起以 `link:` 登记到 DSH 桌面 profile，随后在 profile 目录执行 `pnpm install` 并重启 DSH。

## 工具 `local_model_tune`

| action | 必填参数 | 可选参数 | 行为 |
|---|---|---|---|
| `list` | — | `modelId` | 返回实时显存（名称/总量/空闲/后端）、可选预设，以及每个已配置模型的当前参数（`contextWindow` / `maxTokens` / `kvType` / `flashAttention` / `parallel` / `ngl` / `fit`）、运行状态、原生上下文上限和当前预算 |
| `preview` | `modelId` | `preset`、`contextWindow`、`maxTokens` | 按当前空闲显存为指定模型计算预设推荐：推荐上下文、参数改动、显存预算（预估占用/空闲/能否容纳/余量/最大可容纳上下文）；不传 `preset` 时对比全部三个预设。不写任何配置 |
| `apply` | `modelId`、`preset` | `contextWindow`、`maxTokens`、`dryRun` | 应用预设并保存配置；`dryRun: true` 只按 apply 口径返回预览，不写配置不停模型 |

工具输出同时有结构化 `data` 与中文渲染文本（模型、当前参数、改动、预算、可行性原因），便于 Agent 直接引用。

### 三个预设

| id | 名称 | 基础参数 | 上下文 | 最大输出 |
|---|---|---|---|---|
| `low-vram` | 省显存 | `kvType=q8_0`、`flashAttention=on`、`parallel=1` | `min(8192, 可容纳上限)` | ≤ 2048 |
| `balanced` | 均衡 | 同上 | `min(32768, 可容纳上限)` | ≤ 4096 |
| `long-context` | 长上下文优先 | 同上 | 当前空闲显存能容纳的最大档（不超过原生上下文；原生未知时最多 262144） | ≤ 4096 |

- 预设只改 `kvType` / `flashAttention` / `parallel` / `contextWindow` / `maxTokens`，保留 `ngl`、`fit`、`extraArgs`、`thinking`、`vision`、`mmproj`。
- 推荐上下文按 1024 对齐、下限 4096（原生上下文更小时按原生）；`maxTokens` 不超过上下文的 1/4 且 256–32768。
- 目标模型正在运行时，预算按「保存配置会先停掉它，从而回收自身显存占用」的口径计算；`apply` 会真正先停模型再保存，下次请求/手动启动时按新参数运行。

### 可行性判定

| 情况 | `preview` | `apply` |
|---|---|---|
| 显存预算可算出且放得下 | `feasible=true`，给出 `recommendedContextWindow` | 保存配置并返回改动/预算 |
| 显存预算可算出但连最低档也放不下 | `feasible=false`，`recommendedContextWindow=null`，`reason` 说明最多只能容纳多少 token | 抛出错误，不写配置、不停模型 |
| 显存预算或 GGUF 元数据不可用 | `feasible=false`，`reason=无法获取显存预算…`（`contextWindow` 给保守目标值供参考） | 拒绝写入 |
| 自定义 `contextWindow` 超出可容纳上限 | `feasible=false`，`budget.fits=false` | 拒绝写入 |

边界校验：`contextWindow` 必须为 2048–1048576 的整数；`maxTokens` 必须为 256–32768 的整数；未知预设/未知模型/缺少 `modelId` 或 `preset` 都会返回明确错误。

### 调用示例（Agent 视角）

```jsonc
// 1. 看看有哪些模型
{ "action": "list" }
// 2. 对比某模型的三个预设
{ "action": "preview", "modelId": "qwen3.5-4b" }
// 3. 应用均衡预设（先预览不保存）
{ "action": "apply", "modelId": "qwen3.5-4b", "preset": "balanced", "dryRun": true }
// 4. 正式应用省显存预设，并自定义上下文
{ "action": "apply", "modelId": "qwen3.5-4b", "preset": "low-vram", "contextWindow": 16384 }
```

## 文件

- `lib/index.js`：插件导出（`name` / `inject` / `apply`）、`local_model_tune` 工具 schema、参数转发与中文渲染。
- `cordis.patch.yml`：bundle 层，插入 `local-tune` 组件。
- `locale/zh.json`、`locale/en.json`：插件清单标题与描述。

## 测试

```bash
node packages/dsh-local-tune/test/verify.mjs
# 或在仓库根一次跑完两个包
npm run verify
```

- `test/tool.test.mjs`（4 项）：导出契约与 schema、注册与参数转发、服务缺失/禁用路径、list/preview/apply 渲染字段。
- `test/integration.test.mjs`（1 项）：真实 `dsh-local-models` manager + 临时配置/GGUF + 假 GPU 的端到端 `list → preview → apply`（含运行中模型停止、配置落盘）。