import { expect, it } from 'vitest'
import { buildPluginAttributeRows, filterPluginAttributeRows, filterPluginInstanceRows } from '../miniprogram/lib/plugin-attributes'

it('maps native plugin metadata and falls back to the code when title or optional metadata is absent', () => {
  expect(buildPluginAttributeRows([
    { code: 'auth', mono: false, meta: { title: '  Auth Gateway  ', version: '1.2.3', description: 'Token checks', authors: ['Team'], homepage: 'https://example.com', repository: 'https://github.com/example/auth' } },
    { code: 'single', mono: true, meta: {} },
    { code: 'wasm.ext', mono: false, meta: { title: 'Wasm extension' } },
  ])).toEqual([
    { code: 'auth', title: 'Auth Gateway', version: '1.2.3', description: 'Token checks', authors: 'Team', homepage: 'https://example.com', repository: 'https://github.com/example/auth', mono: false },
    { code: 'single', title: 'single', version: '', description: '', authors: '', homepage: '', repository: '', mono: true },
  ])
})

it('searches native plugin metadata by code or description and instances by identity or display name', () => {
  const attributes = buildPluginAttributeRows([
    { code: 'auth', mono: false, meta: { title: 'Authentication', description: 'Checks bearer tokens' } },
    { code: 'metrics', mono: false, meta: { description: 'Exports counters' } },
  ])
  const instances = [
    { code: 'auth', name: 'primary', displayName: 'Production auth', preview: '{}' },
    { code: 'metrics', name: 'edge', displayName: 'Edge metrics', preview: '{}' },
  ]

  expect(filterPluginAttributeRows(attributes, 'BEARER').map(row => row.code)).toEqual(['auth'])
  expect(filterPluginAttributeRows(attributes, 'metr').map(row => row.code)).toEqual(['metrics'])
  expect(filterPluginAttributeRows(attributes, '   ')).toHaveLength(2)
  expect(filterPluginInstanceRows(instances, 'production').map(row => row.name)).toEqual(['primary'])
  expect(filterPluginInstanceRows(instances, 'edge').map(row => row.name)).toEqual(['edge'])
})
