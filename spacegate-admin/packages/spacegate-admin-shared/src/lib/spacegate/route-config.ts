import { isPluginBinding } from './gateway-config.js'
import { asRecord } from './model.js'

type JsonRecord = Record<string, unknown>
type Check = (value: unknown) => boolean

function isRecord(value: unknown): value is JsonRecord {
  return asRecord(value) !== null
}

function optional(value: JsonRecord, key: string, check: Check): boolean {
  return !(key in value) || value[key] === null || check(value[key])
}

function defaulted(value: JsonRecord, key: string, check: Check): boolean {
  return !(key in value) || check(value[key])
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every(isString)
}

function isArrayOf(value: unknown, check: Check): boolean {
  return Array.isArray(value) && value.every(check)
}

function isIntegerBetween(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function isPluginArray(value: unknown): boolean {
  return isArrayOf(value, isPluginBinding)
}

function isPathMatch(value: unknown): boolean {
  if (!isRecord(value)
    || (value.kind !== 'Exact' && value.kind !== 'Prefix' && value.kind !== 'RegExp')
    || !isString(value.value)) {
    return false
  }
  return optional(value, 'replace', isString)
}

function isHeaderMatch(value: unknown): boolean {
  if (!isRecord(value) || !isString(value.name))
    return false
  if (value.kind === 'exact')
    return isString(value.value) && optional(value, 'replace', isString)
  if (value.kind === 'reg_exp')
    return isString(value.re) && optional(value, 'replace', isString)
  return false
}

function isQueryMatch(value: unknown): boolean {
  if (!isRecord(value) || !isString(value.key))
    return false
  if (value.kind === 'exact')
    return isString(value.value)
  if (value.kind === 'regular')
    return isString(value.re)
  return false
}

function isRouteMatch(value: unknown): boolean {
  if (!isRecord(value))
    return false
  return optional(value, 'path', isPathMatch)
    && optional(value, 'header', item => isArrayOf(item, isHeaderMatch))
    && optional(value, 'query', item => isArrayOf(item, isQueryMatch))
    && optional(value, 'method', isStringArray)
}

function isBackendHost(value: unknown): boolean {
  if (!isRecord(value))
    return false
  if (value.kind === 'Host')
    return isString(value.host)
  if (value.kind === 'File')
    return isString(value.path)
  if (value.kind === 'K8sService')
    return isString(value.name) && optional(value, 'namespace', isString) && optional(value, 'ns', isString)
  return false
}

function isBackend(value: unknown): boolean {
  if (!isRecord(value)
    || !defaulted(value, 'plugins', isPluginArray)
    || !optional(value, 'port', item => isIntegerBetween(item, 0, 65535))
    || !optional(value, 'timeout_ms', item => isIntegerBetween(item, 0, 0xFFFFFFFF))
    || !optional(value, 'timeout_mode', item => item === 'request' || item === 'disabled')
    || !optional(value, 'protocol', item => item === 'http' || item === 'https')
    || !optional(value, 'downgrade_http2', item => typeof item === 'boolean')
    || !optional(value, 'weight', item => isIntegerBetween(item, 0, 65535))) {
    return false
  }
  return defaulted(value, 'host', isBackendHost)
}

function isHttpRule(value: unknown): boolean {
  return isRecord(value)
    && defaulted(value, 'matches', item => item === null || isArrayOf(item, isRouteMatch))
    && defaulted(value, 'plugins', isPluginArray)
    && defaulted(value, 'backends', item => isArrayOf(item, isBackend))
    && optional(value, 'timeout_ms', item => isIntegerBetween(item, 0, 0xFFFFFFFF))
    && optional(value, 'timeout_mode', item => item === 'request' || item === 'disabled')
    && optional(value, 'balance_policy', item => item === 'random' || item === 'ip_hash' || item === 'mcp_session')
}

function isMcpRoute(value: JsonRecord): boolean {
  return isString(value.route_name)
    && isString(value.path)
    && defaulted(value, 'kind', item => item === 'MCPRoute')
    && defaulted(value, 'hostnames', item => item === null || isStringArray(item))
    && defaulted(value, 'transport', item => item === 'streamable_http' || item === 'legacy_sse')
    && optional(value, 'legacy_sse', item => isRecord(item) && isString(item.sse_path) && isString(item.message_path))
    && isArrayOf(value.backends, isBackend)
    && defaulted(value, 'plugins', isPluginArray)
    && defaulted(value, 'timeout_mode', item => item === 'request' || item === 'disabled')
    && defaulted(value, 'session_affinity', item => item === 'mcp_session' || item === 'none')
}

/** 校验 Rust SgRoute 两种形式的已知结构，同时接受并保留未知扩展字段。 */
export function isRouteResourceConfig(value: unknown): value is JsonRecord {
  if (!isRecord(value) || !isString(value.route_name))
    return false
  const mcpShape = value.kind === 'MCPRoute'
    || 'path' in value
    || 'transport' in value
    || 'legacy_sse' in value
    || 'session_affinity' in value
  if (mcpShape)
    return isMcpRoute(value)

  return defaulted(value, 'hostnames', item => item === null || isStringArray(item))
    && defaulted(value, 'plugins', isPluginArray)
    && defaulted(value, 'rules', item => Array.isArray(item) && item.length > 0 && item.every(isHttpRule))
    && defaulted(value, 'priority', item => isIntegerBetween(item, -32768, 32767))
}
