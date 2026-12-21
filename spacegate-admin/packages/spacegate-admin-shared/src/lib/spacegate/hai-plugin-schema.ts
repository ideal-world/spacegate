import * as m from '../paraglide/messages.js'
import { asRecord, cloneValue } from './model.js'
import { quotaFieldLabel } from './quota-labels.js'
import { schemaUi } from './schema.js'

const SUPPORTED_HAI_PLUGINS = new Set([
  'hai-auth',
  'hai-asset',
  'hai-quota',
  'hai-dispatch',
  'hai-model-entry',
  'hai-observe',
  'hai-output-guard',
  'hub-request-id',
])

/**
 * 为 HAI 插件附加本地化展示信息与 `x-ui` 分组排序，不改写原 Schema、默认值或配置；未知字段原样保留。
 * @param code SpaceGate 插件代码，例如 `hai-model-entry`、`hai-auth`
 * @param schema 原始 JSON Schema 对象
 * @returns 附带展示元数据的新 Schema 副本；非 HAI 插件原样返回
 * @example haiPluginSchema('hai-model-entry', schema)
 */
export function haiPluginSchema(code: string, schema: unknown): unknown {
  if (!SUPPORTED_HAI_PLUGINS.has(code))
    return schema
  const result = cloneValue(schema)
  const labels: Record<string, string> = {
    hub_cache_ttl_secs: m.hai_f_hub_cache_ttl_secs(),
    redis_pool: m.hai_f_redis_pool(),
    trusted_proxy_cidrs: m.hai_f_trusted_proxy_cidrs(),
    api_key_lookup: m.hai_f_api_key_lookup(),
    asset_lookup: m.hai_f_asset_lookup(),
    skill_download_origin: m.hai_f_skill_download_origin(),
    skill_download_connections: m.hai_f_skill_download_connections(),
    gateway_hosts: m.hai_f_gateway_hosts(),
    url: m.hai_f_lookup_url(),
    path: m.hai_f_lookup_path(),
    method: m.hai_f_lookup_method(),
    catalog_lookup: m.hai_f_catalog_lookup(),
    max_request_body_bytes: m.hai_f_max_request_body_bytes(),
    max_buffered_body_bytes: m.hai_f_max_buffered_body_bytes(),
    max_receiving_requests: m.hai_f_max_receiving_requests(),
    receive_timeout_ms: m.hai_f_receive_timeout_ms(),
    catalog_timeout_ms: m.hai_f_catalog_timeout_ms(),
    max_catalog_models: m.hai_f_max_catalog_models(),
    max_catalog_response_bytes: m.hai_f_max_catalog_response_bytes(),
    max_error_body_bytes: m.hai_f_max_error_body_bytes(),
    llm_metrics_enabled: m.hai_f_llm_metrics_enabled(),
    output_guard_enabled: m.hai_f_output_guard_enabled(),
    allowed_output_targets: m.hai_f_allowed_output_targets(),
    model_error_keywords: m.hai_f_model_error_keywords(),
    header_name: m.hai_f_header_name(),
    skip_paths: m.hai_f_skip_paths(),
  }
  const pluginScopedLabels: Record<string, Record<string, string>> = {
    'hai-model-entry': {
      enabled: m.hai_f_model_entry_enabled(),
    },
  }
  function setFieldUi(properties: Record<string, unknown> | null, key: string, patch: Record<string, unknown>) {
    const field = asRecord(properties?.[key])
    if (field)
      field['x-ui'] = { ...schemaUi(field), ...patch }
  }
  function visit(value: unknown, isRoot: boolean) {
    const node = asRecord(value)
    if (!node)
      return
    const properties = asRecord(node.properties)
    if (properties) {
      for (const [key, propertyValue] of Object.entries(properties)) {
        const field = asRecord(propertyValue)
        if (!field)
          continue
        const existingTitle = typeof field.title === 'string' && field.title.trim() ? field.title : key
        const scopedTitle = isRoot ? pluginScopedLabels[code]?.[key] : undefined
        field.title = scopedTitle ?? labels[key] ?? quotaFieldLabel(key, existingTitle)
        visit(field, false)
      }
    }
    for (const name of ['$defs', 'definitions']) {
      for (const field of Object.values(asRecord(node[name]) ?? {}))
        visit(field, false)
    }
    for (const name of ['anyOf', 'allOf', 'oneOf']) {
      if (Array.isArray(node[name])) {
        for (const branch of node[name])
          visit(branch, false)
      }
    }
    visit(node.items, false)
    // 连接池内保持容量、等待、创建、回收的使用顺序。
    if (properties && ['max_size', 'wait_timeout_ms', 'create_timeout_ms', 'recycle_timeout_ms'].every(key => key in properties)) {
      for (const [order, key] of ['max_size', 'wait_timeout_ms', 'create_timeout_ms', 'recycle_timeout_ms'].entries())
        setFieldUi(properties, key, { order })
    }
    // Hub 回源配置统一按地址、路径、方法排序，避免按字母序将 method 排在最前。
    if (properties && ['url', 'path', 'method'].every(key => key in properties)) {
      for (const [order, key] of ['url', 'path', 'method'].entries())
        setFieldUi(properties, key, { order })
    }
  }
  visit(result, true)
  const properties = asRecord(asRecord(result)?.properties)
  for (const [index, key] of ['redis_url', 'hub_cache_ttl_secs', 'redis_pool'].entries())
    setFieldUi(properties, key, { order: -30 + index, section: 'redis', sectionTitle: m.hai_redis_section() })

  if (code === 'hai-model-entry') {
    for (const [order, key] of ['enabled', 'catalog_lookup'].entries())
      setFieldUi(properties, key, { order, section: 'basic', sectionTitle: m.hai_basic_section() })
    const advancedKeys = [
      'max_request_body_bytes',
      'max_buffered_body_bytes',
      'max_receiving_requests',
      'receive_timeout_ms',
      'catalog_timeout_ms',
      'max_catalog_models',
      'max_catalog_response_bytes',
      'max_error_body_bytes',
    ]
    for (const [index, key] of advancedKeys.entries())
      setFieldUi(properties, key, { order: 10 + index, advanced: true })
  }
  else if (code === 'hai-auth') {
    for (const [index, key] of ['api_key_lookup', 'trusted_proxy_cidrs'].entries())
      setFieldUi(properties, key, { order: 10 + index })
  }
  else if (code === 'hai-asset') {
    for (const [index, key] of ['asset_lookup', 'allow_asset_self_lookup'].entries())
      setFieldUi(properties, key, { order: 10 + index })
  }
  else if (code === 'hai-dispatch') {
    for (const [index, key] of ['skill_download_origin', 'skill_download_connections', 'allow_asset_self_lookup'].entries())
      setFieldUi(properties, key, { order: 10 + index })
    setFieldUi(properties, 'gateway_hosts', { order: 20, advanced: true })
  }
  else if (code === 'hai-output-guard') {
    for (const [order, key] of ['output_guard_enabled', 'allowed_output_targets', 'model_error_keywords'].entries())
      setFieldUi(properties, key, { order })
  }
  else if (code === 'hub-request-id') {
    for (const [order, key] of ['header_name', 'skip_paths'].entries())
      setFieldUi(properties, key, { order })
  }
  return result
}
