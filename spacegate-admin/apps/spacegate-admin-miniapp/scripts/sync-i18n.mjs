#!/usr/bin/env node
/**
 * 把共享翻译 JSON 复制到小程序，并合并小程序本地覆盖文案。
 *
 * 输入：
 * - `packages/spacegate-admin-shared/messages/{locale}.json`（跨端基础文案）
 * - `apps/spacegate-admin-miniapp/messages/{locale}.json`（小程序覆盖文案）
 *
 * 输出：
 * - `miniprogram/i18n/base/{locale}.json`：共享原文副本，便于比对
 * - `miniprogram/i18n/{locale}.json`：合并后的 JSON
 * - `miniprogram/i18n/messages.ts`：微信原生 TS 编译器可直接 import 的模块
 *
 * 微信小程序运行时不保证支持 JSON `require`，因此运行时代码只使用生成的
 * `messages.ts`；JSON 文件保留为可审查、可同步的源素材。
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORKSPACE_DIR = path.resolve(APP_DIR, '../..')
const SHARED_MESSAGES = path.join(WORKSPACE_DIR, 'packages/spacegate-admin-shared/messages')
const OVERLAY_MESSAGES = path.join(APP_DIR, 'messages')
const OUTPUT_DIR = path.join(APP_DIR, 'miniprogram/i18n')
const FALLBACK_LOCALE = 'zh-CN'

/** 读取并解析 JSON 对象；文件中的 `$schema` 不进入运行时。 */
async function readMessages(filePath) {
  const raw = JSON.parse(await readFile(filePath, 'utf8'))
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(`${filePath} must contain a JSON object`)
  delete raw.$schema
  return raw
}

async function readOptionalMessages(filePath) {
  try {
    return await readMessages(filePath)
  }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      return {}
    throw error
  }
}

function uniqueLocales(...groups) {
  return [...new Set(groups.flat())].sort((left, right) => left.localeCompare(right))
}

const sharedFiles = (await readdir(SHARED_MESSAGES)).filter(name => name.endsWith('.json'))
const overlayFiles = (await readdir(OVERLAY_MESSAGES)).filter(name => name.endsWith('.json'))
const locales = uniqueLocales(
  sharedFiles.map(name => path.basename(name, '.json')),
  overlayFiles.map(name => path.basename(name, '.json')),
)
if (!locales.includes(FALLBACK_LOCALE))
  throw new Error(`Missing fallback locale ${FALLBACK_LOCALE}`)

await mkdir(path.join(OUTPUT_DIR, 'base'), { recursive: true })
const merged = {}
for (const locale of locales) {
  const shared = await readOptionalMessages(path.join(SHARED_MESSAGES, `${locale}.json`))
  const overlay = await readOptionalMessages(path.join(OVERLAY_MESSAGES, `${locale}.json`))
  const combined = { ...shared, ...overlay }
  merged[locale] = combined
  await writeFile(path.join(OUTPUT_DIR, 'base', `${locale}.json`), `${JSON.stringify(shared, null, 2)}\n`)
  await writeFile(path.join(OUTPUT_DIR, `${locale}.json`), `${JSON.stringify(combined, null, 2)}\n`)
  console.log(`i18n ${locale}: ${Object.keys(shared).length} shared + ${Object.keys(overlay).length} overlay = ${Object.keys(combined).length}`)
}

const generated = `// 由 scripts/sync-i18n.mjs 生成，请勿手工修改；更新共享文案后运行 pnpm sync-i18n。
export const messages: Record<string, Record<string, string>> = ${JSON.stringify(merged, null, 2)}
`
await writeFile(path.join(OUTPUT_DIR, 'messages.ts'), generated)
console.log(`Wrote ${path.relative(APP_DIR, path.join(OUTPUT_DIR, 'messages.ts'))} (${locales.length} locales)`)
