import { describe, expect, it } from 'vitest'
import { toAdminAuditLog } from '../src/server/audit-output.js'

const base = { id: 'audit-1', action: 'update', resource: 'avatars', details: null, username: 'admin' }
const created = '2026-11-19T00:00:00.000Z'
describe('audit response across SQL providers', () => {
  it('accepts PostgreSQL folded aliases, Date values and native jsonb details', () => {
    const record = { ...base, userid: 'user-1', resourceid: 'avatar-1', ipaddress: '127.0.0.1', useragent: null, createdat: new Date(created), details: { fields: ['avatar'] } }
    expect(toAdminAuditLog(record)).toEqual({ ...base, userId: 'user-1', resourceId: 'avatar-1', ipAddress: '127.0.0.1', userAgent: null, createdAt: created, details: '{"fields":["avatar"]}' })
  })
  it('accepts SQLite timestamp values returned as milliseconds', () => {
    const record = { ...base, userId: null, resourceId: null, ipAddress: null, userAgent: null, createdAt: Date.parse(created) }
    expect(toAdminAuditLog(record).createdAt).toBe(created)
  })
  it('preserves SQLite/MySQL camelCase aliases, nullable fields and serialized details', () => {
    const record = { ...base, userId: null, resourceId: null, ipAddress: null, userAgent: null, createdAt: created, details: '{"fields":["avatar"]}' }
    expect(toAdminAuditLog(record)).toEqual(record)
  })
})
