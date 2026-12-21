import type { RouteBackendRow, RoutePluginOption, RouteRecord, RouteRuleRow } from '../../lib/route-form'
import type { RouteListRow } from '../../lib/route-search'
import type { NativeSchemaField } from '../../lib/schema-form'
import { isRecord, spacegate } from '../../lib/api'
import { gatewayAt, loadGatewaySelection } from '../../lib/gateways'
import { labelsFor, t } from '../../lib/i18n'
import { backToOverview, ensureSession, openPluginInstance, setPageTitle } from '../../lib/nav'
import { addRouteBackend, addRouteMatch, addRouteRule, buildRouteBackendRows, buildRoutePluginAvailabilityOptions, buildRoutePluginOptions, buildRoutePluginRows, buildRouteRuleRows, buildRouteWasmDefinitionOptions, removeRouteBackend, removeRouteMatch, removeRouteRule, ROUTE_BACKEND_KINDS, ROUTE_BACKEND_PROTOCOLS, ROUTE_BALANCE_POLICIES, ROUTE_HEADER_KINDS, ROUTE_METHODS, ROUTE_PATH_KINDS, ROUTE_QUERY_KINDS, ROUTE_TIMEOUT_MODES, routeWasmBindingOwner, setRouteBackendHost, setRouteBackendKind, setRuleMatchAll, updateRouteBackend, updateRouteMatch, updateRouteMatchList, updateRouteRule } from '../../lib/route-form'
import { buildRouteRows, filterRouteRows } from '../../lib/route-search'
import { addNativeSchemaArrayItem, buildNativeSchemaFields, removeNativeSchemaArrayItem, updateNativeSchemaField, validateNativeSchemaFields } from '../../lib/schema-form'
import { setCurrentGateway, takePluginConfigRevision } from '../../lib/state'
import { confirmAction, confirmDelete, datasetIndex, describeError, parseJsonArray, parseJsonObject, prettyJson, toastDone } from '../../lib/ui'
import { parseMiniWasmYaml, stringifyMiniWasmYaml, validateMiniWasmXml } from '../../lib/wasm-config'
import { createMiniWasmBinding, miniStableWasmBindingId, planRouteWasmBindings } from '../../lib/wasm-route-copy'

const PAGE_LABELS = [
  'mini_nav_routes',
  'mini_back',
  'mini_section_routes',
  'mini_label_route',
  'mini_label_new_name',
  'mini_label_json',
  'mini_label_plugins',
  'mini_label_version',
  'mini_button_create',
  'mini_button_save',
  'mini_button_delete',
  'mini_button_rename',
  'mini_button_edit',
  'mini_button_copy',
  'mini_search_route',
  'mini_button_refresh',
  'mini_empty',
  'mini_select_gateway',
  'mini_required',
  'mini_route_plugins_hint',
  'mini_route_rename_hint',
  'mini_route_priority_invalid',
  'route_hostnames',
  'route_hostnames_placeholder',
  'route_type',
  'route_match',
  'route_backends',
  'route_plugins',
  'route_priority',
  'mini_route_hostnames_enabled',
  'route_type_http',
  'route_type_mcp',
  'route_type_discard_confirm',
  'route_type_apply',
  'mini_show_advanced_json',
  'mini_hide_advanced_json',
  'route_add_rule',
  'route_rules',
  'route_match_all',
  'route_path_kind',
  'route_path_value',
  'route_path_replace',
  'route_method',
  'route_rule_timeout',
  'route_timeout_mode',
  'route_rule_balance_policy',
  'route_add_match',
  'route_match_index',
  'route_headers',
  'route_add_header',
  'route_header_name',
  'route_header_value',
  'route_header_re',
  'route_header_replace',
  'route_queries',
  'route_add_query',
  'route_query_key',
  'route_query_value',
  'route_query_re',
  'route_rule_min_hint',
  'mini_route_timeout_invalid',
  'mini_route_backend_invalid',
  'route_mcp_backend_min_hint',
  'none',
  'route_backends',
  'route_add_backend',
  'route_backend_kind',
  'route_backend_host',
  'route_backend_service',
  'route_backend_namespace',
  'route_backend_file_path',
  'route_backend_port',
  'route_backend_protocol',
  'route_backend_weight',
  'route_backend_timeout',
  'route_backend_timeout_mode',
  'route_backend_downgrade_http2',
  'route_backend_plugins',
  'route_rule_plugins',
  'route_backend_discover',
  'route_backend_discovery_title',
  'route_backend_discovery_loading',
  'route_backend_discovery_failed',
  'route_backend_discovery_empty',
  'route_backend_discovery_retry',
  'route_backend_discovery_apply',
  'binding_priority',
  'mini_binding_priority_hint',
  'mini_invalid_priority',
  'move_up',
  'move_down',
  'add',
  'cancel',
  'remove',
  'route_mcp_transport',
  'route_mcp_streamable_http',
  'route_mcp_legacy_sse',
  'route_mcp_path',
  'route_mcp_sse_path',
  'route_mcp_message_path',
  'route_mcp_timeout_mode',
  'route_mcp_session_affinity',
  'route_examples',
  'route_example_api',
  'route_example_static',
  'route_example_k8s',
  'route_template_apply_confirm',
  'mini_json_copy',
  'mini_json_paste',
  'mini_json_copied',
  'route_wasm_bind',
  'route_wasm_binding_name',
  'route_wasm_binding_config',
  'route_wasm_binding_shared_hint',
  'route_wasm_binding_invalid',
  'route_wasm_binding_write_uncertain',
  'route_wasm_binding_empty',
  'route_wasm_binding_unsupported',
  'route_wasm_schema_failed',
  'route_wasm_binding_saved',
] as const

let routeLoadRequestId = 0
let routeContextRequestId = 0

function newRouteConfig(name: string, type: 'http' | 'mcp' = 'http'): Record<string, unknown> {
  const backend = { host: { kind: 'Host', host: '127.0.0.1' }, port: 80, timeout_ms: null, timeout_mode: null, protocol: 'http', downgrade_http2: false, weight: 1, plugins: [] }
  if (type === 'mcp') {
    return { kind: 'MCPRoute', route_name: name, hostnames: null, priority: 0, transport: 'streamable_http', path: '/mcp', legacy_sse: null, backends: [backend], plugins: [], timeout_mode: 'disabled', session_affinity: 'mcp_session' }
  }
  return { route_name: name, hostnames: null, priority: 0, plugins: [], rules: [{ matches: [{ path: { kind: 'Prefix', value: '/', replace: null }, header: null, query: null, method: null }], plugins: [], backends: [backend], timeout_ms: null, timeout_mode: null, balance_policy: null }] }
}

const EMPTY_ROUTE_JSON = prettyJson(newRouteConfig(''))

/** 检查路由各层是否需要迁移 Wasm 绑定。 */
function hasWasmBindings(route: Record<string, unknown>): boolean {
  const hasWasm = (value: unknown) => Array.isArray(value) && value.some((entry) => {
    if (!isRecord(entry))
      return false
    const code = typeof entry.code === 'string' ? entry.code.toLowerCase() : ''
    return code === 'wasm' || code.startsWith('wasm.') || code.startsWith('wasm-')
  })
  if (hasWasm(route.plugins))
    return true
  const backendsHaveWasm = (value: unknown) => Array.isArray(value) && value.some(item => isRecord(item) && hasWasm(item.plugins))
  if (backendsHaveWasm(route.backends))
    return true
  return Array.isArray(route.rules) && route.rules.some(rule => isRecord(rule) && (hasWasm(rule.plugins) || backendsHaveWasm(rule.backends)))
}

type RouteRow = RouteListRow

interface DiscoveredBackendRow {
  index: number
  label: string
  kind: string
  host: RouteRecord
}

function routeBasics(route: unknown): { routeHostnamesEnabled: boolean, routeHostnamesText: string, routePriorityText: string, routeTypeIndex: number, routeMcpTransportIndex: number, routeMcpTimeoutModeIndex: number, routeMcpSessionAffinityIndex: number, routeMcpPath: string, routeMcpSsePath: string, routeMcpMessagePath: string } {
  const value = isRecord(route) ? route : {}
  const legacy = isRecord(value.legacy_sse) ? value.legacy_sse : {}
  const hostnames = Array.isArray(value.hostnames) ? value.hostnames.filter((item): item is string => typeof item === 'string') : []
  return {
    routeHostnamesEnabled: value.hostnames !== null && value.hostnames !== undefined,
    routeHostnamesText: hostnames.join('\n'),
    routePriorityText: typeof value.priority === 'number' ? String(value.priority) : '',
    routeTypeIndex: value.kind === 'MCPRoute' ? 1 : 0,
    routeMcpTransportIndex: Math.max(0, ['streamable_http', 'legacy_sse'].indexOf(String(value.transport ?? 'streamable_http'))),
    routeMcpTimeoutModeIndex: Math.max(0, ['disabled', 'request'].indexOf(String(value.timeout_mode ?? 'disabled'))),
    routeMcpSessionAffinityIndex: Math.max(0, ['mcp_session', 'none'].indexOf(String(value.session_affinity ?? 'mcp_session'))),
    routeMcpPath: typeof value.path === 'string' ? value.path : '/mcp',
    routeMcpSsePath: typeof legacy.sse_path === 'string' ? legacy.sse_path : '/sse',
    routeMcpMessagePath: typeof legacy.message_path === 'string' ? legacy.message_path : '/message',
  }
}

