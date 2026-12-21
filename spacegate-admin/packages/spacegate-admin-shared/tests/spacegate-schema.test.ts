import { describe, expect, it } from 'vitest'
import { initSchemaDefaults, schemaKind, schemaProperties } from '../src/lib/spacegate/schema.js'

const root = {
  $defs: {
    Limits: {
      type: 'object',
      required: ['burst'],
      properties: {
        burst: { type: 'integer', default: 20 },
        cost: { type: 'number', default: 1 },
      },
    },
  },
  type: 'object',
  required: ['mode'],
  properties: {
    mode: { type: 'string', enum: ['queue', 'wait'], default: 'queue' },
    enabled: { type: 'boolean', default: true },
    limits: { $ref: '#/$defs/Limits' },
    tags: { type: 'array', items: { type: 'string' }, default: [] },
    variants: {
      oneOf: [
        { type: 'string', enum: ['a', 'b'] },
        { type: 'number', enum: [1, 2] },
      ],
    },
  },
}

describe('schema form helpers', () => {
  it('resolves local refs and flattens scalar oneOf enums', () => {
    expect(schemaKind({ $ref: '#/$defs/Limits' }, root)).toBe('object')
    expect(schemaProperties({ $ref: '#/$defs/Limits' }, root).map(([key]) => key)).toEqual(['burst', 'cost'])
    expect(schemaKind({ oneOf: [{ type: 'string', enum: ['a'] }, { type: 'string', enum: ['b'] }] }, root)).toBe('enum')
  })

  it('fills nested defaults without overwriting explicit values or unknown fields', () => {
    const existing = {
      mode: 'wait',
      enabled: false,
      limits: { cost: 0, custom: 'keep' },
      extra: { nested: [1, 2] },
      tags: ['x'],
    }
    const result = initSchemaDefaults(root, existing, root) as Record<string, unknown>
    expect(result.mode).toBe('wait')
    expect(result.enabled).toBe(false)
    expect(result.extra).toEqual({ nested: [1, 2] })
    expect(result.tags).toEqual(['x'])
    const limits = result.limits as Record<string, unknown>
    expect(limits.burst).toBe(20)
    expect(limits.cost).toBe(0)
    expect(limits.custom).toBe('keep')
  })

  it('keeps unknown array item fields while applying item defaults', () => {
    const schema = {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', default: 'item' },
          weight: { type: 'integer', default: 1 },
        },
      },
    }
    const result = initSchemaDefaults(schema, [{ weight: 0, custom: true }], schema)
    expect(result).toEqual([{ name: 'item', weight: 0, custom: true }])
  })
})

describe('required schema fields', () => {
  it('reports missing required fields inside objects and array items without rejecting zero or false', async () => {
    const { missingRequiredPaths } = await import('../src/lib/spacegate/schema.js')
    const schema = { type: 'object', required: ['name', 'enabled'], properties: { name: { type: 'string' }, enabled: { type: 'boolean' }, items: { type: 'array', items: { type: 'object', required: ['count'], properties: { count: { type: 'integer' } } } } } }
    expect(missingRequiredPaths(schema, { name: '', enabled: false, items: [{ count: 0 }, {}] })).toEqual(['name', 'items[1].count'])
  })
})

