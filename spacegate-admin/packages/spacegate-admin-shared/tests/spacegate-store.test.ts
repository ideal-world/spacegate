import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HashRouter } from '../src/lib/navigation/hash-router.svelte.js'
import * as m from '../src/lib/paraglide/messages.js'
import { newGateway } from '../src/lib/spacegate/model.js'
import { ManagementStore } from '../src/lib/stores/management-store.svelte.js'

const api = vi.hoisted(() => ({
  auth: { clear: vi.fn() },
  iam: { auth: { logout: vi.fn(), currentUser: vi.fn() } },
  admin: {
    users: { list: vi.fn() },
    roles: { list: vi.fn() },
    audit: { list: vi.fn() },
  },
  spacegate: {
    config: { names: vi.fn() },
    gateway: { get: vi.fn(), upsert: vi.fn(), delete: vi.fn() },
    route: { list: vi.fn(), get: vi.fn(), upsert: vi.fn(), rename: vi.fn(), delete: vi.fn() },
    plugin: {
      list: vi.fn(),
      get: vi.fn(),
      upsert: vi.fn(),
      delete: vi.fn(),
      catalog: vi.fn(),
      attrAll: vi.fn(),
      attr: vi.fn(),
      schema: vi.fn(),
      wasmSchema: vi.fn(),
      previewWasmSchema: vi.fn(),
      refresh: vi.fn(),
    },
    discovery: {
      instances: vi.fn(),
      health: vi.fn(),
      reloadGateway: vi.fn(),
      reloadGlobal: vi.fn(),
      reloadRoute: vi.fn(),
      previewReloadDylibs: vi.fn(),
      reloadDylibs: vi.fn(),
    },
  },
}))
vi.mock('../src/lib/api/api-client.js', () => ({
  managementApi: api,
  initializeManagementApi: vi.fn(),
  resolveAvatarUrl: (url: string | undefined) => url,
}))

const member = {
  id: 'member-id',
  username: 'member',
  enabled: true,
  roles: ['user'],
  permissions: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}
const administrator = { ...member, id: 'admin-id', username: 'admin', roles: ['admin'] }
const gatewayConfig = {
  name: 'gateway-a',
  parameters: { redis_url: null },
  listeners: [{ name: 'http', ip: null, port: 9000, protocol: { type: 'http' }, hostname: null }],
  plugins: [],
}
const routeList = [
  {
    name: 'route-a',
    route: {
      route_name: 'route-a',
      hostnames: null,
      priority: 0,
      plugins: [],
      rules: [{ matches: null, plugins: [], backends: [], timeout_ms: null, timeout_mode: null, balance_policy: null }],
    },
  },
]

function ok<T>(data: T) {
  return { success: true as const, data }
}

