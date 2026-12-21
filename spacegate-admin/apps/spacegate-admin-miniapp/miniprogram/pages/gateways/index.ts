import { isRecord, spacegate } from '../../lib/api'
import { gatewayAt, loadGatewaySelection } from '../../lib/gateways'
import { labelsFor, t } from '../../lib/i18n'
import { backToOverview, ensureSession, openPluginInstance, setPageTitle } from '../../lib/nav'
import { setCurrentGateway, takePluginConfigRevision } from '../../lib/state'
import { buildGatewayNativeForm, gatewayPluginOptions, gatewayWasmBindingOwner, gatewayWasmDefinitionOptions, validateGatewayNativeFields } from '../../lib/gateway-form'
import type { GatewayPluginOption } from '../../lib/gateway-form'
import { addNativeSchemaArrayItem, buildNativeSchemaFields, removeNativeSchemaArrayItem, updateNativeSchemaField, validateNativeSchemaFields } from '../../lib/schema-form'
import type { NativeSchemaField } from '../../lib/schema-form'
import { createMiniWasmBinding, miniStableWasmBindingId } from '../../lib/wasm-route-copy'
import { parseMiniWasmYaml, stringifyMiniWasmYaml, validateMiniWasmXml } from '../../lib/wasm-config'
import { confirmAction, datasetIndex, datasetString, describeError, parseJsonObject, prettyJson, toastDone } from '../../lib/ui'

const PAGE_LABELS = [
  'mini_nav_gateways',
  'mini_back',
  'mini_section_gateway',
  'mini_label_name',
  'mini_label_plugins',
  'mini_label_json',
  'mini_label_version',
  'mini_button_create',
  'mini_button_save',
  'mini_button_delete',
  'mini_button_refresh',
  'mini_button_edit',
  'mini_danger_zone',
  'mini_empty',
  'mini_select_gateway',
  'mini_required',
  'mini_loading',
  'mini_json_paste',
  'mini_json_copy',
  'mini_json_copied',
  'mini_json_advanced',
  'mini_gateway_settings',
  'gateway_no_listener',
  'remove',
  'add',
  'gateway_tls_http2',
  'gateway_tls_key',
  'gateway_tls_cert',
  'gateway_tls_mode',
  'none',
  'gateway_listener_hostname',
  'gateway_listener_protocol',
  'mini_invalid_priority',
  'move_up',
  'move_down',
  'binding_priority',
  'mini_binding_priority_hint',
  'wasm_gateway_name_locked',
  'gateway_listener_port',
  'gateway_listener_ip',
  'gateway_listener_name',
  'gateway_listeners',
  'route_wasm_bind',
  'route_wasm_binding_name',
  'route_wasm_binding_config',
  'route_wasm_binding_shared_hint',
  'route_wasm_binding_invalid',
  'route_wasm_binding_write_uncertain',
  'route_wasm_binding_empty',
  'route_wasm_binding_unsupported',
  'route_wasm_binding_saved',
  'route_wasm_schema_failed',
] as const

/** 新建网关时的最小合法 JSON 对象；仍由服务端与上游做最终校验。 */
const EMPTY_GATEWAY_JSON = '{\n  "parameters": {\n    "redis_url": null,\n    "redis_pool_max_size": null,\n    "redis_pool_wait_timeout_ms": null,\n    "redis_pool_create_timeout_ms": null,\n    "redis_pool_recycle_timeout_ms": null,\n    "log_level": null,\n    "lang": null,\n    "ignore_tls_verification": null,\n    "enable_x_request_id": false,\n    "observability": {\n      "enabled": false,\n      "service_name": "spacegate",\n      "otlp_endpoint": "http://localhost:4317",\n      "protocol": "grpc",\n      "traces": { "enabled": false, "sample_ratio": 1 },\n      "metrics": { "enabled": false, "export_interval_ms": 60000 },\n      "logs": { "enabled": false, "level": "info" }\n    }\n  },\n  "listeners": [\n    {\n      "name": "http",\n      "ip": null,\n      "port": 9000,\n      "protocol": { "type": "http" },\n      "hostname": null\n    }\n  ],\n  "plugins": []\n}'

interface GatewayListenerDraft {
  key: string
  raw: Record<string, unknown>
  name: string
  ip: string
  port: string
  hostname: string
  protocol: 'http' | 'https'
  tlsMode: 'Terminate' | 'Passthrough'
  cert: string
  privateKey: string
  http2: boolean
}

interface GatewayPluginRow { label: string, priority: string, index: number, isWasm: boolean, missing: boolean }

function scopedGatewayWasmSpecs(gateway: Record<string, unknown>, pluginItems: unknown[]): Record<string, unknown>[] {
  const refs = Array.isArray(gateway.plugins) ? gateway.plugins : []
  return refs.flatMap((ref) => {
    if (!isRecord(ref)) return []
    const instance = pluginItems.find((item) => {
      if (!isRecord(item)) return false
      const id = isRecord(item.id) ? item.id : item
      return id.code === ref.code && id.kind === ref.kind && id.name === ref.name && id.uid === ref.uid
    })
    const spec = isRecord(instance) && isRecord(instance.spec) ? instance.spec : {}
    return spec.binding_scope ? [spec] : []
  })
}

function gatewayPluginRows(value: unknown, pluginItems: unknown[] = [], inventoryLoaded = true): GatewayPluginRow[] {
  if (!Array.isArray(value))
    return []
  return value.map((item, index) => {
    const binding = isRecord(item) ? item : {}
    const kind = typeof binding.kind === 'string' ? binding.kind : 'named'
    const identity = kind === 'mono' ? String(binding.code ?? '') : `${String(binding.code ?? '')} · ${String(binding.name ?? binding.uid ?? '')}`
    const code = typeof binding.code === 'string' ? binding.code.trim().toLowerCase() : ''
    const isWasm = code === 'wasm' || code.startsWith('wasm.') || code.startsWith('wasm-')
    const available = pluginItems.some((raw) => {
      const plugin = isRecord(raw) ? raw : {}
      const id = isRecord(plugin.id) ? plugin.id : plugin
      const pluginKind = typeof id.kind === 'string' ? id.kind : 'named'
      if (pluginKind !== kind || String(id.code ?? '').trim().toLowerCase() !== code)
        return false
      return kind === 'mono' || (kind === 'anon' ? id.uid === binding.uid : id.name === binding.name)
    })
    return { index, label: identity || JSON.stringify(binding), priority: String(Number.isInteger(binding.priority) ? binding.priority : 0), isWasm, missing: inventoryLoaded && !available }
  })
}

