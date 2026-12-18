import { afterEach, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  names: vi.fn(),
  gatewayGet: vi.fn(),
  routeList: vi.fn(),
  pluginList: vi.fn(),
  instances: vi.fn(),
  health: vi.fn(),
}))

vi.mock('../miniprogram/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../miniprogram/lib/api')>()
  return {
    ...actual,
    spacegate: {
      ...actual.spacegate,
      config: { ...actual.spacegate.config, names: api.names },
      gateway: { ...actual.spacegate.gateway, get: api.gatewayGet },
      route: { ...actual.spacegate.route, list: api.routeList },
      plugin: { ...actual.spacegate.plugin, list: api.pluginList },
      discovery: { ...actual.spacegate.discovery, instances: api.instances, health: api.health },
    },
  }
})

vi.mock('../miniprogram/lib/nav', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../miniprogram/lib/nav')>()
  return { ...actual, ensureSession: () => true }
})

interface OverviewPage {
  data: Record<string, unknown>
  setData: (patch: Record<string, unknown>) => void
  load: () => Promise<void>
  refreshHealth: () => Promise<void>
  onShow: () => void
  onHide: () => void
  onGatewayChange: (event: { detail: { value: string } }) => void
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
  vi.clearAllMocks()
  vi.useRealTimers()
})

it('starts one five-second health poll while the overview page is visible and stops it on hide', async () => {
  vi.resetModules()
  vi.useFakeTimers()
  let page: OverviewPage | undefined
  vi.stubGlobal('Page', (options: OverviewPage) => { page = options })
  await import('../miniprogram/pages/overview/index')
  if (!page)
    throw new Error('overview page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.load = vi.fn().mockResolvedValue(undefined)
  target.refreshHealth = vi.fn().mockResolvedValue(undefined)

  target.onShow()
  await vi.advanceTimersByTimeAsync(5000)
  expect(target.refreshHealth).toHaveBeenCalledTimes(1)

  target.onHide()
  await vi.advanceTimersByTimeAsync(10000)
  expect(target.refreshHealth).toHaveBeenCalledTimes(1)
})

it('reloads gateway-specific overview metrics when the gateway selection changes', async () => {
  vi.resetModules()
  api.names.mockResolvedValue({ items: ['gateway-a', 'gateway-b'], version: 5 })
  api.gatewayGet.mockResolvedValue({ gateway: { name: 'gateway-b' }, version: 5 })
  api.routeList.mockResolvedValue({ items: [{ name: 'route-b', route: {} }], version: 5 })
  api.pluginList.mockResolvedValue({ items: [], version: 5 })
  api.instances.mockResolvedValue({ items: ['instance-a'], version: 5 })
  api.health.mockResolvedValue({ health: { 'instance-a': true }, version: 5 })
  let page: OverviewPage | undefined
  vi.stubGlobal('Page', (options: OverviewPage) => { page = options })
  await import('../miniprogram/pages/overview/index')
  if (!page)
    throw new Error('overview page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ gatewayNames: ['gateway-a', 'gateway-b'], gatewayIndex: 0, gatewayName: 'gateway-a', loading: false })

  target.onGatewayChange({ detail: { value: '1' } })

  await vi.waitFor(() => expect(api.gatewayGet).toHaveBeenCalledWith('gateway-b'))
  expect(api.routeList).toHaveBeenCalledWith({ gateway: 'gateway-b' })
  await vi.waitFor(() => expect(target.data.routeCount).toBe(1))
  expect(target.data.gatewayName).toBe('gateway-b')
  const { getCurrentGateway } = await import('../miniprogram/lib/state')
  expect(getCurrentGateway()).toBe('gateway-b')
})

it('loads the selected gateway listener, gateway plugin count, and Redis URL for its summary', async () => {
  vi.resetModules()
  api.names.mockResolvedValue({ items: ['gateway-a'], version: 2 })
  api.gatewayGet.mockResolvedValue({ gateway: {
    listeners: [{ name: 'https', port: 8443, protocol: { type: 'https' } }],
    plugins: [{ code: 'auth' }, { code: 'ratelimit' }],
    parameters: { redis_url: 'redis://cache.internal:6379' },
  }, version: 2 })
  api.routeList.mockResolvedValue({ items: [], version: 2 })
  api.pluginList.mockResolvedValue({ items: [], version: 2 })
  api.instances.mockResolvedValue({ items: [], version: 2 })
  api.health.mockResolvedValue({ health: {}, version: 2 })
  let page: OverviewPage | undefined
  vi.stubGlobal('Page', (options: OverviewPage) => { page = options })
  await import('../miniprogram/pages/overview/index')
  if (!page)
    throw new Error('overview page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)

  await target.load()

  expect(target.data.gatewayListenerSummary).toBe('https:8443/https')
  expect(target.data.gatewayPluginCount).toBe(2)
  expect(target.data.gatewayRedisUrl).toBe('redis://cache.internal:6379')
})

it('replaces a stale current gateway with the first available gateway', async () => {
  vi.resetModules()
  api.names.mockResolvedValue({ items: ['gateway-a', 'gateway-b'], version: 8 })
  const state = await import('../miniprogram/lib/state')
  const { loadGatewaySelection } = await import('../miniprogram/lib/gateways')
  state.setCurrentGateway('deleted-gateway')

  await expect(loadGatewaySelection()).resolves.toEqual({ names: ['gateway-a', 'gateway-b'], current: 'gateway-a', version: 8 })
  expect(state.getCurrentGateway()).toBe('gateway-a')
})
