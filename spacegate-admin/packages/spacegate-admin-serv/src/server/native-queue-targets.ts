import type { HaiResult } from '@h-ai/core'
import type { ReldbTableDef } from '@h-ai/reldb'
import type { NativeQueueTarget, NativeQueueTargetSettings } from 'spacegate-admin-contract'
import type { SpacegateUpstreamClient } from './upstream/spacegate-upstream-client.js'
import process from 'node:process'
import { core, err, HaiCommonError, ok } from '@h-ai/core'
import { reldb } from '@h-ai/reldb'
import { NativeQueueEnvironmentTargetsSchema, NativeQueueTargetAllowlistSchema, NativeQueueTargetSaveInputSchema, NativeQueueTargetSettingsSchema, NativeQueueTargetsSchema } from 'spacegate-admin-contract'
import { z } from 'zod'

/** 单行覆盖表，不写环境默认值或 Secret 值；无外键。@example { id: 1, targets: '[]', revision: 1, updated_at: '2026-11-20T00:00:00.000Z', updated_by: 'admin-id' } */
const columns: ReldbTableDef = {
  /** 固定主键 1，使并发首次 INSERT 由数据库唯一约束裁决。 */
  id: { type: 'INTEGER', primaryKey: true },
  /** 非空 JSON 数组；[] 是显式覆盖，不等于无记录。 */
  targets: { type: 'JSON', notNull: true },
  /** 从 1 开始，每次条件 UPDATE 加 1。 */
  revision: { type: 'INTEGER', notNull: true },
  /** ISO 8601 UTC，TEXT 保证各驱动返回相同字符串。 */
  updated_at: { type: 'TEXT', notNull: true },
  /** 保存者的 IAM userId，非空。 */
  updated_by: { type: 'TEXT', notNull: true },
}
const rowSchema = z.object({ targets: z.unknown(), revision: NativeQueueTargetSettingsSchema.shape.revision.unwrap(), updated_at: z.iso.datetime(), updated_by: z.string().min(1) })

/** 兼容现有 YAML/core 与私有环境变量；未配置模式时使用 environment。 */
function setting(key: string, env: string, fallback: unknown): unknown {
  return core.config.get<Record<string, unknown>>('spacegate')?.[key] ?? (process.env[env] || fallback)
}
function jsonSetting(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value
}
function unavailable() {
  return err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_targets_unavailable')
}

/** 只读既有部署配置，不访问数据库或解析 Secret 值。@returns 校验后的环境目标，错误不含原始配置。@example const result = readEnvironmentQueueTargets(); if (result.success) result.data.length */
export function readEnvironmentQueueTargets(): HaiResult<NativeQueueTarget[]> {
  try {
    const parsed = NativeQueueEnvironmentTargetsSchema.safeParse(jsonSetting(setting('nativeQueueTargets', 'HAI_SPACEGATE_NATIVEQUEUETARGETS', [])))
    return parsed.success ? ok(parsed.data) : err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_targets_invalid')
  }
  catch {
    return err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_targets_invalid')
  }
}

/**
 * 管理连接目标；environment 不依赖目标表，database 未保存时沿用环境目标。
 * 单条条件写入处理跨进程并发；失败不回退为空列表。审计由 procedure 记录。
 * @param source - 现有上游配置客户端，仅保存时验证网关存在
 * @returns 读取与整体保存 API，错误使用稳定脱敏码
 * @example const service = createNativeQueueTargetService(upstream); await service.save({ revision: null, targets: [] }, 'admin-id')
 */