function listenerRows(value: unknown): GatewayListenerDraft[] {
  if (!Array.isArray(value))
    return []
  return value.map((entry, index) => {
    const raw = isRecord(entry) ? entry : {}
    const protocol = isRecord(raw.protocol) ? raw.protocol : {}
    const tls = isRecord(protocol.tls) ? protocol.tls : {}
    return {
      key: String(index), raw,
      name: typeof raw.name === 'string' ? raw.name : '',
      ip: typeof raw.ip === 'string' ? raw.ip : '',
      port: typeof raw.port === 'number' ? String(raw.port) : '8080',
      hostname: typeof raw.hostname === 'string' ? raw.hostname : '',
      protocol: protocol.type === 'https' ? 'https' : 'http',
      tlsMode: tls.mode === 'Passthrough' ? 'Passthrough' : 'Terminate',
      cert: typeof tls.cert === 'string' ? tls.cert : '',
      privateKey: typeof tls.key === 'string' ? tls.key : '',
      http2: tls.http2 === true,
    }
  })
}

function listenerConfig(row: GatewayListenerDraft): Record<string, unknown> {
  const currentProtocol = isRecord(row.raw.protocol) ? row.raw.protocol : {}
  const protocolChanged = currentProtocol.type !== row.protocol
  const protocolBase = protocolChanged ? {} : currentProtocol
  const listener: Record<string, unknown> = { ...row.raw, port: Number(row.port) }
  if (row.name.trim() || Object.prototype.hasOwnProperty.call(row.raw, 'name'))
    listener.name = row.name.trim() || null
  if (row.ip.trim() || Object.prototype.hasOwnProperty.call(row.raw, 'ip'))
    listener.ip = row.ip.trim() || null
  if (row.hostname.trim() || Object.prototype.hasOwnProperty.call(row.raw, 'hostname'))
    listener.hostname = row.hostname.trim() || null
  if (row.protocol === 'https') {
    const currentTls = !protocolChanged && isRecord(protocolBase.tls) ? protocolBase.tls : {}
    listener.protocol = {
      ...protocolBase,
      type: 'https',
      tls: { ...currentTls, mode: row.tlsMode, cert: row.cert, key: row.privateKey, http2: row.http2 },
    }
  }
  else {
    listener.protocol = { ...protocolBase, type: 'http' }
  }
  return listener
}

