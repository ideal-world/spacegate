export interface RouteSearchRow {
  name: string
  preview: string
  searchText: string
}

export interface RouteListRow extends RouteSearchRow {
  type: 'HTTP' | 'MCP'
  hostnames: string
  match: string
  backend: string
  priority: string
  pluginCount: string
}

type JsonRecord = Record<string, unknown>

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {}
}

function records(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.map(record) : []
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function backendLabel(value: unknown): string {
  const backend = record(value)
  const host = record(backend.host)
  const port = typeof backend.port === 'number' ? `:${backend.port}` : ''
  if (host.kind === 'Host')
    return `${string(host.host)}${port || ':80'}`
  if (host.kind === 'K8sService')
    return `${string(host.name)}.${string(host.namespace)}${port || ':80'}`
  if (host.kind === 'File')
    return string(host.path)
  return ''
}

function routeMatch(route: JsonRecord, rules: JsonRecord[]): string {
  if (route.kind === 'MCPRoute') {
    if (route.transport === 'legacy_sse') {
      const legacy = record(route.legacy_sse)
      return [string(legacy.sse_path), string(legacy.message_path)].filter(Boolean).join(' + ') || '—'
    }
    return [string(route.transport), string(route.path)].filter(Boolean).join(' ') || '—'
  }
  if (rules.length === 0 || rules[0]?.matches === null)
    return '*'
  const matches = records(rules[0]?.matches)
  const firstMatch = record(matches[0])
  const path = record(firstMatch.path)
  let summary = string(path.value) ? `${string(path.kind) || 'Prefix'} ${string(path.value)}` : ''
  if (!summary && Array.isArray(firstMatch.method))
    summary = firstMatch.method.map(string).filter(Boolean).join(', ')
  if (!summary && Array.isArray(firstMatch.header))
    summary = `${firstMatch.header.length} header matches`
  if (!summary && Array.isArray(firstMatch.query))
    summary = `${firstMatch.query.length} query matches`
  if (!summary)
    summary = '*'
  return rules.length > 1 ? `${summary} +${rules.length - 1}` : summary
}

export function buildRouteRows(items: { name: string, route: unknown }[]): RouteListRow[] {
  return items.map(({ name, route: value }) => {
    const route = record(value)
    const isMcp = route.kind === 'MCPRoute'
    const rules = records(route.rules)
    const backends = isMcp ? records(route.backends) : rules.flatMap(rule => records(rule.backends))
    const firstBackend = backendLabel(backends[0])
    return {
      name,
      preview: JSON.stringify(route),
      searchText: JSON.stringify(route),
      type: isMcp ? 'MCP' : 'HTTP',
      hostnames: Array.isArray(route.hostnames)
        ? route.hostnames.filter((item): item is string => typeof item === 'string').join(', ') || '*'
        : '*',
      match: routeMatch(route, rules),
      backend: firstBackend ? `${firstBackend}${backends.length > 1 ? `  +${backends.length - 1} more` : ''}` : '—',
      priority: typeof route.priority === 'number' ? String(route.priority) : '—',
      pluginCount: String(records(route.plugins).length),
    }
  })
}

export function filterRouteRows<T extends RouteSearchRow>(rows: T[], query: string): T[] {
  const normalized = query.trim().toLocaleLowerCase()
  if (!normalized)
    return rows
  return rows.filter(row => `${row.name} ${row.searchText}`.toLocaleLowerCase().includes(normalized))
}
