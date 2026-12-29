# dsh-local-models

DSH 本地模型插件（单包三组件）：`local-models` 组件管理 llama.cpp 引擎与本地 GGUF 模型并以 `local-native` provider 接入 DSH 对话；`local-profile` 组件（`dsh-local-models/profile`，原 `dsh-local-profile` 包）按模型裁剪工具集与系统提示词、采集 `catalog.json`；`local-tune` 组件（`dsh-local-models/tune`，原 `dsh-local-tune` 包）向 Agent 注册 7 个本地模型工具。

三个组件通过 `cordis.patch.yml` 的 `cordis:group` 挂在同一插件卡下，可分别启停。子路径组件各自导出图标与 locale（`./profile/icon`、`./tune/icon`，以及 `./profile/locale/*.json`、`./tune/locale/*.json`）——DSH 对子路径组件不会回退读取包根 `package.json`，缺少这些导出时组件行会退回显示模块名。三个图标均为本仓库自绘 SVG（`icon.svg`、`lib/profile/icon.svg`、`lib/tune/icon.svg`）。

总体结构与请求链路见仓库根 [`docs/assets/architecture.svg`](../../docs/assets/architecture.svg) 与 [`docs/assets/request-flow.svg`](../../docs/assets/request-flow.svg)。

## 安装

在仓库根执行：

```bash
node scripts/link-dev.mjs --apply
cd ~/.dsh/profiles/desktop && pnpm install
node scripts/seed-dev-state.mjs --apply
```

然后重启 DSH 桌面端。插件页会出现独立标签「本地模型」。

## 数据与目录

- 配置：`${DSH_HOME:-~/.dsh}/local-models/config.json`
- 清单：`${DSH_HOME:-~/.dsh}/local-models/catalog.json`（由精简层组件 `local-profile` 写入，面板读取）
- 日志：`${DSH_HOME:-~/.dsh}/local-models/logs/<id>.log`（启动前超 5 MiB 轮转）、`plugin.log`（超 2 MiB 轮转）
- 模型库：`<stateDir>/models/<id>/`——单个模型为 `model.gguf`，分片保留原文件名（`*-00001-of-0000N.gguf` 等），可选 `mmproj.gguf`，并写 `model.json`（来源、能力、分片、是否复制）；同盘硬链接、跨盘回退复制（先检查剩余空间）
- 托管引擎：`<stateDir>/runtime/<dirName>/`（如 `b13526-cuda13.5-x64`）；`.downloads/` 存 zip 与 `.part`（可续传），`.install.json` 为安装完成标记
- 测试可用 `DSH_LOCAL_MODELS_STATE_DIR` 覆盖状态目录。

```json
{
  "version": 1,
  "enginePath": "D:/llama-poc/engine/llama-server.exe",
  "idleMinutes": 10,
  "autoStartOnRequest": true,
  "prewarmEngine": true,
  "models": [
    {
      "id": "qwen3.5-4b",
      "name": "Qwen3.5 4B 视觉",
      "gguf": "C:/models/qwen3.5-4b.gguf",
      "mmproj": "C:/models/qwen3.5-4b-mmproj.gguf",
      "contextWindow": 32768,
      "maxTokens": 4096,
      "vision": true,
      "thinking": "toggle",
      "ngl": 99,
      "fit": false,
      "flashAttention": "on",
      "kvType": "q8_0",
      "parallel": 1,
      "imageMinTokens": null,
      "imageMaxTokens": null,
      "extraArgs": []
    }
  ],
  "toolProfiles": {
    "deepseek-r1-8b": { "allow": ["read", "grep", "glob"], "keepMeta": ["context:file-reference"] }
  },
  "toolPresets": [{ "id": "tp-1a2b3c4d", "name": "识图精简", "tools": ["read_image", "read"] }],
  "sectionPresets": [{ "id": "sp-5e6f7a8b", "name": "全撤回", "sections": [] }]
}
```

`toolProfiles` 是面板保存的按模型覆盖：`allow` 非空才生效（空数组保存等于删除覆盖、回退默认，面板禁止保存零工具）；
`keepMeta` 显式给出数组即生效，`[]` 表示撤回全部独立说明段；`agentInstructions` 可选 `'keep' | 'hide'`，对应「保留的说明段」卡底部的工作区指令注入开关（宿主 `@deepseek-ai/dsh-agent-instructions` 注入的 `AGENTS.md` 等 `agent-instructions` 消息，默认 `hide`）。工具名只做字符正则校验，不再限定 9 个名字；
预设全局共享，每类最多 30 个、名称 1–32 字（同名保存覆盖）。

字段规则：

- `id`：`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`。
- `contextWindow`：2048–1048576，对应 llama-server `-c`。
- `maxTokens`：256–32768，对应请求 `max_tokens` 与 DSH `defaultMaxTokens`。
- `thinking`：`toggle`（Qwen，提供 off/low 思考档）、`always`（R1，不提供关思考档）、`none`。
- `ngl`：0–999，默认 99；`fit:true` 时使用 `--fit on` 并省略 `-ngl`。
- `flashAttention`：`on / off / auto`；`kvType`：`q8_0 / f16`；`parallel`：1–8。
- `imageMinTokens`（0–4096）/ `imageMaxTokens`（0–8192）：视觉模型的图片 token 预算，可留空；步进 256。
- `mmproj` 非空时通常同时设 `vision: true`。
- `extraArgs`：第一项须以 `--` 开头，后续项可以是参数值；最多 32 项。
- 一等语义化高级参数（推荐优先于手写 `extraArgs`；面板「高级模型设置」与 `local_model_tune` 均支持，默认不写回配置）：
  - MoE 专家放置/缓存：`cpuMoe`（`--cpu-moe`）、`nCpuMoe`（`--n-cpu-moe N`，与 `cpuMoe` 互斥）、`moeCacheMiB`（`--moe-cache-mib N`）、`moeCacheCpuShare`（`--moe-cache-cpu-share F`，需 `moeCacheMiB>0`）。
  - 投机解码：`specType`（`--spec-type`，支持 `draft-simple`/`draft-eagle3`/`draft-mtp`/`draft-dflash`/`draft-dspark`/`draft-dflash2`/`draft-lilicorr`/`ngram-simple`/`ngram-map-k`/`ngram-map-k4v`/`ngram-mod`/`ngram-cache`，可逗号组合；`none`/空=关闭）、`specDraftModel`（`-md`，`draft-simple/eagle3/dflash/dspark/dflash2/lilicorr` 必填，`draft-mtp` 可空）、`specDraftMax`（`--spec-draft-n-max`）、`specDraftMin`（`--spec-draft-n-min`）、`specDraftNgl`（`--spec-draft-ngl`）、`specDraftUbatch`（`--spec-draft-n-ubatch`）、`specDraftCpuMoe`（`--spec-draft-cpu-moe`）。
  - 主机内存提示缓存：`cacheRamMiB`（`--cache-ram`，`-1` 不限 / `0` 关闭）、`ctxCheckpoints`（`--ctx-checkpoints`，`0` 关闭）。

