# dsh-local-profile

本地模型精简层。**v3：按用途给每个本地模型分配对口工具集；不注入提示词、不注入 skill 目录**，让每个模型在自己的角色内独立工作。

## 当前状态

**已实现，v3。** 独立于 `dsh-local-models` 安装/卸载。启用后应停用 `dsh-local-trim`，避免两套工具策略互相覆盖。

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
| DSH 原生段删除 | 开启 | 删掉 21 个无用段 + 3 个 context（见下），降低系统提示词体积 |
| skill 目录 | 屏蔽 | 过滤 `source.kind === 'skill-catalog'` 消息，不向本地模型注入技能清单 |
| 子代理后缀 | 不加 | 不注入任何额外提示词 |

> **关键点：不注入 ≠ 不删。** 我们不往提示词里加自己的正文，但会删掉 DSH 原生系统提示词里对本地小模型无用的段落（身份段 harness:identity / deployment:persona-prefix，以及 goal / ralph / pty / web-surface / soul:memory/persona/recall / computer-use:dsh-cua / timeline 等，共 23 段），以及 3 个 context（mnemon:memory-view / runtime-memory / soul:recall）。删段清单照搬旧 `dsh-local-trim` 的生产配置并额外删两个身份段；带 `complete:true` 的段删不掉（宿主会重建），自动跳过。

> **为什么删身份段**：DSH 原生写的是 "You are a coding agent powered by …"，会把本地小模型带成"用户说个东西我就去建出来"——实测把"汇报工具集"误判成"做个汇报工具集界面"。删掉身份暗示、不加任何替代正文，小模型更可能老实回答问题。

> **不注入 skill 目录** ≠ **不给 skill 工具**。9B 仍保留 `skill` 工具用于按需读专用模板，只是不把技能清单自动塞进上下文。若连 `skill` 工具也不要，从 `text-code` 的 `tools.allow` 里删掉即可。

**自定义删段**：profile 里写 `dropSections: [...]` / `dropContexts: [...]` 覆盖默认清单；设 `[]` 表示不删。

## 实现机制

- `agent/created`：按命中 profile 的 `tools.allow` 调用 `tools.restrict({allow})` 收紧继承工具；未知工具名会从错误里学习后剔除重试（优雅降级）。只有显式 `tools.guard` 才拦截 restrict 管不到的工具（如 `cua` / `cua_run_code`）。
- `agent/pre-step`：过滤 `skill-catalog` 消息，保留用户消息与全部 `runtime-context`。只有显式 `contexts.keep` 才按白名单裁剪。
- `system-prompt/assemble`：只删不写——按 `dropSections` / `dropContexts` 移除 DSH 原生段与 context，不注入任何正文；`complete:true` 段跳过。
- 匹配按 `(provider, model)`，profile 存储顺序即优先级。

## 文件

- 日志：`~/.dsh/local-llm/profile.log`，2 MiB 轮转 `.1`。
- 参考模板：`presets/profiles.default.yml`（说明默认行为与可选裁剪写法）。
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
