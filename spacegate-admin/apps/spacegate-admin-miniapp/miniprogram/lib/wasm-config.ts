import { parse, stringify } from 'yaml'
import { isRecord } from './api'

/** Parse the object-only YAML shape used by the shared Wasm binding editor. */
export function parseMiniWasmYaml(text: string): Record<string, unknown> {
  const value: unknown = text.trim() ? parse(text) : {}
  if (!isRecord(value))
    throw new Error('YAML config must be an object')
  return value
}

export function stringifyMiniWasmYaml(value: Record<string, unknown>): string {
  return stringify(value)
}

/** The shared editor treats XML as an opaque string and only rejects blanks. */
export function validateMiniWasmXml(text: string): string {
  if (!text.trim())
    throw new Error('XML config must not be empty')
  return text
}
