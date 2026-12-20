# Phase 1 报告：dsh-local-models 运行时骨架

日期：2026-12-20
状态：**实现完成，87/87 自测通过；DSH 插件页、bridge、宿主内模型启停与真实对话链路均已实测通过。**

## 1. 本阶段交付

### 1.1 仓库与包

- 一个仓库 `dsh-local-models`，两个独立插件包：
  - `packages/dsh-local-models`：运行时（Phase 1 已实现）。
  - `packages/dsh-local-profile`：精简层（Phase 3 占位，`apply()` 为空）。
- 运行时包导出 host 入口、`./client`、locale 与 icon；`cordis.patch.yml` 插入 `local-models` 行。
- vendored `@deepseek-ai/schemastery` 与 `@deepseek-ai/cosmokit`，许可证随包保留。

### 1.2 宿主核心

- `lib/index.js`：装配 Config、适配器、bridge、进程清理与空闲卸载。
- `lib/adapter.js`：`local-native` 的 `stream/listModels/resolveModel`；OpenAI SSE → DSH `StreamChunk`；文本、思考、工具调用、usage、finish/abort/error。
- `lib/supervisor.js`：随机回环端口、spawn、健康检查、日志、Windows 进程树停止、空闲卸载。
- `lib/store.js`：`config.json` 原子读写、模型校验、状态目录。
- `lib/bridge.js`：7 条回环 POST 路由与请求体/错误处理。

### 1.3 客户端

- `client.js`：`plugins.tab` 独立标签「本地模型」，展示引擎状态、模型卡、上下文编辑、启停、删除、空闲分钟数、日志错误提示与空态。
- `client.dev.html`：静态预览（不参与插件打包）。

## 2. 验证结果

### 2.1 自动化测试

```text
node packages/dsh-local-models/test/verify.mjs --quiet
文件：7/7 通过；测试：87/87 通过，0 失败
```

覆盖：

- SSE：UTF-8 跨 chunk、文本/思考/工具分片、usage 先于 finish、stop/length/tool_calls、空响应、`[DONE]`、断流、abort、并发隔离。
- 请求体：消息角色、图片、工具 schema、思考档位、max_tokens、temperature/stop。
- 适配器：假 llama-server 的 SSE/HTTP 错误、图片读取、模型目录与 resolveModel；显式覆盖 `providerRetryPolicy` / `imageRequestPricing` / `imageRequestTarget` / `prepareCall`，避免鸭子类型适配器缺少基类方法导致 DSH 激活失败。
- bridge：回环/Host/Origin 校验、7 路由成功形状与错误传播。
- store：模型校验、损坏 JSON 回退、原子写与临时目录往返。
- 插件注册：`local-native` adapter 与 7 条路由在 stub host 上注册并清理。
- 客户端：12 个逻辑契约测试（加载、槽位、渲染、保存/启停/删除、错误、容错、CSS 变量白名单）。

### 2.2 真实 RTX 5060 + llama.cpp b13526

使用 `D:/llama-poc/engine/llama-server.exe` 与 `.poc/models/` 的 GGUF 硬链接，通过本插件适配器实际请求：

| 模型 | 配置 | 结果 |
|---|---|---|
| Qwen3.5 4B | 32K + mmproj，`reasoningEffort:'off'` | 文本“只回一个字：好” → `好`，无 reasoning；`finish:stop`；usage 17/2/19 |
| Qwen3.5 4B | 32K + mmproj，工具 schema | 正确返回 `web_search {"query":"上海今天天气"}`；`finish:tool-calls`；usage 281/28/309 |
| Qwen3.5 4B | 32K + mmproj，PNG 图片块 | 成功读取 attachments mock 的 PNG 并生成回答；`finish:stop`；无 reasoning |
| Qwen3.5 9B | 32K，纯文本，`reasoningEffort:'off'` | 三句话解释 RAG，`finish:stop`，usage 20/78/98 |
| DeepSeek R1 8B | 24K，`thinking:'always'` | reasoning 与正文分块正常，`finish:stop`；两次数学题均完成但答案不稳定（一次 30/11，非 12/5），属于小模型准确率问题，不是流式协议问题 |

