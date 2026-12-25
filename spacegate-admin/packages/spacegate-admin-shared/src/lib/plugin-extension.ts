import type { ADMIN_PLUGIN_CONTRACT_VERSION, AdminContractExtension } from 'spacegate-admin-contract'
import type { Component } from 'svelte'
import type { ManagementApiOptions } from './api/api-client.js'
import type { JsonRecord, PluginInstance } from './spacegate/model.js'
import type { ManagementStore } from './stores/management-store.svelte.js'

export interface EditorFeedbackProps {
  store: ManagementStore
  active: boolean
  prefix: string
  discardOpen?: boolean
  discardMessage?: string
  ondiscard: () => void
  /** 纯操作反馈只需确认，不显示编辑草稿的放弃按钮。 */
  onacknowledge?: () => void
}

export interface PluginEditorProps {
  store: ManagementStore
  open?: boolean
  /** 在绑定对话框中复用表单，不再创建第二个浮层。 */
  embedded?: boolean
  /** 外层绑定字段校验未通过时禁止保存。 */
  saveDisabled?: boolean
  instanceKey?: string | null
  /** 新建入口固定的插件代码；不读取其他页面的共享选择状态。 */
  createCode?: string
  /** 资源编辑器创建实例时沿用所属草稿读取的版本。 */
  createVersion?: number
  editVersion?: number
  bindingPriority?: number | null
  onbindingprioritysave?: (priority: number) => void
  /** 新建成功后回传实例引用，调用方可以立即把它加入插件链。 */
  oncreated?: (instance: PluginInstance, version: number) => void
  onupdated?: (instance: PluginInstance, previousVersion: number, version: number) => Promise<void>
}

export interface AdminUiPluginPageProps {
  readonly store: ManagementStore
  readonly apiClient: typeof import('./api/api-client.js').managementApi
  readonly pluginId: string
}

export interface AdminUiPluginPage {
  readonly id: string
  readonly path?: string
  readonly nav: { readonly label: () => string, readonly icon: string, readonly requiresAdmin?: boolean, readonly order?: number, readonly insertAfter?: string }
  readonly component: () => Promise<{ default: Component<AdminUiPluginPageProps> }> | Component<AdminUiPluginPageProps>
}

export interface AdminUiPluginEditorProps {
  readonly spec: JsonRecord
  readonly schema: unknown
  readonly store: ManagementStore
  readonly readonly?: boolean
  readonly onchange: (spec: JsonRecord) => void
  readonly onvaliditychange: (valid: boolean) => void
}

export interface AdminUiPluginEditor {
  readonly pluginCode: string
  readonly component: Component<AdminUiPluginEditorProps>
  readonly validate?: (spec: JsonRecord, context: { readonly schema: unknown }) => string | null
}

export interface AdminUiPluginSchemaPatch {
  readonly pluginCode: string
  readonly patch: (schema: JsonRecord) => JsonRecord
}

export interface SpacegateAdminUiPlugin {
  readonly id: string
  readonly contractVersion: typeof ADMIN_PLUGIN_CONTRACT_VERSION
  readonly contract?: AdminContractExtension
  readonly pages?: readonly AdminUiPluginPage[]
  readonly pluginEditors?: readonly AdminUiPluginEditor[]
  readonly pluginSchemaPatches?: readonly AdminUiPluginSchemaPatch[]
  readonly messages?: Record<string, unknown>
}

export interface AdminWorkspacePluginOptions {
  readonly plugins?: readonly SpacegateAdminUiPlugin[]
  readonly apiOptions?: ManagementApiOptions
}

export function pluginPages(plugins: readonly SpacegateAdminUiPlugin[]): AdminUiPluginPage[] {
  return plugins.flatMap(plugin => plugin.pages ?? [])
}
