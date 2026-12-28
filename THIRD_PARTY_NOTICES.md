# 第三方声明（THIRD_PARTY_NOTICES）

本仓库包含以下随源码内置（vendored）的第三方组件。它们的原始文件（含 `LICENSE`）均保留在各自的
`node_modules` 目录中，并应随仓库一起提交。

## 内置组件清单

| 组件 | 版本 | 上游来源 | 许可证 | 仓库内位置 |
|---|---|---|---|---|
| `@deepseek-ai/schemastery` | 3.21.0 | DSH `0.4.0-rc.1`（`deepseek-harness` 仓库 `vendor/schemastery`；作者 Shigma） | MIT | `packages/dsh-local-models/node_modules/@deepseek-ai/schemastery/` |
| `@deepseek-ai/cosmokit` | 1.11.0 | DSH `0.4.0-rc.1`（`deepseek-harness` 仓库 `vendor/cosmokit`；作者 Shigma） | MIT | `packages/dsh-local-models/node_modules/@deepseek-ai/cosmokit/` |
| `sharp` | 0.35.6 | npm（上游 `lovell/sharp`；作者 Lovell Fuller） | Apache-2.0 | `packages/dsh-local-models/node_modules/sharp/` |
| `@img/colour` | 1.1.0 | npm（上游 `lovell/colour`） | MIT | `packages/dsh-local-models/node_modules/@img/colour/` |
| `@img/sharp-win32-x64` | 0.35.6 | npm（上游 `lovell/sharp` 的预编译二进制） | Apache-2.0 AND LGPL-3.0-or-later（包内 `package.json` 声明） | `packages/dsh-local-models/node_modules/@img/sharp-win32-x64/` |
| `detect-libc` | 2.1.2 | npm（上游 `lovell/detect-libc`；作者 Lovell Fuller） | Apache-2.0 | `packages/dsh-local-models/node_modules/detect-libc/` |
| `semver` | 7.8.6 | npm（上游 `npm/node-semver`） | ISC | `packages/dsh-local-models/node_modules/semver/` |

说明：

- 上表组件均为发行包原样保留（未修改）；`package.json`、`README` 与 `LICENSE` 文件随包保留。
- `@deepseek-ai/schemastery` 与 `@deepseek-ai/cosmokit` 用于让 `dsh-local-models` 插件在 DSH 宿主之外
  （例如 `npm run verify` 的离线/独立 Node 进程）也能解析到与宿主一致的 schema 校验实现。
  `schemastery` 的运行时只依赖 `@deepseek-ai/cosmokit`（`@standard-schema/spec` 仅用于类型），两者一起内置即可自洽运行。
- `sharp`、`@img/colour`、`@img/sharp-win32-x64`、`detect-libc`、`semver` 用于视觉模型的 WebP/GIF/动图转码
  （`lib/image-transcode.js` 动态加载），随包内嵌仅覆盖 Windows x64；其他平台由 `sharp` 动态加载失败后降级为文本占位。
  `@img/sharp-win32-x64` 的预编译包内含 libvips 等第三方组件，其 `package.json` 声明为 `Apache-2.0 AND LGPL-3.0-or-later`，
  具体许可见包内 `LICENSE` 与上游仓库。
- `.gitignore` 默认忽略 `node_modules/`，但通过逐层 `!` 规则显式保留了上述组件
  （见仓库根 `.gitignore` 与 `README.md`「vendored 依赖」一节），它们应随仓库一起提交。

## 许可证文本

### `@deepseek-ai/schemastery` 与 `@deepseek-ai/cosmokit`（MIT）

两者 `LICENSE` 内容相同，均为：

```text
MIT License

Copyright (c) 2021-present Shigma

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### `sharp`、`@img/sharp-win32-x64`、`detect-libc`（Apache-2.0）

Apache License 2.0 全文随包保留在各自的 `LICENSE` 文件中（原始发行文件，未修改）：

- `packages/dsh-local-models/node_modules/sharp/LICENSE`
- `packages/dsh-local-models/node_modules/@img/sharp-win32-x64/LICENSE`
- `packages/dsh-local-models/node_modules/detect-libc/LICENSE`

### `@img/colour`（MIT）

完整的第三方 MIT 声明见 `packages/dsh-local-models/node_modules/@img/colour/LICENSE.md`。

### `semver`（ISC）

ISC 许可证全文见 `packages/dsh-local-models/node_modules/semver/LICENSE`。

## 本仓库自身

本仓库（`dsh-local-models-repo`、`dsh-local-models` 及其内置 `local-models` / `local-profile` 组件）的代码以 MIT
许可证发布，全文见仓库根目录的 `LICENSE` 文件（与各 `package.json` 的 `license` 字段一致）。

运行时外部依赖（不随本仓库分发）：DSH 宿主（`@deepseek-ai/dsh-*`）、`llama.cpp` 的
`llama-server` 可执行文件、以及用户自备的 GGUF 模型与 mmproj 文件；它们的许可与分发条款
由各自的提供方决定。
