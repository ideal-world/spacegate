import { apiContract } from '@h-ai/api-contract'
import { describe, expect, it } from 'vitest'
import * as contracts from '../src/index.js'

describe('spacegate-admin-contract', () => {
  it.each(['not-a-url', 'http://', 'file:///private/config'])('rejects an invalid target address without throwing: %s', (baseUrl) => {
    const result = contracts.NativeQueueTargetSaveInputSchema.safeParse({ revision: null, targets: [{ id: 'local', gateway: 'hub', baseUrl, tokenEnv: 'HAI_QUEUE_ADMIN_TOKEN' }] })
    expect(result.success).toBe(false)
  })
  it('defines app contract routes', () => {
    expect(contracts.spacegateAdminContract.app).toBeDefined()
    expect(contracts.appContract.info).toBeDefined()
    expect(apiContract.pathOf(contracts.appContract.info)).toBe('/app/info')
  })

  it('validates app info payload', () => {
    const result = contracts.AppInfoOutputDataSchema.safeParse({
      name: 'spacegate-admin-serv',
      version: '0.1.0',
      env: 'test',
      defaultLocale: 'zh-CN',
      supportedLocales: ['zh-CN', 'en-US'],
      startedAt: '2026-01-01T00:00:00.000Z',
      frontends: [...contracts.ENABLED_FRONTENDS],
    })

    expect(result.success).toBe(true)
  })

  it('validates echo input boundaries', () => {
    expect(contracts.AppEchoInputSchema.safeParse({ message: 'hello' }).success).toBe(true)
    expect(contracts.AppEchoInputSchema.safeParse({ message: '' }).success).toBe(false)
  })

  it('accepts a singleton plugin ID without a name or uid', () => {
    expect(contracts.PluginInstanceIdSchema.safeParse({ code: 'singleton', kind: 'mono' }).success).toBe(true)
    expect(contracts.PluginInstanceIdSchema.safeParse({ code: 'singleton', kind: 'mono', name: 'other' }).success).toBe(false)
  })
})

describe('native queue task identity', () => {
  const selection = { gateway: 'hub', id: { code: 'hai-quota', kind: 'named', name: 'gpu' }, target: 'local' }
  it('addresses management commands by task UUID instead of client correlation ID', () => {
    expect(contracts.NativeQueueDetailInputSchema.safeParse({ ...selection, queue_request_id: '11111111-1111-4111-8111-111111111111' }).success).toBe(true)
    expect(contracts.NativeQueueDetailInputSchema.safeParse({ ...selection, queue_request_id: 'caller-reuses-id' }).success).toBe(false)
    expect(contracts.NativeQueueDetailInputSchema.safeParse({ ...selection, request_id: '11111111-1111-4111-8111-111111111111' }).success).toBe(true)
    expect(contracts.NativeQueueDetailInputSchema.safeParse({ ...selection, request_id: 'caller-reuses-id' }).success).toBe(false)
  })
})

describe('native queue observation freshness', () => {
  it('preserves the server stale flag and remains compatible with older gateways', () => {
    const request = {
      request_id: '',
      queue_request_id: '11111111-1111-4111-8111-111111111111',
      generation: '11111111-1111-4111-8111-111111111111',
      namespace: 'local',
      revision: 0,
      phase: 'running',
      outcome: null,
      cleanup_status: 'complete',
      cancel_requested: false,
      remote_result_unknown: false,
      pool_id: null,
      group: null,
      asset_id: null,
      asset_version: null,
      request_model: null,
      effective_model: null,
      rule_id: null,
      waiting_ms: 0,
      preparing_ms: 0,
      last_seen_redis_ms: 1,
      body_bytes: 0,
      body_storage: null,
    }
    expect(contracts.NativeQueueRequestSchema.parse({ ...request, status_stale: true })).toHaveProperty('status_stale', true)
    expect(contracts.NativeQueueRequestSchema.safeParse(request).success).toBe(true)
    expect(contracts.NativeQueueRequestSchema.parse({ ...request, created_at_ms: 1795353000000 })).toHaveProperty('created_at_ms', 1795353000000)
    expect(contracts.NativeQueueRequestSchema.safeParse({ ...request, created_at_ms: -1 }).success).toBe(false)
  })
})

describe('native queue fuzzy search', () => {
  it('accepts literal partial IDs without requiring UUID syntax', () => {
    const selection = { gateway: 'hub', id: { code: 'hai-quota', kind: 'named', name: 'gpu' }, target: 'local' }
    const parsed = contracts.NativeQueueRequestsInputSchema.safeParse({ ...selection, query: '  call-M.7?  ' })
    expect(parsed.success && parsed.data).toMatchObject({ query: 'call-M.7?' })
    expect(contracts.NativeQueueRequestsInputSchema.safeParse({ ...selection, query: 'x'.repeat(257) }).success).toBe(false)
  })
})

describe('legacy body cleanup confirmation', () => {
  const task = '11111111-1111-4111-8111-111111111111'
  const input = { gateway: 'hub', id: { code: 'hai-quota', kind: 'named', name: 'gpu' }, target: 'local', expected_config_version: 3, expected_epoch: task, storage_target: { provider: 's3', endpoint: 'https://storage.test', region: 'test', bucket: 'queue', prefix: 'body' }, queue_request_ids: [task], confirm_namespace: 'models', confirm_storage_target: true, operation_id: task, reason: 'discard old bodies' }
  it('rejects missing confirmation, duplicate IDs, empty and oversized batches', () => {
    expect(contracts.NativeQueueLegacyBodyCleanupInputSchema.safeParse(input).success).toBe(true)
    for (const patch of [{ confirm_storage_target: false }, { confirm_namespace: '' }, { queue_request_ids: [] }, { queue_request_ids: [task, task] }, { queue_request_ids: Array.from({ length: 51 }).fill(task) }])
      expect(contracts.NativeQueueLegacyBodyCleanupInputSchema.safeParse({ ...input, ...patch }).success).toBe(false)
  })
})
