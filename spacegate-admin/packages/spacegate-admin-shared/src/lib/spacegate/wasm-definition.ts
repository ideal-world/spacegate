import type { JsonRecord } from './model.js'
import { asRecord, cloneRecord, cloneValue, readString } from './model.js'

/**
 * 归一化新建自定义插件的名称；已有实例的身份不调用此函数。
 * @param value - 用户填写的新插件名称
 * @returns 合法的小写名称；空输入回退到旧后台默认名称
 * @example normalizeWasmDefinitionName(' Custom_Auth ') // 'custom-auth'
 */
export function normalizeWasmDefinitionName(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'custom-wasm-plugin'
}

/**
 * 按旧插件中心契约生成 Wasm 定义；保留未知字段，每次重建运行时配置。
 * 默认配置允许任意 JSON，标量和数组放入 `_config_`，非空匹配规则放入 `_rules_`。
 * @param name - 创建时归一化、编辑时保持不变的实例 ID
 * @param displayName - 用户可读的展示名称
 * @param draft - 当前 Wasm 定义草稿，包含原实例的未知字段
 * @returns 可直接保存的完整 spec，不修改传入草稿
 * @throws {Error} 镜像地址为空或配置结构不合法。
 * @example buildWasmDefinitionSpec('auth', 'Auth', { url: 'oci://repo/auth:v1', default_config: false }).plugin_config // { _config_: false }
 */
export function buildWasmDefinitionSpec(name: string, displayName: string, draft: JsonRecord): JsonRecord {
  const spec = cloneRecord(draft)
  const image = (readString(spec, 'image_url') || readString(spec, 'url')).trim()
  const rules = spec.match_rules ?? []
  if (!image || !Array.isArray(rules) || (spec.clusters !== undefined && !asRecord(spec.clusters)) || (spec.limits !== undefined && !asRecord(spec.limits)))
    throw new Error('INVALID_WASM_DEFINITION')
  const defaults = Object.hasOwn(spec, 'default_config') ? cloneValue(spec.default_config) : cloneValue(spec.plugin_config ?? {})
  const runtime: JsonRecord = spec.default_config_disable === true
    ? {}
    : asRecord(defaults) ? cloneRecord(defaults) : defaults == null ? {} : { _config_: defaults }
  if (rules.length > 0)
    runtime._rules_ = cloneValue(rules)
  const colon = image.lastIndexOf(':')
  const suffix = image.slice(colon + 1)
  const tagged = !!suffix && !suffix.includes('/') && colon > image.indexOf('://') + 2 && (!image.includes('://') || image.startsWith('oci://'))
  const result: JsonRecord = {
    ...spec,
    version: 0,
    category: 'custom',
    built_in: false,
    title: displayName.trim() || name,
    url: image,
    image_url: image,
    image_repository: tagged ? image.slice(0, colon) : image,
    image_version: tagged ? suffix : '',
    plugin_name: readString(spec, 'plugin_name').trim() || name,
    plugin_root_id: readString(spec, 'plugin_root_id').trim() || `${name}-root`,
    plugin_vm_id: readString(spec, 'plugin_vm_id').trim() || `${name}-vm`,
    phase: spec.phase ?? 'UNSPECIFIED_PHASE',
    priority: spec.priority ?? 0,
    image_pull_policy: spec.image_pull_policy ?? 'IfNotPresent',
    fail_strategy: spec.fail_strategy ?? 'fail_open',
    use_cache: spec.image_pull_policy === 'Always' ? false : spec.use_cache !== false,
    vm_pool_size: spec.vm_pool_size ?? 1,
    wait_vm_pool_size: spec.wait_vm_pool_size ?? 0,
    default_config_disable: spec.default_config_disable === true,
    default_config: defaults,
    match_rules: cloneValue(rules),
    plugin_config: runtime,
    clusters: cloneRecord(spec.clusters),
    limits: cloneRecord(spec.limits),
  }
  for (const key of ['display_name', 'description', 'sha256', 'schema_path', 'image_pull_secret', 'module_cache_key']) {
    const value = (key === 'display_name' ? displayName : readString(spec, key)).trim()
    if (value)
      result[key] = value
    else
      delete result[key]
  }
  return result
}
