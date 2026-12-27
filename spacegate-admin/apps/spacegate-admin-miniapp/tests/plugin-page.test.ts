import { afterEach, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  list: vi.fn(),
  catalog: vi.fn(),
  attrAll: vi.fn(),
  schema: vi.fn(),
  upsert: vi.fn(),
  delete: vi.fn(),
  refresh: vi.fn(),
  previewWasmSchema: vi.fn(),
  names: vi.fn().mockResolvedValue({ items: [], version: 0 }),
  gatewayGet: vi.fn(),
  gatewayUpsert: vi.fn(),
}))
vi.mock('../miniprogram/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../miniprogram/lib/api')>()
  return { ...actual, spacegate: { plugin: api, config: { names: api.names }, gateway: { get: api.gatewayGet, upsert: api.gatewayUpsert } } }
})

interface PluginPage {
  data: Record<string, any> & {
    pluginRows: Array<{ code: string, kind: string, idJson: string, preview: string, specJson: string, name?: string, uid?: string, displayName?: string }>
    visiblePluginRows: Array<{ code: string, kind: string, idJson: string, preview: string, specJson: string, name?: string, uid?: string, displayName?: string }>
  }
  setData: (patch: Record<string, unknown>) => void
  load: (refreshDraftVersion?: boolean) => Promise<void>
  onSchema: () => Promise<void>
  onApplySchemaExample: () => void
  onCopySchemaExample: () => void
  onSpecFieldInput: (event: { currentTarget: { dataset: { index: number } }, detail: { value: string } }) => void
  onSave: () => Promise<void>
  onSelectPlugin: (event: { currentTarget: { dataset: { index: number } } }) => Promise<void>
  mayDiscard: () => Promise<boolean>
  onToggleAdvancedJson: () => Promise<void>
  onStartCreateWasm: () => Promise<void>
  onWasmDefinitionPreview: () => Promise<void>
  onRefresh: () => Promise<void>
  onLoad: (options: { pluginId?: string }) => void
  onBack: () => Promise<void>
  onDelete: () => Promise<void>
  onFilterInput: (event: { detail: { value: string } }) => void
  onCopyPluginLink: (event: { currentTarget: { dataset: { url: string } } }) => void
  onOpenInstances: () => void
  onCodeInput: (event: { detail: { value: string } }) => void | Promise<void>
  onWasmGatewayToggle: (event: { currentTarget: { dataset: { index: number } }, detail: { value: boolean } }) => Promise<void>
  onEditWasmCard: (event: { currentTarget: { dataset: { index: number } } }) => Promise<void>
}

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

it('refreshes the server plugin cache before reloading the miniapp plugin directory', async () => {
  vi.resetModules()
  api.refresh.mockResolvedValue({ version: 12 })
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => {
    page = options
  })
  await import('../miniprogram/pages/plugins/index')
  if (!page)
    throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.load = vi.fn().mockResolvedValue(undefined)

  await target.onRefresh()

  expect(api.refresh).toHaveBeenCalledOnce()
  expect(target.data.version).toBe(12)
  expect(target.load).toHaveBeenCalledWith(true)
  expect(target.data.error).toBe('')
})

it('opens the requested plugin instance from a binding detail link after loading the directory', async () => {
  vi.resetModules()
  api.upsert.mockReset().mockResolvedValue({ version: 10 })
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  const id = { code: 'auth', kind: 'named', name: 'shared' }
  api.list.mockResolvedValue({ version: 9, items: [
    { code: 'wasm.bind', kind: 'named', name: 'binding', spec: { binding_scope: 'route' } },
    { id, display_name: 'Shared auth', spec: { enabled: true } },
    { code: 'auth', kind: 'named', name: 'other', display_name: 'Other auth', spec: {} },
  ] })
  api.catalog.mockResolvedValue({ items: ['auth'], version: 9 })
  api.schema.mockResolvedValue({ schema: { type: 'object', properties: { enabled: { type: 'boolean' } } }, version: 9 })
  await import('../miniprogram/pages/plugins/index')
  if (!page)
    throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)

  target.onLoad({ pluginId: JSON.stringify(id) })
  await target.load()

  expect(target.data.editingIdJson).toBe(JSON.stringify(id))
  expect(target.data.displayName).toBe('Shared auth')
  expect(target.data.createMode).toBe(false)
  expect(target.data.specFields).toMatchObject([{ kind: 'boolean', checked: true }])
  expect(target.data.openedFromBinding).toBe(true)
  target.data.displayName = ''
  await target.onSave()
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({ plugin: expect.objectContaining({ displayName: '' }) }))
  const state = await import('../miniprogram/lib/state')
  expect(state.takePluginConfigRevision()).toBe(10)
  const navigateBack = vi.fn()
  vi.stubGlobal('wx', { navigateBack })
  await target.onBack()
  expect(navigateBack).toHaveBeenCalledWith({ delta: 1 })
})

