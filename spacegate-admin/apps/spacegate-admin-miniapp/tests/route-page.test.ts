import { afterEach, expect, it, vi } from 'vitest'
import { miniStableWasmBindingId } from '../miniprogram/lib/wasm-route-copy'
import { buildNativeSchemaFields } from '../miniprogram/lib/schema-form'

const api = vi.hoisted(() => ({ upsert: vi.fn(), rename: vi.fn(), list: vi.fn(), get: vi.fn(), selection: vi.fn(), pluginList: vi.fn(), pluginUpsert: vi.fn(), wasmSchema: vi.fn(), discoveryBackends: vi.fn() }))
vi.mock('../miniprogram/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../miniprogram/lib/api')>()
  return { ...actual, spacegate: { route: api, plugin: { list: api.pluginList, upsert: api.pluginUpsert, wasmSchema: api.wasmSchema }, discovery: { backends: api.discoveryBackends } } }
})
vi.mock('../miniprogram/lib/gateways', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../miniprogram/lib/gateways')>()
  return { ...actual, loadGatewaySelection: api.selection }
})

interface RoutePage {
  data: Record<string, unknown>
  setData: (patch: Record<string, unknown>) => void
  onSave: () => Promise<void>
  load: () => Promise<void>
  onRefresh: () => void
  refreshPluginInstanceContext: () => Promise<void>
  onStartCreate: () => Promise<void>
  onSelectRoute: (event: { currentTarget: { dataset: Record<string, unknown> } }) => Promise<void>
  onCopyRoute: (event: { currentTarget: { dataset: Record<string, unknown> } }) => Promise<void>
  onHostnamesInput: (event: { detail: { value: string } }) => void
  onPriorityInput: (event: { detail: { value: string } }) => void
  onHostnamesEnabledChange: (event: { detail: { value: boolean } }) => void
  onRouteJsonInput: (event: { detail: { value: string } }) => void
  onRouteTypeChange: (event: { detail: { value: string } }) => Promise<void>
  onAddRule: () => void
  onRemoveRule: (event: { currentTarget: { dataset: Record<string, unknown> } }) => void
  onRuleMatchAllChange: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: boolean } }) => void
  onPathKindChange: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onMatchPathInput: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onMatchMethodsChange: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string[] } }) => void
  onRuleTimeoutInput: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onRuleTimeoutModeChange: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onRuleBalanceChange: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onRulePluginsBlur: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onBackendKindChange: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onBackendInput: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onBackendPluginsBlur: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onRemoveBackend: (event: { currentTarget: { dataset: Record<string, unknown> } }) => void
  onMcpTransportChange: (event: { detail: { value: string } }) => void
  onMcpInput: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onMcpTimeoutModeChange: (event: { detail: { value: string } }) => void
  onMcpSessionAffinityChange: (event: { detail: { value: string } }) => void
  onDiscoverBackend: (event: { currentTarget: { dataset: Record<string, unknown> } }) => Promise<void>
  onSelectDiscoveredBackend: (event: { currentTarget: { dataset: Record<string, unknown> } }) => void
  onApplyDiscoveredBackend: () => void
  onApplyRouteTemplate: (event: { currentTarget: { dataset: Record<string, unknown> } }) => Promise<void>
  onCopyRouteJson: () => void | Promise<void>
  onPasteRouteJson: () => void
  onRoutePluginAdd: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onEditPluginInstance: (event: { currentTarget: { dataset: Record<string, unknown> } }) => void
  onRoutePluginPriorityInput: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onRoutePluginMove: (event: { currentTarget: { dataset: Record<string, unknown> } }) => void
  onRoutePluginRemove: (event: { currentTarget: { dataset: Record<string, unknown> } }) => void
  onAddRouteWasm: (event: { currentTarget: { dataset: Record<string, unknown> } }) => Promise<void>
  onSaveWasmBinding: () => Promise<void>
  onEditRouteWasm: (event: { currentTarget: { dataset: Record<string, unknown> } }) => Promise<void>
  onWasmBindingFieldInput: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onWasmBindingJsonInput: (event: { detail: { value: string } }) => void
  onWasmBindingModeChange: (event: { detail: { value: string } }) => void
  onWasmBindingArrayAdd: (event: { currentTarget: { dataset: Record<string, unknown> } }) => void
  onWasmBindingArrayRemove: (event: { currentTarget: { dataset: Record<string, unknown> } }) => void
  closeWasmBinding: () => Promise<void>
  onAddHeader: (event: { currentTarget: { dataset: Record<string, unknown> } }) => void
  onHeaderKindChange: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onHeaderInput: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onAddQuery: (event: { currentTarget: { dataset: Record<string, unknown> } }) => void
  onQueryKindChange: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  onQueryInput: (event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string } }) => void
  syncRouteBasics: (route: unknown) => void
}

it('ignores a stale route-list response after the selected gateway changes', async () => {
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  let resolveOldList!: (value: { version: number, items: Array<{ name: string, route: Record<string, unknown> }> }) => void
  const oldList = new Promise<{ version: number, items: Array<{ name: string, route: Record<string, unknown> }> }>((resolve) => { resolveOldList = resolve })
  api.selection.mockResolvedValue({ names: ['old', 'new'], current: 'new', version: 1 })
  api.list.mockImplementation(({ gateway }: { gateway: string }) => gateway === 'old'
    ? oldList
    : Promise.resolve({ version: 2, items: [{ name: 'new-route', route: {} }] }))
  api.pluginList.mockResolvedValue({ version: 2, items: [] })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ gateway: 'old', draftInitialized: true, draftInitial: 'unchanged', searchQuery: '' })

  const oldLoad = target.load()
  await vi.waitFor(() => expect(api.list).toHaveBeenCalledWith({ gateway: 'old' }))
  target.setData({ gateway: 'new' })
  await target.load()
  resolveOldList({ version: 1, items: [{ name: 'old-route', route: {} }] })
  await oldLoad

  expect(target.data.gateway).toBe('new')
  expect((target.data.routeRows as Array<{ name: string }>).map(row => row.name)).toEqual(['new-route'])
})

it('refreshes the route list for the selected gateway', async () => {
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  api.selection.mockResolvedValue({ current: 'gateway-b', names: ['gateway-a', 'gateway-b'], version: 8 })
  api.list.mockResolvedValue({ version: 8, items: [{ name: 'latest-route', route: { hostnames: ['latest.example.com'], rules: [] } }] })
  api.pluginList.mockResolvedValue({ version: 8, items: [] })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)

  target.onRefresh()

  await vi.waitFor(() => expect(api.list).toHaveBeenCalledWith({ gateway: 'gateway-b' }))
  await vi.waitFor(() => expect(target.data.routeRows).toMatchObject([{
    name: 'latest-route',
    type: 'HTTP',
    hostnames: 'latest.example.com',
    match: '*',
    backend: '—',
    priority: '—',
    pluginCount: '0',
    searchText: expect.stringContaining('latest.example.com'),
  }]))
})

it('refreshes the selected gateway route list before opening a create draft', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  api.selection.mockResolvedValue({ current: 'gw', names: ['gw'], version: 7 })
  api.list.mockResolvedValue({ version: 8, items: [{ name: 'existing', route: { rules: [] } }] })
  api.pluginList.mockResolvedValue({ version: 8, items: [] })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ gateway: 'gw', routeRows: [], visibleRouteRows: [], version: 7, draftInitialized: false, draftInitial: '' })

  await target.onStartCreate()

  expect(api.list).toHaveBeenCalledWith({ gateway: 'gw' })
  expect((target.data.routeRows as Array<{ name: string }>).map(row => row.name)).toEqual(['existing'])
  expect(target.data.version).toBe(8)
  expect(target.data.draftVersion).toBe(8)
  expect(target.data.createMode).toBe(true)
})

it('refreshes the route list before opening a copied route draft', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  api.selection.mockResolvedValue({ current: 'gw', names: ['gw'], version: 7 })
  api.list.mockResolvedValue({ version: 8, items: [{ name: 'source', route: { rules: [] } }] })
  api.pluginList.mockResolvedValue({ version: 8, items: [] })
  api.get.mockResolvedValue({ version: 8, route: { route_name: 'source', rules: [], plugins: [] } })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ gateway: 'gw', routeRows: [{ name: 'source', preview: '', searchText: '' }], visibleRouteRows: [{ name: 'source', preview: '', searchText: '' }], version: 7, draftInitialized: false, draftInitial: '' })

  await target.onCopyRoute({ currentTarget: { dataset: { index: 0 } } })

  expect(api.list).toHaveBeenCalledWith({ gateway: 'gw' })
  expect(api.get).toHaveBeenCalledWith('gw', 'source')
  expect(target.data.routeName).toBe('source-copy')
  expect(target.data.draftVersion).toBe(8)
})

it('keeps the current editor closed when refreshing routes before create fails', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  api.selection.mockResolvedValue({ current: 'gw', names: ['gw'], version: 7 })
  api.list.mockRejectedValue(new Error('route list unavailable'))
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ gateway: 'gw', editingName: 'existing', routeName: 'existing', createMode: false, draftInitialized: false, draftInitial: '' })

  await target.onStartCreate()

  expect(target.data.editingName).toBe('existing')
  expect(target.data.routeName).toBe('existing')
  expect(target.data.createMode).toBe(false)
  expect(target.data.error).toBeTruthy()
})

