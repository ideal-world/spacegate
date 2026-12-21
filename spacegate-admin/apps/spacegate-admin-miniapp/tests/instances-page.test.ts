import { afterEach, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ reloadRoute: vi.fn(), reloadGateway: vi.fn(), reloadGlobal: vi.fn(), instances: vi.fn(), health: vi.fn() }))
vi.mock('../miniprogram/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../miniprogram/lib/api')>()
  return { ...actual, spacegate: { ...actual.spacegate, discovery: { ...actual.spacegate.discovery, reloadRoute: api.reloadRoute, reloadGateway: api.reloadGateway, reloadGlobal: api.reloadGlobal, instances: api.instances, health: api.health } } }
})
vi.mock('../miniprogram/lib/gateways', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../miniprogram/lib/gateways')>()
  return { ...actual, loadGatewaySelection: vi.fn().mockResolvedValue({ names: ['gateway-a'], current: 'gateway-a', version: 8 }) }
})

interface InstancesPage {
  data: Record<string, unknown>
  setData: (patch: Record<string, unknown>) => void
  onReloadRoute: (event: { currentTarget: { dataset: Record<string, unknown> } }) => Promise<void>
  onReloadGateway: (event: { currentTarget: { dataset: Record<string, unknown> } }) => Promise<void>
  onReloadGlobal: (event: { currentTarget: { dataset: Record<string, unknown> } }) => Promise<void>
  onCopyInstanceId: (event: { currentTarget: { dataset: Record<string, unknown> } }) => void
  load: () => Promise<void>
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
  vi.clearAllMocks()
})

it('reloads the selected route with its current gateway and version', async () => {
  vi.resetModules()
  let page: InstancesPage | undefined
  vi.stubGlobal('Page', (options: InstancesPage) => {
    page = options
  })
  api.reloadRoute.mockResolvedValue({ version: 9 })
  await import('../miniprogram/pages/instances/index')
  if (!page)
    throw new Error('instances page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ gateway: 'gateway-a', routeName: 'route-a', version: 8 })
  vi.spyOn(target, 'load').mockResolvedValue()

  await target.onReloadRoute({ currentTarget: { dataset: { name: 'instance-a' } } })

  expect(api.reloadRoute).toHaveBeenCalledWith({ instance: 'instance-a', gateway: 'gateway-a', route: 'route-a', version: 8 })
  expect(target.data.version).toBe(9)
})

it('reloads the selected gateway and global scope with the current version', async () => {
  vi.resetModules()
  let page: InstancesPage | undefined
  vi.stubGlobal('Page', (options: InstancesPage) => {
    page = options
  })
  api.reloadGateway.mockResolvedValue({ version: 9 })
  api.reloadGlobal.mockResolvedValue({ version: 10 })
  await import('../miniprogram/pages/instances/index')
  if (!page)
    throw new Error('instances page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ gateway: 'gateway-a', version: 8 })
  vi.spyOn(target, 'load').mockResolvedValue()
  let modal: { title: string, content: string, confirmText: string } | undefined
  vi.stubGlobal('wx', { showModal: (options: { title: string, content: string, confirmText: string, success: (result: { confirm: boolean }) => void }) => { modal = options; options.success({ confirm: true }) } })

  await target.onReloadGateway({ currentTarget: { dataset: { name: 'instance-a' } } })
  expect(api.reloadGateway).toHaveBeenCalledWith({ instance: 'instance-a', gateway: 'gateway-a', version: 8 })
  expect(target.data.version).toBe(9)
  await target.onReloadGlobal({ currentTarget: { dataset: { name: 'instance-a' } } })
  expect(modal).toMatchObject({ title: '确认全局重载', content: expect.stringContaining('instance-a'), confirmText: '继续' })
  expect(api.reloadGlobal).toHaveBeenCalledWith({ instance: 'instance-a', version: 9 })
  expect(target.data.version).toBe(10)
})

it('does not reload the global scope when confirmation is canceled', async () => {
  vi.resetModules()
  let page: InstancesPage | undefined
  vi.stubGlobal('Page', (options: InstancesPage) => {
    page = options
  })
  vi.stubGlobal('wx', { showModal: (options: { success: (result: { confirm: boolean }) => void }) => options.success({ confirm: false }) })
  await import('../miniprogram/pages/instances/index')
  if (!page)
    throw new Error('instances page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)

  await target.onReloadGlobal({ currentTarget: { dataset: { name: 'instance-a' } } })

  expect(api.reloadGlobal).not.toHaveBeenCalled()
})

it('copies the selected instance ID to the device clipboard', async () => {
  vi.resetModules()
  let page: InstancesPage | undefined
  vi.stubGlobal('Page', (options: InstancesPage) => {
    page = options
  })
  await import('../miniprogram/pages/instances/index')
  if (!page)
    throw new Error('instances page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ labels: { mini_instance_id_copied: 'Instance ID copied', mini_json_copy: 'Clipboard unavailable' } })
  const clipboard = vi.fn((options: { data: string, success: () => void }) => options.success())
  vi.stubGlobal('wx', { setClipboardData: clipboard, showToast: vi.fn() })

  target.onCopyInstanceId({ currentTarget: { dataset: { name: 'instance-a' } } })

  expect(clipboard).toHaveBeenCalledWith(expect.objectContaining({ data: 'instance-a' }))
})

it('keeps the instance list visible with unknown health when the health request fails', async () => {
  vi.resetModules()
  let page: InstancesPage | undefined
  vi.stubGlobal('Page', (options: InstancesPage) => {
    page = options
  })
  api.instances.mockResolvedValue({ items: ['instance-a'], version: 8 })
  api.health.mockRejectedValue(new Error('health unavailable'))
  await import('../miniprogram/pages/instances/index')
  if (!page)
    throw new Error('instances page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)

  await target.load()

  expect(target.data.instances).toMatchObject([{ name: 'instance-a', online: null, statusClass: 'chip-unknown' }])
})
