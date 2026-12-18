import { getLocale } from './i18n'

export type NativeSchemaFieldKind = 'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'array' | 'json'

export interface NativeSchemaOption {
  label: string
  valueJson: string
}

export interface NativeSchemaField {
  key: string
  path: string[]
  kind: NativeSchemaFieldKind
  label: string
  description?: string
  required: boolean
  text: string
  checked: boolean
  options: NativeSchemaOption[]
  selectedIndex: number
  items?: number[]
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function localizedSchemaText(schema: Record<string, unknown>, key: 'x-title-i18n' | 'x-description-i18n'): string {
  const translations = record(schema[key])
  const locale = getLocale().startsWith('zh') ? 'zh-CN' : 'en'
  const localized = translations?.[locale]
  return typeof localized === 'string' ? localized : ''
}

function schemaTitle(key: string, schema: Record<string, unknown>): string {
  const localized = localizedSchemaText(schema, 'x-title-i18n')
  if (localized)
    return localized
  if (typeof schema.title === 'string' && schema.title.trim())
    return schema.title
  return key.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\b\w/g, char => char.toUpperCase())
}

function schemaDescription(schema: Record<string, unknown>): string {
  const localized = localizedSchemaText(schema, 'x-description-i18n')
  return localized || (typeof schema.description === 'string' ? schema.description : '')
}

function exampleValue(schema: Record<string, unknown>, depth: number): unknown {
  if (depth > 4)
    return {}
  if (schema.default !== undefined)
    return schema.default
  if (schema.example !== undefined)
    return schema.example
  if (Array.isArray(schema.examples) && schema.examples.length > 0)
    return schema.examples[0]
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type
  if (type === 'object' || schema.properties) {
    const properties = record(schema.properties) ?? {}
    return Object.fromEntries(Object.entries(properties).map(([key, property]) => [key, exampleValue(record(property) ?? {}, depth + 1)]))
  }
  if (type === 'array')
    return schema.items ? [exampleValue(record(schema.items) ?? {}, depth + 1)] : []
  if (type === 'number' || type === 'integer')
    return 0
  if (type === 'boolean')
    return false
  if (type === 'string')
    return ''
  return {}
}

/** Generate the same JSON starter example exposed by the legacy plugin editor. */
export function buildNativeSchemaExample(schema: unknown): Record<string, unknown> {
  return exampleValue(record(schema) ?? {}, 0) as Record<string, unknown>
}

function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T
}

function resolve(schema: unknown, root: unknown, depth = 0): Record<string, unknown> {
  const current = record(schema)
  if (!current || depth > 16)
    return current ?? {}
  const reference = typeof current.$ref === 'string' ? current.$ref : ''
  if (reference.startsWith('#/')) {
    const target = reference.slice(2).split('/').reduce<unknown>((value, segment) => record(value)?.[segment.replace(/~1/g, '/').replace(/~0/g, '~')], root)
    const { $ref: _ref, ...overrides } = current
    return { ...resolve(target, root, depth + 1), ...overrides }
  }
  const allOf = Array.isArray(current.allOf) ? current.allOf : []
  if (allOf.length)
    return allOf.reduce<Record<string, unknown>>((value, branch) => ({ ...value, ...resolve(branch, root, depth + 1) }), current)
  const anyOf = Array.isArray(current.anyOf) ? current.anyOf : []
  if (anyOf.length) {
    const scalarBranch = anyOf.find((branch) => {
      const resolved = resolve(branch, root, depth + 1)
      return resolved.type !== 'null'
    })
    if (scalarBranch !== undefined) {
      const { anyOf: _anyOf, ...overrides } = current
      return { ...resolve(scalarBranch, root, depth + 1), ...overrides }
    }
  }
  return current
}

function optionsFor(schema: Record<string, unknown>, root: unknown): NativeSchemaOption[] {
  let raw: unknown[] = Array.isArray(schema.enum) ? schema.enum : []
  if (!raw.length && Array.isArray(schema.oneOf)) {
    const variants = schema.oneOf.map(item => resolve(item, root))
    const scalarType = variants[0]?.type
    if (typeof scalarType === 'string' && variants.length > 0 && variants.every(variant => variant.type === scalarType && Array.isArray(variant.enum)))
      raw = variants.flatMap(variant => variant.enum as unknown[])
    else
      raw = variants.map(item => item.const).filter(item => item !== undefined)
  }
  return raw.map(value => ({ label: typeof value === 'string' ? value : JSON.stringify(value), valueJson: JSON.stringify(value) }))
}

function kindFor(schema: Record<string, unknown>, root: unknown): NativeSchemaFieldKind | 'object' {
  if (Array.isArray(schema.enum) || Array.isArray(schema.oneOf))
    return optionsFor(schema, root).length ? 'enum' : 'json'
  const type = Array.isArray(schema.type) ? schema.type.find(item => item !== 'null') : schema.type
  if (type === 'object' || record(schema.properties))
    return 'object'
  if (type === 'array')
    return 'array'
  if (type === 'string' || type === 'number' || type === 'integer' || type === 'boolean')
    return type
  return 'json'
}

