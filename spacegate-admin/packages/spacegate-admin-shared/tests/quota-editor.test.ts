import { describe, expect, it } from 'vitest'
import { moveQuotaRule, quotaValue, removeQuotaPool, selectBodyMode, setQuotaValue, validateQuotaDraft } from '../src/lib/spacegate/quota-editor.js'

// 刻意使用不同于 Rust 常量的默认值，捕获前端硬编码默认值导致的漂移。
const schema = { type: 'object', properties: {
  queue: { default: { enabled: false, body_storage: { enabled: true, max_body_bytes: 900, offload_threshold_bytes: 90, offload_on_memory_pressure: true, s3: null } }, allOf: [{ $ref: '#/definitions/Queue' }] },
}, definitions: { Queue: { type: 'object', properties: {
  enabled: { type: 'boolean', default: false },
  body_storage: { type: 'object', properties: { enabled: { default: true }, max_body_bytes: { default: 900 }, offload_threshold_bytes: { default: 90 }, offload_on_memory_pressure: { default: true }, s3: { type: 'object', properties: { provider: { type: 'string', enum: ['s3', 'huawei_obs'], default: 's3' } }, default: null } } },
  runtime: { type: 'object', properties: { max_wait_ms: { default: 60000 } } },
  management: { type: 'object', properties: { request_retention_secs: { type: 'integer', default: 321, minimum: 1 } } },
  pools: { type: 'array', items: { type: 'object', properties: { max_waiters: { default: 123 }, max_wait_ms: { default: 30000 } } } },
} } } }
const valid = () => ({ extra: { keep: true }, queue: { enabled: true, namespace: 'gpu', body_storage: { enabled: false, max_body_bytes: 90, offload_on_memory_pressure: false }, pools: [{ id: 'shared', key_by: 'fixed', max_concurrent: 2, custom: 'keep' }], rules: [{ id: 'first', match: { asset_ids: ['asset-a'] }, action: 'queue', pool: 'shared' }] } })

describe('quota sparse configuration editing', () => {
  it('rejects invalid Redis pools before saving even when the queue is disabled', () => {
    expect(validateQuotaDraft({ redis_pool: { max_size: 0 } }, schema)).toContainEqual({ path: 'redis_pool.max_size', code: 'capacity' })
    expect(validateQuotaDraft({ redis_pool: { wait_timeout_ms: 86400001 } }, schema)).toContainEqual({ path: 'redis_pool.wait_timeout_ms', code: 'capacity' })
    expect(validateQuotaDraft({ redis_pool: { max_size: 256 }, queue: { enabled: false } }, schema)).toEqual([])
  })
  it('rejects revalidation timeouts that exceed the preparation lease', () => {
    const spec = setQuotaValue(valid(), ['queue', 'runtime'], { revalidate_timeout_ms: 60000, prepare_claim_ms: 3000 })
    expect(validateQuotaDraft(spec, schema)).toContainEqual({ path: 'queue.runtime.prepare_claim_ms / revalidate_timeout_ms', code: 'timing' })
  })
  it('allows an inline body limit smaller than the offload threshold, like Rust', () => {
    expect(validateQuotaDraft(setQuotaValue(valid(), ['queue', 'body_storage', 'max_body_bytes'], 45), schema)).toEqual([])
  })
  it('inherits request retention from schema and rejects invalid overrides', () => {
    const path = ['queue', 'management', 'request_retention_secs']
    expect(quotaValue(valid(), schema, path)).toBe(321)
    expect(validateQuotaDraft(setQuotaValue(valid(), path, 3600), schema)).toEqual([])
    for (const value of [0, -1, 1.5, 4294967296]) {
      expect(validateQuotaDraft(setQuotaValue(valid(), path, value), schema)).toContainEqual({ path: path.join('.'), code: 'capacity' })
      expect(validateQuotaDraft(setQuotaValue({ queue: { enabled: false } }, path, value), schema)).toContainEqual({ path: path.join('.'), code: 'capacity' })
    }
    const restored = setQuotaValue(setQuotaValue(valid(), path, 3600), path, undefined)
    expect(quotaValue(restored, schema, path)).toBe(321)
  })
  it('displays defaults through refs and array items without modifying the input', () => {
    const spec = valid()
    expect(quotaValue(spec, schema, ['queue', 'pools', 0, 'max_waiters'])).toBe(123)
    expect(quotaValue({}, schema, ['queue', 'body_storage', 'max_body_bytes'])).toBe(900)
    expect(spec.queue.pools[0]).not.toHaveProperty('max_waiters')
    expect(quotaValue({ queue: { enabled: false } }, schema, ['queue', 'enabled'])).toBe(false)
  })
  it('changes only the selected field and preserves unknown fields', () => {
    const spec = valid()
    const result = setQuotaValue(spec, ['queue', 'pools', 0, 'max_waiters'], 5)
    expect(result).toMatchObject({ extra: { keep: true }, queue: { pools: [{ max_waiters: 5, custom: 'keep' }] } })
    expect(result.queue).not.toHaveProperty('runtime')
    expect(spec.queue.pools[0]).not.toHaveProperty('max_waiters')
  })
  it('restores inheritance by removing only the explicit override', () => {
    const result = setQuotaValue({ queue: { runtime: { max_wait_ms: 5, future: true } } }, ['queue', 'runtime', 'max_wait_ms'], undefined)
    expect(result).toEqual({ queue: { runtime: { future: true } } })
    expect(quotaValue(result, schema, ['queue', 'runtime', 'max_wait_ms'])).toBe(60000)
  })
  it('creates inline mode from schema threshold with all required safety overrides', () => {
    expect(selectBodyMode({}, schema, 'inline')).toEqual({ queue: { body_storage: { enabled: false, max_body_bytes: 90, offload_on_memory_pressure: false } } })
  })
  it('preserves a smaller explicit inline limit and unknown storage configuration', () => {
    expect(validateQuotaDraft(selectBodyMode(valid(), schema, 'inline'), schema)).toEqual([])
    expect(selectBodyMode({ queue: { body_storage: { max_body_bytes: 30, future: true } } }, schema, 'inline')).toEqual({ queue: { body_storage: { enabled: false, max_body_bytes: 30, offload_on_memory_pressure: false, offload_threshold_bytes: 30, future: true } } })
  })
  it('requires S3 details instead of inventing a working S3 endpoint', () => {
    const draft = selectBodyMode(valid(), schema, 's3')
    expect(validateQuotaDraft(draft, schema).some(issue => issue.code === 's3')).toBe(true)
    expect(quotaValue(draft, schema, ['queue', 'body_storage', 's3'])).toBeNull()
  })
  it('moves rules without sorting by id or losing unknown data', () => {
    const draft = { queue: { rules: [{ id: 'z', future: true }, { id: 'a' }] } }
    expect(moveQuotaRule(draft, 1, -1)).toEqual({ queue: { rules: [{ id: 'a' }, { id: 'z', future: true }] } })
    expect(draft.queue.rules[0].id).toBe('z')
  })
  it('refuses to delete a pool referenced by a queue rule', () => {
    expect(removeQuotaPool(valid(), 0)).toBeNull()
    expect(removeQuotaPool({ queue: { pools: [{ id: 'free' }], rules: [] } }, 0)).toEqual({ queue: { pools: [], rules: [] } })
  })
})