## 显存预算

设置页会读取 GGUF 头部元数据（层数、KV heads、key/value length、Qwen3.5 全注意力间隔），按以下公式估算：

```text
权重 + mmproj + KV(q8_0/f16) + 安全余量
```

- Qwen3.5 是混合注意力，只计算每 `full_attention_interval` 层出现的完整 KV 缓存；
- 视觉模型额外留 512 MiB 投影/计算缓冲，其余模型留 128 MiB 安全余量；
- GPU 总/空闲显存按平台探测（5 秒缓存）：Windows/Linux NVIDIA 用 `nvidia-smi`；Linux AMD 依次尝试 `rocm-smi --json` 与 `/sys/class/drm/cardN/device/mem_info_vram_*`（DRM sysfs）；macOS Apple Silicon 走统一内存口径（`sysctl hw.memsize` + `vm_stat` 可用页，返回 `vendor='apple'` / `backend='metal'` / `unifiedMemory=true`，预算安全余量提高为总内存 12%、最小 2048 / 最大 8192 MiB）；Windows 非 NVIDIA 仅在装有 `rocm-smi` 时可探测，否则返回 null。模型启动、停止、保存/删除触发的停止、空闲自动卸载后都会使该缓存失效（`invalidateGpuCache`）：停止路径会先强制记录运行时的低空闲基线，停完从 60ms 起以 100ms 间隔强制重探，空闲相对基线回升 ≥32 MiB（显存已释放）立即返回（通常约百余毫秒，最长等 700ms）；没等到回升则清掉缓存而不缓存偏低值，让下一次刷新立刻重探，避免「已停止」状态沿用旧低空闲或把偏低值锁 5 秒。例外：一键实测每档起服前读空闲显存（`readFreeMiB`）也强制刷新并忽略 stale 值；
- **预算按当前实时空闲显存估算**（`budgetBasis`：`basisFreeMiB = liveFreeMiB = 实时空闲`）：**显存预算允许时允许多个托管模型同时驻留**。启动新模型前不再停掉其它模型，而是强制刷新 GPU 空闲值，用当前剩余空闲（其它运行中模型的占用已在 `nvidia-smi` 实时空闲里扣除，不再加回）校验新模型是否放得下；放得下就并行启动，放不下才报 `VRAM_INSUFFICIENT` 并保留原运行中的模型。
  停着的模型直接与实时空闲比较 `fits` / 建议上下文；其他程序/其它运行中模型占用照常反映在实时空闲里。引擎卡显示实时空闲并列出所有运行中的模型（`engine.runningModelIds`，`runningModelId` 保留为首个以兼容旧调用）。`supervisor` 内部按模型 id 维护独立运行实例、端口与日志，空闲卸载仍逐个模型独立判断；一键实测（probe）仍会先停其它托管模型。
  运行中的每个模型各自走运行分支：显存使用情况按各自 PID 实测展示，`fitContextWindow` / 建议档按「实时空闲 + 本模型实测占用」这一可用基线重算（见下条）。
- 预计超过空闲基线时，设置页会标红并建议一个更小的上下文。
- 建议上下文 `suggestedContextWindow` 只在能容下面板最小档 4K 时给出（按 1K 向下对齐；有实测曲线时按曲线预测档给出），连 4K 都放不下时为 `null`，面板不显示「应用建议上下文」按钮，提示改用更小模型或关闭占用程序；上下文滑轨的档位上限若因空闲不足收缩到当前配置值以下，会把上限扩展到当前值并把当前值并入档位（不再把 24K 钉在 8K 末端标成自定义）。
- **语义化高级参数纳入预算与历史**：`estimateModelVram` 计入草稿模型文件权重（+128 MiB 保守缓冲）、MoE 卸载节省（GGUF 声明 `expert_count` 时，`cpuMoe` 保守按主权重 75%、`nCpuMoe` 按层数比例扣减，最多扣 85%）、MoE GPU 缓存（`moeCacheMiB × (1 - moeCacheCpuShare)` 计入 runtime）；`cacheRamMiB` 与 `ctxCheckpoints × 每检查点一份 KV` 计入 `hostMemoryMiB` 并在面板标注「不计入显存」；`gpu-process` 实测校准时不再重复加减这些项。运行历史 `runParamsOf` 已快照全部语义字段，面板 `runParamsSummary` 展示并参与按参数分组对比。注意 MoE 卸载节省为保守估算，实际仍以 llama-server 实测为准。
- **运行中按实测值运算并展示显存使用情况**：模型处于运行/启动/停止中（`budget.running === true`）时不做静态启动预算判定，而是以 PID 实测显存 `measuredTotalMiB`（nvidia-smi / Windows PDH）作为 `estimatedMiB` 参与计算：权重、KV 取实测校准后的值（无校准用静态估算），计算与运行 = 实测占用 − 权重 − KV（实测值已含真实开销，不再叠安全余量），其他占用 = 总计 − 实测占用 − 空闲；前端据此画显存条（权重 / KV / 计算与运行 / 其他占用，剩余底色为空闲）并显示「运行中 · 实测占用 X MiB（占总计 %）· 已用 X / 空闲 Y / 总计 Z」及分段明细。取不到 PID 实测时退回实测校准估算（`measuredBy: 'calibration'`）；两者都没有时 `estimatedMiB` 为 `null`，只显示提示文字。运行中的 `fitContextWindow` / `suggestedContextWindow` 按「可用显存 = 实时空闲 + 本模型实测占用」（`basisFreeMiB`，即停掉自己后可回收的量）重算，避免拿被自己占掉的空闲（如 1148 MiB）把正在跑的 24K 判成「超出可用显存 / 不足以容纳 4K」。

## 一键实测上下文（probe）

