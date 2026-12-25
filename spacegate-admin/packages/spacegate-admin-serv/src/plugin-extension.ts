import type { ServContext } from '@h-ai/serv'
import type { ADMIN_PLUGIN_CONTRACT_VERSION, AdminContractExtension, AdminServerPluginContext, AppInfoOutputData } from 'spacegate-admin-contract'
import type { SpacegateUpstreamClient } from './server/upstream/spacegate-upstream-client.js'
import { HaiCommonError } from '@h-ai/core'
import { serv } from '@h-ai/serv'

export function requireAdmin(context: ServContext): void {
  if (!context?.session)
    throw Object.assign(new Error(serv.m('serv_errorUnauthorized', { locale: context?.locale })), HaiCommonError.UNAUTHORIZED)
  if (!Array.isArray(context.session.roles) || !context.session.roles.includes('admin'))
    throw Object.assign(new Error(serv.m('serv_errorForbidden', { locale: context.locale })), HaiCommonError.FORBIDDEN)
}

/** 插件可接收的完整服务端安全上下文；底层 serv 仍统一处理传输、鉴权、审计和错误。 */
export interface SpacegateAdminServerPluginContext extends AdminServerPluginContext<SpacegateUpstreamClient, AppInfoOutputData> {
  readonly iam: typeof import('@h-ai/iam').iam
  readonly reldb: typeof import('@h-ai/reldb').reldb
  readonly audit: typeof import('@h-ai/audit').audit
  readonly core: typeof import('@h-ai/core').core
  readonly requireAdmin: typeof requireAdmin
}

/** 后端插件生命周期与 API 扩展契约。 */
export interface SpacegateAdminServerPlugin {
  readonly id: string
  readonly contractVersion: typeof ADMIN_PLUGIN_CONTRACT_VERSION
  readonly contract: AdminContractExtension
  readonly createProcedures: (context: SpacegateAdminServerPluginContext) => AdminContractExtension
  readonly enableMiniapp?: boolean
  readonly init?: (context: SpacegateAdminServerPluginContext) => void | Promise<void>
  readonly close?: (context: SpacegateAdminServerPluginContext) => void | Promise<void>
}
