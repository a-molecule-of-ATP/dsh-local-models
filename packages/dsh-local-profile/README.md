# dsh-local-profile

本地模型精简层。**v3：按用途给每个本地模型分配对口工具集；不注入提示词、不注入 skill 目录**，让每个模型在自己的角色内独立工作。
说明段采用**严格白名单**：只保留白名单工具对应的原生 `tool:<name>` 段与 `keepMeta` 元信息，其余置空撤回；同时把运行时清单写入 `catalog.json` 供面板勾选。

## 当前状态

**已实现，v3 + 2026-12-23 清单/空 keepMeta/轮询收敛 + 2026-12-24 自定义模型回退。** 独立于 `dsh-local-models` 安装/卸载。启用后应停用 `dsh-local-trim`，避免两套工具策略互相覆盖；当前 DSH profile 已启用本插件。

## 三个模型的角色与工具集（默认）

| profile | 模型 | 允许工具 | 用途 |
|---|---|---|---|
| `vision-ocr` | `local-native/qwen3.5-4b` | `read_image`, `read`, `grep`, `glob`, `im_read`, `im_history` | 图片 OCR、截图识别、带图消息读取、图片元数据定位；输出结构化文字/JSON，不写文件、不发送消息 |
| `long-reason` | `local-native/deepseek-r1-8b*` | `read`, `grep`, `glob`, `im_read`, `im_history`, `web_fetch`, `read_mcp_resource` | 长文/长日志压缩、健康指标结构化、群聊摘要；输出压缩要点/表格/异常清单，不下最终结论 |
| `text-code` | `local-native/qwen3.5-9b` | `read`, `grep`, `glob`, `im_read`, `im_history`, `web_fetch`, `read_mcp_resource`, `skill` | 插件报错归类、代码片段定位、中文解释、公众号素材整理、学习通页面文本提取；输出问题定位包与建议，不改真实文件 |

`match.model` 支持末尾 `*`（R1 用 `deepseek-r1-8b*`）。按顺序取第一个命中；未命中时原样放行。

**约束说明**：`web_fetch` / `read_mcp_resource` 在职责上限定为"仅 Leader 给定 URL" / "仅只读"；`skill` 仅供 9B 使用专用只读提取模板（可选）。这些是**用途约定**，靠模型遵循，插件只做工具集裁剪，不强制拦截 URL 或读范围。

## 其它默认行为

| 能力 | 默认 | 说明 |
|---|---|---|
| 提示词注入 | 关闭 | **不额外注入任何正文**（v2 起移除该能力） |
| 工具集 | 启用 | 按 profile 的 `tools.allow` 调用 `tools.restrict({allow})` |
| 说明段白名单 | 启用 | 只保留白名单工具对应的 `tool:<name>` 段 + `keepMeta`（默认 `context:file-reference`）；其余段 `text: ''` 置空撤回 |
| 动态校准 | 启用 | 与 `context.toolStep.declarations` 取交集，只收紧不放宽；未实际声明的工具其说明段也撤回 |
| context 裁剪 | 开启（默认 3 项） | 过滤 `mnemon:memory-view` / `mnemon:runtime-memory` / `soul:recall` |
| skill 目录 | 屏蔽 | 过滤 `source.kind === 'skill-catalog'` 消息，不向本地模型注入技能清单 |
| 工作区指令注入 | 屏蔽 | 过滤 `source.kind === 'agent-instructions'` 消息（`~/.dsh/AGENTS.md` 等，由 `@deepseek-ai/dsh-agent-instructions` 在 `agent/pre-step` 插入 `decision.messages`）；profile 显式设 `agentInstructions: { mode: 'keep' }` 才保留 |
| 运行时清单 | 写入 | 把已安装/可见工具与说明段写入 `<stateDir>/catalog.json`（去抖 120ms，原子写） |
| 子代理后缀 | 不加 | 不注入任何额外提示词 |

> **关键点**：不注入 ≠ 不删。我们不往提示词里加自己的正文，但只保留白名单对应的原生段与 `keepMeta`，其余原生段一律 `text: ''` 置空撤回（DSH `assembleSystemAdmission` 规定已提交段省略不会撤回，置空才会）；带 `complete:true` 的段由宿主重建，跳过。

> **为什么删身份段**：DSH 原生写的是 "You are a coding agent powered by …"，会把本地小模型带成"用户说个东西我就去建出来"——实测把"汇报工具集"误判成"做个汇报工具集界面"。白名单默认撤回这些身份段，不加任何替代正文，小模型更可能老实回答问题。

> **不注入 skill 目录** ≠ **不给 skill 工具**。9B 仍保留 `skill` 工具用于按需读专用模板，只是不把技能清单自动塞进上下文。若连 `skill` 工具也不要，从 `text-code` 的 `tools.allow` 里删掉即可。

