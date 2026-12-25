import { expect, it } from 'vitest'
import { setLocale } from '../miniprogram/lib/i18n'
import { addNativeSchemaArrayItem, buildNativeSchemaExample, buildNativeSchemaFields, removeNativeSchemaArrayItem, updateNativeSchemaField, validateNativeSchemaFields } from '../miniprogram/lib/schema-form'

it('uses legacy localized schema titles and descriptions for native fields', () => {
  const schema = {
    type: 'object',
    properties: {
      endpoint_url: {
        'type': 'string',
        'title': 'Endpoint',
        'description': 'Service URL',
        'x-title-i18n': { 'zh-CN': '服务地址', 'en': 'Endpoint URL' },
        'x-description-i18n': { 'zh-CN': '上游服务地址', 'en': 'URL of the upstream service' },
      },
    },
  }

  setLocale('zh-CN')
  expect(buildNativeSchemaFields(schema, {}).fields[0]).toMatchObject({ label: '服务地址', description: '上游服务地址' })
  setLocale('en-US')
  expect(buildNativeSchemaFields(schema, {}).fields[0]).toMatchObject({ label: 'Endpoint URL', description: 'URL of the upstream service' })
  setLocale('zh-CN')
})

it('generates plugin JSON examples from explicit examples and recursively inferred schema values', () => {
  expect(buildNativeSchemaExample({
    type: 'object',
    properties: {
      mode: { type: 'string', default: 'safe' },
      token: { type: 'string', example: 'example-token' },
      count: { type: 'integer' },
      enabled: { type: 'boolean' },
      tags: { type: 'array', items: { type: 'string', examples: ['sample'] } },
      nested: { type: 'object', properties: { url: { type: 'string' } } },
    },
  })).toEqual({ mode: 'safe', token: 'example-token', count: 0, enabled: false, tags: ['sample'], nested: { url: '' } })
})

it('builds native fields for nested scalar and enum properties, applies defaults, and keeps unknown values', () => {
  const schema = {
    type: 'object',
    required: ['service', 'enabled'],
    properties: {
      service: { type: 'string', title: 'Service' },
      retries: { type: 'integer', default: 3 },
      enabled: { type: 'boolean' },
      mode: { enum: ['fast', 'safe'] },
      limits: { type: 'object', properties: { timeout: { type: 'number', title: 'Timeout' } } },
      endpoints: { type: 'array', items: { type: 'string' } },
    },
  }
  const initial = { service: 'origin-a', mode: 'safe', limits: { timeout: 2, untouched: true }, endpoints: ['/v1'], unknown: 7 }
  const form = buildNativeSchemaFields(schema, initial)
  expect(form.value).toMatchObject({ retries: 3, enabled: false, unknown: 7 })
  expect(form.fields.map(field => [field.path.join('.'), field.kind])).toEqual([
    ['service', 'string'],
    ['retries', 'integer'],
    ['enabled', 'boolean'],
    ['mode', 'enum'],
    ['limits.timeout', 'number'],
    ['endpoints', 'array'],
    ['endpoints.0', 'string'],
  ])
  const service = form.fields.find(field => field.path.join('.') === 'service')!
  const timeout = form.fields.find(field => field.path.join('.') === 'limits.timeout')!
  const next = updateNativeSchemaField(updateNativeSchemaField(form.value, service, 'origin-b'), timeout, '2500')
  expect(next).toMatchObject({ service: 'origin-b', retries: 3, limits: { timeout: 2500, untouched: true }, endpoints: ['/v1'], unknown: 7 })
})

it('renders editable array items, initializes defaults for new object items, and removes items by index', () => {
  const schema = { type: 'object', properties: { servers: { type: 'array', items: { type: 'object', required: ['host'], properties: { host: { type: 'string' }, port: { type: 'integer', default: 8080 } } } } } }
  const original = { servers: [{ host: 'one.example' }, { host: 'two.example', port: 9000 }] }
  const form = buildNativeSchemaFields(schema, original)
  expect(form.fields.find(field => field.path.join('.') === 'servers')?.items).toEqual([0, 1])
  expect(form.fields).toContainEqual(expect.objectContaining({ path: ['servers', '0', 'host'], kind: 'string', label: 'Servers[1] · Host', required: true }))
  const host = form.fields.find(field => field.path.join('.') === 'servers.0.host')!
  const edited = updateNativeSchemaField(form.value, host, 'changed.example')
  expect(edited.servers).toEqual([{ host: 'changed.example', port: 8080 }, { host: 'two.example', port: 9000 }])
  const appended = addNativeSchemaArrayItem(schema, edited, ['servers'])
  expect(appended.servers).toEqual([{ host: 'changed.example', port: 8080 }, { host: 'two.example', port: 9000 }, { port: 8080 }])
  const appendedForm = buildNativeSchemaFields(schema, appended)
  expect(validateNativeSchemaFields(appendedForm.fields)).toBe(false)
  const missingHost = appendedForm.fields.find(field => field.path.join('.') === 'servers.2.host')!
  expect(missingHost).toMatchObject({ required: true, text: '' })
  expect(removeNativeSchemaArrayItem(appended, ['servers'], 0).servers).toEqual([{ host: 'two.example', port: 9000 }, { port: 8080 }])
})