it('lists flattened Rust plugin identities including singleton instances', async () => {
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  api.list.mockResolvedValue({ version: 7, items: [
    { code: 'auth', kind: 'named', name: 'primary', display_name: 'Primary', spec: {} },
    { code: 'singleton', kind: 'mono', spec: {} },
  ] })
  api.catalog.mockResolvedValue({ items: ['auth', 'singleton'], version: 7 })
  await import('../miniprogram/pages/plugins/index')
  if (!page)
    throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  await target.load()
  expect(target.data.pluginRows.map(row => JSON.parse(row.idJson))).toEqual([
    { code: 'auth', kind: 'named', name: 'primary' },
    { code: 'singleton', kind: 'mono' },
  ])
  api.schema.mockResolvedValue({ schema: { type: 'object', properties: {} } })
  await target.onSelectPlugin({ currentTarget: { dataset: { index: 1 } } })
  expect(target.data.editingIdJson).toBe('{"code":"singleton","kind":"mono"}')
  expect(target.data.kindIndex).toBe(2)
})

it('loads native plugin metadata for display without showing Wasm entries as native cards', async () => {
  vi.resetModules()
  api.attrAll.mockReset().mockResolvedValue({ items: [
    { code: 'auth', mono: false, meta: { title: 'Auth', description: 'Authentication', homepage: 'https://example.com' } },
    { code: 'wasm.ext', mono: false, meta: { title: 'Wasm extension' } },
  ] })
  api.list.mockResolvedValue({ version: 3, items: [] })
  api.catalog.mockResolvedValue({ items: ['auth', 'wasm.ext'], version: 3 })
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  await import('../miniprogram/pages/plugins/index')
  if (!page)
    throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)

  await target.load()

  expect(target.data.pluginAttributes).toEqual([{ code: 'auth', title: 'Auth', version: '', description: 'Authentication', authors: '', homepage: 'https://example.com', repository: '', mono: false }])
})

it('copies native plugin homepage and repository links in the miniapp', async () => {
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  await import('../miniprogram/pages/plugins/index')
  if (!page)
    throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  const setClipboardData = vi.fn((options: { data: string, success?: () => void }) => options.success?.())
  const showToast = vi.fn()
  vi.stubGlobal('wx', { setClipboardData, showToast })

  target.onCopyPluginLink({ currentTarget: { dataset: { url: 'https://example.com/plugin' } } })
  target.onCopyPluginLink({ currentTarget: { dataset: { url: 'https://github.com/example/plugin' } } })

  expect(setClipboardData.mock.calls.map(([options]) => options.data)).toEqual([
    'https://example.com/plugin',
    'https://github.com/example/plugin',
  ])
  expect(showToast).toHaveBeenCalledTimes(2)
})

it('opens native instance management from the plugin page', async () => {
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  await import('../miniprogram/pages/plugins/index')
  if (!page)
    throw new Error('plugin page was not registered')
  const navigateTo = vi.fn()
  vi.stubGlobal('wx', { navigateTo })

  page.onOpenInstances()

  expect(navigateTo).toHaveBeenCalledWith({ url: '/pages/instances/index' })
})

it('filters native plugin instances by a trimmed case-insensitive name or display name', async () => {
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  await import('../miniprogram/pages/plugins/index')
  if (!page)
    throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.data.pluginRows = [
    { code: 'auth', kind: 'named', idJson: '{}', preview: '{}', specJson: '{}', name: 'primary', displayName: 'Production Auth' },
    { code: 'metrics', kind: 'named', idJson: '{}', preview: '{}', specJson: '{}', name: 'edge', displayName: 'Edge Metrics' },
  ]
  target.data.pluginAttributes = []
  target.data.wasmCards = []

  target.onFilterInput({ detail: { value: '  production auth  ' } })

  expect(target.data.filterCode).toBe('  production auth  ')
  expect(target.data.visiblePluginRows.map(row => row.name)).toEqual(['primary'])
})