Page({
  data: {
    labels: labelsFor(PAGE_LABELS),
    gatewayNames: [] as string[],
    gatewayIndex: 0,
    currentGateway: '',
    editingName: '',
    name: '',
    wasmGatewayNameLocked: false,
    gatewayJson: EMPTY_GATEWAY_JSON,
    gatewayFields: buildGatewayNativeForm({ listeners: [], backends: [] }).fields,
    listenerRows: [] as GatewayListenerDraft[],
    pluginOptions: [] as GatewayPluginOption[],
    wasmDefinitionOptions: [] as GatewayPluginOption[],
    pluginItems: [] as unknown[],
    pluginInventoryLoaded: false,
    wasmBindingOpen: false,
    wasmBindingLoading: false,
    wasmBindingSaving: false,
    wasmBindingDefinitionIndex: 0,
    wasmBindingExistingIdJson: '',
    wasmBindingSourceSpec: {} as Record<string, unknown>,
    wasmBindingChainIndex: -1,
    wasmBindingDisplayName: '',
    wasmBindingSchema: null as unknown,
    wasmBindingSchemaError: '',
    wasmBindingFields: [] as NativeSchemaField[],
    wasmBindingConfig: {} as Record<string, unknown>,
    wasmBindingDefaultConfig: {} as unknown,
    wasmBindingConfigJson: '{}',
    wasmBindingMode: 'default',
    wasmBindingModeIndex: 0,
    wasmBindingModeOptions: [
      { value: 'default', label: t('route_wasm_mode_default') },
      { value: 'schema', label: t('route_wasm_mode_schema') },
      { value: 'json', label: t('route_wasm_mode_json') },
      { value: 'yaml', label: t('route_wasm_mode_yaml') },
      { value: 'xml', label: t('route_wasm_mode_xml') },
    ],
    wasmBindingConfigEditable: true,
    wasmBindingError: '',
    wasmBindingDraftInitial: '',
    wasmVersionUncertain: false,
    pluginRows: [] as GatewayPluginRow[],
    gatewaySchemaInvalid: false,
    showAdvancedJson: false,
    listenerProtocolOptions: ['HTTP', 'HTTPS'],
    listenerTlsModeOptions: ['Terminate', 'Passthrough'],
    version: 0,
    pluginVersion: null as number | null,
    createMode: true,
    loading: false,
    saving: false,
    error: '',
    draftInitial: '',
    draftInitialized: false,
  },
  onShow() {
    if (!ensureSession())
      return
    setPageTitle(t('mini_nav_gateways'))
    this.setData({ labels: labelsFor(PAGE_LABELS) })
    const pluginUpdated = takePluginConfigRevision()
    if (this.data.draftInitialized && this.draftSnapshot() !== this.data.draftInitial) {
      if (pluginUpdated !== null)
        void this.refreshPluginInstanceContext()
      return
    }
    void this.load()
  },
  draftSnapshot() {
    return JSON.stringify([this.data.name, this.data.gatewayJson, this.data.createMode])
  },
  async mayDiscard() {
    if (!this.data.draftInitialized || this.draftSnapshot() === this.data.draftInitial)
      return true
    return confirmAction(t('draft_discard_confirm'), '', t('route_discard_apply'))
  },
  markDraft() {
    this.setData({ draftInitialized: true, draftInitial: this.draftSnapshot() })
  },
  async load() {
    this.setData({ loading: true, error: '' })
    try {
      try {
        const plugins = await spacegate.plugin.list({})
        this.setData({ pluginItems: plugins.items, pluginInventoryLoaded: true, pluginOptions: gatewayPluginOptions(plugins.items), wasmDefinitionOptions: gatewayWasmDefinitionOptions(plugins.items), pluginVersion: plugins.version })
      }
      catch {
        this.setData({ pluginItems: [], pluginInventoryLoaded: false, pluginOptions: [], wasmDefinitionOptions: [], pluginVersion: null })
      }
      const selection = await loadGatewaySelection()
      if (!selection.current) {
        this.setData({
          gatewayNames: [],
          gatewayIndex: 0,
          currentGateway: '',
          editingName: '',
          name: 'new-gateway',
          wasmGatewayNameLocked: false,
          gatewayJson: EMPTY_GATEWAY_JSON,
          gatewayFields: buildGatewayNativeForm(JSON.parse(EMPTY_GATEWAY_JSON) as Record<string, unknown>).fields,
          gatewaySchemaInvalid: false,
          listenerRows: [],
          pluginRows: [],
          version: selection.version,
          createMode: true,
        })
        this.markDraft()
        return
      }
      this.setData({
        gatewayNames: selection.names,
        gatewayIndex: Math.max(0, selection.names.indexOf(selection.current)),
        currentGateway: selection.current,
      })
      await this.loadGateway(selection.current)
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
    finally {
      this.setData({ loading: false })
    }
  },
  async refreshPluginInstanceContext() {
    this.setData({ saving: true })
    try {
      const [selection, plugins] = await Promise.all([loadGatewaySelection(), spacegate.plugin.list({})])
      const form = parseJsonObject(this.data.gatewayJson, this.data.labels.mini_label_json)
      this.setData({
        version: selection.version,
        pluginVersion: plugins.version,
        pluginItems: plugins.items,
        pluginInventoryLoaded: true,
        pluginOptions: gatewayPluginOptions(plugins.items),
        wasmDefinitionOptions: gatewayWasmDefinitionOptions(plugins.items),
        pluginRows: gatewayPluginRows(form.plugins, plugins.items, true),
      })
    }
    catch (error) { this.setData({ error: describeError(error) }) }
    finally { this.setData({ saving: false }) }
  },
  async loadGateway(name: string) {
    const detail = await spacegate.gateway.get(name)
    const form = buildGatewayNativeForm(detail.gateway ?? {})
    setCurrentGateway(name)
    this.setData({
      currentGateway: name,
      editingName: name,
      name,
      wasmGatewayNameLocked: false,
      gatewayJson: prettyJson(form.value),
      gatewayFields: form.fields,
      listenerRows: listenerRows(form.value.listeners),
      pluginRows: gatewayPluginRows(form.value.plugins, this.data.pluginItems, this.data.pluginInventoryLoaded),
      gatewaySchemaInvalid: false,
      version: detail.version,
      createMode: false,
      wasmVersionUncertain: this.data.pluginVersion === detail.version ? false : this.data.wasmVersionUncertain,
      error: '',
    })
    this.markDraft()
  },
  async onSelectGateway(event: WxTapEvent) {
    const name = datasetString(event, 'name')
    if (!name)
      return
    if (!await this.mayDiscard())
      return
    try {
      await this.loadGateway(name)
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
  },
  async onGatewayChange(event: WxPickerEvent) {
    const index = Number(event.detail.value)
    const name = gatewayAt(this.data.gatewayNames, index)
    if (!name)
      return
    if (!await this.mayDiscard())
      return
    this.setData({ gatewayIndex: index })
    void this.loadGateway(name).catch((error: unknown) => this.setData({ error: describeError(error) }))
  },
  async onStartCreate() {
    if (!await this.mayDiscard())
      return
    this.setData({ editingName: '', name: 'new-gateway', gatewayJson: EMPTY_GATEWAY_JSON, gatewayFields: buildGatewayNativeForm(JSON.parse(EMPTY_GATEWAY_JSON) as Record<string, unknown>).fields, listenerRows: [], pluginRows: [], gatewaySchemaInvalid: false, createMode: true, wasmGatewayNameLocked: false, error: '' })
    this.markDraft()
  },
  onNameInput(event: WxInputEvent) {
    const current = this.data.gatewaySchemaInvalid ? {} : parseJsonObject(this.data.gatewayJson, this.data.labels.mini_label_json)
    if (this.data.createMode && event.detail.value.trim() !== this.data.name.trim() && (this.data.wasmGatewayNameLocked || scopedGatewayWasmSpecs(current, this.data.pluginItems).length)) {
      this.setData({ name: this.data.name, wasmGatewayNameLocked: true, error: this.data.labels.wasm_gateway_name_locked })
      return
    }
    this.setData({ name: event.detail.value, error: '' })
  },
  onJsonInput(event: WxInputEvent) {
    try {
      const gateway = parseJsonObject(event.detail.value, this.data.labels.mini_label_json)
      const form = buildGatewayNativeForm(gateway)
      this.setData({ wasmGatewayNameLocked: scopedGatewayWasmSpecs(gateway, this.data.pluginItems).length > 0, gatewayJson: event.detail.value, gatewayFields: form.fields, listenerRows: listenerRows(form.value.listeners), pluginRows: gatewayPluginRows(form.value.plugins, this.data.pluginItems, this.data.pluginInventoryLoaded), gatewaySchemaInvalid: false })
    }
    catch {
      this.setData({ gatewayJson: event.detail.value, gatewaySchemaInvalid: true })
    }
  },
  onGatewayFieldInput(event: WxInputEvent) {
    this.updateGatewayField(Number(event.currentTarget.dataset.index), event.detail.value)
  },
  onGatewayFieldBooleanChange(event: { detail: { value: boolean }, currentTarget: { dataset: Record<string, unknown> } }) {
    this.updateGatewayField(Number(event.currentTarget.dataset.index), event.detail.value)
  },
  onGatewayFieldEnumChange(event: WxPickerEvent & { currentTarget: { dataset: Record<string, unknown> } }) {
    const index = Number(event.currentTarget.dataset.index)
    const field = this.data.gatewayFields[index]
    const selected = field?.options[Number(event.detail.value)]
    if (field && selected)
      this.updateGatewayField(index, selected.valueJson)
  },
  updateGatewayField(index: number, value: string | boolean) {
    const field = this.data.gatewayFields[index]
    if (!field)
      return
    try {
      const current = parseJsonObject(this.data.gatewayJson, this.data.labels.mini_label_json)
      const gateway = updateNativeSchemaField(current, field, value)
      const form = buildGatewayNativeForm(gateway)
      const gatewayFields = form.fields.map((item, itemIndex) => itemIndex === index && typeof value === 'string' ? { ...item, text: value } : item)
      this.setData({ gatewayJson: prettyJson(form.value), gatewayFields, pluginRows: gatewayPluginRows(form.value.plugins, this.data.pluginItems, this.data.pluginInventoryLoaded), gatewaySchemaInvalid: false, error: '' })
    }
    catch (error) {
      this.setData({ gatewaySchemaInvalid: true, error: describeError(error) })
    }
  },
  updateListenerRows(rows: GatewayListenerDraft[]) {
    try {
      const current = parseJsonObject(this.data.gatewayJson, this.data.labels.mini_label_json)
      const gateway = { ...current, listeners: rows.map(listenerConfig) }
      const form = buildGatewayNativeForm(gateway)
      this.setData({ gatewayJson: prettyJson(form.value), gatewayFields: form.fields, listenerRows: listenerRows(form.value.listeners), pluginRows: gatewayPluginRows(form.value.plugins, this.data.pluginItems, this.data.pluginInventoryLoaded), gatewaySchemaInvalid: false, error: '' })
    }
    catch (error) {
      this.setData({ gatewaySchemaInvalid: true, error: describeError(error) })
    }
  },
  updateGatewayPlugins(bindings: unknown[]) {
    const current = parseJsonObject(this.data.gatewayJson, this.data.labels.mini_label_json)
    const form = buildGatewayNativeForm({ ...current, plugins: bindings })
    this.setData({ wasmGatewayNameLocked: scopedGatewayWasmSpecs(form.value, this.data.pluginItems).length > 0, gatewayJson: prettyJson(form.value), gatewayFields: form.fields, pluginRows: gatewayPluginRows(form.value.plugins, this.data.pluginItems, this.data.pluginInventoryLoaded), gatewaySchemaInvalid: false, error: '' })
  },
  wasmDefinition(index: number): Record<string, unknown> | null {
    const option = this.data.wasmDefinitionOptions[index]
    if (!option)
      return null
    try {
      const id = JSON.parse(option.valueJson) as Record<string, unknown>
      return this.data.pluginItems.find((item) => {
        if (!isRecord(item))
          return false
        const current = isRecord(item.id) ? item.id : item
        return current.code === id.code && current.kind === id.kind && current.name === id.name
      }) as Record<string, unknown> ?? null
    }
    catch { return null }
  },
  async openGatewayWasmBinding(definitionIndex: number, existingId: Record<string, unknown> | null = null, chainIndex = -1) {
    const owner = gatewayWasmBindingOwner(this.data.name || this.data.editingName)
    if (!owner || owner === '-gateway') {
      this.setData({ error: this.data.labels.mini_required })
      return
    }
    this.setData({ wasmBindingOpen: true, wasmBindingLoading: true, wasmBindingSaving: false, wasmBindingExistingIdJson: existingId ? JSON.stringify(existingId) : '', wasmBindingChainIndex: chainIndex, wasmBindingError: '' })
    try {
      const list = await spacegate.plugin.list({})
      if (list.version !== this.data.version) {
        this.setData({ wasmBindingOpen: false, wasmBindingLoading: false, wasmVersionUncertain: true, error: this.data.labels.route_wasm_binding_write_uncertain })
        return
      }
      const options = gatewayWasmDefinitionOptions(list.items)
      this.setData({ pluginItems: list.items, wasmDefinitionOptions: options })
      const option = options[definitionIndex]
      if (!option) {
        this.setData({ wasmBindingOpen: false, wasmBindingLoading: false, error: this.data.labels.route_wasm_binding_empty })
        return
      }
      const definitionId = JSON.parse(option.valueJson) as Record<string, unknown>
      const base = list.items.find((item) => {
        if (!isRecord(item))
          return false
        const id = isRecord(item.id) ? item.id : item
        return id.code === definitionId.code && id.kind === definitionId.kind && id.name === definitionId.name
      })
      if (!isRecord(base))
        throw new Error(this.data.labels.route_wasm_binding_empty)
      const baseSpec = isRecord(base.spec) ? base.spec : {}
      const owner = gatewayWasmBindingOwner(this.data.name || this.data.editingName)
      const generatedName = miniStableWasmBindingId('gateway', owner, String(definitionId.name), this.data.name || this.data.editingName)
      const requestedExisting = existingId
        ? list.items.find((item) => {
            if (!isRecord(item))
              return false
            const id = isRecord(item.id) ? item.id : item
            return id.code === existingId.code && id.kind === existingId.kind && id.name === existingId.name && id.uid === existingId.uid
          })
        : null
      const requestedSpec = isRecord(requestedExisting) && isRecord(requestedExisting.spec) ? requestedExisting.spec : {}
      const requestedOwned = requestedSpec.binding_scope === 'gateway' && requestedSpec.binding_owner === owner && requestedSpec.binding_base_plugin === definitionId.name && (requestedSpec.binding_gateway === undefined || requestedSpec.binding_gateway === (this.data.name || this.data.editingName).trim())
      const scopedExisting = list.items.find((item) => {
            if (!isRecord(item))
              return false
            const id = isRecord(item.id) ? item.id : item
            const spec = isRecord(item.spec) ? item.spec : {}
            return id.code === definitionId.code && id.kind === 'named' && id.name === generatedName && spec.binding_scope === 'gateway' && spec.binding_owner === owner && spec.binding_base_plugin === definitionId.name && spec.binding_gateway === (this.data.name || this.data.editingName).trim()
          })
      const existing = requestedOwned ? requestedExisting : scopedExisting
      const sourceExisting = requestedExisting ?? existing
      const existingRecord = isRecord(existing) ? existing : null
      const sourceRecord = isRecord(sourceExisting) ? sourceExisting : null
      const existingSpec = sourceRecord && isRecord(sourceRecord.spec) ? sourceRecord.spec : {}
      const sourceConfig = existingSpec.plugin_config ?? existingSpec.default_config ?? baseSpec.plugin_config ?? baseSpec.default_config ?? {}
      const mode = typeof existingSpec.binding_config_mode === 'string'
        ? existingSpec.binding_config_mode
        : typeof baseSpec.binding_config_mode === 'string' ? baseSpec.binding_config_mode : 'default'
      const configEditable = mode !== 'default' && ((['schema', 'json', 'yaml'].includes(mode) && isRecord(sourceConfig)) || (mode === 'xml' && typeof sourceConfig === 'string'))
      let schema: unknown = null
      let schemaError = ''
      try {
        const schemaResult = await spacegate.plugin.wasmSchema({ code: String(definitionId.code), kind: 'named', name: String(definitionId.name) })
        if (schemaResult.version !== this.data.version) {
          this.setData({ wasmBindingOpen: false, wasmBindingLoading: false, wasmVersionUncertain: true, error: this.data.labels.route_wasm_binding_write_uncertain })
          return
        }
        schema = schemaResult.schema
      }
      catch (error) { schemaError = describeError(error) }
      const config = isRecord(sourceConfig) ? sourceConfig : {}
      const initialized = buildNativeSchemaFields(schema, config)
      const effectiveId = existingRecord ? (isRecord(existingRecord.id) ? existingRecord.id : existingRecord) : null
      const displayName = typeof existingSpec.binding_display_name === 'string'
        ? existingSpec.binding_display_name
        : sourceRecord && typeof sourceRecord.display_name === 'string'
          ? sourceRecord.display_name
          : `${owner} / ${String(definitionId.name)}`
      this.setData({
        pluginItems: list.items,
        pluginVersion: list.version,
        wasmBindingDefinitionIndex: definitionIndex,
        wasmBindingExistingIdJson: effectiveId ? JSON.stringify(effectiveId) : '',
        wasmBindingSourceSpec: { ...existingSpec },
        wasmBindingDisplayName: displayName,
        wasmBindingSchema: schema,
        wasmBindingSchemaError: schemaError,
        wasmBindingFields: initialized.fields,
        wasmBindingDefaultConfig: JSON.parse(JSON.stringify(sourceConfig)),
        wasmBindingConfig: initialized.value,
        wasmBindingConfigJson: mode === 'yaml' && isRecord(sourceConfig)
          ? stringifyMiniWasmYaml(sourceConfig)
          : mode === 'xml' && typeof sourceConfig === 'string'
            ? sourceConfig
            : prettyJson(config),
        wasmBindingMode: mode,
        wasmBindingModeIndex: Math.max(0, ['default', 'schema', 'json', 'yaml', 'xml'].indexOf(mode)),
        wasmBindingModeOptions: this.data.wasmBindingModeOptions,
        wasmBindingConfigEditable: configEditable,
        wasmBindingLoading: false,
        wasmBindingOpen: true,
        wasmBindingError: '',
        wasmBindingDraftInitial: JSON.stringify([effectiveId, displayName, mode, initialized.value, prettyJson(config)]),
      })
    }
    catch (error) {
      this.setData({ wasmBindingLoading: false, wasmBindingOpen: false, error: describeError(error) })
    }
  },
  async onAddGatewayWasm(event?: WxPickerEvent) {
    const index = event ? Number(event.detail.value) : 0
    if (!this.data.wasmDefinitionOptions.length) {
      this.setData({ error: this.data.labels.route_wasm_binding_empty })
      return
    }
    await this.openGatewayWasmBinding(index)
  },
  async onEditGatewayWasm(event: WxTapEvent) {
    const index = Number(event.currentTarget.dataset.index)
    let binding: Record<string, unknown> | null = null
    try {
      const gateway = parseJsonObject(this.data.gatewayJson, this.data.labels.mini_label_json)
      const plugins = Array.isArray(gateway.plugins) ? gateway.plugins : []
      binding = isRecord(plugins[index]) ? plugins[index] as Record<string, unknown> : null
    }
    catch { return }
    if (!binding)
      return
    try {
      const list = await spacegate.plugin.list({})
      if (list.version !== this.data.version) {
        this.setData({ wasmVersionUncertain: true, error: this.data.labels.route_wasm_binding_write_uncertain })
        return
      }
      this.setData({ pluginItems: list.items, wasmDefinitionOptions: gatewayWasmDefinitionOptions(list.items) })
      const instance = list.items.find((item) => {
        if (!isRecord(item))
          return false
        const id = isRecord(item.id) ? item.id : item
        return id.code === binding!.code && id.kind === binding!.kind && id.name === binding!.name && id.uid === binding!.uid
      })
      const spec = isRecord(instance) && isRecord(instance.spec) ? instance.spec : {}
      const instanceId = isRecord(instance) ? (isRecord(instance.id) ? instance.id : instance) : {}
      const baseName = typeof spec.binding_base_plugin === 'string' ? spec.binding_base_plugin : (!spec.binding_scope && instanceId.kind === 'named' ? String(instanceId.name ?? '') : '')
      const definitionIndex = this.data.wasmDefinitionOptions.findIndex((option) => {
        try {
          const id = JSON.parse(option.valueJson) as Record<string, unknown>
          return id.code === binding!.code && id.name === baseName
        }
        catch { return false }
      })
      if (!baseName || definitionIndex < 0)
        throw new Error(this.data.labels.route_wasm_binding_empty)
      const id = { code: binding.code, kind: binding.kind, ...(binding.name ? { name: binding.name } : {}), ...(binding.uid ? { uid: binding.uid } : {}) }
      await this.openGatewayWasmBinding(definitionIndex, spec.binding_scope ? id : null, index)
    }
    catch (error) { this.setData({ error: describeError(error) }) }
  },
  onWasmBindingDisplayNameInput(event: WxInputEvent) {
    this.setData({ wasmBindingDisplayName: event.detail.value, wasmBindingError: '' })
  },
  onWasmBindingModeChange(event: { detail: { value: string } }) {
    const mode = this.data.wasmBindingModeOptions[Number(event.detail.value)]?.value
    if (!mode)
      return
    const base = this.wasmDefinition(this.data.wasmBindingDefinitionIndex)
    const baseSpec = base && isRecord(base.spec) ? base.spec : {}
    const defaults = JSON.parse(JSON.stringify(baseSpec.plugin_config ?? baseSpec.default_config ?? {})) as unknown
    const config = mode === 'default' && isRecord(defaults) ? defaults : this.data.wasmBindingConfig
    const text = mode === 'yaml'
      ? stringifyMiniWasmYaml(config)
      : mode === 'xml'
        ? (typeof config === 'string' ? config : '')
        : prettyJson(config)
    this.setData({
      ...(mode === 'default' ? { wasmBindingDefaultConfig: defaults, wasmBindingConfig: isRecord(defaults) ? defaults : {}, wasmBindingFields: buildNativeSchemaFields(this.data.wasmBindingSchema, isRecord(defaults) ? defaults : {}).fields } : {}),
      wasmBindingMode: mode,
      wasmBindingModeIndex: Number(event.detail.value),
      wasmBindingConfigJson: text,
      wasmBindingConfigEditable: mode !== 'default',
      wasmBindingError: '',
    })
  },
  onWasmBindingFieldInput(event: { currentTarget: { dataset: Record<string, unknown> }, detail: { value: string | boolean } }) {
    const field = this.data.wasmBindingFields.find(item => item.key === String(event.currentTarget.dataset.fieldKey))
    if (!field)
      return
    try {
      const raw = field.kind === 'enum' ? field.options[Number(event.detail.value)]?.valueJson ?? '' : event.detail.value
      const initialized = buildNativeSchemaFields(this.data.wasmBindingSchema, updateNativeSchemaField(this.data.wasmBindingConfig, field, raw))
      this.setData({ wasmBindingConfig: initialized.value, wasmBindingFields: initialized.fields, wasmBindingError: '' })
    }
    catch (error) {
      const text = typeof event.detail.value === 'string' ? event.detail.value : String(event.detail.value)
      this.setData({ wasmBindingFields: this.data.wasmBindingFields.map(item => item.key === field.key ? { ...item, text } : item), wasmBindingError: describeError(error) })
    }
  },
  onWasmBindingArrayAdd(event: WxTapEvent) {
    const field = this.data.wasmBindingFields.find(item => item.key === String(event.currentTarget.dataset.fieldKey))
    if (!field || field.kind !== 'array') return
    try {
      const value = addNativeSchemaArrayItem(this.data.wasmBindingSchema, this.data.wasmBindingConfig, field.path)
      const initialized = buildNativeSchemaFields(this.data.wasmBindingSchema, value)
      this.setData({ wasmBindingConfig: initialized.value, wasmBindingFields: initialized.fields, wasmBindingError: '' })
    }
    catch (error) { this.setData({ wasmBindingError: describeError(error) }) }
  },
  onWasmBindingArrayRemove(event: WxTapEvent) {
    const field = this.data.wasmBindingFields.find(item => item.key === String(event.currentTarget.dataset.fieldKey))
    if (!field || field.kind !== 'array') return
    const value = removeNativeSchemaArrayItem(this.data.wasmBindingConfig, field.path, Number(event.currentTarget.dataset.arrayIndex))
    const initialized = buildNativeSchemaFields(this.data.wasmBindingSchema, value)
    this.setData({ wasmBindingConfig: initialized.value, wasmBindingFields: initialized.fields, wasmBindingError: '' })
  },
  onWasmBindingJsonInput(event: WxInputEvent) {
    const text = event.detail.value
    try {
      const config = this.data.wasmBindingMode === 'yaml'
        ? parseMiniWasmYaml(text)
        : this.data.wasmBindingMode === 'xml'
          ? validateMiniWasmXml(text)
          : parseJsonObject(text, this.data.labels.route_wasm_binding_config)
      if (this.data.wasmBindingMode === 'xml') {
        this.setData({ wasmBindingConfigJson: text, wasmBindingError: '' })
        return
      }
      const initialized = buildNativeSchemaFields(this.data.wasmBindingSchema, config)
      this.setData({ wasmBindingConfigJson: text, wasmBindingConfig: initialized.value, wasmBindingFields: initialized.fields, wasmBindingError: '' })
    }
    catch (error) { this.setData({ wasmBindingConfigJson: text, wasmBindingError: describeError(error) }) }
  },
  async closeWasmBinding() {
    if (this.data.wasmBindingSaving)
      return
    const snapshot = JSON.stringify([this.data.wasmBindingExistingIdJson, this.data.wasmBindingDisplayName, this.data.wasmBindingMode, this.data.wasmBindingConfig, this.data.wasmBindingConfigJson])
    if (snapshot !== this.data.wasmBindingDraftInitial && !await confirmAction(t('draft_discard_confirm'), '', t('route_discard_apply')))
      return
    this.setData({ wasmBindingOpen: false, wasmBindingError: '' })
  },
  async onSaveGatewayWasm() {
    if (this.data.wasmBindingLoading || this.data.wasmBindingSaving || this.data.wasmVersionUncertain)
      return
    const base = this.wasmDefinition(this.data.wasmBindingDefinitionIndex)
    if (!base) {
      this.setData({ wasmBindingError: this.data.labels.route_wasm_binding_empty })
      return
    }
    if (!this.data.wasmBindingDisplayName.trim()) {
      this.setData({ wasmBindingError: this.data.labels.mini_required })
      return
    }
    let config: unknown
    if (!this.data.wasmBindingConfigEditable) {
      config = this.data.wasmBindingDefaultConfig
    }
    else if (this.data.wasmBindingMode === 'yaml') {
      try {
        config = parseMiniWasmYaml(this.data.wasmBindingConfigJson)
      }
      catch (error) {
        this.setData({ wasmBindingError: describeError(error) })
        return
      }
    }
    else if (this.data.wasmBindingMode === 'xml') {
      try {
        config = validateMiniWasmXml(this.data.wasmBindingConfigJson)
      }
      catch (error) {
        this.setData({ wasmBindingError: describeError(error) })
        return
      }
    }
    else if (this.data.wasmBindingFields.length && this.data.wasmBindingMode !== 'json') {
      if (!validateNativeSchemaFields(this.data.wasmBindingFields)) {
        this.setData({ wasmBindingError: this.data.labels.route_wasm_binding_invalid })
        return
      }
      config = this.data.wasmBindingConfig
    }
    else {
      try {
        config = parseJsonObject(this.data.wasmBindingConfigJson, this.data.labels.route_wasm_binding_config)
      }
      catch (error) {
        this.setData({ wasmBindingError: describeError(error) })
        return
      }
    }
    let gatewayDraft: Record<string, unknown>
    try {
      if (this.data.gatewaySchemaInvalid)
        throw new Error(this.data.labels.mini_label_json)
      gatewayDraft = parseJsonObject(this.data.gatewayJson, this.data.labels.mini_label_json)
    }
    catch (error) {
      this.setData({ wasmBindingError: describeError(error) })
      return
    }
    const owner = gatewayWasmBindingOwner(this.data.name || this.data.editingName)
    const id = this.data.wasmBindingExistingIdJson ? JSON.parse(this.data.wasmBindingExistingIdJson) as Record<string, unknown> : null
    const existing = id
      ? this.data.pluginItems.find((item) => {
          if (!isRecord(item))
            return false
          const current = isRecord(item.id) ? item.id : item
          return current.code === id.code && current.kind === id.kind && current.name === id.name && current.uid === id.uid
        })
      : null
    let plugin: ReturnType<typeof createMiniWasmBinding>
    try {
      plugin = createMiniWasmBinding(base, 'gateway', owner, config, this.data.name || this.data.editingName)
      const displayName = this.data.wasmBindingDisplayName.trim()
      if (existing && isRecord(existing)) {
        const oldSpec = isRecord(existing.spec) ? existing.spec : {}
        const proposedSpec = isRecord(plugin.spec) ? plugin.spec : {}
        plugin = { ...plugin, id: id as typeof plugin.id, displayName, spec: { ...proposedSpec, ...oldSpec, default_config: config, plugin_config: config, binding_config_mode: this.data.wasmBindingMode, binding_gateway: (this.data.name || this.data.editingName).trim(), binding_scope: 'gateway', binding_owner: owner, binding_base_plugin: String((isRecord(base.id) ? base.id : base).name), binding_display_name: displayName } }
      }
      else {
        const proposedSpec = isRecord(plugin.spec) ? plugin.spec : {}
        plugin = { ...plugin, displayName, spec: { ...proposedSpec, ...this.data.wasmBindingSourceSpec, default_config_disable: false, default_config: config, plugin_config: config, binding_config_mode: this.data.wasmBindingMode, binding_gateway: (this.data.name || this.data.editingName).trim(), binding_scope: 'gateway', binding_owner: owner, binding_base_plugin: String((isRecord(base.id) ? base.id : base).name), binding_display_name: displayName } }
      }
    }
    catch (error) {
      this.setData({ wasmBindingError: describeError(error) })
      return
    }
    const version = this.data.version
    this.setData({ wasmBindingSaving: true, wasmBindingError: '' })
    try {
      const result = await spacegate.plugin.upsert({ plugin, version, create: !existing })
      if (result.version !== version + 1) {
        this.setData({ wasmBindingSaving: false, wasmBindingOpen: false, wasmVersionUncertain: true, error: this.data.labels.route_wasm_binding_write_uncertain })
        return
      }
      const pluginId: Record<string, unknown> = isRecord(plugin.id) ? plugin.id : {}
      const binding: Record<string, unknown> = { ...pluginId, priority: 0 }
      const chainIndex = this.data.wasmBindingChainIndex
      const current = gatewayDraft
      const bindings = Array.isArray(current.plugins) ? [...current.plugins] : []
      if (chainIndex >= 0 && chainIndex < bindings.length) {
        const old = isRecord(bindings[chainIndex]) ? bindings[chainIndex] as Record<string, unknown> : {}
        bindings[chainIndex] = { ...binding, priority: Number.isInteger(old.priority) ? old.priority : 0 }
      }
      else if (!bindings.some(item => isRecord(item) && item.code === binding.code && item.kind === binding.kind && item.name === binding.name && item.uid === binding.uid)) {
        bindings.push(binding)
      }
      this.updateGatewayPlugins(bindings)
      this.setData({ version: result.version, pluginVersion: result.version, wasmBindingSaving: false, wasmBindingOpen: false, error: '' })
      const items = this.data.pluginItems.filter((item) => {
        if (!isRecord(item))
          return true
        const currentId = isRecord(item.id) ? item.id : item
        return !(currentId.code === pluginId.code && currentId.kind === pluginId.kind && currentId.name === pluginId.name && currentId.uid === pluginId.uid)
      })
      this.setData({ wasmGatewayNameLocked: true, pluginItems: [...items, plugin], pluginOptions: gatewayPluginOptions([...items, plugin]), wasmDefinitionOptions: gatewayWasmDefinitionOptions([...items, plugin]) })
      toastDone(t('route_wasm_binding_saved'))
    }
    catch (error) {
      this.setData({
        wasmBindingSaving: false,
        wasmBindingOpen: false,
        wasmVersionUncertain: true,
        error: this.data.labels.route_wasm_binding_write_uncertain || describeError(error),
      })
    }
  },
  onAddPlugin(event: WxPickerEvent) {
    if (this.data.gatewaySchemaInvalid)
      return
    const option = this.data.pluginOptions[Number(event.detail.value)]
    if (!option)
      return
    try {
      const binding = JSON.parse(option.valueJson) as Record<string, unknown>
      const current = parseJsonObject(this.data.gatewayJson, this.data.labels.mini_label_json)
      const bindings = Array.isArray(current.plugins) ? current.plugins : []
      if (bindings.some((item) => isRecord(item) && item.code === binding.code && item.kind === binding.kind && item.name === binding.name && item.uid === binding.uid))
        return
      this.updateGatewayPlugins([...bindings, binding])
    }
    catch (error) { this.setData({ error: describeError(error) }) }
  },
  onEditPluginInstance(event: WxTapEvent) {
    try {
      const index = datasetIndex(event, 'index')
      const config = parseJsonObject(this.data.gatewayJson, this.data.labels.mini_label_json)
      const binding = Array.isArray(config.plugins) ? config.plugins[index] : undefined
      if (isRecord(binding) && typeof binding.code === 'string')
        openPluginInstance(binding)
    }
    catch (error) { this.setData({ error: describeError(error) }) }
  },
  onBindingPriorityInput(event: WxInputEvent & WxTapEvent) {
    if (this.data.gatewaySchemaInvalid)
      return
    const index = Number(event.currentTarget.dataset.index)
    const priority = Number(event.detail.value)
    if (!Number.isInteger(priority) || priority < -2147483648 || priority > 2147483647) {
      this.setData({ error: this.data.labels.mini_invalid_priority })
      return
    }
    const current = parseJsonObject(this.data.gatewayJson, this.data.labels.mini_label_json)
    const bindings = Array.isArray(current.plugins) ? [...current.plugins] : []
    if (!isRecord(bindings[index])) return
    bindings[index] = { ...bindings[index] as Record<string, unknown>, priority }
    this.updateGatewayPlugins(bindings)
  },
  onMoveBinding(event: WxTapEvent) {
    if (this.data.gatewaySchemaInvalid)
      return
    const index = Number(event.currentTarget.dataset.index)
    const delta = Number(event.currentTarget.dataset.delta)
    const current = parseJsonObject(this.data.gatewayJson, this.data.labels.mini_label_json)
    const bindings = Array.isArray(current.plugins) ? [...current.plugins] : []
    const target = index + delta
    if (index < 0 || target < 0 || target >= bindings.length) return
    ;[bindings[index], bindings[target]] = [bindings[target], bindings[index]]
    this.updateGatewayPlugins(bindings)
  },
  onRemoveBinding(event: WxTapEvent) {
    if (this.data.gatewaySchemaInvalid)
      return
    const index = Number(event.currentTarget.dataset.index)
    const current = parseJsonObject(this.data.gatewayJson, this.data.labels.mini_label_json)
    const bindings = Array.isArray(current.plugins) ? current.plugins.filter((_, itemIndex) => itemIndex !== index) : []
    this.updateGatewayPlugins(bindings)
  },
  onAddListener() {
    const row: GatewayListenerDraft = { key: String(this.data.listenerRows.length), raw: { name: 'new listener', ip: null, hostname: null }, name: 'new listener', ip: '', port: '8080', hostname: '', protocol: 'http', tlsMode: 'Terminate', cert: '', privateKey: '', http2: false }
    this.updateListenerRows([...this.data.listenerRows, row])
  },
  onRemoveListener(event: WxTapEvent) {
    const index = Number(event.currentTarget.dataset.index)
    this.updateListenerRows(this.data.listenerRows.filter((_, rowIndex) => rowIndex !== index))
  },
  onListenerInput(event: WxInputEvent) {
    const index = Number(event.currentTarget.dataset.index)
    const field = String(event.currentTarget.dataset.field)
    if (!['name', 'ip', 'port', 'hostname', 'cert', 'privateKey'].includes(field))
      return
    const rows = this.data.listenerRows.map((row, rowIndex) => rowIndex === index ? { ...row, [field]: event.detail.value } : row)
    this.updateListenerRows(rows)
  },
  onListenerProtocolChange(event: WxPickerEvent & { currentTarget: { dataset: Record<string, unknown> } }) {
    const index = Number(event.currentTarget.dataset.index)
    const protocol: GatewayListenerDraft['protocol'] = Number(event.detail.value) === 1 ? 'https' : 'http'
    const rows: GatewayListenerDraft[] = this.data.listenerRows.map((row, rowIndex) => rowIndex === index
      ? { ...row, protocol, ...(row.protocol !== protocol && protocol === 'https' ? { tlsMode: 'Terminate' as const, cert: '', privateKey: '', http2: false } : {}) }
      : row)
    this.updateListenerRows(rows)
  },
  onListenerTlsModeChange(event: WxPickerEvent & { currentTarget: { dataset: Record<string, unknown> } }) {
    const index = Number(event.currentTarget.dataset.index)
    const tlsMode = Number(event.detail.value) === 1 ? 'Passthrough' : 'Terminate'
    this.updateListenerRows(this.data.listenerRows.map((row, rowIndex) => rowIndex === index ? { ...row, tlsMode } : row))
  },
  onListenerHttp2Change(event: { detail: { value: boolean }, currentTarget: { dataset: Record<string, unknown> } }) {
    const index = Number(event.currentTarget.dataset.index)
    this.updateListenerRows(this.data.listenerRows.map((row, rowIndex) => rowIndex === index ? { ...row, http2: event.detail.value } : row))
  },
  onToggleAdvancedJson() {
    this.setData({ showAdvancedJson: !this.data.showAdvancedJson })
  },
  async onPasteJson() {
    if (!await this.mayDiscard())
      return
    if (!wx.getClipboardData) {
      this.setData({ error: this.data.labels.mini_json_paste })
      return
    }
    wx.getClipboardData({
      success: ({ data }) => {
        try {
          const imported = parseJsonObject(data, this.data.labels.mini_label_json)
          const importedName = typeof imported.name === 'string' ? imported.name : ''
          const current = this.data.gatewaySchemaInvalid ? {} : parseJsonObject(this.data.gatewayJson, this.data.labels.mini_label_json)
          if (this.data.createMode && importedName && importedName.trim() !== this.data.name.trim() && (this.data.wasmGatewayNameLocked || scopedGatewayWasmSpecs(current, this.data.pluginItems).length)) {
            this.setData({ error: this.data.labels.wasm_gateway_name_locked })
            return
          }
          const { name: _importedName, ...gateway } = imported
          const form = buildGatewayNativeForm(gateway)
          this.setData({ wasmGatewayNameLocked: scopedGatewayWasmSpecs(form.value, this.data.pluginItems).length > 0, gatewayJson: prettyJson(form.value), gatewayFields: form.fields, listenerRows: listenerRows(form.value.listeners), pluginRows: gatewayPluginRows(form.value.plugins, this.data.pluginItems, this.data.pluginInventoryLoaded), gatewaySchemaInvalid: false, ...(this.data.createMode && importedName ? { name: importedName } : {}), error: '' })
          this.markDraft()
        }
        catch (error) {
          this.setData({ error: describeError(error) })
        }
      },
      fail: error => this.setData({ error: describeError(error) }),
    })
  },
  async onCopyJson() {
    if (!wx.setClipboardData) {
      this.setData({ error: this.data.labels.mini_json_copy })
      return
    }
    try {
      const gateway = parseJsonObject(this.data.gatewayJson, this.data.labels.mini_label_json)
      const name = this.data.createMode ? this.data.name.trim() : this.data.editingName
      if (!await confirmAction(t('mini_json_export_title'), t('mini_json_export_warning'), this.data.labels.mini_json_copy))
        return
      wx.setClipboardData({
        data: prettyJson(name ? { name, ...gateway } : gateway),
        success: () => wx.showToast?.({ title: this.data.labels.mini_json_copied, icon: 'none' }),
        fail: error => this.setData({ error: describeError(error) }),
      })
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
  },
  async onSave() {
    if (this.data.saving)
      return
    const name = (this.data.createMode ? this.data.name : this.data.editingName).trim()
    if (!name) {
      this.setData({ error: this.data.labels.mini_required })
      return
    }
    let gateway: Record<string, unknown>
    try {
      gateway = parseJsonObject(this.data.gatewayJson, this.data.labels.mini_label_json)
      const form = buildGatewayNativeForm(gateway)
      if (this.data.gatewaySchemaInvalid || !validateGatewayNativeFields(form.fields))
        throw new Error(this.data.labels.mini_label_json)
      gateway = form.value
      if (this.data.listenerRows.some(row => !Number.isInteger(Number(row.port)) || Number(row.port) < 0 || Number(row.port) > 65535))
        throw new Error(this.data.labels.mini_required)
      gateway.listeners = this.data.listenerRows.map(listenerConfig)
    }
    catch (error) {
      this.setData({ error: describeError(error) })
      return
    }
    if (this.data.createMode && scopedGatewayWasmSpecs(gateway, this.data.pluginItems).some(spec => spec.binding_gateway !== name || spec.binding_scope !== 'gateway' || spec.binding_owner !== gatewayWasmBindingOwner(name))) {
      this.setData({ error: this.data.labels.wasm_gateway_name_locked })
      return
    }
    this.setData({ saving: true, error: '' })
    try {
      const result = await spacegate.gateway.upsert({
        name,
        gateway,
        version: this.data.version,
        create: this.data.createMode,
      })
      this.setData({ version: result.version, editingName: name, createMode: false })
      toastDone()
      await this.load()
    }
    catch (error) {
      // 失败时保留草稿和读取版本，由用户决定是否刷新。
      this.setData({ error: describeError(error) })
    }
    finally {
      this.setData({ saving: false })
    }
  },
  async onDelete() {
    const name = this.data.editingName
    if (!name)
      return
    let impact = t('gateway_delete_hint')
    try {
      const routes = await spacegate.route.list({ gateway: name })
      impact += `\n${t('gateway_delete_route_impact', { count: routes.items.length })}`
    }
    catch {
      // Keep the upstream cascade warning even when a route count cannot be read.
    }
    if (!await confirmAction(t('gateway_delete_confirm', { name }), impact))
      return
    this.setData({ saving: true, error: '' })
    try {
      const result = await spacegate.gateway.delete({ name, version: this.data.version })
      this.setData({ version: result.version })
      toastDone()
      await this.load()
    }
    catch (error) {
      // 失败时保留草稿和读取版本，由用户决定是否刷新。
      this.setData({ error: describeError(error) })
    }
    finally {
      this.setData({ saving: false })
    }
  },
  async onRefresh() {
    if (!await this.mayDiscard())
      return
    void this.load()
  },
  async onBack() {
    if (!await this.mayDiscard())
      return
    backToOverview()
  },
})
