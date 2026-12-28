<script lang="ts">
  import type { PluginInstance } from '../../spacegate/model.js'
  import type { ManagementStore } from '../../stores/management-store.svelte.js'
  import { Alert, FormField, Modal, Tabs } from '@h-ai/ui/components/compounds/index'
  import { Button, Input } from '@h-ai/ui/components/primitives/index'
  import { onDestroy, untrack } from 'svelte'
  import { stringify } from 'yaml'
  import * as m from '../../paraglide/messages.js'
  import { asRecord, cloneRecord, cloneValue, readRecord, readString } from '../../spacegate/model.js'
  import { createWasmBindingConfig, parseWasmYaml, resolveWasmBindingInstance } from '../../spacegate/wasm-binding.js'
  import { missingRequiredPaths } from '../../spacegate/schema.js'
  import JsonTextarea from './JsonTextarea.svelte'
  import SchemaForm from './SchemaForm.svelte'
  import EditorFeedback from './EditorFeedback.svelte'

  interface Props {
    store: ManagementStore
    open?: boolean
    /** 在绑定对话框中复用表单，不再创建第二个浮层。 */
    embedded?: boolean
    /** 外层绑定字段校验未通过时禁止保存。 */
    saveDisabled?: boolean
    base: PluginInstance | null
    /** 父资源实际引用的实例；编辑旧 ID 时不能通过新 ID 反查。 */
    existingInstance?: PluginInstance | null
    scope: string
    owner: string
    /** 新建网关使用草稿名称，不能使用背景页面当前选择的网关。 */
    gatewayName?: string
    draftVersion: number
    oncreated: (instance: PluginInstance, version: number) => void
    bindingPriority?: number | null
    onbindingprioritysave?: (priority: number) => void
  }
  let { store, open = $bindable(false), embedded = false, saveDisabled = false, base, existingInstance = null, scope, owner, gatewayName, draftVersion, bindingPriority = null, onbindingprioritysave, oncreated }: Props = $props()
  const targetGateway = $derived(gatewayName ?? store.selectedGateway)
  let initialized = $state(false)
  let config = $state<Record<string, unknown>>({})
  let displayName = $state('')
  let bindingPriorityDraft = $state<number | null>(null)
  let mode = $state('default')
  let existing = $state<PluginInstance | null>(null)
  let valid = $state(true)
  let invalidFields = $state<symbol[]>([])
  function schemaValidity(id: symbol, valid: boolean) {
    invalidFields = valid ? invalidFields.filter(item => item !== id) : [...new Set([...invalidFields, id])]
  }
  let unsupportedMode = $state(false)
  let textConfig = $state('')
  let xmlConfig = $state('')
  let loading = $state(false)
  let initialDraft = $state('')
  let confirmDiscard = $state(false)
  let identityConflict = $state(false)
  let seenEpoch = $state(untrack(() => store.reloadEpoch))
  let initializationGeneration = 0
  onDestroy(() => {
    initializationGeneration++
  })
  const modes = $derived([{ key: 'default', label: m.wasm_binding_default() }, { key: 'schema', label: m.wasm_binding_schema() }, { key: 'json', label: m.wasm_binding_json() }, { key: 'yaml', label: m.wasm_binding_yaml() }, { key: 'xml', label: m.wasm_binding_xml() }])

  $effect(() => {
    if (seenEpoch !== store.reloadEpoch) {
      seenEpoch = store.reloadEpoch
      initializationGeneration++
      open = false
    }
  })

  $effect(() => {
    if (!open) {
      initializationGeneration++
      initialized = false
      return
    }
    if (!initialized && base) {
      initialized = true
      bindingPriorityDraft = bindingPriority
      void initialize(base)
    }
  })

  async function initialize(definition: PluginInstance) {
    const generation = ++initializationGeneration
    store.error = ''
    store.wasmSchema = null
    mode = 'default'
    valid = true
    invalidFields = []
    loading = true
    confirmDiscard = false
    config = {}
    textConfig = ''
    xmlConfig = ''
    existing = null
    initialDraft = draftSnapshot()
    const proposed = createWasmBindingConfig(definition, scope, owner, {}, targetGateway)
    try {
      existing = resolveWasmBindingInstance(definition, scope, owner, targetGateway, store.plugins, existingInstance?.ref)
    }
    catch {
      existing = null
      identityConflict = true
      store.error = m.wasm_binding_identity_conflict()
      loading = false
      return
    }
    displayName = existing?.displayName ?? proposed.displayName ?? ''
    identityConflict = false
    const previousMode = existing?.spec.binding_config_mode
    const previousConfig = existing?.spec.plugin_config ?? existing?.spec.default_config ?? definition.spec.plugin_config ?? definition.spec.default_config
    unsupportedMode = previousMode === 'xml' ? typeof previousConfig !== 'string' : (previousConfig !== undefined && asRecord(previousConfig) === null)
    if (previousMode === 'schema' || previousMode === 'json' || previousMode === 'yaml' || previousMode === 'xml')
      mode = previousMode
    config = cloneRecord(previousConfig)
    xmlConfig = mode === 'xml' && typeof previousConfig === 'string' ? previousConfig : ''
    textConfig = mode === 'xml' ? xmlConfig : stringify(config)
    // 在异步加载 Schema 前固定初始快照，不能把等待期间的用户输入当作初始值。
    initialDraft = draftSnapshot()
    const id = definition.ref
    if (id.kind === 'named')
      await store.loadWasmSchema(id)
    if (!open || generation !== initializationGeneration)
      return
    loading = false
  }

  function draftSnapshot(): string {
    return JSON.stringify([mode, config, textConfig, xmlConfig, displayName])
  }

  export function requestClose() {
    if (store.saving) {
      open = true
      return
    }
    if (!valid || invalidFields.length > 0 || draftSnapshot() !== initialDraft) {
      open = true
      confirmDiscard = true
      return
    }
    open = false
  }

  function changeMode(value: string) {
    if ((!valid && mode !== 'xml') || invalidFields.length > 0) {
      store.error = m.wasm_binding_mode_change_blocked()
      return
    }
    store.error = ''
    if (value === 'default') {
      copyDefaults()
      return
    }
    if (value === 'yaml')
      textConfig = stringify(config)
    if (value === 'xml')
      textConfig = xmlConfig
    mode = value
    valid = value !== 'xml' || textConfig.trim().length > 0
  }

  /** 显式重新复制当前定义的默认配置；未保存前只替换本地草稿。 */
  function copyDefaults() {
    const defaults = base?.spec.plugin_config ?? base?.spec.default_config ?? {}
    if (!asRecord(defaults)) {
      store.error = m.wasm_binding_unsupported()
      return
    }
    config = cloneRecord(defaults)
    textConfig = stringify(config)
    mode = 'default'
    valid = true
    unsupportedMode = false
    invalidFields = []
  }

  function updateText(value: string) {
    textConfig = value
    if (mode === 'xml') {
      xmlConfig = value
      valid = value.trim().length > 0
      return
    }
    try {
      config = parseWasmYaml(value)
      valid = true
    }
    catch { valid = false }
  }

  async function save() {
    if (saveDisabled)
      return
    if (!base || store.saving || loading)
      return
    if (!valid || invalidFields.length > 0 || unsupportedMode || identityConflict) {
      store.error = identityConflict ? m.wasm_binding_identity_conflict() : unsupportedMode ? m.wasm_binding_unsupported() : m.editor_field_error({ field: m.plugin_runtime_spec(), message: m.editor_invalid_fields() })
      return
    }
    const runtimeConfig = mode === 'xml' ? textConfig.trim() : cloneValue(config)
    const missing = store.wasmSchema && mode !== 'xml' ? missingRequiredPaths(store.wasmSchema, runtimeConfig) : []
    if (missing.length > 0) {
      store.error = m.schema_required_fields({ fields: missing.join(', ') })
      return
    }
    const proposed = createWasmBindingConfig(base, scope, owner, runtimeConfig, targetGateway)
    proposed.displayName = displayName.trim()
    if (existing) {
      proposed.id = existing.ref
      proposed.spec = {
        ...cloneRecord(existing.spec),
        default_config: cloneValue(runtimeConfig),
        plugin_config: cloneValue(runtimeConfig),
        binding_config_mode: mode,
      }
    }
    else {
      proposed.spec = { ...cloneRecord(proposed.spec), binding_config_mode: mode }
    }
    if (await store.savePlugin(!existing, proposed, draftVersion)) {
      const saved: PluginInstance = {
        ref: proposed.id,
        displayName: proposed.displayName ?? '',
        spec: cloneRecord(proposed.spec),
        raw: {},
      }
      open = false
      if (bindingPriorityDraft !== null)
        onbindingprioritysave?.(bindingPriorityDraft)
      oncreated(saved, store.pluginEditVersion)
    }
  }