it('loads the native schema and defaults automatically when creating an instance by plugin code', async () => {
  vi.resetModules()
  api.schema.mockReset().mockResolvedValue({ schema: { type: 'object', properties: { endpoint: { type: 'string', default: 'https://gateway.test' } } } })
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  await import('../miniprogram/pages/plugins/index')
  if (!page) throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.data.labels = { mini_label_spec: 'Plugin spec' }
  target.data.pluginAttributes = [{ code: 'auth', mono: false }, { code: 'metrics', mono: true }]
  await target.onCodeInput({ detail: { value: 'auth' } })
  expect(api.schema).toHaveBeenCalledWith('auth')
  expect(target.data.name).toBe('new-instance')
  expect(JSON.parse(target.data.specJson)).toEqual({ endpoint: 'https://gateway.test' })
  expect(target.data.specFields).toMatchObject([{ path: ['endpoint'], text: 'https://gateway.test' }])
  api.schema.mockResolvedValue({ schema: { type: 'object', properties: {} } })
  await target.onCodeInput({ detail: { value: 'metrics' } })
  expect(target.data.kindIndex).toBe(2)
  expect(target.data.name).toBe('')
})

it('ignores an older native schema response after the plugin code changes again', async () => {
  vi.resetModules()
  const pending = new Map<string, (value: { schema: unknown }) => void>()
  api.schema.mockReset().mockImplementation((code: string) => new Promise(resolve => pending.set(code, resolve)))
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  await import('../miniprogram/pages/plugins/index')
  if (!page) throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.data.labels = { mini_label_spec: 'Plugin spec' }
  const oldRequest = target.onCodeInput({ detail: { value: 'old-plugin' } })
  const currentRequest = target.onCodeInput({ detail: { value: 'current-plugin' } })
  pending.get('current-plugin')?.({ schema: { type: 'object', properties: { source: { type: 'string', default: 'current' } } } })
  await currentRequest
  pending.get('old-plugin')?.({ schema: { type: 'object', properties: { source: { type: 'string', default: 'stale' } } } })
  await oldRequest
  expect(target.data.code).toBe('current-plugin')
  expect(JSON.parse(target.data.specJson)).toEqual({ source: 'current' })
})

it('applies and copies the native schema example from the plugin form', async () => {
  vi.resetModules()
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  api.schema.mockResolvedValue({ schema: { type: 'object', properties: { endpoint: { type: 'string', example: 'https://example.test' } } } })
  await import('../miniprogram/pages/plugins/index')
  if (!page) throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.data.code = 'proxy'
  target.data.specJson = '{}'
  target.data.labels = { mini_label_spec: 'Plugin spec', mini_schema_example_applied: 'Example applied' }
  await target.onSchema()
  expect(JSON.parse(target.data.schemaExampleJson)).toEqual({ endpoint: 'https://example.test' })
  target.onApplySchemaExample()
  expect(JSON.parse(target.data.specJson)).toEqual({ endpoint: 'https://example.test' })
  const setClipboardData = vi.fn((options: { data: string, success: () => void }) => options.success())
  vi.stubGlobal('wx', { setClipboardData })
  target.data.labels.mini_schema_example_copied = 'Example copied'
  target.onCopySchemaExample()
  expect(setClipboardData).toHaveBeenCalledWith(expect.objectContaining({ data: '{\n  "endpoint": "https://example.test"\n}' }))
})

