# dsh-local-models

DSH 本地模型插件（单包双组件）：`local-models` 组件管理 llama.cpp 引擎与本地 GGUF 模型并以 `local-native` provider 接入 DSH 对话；`local-profile` 组件（`dsh-local-models/profile`，原 `dsh-local-profile` 包）按模型裁剪工具集与系统提示词、采集 `catalog.json`。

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

## 显存预算

设置页会读取 GGUF 头部元数据（层数、KV heads、key/value length、Qwen3.5 全注意力间隔），按以下公式估算：

```text
权重 + mmproj + KV(q8_0/f16) + 安全余量
```

- Qwen3.5 是混合注意力，只计算每 `full_attention_interval` 层出现的完整 KV 缓存；
- 视觉模型额外留 512 MiB 投影/计算缓冲，其余模型留 128 MiB 安全余量；
- GPU 总/空闲显存通过 `nvidia-smi` 获取（5 秒缓存）；
- **预算按“没有本地模型运行时的空闲显存”估算**：同一时间只允许一个模型驻留，切换模型会先停旧再起新。
  因此有本地模型运行时，会把该运行模型的估算占用加回实时空闲值（`basisFreeMiB`）再算 `fits` / 建议上下文；
  其他程序占用照常扣除（`totalMiB - 实时空闲`）。引擎卡仍显示实时空闲（`liveFreeMiB`）。
- 预计超过空闲基线时，设置页会标红并建议一个更小的上下文；若运行中模型占用被加回，面板会显示一行差异说明。

## 默认启动参数

```text
-m <gguf> [--mmproj <mmproj>] -c <contextWindow>
[-ngl <ngl> | --fit on] [-fa on|off] -ctk <kvType> -ctv <kvType> -np <parallel>
[--image-min-tokens <n> --image-max-tokens <n>]
--host 127.0.0.1 --port <随机空闲端口> --jinja --no-webui --metrics
```

引擎路径、GGUF 或 mmproj 不存在时会明确报错；不会静默回退 CPU。启动后轮询 `/v1/models`，最多等待 120 秒。Windows 停止使用 `taskkill /PID <pid> /T /F`，DSH 退出或插件释放时会清理进程。

## DSH 适配器

- provider：`local-native`；选择器分组：`本地模型（llama.cpp）`。
- `listModels`：列出配置中的所有模型，视觉模型为 `['text','image']`，其余为 `['text']`。
- `resolveModel`：返回真实 `contextWindow`、`defaultMaxTokens`、Qwen 的 off/low 思考档；R1 不声明思考档。
- `stream`：POST `http://127.0.0.1:<port>/v1/chat/completions`，把 OpenAI 兼容 SSE 翻译为 DSH `StreamChunk`。
- 支持文本 delta、`reasoning_content`、工具调用分片、usage 先于 finish、`stop/length/tool_calls` 映射、abort 与错误 finish。
- 图片通过 `ctx.attachments.readImage` 读取，统一交给 `lib/image-transcode.js` 预处理（动态加载随包内嵌的 `sharp`）：静态 PNG/JPEG 且长边 ≤1536 原样直通；静态 WebP/GIF 转白底 RGB PNG；动图 GIF/WebP/APNG 均匀抽帧（默认最多 6 帧、硬上限 16 帧，长边 ≤1024）后以多个 `image_url` 下发，并写 `[vision]` 日志；sharp 不可用时降级为「图片未附带」占位文本，不影响插件加载与对话。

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

## 聊天模板覆盖（opt-in，默认关闭）

- **背景**：`DeepSeek-R1-0528-Qwen3-8B`（GGUF 与官方 HF `tokenizer_config.json` 均如此）内嵌 Jinja 模板有工具输出分支、但没有 `{% if tools %}` 声明块；llama.cpp 会告警 `Template supports tool calls but does not natively describe tools`，模型全程不发起真实 `tool_calls`，只在正文模拟。
- **能力检测**：`lib/gguf.js` 的 `deriveGgufCapabilities` 输出只读 `nativeToolTemplate`；`/state` 随模型下发 `nativeToolTemplate` 与 `chatTemplateFileExists`。面板高级设置在 `nativeToolTemplate === false` 时提示并提供「填入 R1 工具模板补丁」快捷按钮。
- **用法**：模型「高级模型设置 → 聊天模板覆盖」留空即用 GGUF 原模板；填 `builtin:r1-tool-calls` 启用随包发布的 `lib/chat-templates/deepseek-r1-0528-qwen3-8b-tools.jinja`（仅补齐 827 字符工具声明块，不改 GGUF、不动 `config.json`），也可填自定义 `.jinja` 文件完整路径。
- **启动与校验**：`lib/store.js` 的 `validateModel` 仅在显式配置时保存 `chatTemplateFile`；`lib/supervisor.js` 在 `--jinja` 后追加 `--chat-template-file <解析路径>`，启动前校验文件存在，缺失直接报「找不到聊天模板文件」，不静默降级。
- **实测**（引擎 b13526、R1-8B、隔离端口）：原模板 `tool_calls=[]` 且正文编造天气；补丁模板返回 `get_weather {"city": "北京"}`、`finish_reason=tool_calls`、无告警，工具结果→追问闭环与无工具时的思考链均正常。

