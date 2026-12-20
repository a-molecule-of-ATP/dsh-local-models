# dsh-local-profile

按模型裁剪本地模型会话的提示词、工具集、技能目录与子代理后缀。

**状态：Phase 3 占位，尚未实现。** 当前 `lib/index.js` 是无操作入口，只用于把仓库结构与独立 bundle 的安装方式先固定下来；安装它不会改变任何会话行为。

计划实现（以 `docs/CONTRACT-phase1.md` 与方案 v2 为准）：

- 按 `(provider, model)` 匹配 `vision-fast` / `daily-text` / `math-reason` profile；
- 用 `system-prompt/assemble` 返回单个 `complete: true` 段，整段替换为短提示词；
- 在 `agent/pre-step` 过滤 `skill-catalog`；
- 用 `tools.restrict` 收紧继承工具，用 `tools.guard` 拦截 own-scope CUA 工具；
- 在 `agent/created` 对主代理与子代理逐 agent 安装限制，并给子代理追加任务后缀；
- 默认提示词模板放在 `presets/`，首次启用复制到 `~/.dsh/local-llm/profiles/`，支持热改。

启用正式实现后，需要把 `dsh-local-trim` 设为 `disabled: true`，避免两套全局提示词/工具裁剪互相覆盖。