it('enables a Wasm definition on the selected gateway with the latest gateway version', async () => {
  vi.resetModules()
  api.gatewayUpsert.mockReset()
  api.upsert.mockReset().mockResolvedValue({ version: 12 })
  api.upsert.mockReset().mockResolvedValue({ version: 12 })
  api.names.mockResolvedValue({ items: ['edge'], version: 7 })
  api.list.mockResolvedValue({ version: 11, items: [{ code: 'wasm.auth', kind: 'named', name: 'auth', display_name: 'Auth extension', spec: { priority: 4 } }] })
  api.catalog.mockResolvedValue({ items: ['wasm.auth'], version: 7 })
  let gateway = { name: 'edge', plugins: [{ code: 'native-auth', kind: 'named', name: 'main' }], listeners: [{ port: 9000 }] }
  api.gatewayGet.mockImplementation(async () => ({ gateway, version: 11 }))
  api.gatewayUpsert.mockImplementation(async (input: { gateway: typeof gateway }) => { gateway = input.gateway; return { version: 13 } })
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  await import('../miniprogram/pages/plugins/index')
  if (!page) throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.data.labels = { mini_wasm_instance_description: 'Wasm instance', mini_wasm_gateway_reload_hint: 'Reload required' }
  await target.load()
  expect(target.data.wasmCards).toMatchObject([{ title: 'Auth extension', enabled: false }])
  await target.onWasmGatewayToggle({ currentTarget: { dataset: { index: 0 } }, detail: { value: true } })
  expect(api.gatewayUpsert).toHaveBeenCalledWith(expect.objectContaining({ name: 'edge', version: 12, create: false }))
  expect(gateway.plugins).toEqual([
    { code: 'native-auth', kind: 'named', name: 'main' },
    { code: 'wasm.auth', kind: 'named', name: expect.stringMatching(/^bind-v2-/), priority: 0 },
  ])
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({ version: 11, create: true, plugin: expect.objectContaining({ spec: expect.objectContaining({ binding_gateway: 'edge', binding_scope: 'gateway', binding_config_mode: 'default' }) }) }))
  expect(target.data.wasmGatewayHint).toBe('Reload required')
})

it('disables only the selected Wasm reference and preserves other gateway bindings', async () => {
  vi.resetModules()
  api.gatewayUpsert.mockReset()
  api.upsert.mockReset().mockResolvedValue({ version: 12 })
  api.names.mockResolvedValue({ items: ['edge'], version: 7 })
  api.list.mockResolvedValue({ version: 11, items: [{ code: 'wasm.auth', kind: 'named', name: 'auth', spec: { priority: 4 } }] })
  api.catalog.mockResolvedValue({ items: ['wasm.auth'], version: 7 })
  let gateway = {
    name: 'edge',
    preserved: { owner: 'operator' },
    plugins: [
      { code: 'native-auth', kind: 'named', name: 'main', priority: 5 },
      { code: 'wasm.auth', kind: 'named', name: 'auth', priority: 9 },
    ],
  }
  api.gatewayGet.mockImplementation(async () => ({ gateway, version: 11 }))
  api.gatewayUpsert.mockImplementation(async (input: { gateway: typeof gateway }) => { gateway = input.gateway; return { version: 12 } })
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  await import('../miniprogram/pages/plugins/index')
  if (!page)
    throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.data.labels = { mini_wasm_instance_description: 'Wasm plugin instance', mini_wasm_gateway_reload_hint: 'Reload required' }
  await target.load()
  expect(target.data.wasmCards).toMatchObject([{ enabled: true }])

  await target.onWasmGatewayToggle({ currentTarget: { dataset: { index: 0 } }, detail: { value: false } })

  expect(api.gatewayUpsert).toHaveBeenCalledWith(expect.objectContaining({
    name: 'edge',
    version: 11,
    create: false,
    gateway: expect.objectContaining({
      preserved: { owner: 'operator' },
      plugins: [{ code: 'native-auth', kind: 'named', name: 'main', priority: 5 }],
    }),
  }))
  expect(gateway.plugins).toEqual([{ code: 'native-auth', kind: 'named', name: 'main', priority: 5 }])
})

it('rolls back a newly created Wasm binding instance when the gateway reference update fails', async () => {
  vi.resetModules()
  api.upsert.mockReset().mockResolvedValue({ version: 12 })
  api.delete.mockReset().mockResolvedValue({ version: 13 })
  api.names.mockResolvedValue({ items: ['edge'], version: 7 })
  api.list.mockResolvedValue({ version: 11, items: [{ code: 'wasm.auth', kind: 'named', name: 'auth', spec: {} }] })
  api.catalog.mockResolvedValue({ items: ['wasm.auth'], version: 7 })
  const gateway = { name: 'edge', plugins: [] as Array<Record<string, unknown>> }
  api.gatewayGet.mockResolvedValue({ gateway, version: 11 })
  api.gatewayUpsert.mockReset().mockRejectedValue(new Error('gateway validation failed'))
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  await import('../miniprogram/pages/plugins/index')
  if (!page) throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.data.labels = {
    mini_wasm_instance_description: 'Wasm instance',
    mini_wasm_gateway_binding_partial: 'Binding saved; gateway reference failed.',
    mini_wasm_gateway_binding_rolled_back: 'Binding rolled back after gateway failure.',
  }
  await target.load()
  await target.onWasmGatewayToggle({ currentTarget: { dataset: { index: 0 } }, detail: { value: true } })
  expect(api.gatewayUpsert).toHaveBeenCalledTimes(1)
  expect(api.delete).toHaveBeenCalledWith(expect.objectContaining({
    version: 12,
    id: expect.objectContaining({ code: 'wasm.auth', kind: 'named', name: expect.stringMatching(/^bind-v2-/) }),
  }))
  expect(gateway.plugins).toEqual([])
  expect(target.data.wasmCards).toMatchObject([{ enabled: false }])
  expect(target.data.error).toContain('Binding rolled back after gateway failure.')
})