## 面板与白名单

- **布局**：页头 → 引擎状态卡（实时 GPU）→ 引擎与自动启动设置 → 本地模型 preset 卡（注册状态 / 自动切换说明）→ 横向模型条（点击切换）→ 选中模型详情（预算 / 上下文 / 高级设置 / 启停删）→ 全局设置 → 「允许的工具」「保留的说明段」→ 底部操作条。
- **清单来源**：`state.whitelist.catalog` 读取自 `catalog.json` 并注解来源（`DSH 核心 · 原生内置` / 各插件）、中文释义；来源优先取 `lib/tool-dictionary.js` 的显式词典（`lib/whitelist.js` 转出同名分类函数，含人工中文简述）；词典未收录时，使用精简层组件 `lib/profile/owner-discovery.js` 从已安装插件源码发现的 `ownerPackage`（插件包里唯一 `name: '<tool>'` 声明，`owner-cache.json` 缓存）归为「插件 · <包名>」；两者都没有才归「其他 / 未归类」。不按工具名前缀猜测，也不使用宿主 `guidance.section` 推断归属；简述回退宿主 `description` 首句（完整描述在 title 悬浮）。`node scripts/audit-catalog.mjs` 按同一标注逻辑审计未归类项；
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
- **样式约束**：`client.js` 只注入 `.dsh-lm-*` 作用域 CSS，仅使用 12 个已核实的 `--dsw-alias-*` 令牌；禁用原生 `<select>/<option>`；内联 style 只用于预算条宽度百分比。

## 精简层组件（local-profile）

- **入口**：`package.json` 的 `exports["./profile"] → ./lib/profile/index.js`（apply 装配；`collector.js` 放纯映射/采集/默认配置/白名单选择函数，并全部经 index 重新导出）；`cordis.patch.yml` 用 `cordis:group` 聚合 `local-models`（`dsh-local-models`）与 `local-profile`（`dsh-local-models/profile`，`inject: [tools, systemPrompt, agents]`）。两组件可分别启停。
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
- **测试**：`test/profile.test.mjs`（27）、`test/profile-catalog.test.mjs`（6）、`test/profile-owner-discovery.test.mjs`（4）、`test/bundle.test.mjs`（4，单包双组件、`cordis:group` 与引擎版本契约）。

## 引擎托管下载（P0-1 后端）

- **静态版本表** `lib/engine-plans.js`：release `b13526`，三种后端——`cuda13.5`（推荐，主包 240,449,213 B + cudart 426,314,199 B，sha256 写死）、`vulkan`（31,107,162 B）、`cpu`（27,726,376 B）；资产含官方下载 URL、GitHub asset id / API 端点、必需文件列表。运行时不查 GitHub API。
- **下载通道** `lib/engine-download.js`：Windows 调 `System32\curl.exe`（继承系统代理 env）；每个资产按「API 资产端点（`Accept: application/octet-stream`，经代理更稳）→ 浏览器下载地址」尝试；带代理全部失败时用 `--noproxy *` 直连重试一轮。`.part` 断点续传（`-C -`），轮询文件大小上报进度；完成后校验大小 + sha256，不匹配删坏文件并整体重试 1 次；取消保留 `.part`。
  2026-12-24 实测：当前本机代理拦截 `github.com`，但 API 资产端点 → `release-assets.githubusercontent.com` 可用；CPU 包真实下载 4.1s 完成、sha256 与静态表一致。