**自定义说明段**：profile 里写 `keepMeta: [...]` 覆盖默认保留的独立段名；显式 `[]` 表示撤回全部独立说明段（面板传空数组同样生效）。`dropContexts: [...]` 控制额外丢弃的 context，默认 3 项，显式设 `[]` 表示不裁剪。 `agentInstructions: { mode: 'keep' }` 可让某个 profile 保留 AGENTS.md 注入（默认 `hide`，与 `skillCatalog` 一致）；面板每个模型的「保留工作区指令注入」开关会把 `toolProfiles[模型].agentInstructions` 覆盖到 profile 基础值上。

## 与面板（`dsh-local-models`）的配合

- 面板保存的 `config.json` → `toolProfiles[模型 id]` 覆盖 `allow` 与 `keepMeta`；优先级：`DEFAULT_PROFILES ← cordis.patch.yml 的 config.profiles ← 面板 toolProfiles`。
- `readPanelToolProfiles()` 按文件 `mtime + size` 缓存；轮询每 2 秒只在 `toolProfiles` 变化时调用 `planAll()`（signature 变化时 release + 重装 `tools.restrict`），不再无条件重算。
- 启动时先写一份“只有工具清单”的 `catalog.json`，面板无需等对话即可看到工具；首次本地模型 `system-prompt/assemble` 后补上可见工具与说明段原始字数（置空前记录）。
- 工具/说明段来源与中文释义由运行包 `lib/whitelist.js`（词典在 `lib/tool-dictionary.js`）注解；写 `catalog.json` 前，`lib/owner-discovery.js` 会扫描已安装插件包源码里的 `name: '<tool>'` 声明，唯一命中的工具写入 `ownerPackage`（结果缓存到 `<stateDir>/owner-cache.json`）；词典已收录的工具以词典为准，两者都未命中的才归「其他 / 未归类」，不影响生效。

## 实现机制

- `agent/created`：按命中 profile 的 `tools.allow` 调用 `tools.restrict({allow})` 收紧继承工具；未知工具名会从错误里学习后剔除重试（优雅降级）。只有显式 `tools.guard` 才拦截 restrict 管不到的工具（如 `cua` / `cua_run_code`）。
- `agent/pre-step`（`{ global: true, prepend: true }`，先 `await next()` 再处理最终 `decision.messages`）：过滤 `skill-catalog` 与 `agent-instructions` 消息，保留用户消息与全部 `runtime-context`；只有显式 `contexts.keep` 才按白名单裁剪。`agent-instructions` 由宿主插件在自己的 `agent/pre-step` 里插入，本钩子排在其外层因此可以撤回。
- `system-prompt/assemble`：严格白名单 + 动态校准——`allowedSections(profile)` 保留 `profile.keepMeta`（缺省 `context:file-reference`）与 `tool:<allow 工具>`；再按 `context.toolStep.declarations` 剔除未实际声明的 `tool:*` 段；其余段 `text: ''` 置空，`complete:true` 跳过；不注入任何正文。同一步记录说明段清单并去抖写 `catalog.json`。
- 匹配按 `(provider, model)`，profile 存储顺序即优先级。
- 导出的 `DEFAULT_PROFILES` 由运行包测试与 `lib/whitelist.js` 逐模型比对，防止两边默认值漂移。
- **自定义模型**：静态 `DEFAULT_PROFILES` 未命中且 `provider === 'local-native'` 时，读同一份 `config.json` 的 `models[]`——先按 `profileId`（`vision-ocr` / `long-reason` / `text-code`）选模板，缺省按 `vision=true → vision-ocr`、`thinking=always → long-reason`、否则 `text-code` 兜底，并应用 `toolProfiles[自定义模型 id]` 覆盖（保存白名单可热生效）。未知模型不再被忽略，也不会误用内置 4B/R1/9B 的覆盖。


## 文件

- 日志：`~/.dsh/local-llm/profile.log`，2 MiB 轮转 `.1`。
- 清单：`${DSH_HOME:-~/.dsh}/local-models/catalog.json`（与运行包共享 state dir）。
- 参考模板：`presets/profiles.default.yml`（旧版说明，仍可参考结构与字段）。
- 配置规则写在 `cordis.patch.yml` 的 `local-profile.config`（可选；缺省使用内置默认 profiles）。当前 DSH profile 未设覆盖，走内置默认。

## 配置示例

```yaml
- id: local-profile
  name: dsh-local-profile
  inject: [ tools, systemPrompt, agents ]
  config:
    enabled: true
    logPath: ~/.dsh/local-llm/profile.log
    onUnmatched: pass
    profiles: []
```

`profiles: []` 表示使用内置默认规则。当前 profile 未导出 Config schema，配置是普通对象。

## 测试

```bash
node packages/dsh-local-profile/test/verify.mjs
```

覆盖：三模型默认工具集、白名单/动态收紧、`keepMeta: []`、catalog 写入与置空前原始字数、配置变化才触发轮询、面板覆盖热更新、自定义模型 profileId / 启发式回退；另有运行包内的跨包默认值一致性测试。当前精简层 37 项（`profile.test.mjs` 27 + `catalog.test.mjs` 6 + `owner-discovery.test.mjs` 4）。