- **入口**：详情卡上下文行「可用线 ≥ N t/s」输入框（`min 5 / step 5`，默认 30，按次随请求传入）+「一键实测 / 取消实测 / 实测中 x/y」按钮；实测中其余操作禁用，完成后提示「实测完成：可用最大上下文 …，已回填本模型并保存。」并清掉之前残留的「显存不足，无法启动」错误横幅。回填保存后，面板草稿若原本干净（等于旧保存值）会自动跟随新的 `contextWindow`（编辑中的草稿不覆盖），不再停在旧值并标成「自定义」。
- **启动校验同口径**：`manager.start` 的显存校验与面板一致——`estimateModelVram` 静态估算再叠加 `probeBudgetOverlay` 实测曲线覆盖；不会出现面板显示「可容纳 7241 / 空闲 7899」、点启动却按静态估算报「需要 8580 无法启动」的矛盾。
- **选档** `lib/context-probe.js`：候选档为 `4096…147456` 且不超过模型原生上下文（由 `startProbe` 从 GGUF 元数据读取）；先探保守锚点（严格低于当前 `contextWindow` 的最高档），成功则指数步长上探到首个失败档，再在 `(最后成功档, 首个失败档)` 内二分收敛；锚点失败则向下收敛。取消/异常时返回已确认的最大可行档。
- **逐档判定** `lib/probe-manager.js` `defaultProbe`：起前先停其他模型 → 读一次起服前空闲显存 `readFreeMiB` → `supervisor.start({...model, contextWindow: ctx})` → 读 `calibration.json` 该档记录：`offloadedLayers < totalLayers` 判层溢出；未溢出则真发一次短生成请求测吞吐（`/completion`，32 token，60s 超时），`< 可用线` 判不可行；超时/请求失败取不到吞吐时保守跳过测速。每次探测结束 `finally` 都停掉该档进程。
- **环境提示 `envWarning`**：某档测速没过线但层未溢出时，用已采可行档（未溢出且够快，`totalMiB` 可信）中低于该档的最近两点线性外推该档显存需求；若起服前空闲显存 `< 外推需求`，判为环境被抢（WDDM 挤 KV 塌速）而非档位真不行，记入 `envLowFreeContexts`；`done` 收尾时若有命中则 `state.probeJob.envWarning` 挂出中文提示，前端在完成提示后换行展示。`readFreeMiB` 取不到值（`null`/`undefined`/空串，或 nvidia-smi 失败返回 stale）时不据此判环境，避免把「读不到」当成 0 MiB 误报。空闲充足时纯慢档不挂提示。
- **曲线固化** `lib/probe-results.js`：可行档的实测显存点（`context → totalMiB`，带 `tokensPerSec`）按最小二乘拟合为 `MiB = intercept + slope × ctx`，按「模型 id + 去 ctx 参数签名」存到 `<stateDir>/probe-results.json`（改变 kvType/parallel/后端等签名才换键）；取消/异常时已采到的点也会落盘。`probeBudgetOverlay` 用曲线 + 实时空闲反推推荐档，预算条在有曲线时改走曲线口径；曲线预测字段合并进 `models[].budget`（如 `fitContextWindow`），最近一次实测曲线见 `state.probeJob.curve`。

## 外部进程模型（直接接入已有 OpenAI 兼容服务）

- 模型配置新增可选字段 `baseUrl`（如 `http://127.0.0.1:8080` 或 `http://127.0.0.1:11434/v1`，保存时归一化去掉末尾 `/v1`）与可选 `remoteModel`（请求体 `model` 字段，留空用模型 id）。`baseUrl` 非空即**外部模型**：`gguf` 可为空，视觉模型可不带本地 `mmproj`，面板高级设置中可直接填写地址（已有模型改填 `baseUrl` 即切换为外部接入）。
- 外部模型**不由本插件启动/结束**：默认视为可直接接入，`ensureRunning` 直接返回 `{ baseUrl: '<baseUrl>/v1', contextWindow }`，适配器把请求 POST 到 `${baseUrl}/v1/chat/completions`；不占 `supervisor` 运行槽、不参与空闲卸载、不写入运行历史。面板「启动」= 请求 `GET ${baseUrl}/v1/models` 校验端点可达并接入，失败标记 `runtime.state='error'` 并记录 `lastError`；「停止」只在本插件内停用该模型的请求路由，**不会结束外部进程**；再次「启动」或重启 DSH 后可重新接入。保存/删除外部配置同样不会触达外部进程。
- 显存：外部进程由外部程序管理，`budget.external=true`、`fits=null`，不做静态估算与显存预算校验（面板显示「外部服务 · 不校验预算」及系统实时空闲/总计）。`supervisor` 中托管模型混跑时仍按实时空闲校验托管模型；外部进程本身占用的显存自然反映在实时空闲里。
- 外部模型不支持一键实测（probe）、移入模型库与参数调优（`local_model_tune` 的 apply 会明确拒绝；diagnose/status 会提示外部模型不归插件管理）。

## 默认启动参数

```text
-m <gguf> [--mmproj <mmproj>] -c <contextWindow>
[-ngl <ngl> | --fit on] [-fa on|off] -ctk <kvType> -ctv <kvType> -np <parallel>
[--image-min-tokens <n> --image-max-tokens <n>]
--host 127.0.0.1 --port <随机空闲端口> --jinja --no-webui --metrics
```

引擎路径、GGUF 或 mmproj 不存在时会明确报错；不会静默回退 CPU。启动后轮询 `/v1/models`，最多等待 120 秒。Windows 停止使用 `taskkill /PID <pid> /T /F`；macOS/Linux 以 `detached:true` 建独立进程组，停止先向 `-pid` 组发 `SIGTERM`，8 秒未退出再发 `SIGKILL`，组不存在时回落单 PID。DSH 退出或插件释放时会清理进程。
- **启动预热引擎**：全局设置 `prewarmEngine`（默认 true，面板「DSH 启动时预热引擎」）开启后，插件 `apply` 收到 `ready`（或 1.5 秒兜底定时器）时在后台执行 `llama-server --list-devices` 预热可执行文件与 CUDA/Metal/Vulkan 后端设备枚举；旧构建不支持该参数时回退 `--version`。**不加载模型、不启动模型进程、不占显存**；失败只记日志，不影响后续按需启动。

## DSH 适配器

![请求与调优链路](../../docs/assets/request-flow.svg)

- provider：`local-native`；选择器分组：`本地模型（llama.cpp）`。
- `listModels`：列出配置中的所有模型，视觉模型为 `['text','image']`，其余为 `['text']`。
- `resolveModel`：返回真实 `contextWindow`、`defaultMaxTokens`、Qwen 的 off/low 思考档；R1 不声明思考档。
- `stream`：托管模型 POST `http://127.0.0.1:<port>/v1/chat/completions`，把 OpenAI 兼容 SSE 翻译为 DSH `StreamChunk`；外部模型 POST `${baseUrl}/v1/chat/completions`（`model` 取 `remoteModel || id`）。
- 支持文本 delta、`reasoning_content`、工具调用分片、usage 先于 finish、`stop/length/tool_calls` 映射、abort 与错误 finish。
- 图片通过 `ctx.attachments.readImage` 读取，统一交给 `lib/image-transcode.js` 预处理：静态 PNG/JPEG 且长边 ≤1536 原样直通；静态 WebP/GIF 转白底 RGB PNG；动图 GIF/WebP/APNG 均匀抽帧（默认最多 6 帧、硬上限 16 帧，长边 ≤1024）后以多个 `image_url` 下发，并写 `[vision]` 日志。转码优先使用随包内嵌 `sharp`（win32-x64）；sharp 不可用时回退外部工具链：Linux/Windows 尝试 ImageMagick `magick`/`convert`、ffmpeg，macOS 依次尝试 `sips`、ImageMagick、ffmpeg；全部不可用才降级为「图片未附带」占位文本，不影响插件加载与对话。

## 会话 preset 与长会话压缩

