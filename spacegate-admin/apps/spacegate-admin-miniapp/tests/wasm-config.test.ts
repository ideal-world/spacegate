import { expect, it } from 'vitest'
import { parseMiniWasmYaml, stringifyMiniWasmYaml, validateMiniWasmXml } from '../miniprogram/lib/wasm-config'

it('parses and serializes a YAML object without converting it to a scalar or array', () => {
  const value = parseMiniWasmYaml('limit: 3\nmode: strict\n')
  expect(value).toEqual({ limit: 3, mode: 'strict' })
  expect(parseMiniWasmYaml(stringifyMiniWasmYaml(value))).toEqual(value)
})

it('rejects YAML scalars and arrays as Wasm runtime configuration', () => {
  expect(() => parseMiniWasmYaml('- one\n- two\n')).toThrow('YAML config must be an object')
  expect(() => parseMiniWasmYaml('false')).toThrow('YAML config must be an object')
})

it('preserves XML as raw text and rejects empty XML', () => {
  const xml = '<config><limit>3</limit></config>'
  expect(validateMiniWasmXml(xml)).toBe(xml)
  expect(() => validateMiniWasmXml('  ')).toThrow('XML config must not be empty')
})
