# dsh-local-profile

按 `(provider, model)` 对本地模型会话做轻量裁剪：短提示词、工具白名单、隐藏技能目录、子代理后缀。

## 当前状态

**已实现，Phase 3。** 独立于 `dsh-local-models` 安装/卸载。启用后应停用 `dsh-local-trim`，避免两套裁剪互相覆盖。

## 匹配规则（默认）

| profile | 模型 | 继承工具 | 提示词 |
|---|---|---|---|
| `vision-fast` | `local-native/qwen3.5-4b` | `read_image`, `web_search` | `vision-fast.md` |
| `daily-text` | `local-native/qwen3.5-9b` | `web_search` | `daily-text.md` |
| `math-reason` | `local-native/deepseek-r1-8b*` | 零工具 | `math-reason.md` |

`match.model` 支持末尾 `*`。按顺序取第一个命中；未命中时原样放行。

## 实现机制

- `system-prompt/assemble`：返回单个 `complete:true` 段整段替换系统提示词；若发现已有 `complete` 段则告警并原样放行，避免静默失效。
- `tools.restrict({allow})`：收紧继承工具；未知工具名会从错误中学习后重试。
- `tools.guard`：拦截 own-scope 的 `cua` / `cua_run_code`（restrict 管不到它们）。
- `agent/pre-step`：过滤 `skill-catalog` 与无关 `runtime-context`，保留用户消息与 `subagent:delegation`。
- `agent/created`：逐 agent 安装限制；子代理追加 `subagent-suffix.md`。
- 提示词文件按 `mtimeMs:size` 热读，修改后下一段请求生效，无需重启。

## 文件

- 首次启用时把 `presets/prompts/*.md` 复制到 `~/.dsh/local-llm/profiles/`，**不覆盖**已有文件。
- 用户可编辑 `~/.dsh/local-llm/profiles/*.md` 自定义提示词。
- 日志：`~/.dsh/local-llm/profile.log`，2 MiB 轮转 `.1`。
- 配置规则写在 `cordis.patch.yml` 的 `local-profile.config`（可选；缺省使用上面的默认 profiles）。

## 配置示例

```yaml
- id: local-profile
  name: dsh-local-profile
  inject: [ tools, systemPrompt, agents ]
  config:
    enabled: true
    profilesDir: ~/.dsh/local-llm/profiles
    logPath: ~/.dsh/local-llm/profile.log
    onUnmatched: pass
    profiles: []
```

`profiles: []` 表示使用内置默认规则。当前 profile 未导出 Config schema，配置是普通对象。

## 测试

```bash
node packages/dsh-local-profile/test/verify.mjs
```