export function createNativeQueueTargetService(source: Pick<SpacegateUpstreamClient, 'gatewayGet'>) {
  let preparing: Promise<HaiResult<void>> | undefined
  async function prepare() {
    preparing ??= reldb.ddl.createTable('spacegate_admin_queue_targets', columns)
    const result = await preparing
    if (!result.success)
      preparing = undefined
    return result
  }
  function policy() {
    try {
      const mode = z.enum(['environment', 'database']).safeParse(setting('nativeQueueTargetMode', 'HAI_SPACEGATE_NATIVEQUEUETARGETMODE', 'environment'))
      if (!mode.success)
        return err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_targets_invalid')
      // 默认模式不需要可信清单，现有部署无需补充配置。
      const allowlist = NativeQueueTargetAllowlistSchema.safeParse(mode.data === 'database' ? jsonSetting(setting('nativeQueueTargetAllowlist', 'HAI_SPACEGATE_NATIVEQUEUETARGETALLOWLIST', [])) : [])
      return allowlist.success ? ok({ mode: mode.data, allowlist: allowlist.data }) : err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_targets_invalid')
    }
    catch {
      return err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_targets_invalid')
    }
  }
  function allowed(targets: NativeQueueTarget[], allowlist: NativeQueueTargetSettings['allowlist']) {
    return targets.every(target => allowlist.some(entry => entry.baseUrl === target.baseUrl && entry.tokenEnvs.includes(target.tokenEnv)))
  }
  async function read(): Promise<HaiResult<NativeQueueTargetSettings>> {
    const config = policy()
    if (!config.success)
      return config
    if (config.data.mode === 'database') {
      if (!(await prepare()).success)
        return unavailable()
      const result = await reldb.sql.get('SELECT targets, revision, updated_at, updated_by FROM spacegate_admin_queue_targets WHERE id = ?', [1])
      if (!result.success)
        return unavailable()
      if (result.data !== null) {
        try {
          const row = rowSchema.parse(result.data)
          const targets = NativeQueueTargetsSchema.parse(jsonSetting(row.targets))
          return ok({ ...config.data, source: 'database', targets, revision: row.revision, updatedAt: row.updated_at, updatedBy: row.updated_by })
        }
        catch {
          return err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_targets_invalid')
        }
      }
    }
    const environment = readEnvironmentQueueTargets()
    return environment.success ? ok({ ...config.data, source: 'environment', targets: environment.data, revision: null, updatedAt: null, updatedBy: null }) : environment
  }
  async function save(input: unknown, actor: string): Promise<HaiResult<NativeQueueTargetSettings>> {
    const config = policy()
    if (!config.success)
      return config
    if (config.data.mode !== 'database')
      return err(HaiCommonError.FORBIDDEN, 'queue_targets_readonly')
    const parsed = NativeQueueTargetSaveInputSchema.safeParse(input)
    if (!parsed.success || !actor || actor.length > 255)
      return err(HaiCommonError.VALIDATION_ERROR, 'queue_targets_invalid')
    const { revision, targets } = parsed.data
    if (!allowed(targets, config.data.allowlist))
      return err(HaiCommonError.FORBIDDEN, 'queue_targets_not_allowed')
    for (const name of new Set(targets.map(target => target.gateway))) {
      const gateway = await source.gatewayGet({ name })
      if (!gateway.success || gateway.data.gateway === null)
        return err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_target_gateway_unavailable')
    }
    if (!(await prepare()).success)
      return unavailable()
    if (revision === 2147483647)
      return err(HaiCommonError.CONFLICT, 'queue_targets_conflict')
    const next = (revision ?? 0) + 1
    const updatedAt = new Date().toISOString()
    // 只有一条 DML，不需要把失败 HaiResult 当事务返回值。
    const result = revision === null
      ? await reldb.sql.execute('INSERT INTO spacegate_admin_queue_targets (id, targets, revision, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)', [1, JSON.stringify(targets), next, updatedAt, actor])
      : await reldb.sql.execute('UPDATE spacegate_admin_queue_targets SET targets = ?, revision = ?, updated_at = ?, updated_by = ? WHERE id = ? AND revision = ?', [JSON.stringify(targets), next, updatedAt, actor, 1, revision])
    if (!result.success) {
      // 部分驱动把唯一键冲突包装成 QUERY_FAILED；只在确认已有覆盖时报告首次创建冲突。
      if (revision === null) {
        const existing = await reldb.sql.get('SELECT revision FROM spacegate_admin_queue_targets WHERE id = ?', [1])
        if (existing.success && existing.data !== null)
          return err(HaiCommonError.CONFLICT, 'queue_targets_conflict')
      }
      return unavailable()
    }
    if (result.data.changes !== 1)
      return err(HaiCommonError.CONFLICT, 'queue_targets_conflict')
    return ok({ ...config.data, source: 'database', targets, revision: next, updatedAt, updatedBy: actor })
  }
  /** 代理每次操作重新核对可信清单；管理员仍能读取并修复已失效的引用。 */
  async function resolve(): Promise<HaiResult<Pick<NativeQueueTargetSettings, 'targets' | 'revision'>>> {
    const settings = await read()
    if (!settings.success)
      return settings
    if (settings.data.source === 'database' && !allowed(settings.data.targets, settings.data.allowlist))
      return err(HaiCommonError.SERVICE_UNAVAILABLE, 'queue_targets_not_allowed')
    return ok({ targets: settings.data.targets, revision: settings.data.revision })
  }
  return { read, save, resolve }
}
