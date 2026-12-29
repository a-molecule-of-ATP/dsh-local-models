# 交接单：向 DSH 官方提交「工具归属元数据」Issue

> 用途：把这份文件交给另一个 AI，让它直接整理成 GitHub Issue 提交给 DeepSeek Harness 官方。
> 目标不是要求官方立刻实现某个固定 API，而是提出需求、证据、可落地方案与验收标准，请官方确认方向。

## 1. 背景与问题

DSH 插件可以通过 `ctx.tools.register(definition)` 向工具注册表注册任意工具。插件侧（例如第三方插件管理面板、白名单/精简层、额度与权限管理）通常需要知道：

1. 某个工具有哪个插件包提供（owner package）？
2. 该插件的中文/英文显示名是什么？
3. 工具归哪个作用域（global / agent scope / preset scope）？

当前 `ToolDefinition` 只有模型侧字段（`name / description / guidance` 等）和宿主执行字段（`execute / output / timeoutMs` 等），没有插件归属或本地化显示名字段。第三方只能推断：

- 扫描插件包源码里的 `name: '…'` 字面量；
- 识别 MCP 命名前缀 `mcp__<server>__<tool>`；
- 用静态词典或 `package.json` / `locale/zh.json` 补名称。

这种推断有三个问题：

- 动态注册（变量、循环、工厂函数、打包后的工具名）无法归属；
- 不同插件可能同名声明，只能标为未记录或冲突；
- 每个消费方重复扫描磁盘，效率和准确性都受限。

生态内已有同类实现被迫走推断：`@tinyforge/dsh-plugin-manager-wj` 的 Tools 视图使用 MCP 前缀 + 插件入口 bundle 的 `name: '…'` 字面量匹配，并明确标注 `inferred` / `unrecorded`。

## 2. 证据

- `ToolDefinition` 官方文档未包含 owner / plugin / displayName 字段：  
  https://deepseek-harness.atomgit.com/subsystems/tools.html
- 插件包 manifest 约定只有 `dsh.bundle` / `dsh.client` 等字段，没有工具清单声明：  
  https://deepseek-harness.atomgit.com/cookbook/adding-a-package.md
- DSH 工具注册实现（反编译参考）：`ToolRuntime.register(definition)` 只接收 definition，并调用 `this.layers.effect(this.ctx, ...)`，没有记录调用方插件身份；服务实例只保存自身 `this.ctx`。
- 同类插件证明生态需要这项能力且只能推断：  
  https://www.npmjs.com/package/@tinyforge/dsh-plugin-manager-wj
- 其他生态先例：
  - VS Code 扩展在 `package.json` 的 `contributes.languageModelTools` 显式声明工具及 `displayName / modelDescription / userDescription`：  
    https://code.visualstudio.com/api/extension-guides/ai/tools
  - MCP 工具定义无 owner，靠服务命名空间区分（`mcp__<server>__<tool>` / `{server_label}.{tool_name}` / `plugin:my-plugin:db`）：  
    https://modelcontextprotocol.io/specification/2025-11-25/server/tools  
    https://learn.microsoft.com/nb-no/Azure/foundry/agents/how-to/tools/toolbox  
    https://code.claude.com/docs/pt/plugins/components

## 3. 建议方案（按优先级）

### P0：宿主在注册时自动记录真实归属（推荐）

在 `ctx.tools.register(definition)` 被插件调用时，由 Cordis/DSH 宿主根据当前插件 fiber / 调用上下文记录 owner，不需要插件自报、也不扩展 `ToolDefinition` 的模型可见 schema。

建议提供一个只读的运行时工具清单 API（Host service 或 diagnostics / plugin inventory API）：

```ts
interface ToolInventoryEntry {
  name: string
  owner: {
    package: string          // 插件包名，例如 "dsh-local-tune"
    title?: string           // 来自 locale/zh.json 或 package.json 的本地化标题
    source: 'plugin-context' // 宿主记录，非推断
  }
  scope: 'global' | 'agent' | 'preset'
  registered: boolean
  shadowed?: boolean
}
```

