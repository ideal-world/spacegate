import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { it } from 'vitest'

it('generates external middleware configuration and preserves existing private files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spacegate-admin-env-'))
  try {
    const target = join(dir, 'admin.env')
    const env = { ...process.env, HAI_DB_PASSWORD: randomBytes(16).toString('hex'), HAI_STORAGE_ENDPOINT: 'http://s3.test:8333', HAI_STORAGE_BUCKET: 'admin-test', HAI_STORAGE_ACCESSKEYID: randomBytes(16).toString('hex'), HAI_STORAGE_SECRETACCESSKEY: randomBytes(32).toString('hex') }
    const args = ['deploy/prepare-local-env.mjs', target]
    const created = spawnSync(process.execPath, args, { env, encoding: 'utf8' })
    assert.equal(created.status, 0, created.stderr)
    const text = readFileSync(target, 'utf8')
    const values = Object.fromEntries(text.split('\n').filter(v => v && !v.startsWith('#')).map(v => [v.slice(0, v.indexOf('=')), v.slice(v.indexOf('=') + 1)]))
    assert.equal(values.HAI_DB_TYPE, 'postgresql')
    assert.equal(values.HAI_CACHE_TYPE, 'redis')
    assert.equal(values.HAI_STORAGE_TYPE, 's3')
    assert.equal(values.HAI_DB_PASSWORD, env.HAI_DB_PASSWORD)
    assert.equal(values.HAI_STORAGE_SECRETACCESSKEY, env.HAI_STORAGE_SECRETACCESSKEY)
    assert.equal(values.HAI_STORAGE_ROOT, undefined)
    assert.equal(statSync(target).mode & 0o777, 0o600)
    assert(!created.stdout.includes(env.HAI_DB_PASSWORD))
    assert.notEqual(spawnSync(process.execPath, args, { env }).status, 0)
    assert.equal(readFileSync(target, 'utf8'), text)
  }
  finally { rmSync(dir, { recursive: true, force: true }) }
})
