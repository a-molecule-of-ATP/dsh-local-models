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
- 清单：`${DSH_HOME:-~/.dsh}/local-models/catalog.json`（由 `dsh-local-profile` 写入，面板读取）
- 日志：`${DSH_HOME:-~/.dsh}/local-models/logs/<id>.log`（启动前超 5 MiB 轮转）、`plugin.log`（超 2 MiB 轮转）
- 托管引擎：`<stateDir>/runtime/<dirName>/`（如 `b13526-cuda13.5-x64`）；`.downloads/` 存 zip 与 `.part`（可续传），`.install.json` 为安装完成标记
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
  ],
  "toolProfiles": {
    "deepseek-r1-8b": { "allow": ["read", "grep", "glob"], "keepMeta": ["context:file-reference"] }
  },
  "toolPresets": [{ "id": "tp-1a2b3c4d", "name": "识图精简", "tools": ["read_image", "read"] }],
  "sectionPresets": [{ "id": "sp-5e6f7a8b", "name": "全撤回", "sections": [] }]
}
```

`toolProfiles` 是面板保存的按模型覆盖：`allow` 非空才生效（空数组保存等于删除覆盖、回退默认，面板禁止保存零工具）；
`keepMeta` 显式给出数组即生效，`[]` 表示撤回全部独立说明段。工具名只做字符正则校验，不再限定 9 个名字；
预设全局共享，每类最多 30 个、名称 1–32 字（同名保存覆盖）。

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
- **预算按“没有本地模型运行时的空闲显存”估算**：同一时间只允许一个模型驻留，切换模型会先停旧再起新。
  因此有本地模型运行时，会把该运行模型的估算占用加回实时空闲值（`basisFreeMiB`）再算 `fits` / 建议上下文；
  其他程序占用照常扣除（`totalMiB - 实时空闲`）。引擎卡仍显示实时空闲（`liveFreeMiB`）。
- 预计超过空闲基线时，设置页会标红并建议一个更小的上下文；若运行中模型占用被加回，面板会显示一行差异说明。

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

## 面板与白名单

- **布局**：页头 → 引擎状态卡（实时 GPU）→ 引擎与自动启动设置 → 横向模型条（点击切换）→ 选中模型详情（预算 / 上下文 / 高级设置 / 启停删）→ 全局设置 → 「允许的工具」「保留的说明段」→ 底部操作条。
- **清单来源**：`state.whitelist.catalog` 读取自 `catalog.json` 并注解来源（`DSH 核心 · 原生内置` / 各插件）、中文释义；
  `locked: true` 表示宿主自注册、`restrict` 拿不掉（如 `cua_run_code`），面板禁用勾选并标注「宿主自注册 · 不可移除」；
  其余工具只以勾选表示是否启用（`visible` 是最近一次本地模型拼装的全局快照，可能来自另一个档位，不能当作「当前不可用」展示）。
- **说明段预览**：每个说明段行末有 `预览` 按钮，弹窗展示最近一次 `system-prompt/assemble` 置空前采集的原文；
  条件性说明段（如未进入计划模式时的 `plan:status`、无 MCP 服务器时的 `mcp-resource-servers`、未启用对应工具时的 `tool:*`）本次拼装没有正文，显示「本次为空」而不出预览按钮。
- **分组交互**：按来源插件分组，首组默认展开；组头三态复选框（整组全选 / 清空，半选显示横杠）；`展开全部 / 收起全部`；
  搜索按名称 / 中文 / 来源过滤并强制展开；工具卡额外有 `清空全部勾选`、`只看已勾选`；说明段两列紧凑网格并显示原文字数。
- **预设**：工具卡与说明段卡各有一排用途预设（工具：日常对话 / 识图 OCR / 编程 / 网页调研 / 全部启用；说明段：仅元信息 / 元信息 + 工具说明 / 全部保留 / 全部撤回）。
  点 `+ 保存为预设` 把当前勾选存为用户预设（同名覆盖），用户预设可改名 / 删除；内置预设不可改，名称不可占用。预设只影响当前模型的草稿，保存白名单后才写入 `toolProfiles`。
- **草稿与保存**：各模型草稿互不影响；`保存白名单` 只提交当前模型的 `{ allow, keepMeta }`（未改动、零工具时禁用，零工具时显示「至少保留一个工具」）；
  `恢复默认` 发送 `{ toolProfiles: { [模型]: null } }` 删除覆盖；`刷新清单` 重新拉 `/state`。保存后 `dsh-local-profile` 在下个轮询周期热生效，无需重启 DSH。
- **样式约束**：`client.js` 只注入 `.dsh-lm-*` 作用域 CSS，仅使用 12 个已核实的 `--dsw-alias-*` 令牌；禁用原生 `<select>/<option>`；内联 style 只用于预算条宽度百分比。

## 引擎托管下载（P0-1 后端）

- **静态版本表** `lib/engine-plans.js`：release `b13526`，三种后端——`cuda13.5`（推荐，主包 240,449,213 B + cudart 426,314,199 B，sha256 写死）、`vulkan`（31,107,162 B）、`cpu`（27,726,376 B）；资产含官方下载 URL、GitHub asset id / API 端点、必需文件列表。运行时不查 GitHub API。
- **下载通道** `lib/engine-download.js`：Windows 调 `System32\curl.exe`（继承系统代理 env）；每个资产按「API 资产端点（`Accept: application/octet-stream`，经代理更稳）→ 浏览器下载地址」尝试；带代理全部失败时用 `--noproxy *` 直连重试一轮。`.part` 断点续传（`-C -`），轮询文件大小上报进度；完成后校验大小 + sha256，不匹配删坏文件并整体重试 1 次；取消保留 `.part`。
  2026-12-24 实测：当前本机代理拦截 `github.com`，但 API 资产端点 → `release-assets.githubusercontent.com` 可用；CPU 包真实下载 4.1s 完成、sha256 与静态表一致。
- **解压与安装** `lib/engine-install.js`：`System32\tar.exe`（bsdtar 3.8.9）先 `-tf` / `-tvf` 列出条目，拒绝绝对路径、`..`、反斜杠、空字节、符号/硬链接条目；解压到 `runtime/.tmp-*` → 校验 `requiredFiles` → 写 `.install.json` → 清理无效旧目录后原子 rename 为 `runtime/<version>-<backend>-x64/`；失败/取消清理临时目录（保留 `.downloads/`）。已有有效安装（标记与文件均匹配）直接复用，不联网、不重解压。
- **状态与任务** `lib/engine-manager.js`：单任务互斥，`state.engine` 增加
  `managed: [{version, backend, dirName, dir, exePath, valid, installedAt}]`、`job: null | {id, state, version, backend, asset, received, total, completedBytes, totalBytes, percent, resumed, direct, via, dir, exePath, enginePath, error:{code,message}|null, startedAt, finishedAt}`、`backends: [...摘要]`。
  `state` 为 `checking / downloading / extracting / done / error / canceled`。安装成功仅当当前 `enginePath` 为空或文件不存在时自动写入托管 `llama-server.exe`（不覆盖用户已有有效引擎）；错误 code 如 `ENGINE_DISK_FULL / ENGINE_DOWNLOAD_FAILED / ENGINE_DOWNLOAD_CANCELED / ENGINE_ARCHIVE_HASH_MISMATCH / ENGINE_ARCHIVE_SIZE_MISMATCH / ENGINE_ARCHIVE_UNSAFE / ENGINE_INSTALL_INCOMPLETE`。
- **面板入口待接**：UI 冻结期间未加按钮；接入设计见工作区 `UI未处理事项.md` §3（下载确认、进度、sha 校验、失败提示、引擎卡更新）。

## 插件页 bridge

全部为 POST JSON 请求，`auth: 'anonymous'` + 回环/Host/Origin 校验；非本机请求返回 403。

| 路由 | 请求体 | 说明 |
|---|---|---|
| `/api/dsh-local-models/state` | `{}` | 配置 + 引擎 + 模型运行状态 + `whitelist`（默认值、清单、预设） |
| `/api/dsh-local-models/start` | `{id}` | 启动并等待就绪 |
| `/api/dsh-local-models/stop` | `{id?}` | 停一个或全部 |
| `/api/dsh-local-models/save-model` | `{model}` | 新增/覆盖模型卡 |
| `/api/dsh-local-models/delete-model` | `{id}` | 停止并删除配置（不删 GGUF） |
| `/api/dsh-local-models/save-settings` | `{enginePath?, idleMinutes?, autoStartOnRequest?, toolProfiles?, toolPresets?, sectionPresets?}` | 保存全局设置 / 白名单覆盖（按模型键合并，`null` 删除）/ 预设（整体替换） |
| `/api/dsh-local-models/engine-install` | `{confirm: true, version?, backend?}` | 后台下载/校验/解压托管引擎；`confirm` 非 `true` 拒绝；同一时刻仅一个任务；进度读 `state.engine.job` |
| `/api/dsh-local-models/engine-cancel` | `{}` | 取消进行中的引擎任务（保留 `.part` 与已下载 zip，可续传） |
| `/api/dsh-local-models/log-tail` | `{id, bytes?}` | 读取日志尾部 |

成功：`{ "ok": true, ... }`；业务错误：`{ "ok": false, "error": "..." }`。

## 故障排查

- **插件页没有「本地模型」标签**：确认 `dsh.profile.bundles` 含 `dsh-local-models`，profile 目录执行过 `pnpm install`，并重启 DSH。
- **启动报找不到引擎**：在标签页全局设置或 `config.json` 填写 `llama-server.exe` 绝对路径。
- **CUDA 未生效**：优先用托管下载（`engine-install`，CUDA 13.5 自动包含主包 + cudart 并校验 sha256）；手动引擎请确认同时放了 `ggml-cuda.dll` 与 `cublas64_13.dll / cublasLt64_13.dll / cudart64_13.dll`。面板下载入口尚未接（UI 冻结），当前可经 bridge 或后续 UI 触发。
- **模型启动了但请求失败**：查看标签页错误提示与 `logs/<id>.log`；确认端口为回环、模型文件存在、显存足够。
- **带透明图片被省略**：插件内没有可解析的 `sharp`；当前会退化为文本占位，不会让整次对话失败。
- **改了上下文但运行状态没变**：保存模型会先停止该模型，再写入新配置；下次启动按新 `-c` 生效，不会静默重启。

## 测试

```bash
npm run verify
# 或
node packages/dsh-local-models/test/verify.mjs
```

覆盖 SSE 翻译、请求体映射、假 llama-server 联调、bridge 回环校验、配置读写、白名单/预设校验、清单注解、显存空闲基线、日志轮转、客户端渲染与交互、插件注册生命周期，以及引擎静态表/下载回退与续传/哈希校验/zip 安全校验/安装标记与清理/单任务 job 控制器（`engine.test.mjs` 13 项、`engine-manager.test.mjs` 5 项）。测试只使用临时目录与随机回环端口，不启动真实模型。
