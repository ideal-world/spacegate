export interface WasmHeaderDraft {
  name: string
  value: string
}

export interface WasmDefinitionDraft {
  instanceName: string
  displayName: string
  description: string
  imageUrl: string
  phase: string
  priority: number
  imagePullPolicy: string
  imagePullSecret: string
  pluginName: string
  failStrategy: string
  sha256: string
  schemaPath: string
  defaultConfigDisabled: boolean
  defaultConfigText: string
  matchRulesText: string
  pluginRootId: string
  pluginVmId: string
  moduleCacheKey: string
  useCache: boolean
  vmPoolSize: number
  waitVmPoolSize: number
  ociRegistry: string
  ociUsername: string
  ociPassword: string
  ociBearerToken: string
  ociIdentityToken: string
  httpHeaders: WasmHeaderDraft[]
  clustersText: string
  limitsText: string
}

export interface WasmDefinitionConfig {
  [key: string]: unknown
  id: { code: 'wasm', kind: 'named', name: string }
  displayName?: string
  spec: Record<string, unknown>
}

interface PluginLike { code?: unknown, kind?: unknown, name?: unknown, display_name?: unknown, spec?: unknown }

export function createWasmDefinitionDraft(): WasmDefinitionDraft {
  return {
    instanceName: 'custom-wasm-plugin',
    displayName: '',
    description: '',
    imageUrl: '',
    phase: 'UNSPECIFIED_PHASE',
    priority: 0,
    imagePullPolicy: 'IfNotPresent',
    imagePullSecret: '',
    pluginName: '',
    failStrategy: 'fail_open',
    sha256: '',
    schemaPath: 'schema.json',
    defaultConfigDisabled: false,
    defaultConfigText: '{}',
    matchRulesText: '[]',
    pluginRootId: '',
    pluginVmId: '',
    moduleCacheKey: '',
    useCache: true,
    vmPoolSize: 1,
    waitVmPoolSize: 0,
    ociRegistry: '',
    ociUsername: '',
    ociPassword: '',
    ociBearerToken: '',
    ociIdentityToken: '',
    httpHeaders: [],
    clustersText: '{}',
    limitsText: '{}',
  }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function stringValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function pretty(value: unknown): string {
  return JSON.stringify(value ?? {}, null, 2)
}

function imageUrlFromSpec(spec: Record<string, unknown>): string {
  const direct = stringValue(spec.image_url ?? spec.url).trim()
  if (direct)
    return direct
  const repository = stringValue(spec.image_repository).trim()
  if (!repository)
    return ''
  const version = stringValue(spec.image_version).trim()
  return version ? `${repository}:${version}` : repository
}

export function loadWasmDefinitionDraft(plugin: PluginLike): WasmDefinitionDraft {
  const spec = object(plugin.spec)
  const auth = object(spec.oci_auth)
  const headers = object(spec.http_headers)
  const name = stringValue(plugin.name, 'custom-wasm-plugin')
  const displayName = stringValue(plugin.display_name).trim()
    || stringValue(spec.display_name).trim()
    || stringValue(spec.title).trim()
    || stringValue(spec.plugin_name, name)
  return {
    ...createWasmDefinitionDraft(),
    instanceName: name,
    displayName,
    description: stringValue(spec.description),
    imageUrl: imageUrlFromSpec(spec),
    phase: stringValue(spec.phase, 'UNSPECIFIED_PHASE'),
    priority: numberValue(spec.priority, 0),
    imagePullPolicy: stringValue(spec.image_pull_policy, 'IfNotPresent'),
    imagePullSecret: stringValue(spec.image_pull_secret),
    pluginName: stringValue(spec.plugin_name, name),
    failStrategy: stringValue(spec.fail_strategy, 'fail_open'),
    sha256: stringValue(spec.sha256),
    schemaPath: stringValue(spec.schema_path, 'schema.json'),
    defaultConfigDisabled: Boolean(spec.default_config_disable),
    defaultConfigText: pretty(spec.default_config ?? spec.plugin_config ?? {}),
    matchRulesText: JSON.stringify(spec.match_rules ?? [], null, 2),
    pluginRootId: stringValue(spec.plugin_root_id, `${name}-root`),
    pluginVmId: stringValue(spec.plugin_vm_id, `${name}-vm`),
    moduleCacheKey: stringValue(spec.module_cache_key),
    useCache: spec.use_cache !== false,
    vmPoolSize: numberValue(spec.vm_pool_size, 1),
    waitVmPoolSize: numberValue(spec.wait_vm_pool_size, 0),
    ociRegistry: stringValue(auth.registry),
    ociUsername: stringValue(auth.username),
    ociPassword: stringValue(auth.password),
    ociBearerToken: stringValue(auth.bearer_token),
    ociIdentityToken: stringValue(auth.identity_token),
    httpHeaders: Object.entries(headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string').map(([headerName, value]) => ({ name: headerName, value })),
    clustersText: pretty(spec.clusters ?? {}),
    limitsText: pretty(spec.limits ?? {}),
  }
}

function parseJsonObject(text: string, label: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(text.trim() || '{}')
  }
  catch { throw new Error(`${label} must be valid JSON`) }
  if (value === null || Array.isArray(value) || typeof value !== 'object')
    throw new Error(`${label} must be a JSON object`)
  return value as Record<string, unknown>
}

function parseJsonArray(text: string, label: string): unknown[] {
  let value: unknown
  try {
    value = JSON.parse(text.trim() || '[]')
  }
  catch { throw new Error(`${label} must be valid JSON`) }
  if (!Array.isArray(value))
    throw new Error(`${label} must be a JSON array`)
  return value
}

function parseJsonValue(text: string, label: string): unknown {
  try {
    return JSON.parse(text.trim() || '{}') as unknown
  }
  catch {
    throw new Error(`${label} must be valid JSON`)
  }
}

function optional(spec: Record<string, unknown>, key: string, value: string) {
  if (value.trim())
    spec[key] = value.trim()
  else delete spec[key]
}

function parseImageUrl(value: string) {
  const schemeIndex = value.indexOf('://')
  const lastColon = value.lastIndexOf(':')
  const suffix = value.slice(lastColon + 1)
  const hasTag = Boolean(suffix) && !suffix.includes('/')
  if (hasTag && lastColon > schemeIndex + 2 && (schemeIndex < 0 || value.startsWith('oci://')))
    return { repository: value.slice(0, lastColon), version: suffix }
  return { repository: value, version: '' }
}

export function buildWasmDefinitionPluginConfig(draft: WasmDefinitionDraft, existing?: PluginLike): WasmDefinitionConfig {
  const name = stringValue(existing?.name, draft.instanceName).trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '') || 'custom-wasm-plugin'
  if (!/^[a-z0-9-]+$/.test(name))
    throw new Error('Plugin name is invalid')
  const imageUrl = draft.imageUrl.trim()
  if (!imageUrl)
    throw new Error('Image URL is required')
  if (!Number.isInteger(draft.priority) || draft.priority < -100000 || draft.priority > 100000)
    throw new Error('Priority must be between -100000 and 100000')
  if (!Number.isInteger(draft.vmPoolSize) || draft.vmPoolSize < 1 || draft.vmPoolSize > 64)
    throw new Error('VM pool size must be between 1 and 64')
  if (!Number.isInteger(draft.waitVmPoolSize) || draft.waitVmPoolSize < 0 || draft.waitVmPoolSize > 64)
    throw new Error('Wait VM pool size must be between 0 and 64')
  if (!['UNSPECIFIED_PHASE', 'AUTHN', 'AUTHZ', 'STATS'].includes(draft.phase))
    throw new Error('Phase is invalid')
  if (!['UNSPECIFIED_POLICY', 'IfNotPresent', 'Always'].includes(draft.imagePullPolicy))
    throw new Error('Image pull policy is invalid')
  if (!['fail_open', 'fail_close'].includes(draft.failStrategy))
    throw new Error('Failure strategy is invalid')
  const defaultConfig = parseJsonValue(draft.defaultConfigText, 'Default Config')
  const matchRules = parseJsonArray(draft.matchRulesText, 'Match Rules')
  const clusters = parseJsonObject(draft.clustersText, 'Clusters')
  const limits = parseJsonObject(draft.limitsText, 'Limits')
  const httpHeaders: Record<string, string> = {}
  for (const header of draft.httpHeaders) {
    const headerName = header.name.trim()
    const value = header.value.trim()
    if (!headerName && !value)
      continue
    if (!headerName || !value)
      throw new Error('HTTP header name and value are both required')
    httpHeaders[headerName] = value
  }
  const auth: Record<string, string> = {}
  for (const [key, value] of Object.entries({ registry: draft.ociRegistry, username: draft.ociUsername, password: draft.ociPassword, bearer_token: draft.ociBearerToken, identity_token: draft.ociIdentityToken })) {
    if (value.trim())
      auth[key] = value.trim()
  }
  const image = parseImageUrl(imageUrl)
  const runtimeConfig: Record<string, unknown> = draft.defaultConfigDisabled
    ? {}
    : defaultConfig !== null && typeof defaultConfig === 'object' && !Array.isArray(defaultConfig)
      ? { ...(defaultConfig as Record<string, unknown>) }
      : defaultConfig === null ? {} : { _config_: defaultConfig }
  if (matchRules.length)
    runtimeConfig._rules_ = matchRules
  const spec: Record<string, unknown> = {
    ...object(existing?.spec),
    version: 0,
    category: 'custom',
    built_in: false,
    title: draft.displayName.trim() || name,
    url: imageUrl,
    image_url: imageUrl,
    image_repository: image.repository,
    image_version: image.version,
    phase: draft.phase,
    priority: Number(draft.priority ?? 0),
    image_pull_policy: draft.imagePullPolicy,
    default_config_disable: draft.defaultConfigDisabled,
    default_config: defaultConfig,
    match_rules: matchRules,
    plugin_config: runtimeConfig,
    plugin_name: draft.pluginName.trim() || name,
    plugin_root_id: draft.pluginRootId.trim() || `${name}-root`,
    plugin_vm_id: draft.pluginVmId.trim() || `${name}-vm`,
    fail_strategy: draft.failStrategy,
    use_cache: draft.imagePullPolicy === 'Always' ? false : draft.useCache,
    vm_pool_size: Number(draft.vmPoolSize),
    wait_vm_pool_size: Number(draft.waitVmPoolSize),
    clusters,
    limits,
  }
  optional(spec, 'display_name', draft.displayName)
  optional(spec, 'description', draft.description)
  optional(spec, 'sha256', draft.sha256)
  optional(spec, 'schema_path', draft.schemaPath)
  optional(spec, 'image_pull_secret', draft.imagePullSecret)
  optional(spec, 'module_cache_key', draft.moduleCacheKey)
  if (Object.keys(auth).length)
    spec.oci_auth = auth
  else delete spec.oci_auth
  if (Object.keys(httpHeaders).length)
    spec.http_headers = httpHeaders
  else delete spec.http_headers
  const displayName = draft.displayName.trim()
  return { id: { code: 'wasm', kind: 'named', name }, ...(displayName ? { displayName } : {}), spec }
}

export function refreshWasmBindingSource(basePlugin: PluginLike, bindingPlugin: PluginLike): Record<string, unknown> | undefined {
  const baseName = stringValue(basePlugin.name)
  const bindingSpec = object(bindingPlugin.spec)
  if (!baseName || bindingSpec.binding_scope === undefined || bindingSpec.binding_base_plugin !== baseName)
    return undefined
  const baseSpec = object(basePlugin.spec)
  const bindingOverrides = Object.fromEntries(Object.entries(bindingSpec).filter(([key]) =>
    key === 'default_config_disable' || key === 'default_config' || key === 'plugin_config' || key.startsWith('binding_'),
  ))
  const id = { code: stringValue(bindingPlugin.code, 'wasm'), kind: 'named', name: stringValue(bindingPlugin.name) }
  return {
    id,
    ...(typeof bindingPlugin.display_name === 'string' ? { displayName: bindingPlugin.display_name } : {}),
    spec: { ...baseSpec, ...bindingOverrides },
  }
}
