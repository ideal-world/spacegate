import { describe, expect, it } from 'vitest'
import { setLocale } from '../src/lib/paraglide/runtime.js'
import { haiPluginSchema } from '../src/lib/spacegate/hai-plugin-schema.js'
import { orderedSchemaProperties, resolveSchema, schemaPropertySections, schemaTitle } from '../src/lib/spacegate/schema.js'

// 模拟网关按字母序返回的真实字段与 nullable $ref；配置值与 Schema 均不得被修改。
const source = {
  type: 'object',
  properties: {
    allow_asset_self_lookup: { type: 'boolean', default: true },
    asset_lookup: { allOf: [{ $ref: '#/definitions/HubLookup' }] },
    hub_cache_ttl_secs: { type: 'integer', default: 60 },
    redis_pool: { anyOf: [{ $ref: '#/definitions/Pool' }, { type: 'null' }] },
    redis_url: { type: ['string', 'null'] },
  },
  definitions: {
    Pool: { type: 'object', properties: {
      create_timeout_ms: { type: 'integer', default: 1000 },
      max_size: { type: 'integer', default: 32 },
      recycle_timeout_ms: { type: 'integer' },
      wait_timeout_ms: { type: 'integer' },
    } },
    HubLookup: { type: 'object', properties: { method: { type: 'string' }, path: { type: 'string' }, url: { type: 'string' } } },
  },
}

