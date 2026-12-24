# OpenCode Go Codex Bridge

NewAPI Task Plugin API v1 provider plugin，用于把 OpenCode Go 接入 NewAPI，并保留 Codex 使用的 Responses 请求与 SSE 事件。

## 能力

- 为上游请求设置可配置的 `User-Agent`，并为推理请求补充稳定的 `x-opencode-session`；如果客户端已经提供会话标识，则沿用客户端值。
- 将 `/v1/responses` 和 `/v1/responses/compact` 直接转发到 OpenCode Go 的原生 Responses 接口。不会把 Responses 请求转换成 Chat Completions。
- 为缺少 `phase` 的 assistant message 事件补上 `phase: final_answer`，让 Codex 能识别最终回答；reasoning 与工具调用事件保持原样。
- 转发 Chat Completions、Anthropic Messages、Responses 和 Embeddings 请求，并读取模型目录及 Go 的用量窗口。

## 接入要求

- NewAPI 部署需要支持 Task Plugin API v1 的 provider 插件。按你的 NewAPI 版本提供的插件管理或部署方式加载本仓库的 `plugin.js`，然后在渠道管理中使用 **OpenCode Go Codex Bridge**。
- 使用 OpenCode Console 中创建的 API key。OpenCode 应用里的订阅登录状态不能替代 API key。
- 插件默认上游地址为 `https://opencode.ai/inference/go`。

## 渠道设置

- `User-Agent`：使用你自己的代理或客户端标识；默认值为 `new-api-opencode-go/1.0.0`。
- `Session id mode`：`auto` 根据模型与会话首条输入生成稳定 ID；`random` 则每个请求生成新的 ID。
- 如果上游因 `stream_options` 返回 400，请在 NewAPI 该渠道的参数覆盖中删除 `stream_options`。本插件会原样传递请求体，不会自行删除此参数。

本仓库当前包含 `plugin.js`。不要把 API key、令牌或其他凭证提交到仓库。
