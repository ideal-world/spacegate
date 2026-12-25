export type RouteRecord = Record<string, unknown>

function record(value: unknown): RouteRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as RouteRecord : {}
}

export function newRouteMatch(): RouteRecord {
  return { path: { kind: 'Prefix', value: '/', replace: null }, header: null, query: null, method: null }
}

export function newHttpRule(): RouteRecord {
  return {
    matches: [newRouteMatch()], plugins: [],
    backends: [{ host: { kind: 'Host', host: '127.0.0.1' }, port: 80, timeout_ms: null, timeout_mode: null, protocol: 'http', downgrade_http2: false, weight: 1, plugins: [] }],
    timeout_ms: null, timeout_mode: null, balance_policy: null,
  }
}

export interface RouteMatchRow {
  index: number
  pathKindIndex: number
  pathValue: string
  pathReplace: string
  methods: string[]
  methodOptions: Array<{ value: string, checked: boolean }>
  headers: Array<{ index: number, kind: string, kindIndex: number, name: string, value: string, re: string, replace: string }>
  queries: Array<{ index: number, kind: string, kindIndex: number, key: string, value: string, re: string }>
}

export interface RouteRuleRow {
  index: number
  matchesAll: boolean
  matches: RouteMatchRow[]
  timeout: string
  timeoutMode: string
  timeoutModeIndex: number
  balancePolicy: string
  balancePolicyIndex: number
  pluginsJson: string
  pluginRows: RoutePluginBindingRow[]
  backends: RouteBackendRow[]
}

export interface RouteBackendRow {
  index: number
  ruleIndex: number | null
  hostKind: string
  hostKindIndex: number
  host: string
  serviceName: string
  namespace: string
  filePath: string
  port: string
  protocol: string
  protocolIndex: number
  weight: string
  timeout: string
  timeoutMode: string
  timeoutModeIndex: number
  downgradeHttp2: boolean
  pluginsJson: string
  pluginRows: RoutePluginBindingRow[]
}

export interface RoutePluginOption {
  label: string
  valueJson: string
  identity: string
}

export interface RoutePluginBindingRow {
  index: number
  label: string
  priority: string
  isWasm: boolean
  missing: boolean
}

export const ROUTE_PATH_KINDS = ['Prefix', 'Exact', 'RegExp']
export const ROUTE_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']
export const ROUTE_HEADER_KINDS = ['exact', 'reg_exp']
export const ROUTE_QUERY_KINDS = ['exact', 'regular']
export const ROUTE_TIMEOUT_MODES = ['', 'disabled', 'request']
export const ROUTE_BALANCE_POLICIES = ['', 'random', 'ip_hash', 'mcp_session']
export const ROUTE_BACKEND_KINDS = ['Host', 'K8sService', 'File']
export const ROUTE_BACKEND_PROTOCOLS = ['', 'http', 'https']

function pluginIdentity(value: RouteRecord): string {
  const kind = typeof value.kind === 'string' ? value.kind : 'named'
  return `${String(value.code ?? '')}:${kind}:${String(value.name ?? '')}:${String(value.uid ?? '')}`
}

export function buildRoutePluginOptions(items: unknown[]): RoutePluginOption[] {
  return items.flatMap((value): RoutePluginOption[] => {
    const item = record(value)
    const id = record(item.id)
    const source = Object.keys(id).length ? id : item
    const code = typeof source.code === 'string' ? source.code : ''
    const kind = source.kind === 'anon' || source.kind === 'mono' ? source.kind : source.kind === 'named' ? 'named' : ''
    if (!code || !kind)
      return []
    const isWasm = code === 'wasm' || code.startsWith('wasm.') || code.startsWith('wasm-')
    if (isWasm)
      return []
    const binding: RouteRecord = { code, kind, ...(kind === 'named' && typeof source.name === 'string' ? { name: source.name } : {}), ...(kind === 'anon' && typeof source.uid === 'string' ? { uid: source.uid } : {}), priority: 0 }
    const identity = pluginIdentity(binding)
    const name = String(source.name ?? source.uid ?? '')
    const displayName = typeof item.display_name === 'string' ? item.display_name : typeof item.displayName === 'string' ? item.displayName : ''
    return [{ identity, valueJson: JSON.stringify(binding), label: `${code}${name ? ` · ${name}` : ''}${displayName ? ` — ${displayName}` : ''}` }]
  })
}

