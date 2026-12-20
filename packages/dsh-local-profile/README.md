# dsh-local-profile

本地模型精简层。**v2 默认只做一件事：不向本地模型注入 skill 目录**，其余（提示词、工具集、上下文、子代理后缀）全部交给 DSH 原生流程，让每个本地模型都能独立、完整地使用工具。

## 当前状态

**已实现，v2（skill-only 模式）。** 独立于 `dsh-local-models` 安装/卸载。启用后应停用 `dsh-local-trim`，避免两套工具策略互相覆盖。

## 默认行为

| 能力 | v2 默认 | 说明 |
|---|---|---|
| 提示词注入 | **关闭** | 完全不注入，用 DSH 原生完整系统提示词 |
| 工具集 | **全放开** | 不调用 `tools.restrict` / `tools.guard`，每个模型能用全部继承工具 |
| skill 目录 | **屏蔽** | 过滤 `source.kind === 'skill-catalog'` 消息（唯一默认生效的行为） |
| runtime-context | **全保留** | 不裁剪 |
| 子代理后缀 | **不加** | 不注入任何额外提示词 |

匹配规则默认用一个通配 profile：`{ provider: local-native, model: '*' }`，即所有本地模型一律同等对待。

## 实现机制

- `agent/pre-step`：过滤 `skill-catalog` 消息（默认），保留用户消息与全部 `runtime-context`。只有 profile 显式声明 `contexts.keep` 才按白名单裁剪。
- `agent/created`：默认不安装任何工具限制；只有 profile 显式声明 `tools.allow` 才调用 `tools.restrict`，显式声明 `tools.guard` 才拦截（`cua` / `cua_run_code` 这类 restrict 管不到的工具）。
- `system-prompt/assemble`：pass-through，不注入提示词。
- 所有能力都是"显式声明才启用"，缺省即不干预。

## 向后兼容

v1 的按模型裁剪仍可通过显式配置恢复（例如给 4B 配 `tools.allow: [read_image, web_search]`），但**提示词注入已在 v2 移除**，不再读取 `promptFile`。

## 文件

- 日志：`~/.dsh/local-llm/profile.log`，2 MiB 轮转 `.1`。
- 参考模板：`presets/profiles.default.yml`（说明默认行为与可选裁剪写法）。
- 配置规则写在 `cordis.patch.yml` 的 `local-profile.config`（可选；缺省使用内置默认 `local-native` profile）。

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

`profiles: []` 表示使用内置默认规则（只屏蔽 skill）。当前 profile 未导出 Config schema，配置是普通对象。

## 测试

```bash
node packages/dsh-local-profile/test/verify.mjs
```
