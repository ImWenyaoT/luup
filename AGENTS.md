# Luup

Luup 使用 TypeScript、pnpm 和 Turborepo；Node 版本见 `.nvmrc`。Web 与 Electron 共用 Luup API 和 Eve 服务。研究编排写在 Eve 原生工作流中，每个角色在独立的子会话里工作。

## 仓库布局

- `apps/server/agent/` 保存 Eve 根 Agent、子 Agent、工具、工作流和会话钩子。
- `apps/server/src/` 提供 API、模型配置、来源工具、研究判定、SQLite 和 Mill。供应商配置经 `seams/providers.ts` 读取，ChatGPT 凭据由 `seams/siwc.ts` 管理。
- `apps/web/` 是 Next.js 聊天工作台。`apps/desktop/` 是启动本机服务并呈现工作台的 Electron 应用。
- `data/`、`docs/` 和 `memory/` 保留历史题库与研究材料。已注册的实验协议修改须走 amendment。
- `outputs/` 保存本地派生文件。研究记录位于 `LUUP_DATABASE` 指定的 SQLite 数据库。

## 开发与验证

在仓库根目录运行 `pnpm install --frozen-lockfile` 安装依赖。`pnpm dev` 开发 Web 与 API，`pnpm dev:agent` 调试同一份 Eve Agent。修改 SDK 用法前核对安装版本的类型和文档。

`pnpm run ci` 检查 TypeScript、lint、格式、构建和覆盖率。服务端和 Web 的函数及行覆盖率下限各为 80%。构建后运行 `node --test apps/server/test/eve-product.e2e.mjs` 验证原生研究流程，运行 `pnpm test:e2e` 验证浏览器交付。

[现行研究架构](docs/design/autoresearch.md) · [桌面开发](apps/desktop/README.md) · [历史 ADR](docs/adr/)

## Learned User Preferences

- 优先把现有技术栈用全、用精，而不是为现代化引入新依赖或平行工具链
- 测试要扎实、覆盖率尽量拉高；认真对待 CI，避免弄乱 main
- 多 agent / harness 协作按森林语义：默认真错、独立 critique、允许高拒收，仅 verified 有用才 merge 进共享知识面；拒绝公司式互相改稿
- 大块工作倾向并行 subagents 提案、由父 agent 做核实与合并
- 实质设计偏好自上而下：先 specs / 需求与架构接口，再往下分层；同类能力先想清模式再减少重复
- **前端 UI 优先 Astryx**：新表面从 `pnpm exec astryx template`（如 `shell-nav`）起手；组件用 `@astryxdesign/core`，主题用 `theme-neutral`；少写自定义 CSS / emotion
