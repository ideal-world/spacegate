import { afterEach, expect, it, vi } from 'vitest'
import { buildGatewayNativeForm } from '../miniprogram/lib/gateway-form'

const api = vi.hoisted(() => ({ upsert: vi.fn(), deleteGateway: vi.fn(), listRoutes: vi.fn(), listPlugins: vi.fn(), pluginUpsert: vi.fn(), wasmSchema: vi.fn(), configNames: vi.fn() }))
vi.mock('../miniprogram/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../miniprogram/lib/api')>()
  return { ...actual, spacegate: { config: { names: api.configNames }, gateway: { upsert: api.upsert, delete: api.deleteGateway }, route: { list: api.listRoutes }, plugin: { list: api.listPlugins, upsert: api.pluginUpsert, wasmSchema: api.wasmSchema } } }
})

interface GatewayPage {
  data: Record<string, unknown>
  setData: (patch: Record<string, unknown>) => void
  onNameInput: (event: { detail: { value: string } }) => void
  onSave: () => Promise<void>
  onDelete: () => Promise<void>
  onJsonInput: (event: { detail: { value: string }, currentTarget: { dataset: Record<string, unknown> } }) => void
  load: () => Promise<void>
  refreshPluginInstanceContext: () => Promise<void>
  onStartCreate: () => Promise<void>
  onSelectGateway: (event: { currentTarget: { dataset: Record<string, unknown> } }) => Promise<void>
  onRefresh: () => Promise<void>
  onPasteJson: () => Promise<void>
  onCopyJson: () => void | Promise<void>
  onGatewayFieldInput: (event: { detail: { value: string }, currentTarget: { dataset: Record<string, unknown> } }) => void
  onAddListener: () => void
  onRemoveListener: (event: { currentTarget: { dataset: Record<string, unknown> } }) => void
  onListenerInput: (event: { detail: { value: string }, currentTarget: { dataset: Record<string, unknown> } }) => void
  onListenerProtocolChange: (event: { detail: { value: number }, currentTarget: { dataset: Record<string, unknown> } }) => void
  onListenerTlsModeChange: (event: { detail: { value: number }, currentTarget: { dataset: Record<string, unknown> } }) => void
  onListenerHttp2Change: (event: { detail: { value: boolean }, currentTarget: { dataset: Record<string, unknown> } }) => void
  onAddPlugin: (event: { detail: { value: string } }) => void
  onEditPluginInstance: (event: { currentTarget: { dataset: Record<string, unknown> } }) => void
  onBindingPriorityInput: (event: { detail: { value: string }, currentTarget: { dataset: Record<string, unknown> } }) => void
  onMoveBinding: (event: { currentTarget: { dataset: Record<string, unknown> } }) => void
  onRemoveBinding: (event: { currentTarget: { dataset: Record<string, unknown> } }) => void
  onAddGatewayWasm: () => Promise<void>
  onEditGatewayWasm: (event: { currentTarget: { dataset: Record<string, unknown> } }) => Promise<void>
  onSaveGatewayWasm: () => Promise<void>
  onWasmBindingJsonInput: (event: { detail: { value: string } }) => void
  onWasmBindingModeChange: (event: { detail: { value: string } }) => void
}

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

it('shows the route count and cascade warning before deleting a gateway', async () => {
  vi.resetModules()
  api.listRoutes.mockResolvedValue({ items: [{ name: 'r1' }, { name: 'r2' }] })
  api.deleteGateway.mockResolvedValue({ version: 6 })
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page) throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ editingName: 'gateway-a', version: 5 })
  let modal: { title: string, content: string, success: (result: { confirm: boolean }) => void } | undefined
  vi.stubGlobal('wx', { showModal: (options: typeof modal) => { modal = options; options?.success({ confirm: true }) } })
  vi.spyOn(target, 'load').mockResolvedValue()

  await target.onDelete()

  expect(api.listRoutes).toHaveBeenCalledWith({ gateway: 'gateway-a' })
  expect(modal?.title).toContain('gateway-a')
  expect(modal?.content).toContain('2')
  expect(api.deleteGateway).toHaveBeenCalledWith({ name: 'gateway-a', version: 5 })
})

it('preserves a gateway draft and its version after a failed write', async () => {
  vi.clearAllMocks()
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, { name: 'different', editingName: 'gateway-a', createMode: false, gatewayJson: '{"name":"draft"}', version: 7 })
  api.upsert.mockRejectedValue(new Error('version conflict'))
  vi.spyOn(target, 'load').mockImplementation(async () => { target.setData({ gatewayJson: '{\"name\":\"server\"}', version: 8 }) })
  await target.onSave()
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({ name: 'gateway-a', create: false, version: 7 }))
  expect(target.data.gatewayJson).toBe('{"name":"draft"}')
  expect(target.data.version).toBe(7)
  expect(target.data.error).toBeTruthy()
  Object.assign(target.data, { draftInitial: 'different', draftInitialized: true })
  vi.stubGlobal('wx', { showModal: (options: { success: (result: { confirm: boolean }) => void }) => options.success({ confirm: false }) })
  await target.onStartCreate()
  expect(target.data.gatewayJson).toBe('{"name":"draft"}')
})

