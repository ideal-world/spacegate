import { err, HaiCommonError, ok } from '@h-ai/core'
import { reldb } from '@h-ai/reldb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNativeQueueTargetService } from '../src/server/native-queue-targets.js'

const target = { id: 'hub-test', gateway: 'hai-hub', runtimeGateway: 'hai-hub-dev', baseUrl: 'http://spacegate:8888', tokenEnv: 'HAI_QUEUE_ADMIN_TOKEN' }
const allowlist = [{ baseUrl: target.baseUrl, tokenEnvs: [target.tokenEnv] }]
const source = { gatewayGet: async ({ name }: { name: string }) => ok({ gateway: name === 'hai-hub' ? {} : null, version: 1 }) }
const actor = 'admin-1'

beforeEach(async () => {
  vi.stubEnv('HAI_SPACEGATE_NATIVEQUEUETARGETS', JSON.stringify([target]))
  vi.stubEnv('HAI_SPACEGATE_NATIVEQUEUETARGETMODE', 'database')
  vi.stubEnv('HAI_SPACEGATE_NATIVEQUEUETARGETALLOWLIST', JSON.stringify(allowlist))
  vi.stubEnv(target.tokenEnv, 'private-queue-secret-that-must-stay-on-server')
  const db = await reldb.init({ type: 'sqlite', database: ':memory:' })
  if (!db.success)
    throw new Error(db.error.message)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await reldb.close()
})

