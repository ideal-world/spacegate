import { getLocale } from '../paraglide/runtime.js'
import { asRecord, cloneValue, readBoolean, readNumber, readString } from './model.js'

/** 运行时插件 schema 仍是 JSON Schema 子集；保留宽松对象以避免拒绝上游新增关键字。 */
export type SchemaRecord = Record<string, unknown>

function asSchema(value: unknown): SchemaRecord | null {
  return asRecord(value)
}

/**
 * 解析本地 `$ref`、`allOf` 与 `anyOf`，并合并相邻 title/description。
 * 只支持 `#/...` 本地引用；远程引用在离线表单中保持原样并回退 JSON 编辑。
 * @example resolveSchema({ $ref: '#/$defs/Config' }, root)
 */
export function resolveSchema(schema: unknown, root: unknown = schema, depth = 0): SchemaRecord {
  const record = asSchema(schema)
  if (!record || depth > 16)
    return record ?? {}

  const reference = readString(record, '$ref')
  if (reference.startsWith('#/')) {
    const target = reference.slice(2).split('/').reduce<unknown>((current, segment) => {
      const source = asSchema(current)
      return source?.[segment.replace(/~1/g, '/').replace(/~0/g, '~')]
    }, root)
    const resolved = resolveSchema(target, root, depth + 1)
    const { $ref: _reference, ...overrides } = record
    return mergeSchemas(resolved, overrides)
  }

  const allOf = Array.isArray(record.allOf) ? record.allOf : []
  if (allOf.length > 0) {
    const { allOf: _allOf, ...rest } = record
    const mergedBranches = allOf.reduce<SchemaRecord>((current, branch) => mergeSchemas(current, resolveSchema(branch, root, depth + 1)), {})
    return mergeSchemas(mergedBranches, rest)
  }

  const anyOf = Array.isArray(record.anyOf) ? record.anyOf : []
  if (anyOf.length > 0) {
    const { anyOf: _anyOf, ...rest } = record
    const branch = anyOf.map(item => resolveSchema(item, root, depth + 1)).find(item => readString(item, 'type') !== 'null')
    return branch ? mergeSchemas(branch, rest) : rest
  }

  return record
}

/** 合并 JSON schema 的常用结构，保留未知关键字，并让相邻 `x-ui` 字段级声明覆盖定义级默认值。 */
function mergeSchemas(base: SchemaRecord, extra: SchemaRecord): SchemaRecord {
  const merged: SchemaRecord = { ...base, ...extra }
  const baseProperties = asSchema(base.properties)
  const extraProperties = asSchema(extra.properties)
  if (baseProperties || extraProperties)
    merged.properties = { ...baseProperties, ...extraProperties }
  const baseUi = asSchema(base['x-ui'])
  const extraUi = asSchema(extra['x-ui'])
  if (baseUi || extraUi)
    merged['x-ui'] = { ...baseUi, ...extraUi }
  const baseRequired = Array.isArray(base.required) ? base.required.filter(item => typeof item === 'string') : []
  const extraRequired = Array.isArray(extra.required) ? extra.required.filter(item => typeof item === 'string') : []
  if (baseRequired.length > 0 || extraRequired.length > 0)
    merged.required = [...new Set([...baseRequired, ...extraRequired])]
  return merged
}

/** SchemaForm 渲染种类。 */
export type SchemaKind = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'oneOf' | 'json'

/** 枚举候选值。 */
export interface SchemaEnumOption {
  value: unknown
  label: string
}

/** 读取非 null 的 JSON schema 类型。 */
function schemaType(schema: SchemaRecord): string {
  const type = schema.type
  if (Array.isArray(type)) {
    const nonNull = type.find(item => typeof item === 'string' && item !== 'null')
    return typeof nonNull === 'string' ? nonNull : ''
  }
  return typeof type === 'string' ? type : ''
}