function withDefaults(schema: unknown, value: unknown, root: unknown): unknown {
  const current = resolve(schema, root)
  const kind = kindFor(current, root)
  if (kind === 'array') {
    const source = Array.isArray(value) ? value : Array.isArray(current.default) ? current.default : []
    return source.map(item => withDefaults(current.items, item, root))
  }
  if (kind !== 'object') {
    if (value !== undefined)
      return clone(value)
    if (current.default !== undefined)
      return clone(current.default)
    if (kind === 'enum') {
      const option = optionsFor(current, root)[0]
      return option ? JSON.parse(option.valueJson) as unknown : undefined
    }
    return undefined
  }
  const result = record(value) ? clone(value) : {}
  const properties = record(current.properties) ?? {}
  const requiredKeys = new Set(Array.isArray(current.required) ? current.required.filter((item): item is string => typeof item === 'string') : [])
  for (const [key, property] of Object.entries(properties)) {
    if (record(result)![key] === undefined) {
      const defaultValue = resolve(property, root).default
      if (defaultValue !== undefined)
        record(result)![key] = clone(defaultValue)
      else if (kindFor(resolve(property, root), root) === 'object')
        record(result)![key] = {}
      else if (kindFor(resolve(property, root), root) === 'array')
        record(result)![key] = withDefaults(property, undefined, root)
      else if (kindFor(resolve(property, root), root) === 'enum') {
        const firstOption = optionsFor(resolve(property, root), root)[0]
        if (firstOption)
          record(result)![key] = JSON.parse(firstOption.valueJson) as unknown
      }
      else if (requiredKeys.has(key) && kindFor(resolve(property, root), root) === 'boolean') {
        record(result)![key] = false
      }
    }
    if (record(result)![key] !== undefined)
      record(result)![key] = withDefaults(property, record(result)![key], root)
  }
  return result
}

