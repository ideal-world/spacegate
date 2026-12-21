import { ok } from '@h-ai/core'
import { describe, expect, it } from 'vitest'
import { createNativeQueueClient } from '../src/server/upstream/native-queue-client.js'

const id = { code: 'hai-quota', kind: 'named', name: 'gpu' } as const
const queue = { enabled: true, namespace: 'models', management: { enabled: true }, pools: [], rules: [] }
/** 仅提供当前网关的真实绑定配置，避免测试依赖旧 AI Gateway 接口。 */
function source(bound = true) {
  return {
    gatewayGet: async () => ok({ gateway: { plugins: [] }, version: 3 }),
    routeList: async () => ok({ items: [{ name: 'api', route: { plugins: bound ? [id] : [] } }], version: 3 }),
    pluginGet: async () => ok({ plugin: { ...id, spec: { queue, redis_url: 'redis://private' } }, version: 3 }),
  }
}
describe('native quota queue adapter', () => {
  it('previews and schedules legacy bodies through the bound namespace without exposing credentials', async () => {
    const target = { provider: 's3' as const, endpoint: 'http://storage.test', region: 'test', bucket: 'queue', prefix: 'body' }
    const epoch = '11111111-1111-4111-8111-111111111111'
    const task = '22222222-2222-4222-8222-222222222222'
    const calls: Array<{ url: string, body: unknown }> = []
    const client = createNativeQueueClient(source(), { targets: [{ id: 'local', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async (url, options) => {
      calls.push({ url: String(url), body: options?.body ? JSON.parse(String(options.body)) : null })
      return Response.json(options?.method === 'GET'
        ? { namespace: 'models', epoch, target, items: [{ queue_request_id: task, object_key: `body/${task}/body`, managed_bytes: 100, eligible: true, blocked_reason: null }], next_cursor: null }
        : { namespace: 'models', results: [{ queue_request_id: task, status: 'scheduled', reason: null }] })
    } })
    const selection = { gateway: 'hub', id, target: 'local' }
    expect((await client.legacyBodyPreview({ ...selection, cursor: 0 })).success).toBe(true)
    expect((await client.legacyBodyCleanup({ ...selection, expected_config_version: 3, expected_epoch: epoch, storage_target: target, queue_request_ids: [task], confirm_namespace: 'models', confirm_storage_target: true, operation_id: task, reason: 'discard old body' })).success).toBe(true)
    expect(calls[0].url).toContain('/namespaces/models/body/legacy?cursor=0')
    expect(calls[1].body).toMatchObject({ expected_epoch: epoch, storage_target: target, queue_request_ids: [task], confirm_namespace: 'models', confirm_storage_target: true })
    expect(JSON.stringify(calls)).not.toContain('redis://private')
    const before = calls.length
    expect((await client.legacyBodyCleanup({ ...selection, expected_config_version: 2, expected_epoch: epoch, storage_target: target, queue_request_ids: [task], confirm_namespace: 'models', confirm_storage_target: true, operation_id: task, reason: 'stale' })).success).toBe(false)
    expect(calls).toHaveLength(before)
  })

  it('continues fuzzy search through descending recent-request cursors', async () => {
    const hit = requestRow('abcdef12-1234-4234-8234-123456789abc', 'match')
    const calls: string[] = []
    const client = createNativeQueueClient(source(), { targets: [{ id: 'local', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async (url) => {
      calls.push(String(url))
      const cursor = new URL(String(url)).searchParams.get('cursor')
      return Response.json({ requests: cursor === '5' ? [hit] : [], next_cursor: cursor === '0' ? 10 : cursor === '10' ? 5 : null, consistency: 'weak' })
    } })
    expect(await client.requests({ gateway: 'hub', id, target: 'local', cursor: 0, limit: 2, query: 'match' })).toMatchObject({ success: true, data: { requests: [hit] } })
    expect(calls).toHaveLength(3)
  })
  it('blocks stale target revisions and requires an observed revision for database commands', async () => {
    let revision = 1
    const calls: string[] = []
    const client = createNativeQueueClient(source(), { loadTargets: async () => ok({ targets: [{ id: 'local', gateway: 'hub', baseUrl: `http://node-${revision}.test`, tokenEnv: 'TOKEN' }], revision }), token: () => 'a'.repeat(32), fetchFn: async (url) => {
      calls.push(String(url))
      return Response.json({ paused: true, revision: 1 })
    } })
    expect(await client.discover({ gateway: 'hub' })).toMatchObject({ success: true, data: { target_revision: 1 } })
    const command = { gateway: 'hub', id, target: 'local', pool_id: 'gpu', paused: true, expected_config_version: 3, expected_control_revision: 0, operation_id: '11111111-1111-4111-8111-111111111111', reason: 'observed node 1' }
    revision = 2
    expect(await client.poolControl({ ...command, expected_target_revision: 1 })).toMatchObject({ success: false, error: { message: 'queue_targets_changed' } })
    expect(await client.poolControl(command)).toMatchObject({ success: false, error: { message: 'queue_targets_changed' } })
    expect(calls).toHaveLength(0)
    expect((await client.poolControl({ ...command, expected_target_revision: 2 })).success).toBe(true)
    expect(calls[0]).toContain('http://node-2.test/')
  })

  it('pins one target snapshot across fuzzy-search pages when the connection is edited mid-scan', async () => {
    let revision = 1
    const calls: string[] = []
    const hit = requestRow('abcdef12-1234-4234-8234-123456789abc', 'match')
    const client = createNativeQueueClient(source(), { loadTargets: async () => ok({ targets: [{ id: 'local', gateway: 'hub', baseUrl: `http://node-${revision}.test`, tokenEnv: 'TOKEN' }], revision }), token: () => 'a'.repeat(32), fetchFn: async (url) => {
      calls.push(String(url))
      revision = 2
      return Response.json({ requests: [hit], next_cursor: calls.length === 1 ? 1 : null, consistency: 'weak' })
    } })
    expect(await client.requests({ gateway: 'hub', id, target: 'local', cursor: 0, limit: 2, query: 'match', expected_target_revision: 1 })).toMatchObject({ success: true, data: { requests: [hit, hit] } })
    expect(calls).toHaveLength(2)
    expect(calls.every(url => url.startsWith('http://node-1.test/'))).toBe(true)
  })
  it('continues routing a legacy environment target ID accepted by the existing selection contract', async () => {
    const client = createNativeQueueClient(source(), { targets: [{ id: 'pod:1', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async () => Response.json({ requests: [], next_cursor: null, consistency: 'weak' }) })
    expect(await client.requests({ gateway: 'hub', id, target: 'pod:1', cursor: 0, limit: 50 })).toMatchObject({ success: true, data: { requests: [] } })
  })
  it('uses a newly saved target on the next operation and honors an empty override', async () => {
    let targets = [{ id: 'local', gateway: 'hub', baseUrl: 'http://runtime.test', tokenEnv: 'TOKEN' }]
    const calls: string[] = []
    const client = createNativeQueueClient(source(), { loadTargets: async () => ok({ targets, revision: null }), token: () => 'a'.repeat(32), fetchFn: async (url, init) => {
      calls.push(String(url))
      expect(init?.redirect).toBe('error')
      return Response.json({ requests: [], next_cursor: null, consistency: 'weak' })
    } })
    const selection = { gateway: 'hub', id, target: 'local', cursor: 0, limit: 50 }
    expect((await client.requests(selection)).success).toBe(true)
    targets = [{ ...targets[0]!, baseUrl: 'http://changed.test' }]
    expect((await client.requests(selection)).success).toBe(true)
    targets = []
    expect(await client.requests(selection)).toMatchObject({ success: false, error: { message: 'queue_target_not_configured' } })
    expect(calls).toHaveLength(2)
    expect(calls[0]).toContain('http://runtime.test/')
    expect(calls[1]).toContain('http://changed.test/')
  })
  it('rejects commands from an older saved configuration before contacting the native endpoint', async () => {
    let calls = 0
    const client = createNativeQueueClient(source(), { targets: [{ id: 'local', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async () => {
      calls++
      return Response.json({ paused: true, revision: 1 })
    } })
    const result = await client.poolControl({ gateway: 'hub', id, target: 'local', pool_id: 'gpu', paused: true, expected_config_version: 2, expected_control_revision: 0, operation_id: '11111111-1111-4111-8111-111111111111', reason: 'stale editor' })
    expect(result.success).toBe(false)
    expect(calls).toBe(0)
  })
  it('attaches the verified saved version to snapshot results instead of trusting upstream metadata', async () => {
    const client = createNativeQueueClient(source(), { targets: [{ id: 'local', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async (_url, init) => {
      expect(init?.method).toBe('POST')
      expect(JSON.parse(String(init?.body))).toMatchObject({ plugin_id: id, expected_queue: queue, cursor: 0 })
      return Response.json({ saved_version: 999, namespace: 'models', config_matches: true, redis_now_ms: 1, state: 'healthy', epoch: 'epoch', config_fingerprint: 'fingerprint', local_operational: true, local_draining: false, pools: [], groups: [], next_cursor: '0', body: null })
    } })
    const result = await client.snapshot({ gateway: 'hub', id, target: 'local', cursor: '0' })
    expect(result.success && result.data).toMatchObject({ saved_version: 3 })
  })
  it('sends bootstrap to the configured namespace with the management credential and safety preconditions', async () => {
    let seenUrl = ''
    let seenInit: RequestInit | undefined
    const client = createNativeQueueClient(source(), { targets: [{ id: 'local', gateway: 'hub', runtimeGateway: 'hub-runtime', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async (url, init) => {
      seenUrl = String(url)
      seenInit = init
      return Response.json({ epoch: '11111111-1111-4111-8111-111111111111', state: 'healthy' })
    } })
    const result = await client.bootstrap({
      gateway: 'hub',
      id,
      target: 'local',
      expected_config_version: 3,
      epoch: '11111111-1111-4111-8111-111111111111',
      expected_state: 'uninitialized',
      confirm_drained: true,
    })
    expect(result).toMatchObject({ success: true, data: { state: 'healthy' } })
    expect(seenUrl).toBe('http://native.test/management/hai-quota/v1/namespaces/models/bootstrap')
    expect(seenInit?.method).toBe('POST')
    expect(new Headers(seenInit?.headers).get('authorization')).toBe(`Bearer ${'a'.repeat(32)}`)
    expect(new Headers(seenInit?.headers).get('x-hai-queue-gateway')).toBe('hub-runtime')
    expect(JSON.parse(String(seenInit?.body))).toEqual({ epoch: '11111111-1111-4111-8111-111111111111', expected_state: 'uninitialized', confirm_drained: true })
  })
  it('discovers bound quota configuration and exposes no target credentials or redis URL', async () => {
    const client = createNativeQueueClient(source(), { targets: [{ id: 'local', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TEST_QUEUE_TOKEN' }], token: () => 'private-token' })
    const result = await client.discover({ gateway: 'hub' })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.items[0]).toMatchObject({ id, namespace: 'models', bindings: ['route:api'] })
      expect(result.data.targets).toEqual([{ id: 'local' }])
    }
    expect(JSON.stringify(result)).not.toContain('private')
    expect(JSON.stringify(result)).not.toContain('native.test')
    expect(JSON.stringify(result)).not.toContain('TEST_QUEUE_TOKEN')
  })
  it('rejects an unbound plugin before contacting the native endpoint', async () => {
    let calls = 0
    const client = createNativeQueueClient(source(false), { targets: [{ id: 'local', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async () => {
      calls++
      return new Response('{}')
    } })
    const result = await client.snapshot({ gateway: 'hub', id, target: 'local', cursor: '0' })
    expect(result.success).toBe(false)
    expect(calls).toBe(0)
  })
  it('uses only a server configured target and forwards namespace, gateway and credential', async () => {
    const calls: string[] = []
    const client = createNativeQueueClient(source(), { targets: [{ id: 'local', gateway: 'hub', runtimeGateway: 'hub-runtime', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async (url, init) => {
      calls.push(String(url))
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${'a'.repeat(32)}`)
      expect(new Headers(init?.headers).get('x-hai-queue-gateway')).toBe('hub-runtime')
      return Response.json({ requests: [], next_cursor: 9, consistency: 'weak' })
    } })
    const selection = { gateway: 'hub', id, target: 'local' }
    expect((await client.requests({ ...selection, cursor: 5, limit: 50 })).success).toBe(true)
    expect(calls[0]).toContain('/management/hai-quota/v1/namespaces/models/requests?cursor=5&limit=50')
    expect((await client.requests({ ...selection, cursor: 0, limit: 50, target: 'http://attacker' })).success).toBe(false)
    expect(calls).toHaveLength(1)
  })
  it('keeps empty pages with next_cursor and never echoes arbitrary upstream errors', async () => {
    let fail = false
    const client = createNativeQueueClient(source(), { targets: [{ id: 'local', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async () => fail ? Response.json({ code: 'queue_redis_unavailable', message: 'secret-body' }, { status: 503 }) : Response.json({ requests: [], next_cursor: 42, consistency: 'weak' }) })
    const input = { gateway: 'hub', id, target: 'local', cursor: 0, limit: 50 }
    const result = await client.requests(input)
    expect(result.success && result.data.next_cursor).toBe(42)
    fail = true
    const error = await client.requests(input)
    expect(error.success).toBe(false)
    expect(JSON.stringify(error)).toContain('queue_redis_unavailable')
    expect(JSON.stringify(error)).not.toContain('secret-body')
  })
})

/** 保留模型字段与身份边界的管理记录替身。 */
function requestRow(task: string, requestId: string) {
  return {
    queue_request_id: task,
    request_id: requestId,
    generation: '22222222-2222-4222-8222-222222222222',
    namespace: 'models',
    revision: 0,
    phase: 'running',
    outcome: null,
    cleanup_status: 'pending',
    cancel_requested: false,
    remote_result_unknown: false,
    pool_id: 'gpu',
    group: null,
    asset_id: 'model-asset',
    asset_version: '1',
    request_model: 'alias',
    effective_model: 'real-model',
    rule_id: null,
    waiting_ms: 0,
    preparing_ms: 0,
    last_seen_redis_ms: 1,
    body_bytes: 0,
    body_storage: null,
  }
}
describe('native queue fuzzy search', () => {
  const selection = { gateway: 'hub', id, target: 'local', cursor: 0, limit: 50 }
  it('searches beyond the first page, matches request IDs literally and preserves real models', async () => {
    const seen: number[] = []
    const hit = requestRow('abcdef12-1234-4234-8234-123456789abc', 'call-M.7?-done')
    const client = createNativeQueueClient(source(), { targets: [{ id: 'local', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async (url) => {
      const cursor = Number(new URL(String(url)).searchParams.get('cursor'))
      seen.push(cursor)
      return Response.json({ requests: cursor === 0 ? [requestRow('11111111-1111-4111-8111-111111111111', 'other')] : cursor === 1 ? [hit] : [], next_cursor: cursor < 2 ? cursor + 1 : null, consistency: 'weak' })
    } })
    const result = await client.requests({ ...selection, query: '  m.7?  ' })
    expect(result.success && result.data.requests).toEqual([hit])
    expect(seen).toEqual([0, 1, 2])
  })
  it('treats a malformed or unmatched ID as an empty search and supports case-insensitive task IDs', async () => {
    const hit = requestRow('abcdef12-1234-4234-8234-123456789abc', 'other')
    const client = createNativeQueueClient(source(), { targets: [{ id: 'local', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async () => Response.json({ requests: [hit], next_cursor: null, consistency: 'weak' }) })
    expect((await client.requests({ ...selection, query: 'not-a-uuid?!' }))).toMatchObject({ success: true, data: { requests: [], next_cursor: null } })
    expect((await client.requests({ ...selection, query: 'ABCDEF12' }))).toMatchObject({ success: true, data: { requests: [hit] } })
  })
  it('bounds each scan and returns a continuation cursor instead of pretending the namespace was exhausted', async () => {
    let calls = 0
    const client = createNativeQueueClient(source(), { targets: [{ id: 'local', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async () => Response.json({ requests: [requestRow('11111111-1111-4111-8111-111111111111', 'other')], next_cursor: ++calls, consistency: 'weak' }) })
    const result = await client.requests({ ...selection, query: 'absent' })
    expect(result).toMatchObject({ success: true, data: { requests: [] } })
    expect(calls).toBeLessThanOrEqual(10)
    expect(result.success && result.data.next_cursor).toBeGreaterThan(0)
  })
  it('does not turn service failures or a stuck cursor into empty search results', async () => {
    let fail = true
    const client = createNativeQueueClient(source(), { targets: [{ id: 'local', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async () => fail
      ? Response.json({ code: 'queue_redis_unavailable' }, { status: 503 })
      : Response.json({ requests: [], next_cursor: 0, consistency: 'weak' }) })
    expect(await client.requests({ ...selection, query: 'absent' })).toMatchObject({ success: false, error: { message: 'queue_redis_unavailable' } })
    fail = false
    expect(await client.requests({ ...selection, query: 'absent' })).toMatchObject({ success: false, error: { message: 'queue_invalid_response' } })
  })
  it('stops before mixing records from a changed configuration during a search', async () => {
    let version = 3
    let calls = 0
    let routeListCalls = 0
    const config = source()
    const client = createNativeQueueClient({ ...config, gatewayGet: async () => ok({ gateway: { plugins: [] }, version }), routeList: async () => {
      routeListCalls++
      return ok({ items: [{ name: 'api', route: { plugins: [id] } }], version })
    }, pluginGet: async () => ok({ plugin: { ...id, spec: { queue } }, version }) }, { targets: [{ id: 'local', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async () => {
      calls++
      version++
      return Response.json({ requests: [], next_cursor: 1, consistency: 'weak' })
    } })
    expect(await client.requests({ ...selection, query: 'absent' })).toMatchObject({ success: false, error: { message: 'queue_configuration_changed' } })
    expect(calls).toBe(1)
    expect(routeListCalls).toBe(1)
  })
  it('reuses discovered route/plugin bindings across multi-page fuzzy searches when version is unchanged', async () => {
    let routeListCalls = 0
    let pluginGetCalls = 0
    const config = source()
    const client = createNativeQueueClient({
      ...config,
      routeList: async () => {
        routeListCalls++
        return config.routeList()
      },
      pluginGet: async () => {
        pluginGetCalls++
        return config.pluginGet()
      },
    }, { targets: [{ id: 'local', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async (url) => {
      const cursor = Number(new URL(String(url)).searchParams.get('cursor'))
      return Response.json({ requests: [requestRow('11111111-1111-4111-8111-111111111111', 'other')], next_cursor: cursor < 3 ? cursor + 1 : null, consistency: 'weak' })
    } })
    const result = await client.requests({ ...selection, query: 'absent' })
    expect(result).toMatchObject({ success: true, data: { requests: [] } })
    expect(routeListCalls).toBe(1)
    expect(pluginGetCalls).toBe(1)
  })
  it('uses the remaining result capacity without skipping matches on continuation', async () => {
    const limits: number[] = []
    const hit = requestRow('abcdef12-1234-4234-8234-123456789abc', 'match')
    const client = createNativeQueueClient(source(), { targets: [{ id: 'local', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }], token: () => 'a'.repeat(32), fetchFn: async (url) => {
      limits.push(Number(new URL(String(url)).searchParams.get('limit')))
      return Response.json({ requests: [hit], next_cursor: limits.length, consistency: 'weak' })
    } })
    expect(await client.requests({ ...selection, query: 'match', limit: 2 })).toMatchObject({ success: true, data: { requests: [hit, hit], next_cursor: 2 } })
    expect(limits).toEqual([2, 1])
  })

  it('forwards drain, recover, and purge commands and preserves maintenance error codes', async () => {
    const seen: Array<{ url: string, body?: string }> = []
    let failPurge = true
    const client = createNativeQueueClient(source(), {
      targets: [{ id: 'local', gateway: 'hub', baseUrl: 'http://native.test', tokenEnv: 'TOKEN' }],
      token: () => 'a'.repeat(32),
      fetchFn: async (url, init) => {
        seen.push({ url: String(url), body: init?.body ? String(init.body) : undefined })
        if (String(url).endsWith('/drain'))
          return Response.json({ state: 'draining', idle: true, scope: 'local_instance' })
        if (String(url).endsWith('/recover'))
          return Response.json({ namespace: 'models', epoch: '22222222-2222-4222-8222-222222222222', run_id: 'b'.repeat(40), operation_id: '33333333-3333-4333-8333-333333333333', dry_run: true })
        if (failPurge) {
          failPurge = false
          return Response.json({ code: 'queue_purge_busy' }, { status: 409 })
        }
        return Response.json({ purged: true, namespace: 'models', operation_id: '33333333-3333-4333-8333-333333333333', force: true, deleted_keys: 4 })
      },
    })
    expect(await client.drain({ ...selection, expected_config_version: 3 })).toMatchObject({ success: true, data: { state: 'draining', idle: true } })
    expect(await client.recover({
      ...selection,
      expected_config_version: 3,
      expected_epoch: '11111111-1111-4111-8111-111111111111',
      expected_run_id: 'a'.repeat(40),
      observed_run_id: 'b'.repeat(40),
      new_epoch: '22222222-2222-4222-8222-222222222222',
      operation_id: '33333333-3333-4333-8333-333333333333',
      confirm_old_instances_stopped: true,
      reason: 'redis failover',
      dry_run: true,
    })).toMatchObject({ success: true, data: { dry_run: true } })
    expect(await client.purge({
      ...selection,
      expected_config_version: 3,
      operation_id: '33333333-3333-4333-8333-333333333333',
      confirm_namespace: 'models',
      force: false,
      reason: 'clean residual',
    })).toMatchObject({ success: false, error: { message: 'queue_purge_busy' } })
    expect(await client.purge({
      ...selection,
      expected_config_version: 3,
      operation_id: '33333333-3333-4333-8333-333333333333',
      confirm_namespace: 'models',
      force: true,
      reason: 'force clean',
    })).toMatchObject({ success: true, data: { purged: true, deleted_keys: 4 } })
    expect(seen.map(item => new URL(item.url).pathname)).toEqual([
      '/management/hai-quota/v1/namespaces/models/drain',
      '/management/hai-quota/v1/namespaces/models/recover',
      '/management/hai-quota/v1/namespaces/models/purge',
      '/management/hai-quota/v1/namespaces/models/purge',
    ])
  })
})
