import type { SpacegatePluginUpsertInput } from 'spacegate-admin-contract'
import { isRecord } from './api'

type PluginConfig = SpacegatePluginUpsertInput['plugin']
type JsonRecord = Record<string, unknown>

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** Miniapp-local equivalent of the shared editor helper; keeps scoped ID compatibility. */
export function miniStableWasmBindingId(scope: string, owner: string, plugin: string, gateway?: string): string {
  const input = gateway === undefined
    ? [scope, owner, plugin].map(value => value.trim().toLowerCase()).join(':')
    : JSON.stringify([gateway.trim(), scope.trim(), owner.trim(), plugin.trim()])
  let hash = 0x811C9DC5
  for (let index = 0; index < input.length; index++) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return `bind-${gateway === undefined ? '' : 'v2-'}${(hash >>> 0).toString(16).padStart(8, '0')}`
}

/** Build one resource-specific Wasm instance from a named definition. */
export function createMiniWasmBinding(baseValue: unknown, scope: string, owner: string, config: unknown, gateway?: string): PluginConfig {
  const base = isRecord(baseValue) ? baseValue : {}
  const id = isRecord(base.id) ? base.id : base
  const code = typeof id.code === 'string' ? id.code : ''
  const name = typeof id.name === 'string' ? id.name : ''
  const spec = isRecord(base.spec) ? base.spec : {}
  const normalizedCode = code.toLowerCase()
  const isWasmCode = normalizedCode === 'wasm' || normalizedCode.startsWith('wasm.') || normalizedCode.startsWith('wasm-')
  if (!isWasmCode || id.kind !== 'named' || !name || spec.binding_scope)
    throw new Error('A named Wasm definition is required')
  const displayName = `${scope} / ${owner} / ${name}`
  return {
    id: { code, kind: 'named', name: miniStableWasmBindingId(scope, owner, name, gateway) },
    displayName,
    spec: {
      ...clone(spec),
      default_config_disable: false,
      default_config: clone(config),
      plugin_config: clone(config),
      binding_config_mode: 'schema',
      ...(gateway === undefined ? {} : { binding_gateway: gateway.trim() }),
      binding_scope: scope,
      binding_base_plugin: name,
      binding_owner: owner,
      binding_display_name: displayName,
    },
  } as PluginConfig
}

/** 与共享后台一致的资源作用域标识。 */
const bindingId = miniStableWasmBindingId

function idOf(value: unknown): JsonRecord | null {
  if (!isRecord(value))
    return null
  return isRecord(value.id) ? value.id : value
}

function key(value: unknown): string {
  const id = idOf(value)
  if (!id || typeof id.code !== 'string' || typeof id.kind !== 'string')
    return ''
  const suffix = id.kind === 'named' ? id.name : id.kind === 'anon' ? id.uid : ''
  return `${id.code}:${id.kind}:${String(suffix ?? '')}`
}

function isWasm(code: unknown): boolean {
  if (typeof code !== 'string')
    return false
  const normalized = code.trim().toLowerCase()
  return normalized === 'wasm' || normalized.startsWith('wasm.') || normalized.startsWith('wasm-')
}

/** 只规划路由绑定迁移；调用方负责版本化写入和部分失败处理。 */
export function planRouteWasmBindings(value: JsonRecord, items: unknown[], gateway?: string): { route: JsonRecord, creates: PluginConfig[] } {
  const route = clone(value)
  const routeName = typeof route.route_name === 'string' ? route.route_name.trim() : ''
  if (!routeName)
    throw new Error('WASM_BINDING_SOURCE_MISSING')
  const creates = new Map<string, PluginConfig>()

  function remap(target: JsonRecord, scope: string, owner: string) {
    if (!Array.isArray(target.plugins))
      return
    target.plugins = target.plugins.map((entry: unknown) => {
      const id = idOf(entry)
      if (!isRecord(entry) || !id || !isWasm(id.code))
        return entry
      const old = items.find(item => key(item) === key(id))
      if (!isRecord(old) || !isRecord(old.spec))
        throw new Error('WASM_BINDING_SOURCE_MISSING')
      const oldSpec = old.spec
      if (typeof oldSpec.binding_scope !== 'string' || !oldSpec.binding_scope)
        return entry
      if (oldSpec.binding_scope === scope && oldSpec.binding_owner === owner
        && (gateway === undefined || oldSpec.binding_gateway === undefined || oldSpec.binding_gateway === gateway.trim()))
        return entry
      const baseName = oldSpec.binding_base_plugin
      const base = items.find((item) => {
        const ref = idOf(item)
        return isRecord(item) && isRecord(item.spec) && !item.spec.binding_scope && !!ref && ref.code === id.code && ref.kind === 'named' && ref.name === baseName
      })
      if (!isRecord(base) || !isRecord(base.spec) || typeof baseName !== 'string' || typeof id.code !== 'string')
        throw new Error('WASM_BINDING_SOURCE_MISSING')
      const name = bindingId(scope, owner, baseName, gateway)
      const runtime = clone(oldSpec.plugin_config ?? oldSpec.default_config ?? {})
      const displayName = `${scope} / ${owner} / ${baseName}`
      const spec = {
        ...clone(base.spec),
        default_config_disable: oldSpec.default_config_disable ?? false,
        default_config: clone(oldSpec.default_config ?? runtime),
        plugin_config: runtime,
        binding_config_mode: oldSpec.binding_config_mode ?? 'default',
        ...(gateway === undefined ? {} : { binding_gateway: gateway.trim() }),
        binding_scope: scope,
        binding_base_plugin: baseName,
        binding_owner: owner,
        binding_display_name: displayName,
      }
      const proposed = { id: { code: id.code, kind: 'named' as const, name }, displayName, spec } as PluginConfig
      const targetKey = key(proposed.id)
      const existing = items.find(item => key(item) === targetKey)
      if (isRecord(existing)) {
        const existingSpec = isRecord(existing.spec) ? existing.spec : {}
        const fields = ['binding_gateway', 'binding_scope', 'binding_owner', 'binding_base_plugin', 'binding_config_mode', 'default_config_disable', 'default_config', 'plugin_config']
        if (fields.some(field => JSON.stringify(existingSpec[field]) !== JSON.stringify((spec as JsonRecord)[field])))
          throw new Error('WASM_BINDING_IDENTITY_CONFLICT')
      }
      else {
        const prior = creates.get(targetKey)
        if (prior && JSON.stringify(prior.spec) !== JSON.stringify(proposed.spec))
          throw new Error('WASM_BINDING_IDENTITY_CONFLICT')
        creates.set(targetKey, proposed)
      }
      return { ...entry, ...proposed.id }
    })
  }

  remap(route, 'route', `${routeName}-route`)
  if (route.kind === 'MCPRoute') {
    if (Array.isArray(route.backends)) {
      route.backends.forEach((backend, index) => {
        if (isRecord(backend))
          remap(backend, 'backend', `${routeName}-mcp-backend-${index + 1}`)
      })
    }
  }
  else if (Array.isArray(route.rules)) {
    route.rules.forEach((rule, index) => {
      if (!isRecord(rule))
        return
      remap(rule, 'rule', `${routeName}-rule-${index + 1}`)
      if (Array.isArray(rule.backends)) {
        rule.backends.forEach((backend, backendIndex) => {
          if (isRecord(backend))
            remap(backend, 'backend', `${routeName}-rule-${index + 1}-backend-${backendIndex + 1}`)
        })
      }
    })
  }
  return { route, creates: [...creates.values()] }
}
