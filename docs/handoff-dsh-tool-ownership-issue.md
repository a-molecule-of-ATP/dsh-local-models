# 交接单：向 DSH 官方提交「工具归属约定」讨论

> 状态：精简草稿（未发布）。官方 GitHub 仓库 `deepseek-ai/deepseek-harness` 的 Issues 已关闭，CONTRIBUTING 指定反馈渠道为 GitHub Discussions（建议发到 `Ideas` 分类）。发布时以英文版为正文，中文版供对照。

## 中文版

**标题：** 工具归属元数据：官方有计划的约定吗？

第三方插件在列出或管理工具时（工具面板、白名单、额度界面等），现在没法可靠知道某个工具是由哪个插件包注册的。

`ctx.tools.register(definition)` 只携带 `name`、`description`、`guidance`、`execute` 等字段。归属目前只能靠扫描插件包源码里的 `name: '…'` 字面量、或匹配 MCP 前缀来猜，动态注册的工具会直接归不上，消费方只能标成 `inferred` / `unknown`。

能否由 DSH 定一个约定——例如在调用 `register()` 时由宿主记录注册插件与作用域，或为插件清单提供官方的工具声明？哪怕只是一个最小的只读清单接口也能消除这层猜测。具体形态我们愿意适配宿主的设计。

## English version

**Title:** Tool ownership metadata: is there a planned convention?

Third-party plugins that list or manage tools (tool panels, whitelists, quota UIs) currently can't reliably tell which plugin package registered a given tool.

`ctx.tools.register(definition)` only carries fields like `name`, `description`, `guidance` and `execute`. Ownership currently has to be guessed by scanning plugin bundles for `name: '…'` literals or matching MCP prefixes, so dynamically registered tools end up unattributed, and consumers label them `inferred` / `unknown`.

Could DSH define a convention for this — for example recording the registering plugin/scope in the host when `register()` is called, or an official manifest declaration for a plugin's tools? Even a minimal read-only inventory would remove the guesswork. We're happy to adapt to whatever shape fits the host design.