it('keeps an unsaved gateway draft when refresh or gateway selection is canceled', async () => {
  vi.resetModules()
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  const draft = '{"name":"unsaved"}'
  target.setData({ gatewayNames: ['gateway-a', 'gateway-b'], gatewayJson: draft, draftInitial: 'old', draftInitialized: true })
  const showModal = vi.fn((options: { success: (result: { confirm: boolean, cancel: boolean }) => void }) => options.success({ confirm: false, cancel: true }))
  vi.stubGlobal('wx', { showModal })
  const load = vi.spyOn(target, 'load').mockResolvedValue()

  await target.onRefresh()
  await target.onSelectGateway({ currentTarget: { dataset: { name: 'gateway-b' } } })

  expect(showModal).toHaveBeenCalledTimes(2)
  expect(load).not.toHaveBeenCalled()
  expect(target.data.gatewayJson).toBe(draft)
})

it('starts a new gateway with the legacy default HTTP listener', async () => {
  api.configNames.mockResolvedValue({ items: [], version: 1 })
  api.listPlugins.mockResolvedValue({ items: [], version: 1 })
  vi.resetModules()
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)

  await target.load()

  expect(target.data.name).toBe('new-gateway')
  expect(JSON.parse(target.data.gatewayJson as string)).toEqual({
    parameters: {
      redis_url: null,
      redis_pool_max_size: null,
      redis_pool_wait_timeout_ms: null,
      redis_pool_create_timeout_ms: null,
      redis_pool_recycle_timeout_ms: null,
      log_level: null,
      lang: null,
      ignore_tls_verification: null,
      enable_x_request_id: false,
      observability: {
        enabled: false,
        service_name: 'spacegate',
        otlp_endpoint: 'http://localhost:4317',
        protocol: 'grpc',
        traces: { enabled: false, sample_ratio: 1 },
        metrics: { enabled: false, export_interval_ms: 60000 },
        logs: { enabled: false, level: 'info' },
      },
    },
    listeners: [{ name: 'http', ip: null, port: 9000, protocol: { type: 'http' }, hostname: null }],
    plugins: [],
  })

  await target.onStartCreate()
  expect(target.data.name).toBe('new-gateway')
  expect(JSON.parse(target.data.gatewayJson as string).listeners).toEqual([
    { name: 'http', ip: null, port: 9000, protocol: { type: 'http' }, hostname: null },
  ])
})


it('imports valid gateway JSON from clipboard without replacing the draft on invalid data and exports the current JSON', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  Object.assign(target.data, { gatewayJson: '{"draft":true}', draftInitialized: false, createMode: true })
  let clipboard = '{"listeners":[{"name":"imported"}]}'
  const getClipboardData = vi.fn((options: { success: (result: { data: string }) => void }) => options.success({ data: clipboard }))
  const setClipboardData = vi.fn((options: { data: string, success: () => void }) => options.success())
  const showModal = vi.fn((options: { success: (result: { confirm: boolean, cancel: boolean }) => void }) => options.success({ confirm: false, cancel: true }))
  vi.stubGlobal('wx', { getClipboardData, setClipboardData, showModal })
  await target.onPasteJson()
  expect(JSON.parse(target.data.gatewayJson as string)).toMatchObject({ listeners: [{ name: 'imported' }] })
  expect(target.data.name).toBe('')
  clipboard = '{"name":"imported-gateway","listeners":[]}';
  await target.onPasteJson()
  expect(target.data.name).toBe('imported-gateway')
  expect(JSON.parse(target.data.gatewayJson as string)).toMatchObject({ listeners: [] })
  clipboard = '{broken'
  const imported = target.data.gatewayJson
  await target.onPasteJson()
  expect(target.data.gatewayJson).toBe(imported)
  const clipboardReads = getClipboardData.mock.calls.length
  target.setData({ name: 'manual-edit', editingName: 'existing-gateway', createMode: false, gatewayJson: '{\"unsaved\":true}', draftInitial: 'old-snapshot', draftInitialized: true })
  await target.onPasteJson()
  expect(showModal).toHaveBeenCalledTimes(1)
  expect(getClipboardData).toHaveBeenCalledTimes(clipboardReads)
  expect(target.data.gatewayJson).toBe('{\"unsaved\":true}')
  showModal.mockImplementation(options => options.success({ confirm: true, cancel: false }))
  await target.onCopyJson()
  expect(showModal).toHaveBeenCalledTimes(2)
  expect(setClipboardData).toHaveBeenCalledWith(expect.objectContaining({ data: expect.stringContaining('existing-gateway') }))
})

