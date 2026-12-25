import type { SpacegateAdminServerPlugin, SpacegateAdminServerPluginContext } from '../../plugin-extension.js'
import type { SpacegateUpstreamClient } from '../upstream/spacegate-upstream-client.js'
import type { CreateAppProceduresOptions } from './app-procedures.js'
import { mergeAdminContractExtensions } from 'spacegate-admin-contract'
import { createSpacegateUpstreamClient } from '../upstream/spacegate-upstream-client.js'
import { createAdminProcedures, createAuthProcedures, createProfileProcedures } from './admin-procedures.js'
import { createAppProcedures } from './app-procedures.js'
import { createSpacegateProcedures } from './spacegate-procedures.js'

// @hai-generator:procedures:imports

export interface CreateServerProceduresOptions {
  readonly app: CreateAppProceduresOptions
  readonly plugins?: readonly SpacegateAdminServerPlugin[]
  readonly pluginContext?: SpacegateAdminServerPluginContext
  readonly spacegateClient?: SpacegateUpstreamClient
}

/** 工程级 procedures 聚合入口；后续增加领域时在这里追加即可。 */
export function createServerProcedures(options: CreateServerProceduresOptions) {
  // 上游客户端在 App 装配时创建一次，复用进程内 JWT 与最近版本快照。
  const spacegateClient = options.spacegateClient ?? createSpacegateUpstreamClient()
  const base = {
    // @hai-generator:procedures:entries
    app: createAppProcedures(options.app),
    iam: { auth: createAuthProcedures() },
    admin: createAdminProcedures(),
    profile: createProfileProcedures(),
    spacegate: createSpacegateProcedures(spacegateClient),
  }
  const extensions = (options.plugins ?? []).map((plugin) => {
    if (!options.pluginContext)
      throw new Error(`Admin plugin ${plugin.id} requires a server context`)
    const expected = new Set(Object.keys(plugin.contract))
    const procedures = plugin.createProcedures(options.pluginContext)
    const actual = Object.keys(procedures)
    const reserved = actual.find(namespace => Object.hasOwn(base, namespace))
    if (reserved)
      throw new Error(`Admin plugin ${plugin.id} returned a reserved procedure namespace: ${reserved}`)
    if (actual.length !== expected.size || actual.some(namespace => !expected.has(namespace)))
      throw new Error(`Admin plugin ${plugin.id} procedure namespaces must match contract: expected [${[...expected].join(', ')}], received [${actual.join(', ')}]`)
    return procedures
  })
  return { ...base, ...mergeAdminContractExtensions(extensions) }
}
