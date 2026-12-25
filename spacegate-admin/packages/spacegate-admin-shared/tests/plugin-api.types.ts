import type { AdminContractExtension, AppEchoInput, AppEchoOutput, AppInfoOutput } from 'spacegate-admin-contract'
import type { AdminUiPluginEditorProps, AdminUiPluginPageProps, EditorFeedbackProps, JsonRecord, ManagementStore, PluginEditorProps, SpacegateAdminUiPlugin } from 'spacegate-admin-shared'
import { appContract } from 'spacegate-admin-contract'
import { ADMIN_PLUGIN_CONTRACT_VERSION, callPluginApi, createPluginApiClient } from 'spacegate-admin-shared'
import { expectTypeOf } from 'vitest'

const contract = { example: { nested: { echo: appContract.echo }, info: appContract.info } } satisfies AdminContractExtension
const plugin = { id: 'example', contract, contractVersion: ADMIN_PLUGIN_CONTRACT_VERSION } satisfies SpacegateAdminUiPlugin

export function checkPluginApiTypes() {
  const api = createPluginApiClient(plugin.contract)
  expectTypeOf(api.example.nested.echo).parameter(0).toEqualTypeOf<AppEchoInput>()
  expectTypeOf(api.example.nested.echo).returns.resolves.toMatchTypeOf<AppEchoOutput>()
  expectTypeOf(api.example.info()).resolves.toMatchTypeOf<AppInfoOutput>()
  expectTypeOf(api.app.info()).resolves.toMatchTypeOf<AppInfoOutput>()
  const result = callPluginApi(plugin.contract, client => client.example.nested.echo({ message: 'example' }))
  expectTypeOf(result).resolves.toMatchTypeOf<AppEchoOutput>()
  expectTypeOf<AdminUiPluginPageProps['store']>().toEqualTypeOf<ManagementStore>()
  expectTypeOf<AdminUiPluginEditorProps['spec']>().toEqualTypeOf<JsonRecord>()
  expectTypeOf<EditorFeedbackProps['store']>().toEqualTypeOf<ManagementStore>()
  expectTypeOf<PluginEditorProps['store']>().toEqualTypeOf<ManagementStore>()
}