it('warns before copying gateway JSON and respects cancel', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ gatewayJson: JSON.stringify({ listeners: [{ name: 'secure' }] }), name: 'gw', createMode: true })
  const decisions = [false, true]
  const modalCalls: Array<{ title: string, content: string }> = []
  const showModal = vi.fn((options: { title: string, content: string, success: (result: { confirm: boolean, cancel: boolean }) => void }) => {
    modalCalls.push({ title: options.title, content: options.content })
    options.success({ confirm: decisions.shift() ?? false, cancel: true })
  })
  const setClipboardData = vi.fn((options: { data: string, success: () => void }) => options.success())
  vi.stubGlobal('wx', { showModal, setClipboardData })

  await target.onCopyJson()
  expect(setClipboardData).not.toHaveBeenCalled()
  await target.onCopyJson()

  expect(modalCalls).toHaveLength(2)
  expect(modalCalls[0]?.content).toMatch(/credentials|凭据|認証情報/i)
  expect(setClipboardData).toHaveBeenCalledWith(expect.objectContaining({ data: expect.stringContaining('secure') }))
})

it('keeps the existing gateway name when importing JSON in edit mode', async () => {
  vi.resetModules()
  api.upsert.mockResolvedValue({ version: 5 })
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  const draftJson = JSON.stringify({ listeners: [] })
  const draftInitial = JSON.stringify(['gateway-a', draftJson, false])
  target.setData({ name: 'gateway-a', editingName: 'gateway-a', createMode: false, version: 4, gatewayJson: draftJson, draftInitialized: true, draftInitial, labels: { mini_label_json: 'JSON' } })
  vi.stubGlobal('wx', { getClipboardData: (options: { success: (result: { data: string }) => void }) => options.success({ data: JSON.stringify({ name: 'imported-name', listeners: [] }) }) })
  vi.spyOn(target, 'load').mockResolvedValue()

  await target.onPasteJson()
  await target.onSave()

  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({ name: 'gateway-a', create: false }))
})


it('updates native gateway parameters in place and saves them with unknown config preserved', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  api.upsert.mockResolvedValue({ version: 6 })
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  const originalObservability = { enabled: false, service_name: 'spacegate', otlp_endpoint: 'http://localhost:4317', protocol: 'grpc', traces: { enabled: false, sample_ratio: 1 }, metrics: { enabled: false, export_interval_ms: 60000 }, logs: { enabled: false, level: 'info' } }
  const observability = { enabled: true, service_name: 'mini-gateway-edited', otlp_endpoint: 'http://otel-mini:4317', protocol: 'grpc', traces: { enabled: true, sample_ratio: 0.5 }, metrics: { enabled: true, export_interval_ms: 45000 }, logs: { enabled: false, level: 'error' } }
  const initial = { listeners: [{ name: 'http', port: 8080, protocol: { type: 'http' } }], parameters: { log_level: 'info', observability: originalObservability }, preserved: true }
  const form = buildGatewayNativeForm(initial)
  Object.assign(target.data, { gatewayJson: JSON.stringify(form.value), gatewayFields: form.fields, editingName: 'gateway-a', createMode: false, version: 5 })
  const editedJson = { ...form.value, parameters: { ...(form.value.parameters as Record<string, unknown>), observability } }
  target.onJsonInput({ detail: { value: JSON.stringify(editedJson) }, currentTarget: { dataset: {} } })
  vi.spyOn(target, 'load').mockResolvedValue()
  const fieldIndex = (path: string) => (target.data.gatewayFields as Array<{ path: string[] }>).findIndex(field => field.path.join('.') === path)
  target.onGatewayFieldInput({ detail: { value: 'redis://cache' }, currentTarget: { dataset: { index: fieldIndex('parameters.redis_url') } } })
  target.onGatewayFieldInput({ detail: { value: '12' }, currentTarget: { dataset: { index: fieldIndex('parameters.redis_pool_max_size') } } })
  await target.onSave()
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({
    name: 'gateway-a',
    gateway: expect.objectContaining({ listeners: initial.listeners, preserved: true, parameters: expect.objectContaining({ redis_url: 'redis://cache', redis_pool_max_size: 12, log_level: 'info', observability }) }),
  }))
})