- **为什么需要**：DSH 的 `compaction-basic` 在 agent preset 内是隔离实例，profile 根级的 `- id: compaction-basic` 配置不会被它读取；其默认 `headroomTokens = maxTokens = 65536` 大于本地模型上下文窗口（20K/32K），导致自动压缩永不触发、手动 `/compact` 也会因摘要被截断而失败。
- **插件自带的 preset**：`apply()` 时通过宿主 `agentPresets` 服务注册 `local-models`（显示名「本地模型」）。插件清单与内置 `ptc` 对齐（`lib/local-preset.js`），其中 `compaction-basic` 内联的 `modelPolicies` **按当前配置里的本地模型动态生成**（不是内置固定名单）：
  每个模型一条 `{ provider: 'local-native', model, headroomTokens, maxTokens }`，取模型 `maxTokens`（封顶 `min(8192, 上下文窗口/4)`，下限 512），`headroomTokens = maxTokens`。
  保存/删除模型后自动注销并重建；不改用户 profile、不动官方 preset；插件释放时注销。
- **按模型自动切换（不改全局默认）**：插件监听宿主 `agent/created`、`session/event`（`model/selection`）与 `agent/disposed`：
  新建或空白会话选中 `local-native` 模型时，自动调用 `agentPresets.select(agent, 'local-models')`；在首轮开始前切回云端模型时，自动还原到进入前的 preset（默认回退 `agentPresets.defaultId`）。
  已开始首轮的会话会被 registry 以 `agent-preset/locked` 拒绝，插件静默跳过；`agent-preset-registry.selectedDefault` 与 `default` 始终不改，云端会话保持原有 preset。
- **手动压缩提示**：手动 `/compact` 会把整段会话重放给模型做摘要；当会话接近上下文窗口上限时剩余输出空间不足，即使压缩策略正确也会报「summarization truncated at the token cap」。请在占用明显低于窗口时手动压缩，或依赖自动压缩（R1 20K 约 12K 触发、4B/9B 32K 约 24K 触发）。
- **HMR 兜底**：热重载旧实例未及注销时，插件会清理同 id 的残留定义后再注册（`globalThis[Symbol.for('dsh-local-models.preset-unregister')]` 保存当前 unregister）。

## 面板与白名单

- **布局**：页头 → 一级页签 **引擎 / 模型 / 模型库 / 历史**（下划线样式，默认「模型」；切换仅用 `hidden` 显隐，所有卡片保持挂载，草稿与轮询不丢）→ 状态消息条（加载 / 空态 / 错误）→ 各页签内容：
  - **引擎**：引擎状态卡（实时 GPU、托管引擎列表、下载引擎）与引擎路径、自动启动、预热引擎、全局空闲卸载设置。
  - **模型**：横向模型条（每个已配置模型一张小卡，点击切换）→ 当前模型内的二级页签 **运行与上下文 / 工具权限**；「运行与上下文」包含选中模型详情（预算 / 上下文 / 高级设置 / 启停删）与本地模型 preset 卡（注册状态 / 自动切换说明）。
  - **工具权限**：「允许的工具」「保留的说明段」两张卡与底部操作条；工具网格按 `@container` 容器宽度显示 1 / 2 / 3 列（430px / 660px 断点），长工具名用 `minmax(0, 1fr)` 防止溢出。
  - **模型库**：模型库磁盘管理卡片；**历史**：运行性能历史卡片。
  上下文行（`.dsh-lm-ctx-head`）右侧控件分两组：`.dsh-lm-ctx-tools`（可用线输入框 + 推荐最大 + 一键实测 / 取消实测）与 `.dsh-lm-ctx-save`（未保存标记 + 撤销 + 保存 + 确认取消，左侧有分隔线）；行本身允许换行（`flex-wrap: wrap`），窄面板下两组换到下一行。实测完成提示 `.dsh-lm-ctx-preview` 使用 `white-space: pre-line`，`envWarning` 以换行展示。
- **来源图标**：除本仓库自绘的组件图标（包根 `icon.svg`、`lib/profile/icon.svg`、`lib/tune/icon.svg`）外，不在本包内置或复制任何第三方品牌/插件图标。DSH 核心分组运行时 `require('@deepseek-ai/dsh-client-ui-primitives/client').FishLogo` 渲染宿主官方鲸鱼标；托管引擎列表不显示来源图标；插件分组通过本机桥 `/api/dsh-local-models/plugin-icon` 运行时读取该插件自己包里的 `icon` / `exports["./icon"]` 文件并返回 data URL，读不到或加载失败时回退圆点。
- **清单来源**：`state.whitelist.catalog` 读取自 `catalog.json` 并注解来源（`DSH 核心 · 原生内置` / 各插件）、中文释义。归属优先级：① 插件 `package.json` 的 `dsh.tools` / `cordis.tools` 显式声明（来源徽标「声明」）；② MCP 命名 `mcp__<server>__<tool>` 归入 `MCP · <server>`（「MCP」）；③ 源码 `name: '<tool>'` 字面量扫描（`owner-cache.json` 缓存，来源徽标「推断」）；④ 静态词典命中（「词典」）。显示名优先采用宿主 Loader `pluginInventory.list()` 解析后的 `meta.title`，其次 `locale/zh.json` 的 `meta.title`、`dsh.title` 或含中文的 `package.description` 首句；Loader 可用时以其已加载模块过滤 `node_modules` 扫描，不可用时自动回退全量扫描。MCP 与插件都可写 `dsh.tools`，归属冲突时标为未记录，不按 `guidance.section` 猜测。简述回退宿主 `description` 首句（完整描述在 title 悬浮）。`node scripts/audit-catalog.mjs` 按同一标注逻辑审计未归类项；
  `locked: true` 表示宿主自注册、`restrict` 拿不掉（如 `cua_run_code`），面板禁用勾选并标注「宿主自注册 · 不可移除」；
  说明：`whitelist.models` 按当前配置模型动态生成——三个内置 id 保持原默认值；自定义模型按 `profileId` 取 `vision-ocr` / `long-reason` / `text-code` 默认集（`validateModel` 缺省：`vision=true` → `vision-ocr`，否则 `text-code`，内置 R1 仍为 `long-reason`）；`toolProfiles` 按模型 id 保存。
  其余工具只以勾选表示是否启用（`visible` 是最近一次本地模型拼装的全局快照，可能来自另一个档位，不能当作「当前不可用」展示）。
- **说明段预览**：每个说明段行末有 `预览` 按钮，弹窗展示最近一次 `system-prompt/assemble` 置空前采集的原文；
  条件性说明段（如未进入计划模式时的 `plan:status`、无 MCP 服务器时的 `mcp-resource-servers`、未启用对应工具时的 `tool:*`）本次拼装没有正文，显示「本次为空」而不出预览按钮。
