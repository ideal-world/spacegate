import type { AnyContractRouter } from '@orpc/contract'
import type { AppInfoOutputData } from './app-schemas.js'

export const ADMIN_PLUGIN_CONTRACT_VERSION = 1 as const

/** 插件可挂载的 contract 顶层命名空间；这些名字由管理底座独占。 */
export const RESERVED_ADMIN_CONTRACT_NAMESPACES = ['app', 'iam', 'admin', 'profile', 'spacegate'] as const

/** 由服务端传给插件工厂的最小稳定上下文。完整安全能力由 serv 包补充。 */
export interface AdminServerPluginContext<TSpacegateClient = unknown, TApp extends AppInfoOutputData = AppInfoOutputData> {
  readonly spacegateClient: TSpacegateClient
  readonly app: TApp
}

/** 插件 contract 必须是一个新的顶层领域，不能覆盖管理底座。 */
export type AdminContractExtension = Record<string, AnyContractRouter>

const reservedNamespaces = new Set<string>([...RESERVED_ADMIN_CONTRACT_NAMESPACES, 'init', 'close', 'config', 'isInitialized', 'auth'])

/** 校验插件 contract 的顶层命名空间，返回原对象便于在组合表达式中使用。 */
export function assertNoReservedContractNamespace<T extends AdminContractExtension>(extension: T, existing: ReadonlySet<string> = new Set()): T {
  for (const namespace of Object.keys(extension)) {
    if (reservedNamespaces.has(namespace) || Object.hasOwn(Object.prototype, namespace))
      throw new Error(`Admin plugin contract namespace is reserved: ${namespace}`)
    if (existing.has(namespace))
      throw new Error(`Admin plugin contract namespace is already registered: ${namespace}`)
  }
  return extension
}

export function mergeAdminContractExtensions(extensions: readonly AdminContractExtension[]): AdminContractExtension {
  const namespaces = new Set<string>()
  const merged: AdminContractExtension = {}
  for (const extension of extensions) {
    assertNoReservedContractNamespace(extension, namespaces)
    for (const [namespace, router] of Object.entries(extension)) {
      namespaces.add(namespace)
      merged[namespace] = router
    }
  }
  return merged
}

export function validateAdminPlugins(plugins: readonly {
  readonly id: string
  readonly contractVersion: typeof ADMIN_PLUGIN_CONTRACT_VERSION
  readonly contract?: AdminContractExtension
}[]): AdminContractExtension {
  const ids = new Set<string>()
  for (const plugin of plugins) {
    if (!plugin.id?.trim() || ids.has(plugin.id))
      throw new Error(`Admin plugin id must be unique: ${plugin.id}`)
    ids.add(plugin.id)
    if (plugin.contractVersion !== ADMIN_PLUGIN_CONTRACT_VERSION)
      throw new Error(`Admin plugin ${plugin.id} contractVersion mismatch: expected ${ADMIN_PLUGIN_CONTRACT_VERSION}, received ${String(plugin.contractVersion)}`)
  }
  return mergeAdminContractExtensions(plugins.flatMap(plugin => plugin.contract ? [plugin.contract] : []))
}