- **解压与安装** `lib/engine-install.js`：`System32\tar.exe`（bsdtar 3.8.9）先 `-tf` / `-tvf` 列出条目，拒绝绝对路径、`..`、反斜杠、空字节、符号/硬链接条目；解压到 `runtime/.tmp-*` → 校验 `requiredFiles` → 写 `.install.json` → 清理无效旧目录后原子 rename 为 `runtime/<version>-<backend>-x64/`；失败/取消清理临时目录（保留 `.downloads/`）。已有有效安装（标记与文件均匹配）直接复用，不联网、不重解压。
- **状态与任务** `lib/engine-manager.js`：单任务互斥，`state.engine` 增加
  `managed: [{version, backend, dirName, dir, exePath, valid, installedAt}]`、`job: null | {id, state, version, backend, asset, received, total, completedBytes, totalBytes, percent, resumed, direct, via, dir, exePath, enginePath, error:{code,message}|null, startedAt, finishedAt}`、`backends: [...摘要]`。
  `state` 为 `checking / downloading / extracting / done / error / canceled`。安装成功仅当当前 `enginePath` 为空或文件不存在时自动写入托管 `llama-server.exe`（不覆盖用户已有有效引擎）；错误 code 如 `ENGINE_DISK_FULL / ENGINE_DOWNLOAD_FAILED / ENGINE_DOWNLOAD_CANCELED / ENGINE_ARCHIVE_HASH_MISMATCH / ENGINE_ARCHIVE_SIZE_MISMATCH / ENGINE_ARCHIVE_UNSAFE / ENGINE_INSTALL_INCOMPLETE`。
- **面板入口**：引擎卡已提供「下载引擎 / 查看下载进度」按钮与下载弹窗（后端选择、确认下载、进度、取消 / 重试、错误码提示）；安装完成后更新 `state.engine` 与引擎卡。

## 模型库与导入（P0-2 后端）

- **入口**：`lib/model-library.js`（门面 + 库目录列表/删除；Node 内置模块，无新依赖）。检视在 `model-inspect.js`（租约根目录、分片/mmproj 探测、`inspectGgufFile`），导入与传输在 `model-import.js`（Ollama 清单扫描、硬链接/复制、GGUF/Ollama 入库），门面重新导出原全部导出。`inspectGgufFile(path, {mmprojPath?})` 校验 magic/version/分片完整性（`-00005-of-0000N.gguf`，从任一片可归并）；`importLocalGguf` / `importOllamaModel` 写入模型库并返回可直接 `validateModel` 的模型卡草稿。
- **能力推导**（`gguf.js` `deriveGgufCapabilities`）：读取 `general.architecture` / `context_length` / `tokenizer.chat_template` 等——R1 名称/架构 → `thinking: always`；模板/元数据出现 `enable_thinking` / `reasoning_content` / `thinking` → `toggle`；否则 `none`；`vision` 以提供有效 `mmproj` 为准；`clip.projector_type` 归档；`contextWindow = clamp(context_length, 2048, 32768)`，`maxTokens = min(4096, floor(ctx/4))`。
- **Ollama 扫描**：只读 `~/.ollama/models/manifests/**`，按 `schemaVersion 2` 找 `…image.model`（必需）与 `…image.projector`（可选）层，blob 路径仅从清单重新解析且必须位于模型根目录内（不信任调用方传的 blob 路径）；不启动 Ollama、不调用其 API。`entry.id` 如 `qwen3.5-4b`，`ref = name:tag`。
- **硬链接/复制**：`transferFile` 优先 `fs.link`（同盘零复制）；`EXDEV`（及 `EPERM`/`ENOTSUP`）回退流式复制并检查剩余空间；`transfer:'link'` 只链接、`transfer:'copy'` 只复制。`model.json` 记录 `source.kind`、`files`、`shard`、`capabilities`、`copied`。
- **容错**：id 自动 slug 并在冲突时 `-2`、`-3`…（显式给已存在 id 直接拒绝）；临时目录 `.tmp-*` 失败/重名时清理；`removeLibraryModel` 仅删 `models/<id>` 且拒绝越界、符号链接与非目录。
- **自定义模型**：`validateModel` 新增可选 `profileId`（`vision-ocr` / `long-reason` / `text-code`）；`local-profile` 组件对静态 `DEFAULT_PROFILES` 未命中的 `local-native` 模型按 `config.json` 的 `profileId`（无则 `vision` / `thinking` 启发式，最后 `text-code`）解析，并应用该自定义模型自己的 `toolProfiles`。`client.js` 选中未知模型不再回退到 4B 的 whitelist 条目。
- **UI 状态**：面板导入向导已接入（GGUF / Ollama 三步骤：选择 → 检查能力与上下文 → 导入），引擎下载弹窗也已接入；跨盘大文件复制为异步流式复制，暂未暴露 job 进度（同盘硬链接是即时的）。

## 插件页 bridge

全部为 POST JSON 请求，`auth: 'anonymous'` + 回环/Host/Origin 校验；非本机请求返回 403。

