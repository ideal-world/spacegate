import type { JsonRecord } from './model.js'

const knownOciAuthFields = new Set(['registry', 'username', 'password', 'bearer_token', 'identity_token'])

/** Keep the legacy Wasm form's trim and empty-value semantics for credentials and headers. */
export function normalizeWasmAuth(
  ociAuth: JsonRecord,
  headers: Array<{ name: string, value: string }>,
): { ociAuth: JsonRecord | undefined, httpHeaders: Record<string, string> } {
  const normalizedOciAuth = Object.fromEntries(Object.entries(ociAuth).map(([key, value]) => [
    key,
    knownOciAuthFields.has(key) && typeof value === 'string' ? value.trim() : value,
  ]))
  const hasOciAuthValues = Object.entries(normalizedOciAuth).some(([key, value]) =>
    !knownOciAuthFields.has(key) || (typeof value === 'string' && value.length > 0),
  )
  const httpHeaders = Object.fromEntries(headers
    .filter(item => item.name.trim() && item.value.trim())
    .map(item => [item.name.trim(), item.value.trim()]))

  return {
    ociAuth: hasOciAuthValues ? normalizedOciAuth : undefined,
    httpHeaders,
  }
}
