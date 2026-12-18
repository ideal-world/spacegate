import { createECDH, randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'

// 本地联调使用现成外部中间件；配置只创建一次，不覆盖私有文件或输出凭据。
function required(name) {
  const value = process.env[name]
  if (!value)
    throw new Error(`Set ${name} for the existing external middleware before generating configuration`)
  return value
}
const target = resolve(process.argv[2] || 'deploy/spacegate-admin.env')
const key = createECDH('SM2')
key.generateKeys()
const ring = { activeKeyId: 'local-v1', keys: { 'local-v1': {
  publicKey: key.getPublicKey('hex'),
  privateKey: key.getPrivateKey('hex').padStart(64, '0'),
} } }
const values = {
  NODE_ENV: 'development',
  HAI_CORE_ENV: 'development',
  HAI_CORE_LOGGING_LEVEL: 'info',
  HAI_ADMIN_DEFAULT_PASSWORD: `Local-${randomBytes(24).toString('base64url')}!`,
  HAI_CRYPTO_TRANSPORT_SERVERKEYRING: JSON.stringify(ring),
  HAI_SPACEGATE_ADMINAK: 'spacegate-admin',
  HAI_SPACEGATE_ADMINSK: randomBytes(32).toString('hex'),
  HAI_RUST_JWT_KEY: randomBytes(32).toString('base64'),
  HAI_DB_TYPE: process.env.HAI_DB_TYPE || 'postgresql',
  HAI_DB_HOST: process.env.HAI_DB_HOST || 'host.docker.internal',
  HAI_DB_PORT: process.env.HAI_DB_PORT || '5432',
  HAI_DB_DATABASE: process.env.HAI_DB_DATABASE || 'spacegate_admin',
  HAI_DB_USER: process.env.HAI_DB_USER || 'spacegate_admin',
  HAI_DB_PASSWORD: required('HAI_DB_PASSWORD'),
  HAI_DB_SSL: process.env.HAI_DB_SSL || 'false',
  HAI_CACHE_TYPE: 'redis',
  HAI_CACHE_HOST: process.env.HAI_CACHE_HOST || 'host.docker.internal',
  HAI_CACHE_PORT: process.env.HAI_CACHE_PORT || '6379',
  HAI_CACHE_PASSWORD: process.env.HAI_CACHE_PASSWORD || '',
  HAI_CACHE_DB: process.env.HAI_CACHE_DB || '0',
  HAI_CACHE_KEYPREFIX: process.env.HAI_CACHE_KEYPREFIX || 'spacegate-admin_',
  HAI_STORAGE_TYPE: 's3',
  HAI_STORAGE_ENDPOINT: required('HAI_STORAGE_ENDPOINT'),
  HAI_STORAGE_BUCKET: required('HAI_STORAGE_BUCKET'),
  HAI_STORAGE_REGION: process.env.HAI_STORAGE_REGION || 'us-east-1',
  HAI_STORAGE_ACCESSKEYID: required('HAI_STORAGE_ACCESSKEYID'),
  HAI_STORAGE_SECRETACCESSKEY: required('HAI_STORAGE_SECRETACCESSKEY'),
  HAI_STORAGE_FORCEPATHSTYLE: process.env.HAI_STORAGE_FORCEPATHSTYLE || 'true',
}
writeFileSync(target, `# 本地联调外部中间件私有配置；禁止提交或复制到生产。\n${
  Object.entries(values).map(([name, value]) => `${name}=${value}`).join('\n')}\n`, { flag: 'wx', mode: 0o600 })
process.stdout.write(`Created local private configuration: ${target}\n`)
