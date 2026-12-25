import type { NativeSchemaField } from './schema-form'
import { t } from './i18n'
import { buildNativeSchemaFields, validateNativeSchemaFields } from './schema-form'

export interface GatewayNativeField extends NativeSchemaField {
  visible: boolean
}

export interface GatewayPluginOption {
  label: string
  valueJson: string
}

export function gatewayWasmBindingOwner(gatewayName: string): string {
  return `${gatewayName.trim()}-gateway`
}

export function gatewayPluginOptions(items: unknown[]): GatewayPluginOption[] {
  return items.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      return []
    const value = item as Record<string, unknown>
    const id = value.id && typeof value.id === 'object' && !Array.isArray(value.id) ? value.id as Record<string, unknown> : value
    if (typeof id.code !== 'string' || !['named', 'anon', 'mono'].includes(String(id.kind)))
      return []
    const code = id.code.trim().toLowerCase()
    const spec = value.spec && typeof value.spec === 'object' && !Array.isArray(value.spec) ? value.spec as Record<string, unknown> : {}
    if (code === 'wasm' || code.startsWith('wasm.') || code.startsWith('wasm-') || spec.binding_scope)
      return []
    const optionId: Record<string, unknown> = { code: id.code, kind: id.kind }
    if (id.kind === 'named' && typeof id.name === 'string')
      optionId.name = id.name
    if (id.kind === 'anon' && typeof id.uid === 'string')
      optionId.uid = id.uid
    const name = String(id.name ?? id.uid ?? '')
    const display = typeof value.display_name === 'string' ? value.display_name : ''
    return [{ label: `${id.code}${name ? ` · ${name}` : ''}${display ? ` — ${display}` : ''}`, valueJson: JSON.stringify({ ...optionId, priority: 0 }) }]
  })
}

export function gatewayWasmDefinitionOptions(items: unknown[]): GatewayPluginOption[] {
  return items.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      return []
    const value = item as Record<string, unknown>
    const id = value.id && typeof value.id === 'object' && !Array.isArray(value.id) ? value.id as Record<string, unknown> : value
    const spec = value.spec && typeof value.spec === 'object' && !Array.isArray(value.spec) ? value.spec as Record<string, unknown> : {}
    const code = typeof id.code === 'string' ? id.code : ''
    const normalizedCode = code.trim().toLowerCase()
    const isWasm = normalizedCode === 'wasm' || normalizedCode.startsWith('wasm.') || normalizedCode.startsWith('wasm-')
    if (!isWasm || id.kind !== 'named' || typeof id.name !== 'string' || spec.binding_scope)
      return []
    return [{
      label: `${code} · ${id.name}${typeof value.display_name === 'string' && value.display_name ? ` — ${value.display_name}` : ''}`,
      valueJson: JSON.stringify({ code, kind: 'named', name: id.name }),
    }]
  })
}

const redisPoolKeys = new Set(['redis_pool_max_size', 'redis_pool_wait_timeout_ms', 'redis_pool_create_timeout_ms', 'redis_pool_recycle_timeout_ms'])

function gatewaySchema() {
  return {
    type: 'object',
    properties: {
      plugins: { type: 'array', title: t('gateway_plugins') },
      parameters: {
        type: 'object',
        properties: {
          redis_url: { type: 'string', title: t('gateway_redis_url') },
          redis_pool_max_size: { type: 'integer', title: t('gateway_redis_pool_max_size') },
          redis_pool_wait_timeout_ms: { type: 'integer', title: t('gateway_redis_wait_timeout') },
          redis_pool_create_timeout_ms: { type: 'integer', title: t('gateway_redis_create_timeout') },
          redis_pool_recycle_timeout_ms: { type: 'integer', title: t('gateway_redis_recycle_timeout') },
          log_level: { type: 'string', enum: ['trace', 'debug', 'info', 'warn', 'error'], title: t('gateway_log_level') },
          lang: { type: 'string', enum: ['zh-CN', 'en'], title: t('gateway_language') },
          enable_x_request_id: { type: 'boolean', title: t('gateway_x_request_id') },
          ignore_tls_verification: { type: 'boolean', title: t('gateway_ignore_tls') },
        },
      },
    },
  }
}

export function buildGatewayNativeForm(value: unknown): { value: Record<string, unknown>, fields: GatewayNativeField[] } {
  const form = buildNativeSchemaFields(gatewaySchema(), value)
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const sourceParameters = source.parameters && typeof source.parameters === 'object' && !Array.isArray(source.parameters)
    ? source.parameters as Record<string, unknown>
    : {}
  const parameters = form.value.parameters && typeof form.value.parameters === 'object' && !Array.isArray(form.value.parameters)
    ? form.value.parameters as Record<string, unknown>
    : {}
  for (const key of ['log_level', 'lang']) {
    const field = form.fields.find(item => item.path.join('.') === `parameters.${key}`)
    if (sourceParameters[key] === undefined) {
      delete parameters[key]
      if (field) {
        field.text = ''
        field.selectedIndex = 0
      }
    }
    else if (sourceParameters[key] === null && field) {
      field.text = ''
      field.selectedIndex = 0
    }
  }
  const redisEnabled = typeof parameters.redis_url === 'string' && parameters.redis_url.trim().length > 0
  return {
    value: form.value,
    fields: form.fields.map(field => ({
      ...field,
      visible: field.path[0] !== 'parameters' || !redisPoolKeys.has(field.path[1] ?? '') || redisEnabled,
    })),
  }
}


export function validateGatewayNativeFields(fields: GatewayNativeField[]): boolean {
  const visible = fields.filter(field => field.visible)
  if (!validateNativeSchemaFields(visible))
    return false
  return visible.every((field) => {
    if (field.path[0] === 'parameters') {
      if (redisPoolKeys.has(field.path[1] ?? '') && field.text.trim()) {
        const number = Number(field.text)
        if (!Number.isInteger(number) || number < 1)
          return false
      }
      if (field.path[1] === 'log_level' && field.text && !['trace', 'debug', 'info', 'warn', 'error'].includes(field.text))
        return false
      if (field.path[1] === 'lang' && field.text && !['zh-CN', 'en'].includes(field.text))
        return false
    }
    if (field.kind !== 'json' || field.path.length !== 1 || field.path[0] !== 'plugins' || !field.text.trim())
      return true
    try { return Array.isArray(JSON.parse(field.text)) }
    catch { return false }
  })
}