- **分组交互**：按来源插件分组，首组默认展开；组头三态复选框（整组全选 / 清空，半选显示横杠）；`展开全部 / 收起全部`；
  搜索按名称 / 中文 / 来源过滤并强制展开；工具卡额外有 `清空全部勾选`、`只看已勾选`；说明段两列紧凑网格并显示原文字数。
- **预设**：工具卡与说明段卡各有一排用途预设（工具：日常对话 / 识图 OCR / 编程 / 网页调研 / 全部启用；说明段：仅元信息 / 元信息 + 工具说明 / 全部保留 / 全部撤回）。
  点 `+ 保存为预设` 把当前勾选存为用户预设（同名覆盖），用户预设可改名 / 删除；内置预设不可改，名称不可占用。预设只影响当前模型的草稿，保存白名单后才写入 `toolProfiles`。
- **工作区指令注入开关**：`保留的说明段` 卡底部新增「保留工作区指令注入」复选框（`data-role="agent-instructions-toggle"`），按模型保存 `agentInstructions: 'keep' | 'hide'`；默认不把宿主注入的 `~/.dsh/AGENTS.md` / 项目 `AGENTS.md`（`<system-reminder>` 消息）发给本地模型，勾选后保留，未保存改动同样计入白名单草稿拦截；
- **草稿与保存**：各模型草稿互不影响；`保存白名单` 只提交当前模型的 `{ allow, keepMeta, agentInstructions }`（未改动、零工具时禁用，零工具时显示「至少保留一个工具」）；
  `恢复默认` 发送 `{ toolProfiles: { [模型]: null } }` 删除覆盖；`刷新清单` 重新拉 `/state`。保存后 `local-profile` 组件在下个轮询周期热生效，无需重启 DSH。
- **样式约束**：`client.js` 只注入 `.dsh-lm-*` 作用域 CSS，仅使用 16 个已核实的 `--dsw-alias-*` 令牌；禁用原生 `<select>/<option>`；内联 style 只用于预算条宽度百分比。一级页签显式 `flex: 0 0 auto` + 内容宽度，避免被宿主的 `tablist/tab` 全局样式均分拉伸。

## 精简层组件（local-profile）

- **入口**：`package.json` 的 `exports["./profile"] → ./lib/profile/index.js`（apply 装配；`collector.js` 放纯映射/采集/默认配置/白名单选择函数，并全部经 index 重新导出）；`cordis.patch.yml` 用 `cordis:group` 聚合 `local-models`（`dsh-local-models`）、`local-profile`（`dsh-local-models/profile`，`inject: [tools, systemPrompt, agents]`）与 `local-tune`（`dsh-local-models/tune`，`inject: [tools, localModelsTuner]`）。三个组件可分别启停。
- **展示元信息**：`lib/profile/icon.svg`（漏斗 = 精简）、`locale/profile/zh.json` / `en.json`，分别通过 `exports["./profile/icon"]` 与 `exports["./profile/locale/*.json"]` 暴露。
- **默认工具集**（`DEFAULT_PROFILES`，`tools.restrict({ allow })`；未命中原样放行）：
  | profile | 模型 | 允许工具 | 用途 |
  |---|---|---|---|
  | `vision-ocr` | `local-native/qwen3.5-4b` | `read_image`, `read`, `grep`, `glob`, `im_read`, `im_history` | 图片 OCR / 截图识别 |
  | `long-reason` | `local-native/deepseek-r1-8b*` | `read`, `grep`, `glob`, `im_read`, `im_history`, `web_fetch`, `read_mcp_resource` | 长文压缩 / 摘要 |
  | `text-code` | `local-native/qwen3.5-9b` | 上列 + `skill` | 中文与代码初筛 |
  自定义 `local-native` 模型按 `config.json` 的 `profileId` 选模板（缺省 `vision` → `vision-ocr`、`thinking=always` → `long-reason`，否则 `text-code`）。
- **白名单与拼装**：`system-prompt/assemble` 只保留 `keepMeta`（默认 `context:file-reference`）与白名单工具对应的 `tool:<name>` 段，并与 `context.toolStep.declarations` 取交集，其余段 `text: ''` 置空撤回（`complete:true` 跳过）；不注入任何自写提示词。
- **消息过滤**（`agent/pre-step`，`{ global: true, prepend: true }`，先 `await next()` 再处理最终 `decision.messages`）：过滤 `skill-catalog` 与 `agent-instructions`（宿主 `@deepseek-ai/dsh-agent-instructions` 注入的 `AGENTS.md` 等，profile 显式 `agentInstructions: { mode: 'keep' }` 才保留）；`dropContexts` 默认 3 项。
- **清单采集**：把已安装/可见工具与说明段写入 `<stateDir>/catalog.json`（去抖 120ms、原子写）；写前由 `lib/profile/owner-discovery.js` 扫描 profile 已安装插件源码的 `name: '<tool>'` 声明，唯一命中写入 `ownerPackage`（缓存 `<stateDir>/owner-cache.json`）。
- **面板覆盖**：`config.json` 的 `toolProfiles[模型 id]` 覆盖 `allow` / `keepMeta` / `agentInstructions`；优先级 `DEFAULT_PROFILES ← cordis.patch.yml config.profiles ← 面板 toolProfiles`；轮询 2s，签名变化才重装 `tools.restrict`。
- **配置**（`cordis.patch.yml` 的 `local-profile.config`，可选）：`enabled` / `logPath` / `onUnmatched` / `profiles`；默认日志 `~/.dsh/local-llm/profile.log`（2 MiB 轮转）。参考模板：`presets/profiles.default.yml` 与 `presets/prompts/`。
- **测试**：`test/profile.test.mjs`（27）、`test/profile-catalog.test.mjs`（6）、`test/profile-owner-discovery.test.mjs`（7）、`test/bundle.test.mjs`（7，单包三组件、`cordis:group`、`dsh.tools`、子路径 locale / icon 与引擎版本契约）；调优工具组件见下节与 `test/tune-*.test.mjs`。

## 调优工具组件（local-tune）

- **入口**：`exports["./tune"] → ./lib/tune/index.js`；在 `cordis.patch.yml` 的 `cordis:group` 中作为第三个子组件 `local-tune`（`inject: [tools, localModelsTuner]`），与运行时、精简层各自启停。`local-models` 运行时组件未启用时，`local-tune` 因注入缺失不会注册悬空工具。
- **7 个 Agent 工具**：`local_model_status`、`local_model_diagnose`、`local_model_logs`、`local_model_history`、`local_model_tune`、`local_model_search`、`local_model_eval`。工具标题、用途与模型说明同时写在 `package.json` 的 `dsh.tools`（供白名单工具归属与中文名称展示）。
- **调用链**：运行时通过 `ctx.provide('localModelsTuner', { list, diagnose, logs, history, preview, apply, search, evaluate, defaultModelsDir })` 暴露服务；`local-tune` 只做 schema、参数转发与中文渲染，不直接读写配置、不重复实现显存预算。`local_model_search` 只搜索不下载，结果附带 `preDownloadCheck` 与 `ask` 选项；`local_model_eval` 的候选批量试跑会真实起停模型，报告落盘 `<stateDir>/tune-eval.json`，结束后恢复原参数与原运行状态。
- **展示元信息**：`lib/tune/icon.svg`（滑杆 = 调优）、`locale/tune/zh.json` / `en.json`，分别通过 `exports["./tune/icon"]` 与 `exports["./tune/locale/*.json"]` 暴露。
- **详细文档**：工具参数范围、预设、可行性判定、调用示例与测试见 [`docs/local-tune.md`](../../docs/local-tune.md)。