it('adds and edits native listener forms with HTTPS settings while preserving untouched listeners', async () => {
  vi.clearAllMocks()
  vi.resetModules()
  api.upsert.mockResolvedValue({ version: 6 })
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  const existing = { name: 'http', ip: '127.0.0.1', port: 8080, protocol: { type: 'http' }, extension: 'keep' }
  const form = buildGatewayNativeForm({ listeners: [existing], parameters: { log_level: 'info' } })
  Object.assign(target.data, { gatewayJson: JSON.stringify(form.value), gatewayFields: form.fields, listenerRows: (target.data.listenerRows as unknown[]), editingName: 'gateway-a', createMode: false, version: 5 })
  // Rebuild rows through the page's normal import path to match the listener values displayed by WXML.
  target.onJsonInput({ detail: { value: JSON.stringify(form.value) }, currentTarget: { dataset: {} } })
  vi.spyOn(target, 'load').mockResolvedValue()
  target.onAddListener()
  const input = (index: number, field: string, value: string) => target.onListenerInput({ detail: { value }, currentTarget: { dataset: { index, field } } })
  input(1, 'name', 'secure-api')
  input(1, 'ip', '0.0.0.0')
  input(1, 'port', '9443')
  target.onListenerProtocolChange({ detail: { value: 1 }, currentTarget: { dataset: { index: 1 } } })
  input(1, 'cert', 'cert-data')
  input(1, 'privateKey', 'key-data')
  target.onListenerTlsModeChange({ detail: { value: 1 }, currentTarget: { dataset: { index: 1 } } })
  target.onListenerHttp2Change({ detail: { value: true }, currentTarget: { dataset: { index: 1 } } })
  await target.onSave()
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({ gateway: expect.objectContaining({
    listeners: [existing, { name: 'secure-api', ip: '0.0.0.0', port: 9443, protocol: { type: 'https', tls: { mode: 'Passthrough', cert: 'cert-data', key: 'key-data', http2: true } }, hostname: null }],
  }) }))
})

it('adds and edits gateway plugin bindings without dropping unknown config', async () => {
  vi.resetModules()
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  const existing = { code: 'existing', kind: 'mono', priority: 4, owner: 'preserve' }
  target.setData({
    gatewayJson: JSON.stringify({ keep: true, plugins: [existing] }),
    pluginOptions: [{ label: 'New plugin', valueJson: JSON.stringify({ code: 'new-plugin', kind: 'mono', priority: 0 }) }],
    labels: { mini_label_json: 'JSON', mini_invalid_priority: 'Invalid priority' },
  })
  target.onAddPlugin({ detail: { value: '0' } })
  target.onBindingPriorityInput({ detail: { value: '7' }, currentTarget: { dataset: { index: 1 } } })
  target.onMoveBinding({ currentTarget: { dataset: { index: 1, delta: -1 } } })
  let config = JSON.parse(target.data.gatewayJson as string)
  expect(config.keep).toBe(true)
  expect(config.plugins).toEqual([
    { code: 'new-plugin', kind: 'mono', priority: 7 },
    existing,
  ])
  target.onBindingPriorityInput({ detail: { value: '2147483648' }, currentTarget: { dataset: { index: 0 } } })
  expect(target.data.error).toBe('Invalid priority')
  expect(JSON.parse(target.data.gatewayJson as string).plugins[0].priority).toBe(7)
  target.onRemoveBinding({ currentTarget: { dataset: { index: 1 } } })
  config = JSON.parse(target.data.gatewayJson as string)
  expect(config.plugins).toEqual([{ code: 'new-plugin', kind: 'mono', priority: 7 }])
  target.onJsonInput({ detail: { value: '{invalid' }, currentTarget: { dataset: {} } })
  expect(() => target.onRemoveBinding({ currentTarget: { dataset: { index: 0 } } })).not.toThrow()
  expect(target.data.gatewayJson).toBe('{invalid')
})

it('shows missing gateway plugin instances while retaining valid Wasm binding references', async () => {
  vi.resetModules()
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({
    pluginItems: [
      { id: { code: 'wasm', kind: 'named', name: 'bound-geo' }, spec: { binding_scope: 'gateway' } },
    ],
    pluginInventoryLoaded: true,
    labels: { mini_label_json: 'JSON' },
  })
  target.onJsonInput({ detail: { value: JSON.stringify({ plugins: [
    { code: 'native-auth', kind: 'named', name: 'removed-auth' },
    { code: 'wasm', kind: 'named', name: 'bound-geo' },
  ] }) }, currentTarget: { dataset: {} } })

  expect((target.data.pluginRows as Array<{ missing: boolean }>).map(row => row.missing)).toEqual([true, false])
})

it('opens the shared plugin instance editor from a gateway binding', async () => {
  vi.resetModules()
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  const navigateTo = vi.fn()
  vi.stubGlobal('wx', { navigateTo })
  target.setData({ gatewayJson: JSON.stringify({ plugins: [{ code: 'auth', kind: 'named', name: 'shared', priority: 2 }] }), labels: { mini_label_json: 'JSON' } })

  target.onEditPluginInstance({ currentTarget: { dataset: { index: 0 } } })

  expect(decodeURIComponent(navigateTo.mock.calls[0][0].url)).toContain('pluginId={"code":"auth","kind":"named","name":"shared"')
})