/** All listed instances, including Wasm bindings that are intentionally not selectable as base definitions. */
export function buildRoutePluginAvailabilityOptions(items: unknown[]): RoutePluginOption[] {
  return items.flatMap((value): RoutePluginOption[] => {
    const item = record(value)
    const id = record(item.id)
    const source = Object.keys(id).length ? id : item
    const code = typeof source.code === 'string' ? source.code : ''
    const kind = source.kind === 'named' || source.kind === 'anon' || source.kind === 'mono' ? source.kind : ''
    if (!code || !kind)
      return []
    const identity = pluginIdentity({ code, kind, ...(kind === 'named' && typeof source.name === 'string' ? { name: source.name } : {}), ...(kind === 'anon' && typeof source.uid === 'string' ? { uid: source.uid } : {}) })
    return [{ identity, label: '', valueJson: '' }]
  })
}

/** Wasm definitions are selected separately because each route scope needs its own binding instance. */
export function buildRouteWasmDefinitionOptions(items: unknown[]): RoutePluginOption[] {
  return items.flatMap((value): RoutePluginOption[] => {
    const item = record(value)
    const id = record(item.id)
    const source = Object.keys(id).length ? id : item
    const code = typeof source.code === 'string' ? source.code : ''
    const name = typeof source.name === 'string' ? source.name : ''
    const spec = record(item.spec)
    const normalizedCode = code.toLowerCase()
    const isWasm = normalizedCode === 'wasm' || normalizedCode.startsWith('wasm.') || normalizedCode.startsWith('wasm-')
    if (!isWasm || source.kind !== 'named' || !name || spec.binding_scope)
      return []
    const binding = { code, kind: 'named', name }
    const displayName = typeof item.display_name === 'string' ? item.display_name : typeof item.displayName === 'string' ? item.displayName : ''
    return [{ identity: pluginIdentity(binding), valueJson: JSON.stringify(source), label: `${code} · ${name}${displayName ? ` — ${displayName}` : ''}` }]
  })
}

/** Must match the stable owner names used when copying/renaming route Wasm bindings. */
export function routeWasmBindingOwner(routeName: string, scope: string, ruleIndex = -1, backendIndex = -1, mcp = false): string {
  if (scope === 'route')
    return `${routeName}-route`
  if (scope === 'rule')
    return `${routeName}-rule-${ruleIndex + 1}`
  if (scope === 'backend')
    return mcp || ruleIndex < 0 ? `${routeName}-mcp-backend-${backendIndex + 1}` : `${routeName}-rule-${ruleIndex + 1}-backend-${backendIndex + 1}`
  throw new Error('Unsupported route Wasm scope')
}

export function buildRoutePluginRows(bindings: unknown, options: RoutePluginOption[] = [], availableOptions: RoutePluginOption[] = options, inventoryLoaded = true): RoutePluginBindingRow[] {
  if (!Array.isArray(bindings))
    return []
  return bindings.map((value, index) => {
    const binding = record(value)
    const kind = typeof binding.kind === 'string' ? binding.kind : 'named'
    const name = String(binding.name ?? binding.uid ?? '')
    const option = options.find(item => item.identity === pluginIdentity(binding))
    const priority = Number.isInteger(binding.priority) ? Number(binding.priority) : 0
    const code = String(binding.code ?? '').toLowerCase()
    const isWasm = code === 'wasm' || code.startsWith('wasm.') || code.startsWith('wasm-')
    const available = availableOptions.some(item => item.identity === pluginIdentity(binding))
    return { index, label: option?.label ?? `${String(binding.code ?? '')}${name ? ` · ${name}` : ''}`, priority: String(priority), isWasm, missing: inventoryLoaded && !available }
  })
}