it('does not copy a route that disappeared during the route-list refresh', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  api.selection.mockResolvedValue({ current: 'gw', names: ['gw'], version: 7 })
  api.list.mockResolvedValue({ version: 8, items: [] })
  api.pluginList.mockResolvedValue({ version: 8, items: [] })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ gateway: 'gw', routeRows: [{ name: 'source', preview: '', searchText: '' }], visibleRouteRows: [{ name: 'source', preview: '', searchText: '' }], draftInitialized: false, draftInitial: '' })

  await target.onCopyRoute({ currentTarget: { dataset: { index: 0 } } })

  expect(api.get).not.toHaveBeenCalled()
  expect(target.data.copySourceName).toBe('')
})

it('selects the route shown at the filtered list index', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  api.get.mockResolvedValue({ version: 8, route: { route_name: 'target', rules: [], plugins: [] } })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({
    gateway: 'gw',
    routeRows: [{ name: 'first', preview: '', searchText: '' }, { name: 'target', preview: '', searchText: '' }],
    visibleRouteRows: [{ name: 'target', preview: '', searchText: '' }],
    searchQuery: 'target',
    draftInitialized: false,
    draftInitial: '',
  })

  await target.onSelectRoute({ currentTarget: { dataset: { index: 0 } } })

  expect(api.get).toHaveBeenCalledWith('gw', 'target')
  expect(target.data.editingName).toBe('target')
})

it('copies the route shown at the filtered list index', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  api.selection.mockResolvedValue({ current: 'gw', names: ['gw'], version: 8 })
  api.list.mockResolvedValue({ version: 8, items: [
    { name: 'first', route: { route_name: 'first', rules: [], plugins: [] } },
    { name: 'target', route: { route_name: 'target', rules: [], plugins: [] } },
  ] })
  api.pluginList.mockResolvedValue({ version: 8, items: [] })
  api.get.mockResolvedValue({ version: 8, route: { route_name: 'target', rules: [], plugins: [] } })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({
    gateway: 'gw',
    routeRows: [{ name: 'first', preview: '', searchText: '' }, { name: 'target', preview: '', searchText: '' }],
    visibleRouteRows: [{ name: 'target', preview: '', searchText: '' }],
    searchQuery: 'target',
    draftInitialized: false,
    draftInitial: '',
  })

  await target.onCopyRoute({ currentTarget: { dataset: { index: 0 } } })

  expect(api.get).toHaveBeenCalledWith('gw', 'target')
  expect(target.data.copySourceName).toBe('target')
})

it('does not select a route while its gateway list is loading', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({
    gateway: 'new-gateway',
    loading: true,
    routeRows: [{ name: 'old-route', preview: '', searchText: '' }],
    visibleRouteRows: [{ name: 'old-route', preview: '', searchText: '' }],
    draftInitialized: false,
  })

  await target.onSelectRoute({ currentTarget: { dataset: { index: 0 } } })

  expect(api.get).not.toHaveBeenCalled()
})

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

it('opens the shared plugin instance editor from a nested route binding', async () => {
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  const navigateTo = vi.fn()
  vi.stubGlobal('wx', { navigateTo })
  target.setData({ routeJson: JSON.stringify({ rules: [{ plugins: [{ code: 'auth', kind: 'named', name: 'shared', priority: 2 }], backends: [] }] }), labels: { mini_label_json: 'JSON' } })

  target.onEditPluginInstance({ currentTarget: { dataset: { scope: 'rule', ruleIndex: '0', backendIndex: '-1', bindingIndex: '0' } } })

  expect(decodeURIComponent(navigateTo.mock.calls[0][0].url)).toContain('pluginId={"code":"auth","kind":"named","name":"shared"')
})

it('refreshes route version and plugin inventory after a shared instance edit without discarding the route draft', async () => {
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  api.list.mockResolvedValue({ version: 16, items: [] })
  api.pluginList.mockResolvedValue({ version: 16, items: [{ id: { code: 'auth', kind: 'named', name: 'shared' }, spec: {} }] })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  const draft = JSON.stringify({ rules: [{ plugins: [{ code: 'auth', kind: 'named', name: 'shared', priority: 7 }], backends: [] }] })
  target.setData({ gateway: 'gw', routeJson: draft, labels: { mini_label_json: 'JSON' } })

  await target.refreshPluginInstanceContext()

  expect(target.data.version).toBe(16)
  expect(target.data.draftVersion).toBe(16)
  expect(target.data.routeJson).toBe(draft)
  expect(target.data.routePluginInventoryLoaded).toBe(true)
})

it('ignores a stale plugin-context refresh after switching gateways', async () => {
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  let resolveOldList!: (value: { version: number, items: Array<{ name: string, route: Record<string, unknown> }> }) => void
  const oldList = new Promise<{ version: number, items: Array<{ name: string, route: Record<string, unknown> }> }>((resolve) => { resolveOldList = resolve })
  api.selection.mockResolvedValue({ names: ['old', 'new'], current: 'new', version: 22 })
  api.list.mockImplementation(({ gateway }: { gateway: string }) => gateway === 'old'
    ? oldList
    : Promise.resolve({ version: 22, items: [{ name: 'new-route', route: {} }] }))
  api.pluginList.mockResolvedValue({ version: 22, items: [] })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ gateway: 'old', draftInitialized: true, draftInitial: 'unchanged', routeJson: '{"rules":[]}' })

  const oldRefresh = target.refreshPluginInstanceContext()
  await vi.waitFor(() => expect(api.list).toHaveBeenCalledWith({ gateway: 'old' }))
  target.setData({ gateway: 'new' })
  await target.load()
  resolveOldList({ version: 11, items: [{ name: 'old-route', route: {} }] })
  await oldRefresh

  expect(target.data.gateway).toBe('new')
  expect(target.data.version).toBe(22)
  expect((target.data.routeRows as Array<{ name: string }>).map(row => row.name)).toEqual(['new-route'])
})

it('renames an edited route with its draft version after a newer list read', async () => {
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, { gateway: 'gw', routeName: 'renamed', editingName: 'original', createMode: false, routeJson: '{"rules":[]}', pluginsJson: '', version: 9, draftVersion: 7 })
  api.rename.mockResolvedValue({ version: 8 })
  vi.spyOn(target, 'load').mockResolvedValue()
  await target.onSave()
  expect(api.rename).toHaveBeenCalledWith(expect.objectContaining({ gateway: 'gw', route: 'original', newName: 'renamed', version: 7 }))
  expect(api.upsert).not.toHaveBeenCalled()
  Object.assign(target.data, { routeName: 'newer', editingName: 'renamed', createMode: false })
  api.rename.mockRejectedValueOnce(new Error('possible partial failure'))
  await target.onSave()
  expect(target.data.renameNeedsReload).toBe(true)
  const attempts = api.rename.mock.calls.length
  await target.onSave()
  expect(api.rename).toHaveBeenCalledTimes(attempts)
  Object.assign(target.data, { renameNeedsReload: false, draftVersion: 8, routeJson: '{"rules":[],"plugins":[{"code":"wasm","kind":"named","name":"bound"}]}' })
  api.pluginList.mockResolvedValue({ version: 8, items: [
    { code: 'wasm', kind: 'named', name: 'demo', spec: { image_url: 'img' } },
    { code: 'wasm', kind: 'named', name: 'bound', spec: { binding_scope: 'route', binding_owner: 'renamed-route', binding_base_plugin: 'demo', binding_config_mode: 'json', plugin_config: { limit: 7 } } },
  ] })
  api.pluginUpsert.mockResolvedValue({ version: 9 })
  api.rename.mockResolvedValue({ version: 10 })
  await target.onSave()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ version: 8, create: true }))
  expect(api.rename).toHaveBeenCalledTimes(attempts + 1)
  expect(api.rename).toHaveBeenLastCalledWith(expect.objectContaining({ route: 'renamed', newName: 'newer', version: 9 }))
  expect(JSON.parse(target.data.routeJson as string).route_name).toBe('newer')
  expect(JSON.parse(target.data.routeJson as string).plugins[0].name).not.toBe('bound')
  Object.assign(target.data, { routeJson: '{"edited":true}', draftInitial: 'previous', draftInitialized: true })
  vi.stubGlobal('wx', { showModal: (options: { success: (result: { confirm: boolean }) => void }) => options.success({ confirm: false }) })
  await target.onStartCreate()
  expect(target.data.routeJson).toBe('{"edited":true}')
  vi.mocked(target.load).mockRestore()
  api.selection.mockResolvedValue({ current: 'other-gateway', names: ['gw', 'other-gateway'], version: 9 })
  api.list.mockResolvedValue({ items: [], version: 9 })
  await target.load()
  expect(api.list).toHaveBeenCalledWith({ gateway: 'gw' })
  expect(target.data.gateway).toBe('gw')
  expect(target.data.routeJson).toBe('{"edited":true}')
})


