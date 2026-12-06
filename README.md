# Luup

Luup 是一个 TypeScript 研究助手。聊天和文件上传进入本地 API，文献与网页检索结果经过独立评审后交付。研究任务和会话保存在 SQLite。

## 本地开发

安装 `.nvmrc` 指定的 Node 和 `package.json` 指定的 pnpm，然后运行：

```sh
pnpm install --frozen-lockfile
pnpm dev
```

打开 http://127.0.0.1:3000。开发环境默认使用确定性预览；连接模型后可在设置中切换到真实研究。

Web 和 Electron 都通过 Luup 本地 API 进入 Eve。API 启动时会一并启动 Eve 服务。普通聊天由 Eve 回复，研究请求进入 Eve 的 `research` 工作流，由独立的检索和评审子会话完成。Luup 在 SQLite 中记录每个任务的证据与评审决定。 [研究工作流](apps/server/agent/tools/research.ts) · [运行架构](docs/design/autoresearch.md)

开发 Agent 时运行 `pnpm dev:agent`，可以在 Eve 终端直接调试同一份 Agent 定义。运行 `pnpm build:agent` 编译 Eve 服务。使用模型目录之外的模型时，通过 `LUUP_MODEL_CONTEXT_WINDOW` 指定上下文长度。

- [桌面应用](apps/desktop/README.md) 说明 Electron 的开发和打包方式。
- [历史研究材料](docs/)保留了早期 Science-125 流程、实验和决策记录。
