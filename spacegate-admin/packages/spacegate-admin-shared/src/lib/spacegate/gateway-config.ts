import { asRecord } from './model.js'

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return asRecord(value) !== null
}

function optional(value: JsonRecord, key: string, check: (item: unknown) => boolean): boolean {
  return !(key in value) || value[key] === null || check(value[key])
}

function defaulted(value: JsonRecord, key: string, check: (item: unknown) => boolean): boolean {
  return !(key in value) || check(value[key])
}

function isNonNegativeInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isObservability(value: unknown): boolean {
  if (!isRecord(value)) {
    return false
  }
  if (!defaulted(value, 'enabled', item => typeof item === 'boolean')
    || !defaulted(value, 'service_name', item => typeof item === 'string')
    || !defaulted(value, 'otlp_endpoint', item => typeof item === 'string')
    || !defaulted(value, 'protocol', item => item === 'grpc' || item === 'http')) {
    return false
  }
  for (const [key, fields] of [
    ['traces', { enabled: (item: unknown) => typeof item === 'boolean', sample_ratio: (item: unknown) => typeof item === 'number' }],
    ['metrics', { enabled: (item: unknown) => typeof item === 'boolean', export_interval_ms: isNonNegativeInteger }],
    ['logs', { enabled: (item: unknown) => typeof item === 'boolean', level: (item: unknown) => typeof item === 'string' }],
  ] as const) {
    if (key in value) {
      const config = value[key]
      if (!isRecord(config) || Object.entries(fields).some(([field, check]) => !defaulted(config, field, check))) {
        return false
      }
    }
  }
  return true
}

function isListener(value: unknown): boolean {
  if (!isRecord(value)
    || !defaulted(value, 'name', item => typeof item === 'string')
    || !optional(value, 'ip', item => typeof item === 'string')
    || !defaulted(value, 'port', item => isNonNegativeInteger(item) && typeof item === 'number' && item <= 65535)
    || !optional(value, 'hostname', item => typeof item === 'string')) {
    return false
  }
  if (!('protocol' in value))
    return true
  const protocol = value.protocol
  if (!isRecord(protocol) || (protocol.type !== 'http' && protocol.type !== 'https'))
    return false
  if (protocol.type === 'http')
    return true
  const tls = protocol.tls
  return isRecord(tls)
    && tls.mode !== undefined && (tls.mode === 'Terminate' || tls.mode === 'Passthrough')
    && typeof tls.key === 'string'
    && typeof tls.cert === 'string'
    && optional(tls, 'http2', item => typeof item === 'boolean')
}

export function isPluginBinding(value: unknown): boolean {
  if (!isRecord(value) || typeof value.code !== 'string'
    || (value.kind !== 'named' && value.kind !== 'anon' && value.kind !== 'mono')
    || !defaulted(value, 'priority', item => typeof item === 'number' && Number.isInteger(item) && item >= -2147483648 && item <= 2147483647)) {
    return false
  }
  if (value.kind === 'named')
    return typeof value.name === 'string'
  if (value.kind === 'anon')
    return typeof value.uid === 'string'
  return true
}

/** 校验 Rust SgGateway 的已知字段类型，同时接受并保留未知扩展字段。 */
export function isGatewayResourceConfig(value: unknown): value is JsonRecord {
  if (!isRecord(value)
    || !defaulted(value, 'name', item => typeof item === 'string')
    || !defaulted(value, 'listeners', item => Array.isArray(item) && item.every(isListener))
    || !defaulted(value, 'plugins', item => Array.isArray(item) && item.every(isPluginBinding))) {
    return false
  }

  if ('parameters' in value) {
    const parameters = value.parameters
    if (!isRecord(parameters)
      || !optional(parameters, 'redis_url', item => typeof item === 'string')
      || !optional(parameters, 'redis_pool_max_size', isNonNegativeInteger)
      || !optional(parameters, 'redis_pool_wait_timeout_ms', isNonNegativeInteger)
      || !optional(parameters, 'redis_pool_create_timeout_ms', isNonNegativeInteger)
      || !optional(parameters, 'redis_pool_recycle_timeout_ms', isNonNegativeInteger)
      || !optional(parameters, 'log_level', item => typeof item === 'string')
      || !optional(parameters, 'lang', item => typeof item === 'string')
      || !optional(parameters, 'ignore_tls_verification', item => typeof item === 'boolean')
      || !optional(parameters, 'enable_x_request_id', item => typeof item === 'boolean')
      || !defaulted(parameters, 'observability', isObservability)) {
      return false
    }
  }
  return true
}