it('blocks creating a route whose name is already in the loaded gateway list', async () => {
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    gateway: 'gw', routeName: 'existing', createMode: true, routeRows: [{ name: 'existing' }],
    routeJson: JSON.stringify({ route_name: 'existing', plugins: [], rules: [] }), pluginsJson: '',
  })

  await target.onSave()

  expect(target.data.error).toBeTruthy()
  expect(api.upsert).not.toHaveBeenCalled()
})

it('copies a route into a new draft and saves it without mutating the source', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  api.get.mockResolvedValue({ version: 5, route: { route_name: 'source', hostnames: ['api.example.com'], rules: [], plugins: [] } })
  api.upsert.mockResolvedValue({ version: 6 })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, { gateway: 'gw', routeRows: [{ name: 'source', preview: '' }], visibleRouteRows: [{ name: 'source', preview: '' }], draftInitialized: false })
  vi.spyOn(target, 'load').mockResolvedValue()
  await target.onCopyRoute({ currentTarget: { dataset: { index: 0 } } })
  expect(target.data.createMode).toBe(true)
  expect(target.data.editingName).toBe('')
  expect(target.data.routeName).toBe('source-copy')
  expect(JSON.parse(target.data.routeJson as string)).toMatchObject({ route_name: 'source-copy', hostnames: ['api.example.com'] })
  await target.onSave()
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({ gateway: 'gw', route: 'source-copy', create: true, version: 5 }))
  expect(api.rename).not.toHaveBeenCalled()
})

it('gives copied routes an independent Wasm binding before writing the route', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  api.get.mockResolvedValue({ version: 5, route: { route_name: 'source', plugins: [{ code: 'wasm', kind: 'named', name: 'source-binding', priority: 2 }] } })
  api.pluginList.mockResolvedValue({ version: 5, items: [
    { code: 'wasm', kind: 'named', name: 'demo', spec: { image_url: 'oci://example/demo' } },
    { code: 'wasm', kind: 'named', name: 'source-binding', spec: { binding_scope: 'route', binding_owner: 'source-route', binding_base_plugin: 'demo', binding_config_mode: 'json', plugin_config: { limit: 7 } } },
  ] })
  api.pluginUpsert.mockResolvedValue({ version: 6 })
  api.upsert.mockResolvedValue({ version: 7 })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, { gateway: 'gw', routeRows: [{ name: 'source', preview: '' }], visibleRouteRows: [{ name: 'source', preview: '' }], draftInitialized: false })
  vi.spyOn(target, 'load').mockResolvedValue()
  await target.onCopyRoute({ currentTarget: { dataset: { index: 0 } } })
  await target.onSave()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ create: true, version: 5 }))
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({
    route: 'source-copy', version: 6, create: true,
    config: expect.objectContaining({ plugins: [expect.objectContaining({ code: 'wasm', name: expect.not.stringMatching(/^source-binding$/) })] }),
  }))
  expect(JSON.parse(target.data.routeJson as string).plugins[0].name).not.toBe('source-binding')
})

it('edits native route hostnames and priority while preserving MCP and unknown fields', async () => {
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  api.upsert.mockResolvedValue({ version: 8 })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    gateway: 'gw', routeName: 'mcp-route', createMode: true, copySourceName: '',
    draftVersion: 7, routeJson: JSON.stringify({ kind: 'MCPRoute', path: '/tools', priority: 2, hostnames: ['old.example'], backends: [{ host: { kind: 'Host', host: '127.0.0.1' }, port: 80 }], keep: { x: true } }),
    pluginsJson: '', labels: { mini_label_json: 'JSON', mini_required: 'Required' },
  })
  target.onHostnamesInput({ detail: { value: 'tools.example\nadmin.example' } })
  target.onPriorityInput({ detail: { value: '9' } })
  await target.onSave()
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({
    route: 'mcp-route', version: 7,
    config: expect.objectContaining({ kind: 'MCPRoute', path: '/tools', hostnames: ['tools.example', 'admin.example'], priority: 9, keep: { x: true } }),
  }))
})

it('edits backend kinds and fields plus independent rule and backend plugin chains', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  api.upsert.mockResolvedValue({ version: 9 })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, { gateway: 'gw', routeName: 'http-route', createMode: true, draftVersion: 8, routeJson: JSON.stringify({
    route_name: 'http-route', rules: [{ matches: null, plugins: [], backends: [{ host: { kind: 'Host', host: 'api.local' }, port: 8080, weight: 1, plugins: [] }] }],
  }), pluginsJson: '', labels: { mini_label_json: 'JSON', mini_label_plugins: 'Plugins', mini_required: 'Required' } })
  vi.spyOn(target, 'load').mockResolvedValue()
  const backendEvent = (field: string, value: string) => ({ currentTarget: { dataset: { ruleIndex: '0', backendIndex: '0', field } }, detail: { value } })
  target.onBackendKindChange({ currentTarget: { dataset: { ruleIndex: '0', backendIndex: '0' } }, detail: { value: '1' } })
  target.onBackendInput(backendEvent('port', '9090'))
  target.onBackendInput(backendEvent('weight', '3'))
  target.onBackendPluginsBlur(backendEvent('ignored', '[{"code":"wasm","name":"backend-chain"}]'))
  target.onRulePluginsBlur({ currentTarget: { dataset: { index: '0' } }, detail: { value: '[{"code":"cors","priority":4}]' } })
  await target.onSave()
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({ config: expect.objectContaining({ rules: [expect.objectContaining({
    plugins: [{ code: 'cors', priority: 4 }], backends: [expect.objectContaining({ host: { kind: 'K8sService', name: 'service-name', namespace: 'default' }, port: 9090, weight: 3, plugins: [{ code: 'wasm', name: 'backend-chain' }] })],
  })] }) }))
})

it('edits MCP transport and preserves the required backend', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  api.upsert.mockResolvedValue({ version: 4 })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, { gateway: 'gw', routeName: 'mcp-route', createMode: true, draftVersion: 3, routeJson: JSON.stringify({
    kind: 'MCPRoute', transport: 'streamable_http', path: '/mcp', timeout_mode: 'disabled', session_affinity: 'mcp_session',
    backends: [{ host: { kind: 'Host', host: '127.0.0.1' }, port: 80, plugins: [] }],
  }), pluginsJson: '', labels: { mini_label_json: 'JSON', mini_label_plugins: 'Plugins', mini_required: 'Required', route_mcp_backend_min_hint: 'MCP needs one backend' } })
  vi.spyOn(target, 'load').mockResolvedValue()
  target.onRemoveBackend({ currentTarget: { dataset: { ruleIndex: '-1', backendIndex: '0' } } })
  expect(target.data.error).toBe('MCP needs one backend')
  target.onMcpTransportChange({ detail: { value: '1' } })
  target.onMcpInput({ currentTarget: { dataset: { field: 'sse_path' } }, detail: { value: '/events' } })
  target.onMcpTimeoutModeChange({ detail: { value: '1' } })
  target.onMcpSessionAffinityChange({ detail: { value: '1' } })
  await target.onSave()
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({ config: expect.objectContaining({
    transport: 'legacy_sse', legacy_sse: { sse_path: '/events', message_path: '/message' }, timeout_mode: 'request', session_affinity: 'none', backends: [expect.any(Object)],
  }) }))
})

it('selects a discovered backend and retains the current host when discovery fails', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  api.discoveryBackends.mockResolvedValue({ version: 2, items: [
    { kind: 'Host', host: 'discovered.local' }, { kind: 'K8sService', name: 'api', namespace: 'team-a' }, { kind: 'Other', value: 'skip' },
  ] })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  const config = { rules: [{ backends: [{ host: { kind: 'Host', host: 'original.local' }, port: 8090 }] }] }
  Object.assign(target.data, { routeJson: JSON.stringify(config), routeName: 'route', gateway: 'gw', draftVersion: 1, labels: { mini_label_json: 'JSON', route_backend_discovery_failed: 'Discovery failed' } })
  await target.onDiscoverBackend({ currentTarget: { dataset: { ruleIndex: '0', backendIndex: '0' } } })
  expect(target.data.backendDiscoveryRows).toHaveLength(2)
  target.onSelectDiscoveredBackend({ currentTarget: { dataset: { index: '1' } } })
  target.onApplyDiscoveredBackend()
  expect(JSON.parse(target.data.routeJson as string).rules[0].backends[0]).toMatchObject({ host: { kind: 'K8sService', name: 'api', namespace: 'team-a' }, port: 8090 })
  api.discoveryBackends.mockRejectedValueOnce(new Error('offline'))
  await target.onDiscoverBackend({ currentTarget: { dataset: { ruleIndex: '0', backendIndex: '0' } } })
  expect(target.data.backendDiscoveryError).toBe('Discovery failed')
  expect(JSON.parse(target.data.routeJson as string).rules[0].backends[0].host).toEqual({ kind: 'K8sService', name: 'api', namespace: 'team-a' })
})

it('applies a confirmed route template while preserving the route name', async () => {
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  vi.stubGlobal('wx', { showModal: (options: { success: (result: { confirm: boolean }) => void }) => options.success({ confirm: true }) })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, { routeName: 'my-api', routeJson: JSON.stringify({ kind: 'MCPRoute', keep: 'draft' }), labels: { mini_label_json: 'JSON' } })
  await target.onApplyRouteTemplate({ currentTarget: { dataset: { template: 'api' } } })
  expect(target.data.routeName).toBe('my-api')
  expect(JSON.parse(target.data.routeJson as string)).toMatchObject({ route_name: 'my-api', priority: 100, rules: [{ matches: [{ path: { kind: 'Prefix', value: '/api/', replace: '/' } }], backends: [{ host: { kind: 'Host', host: '127.0.0.1' }, port: 8080 }] }] })
})