要求：

- 覆盖动态注册（变量/循环/工厂）；
- HMR / 插件卸载后自动清理记录；
- 不把 owner 泄露到模型请求的 tool schema 中；
- 保持旧 Host 兼容（可选 API，不存在时消费方回退推断）。

### P1：支持可选的插件 manifest 工具声明

在 `package.json` 增加可选字段（不强制），供需要稳定显示名、提前做静态校验的场景使用：

```json
{
  "dsh": {
    "tools": [
      {
        "name": "local_model_status",
        "title": { "zh": "本地模型状态", "en": "Local Model Status" },
        "userDescription": "给用户看的说明",
        "modelDescription": "给模型看的说明"
      }
    ]
  }
}
```

建议支持字符串简写 `"tool_name"` 与对象形式；若同一 profile 中多个插件声明同名工具，宿主或消费方可检测冲突。

### P2：工具本地化显示名

如果宿主未来在 UI/工具管理界面展示工具列表，希望提供 `displayName` / `title` 的本地化入口，而不是只显示英文 `name` 或从 description 截取首句。

## 4. Issue 草稿（可直接改写提交）

**Title:** `[Feature] Expose tool owner/plugin metadata in the tool registry`

**Body:**

Hi DSH team,

Third-party plugins (tool management panels, whitelists, quota/permission UIs) currently have no reliable way to know which plugin package registered a given tool.

`ctx.tools.register(definition)` receives only `name / description / guidance / execute / output`; the tool registry does not record the calling plugin. As a result, ecosystem plugins have to infer ownership by scanning `name: '…'` literals in plugin bundles or recognizing MCP prefixes (`mcp__<server>__<tool>`), and dynamically registered tools cannot be attributed at all. For example, `@tinyforge/dsh-plugin-manager-wj` exposes a tool-inventory view that explicitly labels source-scan results as `inferred` and unknown ones as `unrecorded`.

**Proposal:**

1. When a plugin calls `ctx.tools.register(...)`, record the registering plugin/package (and scope) from the Cordis context inside the host, and expose it through a read-only runtime tool inventory API (service or diagnostics endpoint). Keep it out of model-facing tool schemas.
2. Optionally support an optional manifest declaration in `package.json` (e.g. `dsh.tools`) with `name`, localized `title`, `userDescription`, and `modelDescription`, so tools can be listed/validated statically and before load.
3. Define HMR/disposal behavior so ownership records are cleaned up when a plugin unloads.

**Acceptance criteria:**

- A tool registered dynamically via a variable or loop has the correct owning package in the inventory.
- Scoped (agent/preset) and global registrations report their scope and shadowing.
- Unloading/HMR of a plugin removes or updates its ownership entries.
- Existing plugins require no changes; the API is optional and backward compatible.
- Model-facing tool schemas remain unchanged.

Related references:
- VS Code declares tools in extension manifest: https://code.visualstudio.com/api/extension-guides/ai/tools
- MCP tools use server namespaces: https://modelcontextprotocol.io/specification/2025-11-25/server/tools
- Community DSH plugin doing inferred ownership: https://www.npmjs.com/package/@tinyforge/dsh-plugin-manager-wj

## 5. 我们这边已经完成的补充

- 支持插件 `package.json` 的 `dsh.tools` / `cordis.tools` 可选声明（字符串或对象，含中英文 `title` / `displayName`、`userDescription`、`modelDescription`），声明归属优先级最高。
- 支持 MCP 命名 `mcp__<server>__<tool>` 归属到 `MCP · <server>`。
- 归属来源分级写入 catalog：`declared`（manifest 声明）、`mcp`、`inferred`（源码推断）、`static`（词典）、空（未记录）；面板分组头显示来源徽标。
- 保留原有源码扫描、自动学习词典、静态词典回退链，旧插件无需修改。
