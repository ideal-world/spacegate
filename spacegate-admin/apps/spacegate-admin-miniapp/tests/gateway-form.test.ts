import { expect, it } from 'vitest'
import { buildGatewayNativeForm, gatewayPluginOptions, gatewayWasmBindingOwner, gatewayWasmDefinitionOptions, validateGatewayNativeFields } from '../miniprogram/lib/gateway-form'

it('exposes listener/plugin JSON as local complex fields and common gateway parameters as native fields', () => {
  const redisPool = { redis_pool_max_size: 20, redis_pool_wait_timeout_ms: 100, redis_pool_create_timeout_ms: 200, redis_pool_recycle_timeout_ms: 300 }
  const form = buildGatewayNativeForm({ listeners: [{ name: 'http' }], plugins: [], parameters: { redis_url: 'redis://cache', ...redisPool }, unknown: true })
  expect(form.fields.map(field => [field.path.join('.'), field.kind])).toContainEqual(['parameters.redis_url', 'string'])
  expect(form.fields.map(field => field.path.join('.'))).not.toContain('listeners')
  expect(form.fields.find(field => field.path.join('.') === 'parameters.redis_pool_max_size')?.visible).toBe(true)
  for (const key of Object.keys(redisPool))
    expect(form.fields.find(field => field.path.join('.') === `parameters.${key}`)?.visible).toBe(true)
  expect(form.value.unknown).toBe(true)
})

it('hides Redis pool controls when Redis is disabled without dropping their configured values', () => {
  const redisPool = { redis_pool_max_size: 20, redis_pool_wait_timeout_ms: 100, redis_pool_create_timeout_ms: 200, redis_pool_recycle_timeout_ms: 300 }
  const form = buildGatewayNativeForm({ parameters: redisPool })
  for (const key of Object.keys(redisPool))
    expect(form.fields.find(field => field.path.join('.') === `parameters.${key}`)?.visible).toBe(false)
  expect(form.value.parameters).toEqual(redisPool)
})


it('renders plugin configuration as an array field', () => {
  const form = buildGatewayNativeForm({ listeners: [], plugins: [] })
  const plugins = form.fields.find(field => field.path[0] === 'plugins')
  expect(plugins?.kind).toBe('array')
  expect(validateGatewayNativeFields(form.fields)).toBe(true)
})


it('rejects invalid Redis pool bounds and unsupported runtime options', () => {
  const form = buildGatewayNativeForm({ parameters: { redis_url: 'redis://cache', redis_pool_max_size: 0, log_level: 'verbose', lang: 'fr' } })
  expect(validateGatewayNativeFields(form.fields)).toBe(false)
  const valid = buildGatewayNativeForm({ parameters: { redis_url: 'redis://cache', redis_pool_max_size: 1, log_level: 'debug', lang: 'en' } })
  expect(validateGatewayNativeFields(valid.fields)).toBe(true)
})

it('requires every enabled Redis pool size or timeout to be a positive integer', () => {
  for (const key of ['redis_pool_max_size', 'redis_pool_wait_timeout_ms', 'redis_pool_create_timeout_ms', 'redis_pool_recycle_timeout_ms']) {
    const form = buildGatewayNativeForm({ parameters: { redis_url: 'redis://cache', [key]: 0 } })
    expect(validateGatewayNativeFields(form.fields), key).toBe(false)
  }
})

it('renders runtime log level and language as legacy-compatible enum fields', () => {
  const form = buildGatewayNativeForm({ parameters: { log_level: 'warn', lang: 'en' } })
  const field = (path: string) => form.fields.find(item => item.path.join('.') === path)
  expect(field('parameters.log_level')).toMatchObject({ kind: 'enum', text: 'warn', options: [
    { label: 'trace', valueJson: '"trace"' },
    { label: 'debug', valueJson: '"debug"' },
    { label: 'info', valueJson: '"info"' },
    { label: 'warn', valueJson: '"warn"' },
    { label: 'error', valueJson: '"error"' },
  ] })
  expect(field('parameters.lang')).toMatchObject({ kind: 'enum', text: 'en', options: [
    { label: 'zh-CN', valueJson: '"zh-CN"' },
    { label: 'en', valueJson: '"en"' },
  ] })
})

it('preserves explicit false/null gateway options and leaves absent booleans unset', () => {
  const explicit = buildGatewayNativeForm({ parameters: { enable_x_request_id: false, ignore_tls_verification: null } })
  expect(explicit.value.parameters).toEqual({ enable_x_request_id: false, ignore_tls_verification: null })
  expect(explicit.fields.find(field => field.path[field.path.length - 1] === 'enable_x_request_id')?.checked).toBe(false)
  const absent = buildGatewayNativeForm({ parameters: {} })
  expect(absent.value.parameters).toEqual({})
})

it('offers only unbound named Wasm definitions for gateway bindings and uses the legacy gateway owner', () => {
  const options = gatewayWasmDefinitionOptions([
    { id: { code: 'wasm.auth', kind: 'named', name: 'jwt' }, spec: {} },
    { id: { code: 'wasm.auth', kind: 'named', name: 'bound' }, spec: { binding_scope: 'route' } },
    { id: { code: 'wasm.auth', kind: 'mono' }, spec: {} },
    { id: { code: 'auth', kind: 'named', name: 'native' }, spec: {} },
  ])
  expect(options).toEqual([{ label: 'wasm.auth · jwt', valueJson: '{"code":"wasm.auth","kind":"named","name":"jwt"}' }])
  expect(gatewayWasmBindingOwner('gateway-a')).toBe('gateway-a-gateway')
})

it('keeps Wasm definitions and scoped instances out of the ordinary gateway plugin picker', () => {
  expect(gatewayPluginOptions([
    { id: { code: 'wasm.auth', kind: 'named', name: 'jwt' }, spec: {} },
    { id: { code: 'wasm.auth', kind: 'named', name: 'bound' }, spec: { binding_scope: 'gateway' } },
    { id: { code: 'auth', kind: 'mono' } },
  ])).toEqual([{ label: 'auth', valueJson: '{"code":"auth","kind":"mono","priority":0}' }])
})