## 引擎托管下载（P0-1 后端）

- **静态版本表** `lib/engine-plans.js`：release `b13526`，三种后端——`cuda13.5`（推荐，主包 240,449,213 B + cudart 426,314,199 B，sha256 写死）、`vulkan`（31,107,162 B）、`cpu`（27,726,376 B）；资产含官方下载 URL、GitHub asset id / API 端点、必需文件列表。运行时不查 GitHub API。
- **下载通道** `lib/engine-download.js`：Windows 调 `System32\curl.exe`（继承系统代理 env）；每个资产按「API 资产端点（`Accept: application/octet-stream`，经代理更稳）→ 浏览器下载地址」尝试；带代理全部失败时用 `--noproxy *` 直连重试一轮。`.part` 断点续传（`-C -`），轮询文件大小上报进度；完成后校验大小 + sha256，不匹配删坏文件并整体重试 1 次；取消保留 `.part`。
  2026-12-24 实测：当前本机代理拦截 `github.com`，但 API 资产端点 → `release-assets.githubusercontent.com` 可用；CPU 包真实下载 4.1s 完成、sha256 与静态表一致。
- **解压与安装** `lib/engine-install.js`：`System32\tar.exe`（bsdtar 3.8.9）先 `-tf` / `-tvf` 列出条目，拒绝绝对路径、`..`、反斜杠、空字节、符号/硬链接条目；解压到 `runtime/.tmp-*` → 校验 `requiredFiles` → 写 `.install.json` → 清理无效旧目录后原子 rename 为 `runtime/<version>-<backend>-x64/`；失败/取消清理临时目录（保留 `.downloads/`）。已有有效安装（标记与文件均匹配）直接复用，不联网、不重解压。
- **状态与任务** `lib/engine-manager.js`：单任务互斥，`state.engine` 增加
  `managed: [{version, backend, dirName, dir, exePath, valid, installedAt}]`、`job: null | {id, state, version, backend, asset, received, total, completedBytes, totalBytes, percent, resumed, direct, via, dir, exePath, enginePath, error:{code,message}|null, startedAt, finishedAt}`、`backends: [...摘要]`。
  `state` 为 `checking / downloading / extracting / done / error / canceled`。安装成功仅当当前 `enginePath` 为空或文件不存在时自动写入托管 `llama-server.exe`（不覆盖用户已有有效引擎）；错误 code 如 `ENGINE_DISK_FULL / ENGINE_DOWNLOAD_FAILED / ENGINE_DOWNLOAD_CANCELED / ENGINE_ARCHIVE_HASH_MISMATCH / ENGINE_ARCHIVE_SIZE_MISMATCH / ENGINE_ARCHIVE_UNSAFE / ENGINE_INSTALL_INCOMPLETE`。
- **面板入口**：引擎卡已提供「下载引擎 / 查看下载进度」按钮与下载弹窗（后端选择、确认下载、进度、取消 / 重试、错误码提示）；安装完成后更新 `state.engine` 与引擎卡。托管引擎列表里每个完整可用的引擎行都有「使用此引擎」按钮，点击直接把 `enginePath` 切换为该托管引擎并保存（当前生效的行显示「使用中」），无需手动复制路径。

## 模型库与导入（P0-2 后端）

