import type { PluginInstanceId } from 'spacegate-admin-contract'
import { isRecord } from './api'
import { createMiniWasmBinding } from './wasm-route-copy'

export interface WasmPluginCard {
  id: PluginInstanceId
  idJson: string
  rowIndex: number
  title: string
  sortTitle: string
  description: string
  priority: number
  enabled: boolean
}

export function isWasmPluginCode(code: string): boolean {
  const normalized = code.toLowerCase()
  return normalized === 'wasm' || normalized.startsWith('wasm.') || normalized.startsWith('wasm-')
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function parseObject(value: string): Record<string, unknown> {
  try {
    return record(JSON.parse(value) as unknown)
  }
  catch {
    return {}
  }
}

function pluginRef(value: unknown): PluginInstanceId | null {
  const source = record(value)
  if (typeof source.code !== 'string' || !source.code)
    return null
  if (source.kind === 'mono')
    return { code: source.code, kind: 'mono' }
  if (source.kind === 'anon')
    return typeof source.uid === 'string' ? { code: source.code, kind: 'anon', uid: source.uid } : null
  return typeof source.name === 'string' ? { code: source.code, kind: 'named', name: source.name } : null
}

function key(value: PluginInstanceId): string {
  return value.kind === 'named'
    ? `${value.code}\u0000named\u0000${value.name}\u0000`
    : value.kind === 'anon'
      ? `${value.code}\u0000anon\u0000\u0000${value.uid}`
      : `${value.code}\u0000mono\u0000\u0000`
}

export function buildWasmPluginCards(
  rows: Array<{ code: string, kind: string, name: string, idJson: string, displayName: string, specJson: string }>,
  gateway: unknown,
  fallbackDescription: string,
  _gatewayName?: string,
): WasmPluginCard[] {
  const gatewayPlugins = Array.isArray(record(gateway).plugins) ? record(gateway).plugins as unknown[] : []
  const instances = rows.map(row => ({ id: parseObject(row.idJson), spec: parseObject(row.specJson) }))
  return rows.flatMap((row, rowIndex): WasmPluginCard[] => {
    const spec = parseObject(row.specJson)
    const id = pluginRef(parseObject(row.idJson))
    if (!id || row.kind !== 'named' || !isWasmPluginCode(row.code) || spec.binding_scope !== undefined)
      return []
    const title = row.displayName.trim()
      || (typeof spec.display_name === 'string' && spec.display_name.trim())
      || (typeof spec.plugin_name === 'string' && spec.plugin_name.trim())
      || row.name
      || 'wasm'
    const sortTitle = (typeof spec.display_name === 'string' && spec.display_name.trim())
      || (typeof spec.title === 'string' && spec.title.trim())
      || (typeof spec.plugin_name === 'string' && spec.plugin_name.trim())
      || row.name
      || row.code
    const description = (typeof spec.description === 'string' && spec.description.trim())
      || (typeof spec.url === 'string' && spec.url.trim())
      || fallbackDescription
    return [{
      id,
      idJson: JSON.stringify(id),
      rowIndex,
      title,
      sortTitle,
      description,
      priority: typeof spec.priority === 'number' && Number.isFinite(spec.priority) ? spec.priority : 0,
      enabled: associatedGatewayRefs(gatewayPlugins, id, instances).size > 0,
    }]
  }).sort((left, right) => right.priority - left.priority || left.sortTitle.localeCompare(right.sortTitle, undefined, { numeric: true, sensitivity: 'base' }))
}

export function filterWasmPluginCards(cards: WasmPluginCard[], query: string): WasmPluginCard[] {
  const normalized = query.trim().toLocaleLowerCase()
  if (!normalized)
    return cards
  return cards.filter(card => card.title.toLocaleLowerCase().includes(normalized)
    || card.description.toLocaleLowerCase().includes(normalized))
}

/** Match the legacy gateway toggle semantics while retaining the rest of the resource config. */
export function setWasmPluginEnabled<T extends Record<string, unknown>>(gateway: T, ref: PluginInstanceId, enabled: boolean): T & { plugins: Array<Record<string, unknown>> } {
  const current = (Array.isArray(gateway.plugins) ? gateway.plugins : []).map((item) => {
    const source = record(item)
    const priority = source.priority
    return { ...source, priority: typeof priority === 'number' && Number.isFinite(priority) ? priority : 0 }
  })
  const withoutRef = current.filter((item) => {
    const existing = pluginRef(item)
    return !existing || key(existing) !== key(ref)
  })
  return {
    ...gateway,
    plugins: enabled ? [...withoutRef, { ...ref, priority: 0 }] : withoutRef,
  }
}

function instanceRef(value: unknown): PluginInstanceId | null {
  const source = record(value)
  return pluginRef(isRecord(source.id) ? source.id : source)
}

function associatedGatewayRefs(refs: unknown[], base: PluginInstanceId, instances: unknown[]): Set<string> {
  return new Set(refs.flatMap((value) => {
    const ref = pluginRef(value)
    if (!ref)
      return []
    if (key(ref) === key(base))
      return [key(ref)]
    const instance = instances.find((item) => {
      const id = instanceRef(item)
      return id && key(id) === key(ref)
    })
    const spec = record(record(instance).spec)
    return base.kind === 'named' && ref.code === base.code && typeof spec.binding_scope === 'string' && !!spec.binding_scope
      && spec.binding_base_plugin === base.name
      ? [key(ref)]
      : []
  }))
}

/** Plan a gateway reference and an optional isolated instance; callers write each at its returned version. */
export function planMiniGatewayWasmBinding(baseValue: unknown, gateway: Record<string, unknown>, instances: unknown[], gatewayName: string, enabled: boolean): { gateway: Record<string, unknown>, create?: ReturnType<typeof createMiniWasmBinding> } {
  const base = record(baseValue)
  const id = instanceRef(base)
  if (!id || id.kind !== 'named' || !gatewayName.trim())
    throw new Error('WASM_BINDING_SOURCE_MISSING')
  const refs = Array.isArray(gateway.plugins) ? gateway.plugins : []
  const associated = associatedGatewayRefs(refs, id, instances)
  if (enabled && associated.size)
    return { gateway }
  if (!enabled) {
    const plugins = refs.filter((value) => {
      const ref = pluginRef(value)
      return !ref || !associated.has(key(ref))
    })
    return { gateway: { ...gateway, plugins } }
  }
  const spec = record(base.spec)
  const owner = `${gatewayName.trim()}-gateway`
  const proposed = createMiniWasmBinding(base, 'gateway', owner, spec.plugin_config ?? spec.default_config ?? {}, gatewayName)
  proposed.spec = { ...record(proposed.spec), binding_config_mode: 'default' }
  const existing = instances.find((value) => {
    const ref = instanceRef(value)
    return ref && key(ref) === key(proposed.id)
  })
  if (existing) {
    const current = record(record(existing).spec)
    if (current.binding_scope !== 'gateway' || current.binding_owner !== owner || current.binding_base_plugin !== id.name || current.binding_gateway !== gatewayName.trim())
      throw new Error('WASM_BINDING_IDENTITY_CONFLICT')
  }
  return {
    gateway: { ...gateway, plugins: [...refs, { ...proposed.id, priority: 0 }] },
    ...(existing ? {} : { create: proposed }),
  }
}