it('refreshes gateway version and plugin inventory after a shared instance edit without discarding its draft', async () => {
  vi.resetModules()
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  api.configNames.mockResolvedValue({ version: 15, items: ['gw'] })
  api.listPlugins.mockResolvedValue({ version: 15, items: [{ id: { code: 'auth', kind: 'named', name: 'shared' }, spec: {} }] })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  const draft = JSON.stringify({ plugins: [{ code: 'auth', kind: 'named', name: 'shared', priority: 8 }] })
  target.setData({ gatewayJson: draft, labels: { mini_label_json: 'JSON' } })

  await target.refreshPluginInstanceContext()

  expect(target.data.version).toBe(15)
  expect(target.data.pluginVersion).toBe(15)
  expect(target.data.gatewayJson).toBe(draft)
  expect((target.data.pluginRows as Array<{ missing: boolean }>)[0].missing).toBe(false)
})

it('keeps the legacy nullable listener name and port zero valid', async () => {
  vi.resetModules()
  api.upsert.mockResolvedValue({ version: 6 })
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({
    name: 'gateway-a', editingName: '', createMode: true, version: 5,
    labels: { mini_label_json: 'JSON', mini_required: 'Required' },
  })
  target.onJsonInput({ detail: { value: JSON.stringify({ listeners: [{ port: 0, protocol: { type: 'http' } }] }) }, currentTarget: { dataset: {} } })
  await target.onSave()
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({ gateway: expect.objectContaining({
    listeners: [{ port: 0, protocol: { type: 'http' } }],
  }) }))
})

it('accepts listener port 65535 and rejects values above the legacy maximum', async () => {
  vi.resetModules()
  api.upsert.mockResolvedValue({ version: 6 })
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ name: 'gateway-a', editingName: '', createMode: true, version: 5, labels: { mini_label_json: 'JSON', mini_required: 'Required' } })
  vi.spyOn(target, 'load').mockResolvedValue()
  const inputPort = (port: number) => target.onJsonInput({
    detail: { value: JSON.stringify({ listeners: [{ port, protocol: { type: 'http' } }] }) },
    currentTarget: { dataset: {} },
  })

  inputPort(65535)
  await target.onSave()
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({ gateway: expect.objectContaining({ listeners: [{ port: 65535, protocol: { type: 'http' } }] }) }))

  api.upsert.mockClear()
  target.setData({ createMode: true, editingName: '', version: 6 })
  inputPort(65536)
  await target.onSave()
  expect(api.upsert).not.toHaveBeenCalled()
})

it('adds a listener with the legacy name, default port, and nullable optional fields', async () => {
  vi.resetModules()
  api.upsert.mockResolvedValue({ version: 6 })
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({
    name: 'gateway-a', editingName: '', createMode: true, version: 5,
    gatewayJson: JSON.stringify({ listeners: [] }), listenerRows: [],
    labels: { mini_label_json: 'JSON', mini_required: 'Required' },
  })
  vi.spyOn(target, 'load').mockResolvedValue()

  target.onAddListener()
  await target.onSave()

  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({ gateway: expect.objectContaining({
    listeners: [{ name: 'new listener', ip: null, port: 8080, protocol: { type: 'http' }, hostname: null }],
  }) }))
})

it('allows removing the last listener like the legacy form', async () => {
  vi.resetModules()
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({
    gatewayJson: JSON.stringify({ listeners: [{ name: 'last', port: 8080, protocol: { type: 'http' } }] }),
    listenerRows: [{ key: '0', raw: { name: 'last', port: 8080, protocol: { type: 'http' } }, name: 'last', ip: '', port: '8080', hostname: '', protocol: 'http', tlsMode: 'Terminate', cert: '', privateKey: '', http2: false }],
    labels: { mini_label_json: 'JSON' },
  })

  target.onRemoveListener({ currentTarget: { dataset: { index: 0 } } })

  expect(target.data.listenerRows).toEqual([])
  expect(JSON.parse(target.data.gatewayJson as string).listeners).toEqual([])
})

