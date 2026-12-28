---
name: hai-storage
description: "接入 @h-ai/storage 的 Local/S3 文件、目录、流式读写、checksum 或浏览器预签名上传下载。"
---

# hai-storage

先查现有上传、下载和授权入口。Serv 工程核对 `serv.createStorageProcedures`，带界面的工程核对 `FileUpload`、`ImageUpload` 或 `AvatarUpload`。应用负责资源归属、类型与大小策略、业务关联和失败清理，不另写通用上传流程。

1. 在 Node 按 [存储配置](reference.md#使用步骤) 选择 Local/S3 后端并检查 init。S3 自动建桶需 `createBucket`，只在明确缺桶时创建；权限和连接失败阻止就绪。checksum 工具可独立使用。
2. 按 [文件、目录和预签名接口](reference.md#核心-api) 选择操作。冲突、校验失败、取消和部分删除分别处理，未知结果先核对实际对象。目录列表使用返回的游标，前缀权限由调用方校验。
3. S3 内部 endpoint 与公开 `publicEndpoint` 分开。公开入口可带代理目录，签名地址保留桶路径；客户使用返回的原始 URL，网关剥离配置的代理前缀后保留签名涉及的 URI、Host 和查询。Local 不提供 S3 签名。
4. 浏览器从 `@h-ai/storage/client` 使用 `storage.client`，先由鉴权 API 授予短期 URL。按 [直传示例](reference.md#浏览器端文件上传预签名-url-模式) 处理进度和取消。实际对象大小、内容及归属由服务端验证，PUT 预签名不强制 `maxSize`。默认端点参数见 [HTTP 能力边界](reference.md#跨端输入与能力约束)。

本地与自建 S3 的部署路径使用真实访问地址、Range、授权和过期用例验证。若应用交付了 `hai-deploy`，用它的中间件参考核对自建路由及全量部署边界。保留脱敏错误和关联编号，最后按实际契约关闭存储。