/** 判断 schema 的渲染种类。 */
export function schemaKind(schema: unknown, root: unknown = schema): SchemaKind {
  const record = resolveSchema(schema, root)
  if (Array.isArray(record.enum))
    return 'enum'
  if (Array.isArray(record.oneOf)) {
    return enumOptions(record).length > 0 ? 'enum' : 'oneOf'
  }
  const type = schemaType(record)
  if (type === 'object' || record.properties)
    return 'object'
  if (type === 'array' || record.items)
    return 'array'
  if (type === 'integer')
    return 'integer'
  if (type === 'number')
    return 'number'
  if (type === 'boolean')
    return 'boolean'
  if (type === 'string')
    return 'string'
  return 'json'
}

/** 直接 enum 与标量 oneOf（支持单值 `enum`、`const` 及分支 `title`）的扁平化候选。 */
export function enumOptions(schema: unknown, root: unknown = schema): SchemaEnumOption[] {
  const record = resolveSchema(schema, root)
  const options = new Map<string, SchemaEnumOption>()
  const pushOption = (value: unknown, title = '') => {
    const token = JSON.stringify(value)
    if (options.has(token))
      return
    const raw = enumLabel(value)
    const trimmed = title.trim()
    options.set(token, {
      value,
      label: trimmed && trimmed !== raw ? `${trimmed} (${raw})` : raw,
    })
  }
  if (Array.isArray(record.enum)) {
    for (const value of record.enum)
      pushOption(value)
  }
  else if (Array.isArray(record.oneOf)) {
    const branches = record.oneOf.map(item => resolveSchema(item, root))
    const allScalar = branches.length > 0 && branches.every(branch => Array.isArray(branch.enum) || branch.const !== undefined)
    if (allScalar) {
      for (const branch of branches) {
        const branchTitle = schemaTitle(branch, '', root)
        if (branch.const !== undefined) {
          pushOption(branch.const, branchTitle)
        }
        else if (Array.isArray(branch.enum)) {
          const singleTitle = branch.enum.length === 1 ? branchTitle : ''
          for (const value of branch.enum)
            pushOption(value, singleTitle)
        }
      }
    }
  }
  return [...options.values()]
}

function enumLabel(value: unknown): string {
  if (typeof value === 'string')
    return value
  if (value === null)
    return 'null'
  return JSON.stringify(value)
}

/** 枚举值在 Select 中的稳定字符串编码。 */
export function enumValueToken(value: unknown): string {
  return JSON.stringify(value)
}

/** 把 Select 字符串还原为枚举原始值。 */
export function enumValueFromToken(token: string): unknown {
  try {
    return JSON.parse(token)
  }
  catch {
    return token
  }
}

/**
 * 读取字段的通用 UI 元数据；未知键保留在 Schema 中，不影响旧插件。
 * 支持 `order`、`section`、`advanced`、`hidden`、`readonly`、`widget` 和 `help`。
 */
export function schemaUi(schema: unknown, root: unknown = schema): SchemaRecord {
  const ui = resolveSchema(schema, root)['x-ui']
  return asSchema(ui) ?? {}
}

/** 字段 UI 分组；`advanced` 是约定分组名，其他名称由插件自定义。 */
export function schemaUiSection(schema: unknown, root: unknown = schema): string {
  const section = schemaUi(schema, root).section
  return typeof section === 'string' ? section : ''
}

/** 字段是否放入高级区。 */
export function schemaUiAdvanced(schema: unknown, root: unknown = schema): boolean {
  const ui = schemaUi(schema, root)
  return ui.advanced === true || schemaUiSection(schema, root) === 'advanced'
}

/** 字段是否隐藏；隐藏只影响表单，不影响 JSON 编辑和未知字段保留。 */
export function schemaUiHidden(schema: unknown, root: unknown = schema): boolean {
  return schemaUi(schema, root).hidden === true
}

/** 字段是否只读；只读只锁定表单，JSON 模式仍保留原始编辑能力。 */
export function schemaUiReadonly(schema: unknown, root: unknown = schema): boolean {
  return schemaUi(schema, root).readonly === true
}

/**
 * 读取字段 `x-ui.help` 辅助说明；未声明时返回空字符串。
 * @param schema 字段 JSON Schema
 * @param root 根 JSON Schema（用于解析 `$ref`）
 * @returns 辅助说明文本
 * @example schemaUiHelp({ 'x-ui': { help: '留空继承网关默认连接池' } })
 */
