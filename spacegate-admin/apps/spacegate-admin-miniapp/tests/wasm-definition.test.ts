import { describe, expect, it } from 'vitest'
import { buildWasmDefinitionPluginConfig, createWasmDefinitionDraft, loadWasmDefinitionDraft, refreshWasmBindingSource } from '../miniprogram/lib/wasm-definition'

describe('Wasm definition editor', () => {
  it('builds the runtime spec from dedicated fields and omits empty credentials', () => {
    const draft = {
      ...createWasmDefinitionDraft(),
      instanceName: 'jwt-auth',
      displayName: 'JWT Auth',
      description: 'JWT validation',
      imageUrl: 'oci://registry.example/jwt:v2',
      phase: 'AUTHN',
      priority: -4,
      imagePullPolicy: 'Always',
      defaultConfigText: '{"issuer":"issuer.example"}',
      matchRulesText: '[{"domain":"api.example"}]',
      ociPassword: 'sensitive-password',
      httpHeaders: [{ name: 'Authorization', value: 'Bearer sensitive-header' }],
    }

    expect(buildWasmDefinitionPluginConfig(draft)).toEqual({
      id: { code: 'wasm', kind: 'named', name: 'jwt-auth' }, displayName: 'JWT Auth',
      spec: {
        version: 0, category: 'custom', built_in: false, title: 'JWT Auth',
        url: 'oci://registry.example/jwt:v2', image_url: 'oci://registry.example/jwt:v2',
        image_repository: 'oci://registry.example/jwt', image_version: 'v2', phase: 'AUTHN', priority: -4,
        image_pull_policy: 'Always', default_config_disable: false,
        default_config: { issuer: 'issuer.example' }, match_rules: [{ domain: 'api.example' }],
        plugin_config: { issuer: 'issuer.example', _rules_: [{ domain: 'api.example' }] }, plugin_name: 'jwt-auth',
        plugin_root_id: 'jwt-auth-root', plugin_vm_id: 'jwt-auth-vm', fail_strategy: 'fail_open',
        use_cache: false, vm_pool_size: 1, wait_vm_pool_size: 0, clusters: {}, limits: {},
        display_name: 'JWT Auth', description: 'JWT validation', schema_path: 'schema.json',
        oci_auth: { password: 'sensitive-password' },
        http_headers: { Authorization: 'Bearer sensitive-header' },
      },
    })
  })

  it('loads all dedicated fields from a legacy Wasm definition without losing credentials', () => {
    const draft = loadWasmDefinitionDraft({
      code: 'wasm', kind: 'named', name: 'existing-auth', display_name: '',
      spec: {
        display_name: 'Existing Auth', description: 'description', image_url: 'https://plugins.example/auth.wasm',
        phase: 'AUTHZ', priority: 9, image_pull_policy: 'IfNotPresent', image_pull_secret: 'regcred',
        plugin_name: 'auth', fail_strategy: 'fail_close', sha256: 'sha256:abcd', schema_path: '/plugin/schema.json',
        default_config_disable: true, default_config: { mode: 'strict' }, match_rules: [{ service: 'svc' }],
        plugin_root_id: 'auth-root', plugin_vm_id: 'auth-vm', module_cache_key: 'cache', use_cache: false,
        vm_pool_size: 4, wait_vm_pool_size: 2, oci_auth: { registry: 'registry.example', password: 'keep-me' },
        http_headers: { Authorization: 'Bearer keep-me-too' }, clusters: { local: 'cluster-a' }, limits: { cpu: '1' },
      },
    })

    expect(draft).toMatchObject({
      instanceName: 'existing-auth', displayName: 'Existing Auth', imageUrl: 'https://plugins.example/auth.wasm',
      phase: 'AUTHZ', priority: 9, imagePullPolicy: 'IfNotPresent', imagePullSecret: 'regcred',
      failStrategy: 'fail_close', defaultConfigDisabled: true, ociPassword: 'keep-me',
      httpHeaders: [{ name: 'Authorization', value: 'Bearer keep-me-too' }],
    })
  })

  it('removes cleared OCI credentials and keeps the legacy string-only HTTP header behavior', () => {
    const existing = {
      code: 'wasm',
      kind: 'named',
      name: 'legacy-auth',
      display_name: 'Legacy Auth',
      spec: {
        image_url: 'oci://registry.example/auth:v1',
        oci_auth: { registry: 'registry.example', username: 'robot', password: 'secret', bearer_token: 'bearer', identity_token: 'identity' },
        http_headers: { Authorization: 'Bearer old-header', 'X-Legacy-NonString': 7 },
        opaque_extension: { keep: true },
      },
    }
    const draft = loadWasmDefinitionDraft(existing)
    expect(draft.httpHeaders).toEqual([{ name: 'Authorization', value: 'Bearer old-header' }])
    draft.ociRegistry = ''
    draft.ociUsername = ''
    draft.ociPassword = ''
    draft.ociBearerToken = ''
    draft.ociIdentityToken = ''
    draft.httpHeaders = []

    const saved = buildWasmDefinitionPluginConfig(draft, existing)

    expect(saved.spec).not.toHaveProperty('oci_auth')
    expect(saved.spec).not.toHaveProperty('http_headers')
    expect(saved.spec.opaque_extension).toEqual({ keep: true })
  })

  it('rejects a blank image URL before building the Wasm definition', () => {
    expect(() => buildWasmDefinitionPluginConfig({ ...createWasmDefinitionDraft(), imageUrl: '  ' })).toThrow('Image URL is required')
  })

  it('rejects partially filled HTTP authentication rows and malformed JSON', () => {
    const draft = { ...createWasmDefinitionDraft(), imageUrl: 'oci://registry/plugin:v1', httpHeaders: [{ name: 'Authorization', value: '' }] }
    expect(() => buildWasmDefinitionPluginConfig(draft)).toThrow('HTTP header name and value are both required')
    expect(() => buildWasmDefinitionPluginConfig({ ...draft, httpHeaders: [], defaultConfigText: '{' })).toThrow('Default Config must be valid JSON')
  })

  it('ignores empty HTTP header rows and lets the last duplicate name win', () => {
    const draft = {
      ...createWasmDefinitionDraft(),
      imageUrl: 'oci://registry/plugin:v1',
      httpHeaders: [
        { name: 'Authorization', value: ' Bearer first ' },
        { name: 'X-Trace-Id', value: ' preserve ' },
        { name: ' ', value: ' ' },
        { name: ' Authorization ', value: ' Bearer last ' },
      ],
    }

    expect(buildWasmDefinitionPluginConfig(draft).spec.http_headers).toEqual({
      Authorization: 'Bearer last',
      'X-Trace-Id': 'preserve',
    })
  })

  it('enforces the legacy priority and VM pool limits before writing', () => {
    const base = { ...createWasmDefinitionDraft(), imageUrl: 'oci://registry/plugin:v1' }
    expect(() => buildWasmDefinitionPluginConfig({ ...base, priority: 100001 })).toThrow('Priority must be between -100000 and 100000')
    expect(() => buildWasmDefinitionPluginConfig({ ...base, vmPoolSize: 0 })).toThrow('VM pool size must be between 1 and 64')
    expect(() => buildWasmDefinitionPluginConfig({ ...base, waitVmPoolSize: 65 })).toThrow('Wait VM pool size must be between 0 and 64')
  })

  it('preserves legacy scalar default config wrapping and disabled default behavior', () => {
    const base = { ...createWasmDefinitionDraft(), imageUrl: 'oci://registry/plugin:v1' }
    expect(buildWasmDefinitionPluginConfig({ ...base, defaultConfigText: 'false' }).spec.plugin_config).toEqual({ _config_: false })
    expect(buildWasmDefinitionPluginConfig({ ...base, defaultConfigText: '{"mode":"strict"}', defaultConfigDisabled: true }).spec.plugin_config).toEqual({})
  })

  it('refreshes a base definition source on a binding while retaining runtime overrides and owner metadata', () => {
    expect(refreshWasmBindingSource(
      { code: 'wasm', kind: 'named', name: 'base-auth', spec: { image_url: 'oci://new/image:v2', oci_auth: { password: 'new-secret' }, phase: 'AUTHZ' } },
      { code: 'wasm', kind: 'named', name: 'route-auth-binding', spec: { image_url: 'oci://old/image:v1', oci_auth: { password: 'old-secret' }, phase: 'AUTHN', binding_scope: 'route', binding_base_plugin: 'base-auth', binding_owner: 'route-a', default_config: { issuer: 'route.example' }, plugin_config: { issuer: 'route.example' } } },
    )).toEqual({
      id: { code: 'wasm', kind: 'named', name: 'route-auth-binding' },
      spec: { image_url: 'oci://new/image:v2', oci_auth: { password: 'new-secret' }, phase: 'AUTHZ', binding_scope: 'route', binding_base_plugin: 'base-auth', binding_owner: 'route-a', default_config: { issuer: 'route.example' }, plugin_config: { issuer: 'route.example' } },
    })
  })
})