| 路由 | 请求体 | 说明 |
|---|---|---|
| `/api/dsh-local-models/state` | `{}` | 配置 + 引擎 + 模型运行状态 + `whitelist`（默认值、清单、预设） |
| `/api/dsh-local-models/start` | `{id}` | 启动并等待就绪 |
| `/api/dsh-local-models/stop` | `{id?}` | 停一个或全部 |
| `/api/dsh-local-models/save-model` | `{model}` | 新增/覆盖模型卡 |
| `/api/dsh-local-models/delete-model` | `{id, removeFiles?}` | 停止并删除配置；仅当 `gguf` 位于库内 `models/<id>/` 且 `removeFiles: true` 时清理库目录，外部 GGUF 永不删除 |
| `/api/dsh-local-models/save-settings` | `{enginePath?, idleMinutes?, autoStartOnRequest?, toolProfiles?, toolPresets?, sectionPresets?}` | 保存全局设置 / 白名单覆盖（按模型键合并，`null` 删除）/ 预设（整体替换） |
| `/api/dsh-local-models/engine-install` | `{confirm: true, version?, backend?}` | 后台下载/校验/解压托管引擎；`confirm` 非 `true` 拒绝；同一时刻仅一个任务；进度读 `state.engine.job` |
| `/api/dsh-local-models/engine-cancel` | `{}` | 取消进行中的引擎任务（保留 `.part` 与已下载 zip，可续传） |
| `/api/dsh-local-models/models-scan-ollama` | `{}` | 只读扫描 `~/.ollama/models/manifests`，返回 `{ollama:{root, models[], errors[]}}`；坏清单/缺失 blob 记入 `errors` 不中断 |
| `/api/dsh-local-models/models-inspect` | `{kind?:'gguf', path, mmprojPath?}` 或 `{kind:'ollama', id?}` | 校验 GGUF/Ollama 并推导能力，返回 `{inspection}`（architecture / contextLength / thinking / vision / 建议上下文） |
| `/api/dsh-local-models/models-import` | `{kind:'gguf', path, mmprojPath?, id?, name?, profileId?, copy?}` 或 `{kind:'ollama', entry?\|manifestPath?, id?, name?, profileId?, copy?}` | 导入模型库并 `saveModel`；返回 `{state, model, imported:{id,dir,copied,kind,name}}`；同盘硬链接，跨盘或 `copy:true` 复制；分片/命名冲突/空间不足明确报错 |
| `/api/dsh-local-models/log-tail` | `{id, bytes?}` | 读取日志尾部 |

成功：`{ "ok": true, ... }`；业务错误：`{ "ok": false, "error": "..." }`。

## 故障排查

- **插件页没有「本地模型」标签**：确认 `dsh.profile.bundles` 含 `dsh-local-models`，profile 目录执行过 `pnpm install`，并重启 DSH。
- **启动报找不到引擎**：在标签页全局设置或 `config.json` 填写 `llama-server.exe` 绝对路径。
- **CUDA 未生效**：优先用面板「下载引擎」走托管下载（`engine-install`，CUDA 13.5 自动包含主包 + cudart 并校验 sha256）；手动引擎请确认同时放了 `ggml-cuda.dll` 与 `cublas64_13.dll / cublasLt64_13.dll / cudart64_13.dll`。
- **导入后模型 id 带 `-2`**：说明同 id 已在配置或模型库中存在；显式传 `id` 仍冲突会直接报错，不会覆盖已有模型或配置。
- **模型启动了但请求失败**：查看标签页错误提示与 `logs/<id>.log`；确认端口为回环、模型文件存在、显存足够。
- **图片被省略或提示 `[图片未附带]`**：查看 `[vision]` 日志中的失败原因（损坏字节、超像素上限或非 win32-x64 平台缺少对应 sharp 二进制）；当前会退化为文本占位，不会让整次对话失败。
- **改了上下文但运行状态没变**：保存模型会先停止该模型，再写入新配置；下次启动按新 `-c` 生效，不会静默重启。

## 测试

```bash
npm run verify
# 或
node packages/dsh-local-models/test/verify.mjs
```

覆盖 SSE 翻译、请求体映射、假 llama-server 联调、bridge 回环校验、配置读写、白名单/预设校验、清单注解、显存空闲基线、日志轮转、客户端渲染与交互、插件注册生命周期，以及引擎静态表/下载回退与续传/哈希校验/zip 安全校验/安装标记与清理/单任务 job 控制器（`engine.test.mjs` 13 项、`engine-manager.test.mjs` 5 项），以及模型库/GGUF/Ollama 导入、分片、硬链接/EXDEV 回退、空间检查、能力推导、库内删除与自定义模型白名单（`model-library.test.mjs` 9 项、`model-import.test.mjs` 2 项）。测试只使用临时目录与随机回环端口，不启动真实模型。