it('rejects an invalid backend port before writing and supports route JSON clipboard import/export', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let clipboard = ''
  vi.stubGlobal('wx', {
    setClipboardData: (options: { data: string, success?: () => void }) => { clipboard = options.data; options.success?.() },
    getClipboardData: (options: { success: (result: { data: string }) => void }) => options.success({ data: '{"route_name":"pasted","rules":[]}' }),
    showModal: (options: { success: (result: { confirm: boolean }) => void }) => options.success({ confirm: true }),
    showToast: vi.fn(),
  })
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    gateway: 'gw', routeName: 'bad-port', createMode: true, draftVersion: 2,
    routeJson: JSON.stringify({ rules: [{ backends: [{ host: { kind: 'Host', host: 'api.local' }, port: 65536 }] }] }),
    labels: { mini_label_json: 'JSON', mini_route_backend_invalid: 'Invalid backend' },
  })
  await target.onSave()
  expect(api.upsert).not.toHaveBeenCalled()
  expect(target.data.error).toBe('Invalid backend')
  target.setData({ routeJson: '{"route_name":"copied","rules":[]}' })
  await target.onCopyRouteJson()
  expect(JSON.parse(clipboard)).toMatchObject({ route_name: 'copied' })
  target.onPasteRouteJson()
  expect(JSON.parse(target.data.routeJson as string)).toEqual({ route_name: 'pasted', rules: [] })
})

it('warns before copying route JSON and respects cancel', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let clipboard = ''
  const decisions = [false, true]
  const modalCalls: Array<{ title: string, content: string }> = []
  const showModal = vi.fn((options: { title: string, content: string, success: (result: { confirm: boolean, cancel: boolean }) => void }) => {
    modalCalls.push({ title: options.title, content: options.content })
    options.success({ confirm: decisions.shift() ?? false, cancel: true })
  })
  const setClipboardData = vi.fn((options: { data: string, success?: () => void }) => { clipboard = options.data; options.success?.() })
  vi.stubGlobal('wx', { showModal, setClipboardData, showToast: vi.fn() })
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ routeJson: JSON.stringify({ route_name: 'secure', rules: [] }), labels: { mini_label_json: 'JSON' } })

  await target.onCopyRouteJson()
  expect(setClipboardData).not.toHaveBeenCalled()
  await target.onCopyRouteJson()

  expect(modalCalls).toHaveLength(2)
  expect(modalCalls[0]?.content).toMatch(/credentials|凭据|認証情報/i)
  expect(JSON.parse(clipboard)).toMatchObject({ route_name: 'secure' })
})

it('adds and orders a rule plugin without changing route or backend plugin chains', async () => {
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    routeJson: JSON.stringify({ plugins: [{ code: 'route-auth', kind: 'named', name: 'route', priority: 2 }], rules: [{ plugins: [{ code: 'rate', kind: 'named', name: 'old', priority: 1 }], backends: [{ plugins: [{ code: 'retry', kind: 'named', name: 'backend', priority: 3 }] }] }] }),
    routePluginOptions: [{ label: 'cors · route-cors', valueJson: '{"code":"cors","kind":"named","name":"route-cors","priority":0}' }],
    labels: { mini_label_json: 'JSON', mini_invalid_priority: 'Invalid priority' },
  })
  const base = { ruleIndex: '0' }
  target.onRoutePluginAdd({ currentTarget: { dataset: { ...base, scope: 'rule' } }, detail: { value: '0' } })
  target.onRoutePluginPriorityInput({ currentTarget: { dataset: { ...base, scope: 'rule', bindingIndex: '1' } }, detail: { value: '8' } })
  target.onRoutePluginMove({ currentTarget: { dataset: { ...base, scope: 'rule', bindingIndex: '1', delta: '-1' } } })
  const config = JSON.parse(target.data.routeJson as string)
  expect(config.plugins).toEqual([{ code: 'route-auth', kind: 'named', name: 'route', priority: 2 }])
  expect(config.rules[0].plugins).toEqual([{ code: 'cors', kind: 'named', name: 'route-cors', priority: 8 }, { code: 'rate', kind: 'named', name: 'old', priority: 1 }])
  expect(config.rules[0].backends[0].plugins).toEqual([{ code: 'retry', kind: 'named', name: 'backend', priority: 3 }])
  target.onRoutePluginRemove({ currentTarget: { dataset: { ...base, scope: 'rule', bindingIndex: '1' } } })
  expect(JSON.parse(target.data.routeJson as string).rules[0].plugins).toEqual([{ code: 'cors', kind: 'named', name: 'route-cors', priority: 8 }])
})

it('adds, prioritizes, orders, and removes a plugin on only the selected backend chain', async () => {
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => {
    page = options
  })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    routeJson: JSON.stringify({ plugins: [{ code: 'route-auth', kind: 'named', name: 'route', priority: 2 }], rules: [{ plugins: [{ code: 'rate', kind: 'named', name: 'rule', priority: 1 }], backends: [{ plugins: [{ code: 'retry', kind: 'named', name: 'backend', priority: 3 }] }] }] }),
    routePluginOptions: [{ label: 'cors · backend-cors', valueJson: '{"code":"cors","kind":"named","name":"backend-cors","priority":0}' }],
    labels: { mini_label_json: 'JSON', mini_invalid_priority: 'Invalid priority' },
  })
  const targetBackend = { ruleIndex: '0', backendIndex: '0', scope: 'backend' }
  target.onRoutePluginAdd({ currentTarget: { dataset: targetBackend }, detail: { value: '0' } })
  target.onRoutePluginPriorityInput({ currentTarget: { dataset: { ...targetBackend, bindingIndex: '1' } }, detail: { value: '8' } })
  target.onRoutePluginMove({ currentTarget: { dataset: { ...targetBackend, bindingIndex: '1', delta: '-1' } } })
  let config = JSON.parse(target.data.routeJson as string)
  expect(config.plugins).toEqual([{ code: 'route-auth', kind: 'named', name: 'route', priority: 2 }])
  expect(config.rules[0].plugins).toEqual([{ code: 'rate', kind: 'named', name: 'rule', priority: 1 }])
  expect(config.rules[0].backends[0].plugins).toEqual([
    { code: 'cors', kind: 'named', name: 'backend-cors', priority: 8 },
    { code: 'retry', kind: 'named', name: 'backend', priority: 3 },
  ])
  target.onRoutePluginRemove({ currentTarget: { dataset: { ...targetBackend, bindingIndex: '0' } } })
  config = JSON.parse(target.data.routeJson as string)
  expect(config.rules[0].backends[0].plugins).toEqual([{ code: 'retry', kind: 'named', name: 'backend', priority: 3 }])
})

it('keeps rule and backend plugin operations isolated across multiple rules and backends', async () => {
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)

  const first = { code: 'cors', kind: 'named', name: 'cors-a', priority: 1 }
  const second = { code: 'rate', kind: 'named', name: 'rate-a', priority: 2 }
  const backend = (host: string, plugins: unknown[]) => ({ host: { kind: 'Host', host }, port: 8080, plugins })
  target.setData({
    routeJson: JSON.stringify({
      route_name: 'multi-scope',
      plugins: [{ code: 'route-auth', kind: 'named', name: 'route', priority: 3 }],
      rules: [
        { plugins: [first, second], backends: [backend('r0b0.local', [first, second]), backend('r0b1.local', [])] },
        { plugins: [], backends: [backend('r1b0.local', [first, second]), backend('r1b1.local', [])] },
      ],
    }),
    routePluginOptions: [
      { label: 'cors · cors-a', valueJson: JSON.stringify(first) },
      { label: 'rate · rate-a', valueJson: JSON.stringify(second) },
    ],
    labels: { mini_label_json: 'JSON', mini_invalid_priority: 'Invalid priority' },
  })

  const editChain = (scope: 'rule' | 'backend', ruleIndex: number, backendIndex: number, priority: number, isEmpty: boolean) => {
    const dataset = { scope, ruleIndex: String(ruleIndex), backendIndex: String(backendIndex) }
    if (isEmpty) {
      target.onRoutePluginAdd({ currentTarget: { dataset }, detail: { value: '0' } })
      target.onRoutePluginAdd({ currentTarget: { dataset }, detail: { value: '1' } })
    }
    target.onRoutePluginPriorityInput({ currentTarget: { dataset: { ...dataset, bindingIndex: '0' } }, detail: { value: String(priority) } })
    target.onRoutePluginMove({ currentTarget: { dataset: { ...dataset, bindingIndex: '1', delta: '-1' } } })
    target.onRoutePluginRemove({ currentTarget: { dataset: { ...dataset, bindingIndex: '0' } } })
  }

  editChain('rule', 0, -1, 10, false)
  editChain('rule', 1, -1, 20, true)
  editChain('backend', 0, 0, 30, false)
  editChain('backend', 0, 1, 40, true)
  editChain('backend', 1, 0, 50, false)
  editChain('backend', 1, 1, 60, true)

  const config = JSON.parse(target.data.routeJson as string)
  expect(config.plugins).toEqual([{ code: 'route-auth', kind: 'named', name: 'route', priority: 3 }])
  expect(config.rules.map((rule: Record<string, unknown>) => rule.plugins)).toEqual([
    [{ code: 'cors', kind: 'named', name: 'cors-a', priority: 10 }],
    [{ code: 'cors', kind: 'named', name: 'cors-a', priority: 20 }],
  ])
  expect(config.rules.map((rule: Record<string, unknown>) => (rule.backends as Record<string, unknown>[]).map(item => item.plugins))).toEqual([
    [
      [{ code: 'cors', kind: 'named', name: 'cors-a', priority: 30 }],
      [{ code: 'cors', kind: 'named', name: 'cors-a', priority: 40 }],
    ],
    [
      [{ code: 'cors', kind: 'named', name: 'cors-a', priority: 50 }],
      [{ code: 'cors', kind: 'named', name: 'cors-a', priority: 60 }],
    ],
  ])
})