it('creates a gateway-scoped Wasm binding with schema config and appends its reference', async () => {
  vi.resetModules()
  const definition = { id: { code: 'wasm.auth', kind: 'named', name: 'jwt' }, display_name: 'JWT', spec: { default_config: { limit: 1 } } }
  api.listPlugins.mockResolvedValue({ version: 4, items: [definition] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: { limit: { type: 'integer', default: 1 } }, required: ['limit'] } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page)
    throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ name: 'gateway-a', editingName: 'gateway-a', createMode: false, version: 4, gatewayJson: '{"keep":true,"plugins":[]}', wasmDefinitionOptions: [{ label: 'wasm.auth · jwt', valueJson: '{"code":"wasm.auth","kind":"named","name":"jwt"}' }], labels: { mini_label_json: 'JSON', route_wasm_binding_empty: 'empty', route_wasm_binding_write_uncertain: 'uncertain', route_wasm_binding_invalid: 'invalid', route_wasm_binding_config: 'config', mini_required: 'required', route_wasm_binding_saved: 'saved' } })
  await target.onAddGatewayWasm()
  expect(target.data.wasmBindingOpen).toBe(true)
  await target.onSaveGatewayWasm()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ version: 4, create: true, plugin: expect.objectContaining({ spec: expect.objectContaining({ binding_scope: 'gateway', binding_owner: 'gateway-a-gateway', binding_base_plugin: 'jwt', plugin_config: { limit: 1 } }) }) }))
  expect(JSON.parse(target.data.gatewayJson as string).plugins).toEqual([expect.objectContaining({ code: 'wasm.auth', kind: 'named', priority: 0 })])
  expect(target.data.version).toBe(5)
})

it('creates a gateway Wasm binding in default mode unless the user selects another mode', async () => {
  vi.resetModules()
  const definition = { id: { code: 'wasm.auth', kind: 'named', name: 'jwt' }, spec: { default_config: { limit: 1 } } }
  api.listPlugins.mockResolvedValue({ version: 4, items: [definition] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: { limit: { type: 'integer' } } } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page) throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ name: 'gateway-a', editingName: 'gateway-a', createMode: false, version: 4, gatewayJson: '{"plugins":[]}', wasmDefinitionOptions: [{ label: 'wasm.auth · jwt', valueJson: JSON.stringify(definition.id) }], labels: { mini_label_json: 'JSON', route_wasm_binding_empty: 'empty', route_wasm_binding_write_uncertain: 'uncertain', route_wasm_binding_invalid: 'invalid', route_wasm_binding_config: 'config', mini_required: 'required', route_wasm_binding_saved: 'saved' } })
  await target.onAddGatewayWasm()
  expect(target.data.wasmBindingMode).toBe('default')
  await target.onSaveGatewayWasm()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ plugin: expect.objectContaining({ spec: expect.objectContaining({ binding_config_mode: 'default', plugin_config: { limit: 1 } }) }) }))
})

it('migrates a legacy shared gateway Wasm binding to the current gateway owner without changing the shared ID', async () => {
  vi.resetModules()
  const definition = { id: { code: 'wasm.auth', kind: 'named', name: 'jwt' }, spec: { default_config: { limit: 1 } } }
  const legacy = { id: { code: 'wasm.auth', kind: 'named', name: 'bind-old' }, spec: { binding_scope: 'gateway', binding_owner: 'gateway', binding_base_plugin: 'jwt', binding_config_mode: 'json', plugin_config: { limit: 6 }, default_config: { limit: 6 }, legacy_field: 'keep' } }
  api.listPlugins.mockResolvedValue({ version: 4, items: [definition, legacy] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: { limit: { type: 'integer' } } } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page) throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ name: 'gateway-a', editingName: 'gateway-a', createMode: false, version: 4, gatewayJson: JSON.stringify({ plugins: [{ ...legacy.id, priority: 14 }] }), pluginItems: [definition, legacy], labels: { mini_label_json: 'JSON', route_wasm_binding_empty: 'empty', route_wasm_binding_write_uncertain: 'uncertain', route_wasm_binding_invalid: 'invalid', route_wasm_binding_config: 'config', mini_required: 'required', route_wasm_binding_saved: 'saved' } })
  await target.onEditGatewayWasm({ currentTarget: { dataset: { index: '0' } } })
  expect(target.data.wasmBindingExistingIdJson).toBe('')
  await target.onSaveGatewayWasm()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ create: true, plugin: expect.objectContaining({ id: expect.objectContaining({ name: expect.not.stringMatching('bind-old') }), spec: expect.objectContaining({ binding_owner: 'gateway-a-gateway', plugin_config: { limit: 6 }, legacy_field: 'keep' }) }) }))
  expect(legacy.spec).toMatchObject({ binding_owner: 'gateway', legacy_field: 'keep', plugin_config: { limit: 6 } })
  expect(JSON.parse(target.data.gatewayJson as string).plugins[0]).toMatchObject({ name: expect.not.stringMatching('bind-old'), priority: 14 })
})