function conflict(serverVersion: number) {
  return {
    success: false as const,
    error: { code: '302:409', message: `serverVersion=${serverVersion}: version conflict`, httpStatus: 409 },
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('location', { hash: '#/overview' })
  vi.stubGlobal('history', { replaceState: vi.fn(), pushState: vi.fn() })
  api.iam.auth.currentUser.mockResolvedValue(ok(member))
  api.spacegate.config.names.mockResolvedValue(ok({ items: ['gateway-a'], version: 7 }))
  api.spacegate.gateway.get.mockResolvedValue(ok({ gateway: gatewayConfig, version: 7 }))
  api.spacegate.route.list.mockResolvedValue(ok({ items: routeList, version: 7 }))
  api.spacegate.plugin.list.mockResolvedValue(ok({ items: [], version: 7 }))
  api.spacegate.plugin.catalog.mockResolvedValue(ok({ items: ['basic'], version: 7 }))
  api.spacegate.plugin.attrAll.mockResolvedValue(ok({ items: [], version: 7 }))
  api.spacegate.discovery.instances.mockResolvedValue(ok({ items: ['instance-a'], version: 7 }))
  api.spacegate.discovery.health.mockResolvedValue(ok({ health: { 'instance-a': true }, version: 7 }))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** 新管理页面的路由回退为 overview；测试只使用内存 hash，不访问浏览器。 */
function createStore() {
  return new ManagementStore(new HashRouter([
    '../pages/overview.svelte',
    '../pages/gateways.svelte',
    '../pages/routes.svelte',
    '../pages/plugins.svelte',
    '../pages/settings.svelte',
  ], '/overview'))
}

describe('spacegate store version discipline', () => {
  it.each(['navigation', 'conflict refresh'] as const)('keeps a newer overview load when an older plugins %s finishes', async (source) => {
    const store = createStore()
    store.user = administrator
    store.selectedGateway = 'gateway-a'
    store.page = 'plugins'
    let resolvePlugins!: (value: ReturnType<typeof ok<{ items: never[], version: number }>>) => void
    let resolveHealth!: (value: ReturnType<typeof ok<{ health: Record<string, boolean>, version: number }>>) => void
    api.spacegate.plugin.list.mockReturnValueOnce(new Promise((resolve) => {
      resolvePlugins = resolve
    }))
    api.spacegate.discovery.health.mockReturnValueOnce(new Promise((resolve) => {
      resolveHealth = resolve
    }))

    const plugins = source === 'navigation' ? store.navigate('plugins') : store.reloadAfterConflict()
    const overview = store.navigate('overview')
    resolvePlugins(ok({ items: [], version: 7 }))
    await plugins
    resolveHealth(ok({ health: { 'new-instance': true }, version: 8 }))
    await overview

    expect(store.page).toBe('overview')
    expect(store.health).toEqual({ 'new-instance': true })
    expect(store.routes.map(route => route.name)).toEqual(['route-a'])
  })

  it.each(['navigation', 'conflict refresh'] as const)('preserves a plugin list error during plugins %s', async (source) => {
    const store = createStore()
    store.user = administrator
    store.selectedGateway = 'gateway-a'
    store.page = 'plugins'
    api.spacegate.plugin.list.mockRejectedValueOnce(new Error('plugin list unavailable'))

    await (source === 'navigation' ? store.navigate('plugins') : store.reloadAfterConflict())

    expect(store.error).toBe(m.network_error())
    expect(store.gatewayConfig).toBeNull()
  })

  it.each(['navigation', 'conflict refresh'] as const)('loads the selected gateway after a successful plugins %s', async (source) => {
    const store = createStore()
    store.user = administrator
    store.selectedGateway = 'gateway-a'
    store.page = 'plugins'
    const gateway = { ...gatewayConfig, plugins: [{ code: 'wasm', kind: 'named', name: 'binding', priority: 3 }] }
    api.spacegate.gateway.get.mockResolvedValueOnce(ok({ gateway, version: 7 }))

    await (source === 'navigation' ? store.navigate('plugins') : store.reloadAfterConflict())

    expect(store.gatewayConfig).toEqual(gateway)
    expect(store.error).toBe('')
  })

  it('adds a newly saved gateway to the visible list using its server readback', async () => {
    const store = createStore()
    store.user = administrator
    store.gateways = ['gateway-a']
    store.gatewaySummaries = [{ name: 'gateway-a', gateway: gatewayConfig, routeCount: 1, pluginCount: 0 }]
    const payload = newGateway('created-gateway')
    const readback = { ...payload, plugins: [{ code: 'wasm', kind: 'named', name: 'binding', priority: 0 }] }
    api.spacegate.gateway.upsert.mockResolvedValue(ok({ version: 8 }))
    api.spacegate.gateway.get.mockResolvedValue(ok({ gateway: readback, version: 8 }))
    api.spacegate.route.list.mockResolvedValue(ok({ items: [], version: 8 }))

    expect(await store.saveGateway(true, 'created-gateway', payload, 7)).toBe(true)

    expect(store.gateways).toEqual(['gateway-a', 'created-gateway'])
    expect(store.gatewaySummaries).toEqual([
      { name: 'gateway-a', gateway: gatewayConfig, routeCount: 1, pluginCount: 0 },
      { name: 'created-gateway', gateway: readback, routeCount: 0, pluginCount: 1 },
    ])
    expect(store.selectedGateway).toBe('created-gateway')
    expect(store.version).toBe(8)
  })

  it('keeps the latest selected gateway when earlier detail requests resolve last', async () => {
    const store = createStore()
    store.user = administrator
    let resolveA!: (value: ReturnType<typeof ok<{ gateway: typeof gatewayConfig, version: number }>>) => void
    let resolveB!: (value: ReturnType<typeof ok<{ gateway: typeof gatewayConfig, version: number }>>) => void
    const requestA = new Promise<ReturnType<typeof ok<{ gateway: typeof gatewayConfig, version: number }>>>((resolve) => {
      resolveA = resolve
    })
    const requestB = new Promise<ReturnType<typeof ok<{ gateway: typeof gatewayConfig, version: number }>>>((resolve) => {
      resolveB = resolve
    })
    api.spacegate.gateway.get.mockImplementation(({ name }: { name: string }) => name === 'gateway-a' ? requestA : requestB)
    api.spacegate.route.list.mockImplementation(({ gateway }: { gateway: string }) => Promise.resolve(ok({ items: [{ name: `${gateway}-route` }], version: 7 })))

    const selectA = store.selectGateway('gateway-a')
    const selectB = store.selectGateway('gateway-b')
    resolveB(ok({ gateway: { ...gatewayConfig, name: 'gateway-b' }, version: 8 }))
    await selectB
    resolveA(ok({ gateway: gatewayConfig, version: 7 }))
    await selectA

    expect(store.selectedGateway).toBe('gateway-b')
    expect(store.gateway?.name).toBe('gateway-b')
    expect(store.routes.map(route => route.name)).toEqual(['gateway-b-route'])
  })

  it('expires the IAM session after an authenticated request returns 401', async () => {
    const store = createStore()
    store.user = administrator
    store.page = 'overview'
    store.health = { 'instance-a': true }
    api.spacegate.discovery.health.mockResolvedValue({
      success: false,
      error: { code: '401:UNAUTHORIZED', message: 'expired', httpStatus: 401 },
    })

    await store.refreshInstanceHealth()

    expect(store.user).toBeNull()
    expect(store.page).toBe('settings')
    expect(store.health).toEqual({})
    expect(store.error).toBe(m.session_expired())
    expect(api.auth.clear).toHaveBeenCalledOnce()
  })

  it('refreshes server plugin attributes and adopts the returned configuration version', async () => {
    const store = createStore()
    store.user = administrator
    store.pluginAttrs = [{ code: 'old', name: 'Old plugin' }]
    api.spacegate.plugin.refresh.mockResolvedValue(ok({ items: [{ code: 'new', name: 'New plugin' }], version: 8 }))

    const refreshed = await store.refreshPlugins()

    expect(refreshed).toBe(true)
    expect(api.spacegate.plugin.refresh).toHaveBeenCalledWith({})
    expect(store.pluginAttrs).toEqual([{ code: 'new', name: 'New plugin' }])
    expect(store.version).toBe(8)
    expect(store.notice).toBe(m.spacegate_plugin_refreshed())
  })

  it('does not refresh the server plugin cache for non-admin users', async () => {
    const store = createStore()
    store.user = member
    store.pluginAttrs = [{ code: 'cached', name: 'Cached plugin' }]

    const refreshed = await store.refreshPlugins()

    expect(refreshed).toBe(false)
    expect(api.spacegate.plugin.refresh).not.toHaveBeenCalled()
    expect(store.pluginAttrs).toEqual([{ code: 'cached', name: 'Cached plugin' }])
  })

  it('refreshes only instance health every five seconds and stops polling cleanly', async () => {
    vi.useFakeTimers()
    const store = createStore()
    store.user = administrator

    store.startHealthPolling()
    await vi.advanceTimersByTimeAsync(5000)

    expect(api.spacegate.discovery.health).toHaveBeenCalledTimes(1)
    expect(store.health).toEqual({ 'instance-a': true })
    expect(store.version).toBe(0)

    store.stopHealthPolling()
    await vi.advanceTimersByTimeAsync(5000)
    expect(api.spacegate.discovery.health).toHaveBeenCalledTimes(1)
  })

  it('ignores an older health response after a newer poll has completed', async () => {
    const store = createStore()
    store.user = administrator
    let resolveOld!: (value: ReturnType<typeof ok<{ health: Record<string, boolean>, version: number }>>) => void
    const oldResult = new Promise<ReturnType<typeof ok<{ health: Record<string, boolean>, version: number }>>>((resolve) => {
      resolveOld = resolve
    })
    api.spacegate.discovery.health.mockReturnValueOnce(oldResult).mockResolvedValueOnce(ok({ health: { 'instance-b': true }, version: 8 }))

    const oldPoll = store.refreshInstanceHealth()
    await Promise.resolve()
    await store.refreshInstanceHealth()
    resolveOld(ok({ health: { 'instance-a': true }, version: 7 }))
    await oldPoll

    expect(store.health).toEqual({ 'instance-b': true })
    expect(store.version).toBe(0)
  })

  it('sends the version from the latest read and adopts the write result', async () => {
    const store = createStore()
    store.user = administrator
    await store.loadGateway('gateway-a')
    expect(store.version).toBe(7)

    api.spacegate.gateway.upsert.mockResolvedValue(ok({ version: 8 }))
    api.spacegate.gateway.get.mockResolvedValue(ok({ gateway: { ...gatewayConfig, listeners: [] }, version: 8 }))
    api.spacegate.route.list.mockResolvedValue(ok({ items: [], version: 8 }))

    const saved = await store.saveGateway(false, 'gateway-a', gatewayConfig)

    expect(saved).toBe(true)
    expect(api.spacegate.gateway.upsert).toHaveBeenCalledTimes(1)
    expect(api.spacegate.gateway.upsert).toHaveBeenCalledWith({
      name: 'gateway-a',
      gateway: expect.objectContaining({ name: 'gateway-a' }),
      version: 7,
      create: false,
    })
    expect(store.version).toBe(8)
    expect(store.notice).toBe(m.saved())
    expect(store.gateway?.listeners).toEqual([])
  })

  it('keeps the editor snapshot when a background read advances the global version', async () => {
    const store = createStore()
    store.user = administrator
    await store.loadGateway('gateway-a')
    expect(store.gatewayEditVersion).toBe(7)

    // 另一个页面刷新路由列表，把全局版本推进到 9；网关编辑器仍持有 7 的快照。
    api.spacegate.route.list.mockResolvedValue(ok({ items: routeList, version: 9 }))
    await store.loadRoutes('gateway-a')
    expect(store.version).toBe(9)
    expect(store.gatewayEditVersion).toBe(7)

    api.spacegate.gateway.upsert.mockResolvedValue(ok({ version: 10 }))
    api.spacegate.gateway.get.mockResolvedValue(ok({ gateway: gatewayConfig, version: 10 }))
    await store.saveGateway(false, 'gateway-a', gatewayConfig)

    expect(api.spacegate.gateway.upsert).toHaveBeenCalledWith(expect.objectContaining({ version: 7, create: false }))
  })

  it('shows the backend error code when a gateway save fails unexpectedly', async () => {
    const store = createStore()
    store.user = administrator
    await store.loadGateway('gateway-a')
    api.spacegate.gateway.upsert.mockResolvedValue({
      success: false,
      error: { code: '503:STORE_UNAVAILABLE', message: 'private backend detail', httpStatus: 503 },
    })

    const saved = await store.saveGateway(false, 'gateway-a', gatewayConfig)

    expect(saved).toBe(false)
    expect(store.error).toContain('503:STORE_UNAVAILABLE')
    expect(store.error).not.toContain('private backend detail')
  })

  it('shows the backend error code when a route save fails unexpectedly', async () => {
    const store = createStore()
    store.user = administrator
    store.selectedGateway = 'gateway-a'
    api.spacegate.route.upsert.mockResolvedValue({
      success: false,
      error: { code: '503:STORE_UNAVAILABLE', message: 'private backend detail', httpStatus: 503 },
    })

    const saved = await store.saveRoute(false, 'route-a', { route_name: 'route-a' })

    expect(saved).toBe(false)
    expect(store.error).toContain('503:STORE_UNAVAILABLE')
    expect(store.error).not.toContain('private backend detail')
  })

  it('blocks creating a route with a name already in the selected gateway', async () => {
    const store = createStore()
    store.user = administrator
    store.selectedGateway = 'gateway-a'
    await store.loadRoutes('gateway-a')

    const saved = await store.saveRoute(true, 'route-a', { route_name: 'route-a' })

    expect(saved).toBe(false)
    expect(store.error).toContain('route-a')
    expect(api.spacegate.route.upsert).not.toHaveBeenCalled()
  })

  it('uses the resource snapshot when a plugin is created from an editor', async () => {
    const store = createStore()
    store.user = administrator
    store.version = 12
    api.spacegate.plugin.upsert.mockResolvedValue(ok({ version: 8 }))
    api.spacegate.plugin.list.mockResolvedValue(ok({ items: [], version: 8 }))
    const plugin = { id: { code: 'basic', kind: 'named' as const, name: 'bound' }, spec: {} }

    expect(await store.savePlugin(true, plugin, 7)).toBe(true)
    expect(api.spacegate.plugin.upsert).toHaveBeenCalledWith(expect.objectContaining({ version: 7 }))
    expect(store.pluginEditVersion).toBe(8)
  })

  it('keeps every plugin type available after saving an instance inside a route', async () => {
    const store = createStore()
    store.user = administrator
    const first = { code: 'first', kind: 'named', name: 'first-instance', spec: {} }
    const second = { code: 'second', kind: 'named', name: 'second-instance', spec: {} }
    api.spacegate.plugin.list.mockImplementation(async (input: { code?: string }) => ok({
      items: input.code ? [second] : [first, second],
      version: 8,
    }))
    api.spacegate.plugin.upsert.mockResolvedValue(ok({ version: 8 }))

    expect(await store.savePlugin(true, { id: { code: 'second', kind: 'named', name: 'second-instance' }, spec: {} }, 7)).toBe(true)
    expect(store.plugins.map(item => item.ref.code)).toEqual(['first', 'second'])
    expect(api.spacegate.plugin.list).toHaveBeenLastCalledWith({})
  })

  it('uses an explicit draft snapshot when a new route is saved', async () => {
    const store = createStore()
    store.user = administrator
    store.selectedGateway = 'gateway-a'
    store.version = 12
    api.spacegate.route.upsert.mockResolvedValue(ok({ version: 8 }))
    expect(await store.saveRoute(true, 'new-route', { route_name: 'new-route' }, 7)).toBe(true)
    expect(api.spacegate.route.upsert).toHaveBeenCalledWith(expect.objectContaining({ version: 7 }))
  })

  it('keeps the edit version, does not retry and exposes an explicit conflict reload', async () => {
    const store = createStore()
    store.user = administrator
    store.page = 'gateways'
    await store.loadGateway('gateway-a')
    const readCalls = api.spacegate.gateway.get.mock.calls.length
    api.spacegate.gateway.upsert.mockResolvedValue(conflict(12))

    const saved = await store.saveGateway(false, 'gateway-a', gatewayConfig)

    expect(saved).toBe(false)
    expect(api.spacegate.gateway.upsert).toHaveBeenCalledTimes(1)
    expect(api.spacegate.gateway.upsert).toHaveBeenCalledWith(expect.objectContaining({ version: 7 }))
    expect(store.conflict).toBe(true)
    expect(store.conflictServerVersion).toBe(12)
    expect(store.version).toBe(7)
    expect(api.spacegate.gateway.get).toHaveBeenCalledTimes(readCalls)
    expect(store.notice).toBe('')
    expect(store.error).toBe(m.version_conflict({ version: '12' }))

    api.spacegate.config.names.mockResolvedValue(ok({ items: ['gateway-a'], version: 12 }))
    api.spacegate.gateway.get.mockResolvedValue(ok({ gateway: gatewayConfig, version: 12 }))
    api.spacegate.route.list.mockResolvedValue(ok({ items: routeList, version: 12 }))
    await store.reloadAfterConflict()

    expect(store.conflict).toBe(false)
    expect(store.conflictServerVersion).toBeNull()
    expect(store.version).toBe(12)
    expect(api.spacegate.gateway.get.mock.calls.length).toBeGreaterThan(readCalls)
  })

  it('preserves the runtime gateway name when the configuration item has a different ID', async () => {
    const store = createStore()
    store.user = administrator
    const config = { ...gatewayConfig, name: 'runtime-gateway' }
    api.spacegate.gateway.get.mockResolvedValue(ok({ gateway: config, version: 7 }))
    await store.loadGateway('config-item')
    api.spacegate.gateway.upsert.mockResolvedValue(ok({ version: 8 }))
    await store.saveGateway(false, 'config-item', config)
    expect(api.spacegate.gateway.upsert).toHaveBeenCalledWith(expect.objectContaining({ name: 'config-item', gateway: expect.objectContaining({ name: 'runtime-gateway' }) }))
  })

  it('creates a gateway with the read version and refreshes the selection', async () => {
    const store = createStore()
    store.user = administrator
    store.version = 5
    api.spacegate.gateway.upsert.mockResolvedValue(ok({ version: 6 }))
    api.spacegate.gateway.get.mockResolvedValue(ok({ gateway: newGateway('created-gateway'), version: 6 }))
    api.spacegate.route.list.mockResolvedValue(ok({ items: [], version: 6 }))

    const saved = await store.saveGateway(true, 'created-gateway', newGateway('created-gateway'))

    expect(saved).toBe(true)
    expect(api.spacegate.gateway.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: true, version: 5, name: 'created-gateway' }))
    expect(store.selectedGateway).toBe('created-gateway')
    expect(store.version).toBe(6)
  })
})