it('creates a resource-scoped Wasm binding from schema defaults and appends its reference to the selected chain', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  const definition = { id: { code: 'wasm', kind: 'named', name: 'auth' }, display_name: 'Auth definition', spec: { image_url: 'oci://registry/auth', default_config: { limit: 1 } } }
  api.pluginList.mockResolvedValue({ version: 4, items: [definition] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: { limit: { type: 'integer', default: 7 }, mode: { type: 'string', enum: ['safe', 'strict'], default: 'safe' } }, required: ['limit'] } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    routeName: 'api', routeTypeIndex: 0, draftVersion: 4, version: 4,
    routeJson: JSON.stringify({ route_name: 'api', plugins: [], rules: [{ plugins: [], backends: [] }] }),
    routePluginItems: [definition],
    routeWasmDefinitionOptions: [{ label: 'wasm · auth', identity: 'wasm:named:auth:', valueJson: JSON.stringify(definition.id) }],
    labels: { mini_label_json: 'JSON', mini_required: 'Required', route_wasm_binding_empty: 'No Wasm definitions', route_wasm_binding_write_uncertain: 'Version uncertain', route_wasm_binding_invalid: 'Invalid config' },
  })
  await target.onAddRouteWasm({ currentTarget: { dataset: { scope: 'rule', ruleIndex: '0' } } })
  expect(target.data.wasmBindingOpen).toBe(true)
  expect(target.data.wasmBindingMode).toBe('default')
  target.onWasmBindingModeChange({ detail: { value: '1' } })
  expect((target.data.wasmBindingFields as Array<Record<string, unknown>>)[0]).toMatchObject({ label: 'Limit', text: '1', required: true })
  target.onWasmBindingFieldInput({ currentTarget: { dataset: { fieldKey: '["limit"]' } }, detail: { value: '9' } })
  target.onWasmBindingFieldInput({ currentTarget: { dataset: { fieldKey: '["mode"]' } }, detail: { value: '1' } })
  await target.onSaveWasmBinding()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ version: 4, create: true, plugin: expect.objectContaining({ spec: expect.objectContaining({ binding_config_mode: 'schema', binding_scope: 'rule', binding_owner: 'api-rule-1', binding_base_plugin: 'auth', plugin_config: { limit: 9, mode: 'strict' } }) }) }))
  expect(JSON.parse(target.data.routeJson as string).rules[0].plugins).toEqual([{ code: 'wasm', kind: 'named', name: expect.any(String), priority: 0 }])
  expect(target.data.draftVersion).toBe(5)
})

it('creates a resource-scoped Wasm binding on the selected backend chain', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => {
    page = options
  })
  const definition = { id: { code: 'wasm', kind: 'named', name: 'auth' }, display_name: 'Auth definition', spec: { image_url: 'oci://registry/auth', default_config: { limit: 1 } } }
  api.pluginList.mockResolvedValue({ version: 4, items: [definition] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: { limit: { type: 'integer', default: 7 } } } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    routeName: 'api',
    routeTypeIndex: 0,
    draftVersion: 4,
    version: 4,
    routeJson: JSON.stringify({
      route_name: 'api',
      plugins: [],
      rules: [{ plugins: [], backends: [{ host: 'http://127.0.0.1:8080', plugins: [] }] }],
    }),
    routePluginItems: [definition],
    routeWasmDefinitionOptions: [{ label: 'wasm · auth', identity: 'wasm:named:auth:', valueJson: JSON.stringify(definition.id) }],
    labels: {
      mini_label_json: 'JSON',
      mini_required: 'Required',
      route_wasm_binding_empty: 'No Wasm definitions',
      route_wasm_binding_write_uncertain: 'Version uncertain',
      route_wasm_binding_invalid: 'Invalid config',
    },
  })
  await target.onAddRouteWasm({ currentTarget: { dataset: { scope: 'backend', ruleIndex: '0', backendIndex: '0' } } })
  target.onWasmBindingModeChange({ detail: { value: '1' } })
  target.onWasmBindingFieldInput({ currentTarget: { dataset: { fieldKey: '["limit"]' } }, detail: { value: '9' } })
  await target.onSaveWasmBinding()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ version: 4, create: true, plugin: expect.objectContaining({ spec: expect.objectContaining({ binding_config_mode: 'schema', binding_scope: 'backend', binding_owner: 'api-rule-1-backend-1', binding_base_plugin: 'auth', plugin_config: { limit: 9 } }) }) }))
  expect(JSON.parse(target.data.routeJson as string).rules[0].backends[0].plugins).toEqual([{ code: 'wasm', kind: 'named', name: expect.any(String), priority: 0 }])
  expect(JSON.parse(target.data.routeJson as string).rules[0].plugins).toEqual([])
})

it('asks before closing a changed Wasm binding draft', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  const definition = { id: { code: 'wasm', kind: 'named', name: 'auth' }, spec: { default_config: {} } }
  api.pluginList.mockResolvedValue({ version: 4, items: [definition] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: {} } })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    routeName: 'api', routeTypeIndex: 0, draftVersion: 4,
    routeJson: JSON.stringify({ route_name: 'api', plugins: [], rules: [] }),
    routePluginItems: [definition], routeWasmDefinitionOptions: [{ label: 'wasm · auth', identity: 'wasm:named:auth:', valueJson: JSON.stringify(definition.id) }],
    labels: { mini_label_json: 'JSON', mini_required: 'Required', route_wasm_binding_empty: 'No Wasm definitions', route_wasm_binding_write_uncertain: 'Version uncertain', route_wasm_binding_invalid: 'Invalid config' },
  })
  await target.onAddRouteWasm({ currentTarget: { dataset: { scope: 'route' } } })
  target.setData({ wasmBindingDisplayName: 'Changed label' })
  vi.stubGlobal('wx', { showModal: (options: { success: (result: { confirm: boolean }) => void }) => options.success({ confirm: false }) })
  await target.closeWasmBinding()
  expect(target.data.wasmBindingOpen).toBe(true)
  vi.stubGlobal('wx', { showModal: (options: { success: (result: { confirm: boolean }) => void }) => options.success({ confirm: true }) })
  await target.closeWasmBinding()
  expect(target.data.wasmBindingOpen).toBe(false)
})

it('edits an existing Wasm binding in place without changing its identity', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  const definition = { id: { code: 'wasm', kind: 'named', name: 'auth' }, spec: { image_url: 'oci://registry/auth' } }
  const binding = { id: { name: 'legacy-binding-id', kind: 'named', code: 'wasm' }, display_name: 'Old label', spec: { image_url: 'oci://registry/auth', binding_scope: 'route', binding_owner: 'api-route', binding_base_plugin: 'auth', binding_config_mode: 'json', binding_display_name: 'Runtime Auth', plugin_config: { limit: 3 } } }
  api.pluginList.mockResolvedValue({ version: 4, items: [definition, binding] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: { limit: { type: 'integer' } } } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    gateway: 'gateway-a', routeName: 'api', routeTypeIndex: 0, draftVersion: 4, version: 4,
    routeJson: JSON.stringify({ route_name: 'api', plugins: [{ ...binding.id, priority: 8 }], rules: [] }),
    routePluginItems: [definition, binding], routeWasmDefinitionOptions: [{ label: 'wasm · auth', identity: 'wasm:named:auth:', valueJson: JSON.stringify(definition.id) }],
    labels: { mini_label_json: 'JSON', mini_required: 'Required', route_wasm_binding_empty: 'No Wasm definitions', route_wasm_binding_write_uncertain: 'Version uncertain', route_wasm_binding_invalid: 'Invalid config' },
  })
  await target.onEditRouteWasm({ currentTarget: { dataset: { scope: 'route', bindingIndex: '0' } } })
  await target.onSaveWasmBinding()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ version: 4, create: false, plugin: expect.objectContaining({ id: binding.id, spec: expect.objectContaining({ binding_owner: 'api-route', binding_config_mode: 'json' }) }) }))
  expect(JSON.parse(target.data.routeJson as string).plugins).toEqual([{ ...binding.id, priority: 8 }])
})