it('edits an existing gateway Wasm binding in place while preserving chain priority', async () => {
  vi.resetModules()
  const definition = { id: { code: 'wasm.auth', kind: 'named', name: 'jwt' }, spec: { default_config: { limit: 1 } } }
  const binding = { id: { code: 'wasm.auth', kind: 'named', name: 'bind-gateway' }, spec: { binding_scope: 'gateway', binding_owner: 'gateway-a-gateway', binding_base_plugin: 'jwt', binding_config_mode: 'json', plugin_config: { limit: 2 } } }
  api.listPlugins.mockResolvedValue({ version: 4, items: [definition, binding] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: { limit: { type: 'integer' } } } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page) throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ name: 'gateway-a', editingName: 'gateway-a', createMode: false, version: 4, gatewayJson: JSON.stringify({ plugins: [{ ...binding.id, priority: 13 }] }), labels: { mini_label_json: 'JSON', route_wasm_binding_empty: 'empty', route_wasm_binding_write_uncertain: 'uncertain', route_wasm_binding_invalid: 'invalid', route_wasm_binding_config: 'config', mini_required: 'required', route_wasm_binding_saved: 'saved' } })
  await target.onEditGatewayWasm({ currentTarget: { dataset: { index: 0 } } })
  expect(target.data.wasmBindingOpen).toBe(true)
  await target.onSaveGatewayWasm()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ version: 4, create: false, plugin: expect.objectContaining({ id: binding.id }) }))
  expect(JSON.parse(target.data.gatewayJson as string).plugins).toEqual([{ ...binding.id, priority: 13 }])
})

it('blocks a gateway Wasm save when the schema version does not match the gateway draft', async () => {
  vi.resetModules()
  api.pluginUpsert.mockClear()
  api.listPlugins.mockResolvedValue({ version: 4, items: [{ id: { code: 'wasm.auth', kind: 'named', name: 'jwt' }, spec: {} }] })
  api.wasmSchema.mockResolvedValue({ version: 3, schema: { type: 'object', properties: {} } })
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page) throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ name: 'gateway-a', editingName: 'gateway-a', createMode: false, version: 4, wasmDefinitionOptions: [{ label: 'wasm.auth · jwt', valueJson: '{"code":"wasm.auth","kind":"named","name":"jwt"}' }], labels: { mini_label_json: 'JSON', route_wasm_binding_empty: 'empty', route_wasm_binding_write_uncertain: 'uncertain' } })
  await target.onAddGatewayWasm()
  expect(target.data.wasmBindingOpen).toBe(false)
  expect(target.data.wasmVersionUncertain).toBe(true)
  expect(api.pluginUpsert).not.toHaveBeenCalled()
})

it('edits XML Wasm definition config as raw text and preserves XML mode', async () => {
  vi.resetModules()
  api.pluginUpsert.mockClear()
  const definition = { id: { code: 'wasm.auth', kind: 'named', name: 'jwt' }, spec: { plugin_config: '<config><limit>2</limit></config>', binding_config_mode: 'xml' } }
  api.listPlugins.mockResolvedValue({ version: 4, items: [definition] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: {} } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page) throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ name: 'gateway-a', editingName: 'gateway-a', createMode: false, version: 4, wasmDefinitionOptions: [{ label: 'wasm.auth · jwt', valueJson: '{"code":"wasm.auth","kind":"named","name":"jwt"}' }], labels: { mini_label_json: 'JSON', route_wasm_binding_empty: 'empty', route_wasm_binding_write_uncertain: 'uncertain', route_wasm_binding_invalid: 'invalid', route_wasm_binding_config: 'config', mini_required: 'required', route_wasm_binding_saved: 'saved' } })
  await target.onAddGatewayWasm()
  expect(target.data.wasmBindingConfigEditable).toBe(true)
  target.onWasmBindingJsonInput({ detail: { value: '<config><limit>9</limit></config>' } })
  await target.onSaveGatewayWasm()
  expect(api.pluginUpsert).toHaveBeenCalledWith(expect.objectContaining({ plugin: expect.objectContaining({ spec: expect.objectContaining({ plugin_config: '<config><limit>9</limit></config>', binding_config_mode: 'xml' }) }) }))
})

it('blocks retry after an ambiguous gateway Wasm write failure', async () => {
  vi.resetModules()
  api.pluginUpsert.mockClear()
  const definition = { id: { code: 'wasm.auth', kind: 'named', name: 'jwt' }, spec: { default_config: {} } }
  api.listPlugins.mockResolvedValue({ version: 4, items: [definition] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: {} } })
  api.pluginUpsert.mockRejectedValue(new Error('connection closed'))
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page) throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ name: 'gateway-a', editingName: 'gateway-a', createMode: false, version: 4, gatewayJson: '{"plugins":[]}', wasmDefinitionOptions: [{ label: 'wasm.auth · jwt', valueJson: '{"code":"wasm.auth","kind":"named","name":"jwt"}' }], labels: { mini_label_json: 'JSON', route_wasm_binding_empty: 'empty', route_wasm_binding_write_uncertain: 'uncertain', route_wasm_binding_invalid: 'invalid', route_wasm_binding_config: 'config', mini_required: 'required', route_wasm_binding_saved: 'saved' } })
  await target.onAddGatewayWasm()
  await target.onSaveGatewayWasm()
  expect(target.data.wasmVersionUncertain).toBe(true)
  const attempts = api.pluginUpsert.mock.calls.length
  await target.onSaveGatewayWasm()
  expect(api.pluginUpsert).toHaveBeenCalledTimes(attempts)
})

