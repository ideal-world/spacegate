import type { AdminAuditLog } from 'spacegate-admin-contract'
import { AdminAuditLogSchema } from 'spacegate-admin-contract'

/**
 * 将审计 Provider 查询结果投影为公共 API 字段和 ISO 时间。
 * @param value - 数据库驱动返回的审计记录
 * @returns 经公共 contract 校验的审计响应
 * @example
 * ```ts
 * toAdminAuditLog({ id: 'audit-1', userId: null, action: 'login', resource: 'auth',
 *   resourceId: null, details: null, ipAddress: null, userAgent: null,
 *   username: null, createdAt: new Date('2026-11-19T00:00:00Z') })
 * ```
 */
export function toAdminAuditLog(value: unknown): AdminAuditLog {
  if (typeof value !== 'object' || value === null)
    throw new TypeError('Invalid audit row')
  const row = value as Record<string, unknown>
  // PostgreSQL 将未引用的 SQL 别名折为小写，JSONB 也会直接解码为对象。
  const fields = ['id', 'userId', 'action', 'resource', 'resourceId', 'details', 'ipAddress', 'userAgent', 'createdAt', 'username']
  const normalized = Object.fromEntries(fields.map(field => [field, row[field] ?? row[field.toLowerCase()] ?? null]))
  const created = normalized.createdAt
  return AdminAuditLogSchema.parse({
    ...normalized,
    details: normalized.details === null || typeof normalized.details === 'string' ? normalized.details : JSON.stringify(normalized.details),
    createdAt: (created instanceof Date ? created : new Date(typeof created === 'number' ? created : String(created))).toISOString(),
  })
}