it('edits a Wasm binding on the selected backend chain without changing its identity or priority', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  const definition = { id: { code: 'wasm', kind: 'named', name: 'auth' }, spec: { image_url: 'oci://registry/auth' } }
  const binding = { id: { code: 'wasm', kind: 'named', name: 'backend-binding' }, spec: { image_url: 'oci://registry/auth', binding_scope: 'backend', binding_owner: 'api-rule-1-backend-1', binding_base_plugin: 'auth', binding_config_mode: 'json', plugin_config: { limit: 3 } } }
  api.pluginList.mockResolvedValue({ version: 4, items: [definition, binding] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: { limit: { type: 'integer' } } } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    routeName: 'api', routeTypeIndex: 0, draftVersion: 4, version: 4,
    routeJson: JSON.stringify({ route_name: 'api', plugins: [], rules: [{ plugins: [], backends: [{ host: 'http://127.0.0.1:8080', plugins: [{ ...binding.id, priority: 7 }] }] }] }),
    routePluginItems: [definition, binding],
    routeWasmDefinitionOptions: [{ label: 'wasm · auth', identity: 'wasm:named:auth:', valueJson: JSON.stringify(definition.id) }],
    labels: { mini_label_json: 'JSON', mini_required: 'Required', route_wasm_binding_empty: 'No Wasm definitions', route_wasm_binding_write_uncertain: 'Version uncertain', route_wasm_binding_invalid: 'Invalid config' },
  })

  await target.onEditRouteWasm({ currentTarget: { dataset: { scope: 'backend', ruleIndex: '0', backendIndex: '0', bindingIndex: '0' } } })
  target.onWasmBindingJsonInput({ detail: { value: '{"limit":9}' } })
  await target.onSaveWasmBinding()

  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ version: 4, create: false, plugin: expect.objectContaining({ id: binding.id, spec: expect.objectContaining({ binding_scope: 'backend', binding_owner: 'api-rule-1-backend-1', binding_config_mode: 'json', plugin_config: { limit: 9 } }) }) }))
  const updated = JSON.parse(target.data.routeJson as string)
  expect(updated.rules[0].backends[0].plugins).toEqual([{ ...binding.id, priority: 7 }])
  expect(updated.rules[0].plugins).toEqual([])
  expect(updated.plugins).toEqual([])
})

it('edits a Wasm binding on the selected rule chain without changing its identity or priority', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  const definition = { id: { code: 'wasm', kind: 'named', name: 'auth' }, spec: { image_url: 'oci://registry/auth' } }
  const binding = { id: { code: 'wasm', kind: 'named', name: 'rule-binding' }, spec: { image_url: 'oci://registry/auth', binding_scope: 'rule', binding_owner: 'api-rule-1', binding_base_plugin: 'auth', binding_config_mode: 'json', plugin_config: { limit: 3 } } }
  api.pluginList.mockResolvedValue({ version: 4, items: [definition, binding] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: { limit: { type: 'integer' } } } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    routeName: 'api', routeTypeIndex: 0, draftVersion: 4, version: 4,
    routeJson: JSON.stringify({ route_name: 'api', plugins: [], rules: [{ plugins: [{ ...binding.id, priority: 5 }], backends: [{ host: 'http://127.0.0.1:8080', plugins: [] }] }] }),
    routePluginItems: [definition, binding],
    routeWasmDefinitionOptions: [{ label: 'wasm · auth', identity: 'wasm:named:auth:', valueJson: JSON.stringify(definition.id) }],
    labels: { mini_label_json: 'JSON', mini_required: 'Required', route_wasm_binding_empty: 'No Wasm definitions', route_wasm_binding_write_uncertain: 'Version uncertain', route_wasm_binding_invalid: 'Invalid config' },
  })

  await target.onEditRouteWasm({ currentTarget: { dataset: { scope: 'rule', ruleIndex: '0', backendIndex: '-1', bindingIndex: '0' } } })
  target.onWasmBindingJsonInput({ detail: { value: '{"limit":11}' } })
  await target.onSaveWasmBinding()

  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ version: 4, create: false, plugin: expect.objectContaining({ id: binding.id, spec: expect.objectContaining({ binding_scope: 'rule', binding_owner: 'api-rule-1', binding_config_mode: 'json', plugin_config: { limit: 11 } }) }) }))
  const updated = JSON.parse(target.data.routeJson as string)
  expect(updated.rules[0].plugins).toEqual([{ ...binding.id, priority: 5 }])
  expect(updated.rules[0].backends[0].plugins).toEqual([])
  expect(updated.plugins).toEqual([])
})

it('edits YAML Wasm binding config as an object and preserves YAML mode', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  const definition = { id: { code: 'wasm', kind: 'named', name: 'auth' }, spec: {} }
  const binding = { id: { code: 'wasm', kind: 'named', name: 'yaml-binding' }, spec: { binding_scope: 'route', binding_owner: 'api-route', binding_base_plugin: 'auth', binding_config_mode: 'yaml', plugin_config: { limit: 3 } } }
  api.pluginList.mockResolvedValue({ version: 4, items: [definition, binding] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: { limit: { type: 'integer' } } } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    routeName: 'api', routeTypeIndex: 0, draftVersion: 4, version: 4,
    routeJson: JSON.stringify({ route_name: 'api', plugins: [{ ...binding.id, priority: 6 }], rules: [] }),
    routePluginItems: [definition, binding], routeWasmDefinitionOptions: [{ label: 'wasm · auth', identity: 'wasm:named:auth:', valueJson: JSON.stringify(definition.id) }],
    labels: { mini_label_json: 'JSON', mini_required: 'Required', route_wasm_binding_empty: 'No Wasm definitions', route_wasm_binding_write_uncertain: 'Version uncertain', route_wasm_binding_invalid: 'Invalid config', route_wasm_binding_config: 'Config' },
  })
  await target.onEditRouteWasm({ currentTarget: { dataset: { scope: 'route', bindingIndex: '0' } } })
  expect(target.data.wasmBindingConfigEditable).toBe(true)
  target.onWasmBindingJsonInput({ detail: { value: 'limit: 9\n' } })
  await target.onSaveWasmBinding()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ plugin: expect.objectContaining({ spec: expect.objectContaining({ binding_config_mode: 'yaml', plugin_config: { limit: 9 } }) }) }))
})

it('edits XML Wasm binding config as a string and preserves XML mode', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => {
    page = options
  })
  const definition = { id: { code: 'wasm', kind: 'named', name: 'xml-auth' }, spec: { default_config: '' } }
  const binding = { id: { code: 'wasm', kind: 'named', name: 'xml-auth-binding' }, spec: { image_url: 'oci://registry/xml-auth', binding_scope: 'route', binding_owner: 'xml-route-route', binding_base_plugin: 'xml-auth', binding_config_mode: 'xml', binding_display_name: 'XML auth', plugin_config: '<config><mode>safe</mode></config>' } }
  api.pluginList.mockResolvedValue({ version: 6, items: [definition, binding] })
  api.wasmSchema.mockResolvedValue({ version: 6, schema: { type: 'string' } })
  api.pluginUpsert.mockResolvedValue({ version: 7 })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    routeName: 'xml-route',
    routeTypeIndex: 0,
    draftVersion: 6,
    version: 6,
    routeJson: JSON.stringify({
      route_name: 'xml-route',
      plugins: [{ ...binding.id, priority: 0 }],
      rules: [],
    }),
    routePluginItems: [definition, binding],
    routeWasmDefinitionOptions: [{ label: 'wasm · xml-auth', identity: 'wasm:named:xml-auth:', valueJson: JSON.stringify(definition.id) }],
    labels: {
      mini_label_json: 'JSON',
      mini_required: 'Required',
      route_wasm_binding_empty: 'No Wasm definitions',
      route_wasm_binding_write_uncertain: 'Version uncertain',
      route_wasm_binding_invalid: 'Invalid config',
    },
  })
  await target.onEditRouteWasm({ currentTarget: { dataset: { scope: 'route', bindingIndex: '0' } } })
  target.onWasmBindingJsonInput({ detail: { value: '<config><mode>strict</mode></config>' } })
  await target.onSaveWasmBinding()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ version: 6, create: false, plugin: expect.objectContaining({ id: binding.id, spec: expect.objectContaining({ binding_config_mode: 'xml', plugin_config: '<config><mode>strict</mode></config>' }) }) }))
  expect(JSON.parse(target.data.routeJson as string).plugins).toEqual([{ ...binding.id, priority: 0 }])
})

it('adds and removes schema array items through the route Wasm binding editor', async () => {
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  const schema = { type: 'object', properties: { servers: { type: 'array', items: { type: 'object', properties: { host: { type: 'string', default: 'example.test' } } } } } }
  const initialized = buildNativeSchemaFields(schema, { servers: [] })
  target.setData({ wasmBindingSchema: schema, wasmBindingConfig: initialized.value, wasmBindingFields: initialized.fields, wasmBindingError: '' })
  target.onWasmBindingArrayAdd({ currentTarget: { dataset: { fieldKey: '["servers"]' } } })
  expect((target.data.wasmBindingConfig as { servers: unknown[] }).servers).toEqual([{ host: 'example.test' }])
  target.onWasmBindingArrayRemove({ currentTarget: { dataset: { fieldKey: '["servers"]', arrayIndex: '0' } } })
  expect((target.data.wasmBindingConfig as { servers: unknown[] }).servers).toEqual([])
})