describe('spacegate store authorization and selection', () => {
  it('does not load or navigate to management pages for non-admins', async () => {
    const store = createStore()
    store.user = member
    await store.loadOverview()
    await store.navigate('overview')
    expect(store.page).toBe('settings')
    expect(api.spacegate.config.names).not.toHaveBeenCalled()
    expect(api.spacegate.gateway.get).not.toHaveBeenCalled()
    expect(api.spacegate.gateway.upsert).not.toHaveBeenCalled()
  })

  it('selects a gateway and loads its complete configuration and routes', async () => {
    const store = createStore()
    store.user = administrator
    api.spacegate.config.names.mockResolvedValue(ok({ items: ['gateway-a', 'gateway-b'], version: 9 }))
    api.spacegate.gateway.get.mockImplementation(({ name }: { name: string }) => Promise.resolve(ok({
      gateway: { ...gatewayConfig, name },
      version: name === 'gateway-b' ? 11 : 9,
    })))
    api.spacegate.route.list.mockImplementation(({ gateway }: { gateway: string }) => Promise.resolve(ok({
      items: gateway === 'gateway-b' ? routeList : [],
      version: gateway === 'gateway-b' ? 11 : 9,
    })))
    await store.loadGateways()
    expect(store.selectedGateway).toBe('gateway-a')

    await store.selectGateway('gateway-b')

    expect(store.selectedGateway).toBe('gateway-b')
    expect(store.gateway?.name).toBe('gateway-b')
    expect(store.routes).toHaveLength(1)
    expect(store.version).toBe(11)
  })

  it('previews and confirms native dylib reload and refreshes plugin catalog on updates', async () => {
    const store = createStore()
    store.user = administrator
    store.version = 7
    api.spacegate.discovery.previewReloadDylibs.mockResolvedValue(ok({
      executed: false,
      requiresConfirmation: true,
      preview: {
        dirs: ['/var/lib/spacegate/plugins'],
        candidates: [{ path: '/var/lib/spacegate/plugins/libsayhello.so', fileSize: 2048, sha256: 'abc', status: 'new', reason: null }],
        pendingChanges: 1,
        confirmToken: 'tok-1',
        expiresInSecs: 60,
        warnings: ['in-process risk'],
      },
      report: null,
      error: null,
      version: 8,
    }))
    api.spacegate.discovery.reloadDylibs
      .mockResolvedValueOnce(ok({
        executed: false,
        requiresConfirmation: true,
        preview: null,
        report: null,
        error: 'confirm_token expired',
        version: 9,
      }))
      .mockResolvedValueOnce(ok({
        executed: true,
        requiresConfirmation: false,
        preview: null,
        report: {
          updatedCodes: ['sayhello'],
          skippedUnchanged: 0,
          rejectedCount: 0,
          results: [{ path: '/var/lib/spacegate/plugins/libsayhello.so', status: 'loaded', codes: ['sayhello'], sha256: 'abc', error: null }],
        },
        error: null,
        version: 10,
      }))
    api.spacegate.plugin.refresh.mockResolvedValue(ok({ items: [{ code: 'sayhello' }], version: 10 }))
    api.spacegate.plugin.catalog.mockResolvedValue(ok({ items: ['basic', 'sayhello'], version: 10 }))

    const preview = await store.previewReloadDylibs('instance-a')
    expect(preview?.success).toBe(true)
    expect(store.version).toBe(8)

    const expired = await store.reloadDylibs('instance-a', 'tok-old')
    expect(expired?.success && expired.data.executed).toBe(false)
    expect(store.version).toBe(9)
    expect(api.spacegate.plugin.refresh).not.toHaveBeenCalled()

    const reloaded = await store.reloadDylibs('instance-a', 'tok-1')
    expect(reloaded?.success && reloaded.data.executed).toBe(true)
    expect(api.spacegate.discovery.reloadDylibs).toHaveBeenLastCalledWith({ instance: 'instance-a', confirmToken: 'tok-1', version: 9 })
    expect(store.version).toBe(10)
    expect(api.spacegate.plugin.refresh).toHaveBeenCalledTimes(1)
    expect(store.pluginCatalog).toEqual(['basic', 'sayhello'])
    expect(store.notice).toBe(m.instance_reload_dylibs_success())
  })

  it('rolls back a newly created plugin instance without clobbering gateway failure state', async () => {
    const store = createStore()
    store.user = administrator
    store.version = 12
    store.error = 'gateway save failed'
    store.conflict = true
    store.conflictServerVersion = 15
    const orphanId = { code: 'wasm.auth', kind: 'named' as const, name: 'bind-v2-orphan' }
    api.spacegate.plugin.delete.mockResolvedValueOnce(ok({ version: 13 }))
    api.spacegate.plugin.list.mockResolvedValueOnce(ok({ items: [], version: 13 }))

    const rolledBack = await store.rollbackCreatedPlugin(orphanId, 12)

    expect(rolledBack).toBe(true)
    expect(api.spacegate.plugin.delete).toHaveBeenCalledWith({ id: orphanId, version: 12 })
    expect(store.version).toBe(13)
    expect(store.pluginEditVersion).toBe(13)
    expect(store.error).toBe('gateway save failed')
    expect(store.conflict).toBe(true)
    expect(store.conflictServerVersion).toBe(15)
    expect(store.notice).toBe('')

    api.spacegate.plugin.delete.mockResolvedValueOnce(conflict(16))
    const failedRollback = await store.rollbackCreatedPlugin(orphanId, 13)
    expect(failedRollback).toBe(false)
    expect(store.error).toBe('gateway save failed')
  })
})