export function schemaUiHelp(schema: unknown, root: unknown = schema): string {
  return readString(schemaUi(schema, root), 'help')
}

/**
 * 按 `x-ui.order` 排序并过滤隐藏字段。未声明 order 的字段保持 Schema 原始顺序。
 * @example orderedSchemaProperties({ properties: { b: { 'x-ui': { order: 2 } }, a: { 'x-ui': { order: 1 } } } })
 */
export function orderedSchemaProperties(schema: unknown, root: unknown = schema): Array<[string, SchemaRecord]> {
  return schemaProperties(schema, root)
    .filter(([, property]) => !schemaUiHidden(property, root))
    .map(([key, property], index) => ({ key, property, index, order: schemaUi(property, root).order }))
    .sort((left, right) => {
      const leftOrder = typeof left.order === 'number' ? left.order : Number.POSITIVE_INFINITY
      const rightOrder = typeof right.order === 'number' ? right.order : Number.POSITIVE_INFINITY
      return leftOrder - rightOrder || left.index - right.index
    })
    .map(({ key, property }) => [key, property])
}

/** 按有序字段的 UI 分区组织表单，不改写 Schema 或配置值。@example schemaPropertySections(orderedSchemaProperties(schema), schema) */
export function schemaPropertySections(properties: Array<[string, SchemaRecord]>, root: unknown): Array<{ section: string, title: string, properties: Array<[string, SchemaRecord]> }> {
  const sections = new Map<string, { section: string, title: string, properties: Array<[string, SchemaRecord]> }>()
  for (const [key, field] of properties) {
    const section = schemaUiSection(field, root)
    let group = sections.get(section)
    if (!group) {
      const title = schemaUi(field, root).sectionTitle
      group = { section, title: typeof title === 'string' ? title : section, properties: [] }
      sections.set(section, group)
    }
    group.properties.push([key, field])
  }
  return [...sections.values()]
}

/** 对象字段名列表。 */
export function schemaProperties(schema: unknown, root: unknown = schema): Array<[string, SchemaRecord]> {
  const record = resolveSchema(schema, root)
  const properties = asSchema(record.properties)
  return properties ? Object.entries(properties).map(([key, value]) => [key, asSchema(value) ?? {}]) : []
}

/** 必填字段集合，嵌套对象由递归节点各自判断。 */
export function schemaRequired(schema: unknown, root: unknown = schema): Set<string> {
  const record = resolveSchema(schema, root)
  return new Set(Array.isArray(record.required) ? record.required.filter(item => typeof item === 'string') : [])
}

/** 读取按当前界面语言匹配的 `x-title-i18n` 或 `x-description-i18n` 文本。 */
function localizedSchemaText(record: SchemaRecord, key: 'x-title-i18n' | 'x-description-i18n'): string {
  const translations = asSchema(record[key])
  if (!translations)
    return ''
  const locale = getLocale()
  const base = locale.split('-')[0]
  const candidates = [locale, base, base === 'zh' ? 'zh-CN' : base === 'en' ? 'en-US' : base === 'ja' ? 'ja-JP' : '']
  for (const candidate of candidates) {
    if (!candidate)
      continue
    const value = translations[candidate]
    if (typeof value === 'string' && value.trim())
      return value.trim()
  }
  return ''
}

/**
 * 字段显示标题；按 `x-title-i18n` → `title` → 原始字段名回退。
 * @param schema 字段 JSON Schema
 * @param fallback 原始字段名或默认标题
 * @param root 根 JSON Schema
 * @returns 用于表单展示的主标题
 * @example schemaTitle({ title: '启用统一模型入口' }, 'enabled')
 */
export function schemaTitle(schema: unknown, fallback: string, root: unknown = schema): string {
  const record = resolveSchema(schema, root)
  return localizedSchemaText(record, 'x-title-i18n') || readString(record, 'title').trim() || fallback
}

/**
 * 字段说明；优先读取 `x-description-i18n`，缺失时回退 `description`。
 * @param schema 字段 JSON Schema
 * @param root 根 JSON Schema
 * @returns 字段用途说明
 * @example schemaDescription({ description: '默认 60 秒' })
 */
