---
name: hai-iam
description: "使用 @h-ai/iam 接入登录、注册、会话、OTP、LDAP、OAuth2、API Key 或 RBAC。"
---

# hai-iam

服务端先初始化 RelDB 和 Cache，再检查 `iam.init()`。IAM 会初始化尚未就绪的 Crypto。使用内置验证码、密码重置或设密邀请时先装配 [Reach 或通知回调](reference.md#可选-ldap-与通知)。浏览器经应用 API 调用认证；从会话或可信入口取身份、IP 和资源范围。

| 任务 | 参考 |
| --- | --- |
| 配置登录、注册、密码、OTP 及 LDAP、OAuth2 | [初始化与配置](reference.md#使用步骤)、[认证 API](reference.md#认证--iamauth) |
| 刷新、登出、终端上限和共享会话 | [会话 API](reference.md#会话管理--iamsession)、[分布式安全](reference.md#分布式安全与边界) |
| 管理用户、角色权限、再认证与一次性票据 | [IAM API](reference.md#核心-api) |
| Serv/Kit HTTP 与登录页面 | [HTTP 契约](reference.md#http-api-契约)、[认证页面配置](reference.md#配置驱动认证页面) |

管理后台按[模板继承](../hai-app-create/framework-reuse.md#模板继承)核对初始职责账号、管理员自我保护和权限拒绝。账号分页用 `iam.user.listUsers`，批量显示用 `iam.user.getUsers`，角色人数用 `iam.authz.getRoleUserCounts`，同时修改资料、角色与密码用 `iam.user.updateUserWithRoles`，需要重置密码时传 `resetPassword`。应用校验可管理的账号和可分配的角色，不能直接操作 IAM 表。

LDAP 与 OAuth2 的凭证按 [服务凭证](../hai-credential/SKILL.md) 配置，按 [外部登录](reference.md#外部登录) 区分绑定和会话。

认证和权限结果先判断 `success`。登出区分本地凭据清理与服务端撤销，失败时按原令牌安全重试。验证跨实例会话、过期/重放、未授权资源、通知结果和密码修改后的失效。

## 多实例管理写入

空库并发启动调用 `iam.user.bootstrapAdministrator`，共享初始凭据并检查 `success`。`data: false` 表示相同引导已完成。把可信会话解析出的管理员 ID、显式权限和 IAM 变更回调交给 `iam.user.runAdminMutation`。使用外部租约时传入第四个参数核验归属，超时或失租即终止。授权和数据库代次在每个受保护事务提交前复核，回调中独立提交的写入与远程副作用不构成一个事务。升级前排空旧写节点，验证互相停用、失租和缓存恢复。检查旧时间列的时区，按 UTC 统一后再启动休眠扫描。