it('reports a partial binding error when both gateway update and orphan rollback fail', async () => {
  vi.resetModules()
  api.upsert.mockReset().mockResolvedValue({ version: 12 })
  api.delete.mockReset().mockRejectedValue(new Error('rollback conflict'))
  api.names.mockResolvedValue({ items: ['edge'], version: 7 })
  api.list.mockResolvedValue({ version: 11, items: [{ code: 'wasm.auth', kind: 'named', name: 'auth', spec: {} }] })
  api.catalog.mockResolvedValue({ items: ['wasm.auth'], version: 7 })
  const gateway = { name: 'edge', plugins: [] as Array<Record<string, unknown>> }
  api.gatewayGet.mockResolvedValue({ gateway, version: 11 })
  api.gatewayUpsert.mockReset().mockRejectedValue(new Error('stale gateway version'))
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  await import('../miniprogram/pages/plugins/index')
  if (!page) throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.data.labels = {
    mini_wasm_instance_description: 'Wasm instance',
    mini_wasm_gateway_binding_partial: 'Binding saved; gateway reference failed.',
    mini_wasm_gateway_binding_rolled_back: 'Binding rolled back after gateway failure.',
  }
  await target.load()
  await target.onWasmGatewayToggle({ currentTarget: { dataset: { index: 0 } }, detail: { value: true } })
  expect(api.gatewayUpsert).toHaveBeenCalledTimes(1)
  expect(api.delete).toHaveBeenCalledTimes(1)
  expect(gateway.plugins).toEqual([])
  expect(target.data.wasmCards).toMatchObject([{ enabled: false }])
  expect(target.data.error).toContain('Binding saved; gateway reference failed.')
})

it('redacts Wasm credentials and HTTP header values from the plugin list preview', async () => {
  vi.resetModules()
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  api.list.mockResolvedValue({ version: 7, items: [{
    code: 'wasm', kind: 'named', name: 'auth', display_name: 'Auth',
    spec: { oci_auth: { registry: 'registry.example', username: 'robot', password: 'password-value', bearer_token: 'bearer-value', identity_token: 'identity-value' }, http_headers: { Authorization: 'header-value', 'X-Token': 'header-token' } },
  }] })
  api.catalog.mockResolvedValue({ items: ['wasm'] })
  await import('../miniprogram/pages/plugins/index')
  if (!page) throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  await target.load()
  const preview = target.data.pluginRows[0].preview
  expect(preview).toContain('registry.example')
  expect(preview).not.toContain('password-value')
  expect(preview).not.toContain('bearer-value')
  expect(preview).not.toContain('identity-value')
  expect(preview).not.toContain('header-value')
  expect(preview).not.toContain('header-token')
  expect(preview).toContain('[redacted]')
})

it('keeps a credential-bearing Wasm spec collapsed until the user confirms revealing it', async () => {
  vi.resetModules()
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  await import('../miniprogram/pages/plugins/index')
  if (!page) throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.data.pluginRows = [{
    code: 'wasm', kind: 'named', idJson: '{"code":"wasm","kind":"named","name":"auth"}',
    preview: '', specJson: '{"oci_auth":{"password":"secret"}}',
  }]
  vi.spyOn(target, 'mayDiscard').mockResolvedValue(true)
  await target.onSelectPlugin({ currentTarget: { dataset: { index: 0 } } })
  expect(target.data.specHasSecrets).toBe(true)
  expect(target.data.showAdvancedJson).toBe(false)
  const showModal = vi.fn((options: { success: (result: { confirm: boolean }) => void }) => options.success({ confirm: false }))
  vi.stubGlobal('wx', { showModal })
  await target.onToggleAdvancedJson()
  expect(target.data.showAdvancedJson).toBe(false)
  showModal.mockImplementation(options => options.success({ confirm: true }))
  await target.onToggleAdvancedJson()
  expect(target.data.showAdvancedJson).toBe(true)
  expect(showModal).toHaveBeenCalledTimes(2)
})