it('retains invalid schema JSON leaf text until it can be corrected', async () => {
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  const schema = { type: 'object', properties: { headers: { type: 'object', additionalProperties: { type: 'string' } } } }
  const initialized = buildNativeSchemaFields(schema, { headers: { Authorization: 'Bearer old' } })
  const field = initialized.fields[0]
  target.setData({ wasmBindingSchema: schema, wasmBindingConfig: initialized.value, wasmBindingFields: initialized.fields, wasmBindingError: '' })
  target.onWasmBindingFieldInput({ currentTarget: { dataset: { fieldKey: field.key } }, detail: { value: '{' } })
  expect((target.data.wasmBindingFields as Array<{ text: string }>)[0].text).toBe('{')
  target.onWasmBindingFieldInput({ currentTarget: { dataset: { fieldKey: field.key } }, detail: { value: '{"Authorization":"Bearer new"}' } })
  expect(target.data.wasmBindingConfig).toEqual({ headers: { Authorization: 'Bearer new' } })
})

it('migrates a legacy shared route Wasm binding to a resource-owned instance without mutating the shared instance', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  const definition = { id: { code: 'wasm', kind: 'named', name: 'auth' }, spec: { image_url: 'oci://auth', default_config: { limit: 1 } } }
  const legacy = { id: { code: 'wasm', kind: 'named', name: 'bind-legacy' }, spec: { binding_scope: 'route', binding_owner: 'route', binding_base_plugin: 'auth', binding_config_mode: 'json', plugin_config: { limit: 5, legacy_option: true }, default_config: { limit: 5, legacy_option: true }, legacy_field: 'preserve' } }
  api.pluginList.mockResolvedValue({ version: 4, items: [definition, legacy] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: { limit: { type: 'integer' } } } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({
    routeName: 'api', routeTypeIndex: 0, draftVersion: 4, version: 4,
    routeJson: JSON.stringify({ route_name: 'api', plugins: [{ ...legacy.id, priority: 11 }], rules: [] }),
    routePluginItems: [definition, legacy],
    routeWasmDefinitionOptions: [{ label: 'wasm · auth', identity: 'wasm:named:auth:', valueJson: JSON.stringify(definition.id) }],
    labels: { mini_label_json: 'JSON', mini_required: 'Required', route_wasm_binding_empty: 'No Wasm definitions', route_wasm_binding_write_uncertain: 'Version uncertain', route_wasm_binding_invalid: 'Invalid config', route_wasm_binding_config: 'Config' },
  })
  await target.onEditRouteWasm({ currentTarget: { dataset: { scope: 'route', bindingIndex: '0' } } })
  expect(target.data.wasmBindingExistingIdJson).toBe('')
  await target.onSaveWasmBinding()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ create: true, plugin: expect.objectContaining({ id: expect.objectContaining({ name: expect.not.stringMatching('bind-legacy') }), spec: expect.objectContaining({ binding_owner: 'api-route', binding_scope: 'route', plugin_config: { limit: 5, legacy_option: true }, legacy_field: 'preserve' }) }) }))
  expect(legacy.spec).toMatchObject({ binding_owner: 'route', legacy_field: 'preserve', plugin_config: { limit: 5, legacy_option: true } })
  expect(JSON.parse(target.data.routeJson as string).plugins[0]).toMatchObject({ name: expect.not.stringMatching('bind-legacy'), priority: 11 })
})

it('stops Wasm binding writes when schema read reports a different configuration version', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  const definition = { id: { code: 'wasm', kind: 'named', name: 'auth' }, spec: { default_config: {} } }
  api.pluginList.mockResolvedValue({ version: 4, items: [definition] })
  api.wasmSchema.mockResolvedValue({ version: 5, schema: { type: 'object', properties: {} } })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    gateway: 'gw', routeName: 'api', routeTypeIndex: 0, draftVersion: 4, version: 4,
    routeJson: JSON.stringify({ route_name: 'api', plugins: [], rules: [{ plugins: [], backends: [] }] }),
    routePluginItems: [definition], routeWasmDefinitionOptions: [{ label: 'wasm · auth', identity: 'wasm:named:auth:', valueJson: JSON.stringify(definition.id) }],
    labels: { mini_label_json: 'JSON', mini_required: 'Required', route_wasm_binding_empty: 'No Wasm definitions', route_wasm_binding_write_uncertain: 'Version uncertain', route_wasm_binding_invalid: 'Invalid config' },
  })
  await target.onAddRouteWasm({ currentTarget: { dataset: { scope: 'rule', ruleIndex: '0' } } })
  expect(api.pluginUpsert).not.toHaveBeenCalled()
  expect(target.data.wasmVersionUncertain).toBe(true)
  await target.onSave()
  expect(api.upsert).not.toHaveBeenCalled()
})

it('reuses an existing deterministic binding for the same resource scope', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  const definition = { id: { code: 'wasm', kind: 'named', name: 'auth' }, spec: { default_config: { limit: 2 } } }
  const binding = { id: { code: 'wasm', kind: 'named', name: miniStableWasmBindingId('rule', 'api-rule-1', 'auth', 'gateway-a') }, spec: { binding_gateway: 'gateway-a', binding_scope: 'rule', binding_owner: 'api-rule-1', binding_base_plugin: 'auth', binding_config_mode: 'json', plugin_config: { limit: 6 } } }
  api.pluginList.mockResolvedValue({ version: 4, items: [definition, binding] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: { limit: { type: 'integer' } } } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    gateway: 'gateway-a', routeName: 'api', routeTypeIndex: 0, draftVersion: 4, version: 4,
    routeJson: JSON.stringify({ route_name: 'api', plugins: [], rules: [{ plugins: [], backends: [] }] }),
    routePluginItems: [definition, binding], routeWasmDefinitionOptions: [{ label: 'wasm · auth', identity: 'wasm:named:auth:', valueJson: JSON.stringify(definition.id) }],
    labels: { mini_label_json: 'JSON', mini_required: 'Required', route_wasm_binding_empty: 'No Wasm definitions', route_wasm_binding_write_uncertain: 'Version uncertain', route_wasm_binding_invalid: 'Invalid config' },
  })
  await target.onAddRouteWasm({ currentTarget: { dataset: { scope: 'rule', ruleIndex: '0' } } })
  expect(target.data.wasmBindingExistingIdJson).toBe(JSON.stringify(binding.id))
  await target.onSaveWasmBinding()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ version: 4, create: false, plugin: expect.objectContaining({ id: binding.id }) }))
  expect(JSON.parse(target.data.routeJson as string).rules[0].plugins).toEqual([{ ...binding.id, priority: 0 }])
})

it('does not reuse an unreferenced legacy binding when creating in another gateway', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  const definition = { id: { code: 'wasm', kind: 'named', name: 'auth' }, spec: { default_config: { limit: 2 } } }
  const binding = { id: { code: 'wasm', kind: 'named', name: miniStableWasmBindingId('rule', 'api-rule-1', 'auth') }, spec: { binding_scope: 'rule', binding_owner: 'api-rule-1', binding_base_plugin: 'auth', binding_config_mode: 'json', plugin_config: { limit: 6 } } }
  api.pluginList.mockResolvedValue({ version: 4, items: [definition, binding] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: { limit: { type: 'integer' } } } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    gateway: 'gateway-a', routeName: 'api', routeTypeIndex: 0, draftVersion: 4, version: 4,
    routeJson: JSON.stringify({ route_name: 'api', plugins: [], rules: [{ plugins: [], backends: [] }] }),
    routePluginItems: [definition, binding], routeWasmDefinitionOptions: [{ label: 'wasm · auth', identity: 'wasm:named:auth:', valueJson: JSON.stringify(definition.id) }],
    labels: { mini_label_json: 'JSON', mini_required: 'Required', route_wasm_binding_empty: 'No Wasm definitions', route_wasm_binding_write_uncertain: 'Version uncertain', route_wasm_binding_invalid: 'Invalid config' },
  })
  await target.onAddRouteWasm({ currentTarget: { dataset: { scope: 'rule', ruleIndex: '0' } } })
  expect(target.data.wasmBindingExistingIdJson).toBe('')
  await target.onSaveWasmBinding()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ version: 4, create: true, plugin: expect.objectContaining({ id: expect.objectContaining({ name: miniStableWasmBindingId('rule', 'api-rule-1', 'auth', 'gateway-a') }), spec: expect.objectContaining({ binding_gateway: 'gateway-a', plugin_config: { limit: 2 } }) }) }))
  expect(JSON.parse(target.data.routeJson as string).rules[0].plugins[0].name).not.toBe(binding.id.name)
})