export function buildRouteRuleRows(config: unknown, pluginOptions: RoutePluginOption[] = [], availableOptions: RoutePluginOption[] = pluginOptions, inventoryLoaded = true): RouteRuleRow[] {
  const route = record(config)
  if (route.kind === 'MCPRoute' || !Array.isArray(route.rules))
    return []
  return route.rules.map((rawRule, index) => {
    const rule = record(rawRule)
    const rawMatches = Array.isArray(rule.matches) ? rule.matches : []
    return {
      index,
      matchesAll: rawMatches.length === 0,
      matches: rawMatches.map((rawMatch, matchIndex) => {
        const match = record(rawMatch)
        const path = record(match.path)
        const methodValues = Array.isArray(match.method) ? match.method.filter((value): value is string => typeof value === 'string') : []
        const headers = Array.isArray(match.header) ? match.header : []
        const queries = Array.isArray(match.query) ? match.query : []
        const kindIndex = ROUTE_PATH_KINDS.indexOf(String(path.kind ?? 'Prefix'))
        return {
          index: matchIndex,
          pathKindIndex: kindIndex < 0 ? 0 : kindIndex,
          pathValue: typeof path.value === 'string' ? path.value : '',
          pathReplace: typeof path.replace === 'string' ? path.replace : '',
          methods: methodValues,
          methodOptions: ROUTE_METHODS.map(value => ({ value, checked: methodValues.includes(value) })),
          headers: headers.map((rawHeader, headerIndex) => {
            const header = record(rawHeader)
            const kind = typeof header.kind === 'string' ? header.kind : 'exact'
            return { index: headerIndex, kind, kindIndex: Math.max(0, ROUTE_HEADER_KINDS.indexOf(kind)), name: typeof header.name === 'string' ? header.name : '', value: typeof header.value === 'string' ? header.value : '', re: typeof header.re === 'string' ? header.re : '', replace: typeof header.replace === 'string' ? header.replace : '' }
          }),
          queries: queries.map((rawQuery, queryIndex) => {
            const query = record(rawQuery)
            const value = record(query.value)
            const kind = typeof query.kind === 'string' ? query.kind : 'exact'
            return { index: queryIndex, kind, kindIndex: Math.max(0, ROUTE_QUERY_KINDS.indexOf(kind)), key: typeof value.key === 'string' ? value.key : '', value: typeof value.value === 'string' ? value.value : '', re: typeof value.re === 'string' ? value.re : '' }
          }),
        }
      }),
      timeout: typeof rule.timeout_ms === 'number' ? String(rule.timeout_ms) : '',
      timeoutMode: typeof rule.timeout_mode === 'string' ? rule.timeout_mode : '',
      timeoutModeIndex: Math.max(0, ROUTE_TIMEOUT_MODES.indexOf(typeof rule.timeout_mode === 'string' ? rule.timeout_mode : '')),
      balancePolicy: typeof rule.balance_policy === 'string' ? rule.balance_policy : '',
      balancePolicyIndex: Math.max(0, ROUTE_BALANCE_POLICIES.indexOf(typeof rule.balance_policy === 'string' ? rule.balance_policy : '')),
      pluginsJson: JSON.stringify(Array.isArray(rule.plugins) ? rule.plugins : [], null, 2),
      pluginRows: buildRoutePluginRows(rule.plugins, pluginOptions, availableOptions, inventoryLoaded),
      backends: buildBackendRows(rule.backends, index, pluginOptions, availableOptions, inventoryLoaded),
    }
  })
}

function backendRecord(value: unknown): RouteRecord { return record(value) }

function buildBackendRows(value: unknown, ruleIndex: number | null, pluginOptions: RoutePluginOption[] = [], availableOptions: RoutePluginOption[] = pluginOptions, inventoryLoaded = true): RouteBackendRow[] {
  if (!Array.isArray(value)) return []
  return value.map((raw, index) => {
    const backend = backendRecord(raw)
    const host = record(backend.host)
    const hostKind = typeof host.kind === 'string' ? host.kind : 'Host'
    const timeoutMode = typeof backend.timeout_mode === 'string' ? backend.timeout_mode : ''
    return {
      index, ruleIndex, hostKind,
      hostKindIndex: Math.max(0, ROUTE_BACKEND_KINDS.indexOf(hostKind)),
      host: typeof host.host === 'string' ? host.host : '',
      serviceName: typeof host.name === 'string' ? host.name : '',
      namespace: typeof host.namespace === 'string' ? host.namespace : '',
      filePath: typeof host.path === 'string' ? host.path : '',
      port: typeof backend.port === 'number' ? String(backend.port) : '',
      protocol: typeof backend.protocol === 'string' ? backend.protocol : '',
      protocolIndex: Math.max(0, ROUTE_BACKEND_PROTOCOLS.indexOf(typeof backend.protocol === 'string' ? backend.protocol : '')),
      weight: typeof backend.weight === 'number' ? String(backend.weight) : '',
      timeout: typeof backend.timeout_ms === 'number' ? String(backend.timeout_ms) : '',
      timeoutMode,
      timeoutModeIndex: Math.max(0, ROUTE_TIMEOUT_MODES.indexOf(timeoutMode)),
      downgradeHttp2: backend.downgrade_http2 === true,
      pluginsJson: JSON.stringify(Array.isArray(backend.plugins) ? backend.plugins : [], null, 2),
      pluginRows: buildRoutePluginRows(backend.plugins, pluginOptions, availableOptions, inventoryLoaded),
    }
  })
}

