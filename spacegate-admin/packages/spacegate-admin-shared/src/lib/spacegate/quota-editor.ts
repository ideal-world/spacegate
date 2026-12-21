import type { JsonRecord } from './model.js'
import { asRecord, cloneRecord, cloneValue } from './model.js'
import { resolveSchema } from './schema.js'

/** 配置字段路径；数组下标保持原始顺序。@example ['queue', 'pools', 0, 'id'] */
export type QuotaPath = Array<string | number>
/** 供 UI 本地化的语义错误，不包含配置值。@example { path: 'queue.namespace', code: 'identifier' } */
export interface QuotaIssue { path: string, code: 'identifier' | 'capacity' | 'reference' | 'models' | 's3' | 'inline' | 'provider' | 'required' | 'timing' }

/** 读取字段 Schema，始终使用插件根解析引用。@example quotaSchema(root, ['queue', 'runtime']) */
export function quotaSchema(schema: unknown, path: QuotaPath): JsonRecord {
  let current = resolveSchema(schema, schema)
  for (const key of path) {
    current = resolveSchema(typeof key === 'number' ? current.items : asRecord(current.properties)?.[key], schema)
  }
  return current
}

/** 读取显式值，缺失时仅展示 Schema 默认值，不改写草稿。@example quotaValue({}, schema, ['queue', 'enabled']) */
export function quotaValue(spec: unknown, schema: unknown, path: QuotaPath): unknown {
  let current: unknown = spec
  let field = resolveSchema(schema, schema)
  for (const key of path) {
    if (current === undefined)
      current = field.default
    current = Array.isArray(current) && typeof key === 'number' ? current[key] : asRecord(current)?.[key]
    field = resolveSchema(typeof key === 'number' ? field.items : asRecord(field.properties)?.[key], schema)
  }
  return current === undefined ? cloneValue(field.default) : current
}

/** 仅更新指定字段，undefined 表示恢复继承；保留其他显式值和未知字段。@example setQuotaValue(spec, ['queue', 'enabled'], true) */
export function setQuotaValue(spec: unknown, path: QuotaPath, value: unknown): JsonRecord {
  const result = cloneRecord(spec)
  function update(current: JsonRecord | unknown[], depth: number) {
    const key = path[depth]
    if (key === undefined)
      return
    const record = current as Record<string | number, unknown>
    if (depth === path.length - 1) {
      if (value === undefined)
        delete record[key]
      else
        record[key] = cloneValue(value)
      return
    }
    if (!asRecord(record[key]) && !Array.isArray(record[key])) {
      if (value === undefined)
        return
      record[key] = typeof path[depth + 1] === 'number' ? [] : {}
    }
    update(record[key] as JsonRecord | unknown[], depth + 1)
  }
  update(result, 0)
  return result
}

/** 显式选择存储模式；内存上限取当前上限和 Schema 阈值较小者，S3 不伪造部署信息。@example selectBodyMode(spec, schema, 'inline') */
export function selectBodyMode(spec: unknown, schema: unknown, mode: 'inline' | 's3'): JsonRecord {
  let result = setQuotaValue(spec, ['queue', 'body_storage', 'enabled'], mode === 's3')
  if (mode === 'inline') {
    const threshold = quotaValue(spec, schema, ['queue', 'body_storage', 'offload_threshold_bytes'])
    const limit = quotaValue(spec, schema, ['queue', 'body_storage', 'max_body_bytes'])
    if (typeof threshold === 'number' && threshold > 0) {
      const inlineLimit = typeof limit === 'number' && limit > 0 ? Math.min(limit, threshold) : threshold
      result = setQuotaValue(result, ['queue', 'body_storage', 'max_body_bytes'], inlineLimit)
      if (inlineLimit < threshold)
        result = setQuotaValue(result, ['queue', 'body_storage', 'offload_threshold_bytes'], inlineLimit)
    }
    result = setQuotaValue(result, ['queue', 'body_storage', 'offload_on_memory_pressure'], false)
  }
  return result
}