describe('quota editor semantic validation', () => {
  it('accepts a valid sparse inline configuration', () => {
    expect(validateQuotaDraft(valid(), schema)).toEqual([])
  })
  it('detects implicit S3 without configuration when enabling queue', () => {
    const spec = valid()
    delete (spec.queue as Record<string, unknown>).body_storage
    expect(validateQuotaDraft(spec, schema)).toContainEqual({ path: 'queue.body_storage.s3', code: 's3' })
  })
  it('rejects dangling references and duplicate ids without modifying rules', () => {
    const spec = valid()
    spec.queue.rules[0].pool = 'missing'
    spec.queue.pools.push({ ...spec.queue.pools[0] })
    const issues = validateQuotaDraft(spec, schema)
    expect(issues.some(issue => issue.code === 'reference')).toBe(true)
    expect(issues.some(issue => issue.code === 'identifier')).toBe(true)
  })
  it('requires a bounded model allowlist only for model grouping', () => {
    const spec = valid()
    spec.queue.pools[0].key_by = 'request_model'
    expect(validateQuotaDraft(spec, schema).some(issue => issue.code === 'models')).toBe(true)
    const withList = setQuotaValue(spec, ['queue', 'pools', 0, 'allowed_values'], ['model-a'])
    expect(validateQuotaDraft(withList, schema)).toEqual([])
  })
  it('rejects a disabled S3 mode with unsafe body limits', () => {
    const spec = valid()
    spec.queue.body_storage.max_body_bytes = 91
    expect(validateQuotaDraft(spec, schema).some(issue => issue.code === 'inline')).toBe(true)
  })
  it('requires explicit management identity and namespace scopes when enabled', () => {
    const draft = setQuotaValue(valid(), ['queue', 'management'], { enabled: true })
    expect(validateQuotaDraft(draft, schema).map(issue => issue.path)).toContain('queue.management.operator_id')
    expect(validateQuotaDraft(draft, schema).map(issue => issue.path)).toContain('queue.management.scopes')
  })
  it('rejects management scopes for another namespace or missing pools', () => {
    const draft = setQuotaValue(valid(), ['queue', 'management'], { enabled: true, operator_id: 'operator', scopes: [{ namespace: 'other' }, { namespace: 'gpu', pools: ['missing'] }] })
    expect(validateQuotaDraft(draft, schema).map(issue => issue.path)).toContain('queue.management.scopes')
  })
  it('preserves explicit null and zero while inheriting missing fields', () => {
    expect(quotaValue({ queue: { body_storage: { s3: null, max_body_bytes: 0 } } }, schema, ['queue', 'body_storage', 's3'])).toBeNull()
    expect(quotaValue({ queue: { body_storage: { max_body_bytes: 0 } } }, schema, ['queue', 'body_storage', 'max_body_bytes'])).toBe(0)
  })
  it('leaves a wholly disabled empty queue valid', () => {
    expect(validateQuotaDraft({}, schema)).toEqual([])
  })
  it('validates Huawei OBS endpoint and DNS bucket constraints without requiring provider for legacy S3', () => {
    expect(validateQuotaDraft(valid(), schema)).toEqual([])
    const huawei = setQuotaValue(setQuotaValue(valid(), ['queue', 'body_storage', 'enabled'], true), ['queue', 'body_storage', 's3'], { provider: 'huawei_obs', endpoint: 'https://obs.example.com', region: 'cn-east-3', bucket: 'valid-bucket', prefix: 'quota' })
    expect(validateQuotaDraft(huawei, schema)).toEqual([])
    const invalid = setQuotaValue(huawei, ['queue', 'body_storage', 's3', 'endpoint'], 'https://obs.example.com/bucket')
    expect(validateQuotaDraft(invalid, schema).some(issue => issue.code === 'provider')).toBe(true)
  })
})