export function schemaDescription(schema: unknown, root: unknown = schema): string {
  const record = resolveSchema(schema, root)
  return localizedSchemaText(record, 'x-description-i18n') || readString(record, 'description').trim()
}

/**
 * 返回需要作为副标签展示的原始配置键名；当主标题与字段名相同时返回空字符串避免重复。
 * @param title 字段展示标题
 * @param key 字段原始 JSON key
 * @returns 原始 key 或空字符串
 * @example schemaFieldKey('启用统一模型入口', 'enabled') // 'enabled'
 */
export function schemaFieldKey(title: string, key?: string): string {
  const rawKey = key?.trim() ?? ''
  if (!rawKey || title.trim() === rawKey)
    return ''
  return rawKey
}

/**
 * 组合字段主标题与原始配置键名，兼顾业务人员理解与运维核对配置 JSON。
 * @param title 字段展示标题
 * @param key 字段原始 JSON key
 * @returns 如 `启用统一模型入口 (enabled)` 或原始标题
 * @example schemaFieldLabel('启用统一模型入口', 'enabled')
 */
export function schemaFieldLabel(title: string, key?: string): string {
  const rawKey = schemaFieldKey(title, key)
  const cleanTitle = title.trim()
  if (!rawKey)
    return cleanTitle || key?.trim() || ''
  return `${cleanTitle} (${rawKey})`
}

/** 数组项 schema；缺失时按任意 JSON 对象处理。 */
export function schemaItems(schema: unknown, root: unknown = schema): SchemaRecord {
  return asSchema(resolveSchema(schema, root).items) ?? {}
}

/** 返回对象及数组中缺失的必填字段路径；不把 false、0 或空数组视为缺失。 */
export function missingRequiredPaths(schema: unknown, value: unknown, root: unknown = schema, path = '', depth = 0): string[] {
  if (depth > 16 || value === null || value === undefined)
    return []
  if (Array.isArray(value)) {
    const item = schemaItems(schema, root)
    return value.flatMap((entry, index) => missingRequiredPaths(item, entry, root, `${path}[${index}]`, depth + 1))
  }
  const record = asRecord(value)
  if (!record)
    return []
  const required = schemaRequired(schema, root)
  const fields = new Map(schemaProperties(schema, root))
  const missing: string[] = []
  for (const key of required) {
    const field = record[key]
    const fieldPath = path ? `${path}.${key}` : key
    if (field === undefined || field === null || (typeof field === 'string' && field.trim() === ''))
      missing.push(fieldPath)
  }
  for (const [key, field] of fields) {
    const fieldPath = path ? `${path}.${key}` : key
    missing.push(...missingRequiredPaths(field, record[key], root, fieldPath, depth + 1))
  }
  return missing
}

/** oneOf 分支。 */
export function schemaBranches(schema: unknown, root: unknown = schema): SchemaRecord[] {
  const record = resolveSchema(schema, root)
  return Array.isArray(record.oneOf) ? record.oneOf.map(item => resolveSchema(item, root)) : []
}

/**
 * 按 schema 填充缺失默认值，同时保留已有值和未知字段。
 * 与旧实现不同：不覆盖显式传入的 null/false/0，并且递归处理嵌套对象与数组项。
 * @example initSchemaDefaults({ type: 'object', properties: { mode: { default: 'queue' } } }, {})
 */