it('does not write a gateway Wasm instance while the gateway JSON draft is invalid', async () => {
  vi.resetModules()
  api.pluginUpsert.mockClear()
  const definition = { id: { code: 'wasm.auth', kind: 'named', name: 'jwt' }, spec: { default_config: {} } }
  api.listPlugins.mockResolvedValue({ version: 4, items: [definition] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: {} } })
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page) throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ name: 'gateway-a', editingName: 'gateway-a', createMode: false, version: 4, gatewayJson: '{invalid', gatewaySchemaInvalid: true, wasmDefinitionOptions: [{ label: 'wasm.auth · jwt', valueJson: '{"code":"wasm.auth","kind":"named","name":"jwt"}' }], labels: { mini_label_json: 'Invalid gateway JSON', route_wasm_binding_empty: 'empty', route_wasm_binding_write_uncertain: 'uncertain', route_wasm_binding_invalid: 'invalid', route_wasm_binding_config: 'config', mini_required: 'required' } })
  await target.onAddGatewayWasm()
  await target.onSaveGatewayWasm()
  expect(api.pluginUpsert).not.toHaveBeenCalled()
})


it('locks a create draft name after a scoped binding and blocks clipboard renaming until removal', async () => {
  vi.clearAllMocks()
  const definition = { id: { code: 'wasm.auth', kind: 'named', name: 'jwt' }, spec: { default_config: { limit: 1 } } }
  api.listPlugins.mockResolvedValue({ version: 4, items: [definition] })
  api.wasmSchema.mockResolvedValue({ version: 4, schema: { type: 'object', properties: {} } })
  api.pluginUpsert.mockResolvedValue({ version: 5 })
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page) throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ name: 'gateway-a', editingName: '', createMode: true, version: 4, gatewayJson: '{"plugins":[]}', wasmDefinitionOptions: [{ label: 'jwt', valueJson: JSON.stringify(definition.id) }], labels: { mini_label_json: 'JSON', wasm_gateway_name_locked: 'Remove scoped bindings before renaming' } })
  await target.onAddGatewayWasm()
  await target.onSaveGatewayWasm()
  target.onNameInput({ detail: { value: 'gateway-b' } })
  expect(target.data.name).toBe('gateway-a')
  expect(target.data.error).toBe('Remove scoped bindings before renaming')
  const boundJson = target.data.gatewayJson
  vi.stubGlobal('wx', { showModal: (options: { success: (result: { confirm: boolean }) => void }) => options.success({ confirm: true }), getClipboardData: (options: { success: (result: { data: string }) => void }) => options.success({ data: '{"name":"gateway-b","plugins":[]}' }) })
  await target.onPasteJson()
  expect(target.data.name).toBe('gateway-a')
  expect(target.data.gatewayJson).toBe(boundJson)
  target.onRemoveBinding({ currentTarget: { dataset: { index: 0 } } })
  target.onNameInput({ detail: { value: 'gateway-b' } })
  expect(target.data.name).toBe('gateway-b')
})

it('rejects a create save when an imported binding belongs to another gateway', async () => {
  vi.clearAllMocks()
  const binding = { id: { code: 'wasm', kind: 'named', name: 'bind-v2-existing' }, spec: { binding_scope: 'gateway', binding_gateway: 'gateway-a', binding_owner: 'gateway-a-gateway', binding_base_plugin: 'auth' } }
  let page: GatewayPage | undefined
  vi.stubGlobal('Page', (options: GatewayPage) => { page = options })
  await import('../miniprogram/pages/gateways/index')
  if (!page) throw new Error('gateway page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ name: 'gateway-b', createMode: true, version: 5, gatewayJson: JSON.stringify({ plugins: [binding.id], listeners: [] }), pluginItems: [binding], listenerRows: [], labels: { mini_label_json: 'JSON', wasm_gateway_name_locked: 'Remove scoped bindings before renaming' } })
  await target.onSave()
  expect(api.upsert).not.toHaveBeenCalled()
  expect(target.data.error).toBe('Remove scoped bindings before renaming')
  expect(target.data.createMode).toBe(true)
})