it('edits plugin runtime spec from its schema and saves the native form value', async () => {
  vi.resetModules()
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  api.schema.mockResolvedValue({ schema: {
    type: 'object',
    properties: {
      enabled: { type: 'boolean', default: true, title: 'Enabled' },
      timeout: { type: 'integer', default: 30, title: 'Timeout' },
    },
  } })
  api.upsert.mockResolvedValue({ version: 8 })
  await import('../miniprogram/pages/plugins/index')
  if (!page)
    throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.data.code = 'auth'
  target.data.specJson = '{"custom":true}'
  target.data.createMode = true
  target.data.kindIndex = 2
  target.data.draftVersion = 7
  target.data.displayName = ''
  target.data.labels = { mini_required: 'Required', mini_label_spec: 'Spec' }
  await target.onSchema()
  expect(target.data.specFields.map((field: { label: string }) => field.label)).toContain('Enabled')
  target.onSpecFieldInput({ currentTarget: { dataset: { index: 1 } }, detail: { value: '45' } })
  await target.onSave()
  expect(api.upsert).toHaveBeenCalledWith(expect.objectContaining({
    plugin: expect.objectContaining({ id: { code: 'auth', kind: 'mono' }, spec: { custom: true, enabled: true, timeout: 45 } }),
  }))
})

it('blocks creating a second mono plugin instance with the same code', async () => {
  vi.resetModules()
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  api.upsert.mockClear()
  await import('../miniprogram/pages/plugins/index')
  if (!page) throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({
    createMode: true, kindIndex: 2, code: 'singleton', specJson: '{}', draftVersion: 5,
    pluginRows: [{ code: 'singleton', kind: 'mono', idJson: '{"code":"singleton","kind":"mono"}', name: 'singleton', uid: '', displayName: '', preview: '', specJson: '{}' }],
    labels: { mini_required: 'Required', mini_label_spec: 'Spec', mini_plugin_mono_hint: 'Mono plugins have one instance; edit the existing instance.' },
  })

  await target.onSave()

  expect(api.upsert).not.toHaveBeenCalled()
  expect(target.data.error).toBe('Mono plugins have one instance; edit the existing instance.')
})

it('creates a custom Wasm definition from its dedicated fields using the plugin contract', async () => {
  vi.resetModules()
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  api.upsert.mockResolvedValue({ version: 8 })
  await import('../miniprogram/pages/plugins/index')
  if (!page) throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  vi.spyOn(target, 'mayDiscard').mockResolvedValue(true)
  await target.onStartCreateWasm()
  target.data.wasmDraft = {
    ...target.data.wasmDraft,
    instanceName: 'custom-auth', imageUrl: 'oci://registry.example/auth:v1',
    phase: 'AUTHN', ociPassword: 'private-password',
  }
  target.data.draftVersion = 7
  target.data.labels = { mini_required: 'Required', mini_label_spec: 'Spec' }
  await target.onSave()
  expect(api.upsert).toHaveBeenCalledWith({
    plugin: {
      id: { code: 'wasm', kind: 'named', name: 'custom-auth' },
      spec: expect.objectContaining({ phase: 'AUTHN', image_url: 'oci://registry.example/auth:v1', oci_auth: { password: 'private-password' } }),
    },
    version: 7,
    create: true,
  })
})

it('opens a saved Wasm definition in the dedicated editor and hydrates masked credential fields', async () => {
  vi.resetModules()
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  await import('../miniprogram/pages/plugins/index')
  if (!page) throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  vi.spyOn(target, 'mayDiscard').mockResolvedValue(true)
  target.data.pluginRows = [{
    code: 'wasm', kind: 'named', idJson: '{"code":"wasm","kind":"named","name":"custom-auth"}',
    name: 'custom-auth', uid: '', displayName: 'Custom Auth', preview: '',
    specJson: JSON.stringify({ image_url: 'oci://registry.example/auth:v1', oci_auth: { password: 'saved-password' }, http_headers: { Authorization: 'Bearer saved-header' } }),
  }]
  await target.onSelectPlugin({ currentTarget: { dataset: { index: 0 } } })
  expect(target.data.wasmDefinitionMode).toBe(true)
  expect(target.data.wasmDraft).toMatchObject({
    instanceName: 'custom-auth', imageUrl: 'oci://registry.example/auth:v1', ociPassword: 'saved-password',
    httpHeaders: [{ name: 'Authorization', value: 'Bearer saved-header' }],
  })
})

