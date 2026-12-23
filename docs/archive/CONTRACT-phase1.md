# Phase 1 契约（dsh-local-models 0.1.0）

日期：2026-12-20。**本文件由主代理维护，子代理只读，不得修改。** 发现缺口请回报主代理。

## 1. 路径与状态文件

- 状态目录：`DSH_LOCAL_MODELS_STATE_DIR` 环境变量优先；否则 `${DSH_HOME:-~/.dsh}/local-models`。
- 配置文件：`<stateDir>/config.json`（UTF-8，整文件原子替换写入）：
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
        "gguf": "C:/.../qwen3.5-4b.gguf",
        "mmproj": "C:/.../qwen3.5-4b-mmproj.gguf",
        "contextWindow": 32768,
        "maxTokens": 4096,
        "vision": true,
        "thinking": "toggle",
        "extraArgs": []
      }
    ]
  }
  ```
- `id`：`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`；`thinking` ∈ `toggle | always | none`；`mmproj` 可为 `null`/省略；`extraArgs` 字符串数组（只允许白名单参数，Phase 1 存下即传给 llama-server 尾部，带 `--` 才接受）。
- 日志文件：`<stateDir>/logs/<id>.log`；运行时只保留尾部若干 KB。

## 2. HTTP bridge（宿主 `webServer` 注册）

前缀 `/api/dsh-local-models`，全部 `POST`，JSON 请求/响应；`auth: 'anonymous'` + 自行校验：对端回环、Host 为回环主机名、`sec-fetch-site !== 'cross-site'`、Origin（若有）为回环。非本地 403，非 POST 405，坏 JSON 400。

成功：HTTP 200 `{ "ok": true, ...data }`；业务错误：HTTP 200 `{ "ok": false, "error": "中文错误信息" }`。

| 路由 | 请求体 | 成功响应（除 `ok` 外） |
|---|---|---|
| `/state` | `{}` | `{ state }` |
| `/start` | `{ id }` | `{ runtime }`（启动并等到 `/v1/models` 就绪；最多等 120s） |
| `/stop` | `{ id?: string }` | `{}`（缺省停全部） |
| `/save-model` | `{ model }` | `{ state }`（新增或按 id 覆盖） |
| `/delete-model` | `{ id }` | `{ state }`（若在运行先停止） |
| `/save-settings` | `{ enginePath?, idleMinutes?, autoStartOnRequest? }` | `{ state }` |
| `/log-tail` | `{ id, bytes?: number }` | `{ text }`（默认 8192 字节） |

`state` 形状：
```json
{
  "version": 1,
  "engine": { "path": "…", "exists": true, "runningModelId": "qwen3.5-4b" },
  "idleMinutes": 10,
  "autoStartOnRequest": true,
  "models": [
    { "id": "…", "name": "…", "gguf": "…", "mmproj": null, "contextWindow": 32768,
      "maxTokens": 4096, "vision": true, "thinking": "toggle", "extraArgs": [],
      "budget": { "estimatedMiB": 4323, "weightsMiB": 3171, "kvMiB": 512, "safetyMiB": 640,
                  "freeMiB": 7043, "totalMiB": 8150, "fits": true, "headroomMiB": 2720,
                  "suggestedContextWindow": 32768, "confidence": "high", "kvType": "q8_0" },
      "runtime": { "state": "stopped", "pid": null, "port": null, "contextWindow": null,
                   "startedAt": null, "lastError": null } }
  ]
}
```
`runtime.state` ∈ `stopped | starting | running | stopping | error`。`port` 是实际监听端口（随机空闲端口），`contextWindow` 是实际下发的 `-c`。

## 3. 适配器（provider `local-native`）

- `providerInfo('local-native')` → `{ id: 'local-native', name: '本地模型（llama.cpp）' }`。
- `listModels('local-native')` → `[{ provider:'local-native', id, name, inputModalities }]`；`inputModalities` = `vision ? ['text','image'] : ['text']`。
- `resolveModel('local-native', id)` → `{ provider, id, name, inputModalities, context:{contextWindow}, defaultMaxTokens:maxTokens, reasoning? }`：
  - `thinking === 'toggle'` → `reasoning: { efforts:[{id:'off',name:'关闭思考'},{id:'low',name:'轻度思考'}], defaultEffort:'off' }`
  - `thinking === 'always' | 'none'` → 不提供 `reasoning`。
- `stream(options)` 是 async generator，产出 `StreamChunk`。llama-server 请求：`POST http://127.0.0.1:<port>/v1/chat/completions`，`stream:true, stream_options:{include_usage:true}`。
- Chunk 顺序：文本/思考/工具调用按首次出现分配连续 `index`（同一输出类型复用同一 index，结束后不再开新块）；每块 `block-start` 一次、`block-end` 一次（退出循环前关闭所有未关块）；`usage` 在 `finish` 之前；`finish` 之后不再产出；`finish.reason`：
  - `finish_reason: stop → {kind:'stop'}`、`length → {kind:'max-tokens'}`、`tool_calls → {kind:'tool-calls'}`
  - 空响应（无任何块且 stop）→ `{kind:'error', failure:{message, code:'EMPTY_RESPONSE'}}`
  - HTTP 错误 → `{kind:'error', failure:{message, code, status}}`：上下文超限类 400 → `CONTEXT_WINDOW_EXCEEDED`，其余 `SERVER`
  - `options.signal` 中止 → `{kind:'aborted', failure:{message:'aborted', code:'ABORTED'}}`
  - 连接中断/网络异常 → `{kind:'error', failure:{message, code:'TRANSPORT'}}`