function format(value: unknown): string {
  return value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

function joinDescriptions(...descriptions: string[]): string {
  return descriptions.map(description => description.trim()).filter(Boolean).join('\n')
}

function addFields(schema: unknown, value: unknown, root: unknown, path: string[], parentLabel: string, requiredKeys: Set<string>, fields: NativeSchemaField[], depth: number, parentDescription = ''): void {
  if (depth > 12)
    return
  const object = resolve(schema, root)
  const properties = record(object.properties)
  const kind = kindFor(object, root)
  if (kind === 'object' && properties && Object.keys(properties).length > 0) {
    for (const [key, childSchema] of Object.entries(properties)) {
      const child = resolve(childSchema, root)
      const childPath = [...path, key]
      const title = schemaTitle(key, child)
      const label = parentLabel ? `${parentLabel} · ${title}` : title
      const description = joinDescriptions(parentDescription, schemaDescription(child))
      const childValue = record(value)?.[key]
      const childKind = kindFor(child, root)
      if (childKind === 'object' && record(child.properties))
        addFields(childSchema, childValue, root, childPath, label, new Set(Array.isArray(child.required) ? child.required.filter((item): item is string => typeof item === 'string') : []), fields, depth + 1, description)
      else if (childKind === 'array')
        addFields(childSchema, childValue, root, childPath, label, requiredKeys, fields, depth + 1, parentDescription)
      else {
        const renderedKind: NativeSchemaFieldKind = childKind === 'object' ? 'json' : childKind
        const options = renderedKind === 'enum' ? optionsFor(child, root) : []
        const currentValue = childValue === undefined ? child.default : childValue
        const encoded = currentValue === undefined ? '' : JSON.stringify(currentValue)
        fields.push({
          key: JSON.stringify(childPath),
          path: childPath,
          kind: renderedKind,
          label,
          description,
          required: requiredKeys.has(key),
          text: renderedKind === 'json' ? format(currentValue) : typeof currentValue === 'string' ? currentValue : currentValue === undefined ? '' : String(currentValue),
          checked: currentValue === true,
          options,
          selectedIndex: Math.max(0, options.findIndex(option => option.valueJson === encoded)),
        })
      }
    }
    return
  }
  if (kind === 'array') {
    const values = Array.isArray(value) ? value : []
    if (path.length > 0) {
      fields.push({ key: JSON.stringify(path), path, kind: 'array', label: parentLabel, description: joinDescriptions(parentDescription, schemaDescription(object)), required: requiredKeys.has(path[path.length - 1]), text: '', checked: false, options: [], selectedIndex: 0, items: values.map((_, index) => index) })
      values.forEach((item, index) => {
        const itemSchema = object.items
        const resolvedItem = resolve(itemSchema, root)
        const itemRequired = new Set(Array.isArray(resolvedItem.required) ? resolvedItem.required.filter((entry): entry is string => typeof entry === 'string') : [])
      addFields(itemSchema, item, root, [...path, String(index)], `${parentLabel}[${index + 1}]`, itemRequired, fields, depth + 1, joinDescriptions(parentDescription, schemaDescription(object)))
      })
    }
    return
  }
  if (path.length === 0)
    return
  const renderedKind: NativeSchemaFieldKind = kind === 'object' ? 'json' : kind as NativeSchemaFieldKind
  const options = renderedKind === 'enum' ? optionsFor(object, root) : []
  const currentValue = value === undefined ? object.default : value
  fields.push({
    key: JSON.stringify(path), path, kind: renderedKind, label: parentLabel || 'plugin_config', description: joinDescriptions(parentDescription, schemaDescription(object)),
    required: requiredKeys.has(path[path.length - 1]),
    text: renderedKind === 'json' ? format(currentValue) : typeof currentValue === 'string' ? currentValue : currentValue === undefined ? '' : String(currentValue),
    checked: currentValue === true, options,
    selectedIndex: Math.max(0, options.findIndex(option => option.valueJson === JSON.stringify(currentValue))),
  })
}

export function buildNativeSchemaFields(schema: unknown, value: unknown): { value: Record<string, unknown>, fields: NativeSchemaField[] } {
  const root = schema
  const initialized = withDefaults(schema, value, root)
  const fields: NativeSchemaField[] = []
  const object = resolve(schema, root)
  const required = new Set(Array.isArray(object.required) ? object.required.filter((item): item is string => typeof item === 'string') : [])
  addFields(schema, initialized, root, [], '', required, fields, 0)
  return { value: record(initialized) ?? {}, fields }
}

function writePath(value: unknown, path: string[], next: unknown): unknown {
  if (path.length === 0)
    return clone(next)
  const [key, ...rest] = path
  if (Array.isArray(value)) {
    const result = [...value]
    const index = Number(key)
    result[index] = writePath(result[index], rest, next)
    return result
  }
  const source = record(value) ?? {}
  const result = clone(source)
  result[key] = writePath(source[key], rest, next)
  return result
}

export function updateNativeSchemaField(value: Record<string, unknown>, field: NativeSchemaField, raw: string | boolean): Record<string, unknown> {
  let next: unknown = raw
  if (field.kind === 'number' || field.kind === 'integer') {
    const text = String(raw).trim()
    const number = text ? Number(text) : undefined
    if (number !== undefined && (!Number.isFinite(number) || number < 0 || (field.kind === 'integer' && !Number.isInteger(number))))
      throw new Error('Invalid numeric value')
    next = number
  }
  else if (field.kind === 'enum') {
    const option = field.options.find(item => item.valueJson === String(raw))
    if (option)
      next = JSON.parse(option.valueJson) as unknown
  }
  else if (field.kind === 'json') {
    next = JSON.parse(String(raw)) as unknown
  }
  return writePath(value, field.path, next) as Record<string, unknown>
}

function schemaAtPath(schema: unknown, path: string[], root: unknown): Record<string, unknown> {
  let current = resolve(schema, root)
  for (const key of path) {
    current = kindFor(current, root) === 'array' ? resolve(current.items, root) : resolve(record(current.properties)?.[key], root)
  }
  return current
}

function valueAtPath(value: unknown, path: string[]): unknown {
  return path.reduce<unknown>((current, key) => Array.isArray(current) ? current[Number(key)] : record(current)?.[key], value)
}

export function addNativeSchemaArrayItem(schema: unknown, value: Record<string, unknown>, path: string[]): Record<string, unknown> {
  const arraySchema = schemaAtPath(schema, path, schema)
  if (kindFor(arraySchema, schema) !== 'array')
    throw new Error('Schema field is not an array')
  const itemsSchema = resolve(arraySchema.items, schema)
  const itemKind = kindFor(itemsSchema, schema)
  const item = itemsSchema.default !== undefined ? clone(itemsSchema.default)
    : itemKind === 'object' ? withDefaults(itemsSchema, {}, schema)
      : itemKind === 'array' ? []
        : itemKind === 'boolean' ? false
          : itemKind === 'enum' ? withDefaults(itemsSchema, undefined, schema)
            : itemKind === 'number' || itemKind === 'integer' ? null
              : itemKind === 'string' ? '' : {}
  const current = valueAtPath(value, path)
  const next = Array.isArray(current) ? [...current, item] : [item]
  return writePath(value, path, next) as Record<string, unknown>
}

export function removeNativeSchemaArrayItem(value: Record<string, unknown>, path: string[], index: number): Record<string, unknown> {
  const current = valueAtPath(value, path)
  if (!Array.isArray(current) || !Number.isInteger(index) || index < 0 || index >= current.length)
    return value
  return writePath(value, path, current.filter((_, itemIndex) => itemIndex !== index)) as Record<string, unknown>
}


export function validateNativeSchemaFields(fields: NativeSchemaField[]): boolean {
  return fields.every((field) => {
    if (field.kind === 'number' || field.kind === 'integer') {
      if (!field.text.trim())
        return !field.required
      const value = Number(field.text)
      return Number.isFinite(value) && value >= 0 && (field.kind !== 'integer' || Number.isInteger(value))
    }
    if (field.kind === 'string')
      return !field.required || field.text.trim().length > 0
    if (field.kind === 'enum')
      return !field.required || field.options[field.selectedIndex] !== undefined
    if (field.kind === 'array')
      return true
    if (field.kind === 'json') {
      if (!field.text.trim())
        return !field.required
      try { JSON.parse(field.text); return true }
      catch { return false }
    }
    return true
  })
}
