---
name: hai-api-client
description: "接入或排查 @h-ai/api-client 的类型化请求、登录、会话刷新、SSE 或加密传输。"
---

# hai-api-client

1. 从[创建客户端](reference.md#使用步骤)核对服务端契约、前缀、CORS、Cookie 与传输。Fullstack 共用已有 typed client，业务适配器只转换条件和结果，保留多值、分页元数据与失败语义。不能在页面另写同一 fetch、刷新或传输流程。自定义或隔离客户端用 `apiClient.create(contract)`，初始化成功后使用，结束时关闭实例。
2. 浏览器沿 Cookie/内存方式，SSR 按请求创建客户端；原生使用 [安全 TokenStorage](reference.md#token-storage-适配器)。初始化时配置 `auth` 后，交给 `apiClient.createAuthActions(client)` 安装认证动作。
3. 普通调用判断 `success`，裸值与流按公开返回类型处理。只在明确的认证拒绝后按原主体恢复，未知写入结果先核对。退出验证服务端撤销及本地凭据清理。
4. 测试实际 HTTP 错误和 HTTP 200 内的业务失败，保留 traceId 和安全错误码。刷新与普通请求默认携带当前 Core 语言，显式 `Accept-Language` 优先。加密超限与校时诊断见 [传输与错误](reference.md#传输与错误)。
