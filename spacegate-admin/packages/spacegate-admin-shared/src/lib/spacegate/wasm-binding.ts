import type { PluginConfig } from 'spacegate-admin-contract'
import type { JsonRecord, PluginInstance, PluginReference } from './model.js'
import { parse } from 'yaml'
import { asRecord, bindingReferenceOf, cloneRecord, cloneValue, createBinding, isWasmPluginCode, isWasmPluginDefinition, pluginKey, readString } from './model.js'

/** 解析绑定的 YAML 对象；数组和标量不能作为 YAML 插件对象配置。 */
export function parseWasmYaml(text: string): JsonRecord {
  const value: unknown = text.trim() ? parse(text) : {}
  const record = asRecord(value)
  if (!record)
    throw new Error('YAML config must be an object')
  return cloneRecord(record)
}

/**
 * 生成稳定绑定 ID；带网关时使用保留大小写的 v2 命名空间，三参数形式只用于识别历史 ID。
 * @param scope - gateway、route、rule 或 backend
 * @param owner - 当前资源的作用域名称
 * @param plugin - 基础定义实例名称
 * @param gateway - 目标网关名称；省略时返回旧版 ID
 * @returns 当前资源的稳定标识
 * @example stableWasmBindingId('route', 'a-route', 'demo', 'gateway-a')
 */
export function stableWasmBindingId(scope: string, owner: string, plugin: string, gateway = ''): string {
  const input = gateway.trim()
    ? JSON.stringify([gateway.trim(), scope.trim(), owner.trim(), plugin.trim()])
    : [scope, owner, plugin].map(value => value.trim().toLowerCase()).join(':')
  let hash = 0x811C9DC5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `bind-${gateway.trim() ? 'v2-' : ''}${(hash >>> 0).toString(16).padStart(8, '0')}`
}

/** 从基础定义构造隔离的绑定实例；复制来源字段以兼容现有 Rust Wasm 运行时。 */
export function createWasmBindingConfig(base: PluginInstance, scope: string, owner: string, config: unknown, gateway = ''): PluginConfig & { spec: JsonRecord } {
  if (!isWasmPluginDefinition(base) || base.ref.kind !== 'named')
    throw new Error('A named Wasm definition is required')
  const name = stableWasmBindingId(scope, owner, base.ref.name, gateway)
  const displayName = `${scope} / ${owner} / ${base.ref.name}`
  return {
    id: { code: base.ref.code, kind: 'named', name },
    displayName,
    spec: {
      ...cloneRecord(base.spec),
      default_config_disable: false,
      default_config: cloneValue(config),
      plugin_config: cloneValue(config),
      binding_config_mode: 'schema',
      binding_scope: scope,
      ...(gateway.trim() ? { binding_gateway: gateway.trim() } : {}),
      binding_base_plugin: base.ref.name,
      binding_owner: owner,
      binding_display_name: displayName,
    },
  }
}

/**
 * 读取当前资源的独立实例；历史 ID 仅通过父资源的显式引用兼容，不作为新资源的回退候选。
 * @param base - 被引用的基础 Wasm 定义
 * @param scope - 绑定层级
 * @param owner - 当前资源的作用域名称
 * @param gateway - 当前资源所在网关
 * @param instances - 完整插件实例索引
 * @param reference - 正在编辑的父资源实际引用，创建时省略
 * @returns 已存在且身份匹配的实例，否则为 null
 * @throws {Error} ID 已被另一资源占用或目标网关缺失
 * @example resolveWasmBindingInstance(base, 'route', 'a-route', 'gateway-a', instances)
 */
