<script lang="ts">
  import type { ManagementStore } from '../../stores/management-store.svelte.js'
  import type { JsonRecord, PluginInstance, PluginPick, RouteType } from '../../spacegate/model.js'
  import { Accordion, Alert, FormField, FormLayout, Modal, Tabs, TagInput } from '@h-ai/ui/components/compounds/index'
  import { Button, Checkbox, Input, Select, Switch } from '@h-ai/ui/components/primitives/index'
  import * as m from '../../paraglide/messages.js'
  import {
    asRecord,
    cloneRecord,
    createBinding,
    isMcpRoute,
    isWasmPluginDefinition,
    newBackend,
    newHttpRule,
    newRoute,
    pluginKey,
    readBoolean,
    readNumber,
    readRecord,
    readString,
    routeTypeOf,
  } from '../../spacegate/model.js'
  import { isRouteResourceConfig } from '../../spacegate/route-config.js'
  import { planRouteWasmBindings } from '../../spacegate/wasm-binding.js'
  import JsonTextarea from './JsonTextarea.svelte'
  import PluginBindingEditor from './PluginBindingEditor.svelte'
  import PluginEditor from './PluginEditor.svelte'
  import PluginPicker from './PluginPicker.svelte'
  import EditorFeedback from './EditorFeedback.svelte'
  import WasmBindingEditor from './WasmBindingEditor.svelte'

  interface Props {
    store: ManagementStore
    open?: boolean
    routeName?: string | null
    copy?: boolean
  }
  let { store, open = $bindable(false), routeName = null, copy = false }: Props = $props()

  let draft = $state<JsonRecord>(newRoute('new-route', 'http'))
  let originalName = $state<string | null>(null)
  let createType = $state<RouteType>('http')
  let initializing = $state(false)
  let deleting = $state(false)
  // 用 undefined 表示“尚未初始化”，避免新建（目标为 null）与初始值相等而被跳过。
  let initializedFor = $state<string | null | undefined>(undefined)
  let seenEpoch = $state(store.reloadEpoch)
  let draftVersion = $state(0)
  let jsonValid = $state(true)
  // 从插件选择器“新建实例”进入时，用同一个编辑器抽屉完成创建并回填到插件链。
  let pluginEditorOpen = $state(false)
  let pickerOpen = $state(false)
  let pickerTarget = $state<{ rule: number | null, backend?: number } | null>(null)
  let pendingPluginBinding = $state<((instance: PluginInstance) => void) | null>(null)
  let pendingPickPriority = $state(0)
  let pluginCreateCode = $state('')
  let pluginEditingKey = $state<string | null>(null)
  let bindingPriority = $state<number | null>(null)
  let bindingPrioritySave = $state<((priority: number) => void) | null>(null)
  let backendDiscoveryOpen = $state(false)
  let backendDiscoveryLoading = $state(false)
  let backendDiscoveryError = $state('')
  let discoveredBackendHosts = $state<JsonRecord[]>([])
  let selectedDiscoveredBackend = $state(-1)
  let backendDiscoveryTarget = $state<{ ruleIndex: number | null, backendIndex: number } | null>(null)
  let initialDraft = $state('')
  let confirmDiscard = $state(false)
  let savingDraft = $state(false)
  let wasmEditorOpen = $state(false)
  let wasmBase = $state<PluginInstance | null>(null)
  let wasmExisting = $state<PluginInstance | null>(null)
  let wasmScope = $state('route')
  let wasmOwner = $state('')
  // 标签页与规则折叠状态，与旧管理端 RouteEditorDrawer 的 el-tabs / el-collapse 对应。
  let activeTab = $state('basic')
  let expandedRules = $state<string[]>(['0'])

  const isCreate = $derived(copy || !routeName)
  const loading = $derived(initializing || (open && initializedFor !== routeName))
  const previewType = $derived(routeName ? routeTypeOf(store.routes.find(item => item.name === routeName)?.route) : 'http')
  const mcp = $derived(loading && routeName ? previewType === 'mcp' : isMcpRoute(draft))
  const routes = $derived(Array.isArray(draft.rules) ? draft.rules : [])
  const mcpBackends = $derived(Array.isArray(draft.backends) ? draft.backends : [])
  const hostnames = $derived(Array.isArray(draft.hostnames) ? draft.hostnames.filter((item): item is string => typeof item === 'string') : [])
  const backendDiscoveryGroups = $derived(['File', 'Host', 'K8sService'].map(kind => ({
    kind,
    items: discoveredBackendHosts.map((host, index) => ({ host, index })).filter(item => discoveredBackendKind(item.host) === kind),
  })).filter(group => group.items.length > 0))
  const routePlugins = $derived(Array.isArray(draft.plugins) ? draft.plugins : [])
  const routeType = $derived(loading && routeName ? previewType : isCreate ? createType : routeTypeOf(draft))
  const relocatingBindings = $derived(copy || (!!originalName && originalName !== readString(draft, 'route_name').trim()))
  const transport = $derived(readString(draft, 'transport') || 'streamable_http')
  const transportOptions = $derived([{ value: 'streamable_http', label: m.route_transport_stream() }, { value: 'legacy_sse', label: m.route_transport_legacy() }])
  const timeoutModeOptions = $derived([{ value: '', label: m.route_option_default() }, { value: 'disabled', label: m.route_timeout_disabled() }, { value: 'request', label: m.route_timeout_request() }])
  const balanceOptions = $derived([{ value: '', label: m.route_option_default() }, { value: 'random', label: m.route_balance_random() }, { value: 'ip_hash', label: m.route_balance_ip() }, { value: 'mcp_session', label: m.route_balance_session() }])
  const protocolOptions = $derived([{ value: '', label: m.route_option_default() }, { value: 'http', label: 'http' }, { value: 'https', label: 'https' }])
  const hostKindOptions = $derived([{ value: 'Host', label: m.route_host_address() }, { value: 'K8sService', label: m.route_host_k8s() }, { value: 'File', label: m.route_host_file() }])
  const pathKindOptions = $derived([{ value: 'Prefix', label: m.route_match_prefix() }, { value: 'Exact', label: m.route_match_exact() }, { value: 'RegExp', label: m.route_match_regex() }])
  const headerKindOptions = $derived([{ value: 'exact', label: m.route_match_exact() }, { value: 'reg_exp', label: m.route_match_regex() }])
  const queryKindOptions = $derived([{ value: 'exact', label: m.route_match_exact() }, { value: 'regular', label: m.route_match_regex() }])
  const methodOptions = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']
  const tabItems = $derived([
    { key: 'basic', label: m.route_tab_basic() },
    ...(mcp
      ? [{ key: 'transport', label: m.route_tab_transport() }, { key: 'backend', label: m.route_tab_backend() }]
      : [
          { key: 'match', label: m.route_tab_match() },
          { key: 'backend', label: m.route_tab_backend() },
        ]),
    { key: 'plugins', label: m.route_tab_plugins() },
    { key: 'json', label: m.route_tab_json() },
  ])
  const ruleItems = $derived(routes.map((rule, index) => {
    const record = asRecord(rule) ?? {}
    const matchCount = matchesOf(record).length
    return {
      id: String(index),
      title: `${m.route_rule_index({ index: String(index + 1) })} · ${matchCount === 0 ? m.route_match_all_tag() : m.route_match_count({ count: String(matchCount) })}`,
    }
  }))

  $effect(() => {
    if (store.reloadEpoch !== seenEpoch) {
      seenEpoch = store.reloadEpoch
      if (open) {
        initializedFor = undefined
        open = false
      }
    }
  })

  $effect(() => {
    if (!open) {
      initializedFor = undefined
      pickerOpen = false
      pluginEditorOpen = false
      wasmEditorOpen = false
      backendDiscoveryOpen = false
      pendingPluginBinding = null
      return
    }
    const target = routeName
    if (initializedFor === target)
      return
    initializedFor = target
    void initialize(target)
  })

  async function initialize(name: string | null) {
    initializing = true
    try {
      activeTab = 'basic'
      expandedRules = ['0']
      deleting = false
      confirmDiscard = false
      jsonValid = true
      store.error = ''
      if (name) {
        // 每次打开都重新读取，确保编辑器持有本次快照对应的版本。
        draft = {}
        if (!await store.loadRoute(name)) {
          store.error ||= m.operation_failed()
          open = false
          return
        }
        draft = cloneRecord(store.route)
        draftVersion = store.routeEditVersion
        expandedRules = (Array.isArray(draft.rules) ? draft.rules : []).map((_, index) => String(index))
        originalName = copy ? null : name
        if (copy)
          draft.route_name = `${name}-copy`
        createType = routeTypeOf(draft)
      }
      else {
        originalName = null
        createType = 'http'
        draft = newRoute('new-route', createType)
        draftVersion = store.version
      }
      initialDraft = JSON.stringify(draft)
      // 插件属性与实例需要同时就绪，否则插件选择器只剩空白页签。
      await store.loadPlugins()
    }
    finally {
      initializing = false
    }
  }

  function requestClose() {
    if (store.saving || savingDraft) {
      open = true
      return
    }
    if (!jsonValid || (initialDraft && JSON.stringify(draft) !== initialDraft)) {
      open = true
      confirmDiscard = true
      return
    }
    initializedFor = undefined
    open = false
  }

  /** 打开插件实例编辑器；创建成功后立即回调，由调用方决定加入哪一条插件链。 */
  function openPluginCreate(code: string, onCreated?: (instance: PluginInstance) => void) {
    bindingPriority = null
    bindingPrioritySave = null
    pluginEditingKey = null
    pendingPluginBinding = onCreated ?? null
    pluginCreateCode = code
    store.selectedPluginCode = code
    pluginEditorOpen = true
  }

  async function openPicker(target: { rule: number | null, backend?: number } | null = null) {
    pickerTarget = target
    await store.loadPlugins()
    pickerOpen = true
  }

  /** 将实例追加到打开选择器时指定的路由、规则或后端插件链。 */
  function appendPickedInstance(instance: PluginInstance, target: { rule: number | null, backend?: number } | null, priority = 0) {
    const binding = createBinding(instance.ref, priority)
    if (target === null) {
      setField('plugins', [...routePlugins, binding])
    }
    else if (target.backend === undefined && target.rule !== null) {
      const plugins = ruleRecord(target.rule).plugins
      setRule(target.rule, { plugins: [...(Array.isArray(plugins) ? plugins : []), binding] })
    }
    else if (target.backend !== undefined) {
      const backend = asRecord(backendList(target.rule)[target.backend]) ?? {}
      const plugins = backend.plugins
      setBackend(target.rule, target.backend, { plugins: [...(Array.isArray(plugins) ? plugins : []), binding] })
    }
  }

  /** 选择已有实例或新建实例后，回填到相应层级。 */
  function handlePick(pick: PluginPick) {
    const target = pickerTarget
    pendingPickPriority = pick.priority
    const code = pick.instance?.ref.code ?? pick.code
    if (target === null && code && routePlugins.some(binding => readString(asRecord(binding), 'code') === code)) {
      store.error = m.binding_duplicate_code({ code })
      return
    }
    if (pick.type === 'instance' && pick.instance && isWasmPluginDefinition(pick.instance)) {
      bindingPriority = null
      bindingPrioritySave = null
      const name = readString(draft, 'route_name')
      wasmScope = target?.backend !== undefined ? 'backend' : target?.rule !== null && target !== null ? 'rule' : 'route'
      wasmOwner = target?.backend !== undefined
        ? target.rule === null ? `${name}-mcp-backend-${target.backend + 1}` : `${name}-rule-${target.rule + 1}-backend-${target.backend + 1}`
        : target?.rule !== null && target !== null ? `${name}-rule-${target.rule + 1}` : `${name}-route`
      wasmBase = pick.instance
      wasmExisting = null
      pendingPluginBinding = instance => appendPickedInstance(instance, target, pick.priority)
      wasmEditorOpen = true
    }
    else if (pick.type === 'instance' && pick.instance) {
      appendPickedInstance(pick.instance, target, pick.priority)
    }
    else if (pick.type === 'plugin' && pick.code) {
      openPluginCreate(pick.code, instance => appendPickedInstance(instance, target, pick.priority))
    }
  }

  function editWasmBinding(base: PluginInstance, scope: string, owner: string, priority: number, savePriority: (priority: number) => void, instance: PluginInstance) {
    bindingPriority = priority
    bindingPrioritySave = savePriority
    wasmBase = base
    wasmExisting = instance
    wasmScope = scope
    wasmOwner = owner
    pendingPluginBinding = null
    wasmEditorOpen = true
  }

  function editNativeBinding(instance: PluginInstance, priority: number, savePriority: (priority: number) => void) {
    bindingPriority = priority
    bindingPrioritySave = savePriority
    pluginEditingKey = pluginKey(instance.ref)
    pendingPluginBinding = null
    pluginEditorOpen = true
  }

  async function handlePluginUpdated(instance: PluginInstance, _previous: number, version: number) {
    handlePluginCreated(instance, version)
  }

  /** 同一绑定窗口保存实例后更新草稿版本并立即回填绑定。 */
  function handlePickerCreated(instance: PluginInstance, version: number, priority: number) {
    const target = pickerTarget
    pendingPluginBinding = created => appendPickedInstance(created, target, priority)
    handlePluginCreated(instance, version)
  }

  function handlePluginCreated(instance: PluginInstance, version: number) {
    if (version !== draftVersion + 1) {
      store.conflict = true
      store.conflictServerVersion = version
      store.error = m.plugin_saved_version_uncertain()
      pendingPluginBinding = null
      return
    }
    draftVersion = version
    if (isWasmPluginDefinition(instance)) {
      handlePick({ type: 'instance', instance, priority: pendingPickPriority })
      return
    }
    pendingPluginBinding?.(instance)
    pendingPluginBinding = null
  }

  function setField(key: string, value: unknown) {
    draft = { ...cloneRecord(draft), [key]: value }
  }

  function switchType(type: RouteType) {
    if (!isCreate || type === createType)
      return
    applyType(type)
  }

  function applyType(type: RouteType) {
    createType = type
    const name = readString(draft, 'route_name') || 'new-route'
    draft = newRoute(name, type)
    jsonValid = true
    expandedRules = ['0']
  }

  function ruleRecord(index: number): JsonRecord {
    return asRecord(routes[index]) ?? {}
  }

  function setRule(index: number, patch: Record<string, unknown>) {
    const items = routes.map(item => cloneRecord(item))
    items[index] = { ...items[index], ...patch }
    setField('rules', items)
  }

  function addRule() {
    setField('rules', [...routes, newHttpRule()])
    expandedRules = [...expandedRules, String(routes.length)]
  }

  function removeRule(index: number) {
    if (routes.length <= 1) {
      store.error = m.route_rule_min_hint()
      return
    }
    const remaining = routes.filter((_, itemIndex) => itemIndex !== index)
    setField('rules', remaining)
    expandedRules = remaining.map((_, ruleIndex) => String(ruleIndex))
  }

  /** 规则级“匹配全部”：关掉所有匹配条件时写 null，打开时补一条默认路径匹配。 */
  function setMatchAll(ruleIndex: number, checked: boolean) {
    setRule(ruleIndex, { matches: checked ? null : [{ path: { kind: 'Prefix', value: '/', replace: null }, header: null, query: null, method: null }] })
  }

  /** 快速示例：与旧管理端一致的三种 HTTP 模板，保留已填写的路由名。 */
  function requestTemplate(type: 'api' | 'static' | 'k8s') {
    applyTemplate(type)
  }

  function applyTemplate(type: 'api' | 'static' | 'k8s') {
    if (mcp)
      return
    const current = readString(draft, 'route_name')
    const routeName = current && current !== 'new-route' ? current : `${type}-route`
    const template: JsonRecord = type === 'api'
      ? { route_name: routeName, hostnames: null, priority: 100, plugins: [], rules: [{ matches: [{ path: { kind: 'Prefix', value: '/api/', replace: '/' }, header: null, query: null, method: null }], plugins: [], backends: [{ ...newBackend(), host: { kind: 'Host', host: '127.0.0.1' }, port: 8080 }], timeout_ms: 5000, timeout_mode: null, balance_policy: null }] }
      : type === 'static'
        ? { route_name: routeName, hostnames: null, priority: 0, plugins: [], rules: [{ matches: [{ path: { kind: 'Prefix', value: '/', replace: null }, header: null, query: null, method: null }], plugins: [], backends: [{ ...newBackend(), host: { kind: 'File', path: '/var/www/spacegate-admin' }, port: null }], timeout_ms: null, timeout_mode: null, balance_policy: null }] }
        : { route_name: routeName, hostnames: ['api.example.com'], priority: 50, plugins: [], rules: [{ matches: [{ path: { kind: 'Prefix', value: '/', replace: null }, header: null, query: null, method: null }], plugins: [], backends: [{ ...newBackend(), host: { kind: 'K8sService', name: 'service-name', namespace: 'default' }, port: 80 }], timeout_ms: 5000, timeout_mode: null, balance_policy: null }] }
    draft = template
    jsonValid = true
    expandedRules = ['0']
  }

  function matchesOf(rule: JsonRecord): unknown[] {
    return Array.isArray(rule.matches) ? rule.matches : []
  }

  function setMatch(ruleIndex: number, matchIndex: number, patch: Record<string, unknown>) {
    const terms = matchesOf(ruleRecord(ruleIndex)).map(item => cloneRecord(item))
    terms[matchIndex] = { ...terms[matchIndex], ...patch }
    setRule(ruleIndex, { matches: terms })
  }

  function setPath(ruleIndex: number, matchIndex: number, patch: Record<string, unknown>) {
    const term = asRecord(matchesOf(ruleRecord(ruleIndex))[matchIndex]) ?? {}
    setMatch(ruleIndex, matchIndex, { path: { ...cloneRecord(readRecord(term, 'path')), ...patch } })
  }

  function addMatch(ruleIndex: number) {
    const terms = matchesOf(ruleRecord(ruleIndex)).map(item => cloneRecord(item))
    terms.push({ path: { kind: 'Prefix', value: '/', replace: null }, header: null, query: null, method: null })
    setRule(ruleIndex, { matches: terms })
  }

  function removeMatch(ruleIndex: number, matchIndex: number) {
    const terms = matchesOf(ruleRecord(ruleIndex)).filter((_, index) => index !== matchIndex)
    setRule(ruleIndex, { matches: terms.length > 0 ? terms : null })
  }

  function toggleMethod(ruleIndex: number, matchIndex: number, method: string, checked: boolean) {
    const term = asRecord(matchesOf(ruleRecord(ruleIndex))[matchIndex]) ?? {}
    const current = Array.isArray(term.method) ? term.method.filter((item): item is string => typeof item === 'string') : []
    const next = checked ? [...new Set([...current, method])] : current.filter(item => item !== method)
    setMatch(ruleIndex, matchIndex, { method: next.length > 0 ? next : null })
  }

  function headerList(term: JsonRecord): unknown[] {
    return Array.isArray(term.header) ? term.header : []
  }

  function setHeader(ruleIndex: number, matchIndex: number, headerIndex: number, patch: Record<string, unknown>) {
    const term = asRecord(matchesOf(ruleRecord(ruleIndex))[matchIndex]) ?? {}
    const headers = headerList(term).map(item => cloneRecord(item))
    headers[headerIndex] = { ...headers[headerIndex], ...patch }
    setMatch(ruleIndex, matchIndex, { header: headers })
  }

  function addHeader(ruleIndex: number, matchIndex: number) {
    const term = asRecord(matchesOf(ruleRecord(ruleIndex))[matchIndex]) ?? {}
    setMatch(ruleIndex, matchIndex, { header: [...headerList(term), { kind: 'exact', name: '', value: '', replace: null }] })
  }

  function removeHeader(ruleIndex: number, matchIndex: number, headerIndex: number) {
    const term = asRecord(matchesOf(ruleRecord(ruleIndex))[matchIndex]) ?? {}
    const headers = headerList(term).filter((_, index) => index !== headerIndex)
    setMatch(ruleIndex, matchIndex, { header: headers.length > 0 ? headers : null })
  }

  function queryList(term: JsonRecord): unknown[] {
    return Array.isArray(term.query) ? term.query : []
  }

  function setQuery(ruleIndex: number, matchIndex: number, queryIndex: number, patch: { kind?: string, key?: string, value?: string, re?: string }) {
    const term = asRecord(matchesOf(ruleRecord(ruleIndex))[matchIndex]) ?? {}
    const queries = queryList(term).map(item => cloneRecord(item))
    const current = queries[queryIndex]
    const kind = patch.kind || readString(current, 'kind') || 'exact'
    const value = readRecord(current, 'value') ?? {}
    const nextValue = {
      key: patch.key ?? readString(value, 'key'),
      ...(kind === 'regular' ? { re: patch.re ?? readString(value, 're') } : { value: patch.value ?? readString(value, 'value') }),
    }
    queries[queryIndex] = { ...current, kind, value: nextValue }
    setMatch(ruleIndex, matchIndex, { query: queries })
  }

  function addQuery(ruleIndex: number, matchIndex: number) {
    const term = asRecord(matchesOf(ruleRecord(ruleIndex))[matchIndex]) ?? {}
    setMatch(ruleIndex, matchIndex, { query: [...queryList(term), { kind: 'exact', value: { key: '', value: '' } }] })
  }

  function removeQuery(ruleIndex: number, matchIndex: number, queryIndex: number) {
    const term = asRecord(matchesOf(ruleRecord(ruleIndex))[matchIndex]) ?? {}
    const queries = queryList(term).filter((_, index) => index !== queryIndex)
    setMatch(ruleIndex, matchIndex, { query: queries.length > 0 ? queries : null })
  }

  function backendList(ruleIndex: number | null): unknown[] {
    return ruleIndex === null ? mcpBackends : Array.isArray(ruleRecord(ruleIndex).backends) ? ruleRecord(ruleIndex).backends as unknown[] : []
  }

  function setBackend(ruleIndex: number | null, backendIndex: number, patch: Record<string, unknown>) {
    const items = backendList(ruleIndex).map(item => cloneRecord(item))
    items[backendIndex] = { ...items[backendIndex], ...patch }
    if (ruleIndex === null)
      setField('backends', items)
    else
      setRule(ruleIndex, { backends: items })
  }

  function setBackendHost(ruleIndex: number | null, backendIndex: number, kind: string) {
    const backend = asRecord(backendList(ruleIndex)[backendIndex]) ?? {}
    if (kind === 'K8sService')
      setBackend(ruleIndex, backendIndex, { host: { kind, name: 'service-name', namespace: 'default' } })
    else if (kind === 'File')
      setBackend(ruleIndex, backendIndex, { host: { kind, path: '/var/www/html' }, port: null })
    else
      setBackend(ruleIndex, backendIndex, { host: { kind: 'Host', host: readString(readRecord(backend, 'host'), 'host') || '127.0.0.1' } })
  }

  function addBackend(ruleIndex: number | null) {
    const items = [...backendList(ruleIndex), newBackend()]
    if (ruleIndex === null)
      setField('backends', items)
    else
      setRule(ruleIndex, { backends: items })
  }

  function discoveredBackendKind(host: JsonRecord): string {
    return readString(host, 'kind')
  }

  function discoveredBackendLabel(host: JsonRecord): string {
    const kind = discoveredBackendKind(host)
    if (kind === 'Host')
      return readString(host, 'host')
    if (kind === 'K8sService')
      return `${readString(host, 'name')}.${readString(host, 'namespace')}`
    if (kind === 'File')
      return readString(host, 'path')
    return ''
  }

  function isDiscoveredBackendHost(host: JsonRecord): boolean {
    const kind = discoveredBackendKind(host)
    if (kind === 'Host')
      return !!readString(host, 'host')
    if (kind === 'K8sService')
      return !!readString(host, 'name') && !!readString(host, 'namespace')
    if (kind === 'File')
      return !!readString(host, 'path')
    return false
  }

  async function openBackendDiscovery(ruleIndex: number | null, backendIndex: number) {
    backendDiscoveryTarget = { ruleIndex, backendIndex }
    backendDiscoveryOpen = true
    backendDiscoveryLoading = true
    backendDiscoveryError = ''
    discoveredBackendHosts = []
    selectedDiscoveredBackend = -1
    const hosts = await store.discoverBackends()
    backendDiscoveryLoading = false
    if (hosts === null) {
      backendDiscoveryError = m.route_backend_discovery_failed()
      store.error = ''
      return
    }
    discoveredBackendHosts = hosts.filter(isDiscoveredBackendHost)
    selectedDiscoveredBackend = discoveredBackendHosts.length > 0 ? 0 : -1
  }

  function applyDiscoveredBackend() {
    if (!backendDiscoveryTarget || selectedDiscoveredBackend < 0)
      return
    const host = discoveredBackendHosts[selectedDiscoveredBackend]
    if (!host || !backendDiscoveryTarget)
      return
    setBackend(backendDiscoveryTarget.ruleIndex, backendDiscoveryTarget.backendIndex, {
      host: cloneRecord(host),
      ...(discoveredBackendKind(host) === 'File' ? { port: null } : {}),
    })
    backendDiscoveryOpen = false
  }

  function removeBackend(ruleIndex: number | null, backendIndex: number) {
    const items = backendList(ruleIndex).filter((_, index) => index !== backendIndex)
    if (ruleIndex === null)
      setField('backends', items)
    else
      setRule(ruleIndex, { backends: items })
  }

  function setTransport(value: string) {
    setField('transport', value)
    if (value === 'legacy_sse') {
      if (!readRecord(draft, 'legacy_sse'))
        setField('legacy_sse', { sse_path: '/sse', message_path: '/message' })
    }
    else {
      setField('legacy_sse', null)
    }
  }

  function setRouteJson(value: unknown) {
    const next = asRecord(value)
    if (next)
      draft = cloneRecord(next)
  }

  function validate(): boolean {
    const name = readString(draft, 'route_name').trim()
    if (!name) {
      activeTab = 'basic'
      store.error = m.editor_field_error({ field: m.route_name(), message: m.spacegate_name_required() })
      return false
    }
    if (mcp) {
      const path = transport === 'legacy_sse' ? readRecord(draft, 'legacy_sse') : draft
      const paths = transport === 'legacy_sse' ? [readString(path, 'sse_path'), readString(path, 'message_path')] : [readString(path, 'path')]
      if (paths.some(item => !item.startsWith('/'))) {
        activeTab = 'transport'
        store.error = m.editor_field_error({ field: `${m.route_tab_transport()} / ${m.route_path_value()}`, message: m.validation_path() })
        return false
      }
      if (mcpBackends.length === 0) {
        activeTab = 'backend'
        store.error = m.editor_field_error({ field: m.route_tab_backend(), message: m.validation_backend() })
        return false
      }
    }
    else if (routes.length === 0) {
      activeTab = 'match'
      store.error = m.editor_field_error({ field: m.route_tab_match(), message: m.validation_rule() })
      return false
    }
    else {
      for (const [ruleIndex, rule] of routes.entries()) {
        for (const [matchIndex, match] of matchesOf(asRecord(rule) ?? {}).entries()) {
          const path = readRecord(asRecord(match), 'path')
          const value = readString(path, 'value')
          const replace = readString(path, 'replace')
          if ((value && !value.startsWith('/')) || (replace && !replace.startsWith('/'))) {
            activeTab = 'match'
            expandedRules = [String(ruleIndex)]
            store.error = m.editor_field_error({ field: `${m.route_rule_index({ index: String(ruleIndex + 1) })} / ${m.route_match_index({ index: String(matchIndex + 1) })} / ${m.route_path_value()}`, message: m.validation_path() })
            return false
          }
        }
      }
    }
    const backendGroups = mcp ? [{ rule: null, items: mcpBackends }] : routes.map((_, rule) => ({ rule, items: backendList(rule) }))
    for (const group of backendGroups) {
      for (const [index, backend] of group.items.entries()) {
        const record = asRecord(backend)
        if (!record)
          continue
        const host = readRecord(record, 'host')
        const port = readNumber(record, 'port')
        const weight = readNumber(record, 'weight')
        const location = `${group.rule === null ? m.route_tab_backend() : m.route_rule_index({ index: String(group.rule + 1) })} / ${m.route_backend_index({ index: String(index + 1) })}`
        if (readString(host, 'kind') !== 'File' && port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
          activeTab = 'backend'
          if (group.rule !== null)
            expandedRules = [String(group.rule)]
          store.error = m.editor_field_error({ field: `${location} / ${m.route_backend_port()}`, message: m.validation_port() })
          return false
        }
        if (weight !== undefined && weight < 0) {
          activeTab = 'backend'
          if (group.rule !== null)
            expandedRules = [String(group.rule)]
          store.error = m.editor_field_error({ field: `${location} / ${m.route_backend_weight()}`, message: m.validation_weight() })
          return false
        }
      }
    }
    return true
  }

  async function save() {
    if (loading || savingDraft || store.saving)
      return
    if (store.conflict) {
      store.error = m.version_conflict({ version: String(store.conflictServerVersion ?? '?') })
      return
    }
    if (!jsonValid) {
      activeTab = 'json'
      store.error = m.editor_field_error({ field: m.route_tab_json(), message: m.json_invalid() })
      return
    }
    if (!validate())
      return
    savingDraft = true
    try {
      const name = readString(draft, 'route_name').trim()
      if (relocatingBindings) {
        await store.loadPlugins()
        if (store.error)
          return
        let plan: ReturnType<typeof planRouteWasmBindings>
        try {
          plan = planRouteWasmBindings(draft, store.plugins, store.selectedGateway)
        }
        catch (error) {
          store.error = error instanceof Error && error.message === 'WASM_BINDING_IDENTITY_CONFLICT'
            ? m.wasm_binding_identity_conflict()
            : m.wasm_copy_source_missing()
          return
        }
        let completed = 0
        for (const plugin of plan.creates) {
          const previous = draftVersion
          if (!await store.savePlugin(true, plugin, previous)) {
            store.conflict = true
            store.conflictServerVersion = null
            store.error = m.wasm_copy_incomplete({ completed: String(completed) })
            return
          }
          completed++
          if (store.pluginEditVersion !== previous + 1) {
            store.conflict = true
            store.conflictServerVersion = store.pluginEditVersion
            store.error = m.wasm_copy_incomplete({ completed: String(completed) })
            return
          }
          draftVersion = store.pluginEditVersion
        }
        draft = plan.route
      }
      let saved = false
      if (!originalName) {
        saved = await store.saveRoute(true, name, draft, draftVersion)
      }
      else if (originalName !== name) {
        saved = await store.renameRoute(originalName, name, draft, draftVersion)
        if (!saved && !store.conflict) {
          store.conflict = true
          store.conflictServerVersion = null
          store.error = m.route_rename_uncertain()
        }
      }
      else {
        saved = await store.saveRoute(false, originalName, draft, draftVersion)
      }
      if (saved) {
        initializedFor = undefined
        open = false
      }
    }
    finally {
      savingDraft = false
    }
  }

  async function confirmDelete() {
    if (originalName && await store.deleteRoute(originalName)) {
      deleting = false
      initializedFor = undefined
      open = false
    }
  }