function invalidBackendConfig(route: unknown): boolean {
  const groups = buildRouteBackendRows(route)
  if (isRecord(route) && route.kind === 'MCPRoute') {
    if (groups[0]?.backends.length === 0) return true
    if (route.transport === 'legacy_sse') {
      const legacy = isRecord(route.legacy_sse) ? route.legacy_sse : {}
      if (typeof legacy.sse_path !== 'string' || !legacy.sse_path.startsWith('/') || typeof legacy.message_path !== 'string' || !legacy.message_path.startsWith('/')) return true
    }
    else if (typeof route.path !== 'string' || !route.path.startsWith('/')) return true
  }
  return groups.some(group => group.backends.some((backend) => {
    if (!ROUTE_BACKEND_KINDS.includes(backend.hostKind)) return false
    if (backend.hostKind !== 'File' && (!Number.isInteger(Number(backend.port)) || Number(backend.port) < 1 || Number(backend.port) > 65535)) return true
    const weight = Number(backend.weight)
    if (backend.weight && (!Number.isFinite(weight) || weight < 0)) return true
    const timeout = Number(backend.timeout)
    return !!backend.timeout && (!Number.isInteger(timeout) || timeout < 0)
  }))
}

function routePluginBindings(route: RouteRecord, scope: string, ruleIndex: number, backendIndex: number): unknown[] {
  if (scope === 'route') return Array.isArray(route.plugins) ? route.plugins : []
  const rules = Array.isArray(route.rules) ? route.rules : []
  const rule = isRecord(rules[ruleIndex]) ? rules[ruleIndex] as RouteRecord : {}
  if (scope === 'rule') return Array.isArray(rule.plugins) ? rule.plugins : []
  const backends = Array.isArray(rule.backends) ? rule.backends : Array.isArray(route.backends) ? route.backends : []
  const backend = isRecord(backends[backendIndex]) ? backends[backendIndex] as RouteRecord : {}
  return Array.isArray(backend.plugins) ? backend.plugins : []
}

function withRoutePluginBindings(route: RouteRecord, scope: string, ruleIndex: number, backendIndex: number, bindings: unknown[]): RouteRecord {
  if (scope === 'route') return { ...route, plugins: bindings }
  if (scope === 'backend' && route.kind === 'MCPRoute') {
    const backends = Array.isArray(route.backends) ? [...route.backends] : []
    if (backendIndex < 0 || backendIndex >= backends.length || !isRecord(backends[backendIndex])) return route
    backends[backendIndex] = { ...backends[backendIndex] as RouteRecord, plugins: bindings }
    return { ...route, backends }
  }
  const rules = Array.isArray(route.rules) ? [...route.rules] : []
  if (ruleIndex < 0 || ruleIndex >= rules.length || !isRecord(rules[ruleIndex])) return route
  const rule = rules[ruleIndex] as RouteRecord
  if (scope === 'rule') rules[ruleIndex] = { ...rule, plugins: bindings }
  else {
    const backends = Array.isArray(rule.backends) ? [...rule.backends] : Array.isArray(route.backends) ? [...route.backends] : []
    if (backendIndex < 0 || backendIndex >= backends.length || !isRecord(backends[backendIndex])) return route
    backends[backendIndex] = { ...backends[backendIndex] as RouteRecord, plugins: bindings }
    if (Array.isArray(rule.backends)) rules[ruleIndex] = { ...rule, backends }
    else return { ...route, backends }
  }
  return { ...route, rules }
}

function samePluginBinding(left: unknown, right: RouteRecord): boolean {
  if (!isRecord(left)) return false
  return left.code === right.code && (left.kind ?? 'named') === right.kind && left.name === right.name && left.uid === right.uid
}