- **入口**：`lib/model-library.js`（门面 + 库目录列表/删除；Node 内置模块，无新依赖）。检视在 `model-inspect.js`（租约根目录、分片/mmproj 探测、`inspectGgufFile`），导入与传输在 `model-import.js`（Ollama 清单扫描、硬链接/复制、GGUF/Ollama 入库），门面重新导出原全部导出。`inspectGgufFile(path, {mmprojPath?})` 校验 magic/version/分片完整性（`-00005-of-0000N.gguf`，从任一片可归并）；`importLocalGguf` / `importOllamaModel` 写入模型库并返回可直接 `validateModel` 的模型卡草稿。
- **能力推导**（`gguf.js` `deriveGgufCapabilities`）：读取 `general.architecture` / `context_length` / `tokenizer.chat_template` 等——R1 名称/架构 → `thinking: always`；模板/元数据出现 `enable_thinking` / `reasoning_content` / `thinking` → `toggle`；否则 `none`；`vision` 以提供有效 `mmproj` 为准；`clip.projector_type` 归档；`contextWindow = clamp(context_length, 2048, 32768)`，`maxTokens = min(4096, floor(ctx/4))`。
- **Ollama 扫描**：只读 `~/.ollama/models/manifests/**`，按 `schemaVersion 2` 找 `…image.model`（必需）与 `…image.projector`（可选）层，blob 路径仅从清单重新解析且必须位于模型根目录内（不信任调用方传的 blob 路径）；不启动 Ollama、不调用其 API。`entry.id` 如 `qwen3.5-4b`，`ref = name:tag`。
- **硬链接/复制**：`transferFile` 优先 `fs.link`（同盘零复制）；`EXDEV`（及 `EPERM`/`ENOTSUP`）回退流式复制并检查剩余空间；`transfer:'link'` 只链接、`transfer:'copy'` 只复制。`model.json` 记录 `source.kind`、`files`、`shard`、`capabilities`、`copied`。
- **容错**：id 自动 slug 并在冲突时 `-2`、`-3`…（显式给已存在 id 直接拒绝）；临时目录 `.tmp-*` 失败/重名时清理；`removeLibraryModel` 仅删 `models/<id>` 且拒绝越界、符号链接与非目录。
- **自定义模型**：`validateModel` 新增可选 `profileId`（`vision-ocr` / `long-reason` / `text-code`）；`local-profile` 组件对静态 `DEFAULT_PROFILES` 未命中的 `local-native` 模型按 `config.json` 的 `profileId`（无则 `vision` / `thinking` 启发式，最后 `text-code`）解析，并应用该自定义模型自己的 `toolProfiles`。`client.js` 选中未知模型不再回退到 4B 的 whitelist 条目。
- **磁盘管理 / 移入模型库**：`scanLibraryDisk({root, models})` 逐目录列出 GGUF / 分片 / mmproj / `model.json` / 其他文件与占用，判定已配置/孤儿（含损坏 `model.json`）并汇总 `totalBytes`、`orphanCount`、`orphanBytes`；`externalModels` 列出配置中 GGUF 不在模型库根目录内的模型。`adoptModelToLibrary(model, {destRoot, transfer})` 把外部模型（含分片原名与 mmproj）按 `auto|copy|link` 搬入 `models/<id>/`，重新解析校验并写 `model.json`（`source.kind='adopted'`），原子落位；返回 `cleanupSource()` 供配置保存成功后可选删除外部原文件。`removeLibraryOrphan(id, {models})` 重新盘点确认未被引用、拒绝符号链接/越界后再删除目录。
- **运行性能历史**：`lib/run-history.js` `createRunHistory({filePath, limit=1000})` 落盘 `<stateDir>/run-history.json`，记录每次运行（启动参数快照、状态 `running|stopped|crashed|failed`、停止原因、起止时间与用时、显存峰值、请求数/TTFT/速度/token 汇总与最近 30 条请求明细）；同模型新运行会先收尾旧 `running`。`index.js` 通过 supervisor 生命周期事件（`started` / `stopped` / `crashed` / `start-failed`，`origin=probe` 与 `recordHistory=false` 忽略）写入，`adapter.stream()` 解析 llama-server 最终 `timings`（`predicted_per_second` 等）并在每次请求结束时通过 `recordRequest` 回传指标，同时异步按 PID 采样实测显存更新峰值。`state.runHistory` 与 `/api/dsh-local-models/run-history` 默认返回全部保留记录（最多 1000 条），`state.models[].inLibrary` 标记模型是否位于库内。
- **调优与诊断服务（localModelsTuner）**：`lib/tuner.js` 定义三个预设（`low-vram` 省显存：q8_0 KV + Flash Attention + parallel 1、上下文≤8K、输出≤2048；`balanced` 均衡：同基础参数、上下文≤32K、输出≤4096；`long-context` 长上下文优先：同基础参数、上下文取当前空闲显存能容纳的最大档并按模型原生上下封顶、输出≤4096），并支持自定义 `params` 补丁（`contextWindow`/`maxTokens`/`kvType`/`flashAttention`/`parallel`/`ngl`/`fit`/`extraArgs`，以及 `cpuMoe`/`nCpuMoe`/`moeCacheMiB`/`moeCacheCpuShare`/`specType`/`specDraftModel`/`specDraftMax`/`specDraftMin`/`specDraftNgl`/`specDraftUbatch`/`specDraftCpuMoe`/`cacheRamMiB`/`ctxCheckpoints`，校验范围与格式，可与 `preset` 叠加且 `params` 覆盖预设）。`manager.tuneDiagnose({modelId})` 汇总当前模型/GPU/预算/实测曲线、由预算与日志/历史生成的中文诊断信号、最近运行与请求错误、日志尾部及错误/OOM 行；`manager.tuneLogs({modelId, bytes?, grep?, maxLines?})` 读取过滤日志并返回 OOM/错误探测；`manager.tuneHistory({modelId?, limit?})` 返回运行性能历史；`manager.tuneList` / `tunePreview({modelId, preset?, params?, contextWindow?, maxTokens?})` / `tuneApply({modelId, preset?, params?, contextWindow?, maxTokens?, dryRun?, start?})` 复用实时 GPU 探测 + 实测校准 + 实测曲线计算推荐上下文与预算；目标模型运行中时按「停止后回收自身占用」的口径估算空闲，`apply` 复用 `saveModel` 先停后存，`feasible=false` 拒绝写入；`start:true` 保存后调用 `start` 试启动并返回 `started/startError/runtime/startupLog`（失败保留配置）。`index.js` 通过 `ctx.provide('localModelsTuner', { list, diagnose, logs, history, preview, apply, search, evaluate, defaultModelsDir })` 暴露为 Cordis 服务，供同包 `local-tune` 组件的 7 个 Agent 工具（`local_model_status` / `local_model_diagnose` / `local_model_logs` / `local_model_history` / `local_model_tune` / `local_model_search` / `local_model_eval`）注入调用。外部模型（`baseUrl`）不归插件调参：`tuneApply` 明确拒绝，`tuneDiagnose`/`tuneList` 标注 `external: true` 并提示由外部程序管理。
- **UI 状态**：面板按一级页签「引擎 / 模型 / 模型库 / 历史」组织（模型页内再分「运行与上下文 / 工具权限」两个二级页签）；导入向导已接入（GGUF / Ollama 三步骤：选择 → 检查能力与上下文 → 导入），引擎下载弹窗也已接入；「模型库」页签是模型库磁盘管理卡片（目录清单、孤儿清理确认弹窗、外部模型移入弹窗含搬运方式与删源选项），「历史」页签是运行性能历史卡片（按时间列表 + 按参数分组对比）；跨盘大文件复制为异步流式复制，暂未暴露 job 进度（同盘硬链接是即时的）。

## 插件页 bridge

全部为 POST JSON 请求，`auth: 'anonymous'` + 回环/Host/Origin 校验；非本机请求返回 403。

