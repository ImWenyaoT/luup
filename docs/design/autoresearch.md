# Luup 的研究工作流

Web 与 Electron 共用 `POST /api/chat`。兼容研究接口和连续研究 Mill 也通过 Eve Client 提交请求。API 负责输入校验、向前端转发流，以及将用户的原始问题和附件绑定到 Eve 根会话。

```text
Web / Electron / Mill
        ↓
Luup API → Eve 根会话 → research 工作流
                           ├─ 通用研究：literature 与 web 并行检索
                           └─ 附件研究：documents 按页读取本次附件
                                      ↓
                               critic 独立评审
                                      ↓
                       核对证据、评审和草稿 → 交付
```

Eve 管理会话、模型与工具循环、子 Agent 调用和工作流步骤的持久化。每轮检索与评审分别建立子会话。评审可以指出具体缺口并触发补查，最多三轮；补查没有新增来源内容时停止。来源工具保存实际取得的证据。模型的回复不能替代工具证据或最终决定。

Luup 保留工具、研究规则与数据。只有具备冻结证据、对应草稿和支持性独立评审的任务才能交付研究结论。研究记录及已有历史数据保存在 `LUUP_DATABASE` 指定的 SQLite 文件中；Eve 使用相邻的 `.eve` 目录保存执行状态。附件研究期间只向资料子会话开放本次任务的附件。

| 入口或职责 | 实现 |
| --- | --- |
| 聊天、范围选择与研究流 | [聊天 API](../../apps/server/src/api/chat.ts) · [Eve Client](../../apps/server/src/autoresearch/eve-client.ts) |
| 工作流与子 Agent | [research](../../apps/server/agent/tools/research.ts) · [subagents](../../apps/server/agent/subagents/) |
| 证据与交付规则 | [工作流步骤](../../apps/server/agent/lib/research-steps.ts) · [证据判定](../../apps/server/src/autoresearch/gate.ts) |
| 桌面运行 | [Electron 启动与打包](../../apps/desktop/README.md) |
| 端到端验证 | [通过产品 API 验证附件补查与交付](../../apps/server/test/eve-product.e2e.mjs) |