/** 移动规则保留 first-match 顺序和全部内容。@example moveQuotaRule(spec, 1, -1) */
export function moveQuotaRule(spec: unknown, index: number, direction: number): JsonRecord {
  const rules = asRecord(spec)?.queue
  const list = asRecord(rules)?.rules
  if (!Array.isArray(list) || index < 0 || index >= list.length || index + direction < 0 || index + direction >= list.length)
    return cloneRecord(spec)
  const moved = [...list]
  const [item] = moved.splice(index, 1)
  moved.splice(index + direction, 0, item)
  return setQuotaValue(spec, ['queue', 'rules'], moved)
}

/** 被规则引用的池不能删除，返回 null 供界面解释。@example removeQuotaPool(spec, 0) */
export function removeQuotaPool(spec: unknown, index: number): JsonRecord | null {
  const queue = asRecord(asRecord(spec)?.queue)
  const pools = Array.isArray(queue?.pools) ? queue.pools : []
  const rules = Array.isArray(queue?.rules) ? queue.rules : []
  const id = asRecord(pools[index])?.id
  if (rules.some(rule => asRecord(rule)?.pool === id && asRecord(rule)?.action === 'queue'))
    return null
  return setQuotaValue(spec, ['queue', 'pools'], pools.filter((_, i) => i !== index))
}