describe('hAI plugin schema presentation', () => {
  it.each(['hai-auth', 'hai-asset', 'hai-quota', 'hai-dispatch'])('groups and localizes Redis URL, TTL and pool for %s without changing values', (code) => {
    setLocale('zh-CN', { reload: false })
    const before = JSON.stringify(source)
    const decorated = haiPluginSchema(code, source)
    const fields = orderedSchemaProperties(decorated)
    expect(fields.slice(0, 3).map(([key]) => key)).toEqual(['redis_url', 'hub_cache_ttl_secs', 'redis_pool'])
    const sections = schemaPropertySections(fields, decorated)
    expect(sections[0].title).toBe('Redis 连接与缓存')
    expect(sections[0].properties.map(([key]) => key)).toEqual(['redis_url', 'hub_cache_ttl_secs', 'redis_pool'])
    expect(schemaTitle(fields[0][1], 'redis_url', decorated)).toBe('Redis 地址（可选）')
    expect(schemaTitle(fields[1][1], 'hub_cache_ttl_secs', decorated)).toBe('回源缓存有效期 TTL（秒）')
    const pool = resolveSchema(fields[2][1], decorated)
    expect(orderedSchemaProperties(pool, decorated).map(([key]) => key)).toEqual(['max_size', 'wait_timeout_ms', 'create_timeout_ms', 'recycle_timeout_ms'])
    expect(JSON.stringify(source)).toBe(before)
    expect(resolveSchema(fields[1][1], decorated).default).toBe(60)
  })

  it('keeps unrelated plugin schemas unchanged', () => {
    expect(haiPluginSchema('other-plugin', source)).toBe(source)
  })

  it('retains custom Schema titles and unknown fields', () => {
    const decorated = haiPluginSchema('hai-auth', { properties: { future: { title: '自定义字段', type: 'string', default: 'keep' } } })
    const field = orderedSchemaProperties(decorated)[0][1]
    expect(schemaTitle(field, 'future', decorated)).toBe('自定义字段')
    expect(field.default).toBe('keep')
  })

  it('groups hai-model-entry into basic and advanced sections and orders lookup fields', () => {
    setLocale('zh-CN', { reload: false })
    const modelEntrySource = {
      type: 'object',
      properties: {
        catalog_lookup: { anyOf: [{ $ref: '#/definitions/HubLookupConfig' }, { type: 'null' }] },
        catalog_timeout_ms: { type: 'integer', default: 5000 },
        enabled: { type: 'boolean', default: false },
        max_buffered_body_bytes: { type: 'integer', default: 67108864 },
        max_catalog_models: { type: 'integer', default: 1000 },
        max_catalog_response_bytes: { type: 'integer', default: 4194304 },
        max_error_body_bytes: { type: 'integer', default: 65536 },
        max_receiving_requests: { type: 'integer', default: 16 },
        max_request_body_bytes: { type: 'integer', default: 16777216 },
        receive_timeout_ms: { type: 'integer', default: 15000 },
      },
      definitions: {
        HubLookupConfig: {
          type: 'object',
          properties: {
            method: { type: 'string' },
            path: { type: 'string' },
            url: { type: 'string' },
          },
        },
      },
    }
    const before = JSON.stringify(modelEntrySource)
    const decorated = haiPluginSchema('hai-model-entry', modelEntrySource)
    const fields = orderedSchemaProperties(decorated)
    expect(fields.slice(0, 2).map(([key]) => key)).toEqual(['enabled', 'catalog_lookup'])
    expect(schemaTitle(fields[0][1], 'enabled', decorated)).toBe('启用统一模型入口')
    expect(schemaTitle(fields[1][1], 'catalog_lookup', decorated)).toBe('授权模型目录回源')
    const basicSections = schemaPropertySections(fields.slice(0, 2), decorated)
    expect(basicSections[0].title).toBe('基础配置')
    const advancedKeys = fields.slice(2).map(([key]) => key)
    expect(advancedKeys).toEqual([
      'max_request_body_bytes',
      'max_buffered_body_bytes',
      'max_receiving_requests',
      'receive_timeout_ms',
      'catalog_timeout_ms',
      'max_catalog_models',
      'max_catalog_response_bytes',
      'max_error_body_bytes',
    ])
    for (const [, property] of fields.slice(2))
      expect((property['x-ui'] as Record<string, unknown> | undefined)?.advanced).toBe(true)
    const lookup = resolveSchema(fields[1][1], decorated)
    expect(orderedSchemaProperties(lookup, decorated).map(([key]) => key)).toEqual(['url', 'path', 'method'])
    expect(JSON.stringify(modelEntrySource)).toBe(before)
  })

  it('localizes hai-observe, hai-output-guard, hub-request-id and folds hai-dispatch reserved hosts', () => {
    setLocale('zh-CN', { reload: false })
    const observe = haiPluginSchema('hai-observe', {
      type: 'object',
      properties: { llm_metrics_enabled: { type: 'boolean', default: true } },
    })
    expect(schemaTitle(orderedSchemaProperties(observe)[0][1], 'llm_metrics_enabled', observe)).toBe('启用 LLM 指标上报')

    const guard = haiPluginSchema('hai-output-guard', {
      type: 'object',
      properties: {
        allowed_output_targets: { type: 'array', items: { type: 'string' } },
        model_error_keywords: { type: 'array', items: { type: 'string' } },
        output_guard_enabled: { type: 'boolean', default: true },
      },
    })
    const guardFields = orderedSchemaProperties(guard)
    expect(guardFields.map(([key]) => key)).toEqual(['output_guard_enabled', 'allowed_output_targets', 'model_error_keywords'])
    expect(schemaTitle(guardFields[0][1], 'output_guard_enabled', guard)).toBe('启用响应输出保护')

    const reqId = haiPluginSchema('hub-request-id', {
      type: 'object',
      properties: {
        skip_paths: { type: 'array', items: { type: 'string' } },
        header_name: { type: 'string', default: 'X-Request-Id' },
      },
    })
    const reqIdFields = orderedSchemaProperties(reqId)
    expect(reqIdFields.map(([key]) => key)).toEqual(['header_name', 'skip_paths'])
    expect(schemaTitle(reqIdFields[0][1], 'header_name', reqId)).toBe('请求追踪头字段名')

    const dispatch = haiPluginSchema('hai-dispatch', {
      type: 'object',
      properties: {
        gateway_hosts: { type: 'array', items: { type: 'string' } },
        skill_download_origin: { type: 'object' },
      },
    })
    const dispatchFields = new Map(orderedSchemaProperties(dispatch))
    expect((dispatchFields.get('gateway_hosts')?.['x-ui'] as Record<string, unknown> | undefined)?.advanced).toBe(true)
  })
})