export function buildRouteBackendRows(config: unknown, pluginOptions: RoutePluginOption[] = [], availableOptions: RoutePluginOption[] = pluginOptions, inventoryLoaded = true): Array<{ ruleIndex: number | null, backends: RouteBackendRow[] }> {
  const route = record(config)
  if (route.kind === 'MCPRoute')
    return [{ ruleIndex: null, backends: buildBackendRows(route.backends, null, pluginOptions, availableOptions, inventoryLoaded) }]
  if (!Array.isArray(route.rules)) return []
  return route.rules.map((rawRule, ruleIndex) => ({ ruleIndex, backends: buildBackendRows(record(rawRule).backends, ruleIndex, pluginOptions, availableOptions, inventoryLoaded) }))
}

function replaceBackendList(config: RouteRecord, ruleIndex: number | null, backends: RouteRecord[]): RouteRecord {
  if (ruleIndex === null) return { ...config, backends }
  const rules = Array.isArray(config.rules) ? [...config.rules] : []
  const rule = record(rules[ruleIndex])
  if (!rules[ruleIndex]) return config
  rules[ruleIndex] = { ...rule, backends }
  return { ...config, rules }
}

function routeBackends(config: RouteRecord, ruleIndex: number | null): RouteRecord[] {
  const source = ruleIndex === null
    ? config.backends
    : Array.isArray(config.rules) ? record(config.rules[ruleIndex]).backends : undefined
  return Array.isArray(source) ? source.map(record) : []
}

export function newRouteBackend(): RouteRecord {
  return { host: { kind: 'Host', host: '127.0.0.1' }, port: 80, timeout_ms: null, timeout_mode: null, protocol: 'http', downgrade_http2: false, weight: 1, plugins: [] }
}

export function addRouteBackend(config: RouteRecord, ruleIndex: number | null): RouteRecord {
  const backend = newRouteBackend()
  if (ruleIndex === null && config.kind === 'MCPRoute') backend.timeout_mode = config.timeout_mode ?? 'disabled'
  return replaceBackendList(config, ruleIndex, [...routeBackends(config, ruleIndex), backend])
}

export function removeRouteBackend(config: RouteRecord, ruleIndex: number | null, backendIndex: number): RouteRecord {
  const backends = routeBackends(config, ruleIndex)
  if (ruleIndex === null && backends.length <= 1) return config
  if (backendIndex < 0 || backendIndex >= backends.length) return config
  return replaceBackendList(config, ruleIndex, backends.filter((_, index) => index !== backendIndex))
}

export function updateRouteBackend(config: RouteRecord, ruleIndex: number | null, backendIndex: number, patch: RouteRecord): RouteRecord {
  const backends = routeBackends(config, ruleIndex)
  if (backendIndex < 0 || backendIndex >= backends.length) return config
  const next = { ...backends[backendIndex], ...patch }
  if (patch.host && typeof patch.host === 'object' && !Array.isArray(patch.host))
    next.host = { ...record(backends[backendIndex].host), ...record(patch.host) }
  backends[backendIndex] = next
  return replaceBackendList(config, ruleIndex, backends)
}

