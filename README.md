# Luup

Luup 是一个 TypeScript 研究助手。聊天和文件上传进入本地 API，文献与网页检索结果经过独立评审后交付。研究任务和会话保存在 SQLite。

## 本地开发

安装 `.nvmrc` 指定的 Node 和 `package.json` 指定的 pnpm，然后运行：

```sh
pnpm install --frozen-lockfile
pnpm dev
```

打开 http://127.0.0.1:3000。开发环境默认使用确定性预览；连接模型后可在设置中切换到真实研究。

- [Agent 指令](agent/instructions.md)及 `agent/subagents/` 定义研究角色。当前运行时使用 Vercel AI SDK。
- [桌面应用](apps/desktop/README.md) 说明 Electron 的开发和打包方式。
- [历史研究材料](docs/)保留了早期 Science-125 流程、实验和决策记录。
