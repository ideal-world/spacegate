export interface PluginAttributeRow {
  code: string
  title: string
  version: string
  description: string
  authors: string
  homepage: string
  repository: string
  mono: boolean
}

export interface PluginInstanceSearchRow {
  code: string
  name: string
  displayName: string
  preview: string
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function authorsText(value: unknown): string {
  if (Array.isArray(value))
    return value.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean).join(', ')
  return text(value)
}

/** Project native plugin metadata into stable display values; Wasm extensions have their own editor. */
export function buildPluginAttributeRows(values: unknown[]): PluginAttributeRow[] {
  return values.flatMap((value): PluginAttributeRow[] => {
    const item = record(value)
    const code = text(item.code)
    const normalizedCode = code.toLowerCase()
    if (!code || normalizedCode === 'wasm' || normalizedCode.startsWith('wasm.') || normalizedCode.startsWith('wasm-'))
      return []
    const meta = record(item.meta)
    return [{
      code,
      title: text(meta.title) || code,
      version: text(meta.version),
      description: text(meta.description),
      authors: authorsText(meta.authors),
      homepage: text(meta.homepage),
      repository: text(meta.repository),
      mono: item.mono === true,
    }]
  })
}

export function filterPluginAttributeRows(rows: PluginAttributeRow[], query: string): PluginAttributeRow[] {
  const normalized = query.trim().toLocaleLowerCase()
  if (!normalized)
    return rows
  return rows.filter(row => row.code.toLocaleLowerCase().includes(normalized)
    || row.description.toLocaleLowerCase().includes(normalized))
}

export function filterPluginInstanceRows<T extends PluginInstanceSearchRow>(rows: T[], query: string): T[] {
  const normalized = query.trim().toLocaleLowerCase()
  if (!normalized)
    return rows
  return rows.filter(row => row.code.toLocaleLowerCase().includes(normalized)
    || row.name.toLocaleLowerCase().includes(normalized)
    || row.displayName.toLocaleLowerCase().includes(normalized)
    || row.preview.toLocaleLowerCase().includes(normalized))
}