| 路由 | 请求体 | 说明 |
|---|---|---|
| `/api/dsh-local-models/state` | `{}` 或 `{force: true}` | 配置 + 引擎 + 模型运行状态（含 `models[].inLibrary`）+ `gpu` + `preset` + `whitelist`（默认值、清单、预设）+ `runHistory`（全部保留记录，最多 1000 条）+ `libraryDisk`（模型库磁盘盘点）+ `probeJob` / `importJob`；`force:true` 强制刷新 GPU/显存探测缓存 |
| `/api/dsh-local-models/start` | `{id}` | 启动并等待就绪 |
| `/api/dsh-local-models/stop` | `{id?}` | 停一个或全部 |
| `/api/dsh-local-models/save-model` | `{model}` | 新增/覆盖模型卡 |
| `/api/dsh-local-models/delete-model` | `{id, removeFiles?}` | 停止并删除配置；仅当 `gguf` 位于库内 `models/<id>/` 且 `removeFiles: true` 时清理库目录，外部 GGUF 永不删除 |
| `/api/dsh-local-models/save-settings` | `{enginePath?, idleMinutes?, autoStartOnRequest?, prewarmEngine?, toolProfiles?, toolPresets?, sectionPresets?}` | 保存全局设置 / 白名单覆盖（按模型键合并，`null` 删除）/ 预设（整体替换） |
| `/api/dsh-local-models/engine-install` | `{confirm: true, version?, backend?}` | 后台下载/校验/解压托管引擎；`confirm` 非 `true` 拒绝；同一时刻仅一个任务；进度读 `state.engine.job` |
| `/api/dsh-local-models/engine-cancel` | `{}` | 取消进行中的引擎任务（保留 `.part` 与已下载 zip，可续传） |
| `/api/dsh-local-models/models-scan-ollama` | `{}` | 只读扫描 `~/.ollama/models/manifests`，返回 `{ollama:{root, models[], errors[]}}`；坏清单/缺失 blob 记入 `errors` 不中断 |
| `/api/dsh-local-models/models-inspect` | `{kind?:'gguf', path, mmprojPath?}` 或 `{kind:'ollama', id?}` | 校验 GGUF/Ollama 并推导能力，返回 `{inspection}`（architecture / contextLength / thinking / vision / 建议上下文） |
| `/api/dsh-local-models/models-import` | `{kind:'gguf', path, mmprojPath?, id?, name?, profileId?, copy?}` 或 `{kind:'ollama', entry?\|manifestPath?, id?, name?, profileId?, copy?}` | 导入模型库并 `saveModel`；返回 `{state, model, imported:{id,dir,copied,kind,name}}`；同盘硬链接，跨盘或 `copy:true` 复制；分片/命名冲突/空间不足明确报错 |
| `/api/dsh-local-models/models-import-cancel` | `{}` | 取消进行中的模型导入任务并返回 `{state}` |
| `/api/dsh-local-models/models-probe` | `{id, minTokensPerSec?}` | 后台启动一键实测上下文（同一时刻仅一个任务，已有任务进行中会报错）；立即返回 `{probeJob}`，进度读 `state.probeJob`；完成后回填并保存 `contextWindow`、落盘 `probe-results.json` |
| `/api/dsh-local-models/models-probe-cancel` | `{}` | 取消进行中的一键实测并停止当前探测进程，返回 `{state}` |
| `/api/dsh-local-models/log-tail` | `{id, bytes?}` | 读取日志尾部 |
| `/api/dsh-local-models/run-history` | `{modelId?, limit?}` | 返回运行性能历史 `{runs}`（最新在前，默认返回全部保留记录，最多 1000 条） |
| `/api/dsh-local-models/run-history-clear` | `{confirm: true, modelId?}` | 清空指定模型或全部运行历史；`confirm` 非 `true` 拒绝；返回 `{runs}` |
| `/api/dsh-local-models/library-adopt-model` | `{id, transfer?: 'auto'\|'copy'\|'link', removeSource?: boolean}` | 停止并将外部配置模型移入模型库 `<id>/`，更新并保存配置；`removeSource: true` 时成功后删除外部原文件；返回 `{state, adopted}` |
| `/api/dsh-local-models/library-remove-orphan` | `{id, confirm: true}` | 重新盘点确认未被模型配置引用后删除孤儿目录；`confirm` 非 `true` 拒绝；返回 `{state, removed}` |
| `/api/dsh-local-models/plugin-icon` | `{package}` | 运行时读取已安装插件自己包内的 `icon` / `exports["./icon"]` 图片并返回 `{icon: dataURL}`；读不到或包名不合法返回 `{}`；只接受已安装插件包名，拒绝路径越界 |

共 20 条路由，全部 `POST` JSON。成功：`{ "ok": true, ... }`；业务错误：`{ "ok": false, "error": "...", code?, params? }`。

## 故障排查

- **插件页没有「本地模型」标签**：确认 `dsh.profile.bundles` 含 `dsh-local-models`，profile 目录执行过 `pnpm install`，并重启 DSH。
- **启动报找不到引擎**：在标签页全局设置或 `config.json` 填写 `llama-server.exe` 绝对路径。
- **CUDA 未生效**：优先用面板「下载引擎」走托管下载（`engine-install`，CUDA 13.5 自动包含主包 + cudart 并校验 sha256）；手动引擎请确认同时放了 `ggml-cuda.dll` 与 `cublas64_13.dll / cublasLt64_13.dll / cudart64_13.dll`。
- **导入后模型 id 带 `-2`**：说明同 id 已在配置或模型库中存在；显式传 `id` 仍冲突会直接报错，不会覆盖已有模型或配置。
- **模型启动了但请求失败**：查看标签页错误提示与 `logs/<id>.log`；确认端口为回环、模型文件存在、显存足够。
- **图片被省略或提示 `[图片未附带]`**：查看 `[vision]` 日志中的失败原因（损坏字节、超像素上限，或 sharp 与该平台外部转码工具如 `sips` / ImageMagick / ffmpeg 都不可用）；当前会退化为文本占位，不会让整次对话失败。
- **改了上下文但运行状态没变**：保存模型会先停止该模型，再写入新配置；下次启动按新 `-c` 生效，不会静默重启。
- **一键实测提示「疑似被其他程序占用显存」**：实测每档起服前的空闲显存低于按可行档外推的该档需求（例如 WDDM 把部分 KV 挤进内存导致测速塌到可用线以下），已保守判该档不可用；关闭占用显存的程序后重测，推荐值可能更高。若 nvidia-smi 取不到显存，不会挂此提示。
- **Agent 看不到本地模型调优工具**：确认插件卡「本地模型」下的 `local-tune` 组件已启用，同时 `local-models` 运行时组件处于启用状态（`localModelsTuner` 服务由它提供）；两者缺一时工具不会注册，而不是注册后调用报错。修改后需重启 DSH。
- **调优工具报「无法获取显存预算」**：说明 GPU 探测或 GGUF 元数据不可用，`preview` 只给保守目标并标记 `feasible=false`，`apply` 会拒绝；先确认 nvidia-smi/驱动与模型文件可读后再试。

## 测试

```bash
npm run verify
# 或
node packages/dsh-local-models/test/verify.mjs
```

覆盖 SSE 翻译、请求体映射、假 llama-server 联调、bridge 回环校验、配置读写、白名单/预设校验、清单注解、显存空闲基线、日志轮转、客户端渲染与交互、插件注册生命周期，以及引擎静态表/下载回退与续传/哈希校验/zip 安全校验/安装标记与清理/单任务 job 控制器（`engine.test.mjs` 13 项、`engine-manager.test.mjs` 5 项），以及模型库/GGUF/Ollama 导入、分片、硬链接/EXDEV 回退、空间检查、能力推导、库内删除与自定义模型白名单（`model-library.test.mjs` 10 项、`model-import.test.mjs` 2 项），模型库磁盘盘点/孤儿清理/外部模型移入（`model-library-disk.test.mjs` 6 项），一键实测选档/二分收敛（`context-probe.test.mjs` 9 项）、job 编排与 `defaultProbe` 判据/`envWarning` 环境低空闲提示（`probe-manager.test.mjs` 12 项）、实测曲线拟合与预测（`probe-results.test.mjs` 12 项），运行历史聚合/持久化/峰值/截断（`run-history.test.mjs` 7 项）、supervisor 生命周期事件（`supervisor-lifecycle.test.mjs` 4 项）、适配器性能埋点（`adapter-metrics.test.mjs` 4 项），以及调优预设/自定义参数/诊断日志与运行历史/试启动（`tuner.test.mjs` 10 项）、调优工具 schema 与转发（`tune-tool.test.mjs` 5 项）、工具发现与评测（`tune-discovery.test.mjs` 1 项、`tune-eval.test.mjs` 1 项、`tune-integration.test.mjs` 1 项）。当前共 38 个测试文件 / 377 例，只使用临时目录与随机回环端口，不启动真实模型。
