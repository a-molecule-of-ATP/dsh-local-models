# 第三方声明（THIRD_PARTY_NOTICES）

本仓库包含以下随源码内置（vendored）的第三方组件。它们原样取自 DeepSeek Harness（DSH）
`0.4.0-rc.1` 发行包内的 `@deepseek-ai/*` 包，用于让 `dsh-local-models` 插件在 DSH 宿主之外
（例如 `npm run verify` 的离线/独立 Node 进程）也能解析到与宿主一致的 schema 校验实现。

## 内置组件清单

| 组件 | 版本 | 上游来源 | 许可证 | 仓库内位置 |
|---|---|---|---|---|
| `@deepseek-ai/schemastery` | 3.21.0 | DSH `0.4.0-rc.1`（`deepseek-harness` 仓库 `vendor/schemastery`；作者 Shigma） | MIT | `packages/dsh-local-models/node_modules/@deepseek-ai/schemastery/` |
| `@deepseek-ai/cosmokit` | 1.11.0 | DSH `0.4.0-rc.1`（`deepseek-harness` 仓库 `vendor/cosmokit`；作者 Shigma） | MIT | `packages/dsh-local-models/node_modules/@deepseek-ai/cosmokit/` |

说明：

- 两个包均为 **原样复制，未做任何修改**；`lib/`、`src/`、`package.json`、`README.md` 与
  `LICENSE` 都随包保留。
- `schemastery` 的运行时只依赖 `@deepseek-ai/cosmokit`（`package.json` 里声明的
  `@standard-schema/spec` 仅用于类型），两者一起内置即可自洽运行。
- 原始 `LICENSE` 文件位于：
  - `packages/dsh-local-models/node_modules/@deepseek-ai/schemastery/LICENSE`
  - `packages/dsh-local-models/node_modules/@deepseek-ai/cosmokit/LICENSE`
- `.gitignore` 默认忽略 `node_modules/`，但通过逐层 `!` 规则显式保留了上述两个 vendored 包
  （见仓库根 `.gitignore` 与 `README.md`「vendored 依赖」一节），它们应随仓库一起提交。

## 许可证文本（MIT）

`schemastery` 与 `cosmokit` 的 `LICENSE` 内容相同，均为：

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

## 本仓库自身

本仓库（`dsh-local-models-repo`、`dsh-local-models` 及其内置 `local-models` / `local-profile` 组件）的代码以 MIT
许可证发布（见各 `package.json` 的 `license` 字段）。

运行时外部依赖（不随本仓库分发）：DSH 宿主（`@deepseek-ai/dsh-*`）、`llama.cpp` 的
`llama-server` 可执行文件、以及用户自备的 GGUF 模型与 mmproj 文件；它们的许可与分发条款
由各自的提供方决定。
