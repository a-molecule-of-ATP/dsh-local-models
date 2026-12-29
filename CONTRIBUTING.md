# 贡献指南（CONTRIBUTING）

感谢愿意改进 `dsh-local-models`。本仓库主要在 Windows + DSH 桌面端开发与验证，下面是最小必要的约定。

## 环境

- Node.js >= 20（`packages/dsh-local-models/package.json` 的 `engines.node`；当前开发与测试环境为 Node.js 22/26）
- pnpm、DSH 桌面端（插件声明 `engines.dsh >= 0.3.0-rc.1 <0.5.0-0`）
- 真实联调需要 `llama-server.exe` 与自备 GGUF 模型；`npm run verify` 不需要（假 llama-server + 临时目录）

## ⚠️ 不要执行安装命令重建依赖

`packages/dsh-local-models/node_modules/` 下有必须随仓库提交的 vendored 依赖：`@deepseek-ai/schemastery`、`@deepseek-ai/cosmokit`、`sharp@0.35.6`、`@img/colour`、`@img/sharp-win32-x64`、`detect-libc`、`semver`。仓库 `.gitignore` 用逐层 `!` 规则放行它们，其余 `node_modules` 仍然忽略。

- 不要在仓库根执行 `npm install` / `pnpm install` / `git clean`：可能重建或删除 `node_modules`，清掉 vendored 文件。
- 如误删或改坏已入库的 vendored 文件：`git checkout -- packages/dsh-local-models/node_modules` 恢复（未跟踪文件不会恢复）。
- 用 `git status --ignored` 或 `git check-ignore -v <路径>` 确认文件是否被忽略。
- 不要提交 `*.log`、`*.bak*`、`dist/`、`*.tgz`、本地模型文件、个人路径或凭据。

## 开发与验证

- 前端源码在 `client-src/dsh-local-models/`（由 `manifest.json` 定序）。改前端后执行 `npm run build:client` 生成 `packages/dsh-local-models/client.js`；不要直接改生成产物。
- 提交前在仓库根执行：

  ```bash
  npm run verify
  ```

  它会先校验 `client.js` 与源码一致（`build-client.mjs --check`），再运行 `packages/dsh-local-models/test/verify.mjs`。测试不启动真实模型、不写用户 profile、不使用固定端口。
- 开发期接入 DSH、热重载与发布脚本的完整步骤见根 [README.md](README.md) 的「安装 / 开发步骤」。

## 文档同步

- 改插件行为、配置字段、bridge 路由或启动参数时，同步更新根 [README.md](README.md) 与 [packages/dsh-local-models/README.md](packages/dsh-local-models/README.md)。
- 调整 `lib/` 或 `client-src/` 的文件结构时，同步更新根 README 的「仓库结构」。
- 新增或改动组件展示元信息（`cordis.patch.yml` 子组件、`exports` 里的 `./<subpath>/icon`、`./<subpath>/locale/*.json`、图标 SVG）时，同步更新根 README「单包三组件」、包 README 与 `docs/README.md`；`bundle.test.mjs` 有对应契约断言。
- 增删文档、示意图（`docs/assets/*.svg`）或调整文档职责时，同步更新 [`docs/README.md`](docs/README.md) 的文档地图与当前快照。
- 改架构或请求链路后，同步更新 `docs/assets/architecture.svg` / `docs/assets/request-flow.svg` / `docs/assets/quick-start.svg`（保持纯 SVG、自包含、可离线打开）。
- 增删 vendored 依赖或升级版本时，同步更新 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)、[packages/dsh-local-models/THIRD_PARTY_NOTICES.md](packages/dsh-local-models/THIRD_PARTY_NOTICES.md)（两份保持一致）以及 `.gitignore` 的放行规则。
- 面板行为变化时更新 README 的面板说明；历史归档 `docs/archive/` 只读，不改写。

## 提交与 PR

- 提交信息沿用现有风格：`type(scope): 摘要`（如 `fix(compat): …`、`refactor(profile): …`），正文写清原因与验证方式。
- 一个 PR 聚焦一件事；纯重构与行为变更分开提。
- 在 PR 描述中写清楚：改了什么、怎么验证（`npm run verify` 的结果或手工步骤）以及已知限制。
- 涉及发布/打包的 `scripts/release.mjs` 与 `dist/` 产物不随常规 PR 提交。

## 许可证

提交贡献即表示同意以 MIT 许可证发布（见 [LICENSE](LICENSE)）。