/** 保存前检查 UI 涉及的关键联动；Rust 加载校验仍为权威。@example validateQuotaDraft(spec, schema) */
export function validateQuotaDraft(spec: unknown, schema: unknown): QuotaIssue[] {
  const read = (path: QuotaPath) => quotaValue(spec, schema, path)
  const queue = asRecord(asRecord(spec)?.queue)
  const pools = Array.isArray(queue?.pools) ? queue.pools : []
  const rules = Array.isArray(queue?.rules) ? queue.rules : []
  const enabled = read(['queue', 'enabled']) === true
  const issues: QuotaIssue[] = []
  const add = (path: string, code: QuotaIssue['code']) => issues.push({ path, code })
  const identifier = (value: unknown) => typeof value === 'string' && /^[\w.-]{1,128}$/.test(value)
  const positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
  const retention = read(['queue', 'management', 'request_retention_secs'])
  if (retention !== undefined && (!positive(retention) || Number(retention) > 4294967295))
    add('queue.management.request_retention_secs', 'capacity')
  const redisPool = asRecord(asRecord(spec)?.redis_pool)
  if (redisPool) {
    for (const [key, value] of Object.entries(redisPool)) {
      if (['max_size', 'wait_timeout_ms', 'create_timeout_ms', 'recycle_timeout_ms'].includes(key)
        && (!positive(value) || (key !== 'max_size' && Number(value) > 86400000))) {
        add(`redis_pool.${key}`, 'capacity')
      }
    }
  }
  const prepare = read(['queue', 'runtime', 'prepare_claim_ms'])
  const revalidate = read(['queue', 'runtime', 'revalidate_timeout_ms'])
  if (typeof prepare === 'number' && typeof revalidate === 'number' && prepare <= revalidate)
    add('queue.runtime.prepare_claim_ms / revalidate_timeout_ms', 'timing')
  if (!enabled && !pools.length && !rules.length)
    return issues
  if (!identifier(queue?.namespace))
    add('queue.namespace', 'identifier')
  if (enabled && (!pools.length || !rules.length))
    add('queue.pools / queue.rules', 'required')
  const ids = new Set<string>()
  pools.forEach((value, index) => {
    const pool = asRecord(value) ?? {}
    const path: QuotaPath = ['queue', 'pools', index]
    if (!identifier(pool.id) || ids.has(String(pool.id)))
      add(`queue.pools[${index}].id`, 'identifier')
    ids.add(String(pool.id))
    if (!positive(pool.max_concurrent) || (pool.qps_limit != null && !positive(pool.qps_limit)))
      add(`queue.pools[${index}].max_concurrent / qps_limit`, 'capacity')
    if (!['fixed', 'asset_id', 'asset_type', 'request_model', 'effective_model'].includes(String(pool.key_by)))
      add(`queue.pools[${index}].key_by`, 'required')
    for (const key of ['max_waiters', 'max_wait_ms']) {
      const value = read([...path, key])
      if (value !== undefined && (!positive(value) || (key === 'max_wait_ms' && Number(value) > 86400000)))
        add(`queue.pools[${index}].${key}`, 'capacity')
    }
    if (['request_model', 'effective_model'].includes(String(pool.key_by)) && (!Array.isArray(pool.allowed_values) || pool.allowed_values.length === 0))
      add(`queue.pools[${index}].allowed_values`, 'models')
    if (!['request_model', 'effective_model'].includes(String(pool.key_by)) && ((Array.isArray(pool.allowed_values) && pool.allowed_values.length) || Object.keys(asRecord(pool.model_aliases) ?? {}).length))
      add(`queue.pools[${index}].allowed_values / model_aliases`, 'models')
  })
  const ruleIds = new Set<string>()
  rules.forEach((value, index) => {
    const rule = asRecord(value) ?? {}
    if (!identifier(rule.id) || ruleIds.has(String(rule.id)))
      add(`queue.rules[${index}].id`, 'identifier')
    ruleIds.add(String(rule.id))
    if (!asRecord(rule.match) || !['queue', 'bypass'].includes(String(rule.action)))
      add(`queue.rules[${index}]`, 'required')
    if ((rule.action === 'queue' && !ids.has(String(rule.pool))) || (rule.action === 'bypass' && rule.pool != null))
      add(`queue.rules[${index}].pool`, 'reference')
  })
  if (enabled) {
    const bodyPath = ['queue', 'body_storage']
    const limit = read([...bodyPath, 'max_body_bytes'])
    const threshold = read([...bodyPath, 'offload_threshold_bytes'])
    if (read([...bodyPath, 'enabled']) === false) {
      if (!positive(limit) || !positive(threshold) || Number(limit) > Number(threshold) || read([...bodyPath, 'offload_on_memory_pressure']) !== false)
        add('queue.body_storage', 'inline')
    }
    else {
      const s3 = asRecord(read([...bodyPath, 's3']))
      if (!s3 || ['endpoint', 'region', 'bucket', 'prefix'].some(key => typeof s3[key] !== 'string' || !String(s3[key]).trim()))
        add('queue.body_storage.s3', 's3')
      const provider = read([...bodyPath, 's3', 'provider']) ?? 's3'
      if (provider !== 's3' && provider !== 'huawei_obs')
        add('queue.body_storage.s3.provider', 'provider')
      if (provider === 'huawei_obs' && s3) {
        const endpoint = typeof s3.endpoint === 'string' ? s3.endpoint : ''
        try {
          const parsed = new URL(endpoint)
          if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname !== '' && parsed.pathname !== '/'))
            add('queue.body_storage.s3.endpoint', 'provider')
        }
        catch {
          add('queue.body_storage.s3.endpoint', 'provider')
        }
        const bucket = typeof s3.bucket === 'string' ? s3.bucket : ''
        if (bucket.length < 3 || bucket.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(bucket))
          add('queue.body_storage.s3.bucket', 'provider')
      }
    }
  }
  if (read(['queue', 'management', 'enabled']) === true) {
    const management = asRecord(queue?.management) ?? {}
    if (!identifier(management.operator_id))
      add('queue.management.operator_id', 'identifier')
    const scopes = management.scopes
    if (!Array.isArray(scopes) || scopes.length === 0 || scopes.some((value) => {
      const scope = asRecord(value)
      return !scope || scope.namespace !== queue?.namespace || (scope.pools != null && (!Array.isArray(scope.pools) || !scope.pools.length || scope.pools.some(id => !ids.has(String(id)))))
    })) {
      add('queue.management.scopes', 'reference')
    }
  }
  return issues
}