- 工具调用：OpenAI `delta.tool_calls[]` 按 `index` 分块；`id` 缺失时生成 `call_<blockIndex>_<toolIndex>`；`name` 只在已知时带上；`argumentsDelta` 为原始 JSON 片段；结束 `block-end.block` = `{type:'tool-call', id, name, arguments}`。
- 思考：`delta.reasoning_content` → `reasoning-delta`（`blockType:'reasoning'`）；`reasoningEffort==='off'` 时请求体带 `chat_template_kwargs:{enable_thinking:false}`；`'low'` 带 `reasoning_effort:'low'`。
- 工具请求转换：`options.tools` → `[{type:'function', function:{name, description, parameters}}]`。
- 消息转换：system/developer → system；user 文本/图片（图片需 `input_modalities` 含 image）；assistant 文本+tool-call（忽略 reasoning）；tool → `{role:'tool', tool_call_id, content}`。

## 4. 客户端（`client.js`）

- `window.__ModuleLoader__.load({ id:'dsh-local-models', factory(require){ return { inject:['slots'], apply(ctx){…} } } })`。
- 在 `plugins.tab` 槽位注册：`{ name:'plugins.tab', id:'local-models', order:30, label:'本地模型' }`；组件用 `require('react')` 的 `createElement`，**不引入其它 UI 包**；样式只用内联样式 + 宿主 CSS 变量（`--card`、`--muted`、`--border`、`--foreground`、`--muted-foreground`、`--status-*`、`--border-radius-*`）。
- 所有数据走 bridge：挂载时 POST `/state`，操作后重新拉取；2 秒轮询可接受（页面不可见时可跳过）。
- 组件展示：顶部标题「本地模型」+ 引擎路径/GPU 状态；模型卡列表（名称、上下文、显存预算条与建议、状态、启动/停止、删除）；高级模型设置（GGUF/mmproj、maxTokens、ngl/fit/FA/KV/np、图片 tokens、thinking、extraArgs）；引擎路径与自动启动；空态/错误提示。Phase 1 不做导入向导/引擎下载。

## 5. 测试夹具（`test/`）

- 不碰 `lib/` 与 `client.js`；不启动真实模型、不占用 DSH 端口、不写用户 profile。
- 用 `DSH_LOCAL_MODELS_STATE_DIR` 指向临时目录；假 llama-server 用 `node:http` 绑定 `127.0.0.1:0`。
- `npm run verify` 跑 `test/verify.mjs`（可聚合多个 `test/*.test.mjs`）。