Page({
  data: {
    labels: labelsFor(PAGE_LABELS),
    gatewayNames: [] as string[],
    gatewayIndex: 0,
    gateway: '',
    version: 0,
    draftVersion: 0,
    draftInitialized: false,
    draftInitial: '',
    renameNeedsReload: false,
    routeRows: [] as RouteRow[],
    visibleRouteRows: [] as RouteRow[],
    searchQuery: '',
    routeName: '',
    routeJson: EMPTY_ROUTE_JSON,
    routeHostnamesEnabled: false,
    routeHostnamesText: '',
    routePriorityText: '',
    routeMetaInvalid: false,
    showAdvancedJson: false,
    routeTypeOptions: [{ label: t('route_type_http') }, { label: t('route_type_mcp') }],
    routeTypeIndex: 0,
    routeRuleRows: [] as RouteRuleRow[],
    routeMcpBackendRows: [] as RouteBackendRow[],
    routePluginRows: [] as ReturnType<typeof buildRoutePluginRows>,
    routePluginOptions: [] as RoutePluginOption[],
    routeWasmDefinitionOptions: [] as RoutePluginOption[],
    routePluginAvailabilityOptions: [] as RoutePluginOption[],
    routePluginInventoryLoaded: false,
    routePluginItems: [] as unknown[],
    routePluginError: '',
    routeBackendKinds: ROUTE_BACKEND_KINDS,
    routeBackendProtocols: ROUTE_BACKEND_PROTOCOLS,
    routeMcpTransports: ['streamable_http', 'legacy_sse'],
    routeMcpTimeoutModes: ['disabled', 'request'],
    routeMcpSessionAffinities: ['mcp_session', 'none'],
    backendDiscoveryOpen: false,
    backendDiscoveryLoading: false,
    backendDiscoveryError: '',
    backendDiscoveryRows: [] as DiscoveredBackendRow[],
    selectedDiscoveredBackend: -1,
    backendDiscoveryRuleIndex: null as number | null,
    backendDiscoveryBackendIndex: -1,
    routePathKinds: ROUTE_PATH_KINDS,
    routeHeaderKinds: ROUTE_HEADER_KINDS,
    routeQueryKinds: ROUTE_QUERY_KINDS,
    routeMethods: ROUTE_METHODS,
    routeTimeoutModes: ROUTE_TIMEOUT_MODES,
    routeBalancePolicies: ROUTE_BALANCE_POLICIES,
    routeRuleInvalid: false,
    routeBackendInvalid: false,
    routeNestedPluginsInvalid: false,
    wasmBindingOpen: false,
    wasmBindingLoading: false,
    wasmBindingSaving: false,
    wasmBindingScope: 'route',
    wasmBindingRuleIndex: -1,
    wasmBindingBackendIndex: -1,
    wasmBindingChainIndex: -1,
    wasmBindingDefinitionIndex: 0,
    wasmBindingExistingIdJson: '',
    wasmBindingSourceSpec: {} as Record<string, unknown>,
    wasmBindingDisplayName: '',
    wasmBindingSchema: null as unknown,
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
    wasmBindingSchemaError: '',
    wasmBindingDraftInitial: '',
    wasmVersionUncertain: false,
    renameName: '',
    editingName: '',
    copySourceName: '',
    createMode: true,
    loading: false,
    saving: false,
    error: '',
  },
  onShow() {
    if (!ensureSession())
      return
    setPageTitle(t('mini_nav_routes'))
    this.setData({ labels: labelsFor(PAGE_LABELS), routeTypeOptions: [{ label: t('route_type_http') }, { label: t('route_type_mcp') }] })
    const pluginUpdated = takePluginConfigRevision()
    if (this.data.draftInitialized && this.draftSnapshot() !== this.data.draftInitial) {
      if (pluginUpdated !== null)
        void this.refreshPluginInstanceContext()
      return
    }
    void this.load()
  },
  draftSnapshot() {
    return JSON.stringify([this.data.gateway, this.data.routeName, this.data.routeJson, this.data.renameName, this.data.createMode])
  },
  markDraft() {
    this.setData({ draftInitial: this.draftSnapshot(), draftInitialized: true })
  },
  async refreshPluginInstanceContext() {
    const gateway = this.data.gateway
    if (!gateway)
      return
    const requestId = ++routeContextRequestId
    const draftSnapshot = this.draftSnapshot()
    this.setData({ saving: true })
    try {
      const list = await spacegate.route.list({ gateway })
      if (requestId !== routeContextRequestId || this.data.gateway !== gateway || this.draftSnapshot() !== draftSnapshot)
        return
      let routePluginOptions: RoutePluginOption[] = []
      let routeWasmDefinitionOptions: RoutePluginOption[] = []
      let routePluginAvailabilityOptions: RoutePluginOption[] = []
      let routePluginItems: unknown[] = []
      let routePluginInventoryLoaded = false
      let routePluginError = ''
      try {
        const plugins = await spacegate.plugin.list({})
        if (requestId !== routeContextRequestId || this.data.gateway !== gateway || this.draftSnapshot() !== draftSnapshot)
          return
        routePluginOptions = buildRoutePluginOptions(plugins.items)
        routeWasmDefinitionOptions = buildRouteWasmDefinitionOptions(plugins.items)
        routePluginAvailabilityOptions = buildRoutePluginAvailabilityOptions(plugins.items)
        routePluginItems = plugins.items
        routePluginInventoryLoaded = true
      }
      catch (error) { routePluginError = describeError(error) }
      const patch: Record<string, unknown> = {
        version: list.version,
        draftVersion: list.version,
        routePluginOptions,
        routeWasmDefinitionOptions,
        routePluginAvailabilityOptions,
        routePluginInventoryLoaded,
        routePluginItems,
        routePluginError,
      }
      try {
        const config = parseJsonObject(this.data.routeJson, this.data.labels.mini_label_json)
        const backendGroups = buildRouteBackendRows(config, routePluginOptions, routePluginAvailabilityOptions, routePluginInventoryLoaded)
        Object.assign(patch, {
          routeRuleRows: buildRouteRuleRows(config, routePluginOptions, routePluginAvailabilityOptions, routePluginInventoryLoaded),
          routePluginRows: buildRoutePluginRows(config.plugins, routePluginOptions, routePluginAvailabilityOptions, routePluginInventoryLoaded),
          routeMcpBackendRows: backendGroups[0]?.ruleIndex === null ? backendGroups[0].backends : [],
        })
      }
      catch { /* keep the user's invalid JSON draft intact */ }
      if (requestId === routeContextRequestId && this.data.gateway === gateway && this.draftSnapshot() === draftSnapshot)
        this.setData(patch)
    }
    catch (error) {
      if (requestId === routeContextRequestId && this.data.gateway === gateway && this.draftSnapshot() === draftSnapshot)
        this.setData({ error: describeError(error) })
    }
    finally {
      if (requestId === routeContextRequestId)
        this.setData({ saving: false })
    }
  },
  async mayDiscard() {
    if (!this.data.draftInitialized || this.draftSnapshot() === this.data.draftInitial)
      return true
    return confirmAction(t('draft_discard_confirm'), '', t('route_discard_apply'))
  },
  async load() {
    const requestId = ++routeLoadRequestId
    routeContextRequestId += 1
    this.setData({ loading: true, saving: false, error: '' })
    try {
      const selection = await loadGatewaySelection()
      if (requestId !== routeLoadRequestId)
        return
      const current = (this.data.draftInitialized && this.data.gateway) || selection.current
      if (!current) {
        this.setData({ gatewayNames: [], gateway: '', routeRows: [], version: selection.version, ...(!this.data.draftInitialized ? { draftVersion: selection.version, draftInitialized: true } : {}) })
        if (!this.data.draftInitial)
          this.markDraft()
        return
      }
      const list = await spacegate.route.list({ gateway: current })
      if (requestId !== routeLoadRequestId)
        return
      let routePluginOptions: RoutePluginOption[] = []
      let routeWasmDefinitionOptions: RoutePluginOption[] = []
      let routePluginAvailabilityOptions: RoutePluginOption[] = []
      let routePluginInventoryLoaded = false
      let routePluginItems: unknown[] = []
      let routePluginError = ''
      try {
        const pluginList = await spacegate.plugin.list({})
        if (requestId !== routeLoadRequestId)
          return
        routePluginOptions = buildRoutePluginOptions(pluginList.items)
        routeWasmDefinitionOptions = buildRouteWasmDefinitionOptions(pluginList.items)
        routePluginAvailabilityOptions = buildRoutePluginAvailabilityOptions(pluginList.items)
        routePluginItems = pluginList.items
        routePluginInventoryLoaded = true
      }
      catch (error) {
        routePluginError = describeError(error)
      }
      const routeRows = buildRouteRows(list.items)
      this.setData({
        gatewayNames: selection.names,
        gatewayIndex: Math.max(0, selection.names.indexOf(current)),
        gateway: current,
        routeRows,
        visibleRouteRows: filterRouteRows(routeRows, this.data.searchQuery),
        version: list.version,
        routePluginOptions,
        routeWasmDefinitionOptions,
        routePluginAvailabilityOptions,
        routePluginInventoryLoaded,
        routePluginItems,
        routePluginError,
        ...(!this.data.draftInitialized ? { draftVersion: list.version, draftInitialized: true } : {}),
      })
      if (!this.data.draftInitial)
        this.markDraft()
    }
    catch (error) {
      if (requestId === routeLoadRequestId)
        this.setData({ error: describeError(error) })
    }
    finally {
      if (requestId === routeLoadRequestId)
        this.setData({ loading: false })
    }
  },
  async onGatewayChange(event: WxPickerEvent) {
    const index = Number(event.detail.value)
    const name = gatewayAt(this.data.gatewayNames, index)
    if (!name)
      return
    if (!await this.mayDiscard())
      return
    setCurrentGateway(name)
    this.setData({ gatewayIndex: index, gateway: name, editingName: '', createMode: true, routeName: '', routeJson: EMPTY_ROUTE_JSON, renameName: '', draftInitialized: false, draftInitial: '', renameNeedsReload: false, wasmVersionUncertain: false })
    this.syncRouteBasics(JSON.parse(EMPTY_ROUTE_JSON))
    void this.load()
  },
  async onSelectRoute(event: WxTapEvent) {
    if (this.data.loading || !this.data.gateway)
      return
    const index = datasetIndex(event, 'index')
    const row = this.data.visibleRouteRows[index]
    if (!row || !this.data.gateway)
      return
    if (!await this.mayDiscard())
      return
    try {
      const detail = await spacegate.route.get(this.data.gateway, row.name)
      const route = detail.route
      this.setData({
        editingName: row.name,
        copySourceName: '',
        routeName: row.name,
        routeJson: prettyJson(route ?? {}),
        renameName: '',
        version: detail.version,
        draftVersion: detail.version,
        draftInitialized: true,
        renameNeedsReload: false,
        wasmVersionUncertain: false,
        createMode: false,
        error: '',
      })
      this.syncRouteBasics(route)
      this.markDraft()
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
  },
  async onCopyRoute(event: WxTapEvent) {
    if (this.data.loading || !this.data.gateway)
      return
    if (!await this.mayDiscard())
      return
    const row = this.data.visibleRouteRows[datasetIndex(event, 'index')]
    if (!row)
      return
    const gateway = this.data.gateway
    try {
      await this.load()
      if (this.data.gateway !== gateway || this.data.loading || this.data.error)
        return
      if (!this.data.routeRows.some(current => current.name === row.name))
        return
      const detail = await spacegate.route.get(gateway, row.name)
      if (!isRecord(detail.route))
        throw new Error(this.data.labels.mini_required)
      const config: Record<string, unknown> = { ...detail.route, route_name: `${row.name}-copy` }
      this.setData({
        editingName: '',
        copySourceName: row.name,
        routeName: `${row.name}-copy`,
        routeJson: prettyJson(config),
        renameName: '',
        version: detail.version,
        draftVersion: detail.version,
        draftInitialized: true,
        renameNeedsReload: false,
        wasmVersionUncertain: false,
        createMode: true,
        error: '',
      })
      this.syncRouteBasics(config)
      this.markDraft()
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
  },
  async onStartCreate() {
    if (this.data.loading || !this.data.gateway)
      return
    if (!await this.mayDiscard())
      return
    const gateway = this.data.gateway
    await this.load()
    if (this.data.gateway !== gateway || this.data.loading || this.data.error)
      return
    this.setData({ editingName: '', copySourceName: '', routeName: '', routeJson: EMPTY_ROUTE_JSON, renameName: '', createMode: true, draftVersion: this.data.version, draftInitialized: true, wasmVersionUncertain: false, error: '' })
    this.syncRouteBasics(JSON.parse(EMPTY_ROUTE_JSON))
    this.markDraft()
  },
  onSearchInput(event: WxInputEvent) {
    const searchQuery = event.detail.value
    this.setData({ searchQuery, visibleRouteRows: filterRouteRows(this.data.routeRows, searchQuery) })
  },
  onRouteNameInput(event: WxInputEvent) {
    this.setData({ routeName: event.detail.value })
  },
  onRouteJsonInput(event: WxInputEvent) {
    const routeJson = event.detail.value
    try {
      const config = parseJsonObject(routeJson, this.data.labels.mini_label_json)
      const backendGroups = buildRouteBackendRows(config, this.data.routePluginOptions, this.data.routePluginAvailabilityOptions, this.data.routePluginInventoryLoaded)
      this.setData({ routeJson, ...routeBasics(config), routeRuleRows: buildRouteRuleRows(config, this.data.routePluginOptions, this.data.routePluginAvailabilityOptions, this.data.routePluginInventoryLoaded), routePluginRows: buildRoutePluginRows(config.plugins, this.data.routePluginOptions, this.data.routePluginAvailabilityOptions, this.data.routePluginInventoryLoaded), routeMcpBackendRows: backendGroups[0]?.ruleIndex === null ? backendGroups[0].backends : [], routeMetaInvalid: false, routeRuleInvalid: false, routeBackendInvalid: false, routeNestedPluginsInvalid: false })
    }
    catch {
      this.setData({ routeJson, routeMetaInvalid: false })
    }
  },
  syncRouteBasics(route: unknown) {
    const backendGroups = buildRouteBackendRows(route, this.data.routePluginOptions, this.data.routePluginAvailabilityOptions, this.data.routePluginInventoryLoaded)
    this.setData({ ...routeBasics(route), routeRuleRows: buildRouteRuleRows(route, this.data.routePluginOptions, this.data.routePluginAvailabilityOptions, this.data.routePluginInventoryLoaded), routePluginRows: buildRoutePluginRows(isRecord(route) ? route.plugins : [], this.data.routePluginOptions, this.data.routePluginAvailabilityOptions, this.data.routePluginInventoryLoaded), routeMcpBackendRows: backendGroups[0]?.ruleIndex === null ? backendGroups[0].backends : [], routeMetaInvalid: false, routeRuleInvalid: false, routeBackendInvalid: false, routeNestedPluginsInvalid: false })
  },
  updateRouteBasics(update: (config: Record<string, unknown>) => void) {
    try {
      const config = parseJsonObject(this.data.routeJson, this.data.labels.mini_label_json)
      update(config)
      const backendGroups = buildRouteBackendRows(config, this.data.routePluginOptions, this.data.routePluginAvailabilityOptions, this.data.routePluginInventoryLoaded)
      this.setData({ routeJson: prettyJson(config), ...routeBasics(config), routeRuleRows: buildRouteRuleRows(config, this.data.routePluginOptions, this.data.routePluginAvailabilityOptions, this.data.routePluginInventoryLoaded), routePluginRows: buildRoutePluginRows(config.plugins, this.data.routePluginOptions, this.data.routePluginAvailabilityOptions, this.data.routePluginInventoryLoaded), routeMcpBackendRows: backendGroups[0]?.ruleIndex === null ? backendGroups[0].backends : [], routeMetaInvalid: false, routeRuleInvalid: false, routeBackendInvalid: false, routeNestedPluginsInvalid: false, error: '' })
    }
    catch (error) {
      this.setData({ routeMetaInvalid: false, error: describeError(error) })
    }
  },
  onHostnamesEnabledChange(event: WxTapEvent & { detail: { value: boolean } }) {
    const enabled = event.detail.value
    this.updateRouteBasics((config) => { config.hostnames = enabled ? [] : null })
  },
  onHostnamesInput(event: WxInputEvent) {
    const hostnames = event.detail.value.split(/[\n,]/).map(value => value.trim()).filter(Boolean)
    this.updateRouteBasics((config) => { config.hostnames = hostnames })
  },
  onPriorityInput(event: WxInputEvent) {
    const text = event.detail.value.trim()
    const priority = text === '' ? undefined : Number(text)
    if (priority !== undefined && (!Number.isInteger(priority) || priority < -2147483648 || priority > 2147483647)) {
      this.setData({ routePriorityText: event.detail.value, routeMetaInvalid: true, error: this.data.labels.mini_route_priority_invalid })
      return
    }
    this.updateRouteBasics((config) => {
      if (priority === undefined) delete config.priority
      else config.priority = priority
    })
  },
  onToggleAdvancedJson() {
    this.setData({ showAdvancedJson: !this.data.showAdvancedJson })
  },
  async onCopyRouteJson() {
    if (typeof wx === 'undefined' || typeof wx.setClipboardData !== 'function') return
    try {
      const config = parseJsonObject(this.data.routeJson, this.data.labels.mini_label_json)
      if (!await confirmAction(t('mini_json_export_title'), t('mini_json_export_warning'), t('mini_json_copy')))
        return
      wx.setClipboardData({
        data: prettyJson(config),
        success: () => wx.showToast?.({ title: t('mini_json_copied'), icon: 'success' }),
      })
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
  },
  onPasteRouteJson() {
    if (typeof wx === 'undefined' || typeof wx.getClipboardData !== 'function') return
    wx.getClipboardData({
      success: (result) => {
        try {
          const config = parseJsonObject(result.data, this.data.labels.mini_label_json)
          this.setData({ routeJson: prettyJson(config), ...(typeof config.route_name === 'string' ? { routeName: config.route_name } : {}), error: '' })
          this.syncRouteBasics(config)
          this.markDraft()
        }
        catch (error) {
          this.setData({ error: describeError(error) })
        }
      },
      fail: (error) => this.setData({ error: describeError(error) }),
    })
  },
  updateRouteRules(update: (config: RouteRecord) => RouteRecord) {
    try {
      const current = parseJsonObject(this.data.routeJson, this.data.labels.mini_label_json) as RouteRecord
      const next = update(current)
      const backendGroups = buildRouteBackendRows(next, this.data.routePluginOptions, this.data.routePluginAvailabilityOptions, this.data.routePluginInventoryLoaded)
      this.setData({ routeJson: prettyJson(next), routeRuleRows: buildRouteRuleRows(next, this.data.routePluginOptions, this.data.routePluginAvailabilityOptions, this.data.routePluginInventoryLoaded), routePluginRows: buildRoutePluginRows(next.plugins, this.data.routePluginOptions, this.data.routePluginAvailabilityOptions, this.data.routePluginInventoryLoaded), routeMcpBackendRows: backendGroups[0]?.ruleIndex === null ? backendGroups[0].backends : [], routeRuleInvalid: false, routeBackendInvalid: false, routeNestedPluginsInvalid: false, error: '' })
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
  },
  onAddRule() {
    if (this.data.routeTypeIndex !== 0) return
    this.updateRouteRules(addRouteRule)
  },
  onRemoveRule(event: WxTapEvent) {
    const index = datasetIndex(event, 'index')
    if (this.data.routeRuleRows.length <= 1) {
      this.setData({ error: this.data.labels.route_rule_min_hint })
      return
    }
    this.updateRouteRules(config => removeRouteRule(config, index))
  },
  onRuleMatchAllChange(event: WxTapEvent & { detail: { value: boolean } }) {
    const index = datasetIndex(event, 'index')
    this.updateRouteRules(config => setRuleMatchAll(config, index, event.detail.value))
  },
  onAddMatch(event: WxTapEvent) {
    const index = Number(event.currentTarget.dataset.ruleIndex)
    this.updateRouteRules(config => addRouteMatch(config, index))
  },
  onRemoveMatch(event: WxTapEvent) {
    const ruleIndex = Number(event.currentTarget.dataset.ruleIndex)
    const matchIndex = Number(event.currentTarget.dataset.matchIndex)
    this.updateRouteRules(config => removeRouteMatch(config, ruleIndex, matchIndex))
  },
  onPathKindChange(event: WxPickerEvent & WxTapEvent) {
    const ruleIndex = Number(event.currentTarget.dataset.ruleIndex)
    const matchIndex = Number(event.currentTarget.dataset.matchIndex)
    const kind = ROUTE_PATH_KINDS[Number(event.detail.value)] ?? 'Prefix'
    this.updateRouteRules(config => updateRouteMatch(config, ruleIndex, matchIndex, (match) => {
      const path = isRecord(match.path) ? match.path : {}
      return { ...match, path: { ...path, kind } }
    }))
  },
  onMatchPathInput(event: WxInputEvent & WxTapEvent) {
    const ruleIndex = Number(event.currentTarget.dataset.ruleIndex)
    const matchIndex = Number(event.currentTarget.dataset.matchIndex)
    const field = String(event.currentTarget.dataset.field)
    const value = event.detail.value
    this.updateRouteRules(config => updateRouteMatch(config, ruleIndex, matchIndex, (match) => {
      const path = isRecord(match.path) ? match.path : {}
      return { ...match, path: { ...path, [field]: field === 'replace' && value === '' ? null : value } }
    }))
  },
  onMatchMethodsChange(event: WxTapEvent & { detail: { value: string[] } }) {
    const ruleIndex = Number(event.currentTarget.dataset.ruleIndex)
    const matchIndex = Number(event.currentTarget.dataset.matchIndex)
    const methods = event.detail.value.filter(value => ROUTE_METHODS.includes(value))
    this.updateRouteRules(config => updateRouteMatch(config, ruleIndex, matchIndex, match => ({ ...match, method: methods.length ? methods : null })))
  },
  updateMatchList(event: WxTapEvent, list: 'header' | 'query', action: 'add' | 'remove' | 'edit', field = '', value = '') {
    const ruleIndex = Number(event.currentTarget.dataset.ruleIndex)
    const matchIndex = Number(event.currentTarget.dataset.matchIndex)
    const itemIndex = Number(event.currentTarget.dataset.itemIndex)
    this.updateRouteRules(config => {
      const route = config
      const rule = Array.isArray(route.rules) && isRecord(route.rules[ruleIndex]) ? route.rules[ruleIndex] as Record<string, unknown> : {}
      const matches = Array.isArray(rule.matches) ? rule.matches : []
      const match = isRecord(matches[matchIndex]) ? matches[matchIndex] as Record<string, unknown> : {}
      const current = Array.isArray(match[list]) ? [...match[list] as unknown[]] : []
      if (action === 'add') {
        current.push(list === 'header' ? { kind: 'exact', name: '', value: '', replace: null } : { kind: 'exact', value: { key: '', value: '' } })
      }
      else if (action === 'remove') {
        current.splice(itemIndex, 1)
      }
      else if (itemIndex >= 0 && itemIndex < current.length && isRecord(current[itemIndex])) {
        const item = current[itemIndex] as Record<string, unknown>
        if (list === 'header') current[itemIndex] = { ...item, [field]: field === 'replace' && value === '' ? null : value }
        else {
          const kind = field === 'kind' ? value : String(item.kind ?? 'exact')
          const itemValue = isRecord(item.value) ? item.value : {}
          const key = field === 'key' ? value : String(itemValue.key ?? '')
          const contentField = kind === 'regular' ? 're' : 'value'
          const content = field === contentField ? value : String(itemValue[contentField] ?? '')
          current[itemIndex] = { ...item, kind, value: { key, [contentField]: content } }
        }
      }
      return updateRouteMatchList(route, ruleIndex, matchIndex, list, current.filter(isRecord))
    })
  },
  onAddHeader(event: WxTapEvent) { this.updateMatchList(event, 'header', 'add') },
  onRemoveHeader(event: WxTapEvent) { this.updateMatchList(event, 'header', 'remove') },
  onHeaderInput(event: WxInputEvent & WxTapEvent) {
    this.updateMatchList(event, 'header', 'edit', String(event.currentTarget.dataset.field), event.detail.value)
  },
  onHeaderKindChange(event: WxPickerEvent & WxTapEvent) {
    const kind = ROUTE_HEADER_KINDS[Number(event.detail.value)] ?? 'exact'
    this.updateMatchList(event, 'header', 'edit', 'kind', kind)
  },
  onAddQuery(event: WxTapEvent) { this.updateMatchList(event, 'query', 'add') },
  onRemoveQuery(event: WxTapEvent) { this.updateMatchList(event, 'query', 'remove') },
  onQueryInput(event: WxInputEvent & WxTapEvent) {
    this.updateMatchList(event, 'query', 'edit', String(event.currentTarget.dataset.field), event.detail.value)
  },
  onQueryKindChange(event: WxPickerEvent & WxTapEvent) {
    const kind = ROUTE_QUERY_KINDS[Number(event.detail.value)] ?? 'exact'
    this.updateMatchList(event, 'query', 'edit', 'kind', kind)
  },
  onRuleTimeoutInput(event: WxInputEvent & WxTapEvent) {
    const index = Number(event.currentTarget.dataset.index)
    const text = event.detail.value.trim()
    if (text && (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)))) {
      this.setData({ routeRuleInvalid: true, error: this.data.labels.mini_route_timeout_invalid })
      return
    }
    this.updateRouteRules(config => updateRouteRule(config, index, { timeout_ms: text ? Number(text) : null }))
  },
  onRuleTimeoutModeChange(event: WxPickerEvent & WxTapEvent) {
    const index = Number(event.currentTarget.dataset.index)
    const value = ROUTE_TIMEOUT_MODES[Number(event.detail.value)] ?? ''
    this.updateRouteRules(config => updateRouteRule(config, index, { timeout_mode: value || null }))
  },
  onRuleBalanceChange(event: WxPickerEvent & WxTapEvent) {
    const index = Number(event.currentTarget.dataset.index)
    const value = ROUTE_BALANCE_POLICIES[Number(event.detail.value)] ?? ''
    this.updateRouteRules(config => updateRouteRule(config, index, { balance_policy: value || null }))
  },
  onRulePluginsBlur(event: WxInputEvent & WxTapEvent) {
    const index = Number(event.currentTarget.dataset.index)
    try {
      const plugins = parseJsonArray(event.detail.value, this.data.labels.mini_label_plugins)
      this.updateRouteRules(config => updateRouteRule(config, index, { plugins }))
      this.setData({ routeNestedPluginsInvalid: false })
    }
    catch (error) {
      this.setData({ routeNestedPluginsInvalid: true, error: describeError(error) })
    }
  },
  backendRuleIndex(event: WxTapEvent): number | null {
    const index = Number(event.currentTarget.dataset.ruleIndex)
    return index < 0 ? null : index
  },
  onAddBackend(event: WxTapEvent) {
    const ruleIndex = this.backendRuleIndex(event)
    this.updateRouteRules(config => addRouteBackend(config, ruleIndex))
  },
  onRemoveBackend(event: WxTapEvent) {
    const ruleIndex = this.backendRuleIndex(event)
    const backendIndex = Number(event.currentTarget.dataset.backendIndex)
    const backendRows = ruleIndex === null ? this.data.routeMcpBackendRows : this.data.routeRuleRows[ruleIndex]?.backends ?? []
    if (ruleIndex === null && backendRows.length <= 1) {
      this.setData({ error: this.data.labels.route_mcp_backend_min_hint })
      return
    }
    this.updateRouteRules(config => removeRouteBackend(config, ruleIndex, backendIndex))
  },
  onBackendKindChange(event: WxPickerEvent & WxTapEvent) {
    const ruleIndex = this.backendRuleIndex(event)
    const backendIndex = Number(event.currentTarget.dataset.backendIndex)
    const kind = ROUTE_BACKEND_KINDS[Number(event.detail.value)] ?? 'Host'
    this.updateRouteRules(config => setRouteBackendKind(config, ruleIndex, backendIndex, kind))
  },
  onBackendInput(event: WxInputEvent & WxTapEvent) {
    const ruleIndex = this.backendRuleIndex(event)
    const backendIndex = Number(event.currentTarget.dataset.backendIndex)
    const field = String(event.currentTarget.dataset.field)
    const text = event.detail.value.trim()
    let patch: RouteRecord
    if (field === 'port' || field === 'weight' || field === 'timeout_ms') {
      if (text && (!/^\d+(\.\d+)?$/.test(text) || !Number.isFinite(Number(text)) || Number(text) < 0 || (field !== 'weight' && !Number.isInteger(Number(text))) || (field === 'port' && (Number(text) < 1 || Number(text) > 65535)))) {
        this.setData({ routeBackendInvalid: true, error: this.data.labels.mini_route_backend_invalid })
        return
      }
      const key = field === 'timeout_ms' ? 'timeout_ms' : field
      patch = { [key]: text ? Number(text) : null }
    }
    else if (['host', 'serviceName', 'namespace', 'filePath'].includes(field)) {
      const row = ruleIndex === null ? this.data.routeMcpBackendRows[backendIndex] : this.data.routeRuleRows[ruleIndex]?.backends[backendIndex]
      const host: RouteRecord = { kind: row?.hostKind ?? 'Host' }
      if (field === 'host') host.host = event.detail.value
      if (field === 'serviceName') host.name = event.detail.value
      if (field === 'namespace') host.namespace = event.detail.value
      if (field === 'filePath') host.path = event.detail.value
      patch = { host }
    }
    else {
      return
    }
    this.updateRouteRules(config => updateRouteBackend(config, ruleIndex, backendIndex, patch))
  },
  onBackendProtocolChange(event: WxPickerEvent & WxTapEvent) {
    const ruleIndex = this.backendRuleIndex(event)
    const backendIndex = Number(event.currentTarget.dataset.backendIndex)
    const protocol = ROUTE_BACKEND_PROTOCOLS[Number(event.detail.value)] ?? ''
    this.updateRouteRules(config => updateRouteBackend(config, ruleIndex, backendIndex, { protocol: protocol || null }))
  },
  onBackendTimeoutModeChange(event: WxPickerEvent & WxTapEvent) {
    const ruleIndex = this.backendRuleIndex(event)
    const backendIndex = Number(event.currentTarget.dataset.backendIndex)
    const value = ROUTE_TIMEOUT_MODES[Number(event.detail.value)] ?? ''
    this.updateRouteRules(config => updateRouteBackend(config, ruleIndex, backendIndex, { timeout_mode: value || null }))
  },
  onBackendDowngradeChange(event: WxTapEvent & { detail: { value: boolean } }) {
    const ruleIndex = this.backendRuleIndex(event)
    const backendIndex = Number(event.currentTarget.dataset.backendIndex)
    this.updateRouteRules(config => updateRouteBackend(config, ruleIndex, backendIndex, { downgrade_http2: event.detail.value }))
  },
  onBackendPluginsBlur(event: WxInputEvent & WxTapEvent) {
    const ruleIndex = this.backendRuleIndex(event)
    const backendIndex = Number(event.currentTarget.dataset.backendIndex)
    try {
      const plugins = parseJsonArray(event.detail.value, this.data.labels.mini_label_plugins)
      this.updateRouteRules(config => updateRouteBackend(config, ruleIndex, backendIndex, { plugins }))
      this.setData({ routeNestedPluginsInvalid: false })
    }
    catch (error) {
      this.setData({ routeNestedPluginsInvalid: true, error: describeError(error) })
    }
  },
  updateRoutePluginBindings(scope: string, ruleIndex: number, backendIndex: number, update: (bindings: unknown[]) => unknown[]) {
    this.updateRouteRules((config) => {
      const current = routePluginBindings(config, scope, ruleIndex, backendIndex)
      return withRoutePluginBindings(config, scope, ruleIndex, backendIndex, update([...current]))
    })
  },
  onRoutePluginAdd(event: WxPickerEvent & WxTapEvent) {
    const scope = String(event.currentTarget.dataset.scope)
    const ruleIndex = Number(event.currentTarget.dataset.ruleIndex ?? -1)
    const backendIndex = Number(event.currentTarget.dataset.backendIndex ?? -1)
    const option = this.data.routePluginOptions[Number(event.detail.value)]
    if (!option) return
    try {
      const binding = JSON.parse(option.valueJson) as RouteRecord
      this.updateRoutePluginBindings(scope, ruleIndex, backendIndex, (bindings) => {
        if (bindings.some(item => scope === 'route' ? isRecord(item) && item.code === binding.code : samePluginBinding(item, binding))) return bindings
        return [...bindings, binding]
      })
    }
    catch (error) { this.setData({ error: describeError(error) }) }
  },
  onEditPluginInstance(event: WxTapEvent) {
    const scope = String(event.currentTarget.dataset.scope)
    const ruleIndex = Number(event.currentTarget.dataset.ruleIndex ?? -1)
    const backendIndex = Number(event.currentTarget.dataset.backendIndex ?? -1)
    const bindingIndex = Number(event.currentTarget.dataset.bindingIndex)
    try {
      const config = parseJsonObject(this.data.routeJson, this.data.labels.mini_label_json)
      const binding = routePluginBindings(config, scope, ruleIndex, backendIndex)[bindingIndex]
      if (isRecord(binding) && typeof binding.code === 'string')
        openPluginInstance(binding)
    }
    catch (error) { this.setData({ error: describeError(error) }) }
  },
  onRoutePluginPriorityInput(event: WxInputEvent & WxTapEvent) {
    const scope = String(event.currentTarget.dataset.scope)
    const ruleIndex = Number(event.currentTarget.dataset.ruleIndex ?? -1)
    const backendIndex = Number(event.currentTarget.dataset.backendIndex ?? -1)
    const index = Number(event.currentTarget.dataset.bindingIndex)
    const text = event.detail.value.trim()
    const priority = Number(text)
    if (!text || !Number.isInteger(priority) || priority < -2147483648 || priority > 2147483647) {
      this.setData({ error: this.data.labels.mini_invalid_priority })
      return
    }
    this.updateRoutePluginBindings(scope, ruleIndex, backendIndex, (bindings) => {
      if (!isRecord(bindings[index])) return bindings
      bindings[index] = { ...bindings[index] as RouteRecord, priority }
      return bindings
    })
  },
  onRoutePluginMove(event: WxTapEvent) {
    const scope = String(event.currentTarget.dataset.scope)
    const ruleIndex = Number(event.currentTarget.dataset.ruleIndex ?? -1)
    const backendIndex = Number(event.currentTarget.dataset.backendIndex ?? -1)
    const index = Number(event.currentTarget.dataset.bindingIndex)
    const target = index + Number(event.currentTarget.dataset.delta)
    this.updateRoutePluginBindings(scope, ruleIndex, backendIndex, (bindings) => {
      if (index < 0 || target < 0 || index >= bindings.length || target >= bindings.length)
        return bindings
      ;[bindings[index], bindings[target]] = [bindings[target], bindings[index]]
      return bindings
    })
  },
  onRoutePluginRemove(event: WxTapEvent) {
    const scope = String(event.currentTarget.dataset.scope)
    const ruleIndex = Number(event.currentTarget.dataset.ruleIndex ?? -1)
    const backendIndex = Number(event.currentTarget.dataset.backendIndex ?? -1)
    const index = Number(event.currentTarget.dataset.bindingIndex)
    this.updateRoutePluginBindings(scope, ruleIndex, backendIndex, bindings => bindings.filter((_, itemIndex) => itemIndex !== index))
  },
  wasmDefinition(index: number): RouteRecord | null {
    const option = this.data.routeWasmDefinitionOptions[index]
    if (!option)
      return null
    try {
      const id = JSON.parse(option.valueJson) as RouteRecord
      return this.data.routePluginItems.find((item) => {
        if (!isRecord(item))
          return false
        const current = isRecord(item.id) ? item.id : item
        return current.code === id.code && current.kind === 'named' && current.name === id.name
      }) as RouteRecord ?? null
    }
    catch { return null }
  },
  async openWasmBinding(scope: string, ruleIndex: number, backendIndex: number, definitionIndex: number, existingId: RouteRecord | null = null, chainIndex = -1) {
    const routeName = this.data.routeName.trim()
    if (!routeName) {
      this.setData({ error: this.data.labels.mini_required })
      return
    }
    this.setData({ wasmBindingOpen: true, wasmBindingLoading: true, wasmBindingSaving: false, wasmBindingScope: scope, wasmBindingRuleIndex: ruleIndex, wasmBindingBackendIndex: backendIndex, wasmBindingChainIndex: chainIndex, wasmBindingExistingIdJson: existingId ? JSON.stringify(existingId) : '', wasmBindingError: '' })
    try {
      const list = await spacegate.plugin.list({})
      if (list.version !== this.data.draftVersion) {
        this.setData({ wasmBindingOpen: false, wasmBindingLoading: false, wasmVersionUncertain: true, error: this.data.labels.route_wasm_binding_write_uncertain })
        return
      }
      const options = buildRouteWasmDefinitionOptions(list.items)
      this.setData({ routePluginItems: list.items, routeWasmDefinitionOptions: options })
      if (!options[definitionIndex]) {
        this.setData({ wasmBindingLoading: false, wasmBindingOpen: false, error: this.data.labels.route_wasm_binding_empty })
        return
      }
      const base = this.wasmDefinition(definitionIndex)
      if (!base)
        throw new Error(this.data.labels.route_wasm_binding_empty)
      const baseId = isRecord(base.id) ? base.id : base
      const baseSpec = isRecord(base.spec) ? base.spec : {}
      const scopeOwner = routeWasmBindingOwner(routeName, scope, ruleIndex, backendIndex, this.data.routeTypeIndex === 1)
      const generatedName = miniStableWasmBindingId(scope, scopeOwner, String(baseId.name ?? ''), this.data.gateway)
      const requestedExisting = existingId
        ? list.items.find((item) => {
            if (!isRecord(item))
              return false
            const id = isRecord(item.id) ? item.id : item
            return id.code === existingId.code && id.kind === existingId.kind && id.name === existingId.name && id.uid === existingId.uid
          })
        : null
      const requestedSpec = isRecord(requestedExisting) && isRecord(requestedExisting.spec) ? requestedExisting.spec : {}
      const requestedOwned = requestedSpec.binding_scope === scope && requestedSpec.binding_owner === scopeOwner && requestedSpec.binding_base_plugin === baseId.name && (requestedSpec.binding_gateway === undefined || requestedSpec.binding_gateway === this.data.gateway.trim())
      const scopedExisting = list.items.find((item) => {
            if (!isRecord(item))
              return false
            const id = isRecord(item.id) ? item.id : item
            const spec = isRecord(item.spec) ? item.spec : {}
            return id.code === baseId.code && id.kind === 'named' && id.name === generatedName && spec.binding_scope === scope && spec.binding_owner === scopeOwner && spec.binding_base_plugin === baseId.name && spec.binding_gateway === this.data.gateway.trim()
          })
      const existing = requestedOwned ? requestedExisting : scopedExisting
      const sourceExisting = requestedExisting ?? existing
      const existingSpec = isRecord(sourceExisting) && isRecord(sourceExisting.spec) ? sourceExisting.spec : {}
      const effectiveExistingId = existing && isRecord(existing)
        ? (isRecord(existing.id) ? existing.id : existing)
        : null
      const sourceValue = existingSpec.plugin_config ?? existingSpec.default_config ?? baseSpec.plugin_config ?? baseSpec.default_config ?? {}
      const mode = typeof existingSpec.binding_config_mode === 'string' ? existingSpec.binding_config_mode : 'default'
      const configEditable = mode !== 'default' && ((['schema', 'json', 'yaml'].includes(mode) && isRecord(sourceValue)) || (mode === 'xml' && typeof sourceValue === 'string'))
      let schema: unknown = null
      let schemaError = ''
      try {
        const schemaResult = await spacegate.plugin.wasmSchema({ code: String(baseId.code), kind: 'named', name: String(baseId.name) })
        if (schemaResult.version !== this.data.draftVersion) {
          this.setData({ wasmBindingLoading: false, wasmBindingOpen: false, wasmVersionUncertain: true, error: this.data.labels.route_wasm_binding_write_uncertain })
          return
        }
        schema = schemaResult.schema
      }
      catch (error) { schemaError = describeError(error) }
      const initialized = isRecord(sourceValue) ? buildNativeSchemaFields(schema, sourceValue) : { value: {}, fields: [] as NativeSchemaField[] }
      const existingRecord = isRecord(sourceExisting) ? sourceExisting : {}
      const existingIdJson = effectiveExistingId ? JSON.stringify(effectiveExistingId) : ''
      const displayName = typeof existingSpec.binding_display_name === 'string' ? existingSpec.binding_display_name : typeof existingRecord.display_name === 'string' ? existingRecord.display_name : `${scope} / ${scopeOwner} / ${String(baseId.name)}`
      const configJson = mode === 'yaml' && isRecord(sourceValue)
        ? stringifyMiniWasmYaml(sourceValue)
        : mode === 'xml' && typeof sourceValue === 'string'
          ? sourceValue
          : prettyJson(isRecord(sourceValue) ? sourceValue : {})
      this.setData({
        wasmBindingDefinitionIndex: definitionIndex,
        wasmBindingExistingIdJson: existingIdJson,
        wasmBindingSourceSpec: { ...existingSpec },
        wasmBindingDisplayName: displayName,
        wasmBindingSchema: schema,
        wasmBindingFields: initialized.fields,
        wasmBindingDefaultConfig: JSON.parse(JSON.stringify(sourceValue)),
        wasmBindingConfig: initialized.value,
        wasmBindingConfigJson: configJson,
        wasmBindingMode: mode,
        wasmBindingModeIndex: Math.max(0, ['default', 'schema', 'json', 'yaml', 'xml'].indexOf(mode)),
        wasmBindingModeOptions: this.data.wasmBindingModeOptions,
        wasmBindingConfigEditable: configEditable,
        wasmBindingSchemaError: schemaError,
        wasmBindingLoading: false,
        wasmBindingOpen: true,
        wasmBindingError: '',
        wasmBindingDraftInitial: JSON.stringify([existingIdJson, displayName, mode, initialized.value, configJson]),
      })
    }
    catch (error) {
      this.setData({ wasmBindingLoading: false, wasmBindingOpen: false, error: describeError(error) })
    }
  },
  async onAddRouteWasm(event: WxTapEvent) {
    const scope = String(event.currentTarget.dataset.scope)
    const ruleIndex = Number(event.currentTarget.dataset.ruleIndex ?? -1)
    const backendIndex = Number(event.currentTarget.dataset.backendIndex ?? -1)
    if (this.data.routeWasmDefinitionOptions.length === 0) {
      this.setData({ error: this.data.labels.route_wasm_binding_empty })
      return
    }
    await this.openWasmBinding(scope, ruleIndex, backendIndex, 0)
  },
  async onEditRouteWasm(event: WxTapEvent) {
    const scope = String(event.currentTarget.dataset.scope)
    const ruleIndex = Number(event.currentTarget.dataset.ruleIndex ?? -1)
    const backendIndex = Number(event.currentTarget.dataset.backendIndex ?? -1)
    const bindingIndex = Number(event.currentTarget.dataset.bindingIndex)
    let binding: RouteRecord | null = null
    try {
      const config = parseJsonObject(this.data.routeJson, this.data.labels.mini_label_json)
      binding = isRecord(routePluginBindings(config, scope, ruleIndex, backendIndex)[bindingIndex]) ? routePluginBindings(config, scope, ruleIndex, backendIndex)[bindingIndex] as RouteRecord : null
    }
    catch { /* route JSON validation is handled by save */ }
    if (!binding)
      return
    let list: Awaited<ReturnType<typeof spacegate.plugin.list>>
    try {
      list = await spacegate.plugin.list({})
    }
    catch (error) {
      this.setData({ error: describeError(error) })
      return
    }
    const instance = list.items.find((item) => {
      if (!isRecord(item))
        return false
      const id = isRecord(item.id) ? item.id : item
      return id.code === binding!.code && id.kind === binding!.kind && id.name === binding!.name && id.uid === binding!.uid
    })
    const spec = isRecord(instance) && isRecord(instance.spec) ? instance.spec : {}
    const instanceId = isRecord(instance) ? (isRecord(instance.id) ? instance.id : instance) : {}
    const baseName = typeof spec.binding_base_plugin === 'string'
      ? spec.binding_base_plugin
      : !spec.binding_scope && instanceId.kind === 'named'
          ? String(instanceId.name ?? '')
          : ''
    const definitionIndex = this.data.routeWasmDefinitionOptions.findIndex((option) => {
      try {
        const id = JSON.parse(option.valueJson) as RouteRecord
        return id.code === binding!.code && id.name === baseName
      }
      catch { return false }
    })
    if (!baseName || definitionIndex < 0) {
      this.setData({ error: this.data.labels.route_wasm_binding_empty })
      return
    }
    const isDefinition = !spec.binding_scope && instanceId.kind === 'named'
    const bindingId = {
      code: binding.code,
      kind: binding.kind,
      ...(binding.name ? { name: binding.name } : {}),
      ...(binding.uid ? { uid: binding.uid } : {}),
    }
    await this.openWasmBinding(scope, ruleIndex, backendIndex, definitionIndex, isDefinition ? null : bindingId, bindingIndex)
  },
  async onWasmDefinitionChange(event: WxPickerEvent) {
    if (this.wasmBindingSnapshot() !== this.data.wasmBindingDraftInitial && !await confirmAction(t('draft_discard_confirm'), '', t('route_discard_apply')))
      return
    await this.openWasmBinding(this.data.wasmBindingScope, this.data.wasmBindingRuleIndex, this.data.wasmBindingBackendIndex, Number(event.detail.value), this.data.wasmBindingExistingIdJson ? JSON.parse(this.data.wasmBindingExistingIdJson) as RouteRecord : null)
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
      const raw = field.kind === 'enum'
        ? field.options[Number(event.detail.value)]?.valueJson ?? ''
        : event.detail.value
      const config = updateNativeSchemaField(this.data.wasmBindingConfig, field, raw)
      const initialized = buildNativeSchemaFields(this.data.wasmBindingSchema, config)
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
      const parsed = this.data.wasmBindingMode === 'yaml'
        ? parseMiniWasmYaml(text)
        : this.data.wasmBindingMode === 'xml'
          ? validateMiniWasmXml(text)
          : parseJsonObject(text, this.data.labels.mini_label_json)
      if (this.data.wasmBindingMode === 'xml') {
        this.setData({ wasmBindingConfigJson: text, wasmBindingError: '' })
        return
      }
      const initialized = buildNativeSchemaFields(this.data.wasmBindingSchema, parsed)
      this.setData({ wasmBindingConfigJson: text, wasmBindingConfig: initialized.value, wasmBindingFields: initialized.fields, wasmBindingError: '' })
    }
    catch (error) {
      this.setData({ wasmBindingConfigJson: text, wasmBindingError: describeError(error) })
    }
  },
  wasmBindingSnapshot(): string {
    return JSON.stringify([this.data.wasmBindingExistingIdJson, this.data.wasmBindingDisplayName, this.data.wasmBindingMode, this.data.wasmBindingConfig, this.data.wasmBindingConfigJson])
  },
  async closeWasmBinding() {
    if (this.data.wasmBindingSaving)
      return
    if (this.wasmBindingSnapshot() !== this.data.wasmBindingDraftInitial && !await confirmAction(t('draft_discard_confirm'), '', t('route_discard_apply')))
      return
    this.setData({ wasmBindingOpen: false, wasmBindingError: '' })
  },
  async onSaveWasmBinding() {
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
    let runtimeConfig: unknown
    if (!this.data.wasmBindingConfigEditable) {
      runtimeConfig = this.data.wasmBindingDefaultConfig
    }
    else if (this.data.wasmBindingMode === 'yaml') {
      try {
        runtimeConfig = parseMiniWasmYaml(this.data.wasmBindingConfigJson)
      }
      catch (error) {
        this.setData({ wasmBindingError: describeError(error) })
        return
      }
    }
    else if (this.data.wasmBindingMode === 'xml') {
      try {
        runtimeConfig = validateMiniWasmXml(this.data.wasmBindingConfigJson)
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
      runtimeConfig = this.data.wasmBindingConfig
    }
    else {
      try {
        runtimeConfig = parseJsonObject(this.data.wasmBindingConfigJson, this.data.labels.route_wasm_binding_config)
      }
      catch (error) {
        this.setData({ wasmBindingError: describeError(error) })
        return
      }
    }
    const scope = this.data.wasmBindingScope
    const ruleIndex = this.data.wasmBindingRuleIndex
    const backendIndex = this.data.wasmBindingBackendIndex
    const owner = routeWasmBindingOwner(this.data.routeName.trim(), scope, ruleIndex, backendIndex, this.data.routeTypeIndex === 1)
    const id = this.data.wasmBindingExistingIdJson
      ? JSON.parse(this.data.wasmBindingExistingIdJson) as RouteRecord
      : null
    const existing = id
      ? this.data.routePluginItems.find((item) => {
          if (!isRecord(item))
            return false
          const current = isRecord(item.id) ? item.id : item
          return current.code === id.code && current.kind === id.kind && current.name === id.name && current.uid === id.uid
        })
      : null
    let plugin: ReturnType<typeof createMiniWasmBinding>
    try {
      plugin = createMiniWasmBinding(base, scope, owner, runtimeConfig, this.data.gateway)
      if (existing && isRecord(existing)) {
        const existingSpec = isRecord(existing.spec) ? existing.spec : {}
        const proposedSpec = isRecord(plugin.spec) ? plugin.spec : {}
        plugin = {
          ...plugin,
          id: id as typeof plugin.id,
          displayName: this.data.wasmBindingDisplayName.trim(),
          spec: {
            ...proposedSpec,
            ...existingSpec,
            default_config: runtimeConfig,
            plugin_config: runtimeConfig,
            binding_config_mode: this.data.wasmBindingMode,
            binding_gateway: this.data.gateway.trim(),
            binding_scope: scope,
            binding_owner: owner,
            binding_base_plugin: String((isRecord(base.id) ? base.id : base).name),
            binding_display_name: this.data.wasmBindingDisplayName.trim(),
          },
        }
      }
      else {
        const proposedSpec = isRecord(plugin.spec) ? plugin.spec : {}
        plugin = {
          ...plugin,
          displayName: this.data.wasmBindingDisplayName.trim(),
          spec: { ...proposedSpec, ...this.data.wasmBindingSourceSpec, default_config_disable: false, default_config: runtimeConfig, plugin_config: runtimeConfig, binding_config_mode: this.data.wasmBindingMode, binding_gateway: this.data.gateway.trim(), binding_scope: scope, binding_owner: owner, binding_base_plugin: String((isRecord(base.id) ? base.id : base).name), binding_display_name: this.data.wasmBindingDisplayName.trim() },
        }
      }
    }
    catch (error) {
      this.setData({ wasmBindingError: describeError(error) })
      return
    }
    if (scope === 'route' && !existing) {
      try {
        const route = parseJsonObject(this.data.routeJson, this.data.labels.mini_label_json)
        if (routePluginBindings(route, scope, ruleIndex, backendIndex).some((item, index) => index !== this.data.wasmBindingChainIndex && isRecord(item) && item.code === plugin.id.code)) {
          this.setData({ wasmBindingError: this.data.labels.route_wasm_binding_invalid })
          return
        }
      }
      catch (error) {
        this.setData({ wasmBindingError: describeError(error) })
        return
      }
    }
    const version = this.data.draftVersion
    this.setData({ wasmBindingSaving: true, wasmBindingError: '' })
    try {
      const result = await spacegate.plugin.upsert({ plugin, version, create: !existing })
      if (result.version !== version + 1) {
        this.setData({ wasmBindingSaving: false, wasmBindingOpen: false, wasmVersionUncertain: true, error: this.data.labels.route_wasm_binding_write_uncertain })
        return
      }
      this.setData({ draftVersion: result.version, version: result.version, wasmBindingSaving: false, wasmBindingOpen: false })
      const binding = { ...plugin.id, priority: 0 }
      const chainIndex = this.data.wasmBindingChainIndex
      this.updateRoutePluginBindings(scope, ruleIndex, backendIndex, (bindings) => {
        if (chainIndex >= 0 && chainIndex < bindings.length) {
          const previous = isRecord(bindings[chainIndex]) ? bindings[chainIndex] as RouteRecord : {}
          bindings[chainIndex] = { ...binding, priority: Number.isInteger(previous.priority) ? previous.priority : 0 }
          return bindings
        }
        return bindings.some(item => samePluginBinding(item, binding)) ? bindings : [...bindings, binding]
      })
      toastDone(t('route_wasm_binding_saved'))
      // Keep the just-written instance available so a second scope can reuse its definition and config defaults.
      this.setData({ routePluginItems: [...this.data.routePluginItems.filter(item => !isRecord(item) || JSON.stringify(isRecord(item.id) ? item.id : item) !== JSON.stringify(plugin.id)), { id: plugin.id, display_name: plugin.displayName, spec: plugin.spec }] })
    }
    catch (error) {
      this.setData({ wasmBindingSaving: false, wasmBindingOpen: false, wasmVersionUncertain: true, error: this.data.labels.route_wasm_binding_write_uncertain || describeError(error) })
    }
  },
  async onDiscoverBackend(event: WxTapEvent) {
    const ruleIndex = this.backendRuleIndex(event)
    const backendIndex = Number(event.currentTarget.dataset.backendIndex)
    this.setData({ backendDiscoveryOpen: true, backendDiscoveryLoading: true, backendDiscoveryError: '', backendDiscoveryRows: [], selectedDiscoveredBackend: -1, backendDiscoveryRuleIndex: ruleIndex, backendDiscoveryBackendIndex: backendIndex })
    try {
      const result = await spacegate.discovery.backends()
      const rows = result.items.flatMap((item, index): DiscoveredBackendRow[] => {
        if (!isRecord(item)) return []
        const kind = typeof item.kind === 'string' ? item.kind : ''
        const label = kind === 'Host' && typeof item.host === 'string' ? item.host
          : kind === 'K8sService' && typeof item.name === 'string' && typeof item.namespace === 'string' ? `${item.name}.${item.namespace}`
            : kind === 'File' && typeof item.path === 'string' ? item.path : ''
        return label ? [{ index, label, kind, host: item }] : []
      })
      this.setData({ backendDiscoveryRows: rows, selectedDiscoveredBackend: rows.length ? rows[0].index : -1, backendDiscoveryLoading: false })
    }
    catch {
      this.setData({ backendDiscoveryLoading: false, backendDiscoveryError: this.data.labels.route_backend_discovery_failed })
    }
  },
  onSelectDiscoveredBackend(event: WxTapEvent) {
    this.setData({ selectedDiscoveredBackend: Number(event.currentTarget.dataset.index) })
  },
  onApplyDiscoveredBackend() {
    const row = this.data.backendDiscoveryRows.find(item => item.index === this.data.selectedDiscoveredBackend)
    if (!row) return
    const ruleIndex = this.data.backendDiscoveryRuleIndex
    const backendIndex = this.data.backendDiscoveryBackendIndex
    this.updateRouteRules(config => setRouteBackendHost(config, ruleIndex, backendIndex, row.host, row.kind === 'File' ? null : undefined))
    this.setData({ backendDiscoveryOpen: false })
  },
  onCloseBackendDiscovery() {
    this.setData({ backendDiscoveryOpen: false })
  },
  onMcpTransportChange(event: WxPickerEvent) {
    const transport = this.data.routeMcpTransports[Number(event.detail.value)] ?? 'streamable_http'
    this.updateRouteRules((config) => {
      config.transport = transport
      config.legacy_sse = transport === 'legacy_sse'
        ? (isRecord(config.legacy_sse) ? config.legacy_sse : { sse_path: '/sse', message_path: '/message' })
        : null
      if (typeof config.path !== 'string') config.path = '/mcp'
      return config
    })
  },
  onMcpInput(event: WxInputEvent & WxTapEvent) {
    const field = String(event.currentTarget.dataset.field)
    const value = event.detail.value
    this.updateRouteRules((config) => {
      if (field === 'sse_path' || field === 'message_path') {
        const legacy = isRecord(config.legacy_sse) ? config.legacy_sse : { sse_path: '/sse', message_path: '/message' }
        config.legacy_sse = { ...legacy, [field]: value }
      }
      else config[field] = value
      return config
    })
  },
  onMcpTimeoutModeChange(event: WxPickerEvent) {
    const value = this.data.routeMcpTimeoutModes[Number(event.detail.value)] ?? 'disabled'
    this.updateRouteRules(config => ({ ...config, timeout_mode: value }))
  },
  onMcpSessionAffinityChange(event: WxPickerEvent) {
    const value = this.data.routeMcpSessionAffinities[Number(event.detail.value)] ?? 'mcp_session'
    this.updateRouteRules(config => ({ ...config, session_affinity: value }))
  },
  async onApplyRouteTemplate(event: WxTapEvent) {
    const template = String(event.currentTarget.dataset.template)
    if (!['api', 'static', 'k8s'].includes(template)) return
    if (!await confirmAction(t('route_examples'), t('route_template_apply_confirm'), t('route_type_apply'))) return
    const routeName = this.data.routeName.trim() || `${template}-route`
    const backend = template === 'static'
      ? { host: { kind: 'File', path: '/var/www/spacegate-admin' }, port: null }
      : template === 'k8s'
        ? { host: { kind: 'K8sService', name: 'service-name', namespace: 'default' }, port: 80 }
        : { host: { kind: 'Host', host: '127.0.0.1' }, port: 8080 }
    const config = {
      route_name: routeName,
      hostnames: template === 'k8s' ? ['api.example.com'] : null,
      plugins: [],
      priority: template === 'api' ? 100 : template === 'k8s' ? 50 : 0,
      rules: [{
        matches: [{ path: { kind: 'Prefix', value: template === 'api' ? '/api/' : '/', replace: template === 'api' ? '/' : null }, header: null, query: null, method: null }],
        plugins: [], backends: [{ ...backend, timeout_ms: null, timeout_mode: null, protocol: 'http', downgrade_http2: false, weight: 1, plugins: [] }],
        timeout_ms: template === 'static' ? null : 5000, timeout_mode: null, balance_policy: null,
      }],
    }
    this.setData({ routeName, routeJson: prettyJson(config), showAdvancedJson: false, error: '' })
    this.syncRouteBasics(config)
    this.markDraft()
  },
  async onRouteTypeChange(event: WxPickerEvent) {
    const type = Number(event.detail.value) === 1 ? 'mcp' : 'http'
    if (type === (this.data.routeTypeIndex === 1 ? 'mcp' : 'http'))
      return
    if (!await confirmAction(t('route_type_discard_confirm'), '', t('route_type_apply')))
      return
    const config = newRouteConfig(this.data.routeName.trim(), type)
    this.setData({ routeJson: prettyJson(config), showAdvancedJson: false })
    this.syncRouteBasics(config)
    this.markDraft()
  },
  onRenameInput(event: WxInputEvent) {
    this.setData({ renameName: event.detail.value })
  },
  buildConfig(): Record<string, unknown> {
    const config = parseJsonObject(this.data.routeJson, this.data.labels.mini_label_json)
    config.route_name = this.data.routeName.trim()
    return config
  },
  async prepareRenamedRoute(config: Record<string, unknown>, newName: string): Promise<Record<string, unknown> | null> {
    if (!hasWasmBindings(config))
      return { ...config, route_name: newName }
    let items: unknown[]
    try {
      const list = await spacegate.plugin.list({})
      if (list.version !== this.data.draftVersion) {
        this.setData({ renameNeedsReload: true, error: t('route_rename_uncertain') })
        return null
      }
      items = list.items
    }
    catch (error) {
      this.setData({ error: describeError(error) })
      return null
    }
    let plan: ReturnType<typeof planRouteWasmBindings>
    try {
      plan = planRouteWasmBindings({ ...config, route_name: newName }, items, this.data.gateway)
    }
    catch (error) {
      this.setData({ error: error instanceof Error && error.message === 'WASM_BINDING_IDENTITY_CONFLICT' ? t('wasm_binding_identity_conflict') : t('wasm_copy_source_missing') })
      return null
    }
    let completed = 0
    for (const plugin of plan.creates) {
      const previous = this.data.draftVersion
      try {
        const result = await spacegate.plugin.upsert({ plugin, version: previous, create: true })
        completed++
        if (result.version !== previous + 1) {
          this.setData({ renameNeedsReload: true, error: t('wasm_copy_incomplete', { completed: String(completed) }) })
          return null
        }
        this.setData({ draftVersion: result.version, version: result.version })
      }
      catch {
        this.setData({ renameNeedsReload: true, error: t('wasm_copy_incomplete', { completed: String(completed) }) })
        return null
      }
    }
    return plan.route
  },
  async onSave() {
    if (this.data.saving)
      return
    if (this.data.renameNeedsReload) {
      this.setData({ error: t('route_rename_uncertain') })
      return
    }
    if (this.data.wasmVersionUncertain) {
      this.setData({ error: this.data.labels.route_wasm_binding_write_uncertain })
      return
    }
    const gateway = this.data.gateway
    const route = this.data.routeName.trim()
    if (!gateway) {
      this.setData({ error: this.data.labels.mini_select_gateway })
      return
    }
    if (!route) {
      this.setData({ error: this.data.labels.mini_required })
      return
    }
    if (this.data.createMode && this.data.routeRows.some(row => row.name === route)) {
      this.setData({ error: t('route_name_exists', { name: route }) })
      return
    }
    if (this.data.routeMetaInvalid) {
      this.setData({ error: this.data.labels.mini_route_priority_invalid })
      return
    }
    if (this.data.routeRuleInvalid) {
      this.setData({ error: this.data.labels.mini_route_timeout_invalid })
      return
    }
    if (this.data.routeNestedPluginsInvalid) {
      this.setData({ error: this.data.labels.mini_label_plugins })
      return
    }
    let config: Record<string, unknown>
    try {
      config = this.buildConfig()
    }
    catch (error) {
      this.setData({ error: describeError(error) })
      return
    }
    if (this.data.routeBackendInvalid || invalidBackendConfig(config)) {
      this.setData({ routeBackendInvalid: true, error: this.data.labels.mini_route_backend_invalid })
      return
    }
    const renaming = !this.data.createMode && route !== this.data.editingName
    const copying = this.data.createMode && Boolean(this.data.copySourceName)
    this.setData({ saving: true, error: '' })
    try {
      if (renaming || copying) {
        const prepared = await this.prepareRenamedRoute(config, route)
        if (!prepared)
          return
        config = prepared
      }
      const result = renaming
        ? await spacegate.route.rename({ gateway, route: this.data.editingName, newName: route, config, version: this.data.draftVersion })
        : await spacegate.route.upsert({ gateway, route, config, version: this.data.draftVersion, create: this.data.createMode })
      this.setData({ version: result.version, draftVersion: result.version, editingName: route, copySourceName: '', createMode: false, ...((renaming || copying) ? { routeJson: prettyJson(config) } : {}) })
      if (renaming || copying)
        this.syncRouteBasics(config)
      this.markDraft()
      toastDone()
      await this.load()
    }
    catch (error) {
      // 失败时保留草稿和读取版本，由用户决定是否刷新。
      this.setData(renaming ? { renameNeedsReload: true, error: t('route_rename_uncertain') } : { error: describeError(error) })
    }
    finally {
      this.setData({ saving: false })
    }
  },
  async onRename() {
    if (this.data.saving || !this.data.editingName)
      return
    if (this.data.renameNeedsReload) {
      this.setData({ error: t('route_rename_uncertain') })
      return
    }
    const newName = this.data.renameName.trim()
    if (!newName) {
      this.setData({ error: this.data.labels.mini_required })
      return
    }
    let config: Record<string, unknown>
    try {
      config = this.buildConfig()
    }
    catch (error) {
      this.setData({ error: describeError(error) })
      return
    }
    this.setData({ saving: true, error: '' })
    try {
      const prepared = await this.prepareRenamedRoute(config, newName)
      if (!prepared)
        return
      config = prepared
      const result = await spacegate.route.rename({
        gateway: this.data.gateway,
        route: this.data.editingName,
        newName,
        config,
        version: this.data.draftVersion,
      })
      this.setData({ version: result.version, draftVersion: result.version, editingName: newName, routeName: newName, renameName: '', routeJson: prettyJson(config) })
      this.syncRouteBasics(config)
      this.markDraft()
      toastDone()
      await this.load()
    }
    catch (error) {
      // 失败时保留草稿和读取版本，由用户决定是否刷新。
      this.setData({ renameNeedsReload: true, error: t('route_rename_uncertain') })
    }
    finally {
      this.setData({ saving: false })
    }
  },
  async onDelete() {
    if (this.data.saving || !this.data.editingName)
      return
    if (this.data.renameNeedsReload) {
      this.setData({ error: t('route_rename_uncertain') })
      return
    }
    if (!await confirmDelete(this.data.editingName))
      return
    this.setData({ saving: true, error: '' })
    try {
      const result = await spacegate.route.delete({ gateway: this.data.gateway, route: this.data.editingName, version: this.data.draftVersion })
      this.setData({ version: result.version, draftVersion: result.version, editingName: '', createMode: true, routeName: '', routeJson: EMPTY_ROUTE_JSON })
      this.syncRouteBasics(JSON.parse(EMPTY_ROUTE_JSON))
      this.markDraft()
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
  onRefresh() {
    void this.load()
  },
  async onBack() {
    if (!await this.mayDiscard())
      return
    backToOverview()
  },
})