describe('runtime queue targets in an isolated SQLite database', () => {
  it('preserves legacy environment IDs and lists beyond the new database editing limit', async () => {
    const legacy = Array.from({ length: 101 }, (_, index) => ({ ...target, id: index === 0 ? '运行实例:1' : `pod:${index}` }))
    vi.stubEnv('HAI_SPACEGATE_NATIVEQUEUETARGETS', JSON.stringify(legacy))
    vi.stubEnv('HAI_SPACEGATE_NATIVEQUEUETARGETMODE', 'environment')
    const service = createNativeQueueTargetService(source)
    expect(await service.read()).toMatchObject({ success: true, data: { targets: legacy } })
    vi.stubEnv('HAI_SPACEGATE_NATIVEQUEUETARGETMODE', 'database')
    expect(await service.read()).toMatchObject({ success: true, data: { source: 'environment', targets: legacy } })
    expect((await service.save({ revision: null, targets: legacy }, actor)).success).toBe(false)
  })
  it('defaults to environment without reading or creating a target table', async () => {
    vi.stubEnv('HAI_SPACEGATE_NATIVEQUEUETARGETMODE', '')
    const service = createNativeQueueTargetService(source)
    expect(await service.read()).toMatchObject({ success: true, data: { mode: 'environment', source: 'environment', revision: null, targets: [target] } })
    expect(await reldb.sql.get('SELECT name FROM sqlite_master WHERE name = ?', ['spacegate_admin_queue_targets'])).toMatchObject({ success: true, data: null })
    expect(await service.save({ revision: null, targets: [] }, actor)).toMatchObject({ success: false, error: { message: 'queue_targets_readonly' } })
  })

  it('falls back only before the first save and persists an explicit empty override across service instances', async () => {
    const service = createNativeQueueTargetService(source)
    expect(await service.read()).toMatchObject({ success: true, data: { mode: 'database', source: 'environment', revision: null, targets: [target] } })
    expect(await service.save({ revision: null, targets: [] }, actor)).toMatchObject({ success: true, data: { source: 'database', revision: 1, targets: [], updatedBy: actor } })
    expect(await createNativeQueueTargetService(source).read()).toMatchObject({ success: true, data: { source: 'database', revision: 1, targets: [] } })
    vi.stubEnv('HAI_SPACEGATE_NATIVEQUEUETARGETMODE', 'environment')
    expect(await service.read()).toMatchObject({ success: true, data: { source: 'environment', revision: null, targets: [target] } })
    vi.stubEnv('HAI_SPACEGATE_NATIVEQUEUETARGETMODE', 'database')
    expect(await service.read()).toMatchObject({ success: true, data: { revision: 1, targets: [] } })
  })

  it('allows one first writer and one update per revision across independent service instances', async () => {
    const a = createNativeQueueTargetService(source)
    const b = createNativeQueueTargetService(source)
    await a.read()
    const first = await Promise.all([a.save({ revision: null, targets: [target] }, actor), b.save({ revision: null, targets: [] }, 'admin-2')])
    expect(first.filter(result => result.success)).toHaveLength(1)
    expect(first.filter(result => !result.success)).toMatchObject([{ error: { message: 'queue_targets_conflict' } }])
    const updates = await Promise.all([a.save({ revision: 1, targets: [] }, actor), b.save({ revision: 1, targets: [target] }, 'admin-2')])
    expect(updates.filter(result => result.success)).toHaveLength(1)
    expect(updates.filter(result => !result.success)).toMatchObject([{ error: { message: 'queue_targets_conflict' } }])
    expect(await a.read()).toMatchObject({ success: true, data: { revision: 2 } })
  })

  it('does not turn failed or corrupt database reads into environment fallback', async () => {
    const service = createNativeQueueTargetService(source)
    await service.save({ revision: null, targets: [] }, actor)
    vi.spyOn(reldb.sql, 'get').mockResolvedValueOnce(err(HaiCommonError.API_ERROR, 'private-db-error'))
    const failure = await service.read()
    expect(failure).toMatchObject({ success: false, error: { message: 'queue_targets_unavailable' } })
    expect(JSON.stringify(failure)).not.toContain('private-db-error')
    await reldb.sql.execute('UPDATE spacegate_admin_queue_targets SET targets = ?', ['invalid-json'])
    expect(await service.read()).toMatchObject({ success: false, error: { message: 'queue_targets_invalid' } })
  })

  it.each([
    { ...target, id: '../unsafe' },
    { ...target, gateway: 'missing' },
    { ...target, baseUrl: 'http://attacker.test' },
    { ...target, baseUrl: 'http://spacegate:8888/other' },
    { ...target, baseUrl: 'http://user:password@spacegate:8888' },
    { ...target, baseUrl: 'http://spacegate:8888?redirect=evil' },
    { ...target, tokenEnv: 'HAI_DB_PASSWORD' },
    { ...target, token: 'literal-secret' },
  ])('rejects untrusted target input before persisting: %j', async (invalid) => {
    const service = createNativeQueueTargetService(source)
    const result = await service.save({ revision: null, targets: [invalid] }, actor)
    expect(result.success).toBe(false)
    expect(await service.read()).toMatchObject({ success: true, data: { source: 'environment', revision: null, targets: [target] } })
  })

  it('rejects duplicate IDs and revalidates the trusted list after a policy change', async () => {
    const service = createNativeQueueTargetService(source)
    expect((await service.save({ revision: null, targets: [target, target] }, actor)).success).toBe(false)
    expect((await service.save({ revision: null, targets: [target] }, actor)).success).toBe(true)
    vi.stubEnv('HAI_SPACEGATE_NATIVEQUEUETARGETALLOWLIST', '[]')
    // 可信清单收紧后停止代理，但管理员仍能读取并移除失效目标。
    expect(await service.read()).toMatchObject({ success: true, data: { revision: 1, targets: [target] } })
    expect(await service.resolve()).toMatchObject({ success: false, error: { message: 'queue_targets_not_allowed' } })
    expect((await service.save({ revision: 1, targets: [] }, actor)).success).toBe(true)
    expect(await service.resolve()).toMatchObject({ success: true, data: { targets: [], revision: 2 } })
  })

  it('does not authorize an allowed Secret reference for a different trusted destination', async () => {
    vi.stubEnv('HAI_SPACEGATE_NATIVEQUEUETARGETALLOWLIST', JSON.stringify([...allowlist, { baseUrl: 'http://other-gateway:8888', tokenEnvs: ['OTHER_QUEUE_TOKEN'] }]))
    const service = createNativeQueueTargetService(source)
    expect(await service.save({ revision: null, targets: [{ ...target, baseUrl: 'http://other-gateway:8888' }] }, actor)).toMatchObject({ success: false, error: { message: 'queue_targets_not_allowed' } })
  })

  it('reports a failed update and leaves the last confirmed revision intact', async () => {
    const service = createNativeQueueTargetService(source)
    await service.save({ revision: null, targets: [target] }, actor)
    vi.spyOn(reldb.sql, 'execute').mockResolvedValueOnce(err(HaiCommonError.API_ERROR, 'private-db-write-error'))
    expect(await service.save({ revision: 1, targets: [] }, actor)).toMatchObject({ success: false, error: { message: 'queue_targets_unavailable' } })
    expect(await service.read()).toMatchObject({ success: true, data: { revision: 1, targets: [target] } })
  })

  it('returns and stores Secret references without resolving their private values', async () => {
    const service = createNativeQueueTargetService(source)
    const saved = await service.save({ revision: null, targets: [target] }, actor)
    expect(saved).toMatchObject({ success: true, data: { targets: [target], updatedBy: actor, updatedAt: expect.any(String) } })
    const row = await reldb.sql.get('SELECT * FROM spacegate_admin_queue_targets')
    expect(JSON.stringify([saved, row])).not.toContain('private-queue-secret-that-must-stay-on-server')
  })
})