export function setRouteBackendHost(config: RouteRecord, ruleIndex: number | null, backendIndex: number, host: RouteRecord, port?: number | null): RouteRecord {
  const backends = routeBackends(config, ruleIndex)
  if (backendIndex < 0 || backendIndex >= backends.length) return config
  backends[backendIndex] = { ...backends[backendIndex], host, ...(port !== undefined ? { port } : {}) }
  return replaceBackendList(config, ruleIndex, backends)
}

export function setRouteBackendKind(config: RouteRecord, ruleIndex: number | null, backendIndex: number, kind: string): RouteRecord {
  const backends = routeBackends(config, ruleIndex)
  const current = backends[backendIndex]
  if (!current) return config
  if (kind === 'File') backends[backendIndex] = { ...current, host: { kind, path: '/var/www/html' }, port: null }
  else if (kind === 'K8sService') backends[backendIndex] = { ...current, host: { kind, name: 'service-name', namespace: 'default' }, port: current.port || 80 }
  else {
  const currentHost = record(current.host)
    backends[backendIndex] = { ...current, host: { kind: 'Host', host: currentHost.kind === 'Host' && typeof currentHost.host === 'string' ? currentHost.host : '127.0.0.1' }, port: current.port || 80 }
  }
  return replaceBackendList(config, ruleIndex, backends)
}

export function updateRouteRule(config: RouteRecord, ruleIndex: number, patch: RouteRecord): RouteRecord {
  const rules = Array.isArray(config.rules) ? [...config.rules] : []
  const current = record(rules[ruleIndex])
  if (ruleIndex < 0 || ruleIndex >= rules.length)
    return config
  rules[ruleIndex] = { ...current, ...patch }
  return { ...config, rules }
}

export function addRouteRule(config: RouteRecord): RouteRecord {
  const rules = Array.isArray(config.rules) ? config.rules : []
  return { ...config, rules: [...rules, newHttpRule()] }
}

export function removeRouteRule(config: RouteRecord, ruleIndex: number): RouteRecord {
  const rules = Array.isArray(config.rules) ? config.rules : []
  if (rules.length <= 1 || ruleIndex < 0 || ruleIndex >= rules.length)
    return config
  return { ...config, rules: rules.filter((_, index) => index !== ruleIndex) }
}

export function updateRouteMatch(config: RouteRecord, ruleIndex: number, matchIndex: number, update: (match: RouteRecord) => RouteRecord): RouteRecord {
  const rules = Array.isArray(config.rules) ? [...config.rules] : []
  const rule = record(rules[ruleIndex])
  const matches = Array.isArray(rule.matches) ? [...rule.matches] : []
  if (!rules[ruleIndex] || matchIndex < 0 || matchIndex >= matches.length)
    return config
  matches[matchIndex] = update(record(matches[matchIndex]))
  rules[ruleIndex] = { ...rule, matches }
  return { ...config, rules }
}

export function setRuleMatchAll(config: RouteRecord, ruleIndex: number, matchAll: boolean): RouteRecord {
  return updateRouteRule(config, ruleIndex, { matches: matchAll ? null : [newRouteMatch()] })
}

export function addRouteMatch(config: RouteRecord, ruleIndex: number): RouteRecord {
  const rules = Array.isArray(config.rules) ? [...config.rules] : []
  const rule = record(rules[ruleIndex])
  if (!rules[ruleIndex])
    return config
  const matches = Array.isArray(rule.matches) ? rule.matches : []
  rules[ruleIndex] = { ...rule, matches: [...matches, newRouteMatch()] }
  return { ...config, rules }
}

export function removeRouteMatch(config: RouteRecord, ruleIndex: number, matchIndex: number): RouteRecord {
  const rules = Array.isArray(config.rules) ? [...config.rules] : []
  const rule = record(rules[ruleIndex])
  const matches = Array.isArray(rule.matches) ? rule.matches : []
  if (!rules[ruleIndex] || matchIndex < 0 || matchIndex >= matches.length)
    return config
  rules[ruleIndex] = { ...rule, matches: matches.filter((_, index) => index !== matchIndex) }
  return { ...config, rules }
}

export function updateRouteMatchList(config: RouteRecord, ruleIndex: number, matchIndex: number, key: 'header' | 'query', items: RouteRecord[]): RouteRecord {
  return updateRouteMatch(config, ruleIndex, matchIndex, match => ({ ...match, [key]: items.length ? items : null }))
}