结论：适配器、进程管理、SSE 翻译、工具调用、图片 data URL 与思考流在真实 llama-server 上均工作。

### 2.3 DSH profile 安装

- 已备份：
  - `~/.dsh/profiles/desktop/package.json.bak-local-models-20261220`
  - `~/.dsh/profiles/desktop/pnpm-lock.yaml.bak-local-models-20261220`
- 已在 profile `package.json` 增加 `dsh-local-models` 的 `link:` 依赖，并加入 `dsh.profile.bundles`。
- `pnpm install` 成功，`node_modules/dsh-local-models` 链接到本仓库。
- 已生成 `~/.dsh/local-models/config.json`（4B/9B/R1 三条，引擎指向 `D:/llama-poc/engine/llama-server.exe`）。
- **DSH 内已验证**：
  - 插件页出现「本地模型」标签，引擎状态显示“正常”，三张模型卡均已渲染；
  - 宿主日志：`apply start → before registerAdapter → after registerAdapter → bridge registered: 7 routes → apply complete`；
  - `POST /api/dsh-local-models/state` 返回 200 与三条模型状态；
  - 通过 bridge 在 DSH 宿主内启动 4B：`state:running, pid:1812, port:14034, contextWindow:32768`，`/v1/models` 可访问；
  - 通过 bridge 停止 4B：状态恢复 `stopped`，`runningModelId:null`；
  - 修复了首次激活失败：鸭子类型适配器缺少 `providerRetryPolicy`，已显式补齐 `providerRetryPolicy` / `imageRequestPricing` / `imageRequestTarget` / `prepareCall` 并新增回归测试。
- **DSH 真实对话已通过**：
  - 在对话页选择「本地模型（llama.cpp）」→ Qwen3.5 4B 视觉，发送“只回一个字：好”；
  - 2 秒完成，回复“好”，用量 5.1K tokens，`finish:stop`；
  - `dsh-local-trim` 实测：工具 109 → 2，系统提示词正文 30,561 → 4,120 字符；
  - 为让 Phase 1 立即可用，已将 `local-native` 加入现有 `dsh-local-trim.routes`，并补齐三个 `local-native` 模型的 `compaction-basic.modelPolicies`；备份为 `cordis.patch.yml.bak-local-native-trim-20261220`。Phase 3 再由 `dsh-local-profile` 接管。
- **Phase 2 可开始**：引擎下载/校验、GGUF/Ollama 导入、显存预算与更完整的设置页。

## 3. 已知限制

1. 不做引擎自动下载、GGUF 自动解析、Ollama 一键扫描；模型由配置文件或 bridge 管理。
2. WebP/GIF 需要插件内可解析的 `sharp` 才能转 PNG；缺失时降级为占位文本。JPEG/PNG 已实测。
3. R1 思考不可关闭；数学准确率存在波动，设置页不能宣称“关思考”。
4. 运行状态在内存中，重启 DSH 后需重新启动模型；空闲卸载默认 10 分钟。
5. 日志持续追加、不轮转；bridge 只读尾部。
6. `dsh-local-profile` 尚未实现，当前安装不会改变会话行为。
7. 9B 32K 长时间稳定性、DSH 真实图片附件链路、DSH compaction 配合仍需在 Phase 2 的宿主内验收。

## 4. 下一步（Phase 2）

1. 重启 DSH，验收插件页标签、模型卡与 bridge。
2. 在 DSH 会话中选择 `local-native/qwen3.5-4b`，验证真实附件、工具调用、`contextWindow` 与 compaction。
3. 引擎资产下载/校验/GPU 复核（主包 + cudart，sha256）。
4. GGUF 解析与 Ollama 硬链接导入向导。
5. 更完整的显存预算与启动参数设置；日志轮转与崩溃诊断。
6. Phase 3 再实现 `dsh-local-profile`，与 `dsh-local-trim` 做 A/B 验收后切换。