export function initSchemaDefaults(schema: unknown, value: unknown, root: unknown = schema, depth = 0): unknown {
  if (depth > 16)
    return cloneValue(value)
  const record = resolveSchema(schema, root)
  if (Array.isArray(record.oneOf) && !Array.isArray(record.enum)) {
    const branches = schemaBranches(record, root)
    const branch = branches.find(item => valueMatchesSchema(item, value)) ?? branches[0]
    return branch ? initSchemaDefaults(branch, value, root, depth + 1) : cloneValue(value)
  }
  const kind = schemaKind(record, root)
  if (kind === 'object') {
    const source = asRecord(value)
    const result: Record<string, unknown> = source ? cloneValue(source) : {}
    for (const [key, property] of schemaProperties(record, root)) {
      if (result[key] !== undefined) {
        result[key] = initSchemaDefaults(property, result[key], root, depth + 1)
        continue
      }
      const propertyRecord = resolveSchema(property, root)
      if (propertyRecord.default !== undefined)
        result[key] = cloneValue(propertyRecord.default)
    }
    return result
  }
  if (kind === 'array') {
    const items = schemaItems(record, root)
    const source = Array.isArray(value) ? value : Array.isArray(record.default) ? record.default : value
    if (!Array.isArray(source))
      return cloneValue(value)
    return source.map(item => initSchemaDefaults(items, item, root, depth + 1))
  }
  if (value !== undefined)
    return cloneValue(value)
  return record.default === undefined ? undefined : cloneValue(record.default)
}

/**
 * 根据 schema 生成示例值，优先使用 default/example/examples，其次按类型生成占位值。
 * 与旧管理端 PluginForm 的 `exampleValue` 行为一致，用于“填入示例 / 复制示例”按钮。
 * @example schemaExample({ type: 'object', properties: { enabled: { type: 'boolean' } } })
 */
export function schemaExample(schema: unknown, root: unknown = schema, depth = 0): unknown {
  if (depth > 4)
    return {}
  const record = resolveSchema(schema, root)
  if (record.default !== undefined)
    return cloneValue(record.default)
  if (record.example !== undefined)
    return cloneValue(record.example)
  if (Array.isArray(record.examples) && record.examples.length > 0)
    return cloneValue(record.examples[0])
  const kind = schemaKind(record, root)
  if (kind === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, property] of schemaProperties(record, root))
      result[key] = schemaExample(property, root, depth + 1)
    return result
  }
  if (kind === 'array')
    return []
  if (kind === 'boolean')
    return record.default === undefined ? false : cloneValue(record.default)
  if (kind === 'number' || kind === 'integer')
    return record.default === undefined ? 0 : cloneValue(record.default)
  if (kind === 'enum') {
    const options = enumOptions(record, root)
    return options[0]?.value ?? ''
  }
  if (kind === 'json')
    return {}
  return ''
}

function valueMatchesSchema(schema: SchemaRecord, value: unknown): boolean {
  const type = schemaType(schema)
  if (!type)
    return true
  if (type === 'null')
    return value === null
  if (type === 'array')
    return Array.isArray(value)
  if (type === 'object')
    return asRecord(value) !== null
  if (type === 'integer')
    return typeof value === 'number' && Number.isInteger(value)
  if (type === 'number')
    return typeof value === 'number'
  if (type === 'string')
    return typeof value === 'string'
  if (type === 'boolean')
    return typeof value === 'boolean'
  return false
}

/** 数组项默认值：对象按 schema 默认值初始化，标量取 default 或空值。 */
export function newSchemaArrayItem(schema: unknown, root: unknown = schema): unknown {
  const record = resolveSchema(schema, root)
  if (record.default !== undefined)
    return cloneValue(record.default)
  const kind = schemaKind(record, root)
  if (kind === 'object')
    return initSchemaDefaults(record, {}, root)
  if (kind === 'array')
    return []
  if (kind === 'boolean')
    return false
  if (kind === 'integer')
    return 0
  if (kind === 'number')
    return 0
  if (kind === 'string')
    return ''
  return null
}

/** 表单文本输入的数字/布尔转换；空字符串表示未设置。 */
export function schemaInputValue(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

/** 数字输入解析；保留负数和 0，空值回到 undefined。 */
export function parseNumberInput(value: string, integer = false): number | undefined {
  if (!value.trim())
    return undefined
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || (integer && !Number.isInteger(parsed)))
    return undefined
  return parsed
}

/** 读取 schema 默认的布尔/数字字段，避免 UI 反复判空。 */
export function schemaBooleanDefault(schema: unknown, root: unknown = schema): boolean {
  return readBoolean(resolveSchema(schema, root), 'default') ?? false
}

/** 读取 schema 默认数字。 */
export function schemaNumberDefault(schema: unknown, root: unknown = schema): number | undefined {
  return readNumber(resolveSchema(schema, root), 'default')
}