export function resolveWasmBindingInstance(base: PluginInstance, scope: string, owner: string, gateway: string, instances: readonly PluginInstance[], reference?: PluginReference): PluginInstance | null {
  if (!gateway.trim() || base.ref.kind !== 'named')
    throw new Error('WASM_BINDING_GATEWAY_REQUIRED')
  const expected = reference ?? { code: base.ref.code, kind: 'named' as const, name: stableWasmBindingId(scope, owner, base.ref.name, gateway) }
  const existing = instances.find(item => pluginKey(item.ref) === pluginKey(expected)) ?? null
  if (existing && (existing.ref.code !== base.ref.code
    || existing.spec.binding_scope !== scope || existing.spec.binding_owner !== owner
    || existing.spec.binding_base_plugin !== base.ref.name
    || (existing.spec.binding_gateway !== undefined && existing.spec.binding_gateway !== gateway.trim()))) {
    throw new Error('WASM_BINDING_IDENTITY_CONFLICT')
  }
  if (reference && !existing)
    throw new Error('WASM_BINDING_SOURCE_MISSING')
  return existing
}

/**
 * 查找网关插件链中属于某定义的全部引用，兼容直接引用与独立绑定。
 * @returns 此定义在传入插件链上的引用项；不读取其他资源上的挂载
 * @example gatewayWasmBindings(base, gateway.plugins, instances).length > 0
 */
export function gatewayWasmBindings(base: PluginInstance, bindings: readonly unknown[], instances: readonly PluginInstance[]): unknown[] {
  if (base.ref.kind !== 'named')
    return []
  const baseName = base.ref.name
  return bindings.filter((value) => {
    const ref = bindingReferenceOf(value)
    if (!ref || ref.code !== base.ref.code)
      return false
    if (pluginKey(ref) === pluginKey(base.ref))
      return true
    const instance = instances.find(item => pluginKey(item.ref) === pluginKey(ref))
    return instance?.spec.binding_base_plugin === baseName && !!instance.spec.binding_scope
  })
}

/**
 * 规划网关启停：首次启用复制默认配置，已有引用幂等保留，停用仅移除网关关联。
 * @returns 待写网关与可选的新实例；调用方按版本依次写入，不自动重试
 * @throws {Error} 稳定 ID 被其他资源占用
 * @example const plan = planGatewayWasmBinding(base, gateway, instances, 'gateway-a', true)
 */
export function planGatewayWasmBinding(base: PluginInstance, gateway: JsonRecord, instances: readonly PluginInstance[], gatewayName: string, enable: boolean): { gateway: JsonRecord, plugin?: PluginConfig, changed: boolean } {
  const next = cloneRecord(gateway)
  const bindings = Array.isArray(next.plugins) ? next.plugins : []
  const related = gatewayWasmBindings(base, bindings, instances)
  if (!enable) {
    next.plugins = bindings.filter(item => !related.includes(item))
    return { gateway: next, changed: related.length > 0 }
  }
  if (related.length > 0)
    return { gateway: next, changed: false }
  const owner = `${gatewayName}-gateway`
  const existing = resolveWasmBindingInstance(base, 'gateway', owner, gatewayName, instances)
  if (existing) {
    next.plugins = [...bindings, createBinding(existing.ref, 0)]
    return { gateway: next, changed: true }
  }
  const plugin = createWasmBindingConfig(base, 'gateway', owner, cloneValue(base.spec.plugin_config ?? base.spec.default_config ?? {}), gatewayName)
  plugin.spec.binding_config_mode = 'default'
  next.plugins = [...bindings, createBinding(plugin.id, 0)]
  return { gateway: next, plugin, changed: true }
}

/** 同步模块来源时保留绑定自己的配置和身份元数据。 */
export function refreshWasmBindingSource(base: PluginInstance, binding: PluginInstance): PluginConfig {
  if (base.ref.kind !== 'named' || binding.ref.code !== base.ref.code || binding.spec.binding_base_plugin !== base.ref.name)
    throw new Error('Binding does not belong to the Wasm definition')
  const overrides = Object.fromEntries(Object.entries(binding.spec).filter(([key]) =>
    key === 'default_config_disable' || key === 'default_config' || key === 'plugin_config' || key.startsWith('binding_')))
  return {
    id: binding.ref,
    displayName: binding.displayName,
    spec: { ...cloneRecord(base.spec), ...cloneRecord(overrides) },
  }
}

