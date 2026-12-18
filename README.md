# @luckylillia-dev/plugin-chat-recorder

跨协议聊天记录持久化插件，自动采集所有接入 `ctx.bots` 的协议端消息（NTQQ、QQ 官方机器人、Telegram、Discord、飞书、钉钉、Kook、Matrix、Slack、微信、企微等）写入 LuckyLillia 内置 SQLite 数据库，并可选向 Harness 注册只读查询工具。

## 向 Harness 提供的工具

安装并启用 Harness 后自动注册以下只读工具（`readonly: true`，`policy: 'allow'`）：

- **`chat_log_query`**：按时间范围（支持 `today`、`yesterday`、`1h`、`24h`、`7d`、`YYYY-MM-DD HH:mm:ss`）、群/频道、发送者 ID/昵称查询聊天记录并支持 `before` 游标向前翻页。
- **`chat_log_search`**：按关键词（支持空格分隔多词同时匹配）在当前群或跨全部群检索历史消息。
- **`chat_log_channels`**：列出所有已记录频道，或查看指定群的消息总数与发言人活跃排行。