describe('schema UI metadata', () => {
  it('orders fields, hides marked fields, and groups advanced fields without changing schema values', async () => {
    const { orderedSchemaProperties, schemaUiAdvanced, schemaUiHidden, schemaUiReadonly, schemaUiSection } = await import('../src/lib/spacegate/schema.js')
    const schema = {
      type: 'object',
      properties: {
        advanced: { 'type': 'string', 'x-ui': { order: 30, section: 'advanced' } },
        hidden: { 'type': 'string', 'x-ui': { hidden: true } },
        readonly: { 'type': 'string', 'x-ui': { readonly: true } },
        enabled: { 'type': 'boolean', 'x-ui': { order: 1 } },
        endpoint: { 'type': 'string', 'x-ui': { order: 10, section: 'basic' } },
      },
    }
    expect(orderedSchemaProperties(schema, schema).map(([key]) => key)).toEqual(['enabled', 'endpoint', 'advanced', 'readonly'])
    const advanced = orderedSchemaProperties(schema, schema).filter(([, property]) => schemaUiAdvanced(property, schema) || schemaUiSection(property, schema) === 'advanced')
    expect(advanced.map(([key]) => key)).toEqual(['advanced'])
    expect(schemaUiHidden(schema.properties.hidden, schema)).toBe(true)
    expect(schemaUiReadonly(schema.properties.readonly, schema)).toBe(true)
  })

  it('keeps unknown metadata and falls back to schema order when no x-ui order exists', async () => {
    const { orderedSchemaProperties } = await import('../src/lib/spacegate/schema.js')
    const schema = { type: 'object', properties: { z: { type: 'string' }, a: { 'type': 'string', 'x-ui': { help: 'keep' } }, b: { 'type': 'string', 'x-ui': { order: 2 } } } }
    expect(orderedSchemaProperties(schema, schema).map(([key]) => key)).toEqual(['b', 'z', 'a'])
  })

  it('preserves sibling title, description and x-ui over referenced allOf definitions', async () => {
    const { resolveSchema, schemaDescription, schemaTitle, schemaUi, schemaUiHelp } = await import('../src/lib/spacegate/schema.js')
    const schema = {
      type: 'object',
      definitions: {
        HubLookupConfig: {
          'type': 'object',
          'title': 'Hub 回源端点配置',
          'description': '通用回源定义说明',
          'x-ui': { section: 'origin', help: '通用帮助' },
          'properties': { url: { type: 'string' } },
        },
      },
      properties: {
        catalog_lookup: {
          'title': '授权模型目录回源',
          'description': '模型目录专用说明',
          'x-ui': { order: 2, help: '仅在启用统一模型入口时必填' },
          'allOf': [{ $ref: '#/definitions/HubLookupConfig' }],
        },
      },
    }
    const resolved = resolveSchema(schema.properties.catalog_lookup, schema)
    expect(schemaTitle(resolved, 'catalog_lookup', schema)).toBe('授权模型目录回源')
    expect(schemaDescription(resolved, schema)).toBe('模型目录专用说明')
    expect(schemaUi(resolved, schema).order).toBe(2)
    expect(schemaUi(resolved, schema).section).toBe('origin')
    expect(schemaUiHelp(resolved, schema)).toBe('仅在启用统一模型入口时必填')
  })

  it('formats enum option labels from oneOf titles and const branches', async () => {
    const { enumOptions, schemaKind } = await import('../src/lib/spacegate/schema.js')
    const oneOfEnum = {
      oneOf: [
        { title: '报错并拦截', type: 'string', enum: ['error'] },
        { title: '跳过限流', const: 'skip' },
      ],
    }
    expect(schemaKind(oneOfEnum)).toBe('enum')
    expect(enumOptions(oneOfEnum)).toEqual([
      { value: 'error', label: '报错并拦截 (error)' },
      { value: 'skip', label: '跳过限流 (skip)' },
    ])
  })

  it('resolves localized x-title-i18n and formats field labels with raw keys', async () => {
    const { setLocale } = await import('../src/lib/paraglide/runtime.js')
    const { schemaDescription, schemaFieldKey, schemaFieldLabel, schemaTitle } = await import('../src/lib/spacegate/schema.js')
    setLocale('zh-CN', { reload: false })
    const field = {
      'type': 'boolean',
      'title': 'Enable Entry',
      'x-title-i18n': { 'zh-CN': '启用统一模型入口', 'en-US': 'Enable unified model entry' },
      'x-description-i18n': { 'zh-CN': '中文说明', 'en-US': 'English help' },
    }
    expect(schemaTitle(field, 'enabled')).toBe('启用统一模型入口')
    expect(schemaDescription(field)).toBe('中文说明')
    expect(schemaFieldKey('启用统一模型入口', 'enabled')).toBe('enabled')
    expect(schemaFieldLabel('启用统一模型入口', 'enabled')).toBe('启用统一模型入口 (enabled)')
    expect(schemaFieldKey('enabled', 'enabled')).toBe('')
    expect(schemaFieldLabel('enabled', 'enabled')).toBe('enabled')
  })
})