</script>

<Modal bind:open title={isCreate ? m.route_create() : m.route_edit()} width="min(90rem, calc(100vw - clamp(2rem, 5.2vw, 4rem)))" height="calc(100dvh - 4rem)" bodyOverflow="hidden" bodyClass="flex min-w-0 flex-col" closeOnEscape={!store.saving && !savingDraft} closeOnBackdrop={!store.saving && !savingDraft} onclose={requestClose}>
  <div class="flex min-h-0 flex-1 flex-col gap-3" data-testid="route-editor">
    <EditorFeedback {store} active={open} prefix="route" bind:discardOpen={confirmDiscard} discardMessage={m.route_discard_confirm()} ondiscard={() => {
      initializedFor = undefined
      open = false
    }} />
    <div class="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1" inert={savingDraft}>
      {#if relocatingBindings}<Alert variant="info">{m.wasm_copy_hint()}</Alert>{/if}

      <Alert variant="info" class="border-primary/15 bg-gradient-to-r from-primary/15 via-primary/5 to-base-100 text-base-content shadow-none" data-testid="route-reload-hint">{m.route_reload_hint()}</Alert>

      {#if !mcp}
        <div class="flex flex-wrap items-center gap-2 rounded-xl bg-base-200/50 px-3 py-2">
          <span class="text-xs font-medium text-base-content/60">{m.route_examples()}</span>
          <Button size="xs" variant="outline" onclick={() => requestTemplate('api')}><span class="icon-[tabler--book] size-3.5" aria-hidden="true"></span>{m.route_example_api()}</Button>
          <Button size="xs" variant="outline" onclick={() => requestTemplate('static')}><span class="icon-[tabler--book] size-3.5" aria-hidden="true"></span>{m.route_example_static()}</Button>
          <Button size="xs" variant="outline" onclick={() => requestTemplate('k8s')}><span class="icon-[tabler--book] size-3.5" aria-hidden="true"></span>{m.route_example_k8s()}</Button>
        </div>
      {/if}

      <Tabs items={tabItems} active={activeTab} onchange={(key) => {
        if (jsonValid)
          activeTab = key
      }} />

      {#if activeTab === 'basic'}
        <section class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
          <div>
            <h3 class="text-sm font-semibold">{m.route_basic_title()}</h3>
            <p class="mt-0.5 text-xs text-base-content/50">{mcp ? m.route_mcp_basic_desc() : m.route_basic_desc()}</p>
          </div>
          <FormLayout columns={2}>
            <FormField class="max-w-xs" label={m.route_type()}>
              <div data-testid="route-type-control"><Select value={routeType} options={[{ value: 'http', label: m.route_type_http() }, { value: 'mcp', label: m.route_type_mcp() }]} disabled={!isCreate || (loading && Boolean(routeName)) || store.saving} onchange={value => switchType(value as RouteType)} /></div>
            </FormField>
            <FormField class="max-w-2xl" label={m.route_name()} required>
              <Input class="min-w-0" value={readString(draft, 'route_name')} required maxlength={128} oninput={event => setField('route_name', event.currentTarget.value)} data-testid="route-name" />
            </FormField>
            {#if !mcp}
              <FormField class="max-w-40" label={m.route_priority()}>
                <Input class="min-w-0" type="number" step={1} value={String(readNumber(draft, 'priority') ?? 0)} oninput={event => setField('priority', Number(event.currentTarget.value) || 0)} />
              </FormField>
            {/if}
            <FormField label={m.route_hostnames()}>
              <TagInput tags={hostnames} placeholder={m.route_hostnames_placeholder()} onchange={(tags: string[]) => setField('hostnames', tags.length > 0 ? tags : null)} />
            </FormField>
          </FormLayout>
        </section>
      {:else if activeTab === 'transport' && mcp}
        <section class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
          <h3 class="text-sm font-semibold">{m.route_transport()}</h3>
          <FormLayout columns={2}>
            <FormField class="max-w-sm" label={m.route_transport()}>
              <Select value={transport} options={transportOptions} onchange={setTransport} />
            </FormField>
            {#if transport === 'legacy_sse'}
              <FormField label={m.route_sse_path()} colSpan={2} required>
                <Input class="min-w-0" value={readString(readRecord(draft, 'legacy_sse'), 'sse_path')} required oninput={event => setField('legacy_sse', { ...cloneRecord(readRecord(draft, 'legacy_sse')), sse_path: event.currentTarget.value })} />
              </FormField>
              <FormField label={m.route_message_path()} colSpan={2} required>
                <Input class="min-w-0" value={readString(readRecord(draft, 'legacy_sse'), 'message_path')} required oninput={event => setField('legacy_sse', { ...cloneRecord(readRecord(draft, 'legacy_sse')), message_path: event.currentTarget.value })} />
              </FormField>
            {:else}
              <FormField label={m.route_transport_path()} colSpan={2} required>
                <Input class="min-w-0" value={readString(draft, 'path')} required oninput={event => setField('path', event.currentTarget.value)} />
              </FormField>
            {/if}
            <FormField class="max-w-xs" label={m.route_timeout_mode()}>
              <Select value={readString(draft, 'timeout_mode')} options={timeoutModeOptions} onchange={value => setField('timeout_mode', value || 'disabled')} />
            </FormField>
            <FormField class="max-w-sm" label={m.route_session_affinity()}>
              <Select value={readString(draft, 'session_affinity') || 'mcp_session'} options={[{ value: 'mcp_session', label: m.route_affinity_session() }, { value: 'none', label: m.route_affinity_none() }]} onchange={value => setField('session_affinity', value)} />
            </FormField>
          </FormLayout>
        </section>
      {:else if activeTab === 'match'}
        <section class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
          <div>
            <h3 class="text-sm font-semibold">{m.route_match_title()}</h3>
            <p class="mt-0.5 text-xs text-base-content/50">{m.route_match_desc()}</p>
          </div>
          <Accordion items={ruleItems} bind:value={expandedRules} multiple variant="bordered">
            {#snippet children(item)}
              {@const ruleIndex = Number(item.id)}
              {@const record = ruleRecord(ruleIndex)}
              <div class="space-y-3">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <label class="flex items-center gap-2 text-xs">{m.route_match_all()}<Switch checked={matchesOf(record).length === 0} onchange={checked => setMatchAll(ruleIndex, checked)} /></label>
                  <Button size="xs" variant="ghost" class="text-error" onclick={() => removeRule(ruleIndex)}>{m.remove()}</Button>
                </div>
                {#if matchesOf(record).length > 0}
                  {#each matchesOf(record) as term, matchIndex (matchIndex)}
                    {@const match = asRecord(term) ?? {}}
                    {@const path = readRecord(match, 'path') ?? {}}
                    <div class="space-y-3 rounded-lg border border-base-content/10 bg-base-100 p-3">
                      <div class="flex items-center justify-between gap-2">
                        <span class="text-xs text-base-content/50">{m.route_match_index({ index: String(matchIndex + 1) })}</span>
                        <Button size="xs" variant="ghost" class="text-error" onclick={() => removeMatch(ruleIndex, matchIndex)}>{m.remove()}</Button>
                      </div>
                      <FormLayout columns={2}>
                        <FormField class="max-w-xs" label={m.route_path_kind()}>
                          <div data-testid={`route-path-kind-${ruleIndex}-${matchIndex}`}>
                          <Select value={readString(path, 'kind') || 'Prefix'} options={pathKindOptions} onchange={kind => setPath(ruleIndex, matchIndex, { kind })} />
                          </div>
                        </FormField>
                        <FormField label={m.route_path_value()} required>
                          <Input class="min-w-0" value={readString(path, 'value')} placeholder="/api/" required oninput={event => setPath(ruleIndex, matchIndex, { value: event.currentTarget.value })} />
                        </FormField>
                        <FormField label={m.route_path_replace()} hint={m.route_rewrite_optional()} colSpan={2}>
                          <Input class="min-w-0" value={readString(path, 'replace')} placeholder="/" oninput={event => setPath(ruleIndex, matchIndex, { replace: event.currentTarget.value || null })} />
                        </FormField>
                      </FormLayout>
                      <FormField label={m.route_method()}>
                        <div class="flex flex-wrap gap-3">
                          {#each methodOptions as method (method)}
                            <Checkbox label={method} checked={Array.isArray(match.method) && match.method.includes(method)} onchange={checked => toggleMethod(ruleIndex, matchIndex, method, checked)} />
                          {/each}
                        </div>
                      </FormField>

                      <div class="grid items-start gap-3 xl:grid-cols-2">
                        <div class="space-y-2 rounded-lg border border-base-300 bg-base-200/30 p-3">
                          <div class="flex items-start justify-between gap-2">
                            <span class="text-xs font-medium">{m.route_headers()}</span>
                            <Button size="xs" variant="ghost" onclick={() => addHeader(ruleIndex, matchIndex)}>{m.route_add_header()}</Button>
                          </div>
                          {#if headerList(match).length === 0}
                            <p class="py-2 text-center text-xs text-base-content/40">{m.no_data()}</p>
                          {:else}
                            {#each headerList(match) as header, headerIndex (headerIndex)}
                              {@const entry = asRecord(header) ?? {}}
                              <fieldset class="min-w-0 space-y-3 rounded-lg border border-base-300 bg-base-100 p-3" aria-label={m.route_header_condition({ index: String(headerIndex + 1) })} data-testid={`route-header-row-${ruleIndex}-${matchIndex}-${headerIndex}`}>
                                <div class="flex items-center justify-between gap-2">
                                  <span class="text-xs font-medium">{m.route_header_condition({ index: String(headerIndex + 1) })}</span>
                                  <Button size="xs" variant="ghost" class="text-error" onclick={() => removeHeader(ruleIndex, matchIndex, headerIndex)}>{m.remove()}</Button>
                                </div>
                                <FormLayout columns={2}>
                                  <FormField label={m.route_header_name()}>
                                    <Input class="min-w-0" value={readString(entry, 'name')} placeholder={m.route_header_name()} data-testid="route-match-header-name" oninput={event => setHeader(ruleIndex, matchIndex, headerIndex, { name: event.currentTarget.value })} />
                                  </FormField>
                                  <FormField label={m.route_match_kind()} class="max-w-xs">
                                    <Select value={readString(entry, 'kind') || 'exact'} options={headerKindOptions} onchange={kind => setHeader(ruleIndex, matchIndex, headerIndex, { kind })} />
                                  </FormField>
                                  <FormField label={readString(entry, 'kind') === 'reg_exp' ? m.route_header_re() : m.route_header_value()} colSpan={2}>
                                    {#if readString(entry, 'kind') === 'reg_exp'}
                                      <Input class="min-w-0" value={readString(entry, 're')} placeholder={m.route_header_re()} oninput={event => setHeader(ruleIndex, matchIndex, headerIndex, { re: event.currentTarget.value })} />
                                    {:else}
                                      <Input class="min-w-0" value={readString(entry, 'value')} placeholder={m.route_header_value()} oninput={event => setHeader(ruleIndex, matchIndex, headerIndex, { value: event.currentTarget.value })} />
                                    {/if}
                                  </FormField>
                                  <FormField label={m.route_header_replace()} hint={m.route_rewrite_optional()} colSpan={2}>
                                    <Input class="min-w-0" value={readString(entry, 'replace')} placeholder={m.route_header_replace()} oninput={event => setHeader(ruleIndex, matchIndex, headerIndex, { replace: event.currentTarget.value || null })} />
                                  </FormField>
                                </FormLayout>
                              </fieldset>
                            {/each}
                          {/if}
                        </div>

                        <div class="space-y-2 rounded-lg border border-base-300 bg-base-200/30 p-3">
                          <div class="flex items-start justify-between gap-2">
                            <span class="text-xs font-medium">{m.route_queries()}</span>
                            <Button size="xs" variant="ghost" onclick={() => addQuery(ruleIndex, matchIndex)}>{m.route_add_query()}</Button>
                          </div>
                          {#if queryList(match).length === 0}
                            <p class="py-2 text-center text-xs text-base-content/40">{m.no_data()}</p>
                          {:else}
                            {#each queryList(match) as query, queryIndex (queryIndex)}
                              {@const entry = asRecord(query) ?? {}}
                              {@const value = readRecord(entry, 'value') ?? {}}
                              <fieldset class="min-w-0 space-y-3 rounded-lg border border-base-300 bg-base-100 p-3" aria-label={m.route_query_condition({ index: String(queryIndex + 1) })} data-testid={`route-query-row-${ruleIndex}-${matchIndex}-${queryIndex}`}>
                                <div class="flex items-center justify-between gap-2">
                                  <span class="text-xs font-medium">{m.route_query_condition({ index: String(queryIndex + 1) })}</span>
                                  <Button size="xs" variant="ghost" class="text-error" onclick={() => removeQuery(ruleIndex, matchIndex, queryIndex)}>{m.remove()}</Button>
                                </div>
                                <FormLayout columns={2}>
                                  <FormField label={m.route_query_key()}>
                                    <Input class="min-w-0" value={readString(value, 'key')} placeholder={m.route_query_key()} oninput={event => setQuery(ruleIndex, matchIndex, queryIndex, { key: event.currentTarget.value })} />
                                  </FormField>
                                  <FormField label={m.route_match_kind()} class="max-w-xs">
                                    <Select value={readString(entry, 'kind') || 'exact'} options={queryKindOptions} onchange={kind => setQuery(ruleIndex, matchIndex, queryIndex, { kind })} />
                                  </FormField>
                                  <FormField label={readString(entry, 'kind') === 'regular' ? m.route_query_re() : m.route_query_value()} colSpan={2}>
                                    {#if readString(entry, 'kind') === 'regular'}
                                      <Input class="min-w-0" value={readString(value, 're')} placeholder={m.route_query_re()} oninput={event => setQuery(ruleIndex, matchIndex, queryIndex, { re: event.currentTarget.value })} />
                                    {:else}
                                      <Input class="min-w-0" value={readString(value, 'value')} placeholder={m.route_query_value()} oninput={event => setQuery(ruleIndex, matchIndex, queryIndex, { value: event.currentTarget.value })} />
                                    {/if}
                                  </FormField>
                                </FormLayout>
                              </fieldset>
                            {/each}
                          {/if}
                        </div>
                      </div>
                    </div>
                  {/each}
                  <Button size="xs" variant="outline" class="w-full" onclick={() => addMatch(ruleIndex)}>{m.route_add_match()}</Button>
                {/if}
                <FormLayout columns={2}>
                  <FormField class="max-w-56" label={m.route_rule_timeout()}>
                    <Input class="min-w-0" type="number" min={0} step={100} value={String(readNumber(record, 'timeout_ms') ?? '')} oninput={event => setRule(ruleIndex, { timeout_ms: event.currentTarget.value ? Number(event.currentTarget.value) : null })} />
                  </FormField>
                  <FormField class="max-w-xs" label={m.route_rule_balance_policy()}>
                    <Select value={readString(record, 'balance_policy')} options={balanceOptions} onchange={value => setRule(ruleIndex, { balance_policy: value || null })} />
                  </FormField>
                </FormLayout>
              </div>
            {/snippet}
          </Accordion>
          <Button variant="outline" class="w-full" onclick={addRule}>{m.route_add_rule()}</Button>
        </section>
      {:else if activeTab === 'backend'}
        <section class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
          <div>
            <h3 class="text-sm font-semibold">{m.route_backend_title()}</h3>
            <p class="mt-0.5 text-xs text-base-content/50">{mcp ? m.route_mcp_backend_desc() : m.route_backend_desc()}</p>
          </div>
          {#if mcp}
            {#each backendList(null) as backend, index (index)}
              {@render backendFields(null, backend, index)}
            {/each}
            <Button variant="outline" class="w-full" onclick={() => addBackend(null)}>{m.route_add_backend()}</Button>
          {:else}
            <Accordion items={ruleItems} bind:value={expandedRules} multiple variant="bordered">
              {#snippet children(item)}
                {@const ruleIndex = Number(item.id)}
                <div class="space-y-3">
                  {#each backendList(ruleIndex) as backend, backendIndex (backendIndex)}
                    {@render backendFields(ruleIndex, backend, backendIndex)}
                  {/each}
                  <Button variant="outline" class="w-full" onclick={() => addBackend(ruleIndex)}>{m.route_add_backend()}</Button>
                </div>
              {/snippet}
            </Accordion>
          {/if}
        </section>
      {:else if activeTab === 'plugins'}
        <section class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
          <div>
            <h3 class="text-sm font-semibold">{m.route_plugin_title()}</h3>
            <p class="mt-0.5 text-xs text-base-content/50">{m.route_plugin_chain_desc()}</p>
          </div>
          <section class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4" data-testid="route-plugin-bindings">
            <h4 class="text-sm font-medium">{m.route_plugins()}</h4>
            <PluginBindingEditor bindings={routePlugins} instances={store.plugins} disabled={store.saving} oneditNative={editNativeBinding} oneditWasm={relocatingBindings ? undefined : editWasmBinding} onrequestPick={() => openPicker()} onchange={items => setField('plugins', items)} />
          </section>
          {#each routes as rule, ruleIndex (ruleIndex)}
            {@const record = asRecord(rule) ?? {}}
            <section class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4" data-testid={`rule-plugin-bindings-${ruleIndex}`}>
              <h4 class="text-sm font-medium">{m.route_rule_index({ index: String(ruleIndex + 1) })} · {m.route_rule_plugins()}</h4>
              <PluginBindingEditor bindings={record.plugins} instances={store.plugins} disabled={store.saving} oneditNative={editNativeBinding} oneditWasm={relocatingBindings ? undefined : editWasmBinding} onrequestPick={() => openPicker({ rule: ruleIndex })} onchange={items => setRule(ruleIndex, { plugins: items })} />
            </section>
          {/each}
        </section>
      {:else if activeTab === 'json'}
        <section class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
          <div>
            <h3 class="text-sm font-semibold">{m.route_json_title()}</h3>
            <p class="mt-0.5 text-xs text-base-content/50">{m.route_json_desc()}</p>
          </div>
          <JsonTextarea value={draft} rows={18} disabled={store.saving} validate={isRouteResourceConfig} onchange={setRouteJson} onvaliditychange={(value) => { jsonValid = value }} testid="route-json" />
        </section>
      {/if}

      {#if deleting}
        <div class="rounded-xl border border-error/30 bg-error/5 p-3">
          <p class="text-sm">{m.route_delete_confirm({ name: originalName ?? '' })}</p>
          <div class="mt-3 flex justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={store.saving} onclick={() => { deleting = false }}>{m.cancel()}</Button>
            <Button variant="error" size="sm" loading={store.saving} onclick={() => void confirmDelete()}>{m.delete()}</Button>
          </div>
        </div>
      {/if}
    </div>

    <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-base-content/8 pt-3">
      <div>
        {#if !isCreate && !deleting}<Button variant="ghost" size="sm" class="text-error" disabled={loading || store.saving} onclick={() => { deleting = true }}>{m.delete()}</Button>{/if}
      </div>
      <div class="flex gap-2">
        <Button variant="ghost" disabled={store.saving || savingDraft} onclick={requestClose}>{m.cancel()}</Button>
        <Button variant="primary" disabled={loading || store.saving || savingDraft} loading={store.saving || savingDraft} onclick={() => void save()} data-testid="route-save">{m.save()}</Button>
      </div>
    </div>
  </div>
</Modal>

<PluginPicker bind:open={pickerOpen} {store} instances={store.plugins} blockedPluginCodes={pickerTarget === null ? routePlugins.map(binding => readString(asRecord(binding), 'code')).filter(Boolean) : []} draftVersion={draftVersion} scope={pickerTarget?.backend !== undefined ? 'backend' : pickerTarget?.rule !== null && pickerTarget !== null ? 'rule' : 'route'} owner={pickerTarget?.backend !== undefined ? pickerTarget.rule === null ? `${readString(draft, 'route_name')}-mcp-backend-${pickerTarget.backend + 1}` : `${readString(draft, 'route_name')}-rule-${pickerTarget.rule + 1}-backend-${pickerTarget.backend + 1}` : pickerTarget?.rule !== null && pickerTarget !== null ? `${readString(draft, 'route_name')}-rule-${pickerTarget.rule + 1}` : `${readString(draft, 'route_name')}-route`} oncreated={handlePickerCreated} onpick={handlePick} />
<PluginEditor bind:open={pluginEditorOpen} instanceKey={pluginEditingKey} createCode={pluginCreateCode} createVersion={draftVersion} editVersion={draftVersion} {bindingPriority} onbindingprioritysave={priority => bindingPrioritySave?.(priority)} {store} oncreated={handlePluginCreated} onupdated={handlePluginUpdated} />
<WasmBindingEditor bind:open={wasmEditorOpen} base={wasmBase} existingInstance={wasmExisting} scope={wasmScope} owner={wasmOwner} {draftVersion} {bindingPriority} onbindingprioritysave={priority => bindingPrioritySave?.(priority)} {store} oncreated={handlePluginCreated} />

<Modal bind:open={backendDiscoveryOpen} title={m.route_backend_discovery_title()} size="lg" width="min(48rem, calc(100vw - clamp(2rem, 5.2vw, 4rem)))">
  <div class="space-y-3" data-testid="backend-discovery-drawer">
    {#if backendDiscoveryLoading}
      <p role="status">{m.route_backend_discovery_loading()}</p>
    {:else if backendDiscoveryError}
      <Alert variant="info" class="border-warning/40 bg-warning/10 text-base-content" data-testid="route-backend-discovery-error">
        <div class="space-y-2">
          <p>{backendDiscoveryError}</p>
          <Button size="xs" variant="outline" onclick={() => backendDiscoveryTarget && void openBackendDiscovery(backendDiscoveryTarget.ruleIndex, backendDiscoveryTarget.backendIndex)}>{m.route_backend_discovery_retry()}</Button>
        </div>
      </Alert>
    {:else if discoveredBackendHosts.length === 0}
      <p class="text-sm text-base-content/60">{m.route_backend_discovery_empty()}</p>
    {:else}
      <div class="space-y-2" role="listbox" aria-label={m.route_backend_discovery_title()}>
        {#each backendDiscoveryGroups as group (group.kind)}
          <section class="space-y-1.5">
            <h4 class="px-1 text-xs font-semibold text-base-content/55">{hostKindOptions.find(option => option.value === group.kind)?.label ?? group.kind}</h4>
            {#each group.items as item (item.index)}
              <button
                type="button"
                class={`flex w-full items-center justify-between rounded-lg border p-3 text-left ${selectedDiscoveredBackend === item.index ? 'border-primary bg-primary/5' : 'border-base-content/10 hover:bg-base-200/60'}`}
                role="option"
                aria-selected={selectedDiscoveredBackend === item.index}
                onclick={() => selectedDiscoveredBackend = item.index}
                data-testid={`backend-discovery-item-${item.index}`}
              >
                <span class="font-medium">{discoveredBackendLabel(item.host)}</span>
              </button>
            {/each}
          </section>
        {/each}
      </div>
    {/if}
    <div class="flex justify-end gap-2 border-t border-base-content/10 pt-3">
      <Button size="sm" variant="ghost" onclick={() => backendDiscoveryOpen = false} data-testid="backend-discovery-cancel">{m.cancel()}</Button>
      <Button size="sm" variant="primary" disabled={backendDiscoveryLoading || backendDiscoveryError !== '' || selectedDiscoveredBackend < 0} onclick={applyDiscoveredBackend} data-testid="backend-discovery-apply">{m.route_backend_discovery_apply()}</Button>
    </div>
  </div>
</Modal>

{#snippet backendFields(ruleIndex: number | null, backend: unknown, backendIndex: number)}
  {@const record = asRecord(backend) ?? {}}
  {@const host = readRecord(record, 'host') ?? {}}
  {@const kind = readString(host, 'kind') || 'Host'}
  <div class="min-w-0 space-y-4 rounded-lg border border-base-300 p-4" data-testid={`route-backend-${ruleIndex ?? 'mcp'}-${backendIndex}`}>
    <div class="flex items-center justify-between gap-2">
      <span class="text-xs text-base-content/50">{m.route_backend_index({ index: String(backendIndex + 1) })}</span>
      <div class="flex items-center gap-1">
        <Button size="xs" variant="outline" onclick={() => void openBackendDiscovery(ruleIndex, backendIndex)} data-testid={`backend-discover-${ruleIndex ?? 'mcp'}-${backendIndex}`}>{m.route_backend_discover()}</Button>
        <Button size="xs" variant="ghost" class="text-error" onclick={() => removeBackend(ruleIndex, backendIndex)}>{m.remove()}</Button>
      </div>
    </div>
    <fieldset class="min-w-0 space-y-3 rounded-lg border border-base-300 bg-base-200/20 p-4">
      <legend class="px-1 text-sm font-semibold">{m.route_address_group()}</legend>
    <FormLayout columns={2}>
      <FormField class="max-w-xs" label={m.route_backend_kind()}>
        <Select value={kind} options={hostKindOptions} onchange={value => setBackendHost(ruleIndex, backendIndex, value)} />
      </FormField>
      {#if kind === 'K8sService'}
        <FormField label={m.route_backend_service()}>
          <Input class="min-w-0" value={readString(host, 'name')} oninput={event => setBackend(ruleIndex, backendIndex, { host: { ...host, name: event.currentTarget.value } })} />
        </FormField>
        <FormField label={m.route_backend_namespace()}>
          <Input class="min-w-0" value={readString(host, 'namespace')} oninput={event => setBackend(ruleIndex, backendIndex, { host: { ...host, namespace: event.currentTarget.value } })} />
        </FormField>
      {:else if kind === 'File'}
        <FormField label={m.route_backend_file_path()} colSpan={2}>
          <Input class="min-w-0" value={readString(host, 'path')} oninput={event => setBackend(ruleIndex, backendIndex, { host: { ...host, path: event.currentTarget.value } })} />
        </FormField>
      {:else}
        <FormField label={m.route_backend_host()} colSpan={2}>
          <Input class="min-w-0" value={readString(host, 'host')} oninput={event => setBackend(ruleIndex, backendIndex, { host: { ...host, host: event.currentTarget.value } })} />
        </FormField>
      {/if}
      {#if kind !== 'File'}
        <FormField class="max-w-48" label={m.route_backend_port()} hint={m.route_backend_port_optional()}>
          <Input class="min-w-0" type="number" min={1} max={65535} step={1} value={String(readNumber(record, 'port') ?? '')} placeholder={m.route_option_default()} oninput={event => setBackend(ruleIndex, backendIndex, { port: event.currentTarget.value === '' ? null : Number(event.currentTarget.value) })} />
        </FormField>
      {/if}
      <FormField class="max-w-xs" label={m.route_backend_protocol()}>
        <Select value={readString(record, 'protocol')} options={protocolOptions} onchange={value => setBackend(ruleIndex, backendIndex, { protocol: value || null })} />
      </FormField>
    </FormLayout>
    </fieldset>
    <fieldset class="min-w-0 space-y-3 rounded-lg border border-base-300 bg-base-200/20 p-4">
      <legend class="px-1 text-sm font-semibold">{m.route_forwarding_group()}</legend>
    <FormLayout columns={2}>
      <FormField class="max-w-48" label={m.route_backend_weight()} hint={m.route_weight_hint()}>
        <Input class="min-w-0" type="number" min={0} step={1} value={String(readNumber(record, 'weight') ?? 1)} oninput={event => setBackend(ruleIndex, backendIndex, { weight: event.currentTarget.value ? Number(event.currentTarget.value) : null })} />
      </FormField>
      <FormField class="max-w-48" label={m.route_backend_timeout()} hint={m.route_timeout_value_hint()}>
        <Input class="min-w-0" type="number" min={0} step={100} value={String(readNumber(record, 'timeout_ms') ?? '')} oninput={event => setBackend(ruleIndex, backendIndex, { timeout_ms: event.currentTarget.value ? Number(event.currentTarget.value) : null })} />
      </FormField>
      <FormField class="max-w-xs" label={m.route_backend_timeout_mode()}>
        <Select value={readString(record, 'timeout_mode')} options={timeoutModeOptions} onchange={(value: string) => setBackend(ruleIndex, backendIndex, { timeout_mode: value || null })} />
      </FormField>
      <FormField label={m.route_backend_downgrade_http2()}>
        <Switch checked={readBoolean(record, 'downgrade_http2') === true} onchange={checked => setBackend(ruleIndex, backendIndex, { downgrade_http2: checked })} />
      </FormField>
    </FormLayout>
    </fieldset>
    <div class="space-y-2" data-testid={`backend-plugin-bindings-${ruleIndex ?? 'mcp'}-${backendIndex}`}>
      <h4 class="text-sm font-medium">{m.route_tab_plugins()}</h4>
      <PluginBindingEditor bindings={record.plugins} instances={store.plugins} disabled={store.saving} oneditNative={editNativeBinding} oneditWasm={relocatingBindings ? undefined : editWasmBinding} onrequestPick={() => openPicker({ rule: ruleIndex, backend: backendIndex })} onchange={items => setBackend(ruleIndex, backendIndex, { plugins: items })} />
    </div>
  </div>
{/snippet}
