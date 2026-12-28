---
name: hai-serv
description: "使用 @h-ai/serv 装配独立 HTTP API 的契约与过程、认证授权、Node/Fetch、OpenAPI 或语音 WebSocket。"
---

# hai-serv

1. 初始化实际使用的模块，按所选 contract 核对 `serv.createIamProcedures`、`serv.createFeedbackProcedures`、`serv.createStorageProcedures` 等内置过程。先注入应用的身份、范围和资源授权，仅为业务差异[扩展契约与过程](reference.md#3-扩展应用自有-contract--procedures)。全部操作绑定后才可 `.build()`，按实际权限配置 auth/permission/role。
2. 用 `serv.createApp` 装配，再选 Node `serv.listen` 或 Fetch 适配。Node 以 socket 为可信对端，Fetch 从平台元数据传 `remoteAddress`。监听器管理 HTTP，宿主负责业务模块按依赖反序关闭。启动配置可能抛错。
3. 默认存储过程注入资源授权批量核对全部 key/prefix；默认 AI 过程按可信会话确定主体，跨主体走显式授权。普通 procedure 的业务失败可放在 HTTP 200 的 HaiResult 内，检查 `success` 和错误码。契约校验、HTTP middleware 和路由未匹配按对应 HTTP 状态处理。
4. [HTTP 配置](reference.md#http-配置servhttpconfiginput) 与客户端同步 API 前缀、Cookie、CORS 和 transport。代理、IP/时段及逐路由策略见 [请求访问控制](../hai-app-create/request-access.md)，加密装配见 [传输示例](reference.md#传输加密)。
5. [语音 WebSocket](reference.md#21-audio-websocket-安全接入) 用授权后签发的短期单次票据。按启用功能验证无权限、非法输入、取消及失败响应。追踪与脱敏遵循 [日志与错误诊断](../hai-app-create/logging.md)。