/** 为复制或改名后的路由准备独立绑定，不执行任何写入。 */
export function planRouteWasmBindings(value: JsonRecord, instances: readonly PluginInstance[], gateway = ''): { route: JsonRecord, creates: PluginConfig[] } {
  const route = cloneRecord(value)
  const routeName = readString(route, 'route_name').trim()
  if (!routeName)
    throw new Error('WASM_BINDING_SOURCE_MISSING')
  const creates = new Map<string, PluginConfig>()

  function remap(target: JsonRecord, scope: string, owner: string) {
    if (!Array.isArray(target.plugins))
      return
    target.plugins = target.plugins.map((item: unknown) => {
      const record = asRecord(item)
      const ref = bindingReferenceOf(item)
      if (!record || !ref || !isWasmPluginCode(ref.code))
        return item
      const old = instances.find(instance => pluginKey(instance.ref) === pluginKey(ref))
      if (!old)
        throw new Error('WASM_BINDING_SOURCE_MISSING')
      const oldScope = readString(old.spec, 'binding_scope')
      if (!oldScope)
        return item
      if (oldScope === scope && readString(old.spec, 'binding_owner') === owner && (!gateway || old.spec.binding_gateway === gateway))
        return item
      const baseName = readString(old.spec, 'binding_base_plugin')
      const base = instances.find(instance => instance.ref.code === ref.code && instance.ref.kind === 'named' && instance.ref.name === baseName && isWasmPluginDefinition(instance))
      if (!base)
        throw new Error('WASM_BINDING_SOURCE_MISSING')
      const runtime = cloneValue(old.spec.plugin_config ?? old.spec.default_config ?? {})
      const proposed = createWasmBindingConfig(base, scope, owner, runtime, gateway)
      proposed.spec = {
        ...cloneRecord(proposed.spec),
        default_config_disable: old.spec.default_config_disable ?? false,
        default_config: cloneValue(old.spec.default_config ?? runtime),
        plugin_config: runtime,
        binding_config_mode: old.spec.binding_config_mode ?? 'default',
      }
      const key = pluginKey(proposed.id)
      const existing = instances.find(instance => pluginKey(instance.ref) === key)
      if (existing) {
        const fields = ['binding_gateway', 'binding_scope', 'binding_owner', 'binding_base_plugin', 'binding_config_mode', 'default_config_disable', 'default_config', 'plugin_config']
        const proposedSpec = cloneRecord(proposed.spec)
        if (fields.some(field => JSON.stringify(existing.spec[field]) !== JSON.stringify(proposedSpec[field])))
          throw new Error('WASM_BINDING_IDENTITY_CONFLICT')
      }
      else {
        const previous = creates.get(key)
        if (previous && JSON.stringify(previous.spec) !== JSON.stringify(proposed.spec))
          throw new Error('WASM_BINDING_IDENTITY_CONFLICT')
        creates.set(key, proposed)
      }
      return { ...record, ...proposed.id }
    })
  }

  remap(route, 'route', `${routeName}-route`)
  if (route.kind === 'MCPRoute') {
    if (Array.isArray(route.backends)) {
      route.backends.forEach((value, index) => {
        const backend = asRecord(value)
        if (backend)
          remap(backend, 'backend', `${routeName}-mcp-backend-${index + 1}`)
      })
    }
  }
  else if (Array.isArray(route.rules)) {
    route.rules.forEach((value, ruleIndex) => {
      const rule = asRecord(value)
      if (!rule)
        return
      remap(rule, 'rule', `${routeName}-rule-${ruleIndex + 1}`)
      if (Array.isArray(rule.backends)) {
        rule.backends.forEach((value, backendIndex) => {
          const backend = asRecord(value)
          if (backend)
            remap(backend, 'backend', `${routeName}-rule-${ruleIndex + 1}-backend-${backendIndex + 1}`)
        })
      }
    })
  }
  return { route, creates: [...creates.values()] }
}