it('replaces a legacy direct Wasm definition reference with a scoped binding and preserves its chain priority', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  const definition = { id: { code: 'wasm', kind: 'named', name: 'auth' }, spec: { default_config: { limit: 2 } } }
  api.pluginList.mockResolvedValue({ version: 4, items: [definition] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: { limit: { type: 'integer' } } } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    routeName: 'api', routeTypeIndex: 0, draftVersion: 4, version: 4,
    routeJson: JSON.stringify({ route_name: 'api', plugins: [{ ...definition.id, priority: 12 }], rules: [] }),
    routePluginItems: [definition], routeWasmDefinitionOptions: [{ label: 'wasm · auth', identity: 'wasm:named:auth:', valueJson: JSON.stringify(definition.id) }],
    labels: { mini_label_json: 'JSON', mini_required: 'Required', route_wasm_binding_empty: 'No Wasm definitions', route_wasm_binding_write_uncertain: 'Version uncertain', route_wasm_binding_invalid: 'Invalid config' },
  })
  await target.onEditRouteWasm({ currentTarget: { dataset: { scope: 'route', bindingIndex: '0' } } })
  await target.onSaveWasmBinding()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ version: 4, create: true }))
  expect(JSON.parse(target.data.routeJson as string).plugins).toEqual([{ code: 'wasm', kind: 'named', name: expect.not.stringMatching(/^auth$/), priority: 12 }])
})

it('switches a route to MCP only after confirmation and applies the MCP default shape', async () => {
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  const showModal = vi.fn((options: { success: (result: { confirm: boolean }) => void }) => options.success({ confirm: false }))
  vi.stubGlobal('wx', { showModal })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, { routeName: 'route-a', routeTypeIndex: 0, routeJson: JSON.stringify({ route_name: 'route-a', rules: [{ matches: null, backends: [] }] }) })
  const before = target.data.routeJson
  await target.onRouteTypeChange({ detail: { value: '1' } })
  expect(target.data.routeJson).toBe(before)
  showModal.mockImplementation((options) => options.success({ confirm: true }))
  await target.onRouteTypeChange({ detail: { value: '1' } })
  const config = JSON.parse(target.data.routeJson as string)
  expect(config).toMatchObject({ kind: 'MCPRoute', route_name: 'route-a', path: '/mcp', transport: 'streamable_http', backends: [{ port: 80 }] })
  expect(target.data.routeTypeIndex).toBe(1)
})

it('preserves the hostnames null versus empty-array switch semantics', async () => {
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, { routeJson: JSON.stringify({ hostnames: null, rules: [] }), labels: { mini_label_json: 'JSON' } })
  target.onHostnamesEnabledChange({ detail: { value: true } })
  expect(JSON.parse(target.data.routeJson as string).hostnames).toEqual([])
  target.onHostnamesEnabledChange({ detail: { value: false } })
  expect(JSON.parse(target.data.routeJson as string).hostnames).toBeNull()
})

it('edits HTTP rules, path matches, methods and rule policies with a last-rule guard', async () => {
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  api.upsert.mockResolvedValue({ version: 6 })
  await import('../miniprogram/pages/routes/index')
  if (!page)
    throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  vi.spyOn(target, 'load').mockResolvedValue()
  const route = {
    route_name: 'route-a', keep: true,
    rules: [{ matches: null, backends: [], plugins: [], timeout_ms: null, timeout_mode: null, balance_policy: null, opaque: 'keep' }],
  }
  Object.assign(target.data, {
    gateway: 'gw', routeName: 'route-a', createMode: true, copySourceName: '', draftVersion: 5,
    routeJson: JSON.stringify(route), pluginsJson: '', routeTypeIndex: 0,
    labels: { mini_label_json: 'JSON', mini_required: 'Required', route_rule_min_hint: 'At least one rule', mini_route_timeout_invalid: 'Invalid timeout' },
  })
  target.syncRouteBasics(route)
  target.onAddRule()
  target.onRemoveRule({ currentTarget: { dataset: { index: 1 } } })
  target.onRemoveRule({ currentTarget: { dataset: { index: 0 } } })
  expect(target.data.error).toBe('At least one rule')
  target.onRuleMatchAllChange({ currentTarget: { dataset: { index: 0 } }, detail: { value: false } })
  target.onPathKindChange({ currentTarget: { dataset: { ruleIndex: 0, matchIndex: 0 } }, detail: { value: '1' } })
  target.onMatchPathInput({ currentTarget: { dataset: { ruleIndex: 0, matchIndex: 0, field: 'value' } }, detail: { value: '/health' } })
  target.onMatchMethodsChange({ currentTarget: { dataset: { ruleIndex: 0, matchIndex: 0 } }, detail: { value: ['GET', 'POST', 'IGNORED'] } })
  target.onRuleTimeoutInput({ currentTarget: { dataset: { index: 0 } }, detail: { value: '1200' } })
  target.onRuleTimeoutModeChange({ currentTarget: { dataset: { index: 0 } }, detail: { value: '2' } })
  target.onRuleBalanceChange({ currentTarget: { dataset: { index: 0 } }, detail: { value: '1' } })
  target.onAddHeader({ currentTarget: { dataset: { ruleIndex: 0, matchIndex: 0 } } })
  target.onHeaderKindChange({ currentTarget: { dataset: { ruleIndex: 0, matchIndex: 0, itemIndex: 0 } }, detail: { value: '1' } })
  target.onHeaderInput({ currentTarget: { dataset: { ruleIndex: 0, matchIndex: 0, itemIndex: 0, field: 'name' } }, detail: { value: 'x-version' } })
  target.onHeaderInput({ currentTarget: { dataset: { ruleIndex: 0, matchIndex: 0, itemIndex: 0, field: 're' } }, detail: { value: '^v[0-9]+$' } })
  target.onHeaderInput({ currentTarget: { dataset: { ruleIndex: 0, matchIndex: 0, itemIndex: 0, field: 'replace' } }, detail: { value: 'v' } })
  target.onAddQuery({ currentTarget: { dataset: { ruleIndex: 0, matchIndex: 0 } } })
  target.onQueryKindChange({ currentTarget: { dataset: { ruleIndex: 0, matchIndex: 0, itemIndex: 0 } }, detail: { value: '1' } })
  target.onQueryInput({ currentTarget: { dataset: { ruleIndex: 0, matchIndex: 0, itemIndex: 0, field: 'key' } }, detail: { value: 'id' } })
  target.onQueryInput({ currentTarget: { dataset: { ruleIndex: 0, matchIndex: 0, itemIndex: 0, field: 're' } }, detail: { value: '^\\d+$' } })
  await target.onSave()
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({ config: expect.objectContaining({
    route_name: 'route-a', keep: true,
    rules: [{ opaque: 'keep', matches: [{ path: { kind: 'Exact', value: '/health', replace: null }, header: [{ kind: 'reg_exp', name: 'x-version', value: '', re: '^v[0-9]+$', replace: 'v' }], query: [{ kind: 'regular', value: { key: 'id', re: '^\\d+$' } }], method: ['GET', 'POST'] }], backends: [], plugins: [], timeout_ms: 1200, timeout_mode: 'request', balance_policy: 'random' }],
  }) }))
})

it('keeps a default snapshot until explicitly switching back to copied defaults', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: RoutePage | undefined
  vi.stubGlobal('Page', (options: RoutePage) => { page = options })
  const definition = { id: { code: 'wasm', kind: 'named', name: 'auth' }, spec: { image_url: 'oci://registry/auth', default_config: { limit: 9 } } }
  const binding = { id: { code: 'wasm', kind: 'named', name: 'legacy-binding-id' }, display_name: 'Old label', spec: { image_url: 'oci://registry/auth', binding_scope: 'route', binding_owner: 'api-route', binding_base_plugin: 'auth', binding_config_mode: 'default', binding_display_name: 'Runtime Auth', plugin_config: { limit: 3 } } }
  api.pluginList.mockResolvedValue({ version: 4, items: [definition, binding] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: { limit: { type: 'integer' } } } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  await import('../miniprogram/pages/routes/index')
  if (!page) throw new Error('route page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, {
    gateway: 'gateway-a', routeName: 'api', routeTypeIndex: 0, draftVersion: 4, version: 4,
    routeJson: JSON.stringify({ route_name: 'api', plugins: [{ ...binding.id, priority: 8 }], rules: [] }),
    routePluginItems: [definition, binding], routeWasmDefinitionOptions: [{ label: 'wasm · auth', identity: 'wasm:named:auth:', valueJson: JSON.stringify(definition.id) }],
    labels: { mini_label_json: 'JSON', mini_required: 'Required', route_wasm_binding_empty: 'No Wasm definitions', route_wasm_binding_write_uncertain: 'Version uncertain', route_wasm_binding_invalid: 'Invalid config' },
  })
  await target.onEditRouteWasm({ currentTarget: { dataset: { scope: 'route', bindingIndex: '0' } } })
  expect(target.data.wasmBindingDefaultConfig).toEqual({ limit: 3 })
  target.onWasmBindingModeChange({ detail: { value: '2' } })
  target.onWasmBindingModeChange({ detail: { value: '0' } })
  await target.onSaveWasmBinding()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ version: 4, create: false, plugin: expect.objectContaining({ id: binding.id, spec: expect.objectContaining({ binding_owner: 'api-route', binding_config_mode: 'default', plugin_config: { limit: 9 } }) }) }))
  expect(JSON.parse(target.data.routeJson as string).plugins).toEqual([{ ...binding.id, priority: 8 }])
})