it('sends Wasm preview credentials only through the schema preview request', async () => {
  vi.resetModules()
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  await import('../miniprogram/pages/plugins/index')
  if (!page) throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  api.upsert.mockClear()
  api.previewWasmSchema.mockResolvedValue({ schema: { type: 'object' }, version: 4 })
  target.setData({ wasmDraft: {
    imageUrl: 'oci://registry.example/private:v2', schemaPath: 'schema.json',
    ociRegistry: 'registry.example', ociUsername: 'robot', ociPassword: 'secret', ociBearerToken: 'bearer', ociIdentityToken: '',
    httpHeaders: [{ name: 'Authorization', value: 'Bearer header-secret' }],
  } })

  await target.onWasmDefinitionPreview()

  expect(api.previewWasmSchema).toHaveBeenCalledWith({
    imageUrl: 'oci://registry.example/private:v2', schemaPath: 'schema.json',
    httpHeaders: { Authorization: 'Bearer header-secret' },
    ociAuth: { registry: 'registry.example', username: 'robot', password: 'secret', bearer_token: 'bearer' },
  })
  expect(api.upsert).not.toHaveBeenCalled()
})

it('syncs dependent Wasm bindings after the base definition write using each returned version', async () => {
  vi.resetModules()
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  api.upsert.mockReset().mockResolvedValueOnce({ version: 8 }).mockResolvedValueOnce({ version: 9 })
  api.list.mockResolvedValue({ version: 9, items: [] })
  api.catalog.mockResolvedValue({ items: ['wasm'] })
  await import('../miniprogram/pages/plugins/index')
  if (!page) throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.data.wasmDefinitionMode = true
  target.data.createMode = false
  target.data.name = 'base-auth'
  target.data.editingIdJson = '{"code":"wasm","kind":"named","name":"base-auth"}'
  target.data.specJson = JSON.stringify({ image_url: 'oci://old/image:v1', phase: 'AUTHN' })
  target.data.wasmDraft = {
    ...target.data.wasmDraft,
    instanceName: 'base-auth', imageUrl: 'oci://new/image:v2', phase: 'AUTHZ',
  }
  target.data.pluginRows = [{
    code: 'wasm', kind: 'named', idJson: '{"code":"wasm","kind":"named","name":"route-binding"}',
    name: 'route-binding', uid: '', displayName: 'Route binding', preview: '',
    specJson: JSON.stringify({ image_url: 'oci://old/image:v1', phase: 'AUTHN', binding_scope: 'route', binding_base_plugin: 'base-auth', binding_owner: 'route-a', default_config: { issuer: 'route.example' }, plugin_config: { issuer: 'route.example' } }),
  }]
  target.data.draftVersion = 7
  target.data.version = 7
  target.data.labels = { mini_wasm_saved_reload_hint: 'Reload', mini_wasm_write_uncertain: 'Refresh', mini_wasm_update_partial: 'Partial' }
  await target.onSave()
  expect(api.upsert).toHaveBeenNthCalledWith(1, expect.objectContaining({ version: 7, create: false }))
  expect(api.upsert).toHaveBeenNthCalledWith(2, {
    plugin: expect.objectContaining({
      id: { code: 'wasm', kind: 'named', name: 'route-binding' },
      spec: expect.objectContaining({ image_url: 'oci://new/image:v2', phase: 'AUTHZ', binding_owner: 'route-a', default_config: { issuer: 'route.example' } }),
    }),
    version: 8,
    create: false,
  })
  expect(target.data.draftVersion).toBe(9)
})