it('uses a local JSON fallback when a schema property cannot be represented by native scalar controls', () => {
  const form = buildNativeSchemaFields({ type: 'object', properties: { variant: { oneOf: [{ type: 'object', properties: { a: { type: 'string' } } }, { type: 'object', properties: { b: { type: 'number' } } }] } } }, { variant: { b: 2 } })
  expect(form.fields[0]).toMatchObject({ path: ['variant'], kind: 'json', text: '{\n  "b": 2\n}' })
  expect(updateNativeSchemaField(form.value, form.fields[0], '{"a":"x"}')).toEqual({ variant: { a: 'x' } })
})

it('resolves anyOf nullable scalar schemas to a native control', () => {
  const form = buildNativeSchemaFields({
    type: 'object',
    properties: { issuer: { title: 'Issuer', anyOf: [{ type: 'string' }, { type: 'null' }] } },
  }, { issuer: 'issuer.example' })
  expect(form.fields[0]).toMatchObject({ path: ['issuer'], kind: 'string', label: 'Issuer', text: 'issuer.example' })
})

it('flattens same-type oneOf enum branches into one native picker', () => {
  const form = buildNativeSchemaFields({
    type: 'object',
    properties: { mode: { oneOf: [{ type: 'string', enum: ['strict'] }, { type: 'string', enum: ['relaxed'] }] } },
  }, { mode: 'relaxed' })
  expect(form.fields[0]).toMatchObject({
    path: ['mode'],
    kind: 'enum',
    selectedIndex: 1,
    options: [{ label: 'strict', valueJson: '"strict"' }, { label: 'relaxed', valueJson: '"relaxed"' }],
  })
  expect(updateNativeSchemaField(form.value, form.fields[0], '"strict"')).toEqual({ mode: 'strict' })
})

it('resolves local refs with oneOf const options, nested defaults, and unknown values', () => {
  const schema = {
    type: 'object',
    definitions: {
      RetryPolicy: {
        type: 'object',
        required: ['mode'],
        properties: {
          mode: { oneOf: [{ const: 'fast' }, { const: 'safe' }] },
          count: { type: 'integer', default: 2 },
        },
      },
    },
    properties: { retry: { $ref: '#/definitions/RetryPolicy' } },
  }
  const form = buildNativeSchemaFields(schema, { retry: { opaque: true } })
  expect(form.value).toEqual({ retry: { opaque: true, mode: 'fast', count: 2 } })
  expect(form.fields).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: ['retry', 'mode'], kind: 'enum', required: true, options: [{ label: 'fast', valueJson: '"fast"' }, { label: 'safe', valueJson: '"safe"' }] }),
    expect.objectContaining({ path: ['retry', 'count'], kind: 'integer', text: '2' }),
  ]))
  expect(validateNativeSchemaFields(form.fields)).toBe(true)
})

it('leaves a root schema with no properties on the whole-config fallback', () => {
  expect(buildNativeSchemaFields({ type: 'object', properties: {} }, { unknown: true }).fields).toEqual([])
})

it('renders unsupported object properties as editable JSON leaf fields', () => {
  const schema = { type: 'object', properties: { headers: { type: 'object', additionalProperties: { type: 'string' } } } }
  const form = buildNativeSchemaFields(schema, { headers: { Authorization: 'Bearer token' } })
  expect(form.fields[0]).toMatchObject({ path: ['headers'], kind: 'json', text: '{\n  "Authorization": "Bearer token"\n}' })
  expect(updateNativeSchemaField(form.value, form.fields[0], '{"x":"y"}')).toEqual({ headers: { x: 'y' } })
})

it('rejects invalid numeric edits and reports missing required fields', () => {
  const form = buildNativeSchemaFields({ type: 'object', required: ['count', 'name'], properties: { count: { type: 'integer' }, name: { type: 'string' } } }, {})
  const count = form.fields.find(field => field.path[0] === 'count')!
  expect(() => updateNativeSchemaField(form.value, count, '1.5')).toThrow()
  expect(validateNativeSchemaFields(form.fields)).toBe(false)
  const name = form.fields.find(field => field.path[0] === 'name')!
  const filled = form.fields.map(field => field === name ? { ...field, text: 'example' } : field)
  expect(validateNativeSchemaFields(filled)).toBe(false)
  const complete = filled.map(field => field === count ? { ...field, text: '3' } : field)
  expect(validateNativeSchemaFields(complete)).toBe(true)
})

it('matches the legacy schema form lower bound of zero for numeric fields', () => {
  const form = buildNativeSchemaFields({
    type: 'object',
    properties: { ratio: { type: 'number' }, retries: { type: 'integer' } },
  }, { ratio: 0.5, retries: 1 })
  const ratio = form.fields.find(field => field.path[0] === 'ratio')!
  const retries = form.fields.find(field => field.path[0] === 'retries')!

  expect(() => updateNativeSchemaField(form.value, ratio, '-0.1')).toThrow()
  expect(() => updateNativeSchemaField(form.value, retries, '-1')).toThrow()
  expect(validateNativeSchemaFields([
    { ...ratio, text: '-0.1' },
    retries,
  ])).toBe(false)
})
