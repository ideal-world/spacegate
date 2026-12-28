---
name: hai-crypto
description: "使用 @h-ai/crypto 加解密、验签、处理密码哈希，或为 Serv、Kit 和 API Client 配置传输加密。"
---

# hai-crypto

使用服务端或浏览器公开入口，检查 `crypto.init()` 结果后再调用需初始化的操作。密码哈希在 Node 完成。纯校验和传输配置工具可独立使用，按安装版本核对签名。

- 账号密码交给 IAM，第三方凭证交给 Credential，应用接口沿用已有传输装配。独立业务确需原始操作时查[直接加密、签名与哈希](reference.md#核心-api)，包括 `password.hash()` 和 `symmetric.generateKey()`。不另写凭证库或传输协议。
- [传输装配](reference.md#传输加密--cryptotransport) 通过 Serv/Kit/API Client 公开配置，服务端显式注入受管 `serverKeyRing` 和共享 `keyStore`，生产使用 Redis。私钥从私有环境加载。客户端和服务端对齐交换路径、公开配置和协议。
- [传输预算与校时](reference.md#传输正文预算与自定义适配器) 说明边界、取消和诊断。验证仅接受 v2 的签名、请求绑定与防重放，覆盖空请求和响应、密钥轮换、跨节点及失败结果。
