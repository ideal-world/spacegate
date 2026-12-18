import { expect, it } from 'vitest'
import { buildRouteRows, filterRouteRows } from '../miniprogram/lib/route-search'

it('builds structured route list summaries without replacing searchable config', () => {
  const rows = buildRouteRows([{
    name: 'api',
    route: {
      route_name: 'api',
      hostnames: ['api.example.com'],
      priority: 7,
      plugins: [{ code: 'auth' }],
      rules: [{
        matches: [{ path: { kind: 'Prefix', value: '/v1' } }],
        backends: [
          { host: { kind: 'Host', host: '10.0.0.4' }, port: 8080 },
          { host: { kind: 'Host', host: '10.0.0.5' }, port: 8081 },
        ],
      }],
    },
  }])

  expect(filterRouteRows(rows, 'API.EXAMPLE.COM')).toEqual(rows)
  expect(filterRouteRows(rows, '/v1')).toEqual(rows)
  expect(filterRouteRows(rows, '10.0.0.4')).toEqual(rows)
  expect(rows[0]).toMatchObject({
    name: 'api',
    type: 'HTTP',
    hostnames: 'api.example.com',
    match: 'Prefix /v1',
    backend: '10.0.0.4:8080  +1 more',
    priority: '7',
    pluginCount: '1',
  })
  expect(rows[0].searchText).toContain('api.example.com')

  expect(buildRouteRows([{ name: 'wildcard', route: { rules: [] } }])[0]).toMatchObject({
    hostnames: '*',
    match: '*',
    backend: '—',
  })
})

it('filters routes by name and full route config without exposing the search blob in the list', () => {
  const rows = [
    { name: 'api', preview: 'HTTP route', searchText: '{"hostnames":["api.example.com"],"backends":[{"address":"10.0.0.4:8080"}]}' },
    { name: 'admin', preview: 'HTTP route', searchText: '{"hostnames":["admin.example.com"]}' },
  ]
  expect(filterRouteRows(rows, '10.0.0.4')).toEqual([rows[0]])
  expect(filterRouteRows(rows, 'API')).toEqual([rows[0]])
  expect(filterRouteRows(rows, '')).toEqual(rows)
})
