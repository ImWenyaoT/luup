# Web 应用入口

`/` 和 `/autoresearch` 共用 `ChatWorkspace`。每个聊天标签通过 AI SDK 的 `useChat` 向 `POST /api/chat` 发送消息。附件先交给 `POST /api/autoresearch/documents` 提取正文。

`SettingsDialog` 通过 TanStack Query 读取和更新模型配置、登录状态与 MCP 服务。
