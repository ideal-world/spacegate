type RecordValue = Record<string, unknown>

function record(value: unknown): RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {}
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function matchSummary(route: RecordValue): string {
  if (route.kind === 'MCPRoute') {
    if (route.transport === 'legacy_sse') {
      const legacy = record(route.legacy_sse)
      return `${text(legacy.sse_path) || '/sse'} + ${text(legacy.message_path) || '/message'}`
    }
    return [text(route.transport), text(route.path)].filter(Boolean).join(' ')
  }
  const rules = list(route.rules)
  if (!rules.length)
    return 'match all'
  const firstRule = record(rules[0])
  if (firstRule.matches === null)
    return rules.length > 1 ? `match all  +${rules.length - 1} more rules` : 'match all'
  const matches = list(firstRule.matches)
  const firstMatch = record(matches[0])
  const path = record(firstMatch.path)
  let summary = text(path.value) ? `${text(path.kind) || 'Prefix'} ${text(path.value)}` : ''
  if (!summary && list(firstMatch.method).length)
    summary = list(firstMatch.method).map(text).filter(Boolean).join(', ')
  if (!summary && list(firstMatch.header).length)
    summary = `${list(firstMatch.header).length} header matches`
  if (!summary && list(firstMatch.query).length)
    summary = `${list(firstMatch.query).length} query matches`
  if (!summary)
    summary = 'custom match'
  return rules.length > 1 ? `${summary}  +${rules.length - 1} more rules` : summary
}

function backendSummary(route: RecordValue): string {
  const backends = route.kind === 'MCPRoute'
    ? list(route.backends)
    : list(route.rules).flatMap(rule => list(record(rule).backends))
  const first = record(backends[0])
  const host = record(first.host)
  let label = ''
  if (host.kind === 'Host' && text(host.host))
    label = `${text(host.host)}:${typeof first.port === 'number' ? first.port : 80}`
  else if (host.kind === 'K8sService' && text(host.name))
    label = `${text(host.name)}.${text(host.namespace)}:${typeof first.port === 'number' ? first.port : 80}`
  else if (host.kind === 'File')
    label = text(host.path)
  if (!label)
    return '—'
  return backends.length > 1 ? `${label} +${backends.length - 1}` : label
}

export function buildMiniRoutePreview(items: unknown[]): { name: string, kind: 'http' | 'mcp', match: string, backend: string, priority: string }[] {
  return items.slice(0, 6).map((item) => {
    const entry = record(item)
    const route = record(entry.route)
    return {
      name: text(entry.name),
      kind: route.kind === 'MCPRoute' ? 'mcp' : 'http',
      match: matchSummary(route),
      backend: backendSummary(route),
      priority: typeof route.priority === 'number' ? String(route.priority) : '—',
    }
  })
}
