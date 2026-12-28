---
name: hai-credential
description: "使用 @h-ai/credential 管理第三方服务凭证、密钥环、授权、轮换和历史版本重加密。"
---

# hai-credential

在服务端保存 LDAP、OAuth2、PostgreSQL、GitLab 等共享凭证。管理列表用 `credential.list` 查询元数据，连接服务时用 `credential.use` 限定目标和用途。应用校验引用和管理权限，业务表只关联第三方凭证 ID 和使用范围。IAM 本地密码由 IAM 管理，不直接读写内部表。

## 接入

`CredentialValueSchema` 描述加密前的 `value`。凭证写入、版本选择和解密交给模块，应用不需要了解存储格式。

1. 在直接调用凭证 API 的服务端项目安装 `@h-ai/credential`，先连接 RelDB。服务端 `config/_credential.yml` 声明 `activeKeyId: v1` 与 `keys: {}`。私有环境的 `HAI_CREDENTIAL_KEYS` 为编号到 32 字节随机密钥标准 Base64 的 JSON 对象。也可在 YAML 中用 `keys.v1` 引用 `${HAI_CREDENTIAL_KEYS_V1}`。写入时按 `activeKeyId` 加密，使用时按版本的 `key_id` 取原密钥解密。多节点共享，保留仍有密文使用的旧编号和密钥。禁止将密钥放入公开环境、前端、日志和数据库。
2. 从 core 配置读取密钥环，检查 `credential.init(config)` 的 `success`。先关闭调用方，再关闭凭证模块，最后关闭 RelDB。IAM 从非空密钥环自动启动尚未初始化的凭证模块，只会关闭自己启动的实例。
3. 业务先验证操作者、系统归属和资产范围，再调用 `credential.create({ id, name, service, target, purpose, value, validFrom, expiresAt })`。时间可省略，使用 Unix 毫秒。value.type 支持 password、usernameToken、token、clientSecret、key、keyPair。单独调用 `credential.authorize(id, true)` 授权。每一步均检查 HaiResult。
4. LDAP 绑定使用服务 ldap、用途 login、目标为目录 URL 的 password，用户名填绑定 DN。OAuth2 机密客户端使用服务 oauth2、用途 login、目标为 tokenEndpoint 的 clientSecret。IAM 提供方仅保存 credentialRef。公共客户端可直接配置 clientId。
5. 应用根据可信资产记录构造调用范围。将明文限制在回调内，只返回业务结果。资产多选、负责人授权、SSH 公钥展示和引用清理由业务适配器负责。

```ts
import type { HaiResult } from '@h-ai/core'
import { core, HaiCommonError } from '@h-ai/core'
import { credential } from '@h-ai/credential'

function listProjects(list: (token: string) => Promise<HaiResult<string[]>>) {
  return credential.use({
    id: 'git-read', service: 'gitlab', target: 'https://git.example.org', purpose: 'read',
  }, async value => value.type === 'token'
    ? list(value.token)
    : core.err(HaiCommonError.VALIDATION_ERROR))
}
```

## 分页与筛选

`credential.list(options?)` 只查凭证和当页版本元数据。主记录及各版本的 `createdAt/updatedAt` 是 Unix 毫秒，`createdBy/updatedBy` 来自可信的 `core.context.get().userId`，无操作者时为 `null`。禁止从客户端接收审计字段。默认第 1 页、每页 20 条，上限 100 条。先过滤再按 ID 升序分页，按 `total` 判断是否还有下一页。按 ID 取单条用 `list({ id })`，检查 `items[0]` 是否存在。禁止为检索读出明文或扫描全部页面。

`id`、`service`、`type`、`target`、`purpose` 精确匹配。`enabled` 和 `authorized` 均支持显式 `false`。`status` 只判断已到生效时间的最高版本，取 `pending`、`active`、`expired` 或 `revoked`。`keyword` 匹配 ID、名称、服务、类型、目标和用途。关联对象命中的 ID 可由服务端通过 `keywordIds` 补充到关键词匹配结果，其余条件仍取交集。

```ts
import { credential } from '@h-ai/credential'

async function pendingApproval(page = 1) {
  const result = await credential.list({
    service: 'ldap', purpose: 'login', enabled: true, authorized: false, page, pageSize: 20,
  })
  if (!result.success) return result
  const { items, total } = result.data
  return { ids: items.map(item => item.id), total }
}
```

## 更换凭证库加密密钥

先用 `credential.keyUsage()` 核对当前进程已加载的编号和全库引用。检查 `success` 后读取 `data` 数组。每行的 `active` 和 `configured` 表示是否用于当前写入、是否已加载。`credentialCount` 在同一编号内按凭证去重，`versionCount` 统计所有引用版本。若 `configured` 为 `false`，先按 `keyId` 恢复原密钥。禁止通过分页扫描或读取密文统计引用。

先让所有节点加载 `v1` 和独立生成的 `v2`，再将 `activeKeyId` 切到 `v2` 并重新初始化各节点。等旧写入结束后，在有维护权限的服务端任务中调用 `credential.reencrypt`。它按版本重新加密，包含未授权、停用、待生效、已过期和已吊销的记录，保留版本号、原值和状态。

```ts
import { credential } from '@h-ai/credential'

async function reencryptBatch() {
  const preview = await credential.reencrypt({ fromKeyId: 'v1', dryRun: true })
  if (!preview.success) return preview.error.code
  if (preview.data.toKeyId !== 'v2') return 'check-active-key'
  if (preview.data.remaining === 0) return 0
  const { toKeyId, remaining } = preview.data
  const batch = await credential.reencrypt({
    fromKeyId: 'v1', batchSize: 100, expected: { toKeyId, remaining },
  })
  if (!batch.success) return batch.error.code
  return batch.data.remaining
}
```

预览只统计引用。传入 `expected` 后，如果写入编号或锁定后的剩余数变化，返回 `CONFLICT`，需重新预览。每批默认 100 个版本，最多 500 个。单批失败整体回滚，保留之前的提交。遇到错误先排查，仍有剩余时按相同参数继续执行。最后再次预览，确认 `remaining` 为 0、读副本已同步且实际连接正常，才从在线配置移除 `v1`。仅保留 `v2` 重新初始化并复验。旧备份如需恢复，单独受控保管旧密钥。接口不会移除密钥或更新备份。

自建管理端将引用查询和重加密分权。服务端校验操作者和会话，预览后再次确认，按 IAM 敏感操作策略验证首批。用 `iam.ticket` 为确认和续批签发不同用途的短期单次票据，绑定操作者、会话、来源、目标、批量和剩余数。将票据里的目标与数量传给 `expected`，禁止采信浏览器提交的覆盖值。每批独立审计，进度只累计成功返回的 `processed`，中断后按实际引用重新预览。禁止返回密钥、凭证值或 `payload`。

## 轮换第三方凭证和验证

轮换、吊销和重加密由模块先取得写入权再读取版本。使用 SQLite 文件库时，用两个独立进程验证短暂写锁释放后操作只提交一次。锁等待失败先核对版本和密钥引用，再决定后续操作，避免重复轮换。

密钥疑似泄露时还要在目标服务撤销或更换可能暴露的密码和令牌。

用 `credential.rotate({ id, value, validFrom, expiresAt })` 预置同类型版本。新版本生效后过期或吊销都拒绝使用，禁止退回旧版本。用 `credential.setEnabled(id, false)` 暂停，用 `credential.revoke` 吊销。连接池根据回调第二个参数中的版本号更新连接。测试未授权、目标或用途不匹配、启停、生效边界、缺失旧密钥、吊销和日志脱敏。
