# dsh-local-models

DSH 本地模型运行时插件：管理 llama.cpp 引擎与本地 GGUF 模型，并以 `local-native` provider 接入 DSH 的对话链路。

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
- 日志：`${DSH_HOME:-~/.dsh}/local-models/logs/<id>.log`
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
  ]
}
```

字段规则：

- `id`：`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`。
- `contextWindow`：2048–1048576，对应 llama-server `-c`。
- `maxTokens`：256–32768，对应请求 `max_tokens` 与 DSH `defaultMaxTokens`。
- `thinking`：`toggle`（Qwen，提供 off/low 思考档）、`always`（R1，不提供关思考档）、`none`。
- `ngl`：0–999，默认 99；`fit:true` 时使用 `--fit on` 并省略 `-ngl`。
- `flashAttention`：`on / off / auto`；`kvType`：`q8_0 / f16`；`parallel`：1–8。
- `imageMinTokens` / `imageMaxTokens`：视觉模型的图片 token 预算，可留空。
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
- 预计超过空闲显存时，设置页会标红并建议一个更小的上下文；
- 同一时间只允许一个模型驻留；启动另一个模型前会自动停止当前模型。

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
- 图片通过 `ctx.attachments.readImage` 读取；JPEG/PNG 直接内联 data URL，WebP/GIF 尝试用 `sharp` 转 PNG，缺失时降级占位文本。

## 插件页 bridge

全部为 POST JSON 请求，`auth: 'anonymous'` + 回环/Host/Origin 校验；非本机请求返回 403。

| 路由 | 请求体 | 说明 |
|---|---|---|
| `/api/dsh-local-models/state` | `{}` | 配置 + 引擎 + 模型运行状态 |
| `/api/dsh-local-models/start` | `{id}` | 启动并等待就绪 |
| `/api/dsh-local-models/stop` | `{id?}` | 停一个或全部 |
| `/api/dsh-local-models/save-model` | `{model}` | 新增/覆盖模型卡 |
| `/api/dsh-local-models/delete-model` | `{id}` | 停止并删除配置（不删 GGUF） |
| `/api/dsh-local-models/save-settings` | `{enginePath?, idleMinutes?, autoStartOnRequest?}` | 保存全局设置 |
| `/api/dsh-local-models/log-tail` | `{id, bytes?}` | 读取日志尾部 |

成功：`{ "ok": true, ... }`；业务错误：`{ "ok": false, "error": "..." }`。

## 故障排查

- **插件页没有「本地模型」标签**：确认 `dsh.profile.bundles` 含 `dsh-local-models`，profile 目录执行过 `pnpm install`，并重启 DSH。
- **启动报找不到引擎**：在标签页全局设置或 `config.json` 填写 `llama-server.exe` 绝对路径。
- **CUDA 未生效**：当前插件不会自动下载 cudart；请使用 Phase 0 验证过的完整 llama.cpp CUDA 构建（主包 + cudart）。
- **模型启动了但请求失败**：查看标签页错误提示与 `logs/<id>.log`；确认端口为回环、模型文件存在、显存足够。
- **带透明图片被省略**：插件内没有可解析的 `sharp`；当前会退化为文本占位，不会让整次对话失败。
- **改了上下文但运行状态没变**：保存模型会先停止该模型，再写入新配置；下次启动按新 `-c` 生效，不会静默重启。

## 测试

```bash
npm run verify
# 或
node packages/dsh-local-models/test/verify.mjs
```

覆盖 SSE 翻译、请求体映射、假 llama-server 联调、bridge 回环校验、配置读写、客户端渲染与操作、插件注册生命周期。测试只使用临时目录与随机回环端口，不启动真实模型。