it('blocks Wasm retries after a partial source sync until the list is refreshed', async () => {
  vi.resetModules()
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  api.upsert.mockReset().mockResolvedValueOnce({ version: 8 }).mockRejectedValueOnce(new Error('binding write failed'))
  api.list.mockResolvedValue({ version: 9, items: [] })
  api.catalog.mockResolvedValue({ items: ['wasm'] })
  api.refresh.mockResolvedValue({ version: 9 })
  await import('../miniprogram/pages/plugins/index')
  if (!page) throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.data.wasmDefinitionMode = true
  target.data.createMode = false
  target.data.name = 'base-auth'
  target.data.specJson = JSON.stringify({ image_url: 'oci://old/image:v1' })
  target.data.wasmDraft = { ...target.data.wasmDraft, instanceName: 'base-auth', imageUrl: 'oci://new/image:v2' }
  target.data.pluginRows = [{
    code: 'wasm', kind: 'named', idJson: '{"code":"wasm","kind":"named","name":"route-binding"}',
    name: 'route-binding', uid: '', displayName: '', preview: '',
    specJson: JSON.stringify({ image_url: 'oci://old/image:v1', binding_scope: 'route', binding_base_plugin: 'base-auth' }),
  }]
  target.data.draftVersion = 7
  target.data.labels = { mini_wasm_saved_reload_hint: 'Reload', mini_wasm_write_uncertain: 'Refresh', mini_wasm_update_partial: 'Partial' }
  await target.onSave()
  expect(target.data.versionUncertain).toBe(true)
  expect(target.data.wasmSavedHint).toBe('Partial')
  await target.onSave()
  expect(api.upsert).toHaveBeenCalledTimes(2)
  await target.onRefresh()
  expect(target.data.versionUncertain).toBe(false)
  expect(target.data.draftVersion).toBe(9)
})

it('warns about references before deleting a native plugin instance and preserves the editor on cancellation', async () => {
  vi.resetModules()
  api.delete.mockReset().mockResolvedValue({ version: 8 })
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  await import('../miniprogram/pages/plugins/index')
  if (!page)
    throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  const id = { code: 'auth', kind: 'named', name: 'main' }
  target.setData({ editingIdJson: JSON.stringify(id), draftVersion: 7, version: 7, createMode: false })
  vi.spyOn(target, 'load').mockResolvedValue()
  let prompt = ''
  const wxApi = {
    showModal: (options: { content: string, success: (result: { confirm: boolean }) => void }) => {
      prompt = options.content
      options.success({ confirm: false })
    },
    showToast: vi.fn(),
  }
  vi.stubGlobal('wx', wxApi)

  await target.onDelete()

  expect(prompt).toMatch(/引用此插件实例|reference this plugin instance|このプラグイン設定を参照する/)
  expect(api.delete).not.toHaveBeenCalled()
  expect(target.data.editingIdJson).toBe(JSON.stringify(id))

  wxApi.showModal = (options) => {
    prompt = options.content
    options.success({ confirm: true })
  }
  await target.onDelete()

  expect(api.delete).toHaveBeenCalledWith({ id, version: 7 })
  expect(target.data.editingIdJson).toBe('')
  expect(target.data.createMode).toBe(true)
})

it('shows the global reload hint after deleting a Wasm definition and clears the old draft', async () => {
  vi.resetModules()
  let page: PluginPage | undefined
  vi.stubGlobal('Page', (options: PluginPage) => { page = options })
  api.delete.mockResolvedValue({ version: 8 })
  api.list.mockResolvedValue({ version: 8, items: [] })
  api.catalog.mockResolvedValue({ items: ['wasm'] })
  await import('../miniprogram/pages/plugins/index')
  if (!page) throw new Error('plugin page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.data.wasmDefinitionMode = true
  target.data.createMode = false
  target.data.editingIdJson = '{"code":"wasm","kind":"named","name":"custom-auth"}'
  target.data.draftVersion = 7
  target.data.labels = { mini_wasm_deleted_reload_hint: 'Reload after deleting the Wasm definition' }
  let deletePrompt = ''
  vi.stubGlobal('wx', { showModal: (options: { content: string, success: (result: { confirm: boolean }) => void }) => { deletePrompt = options.content; options.success({ confirm: true }) } })
  await target.onDelete()
  expect(deletePrompt).toMatch(/引用此插件实例|reference this plugin instance|このプラグイン設定を参照する/)
  expect(target.data.wasmSavedHint).toBe('Reload after deleting the Wasm definition')
  expect(target.data.wasmDraft.imageUrl).toBe('')
  expect(target.data.createMode).toBe(true)
})