</script>

{#snippet editorBody()}
  <div class="flex min-h-0 flex-1 flex-col gap-4" data-testid="wasm-binding-editor">
    <EditorFeedback {store} active={open} prefix="wasm" bind:discardOpen={confirmDiscard} ondiscard={() => { open = false }} />
    <div class="min-h-0 flex-1 space-y-4 overflow-y-auto">

      <p class="text-sm text-base-content/70">{m.wasm_binding_description({ owner })}</p>
      {#if unsupportedMode}<Alert variant="info" class="border-warning/40 bg-warning/10 text-base-content">{m.wasm_binding_unsupported()}</Alert>{/if}
      {#if identityConflict}<Alert variant="info" class="border-error/40 bg-error/10 text-error">{m.wasm_binding_identity_conflict()}</Alert>{/if}
      <section class="grid gap-3 rounded-xl border border-base-content/10 bg-base-200/30 p-3 sm:grid-cols-3" data-testid="wasm-binding-summary">
        <FormField label={m.plugin_image_url()}>
          <p class="break-all font-mono text-xs">{readString(base?.spec ?? {}, 'image_url') || readString(base?.spec ?? {}, 'url') || m.no_data()}</p>
        </FormField>
        <FormField label={m.wasm_runtime_plugin_name()}>
          <p class="break-all text-sm">{readString(base?.spec ?? {}, 'plugin_name') || m.no_data()}</p>
        </FormField>
          <FormField label={m.wasm_failure_open()}>
          <p class="text-sm">{readString(base?.spec ?? {}, 'fail_strategy') || m.no_data()}</p>
        </FormField>
      </section>
      <FormField label={m.plugin_display_name()}>
        <Input bind:value={displayName} data-testid="wasm-binding-display-name" />
        <p class="mt-1 text-xs text-base-content/50">{m.plugin_binding_shared_name_hint()}</p>
      </FormField>
      {#if bindingPriorityDraft !== null}
        <FormField class="max-w-56" label={m.binding_priority()}>
          <Input type="number" step={1} min={-2147483648} max={2147483647} value={String(bindingPriorityDraft)} disabled={store.saving} data-testid="binding-priority" oninput={(event) => { bindingPriorityDraft = Math.min(2147483647, Math.max(-2147483648, Math.trunc(Number(event.currentTarget.value) || 0))) }} />
        </FormField>
      {/if}
      <Tabs items={modes} active={mode} onchange={changeMode} />
      {#if mode === 'default'}
        <p class="text-sm text-base-content/60">{m.wasm_binding_default_hint()}</p>
        <Button size="sm" variant="outline" disabled={store.saving || loading} onclick={copyDefaults} data-testid="wasm-copy-defaults">{m.wasm_binding_copy_defaults()}</Button>
      {:else if mode === 'schema' && asRecord(store.wasmSchema) && Object.keys(readRecord(asRecord(store.wasmSchema), 'properties') ?? {}).length > 0}
        <SchemaForm schema={store.wasmSchema} value={config} onvaliditychange={schemaValidity} onchange={(value) => { config = cloneRecord(value) }} />
      {:else if mode === 'yaml' || mode === 'xml'}
        <textarea class="textarea textarea-bordered min-h-64 w-full font-mono" value={textConfig} oninput={event => updateText(event.currentTarget.value)} aria-label={mode === 'yaml' ? m.wasm_binding_yaml() : m.wasm_binding_xml()}></textarea>
        {#if !valid}<p class="text-sm text-error" role="alert">{m.wasm_binding_invalid_text()}</p>{/if}
      {:else}
        {#if mode === 'schema'}<Alert variant="info" class="border-warning/40 bg-warning/10 text-base-content">{m.plugin_no_schema()}</Alert>{/if}
        <JsonTextarea value={config} validate={value => asRecord(value) !== null} onchange={(value) => {
          config = cloneRecord(value)
        }} onvaliditychange={(value) => {
          valid = value
        }} />
      {/if}
    </div>
    <div class="bg-base-100 flex shrink-0 justify-end gap-2 border-t border-base-content/10 pt-3">
      <Button variant="ghost" disabled={store.saving} onclick={requestClose}>{m.cancel()}</Button>
      <Button variant="primary" loading={store.saving} disabled={saveDisabled || loading} onclick={() => void save()} data-testid="wasm-binding-save">{m.save()}</Button>
    </div>
  </div>
{/snippet}

{#if embedded}
  {@render editorBody()}
{:else if open && bindingPriorityDraft !== null}
  <Modal bind:open title={m.binding_detail_title()} size="lg" width="min(48rem, calc(100vw - clamp(2rem, 5.2vw, 4rem)))" height="calc(100dvh - 4rem)" bodyOverflow="hidden" bodyClass="flex min-w-0 flex-col" closeOnBackdrop={!store.saving} closeOnEscape={!store.saving} onclose={requestClose} data-testid="plugin-binding-detail">
    {@render editorBody()}
  </Modal>
{:else if open}
  <Modal bind:open title={m.wasm_binding_title()} size="3xl" width="min(48rem, calc(100vw - clamp(2rem, 5.2vw, 4rem)))" height="calc(100dvh - 4rem)" bodyOverflow="hidden" bodyClass="flex min-w-0 flex-col" closeOnEscape={!store.saving} closeOnBackdrop={!store.saving} onclose={requestClose}>
    {@render editorBody()}
  </Modal>
{/if}
