<script lang="ts">
  import type { ManagementStore } from '../../stores/management-store.svelte.js'
  import { Alert, FormField, FormLayout, Modal } from '@h-ai/ui/components/compounds/index'
  import { Button, Input, Select } from '@h-ai/ui/components/primitives/index'
  import { MarkdownRenderer } from '@h-ai/ui/components/scenes/ai/index'
  import * as m from '../../paraglide/messages.js'
  import { asRecord, cloneRecord, cloneValue, readNumber, readRecord, readString } from '../../spacegate/model.js'
  import { missingRequiredPaths } from '../../spacegate/schema.js'
  import SchemaForm from './SchemaForm.svelte'

  interface Props { store: ManagementStore, open?: boolean }
  let { store, open = $bindable(false) }: Props = $props()
  const id = { code: 'wasm', kind: 'named' as const, name: 'ai-gateway-queue' }
  let initialized = $state(false)
  let ready = $state(false)
  let exists = $state(false)
  let displayName = $state('AI Gateway Queue')
  let version = $state(0)
  let spec = $state<Record<string, unknown>>({})
  let url = $state('')
  let service = $state('http://127.0.0.1:18080')
  let pluginName = $state('ai-gateway-queue')
  let failStrategy = $state('fail_close')
  let vmPool = $state(4)
  let waitVmPool = $state(4)
  let config = $state<unknown>({})
  let validation = $state('')
  let invalidFields = $state<symbol[]>([])
  let initialDraft = $state('')
  let confirmDiscard = $state(false)
  function schemaValidity(id: symbol, valid: boolean) {
    invalidFields = valid ? invalidFields.filter(item => item !== id) : [...new Set([...invalidFields, id])]
  }
  const strategies = [{ value: 'fail_close', label: 'fail_close' }, { value: 'fail_open', label: 'fail_open' }]

  $effect(() => {
    if (!open) {
      initialized = false
      return
    }
    if (!initialized) {
      initialized = true
      void load()
    }
  })

  async function load() {
    ready = false
    invalidFields = []
    confirmDiscard = false
    validation = ''
    store.error = ''
    await store.loadAiQueue()
    if (!await store.loadPlugin(id))
      return
    exists = store.plugin !== null
    displayName = store.plugin?.displayName || 'AI Gateway Queue'
    version = store.pluginEditVersion
    spec = cloneRecord(store.plugin?.spec)
    url = readString(spec, 'url')
    pluginName = readString(spec, 'plugin_name') || 'ai-gateway-queue'
    failStrategy = readString(spec, 'fail_strategy') || 'fail_close'
    service = readString(readRecord(spec, 'clusters'), 'ai-gateway-service') || 'http://127.0.0.1:18080'
    vmPool = readNumber(spec, 'vm_pool_size') ?? 4
    waitVmPool = readNumber(spec, 'wait_vm_pool_size') ?? 4
    const example = readString(asRecord(store.aiSchema), 'x-example-raw')
    let fallback: unknown = {}
    if (example) {
      try {
        fallback = JSON.parse(example)
      }
      catch {
        fallback = {}
      }
    }
    config = cloneValue(spec.plugin_config ?? fallback)
    initialDraft = draftSnapshot()
    ready = true
  }

  function draftSnapshot(): string {
    return JSON.stringify([url, service, pluginName, failStrategy, vmPool, waitVmPool, config])
  }

  function requestClose() {
    if (store.saving) {
      open = true
      return
    }
    if (invalidFields.length > 0 || (ready && draftSnapshot() !== initialDraft)) {
      open = true
      confirmDiscard = true
      return
    }
    open = false
  }

  async function save() {
    if (invalidFields.length)
      return
    if (!ready || store.saving)
      return
    if (!url.trim() || !service.trim() || !pluginName.trim() || !Number.isInteger(vmPool) || vmPool < 1 || !Number.isInteger(waitVmPool) || waitVmPool < 0) {
      validation = m.ai_host_validation()
      return
    }
    const missing = store.aiSchema ? missingRequiredPaths(store.aiSchema, config) : []
    if (missing.length > 0) {
      validation = m.schema_required_fields({ fields: missing.join(', ') })
      return
    }
    const next = {
      ...spec,
      url: url.trim(),
      plugin_name: pluginName.trim(),
      fail_strategy: failStrategy,
      vm_pool_size: vmPool,
      wait_vm_pool_size: waitVmPool,
      plugin_config: cloneValue(config),
      clusters: { ...cloneRecord(spec.clusters), 'ai-gateway-service': service.trim() },
    }
    if (await store.savePlugin(!exists, { id, displayName, spec: next }, version))
      open = false
  }
</script>

<Modal bind:open title={m.ai_host_title()} size="4xl" width="min(72rem, calc(100vw - clamp(2rem, 5.2vw, 4rem)))" height="calc(100dvh - 4rem)" bodyOverflow="hidden" bodyClass="flex min-w-0 flex-col" closeOnEscape={!store.saving} closeOnBackdrop={!store.saving} onclose={requestClose}>
  <div class="flex min-h-0 flex-1 flex-col gap-4" data-testid="ai-host-editor">
    <div class="min-h-0 flex-1 space-y-4 overflow-y-auto">
      {#if confirmDiscard}
        <Alert variant="warning" data-testid="ai-host-discard-confirm">
          <p>{m.draft_discard_confirm()}</p>
          <div class="mt-2 flex gap-2">
            <Button size="sm" variant="ghost" onclick={() => { confirmDiscard = false }} data-testid="ai-host-discard-cancel">{m.cancel()}</Button>
            <Button size="sm" variant="error" onclick={() => {
              confirmDiscard = false
              open = false
            }} data-testid="ai-host-discard-apply">{m.route_discard_apply()}</Button>
          </div>
        </Alert>
      {/if}
      <Alert variant="info">{m.ai_host_reload_hint()}</Alert>
      {#if store.error}<p class="text-sm text-error" role="alert">{store.error}</p>{/if}
      {#if validation}<p class="text-sm text-error" role="alert">{validation}</p>{/if}
      <fieldset class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
        <legend class="px-1 text-sm font-semibold">{m.ai_host_runtime_group()}</legend>
      <FormLayout columns={2}>
        <FormField label={m.ai_host_url()} required><Input bind:value={url} disabled={!ready} data-testid="ai-host-url" /></FormField>
        <FormField label={m.ai_host_service()} required><Input bind:value={service} disabled={!ready} data-testid="ai-host-service" /></FormField>
        <FormField label={m.ai_host_plugin_name()} required><Input bind:value={pluginName} disabled={!ready} /></FormField>
        <FormField label={m.ai_host_fail_strategy()}><Select value={failStrategy} options={strategies} disabled={!ready} onchange={(value) => { failStrategy = value }} /></FormField>
        <FormField label={m.ai_host_vm_pool()}><Input type="number" min={1} step={1} value={String(vmPool)} oninput={(event) => { vmPool = Number(event.currentTarget.value) }} disabled={!ready} /></FormField>
        <FormField label={m.ai_host_wait_pool()}><Input type="number" min={0} step={1} value={String(waitVmPool)} oninput={(event) => { waitVmPool = Number(event.currentTarget.value) }} disabled={!ready} /></FormField>
      </FormLayout>
      </fieldset>
      {#if store.aiSchema}
        <section class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4" data-testid="ai-host-plugin-config"><h3 class="text-sm font-semibold">{m.ai_host_plugin_config()}</h3><SchemaForm schema={store.aiSchema} value={config} onvaliditychange={schemaValidity} onchange={(value) => { config = value }} /></section>
      {:else}
        <Alert variant="warning" data-testid="ai-host-schema-error">
          <p>{m.ai_host_schema_unavailable()}</p>
          <p class="mt-1 text-xs">{store.aiSchemaError}</p>
        </Alert>
      {/if}
      <section class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
        <h3 class="text-sm font-semibold">{m.ai_host_readme()}</h3>
        {#if store.aiReadmeError}
          <Alert variant="warning" data-testid="ai-host-readme-error">
            <p>{m.ai_host_readme_unavailable()}</p>
            <p class="mt-1 text-xs">{store.aiReadmeError}</p>
          </Alert>
        {:else if store.aiReadme}
          <div class="max-h-96 overflow-auto rounded-lg border border-base-content/10 p-3" data-testid="ai-host-readme">
            <MarkdownRenderer content={store.aiReadme} allowHtmlTags={false} />
          </div>
        {:else}
          <Alert variant="info">{m.ai_host_readme_empty()}</Alert>
        {/if}
      </section>
    </div>
    <div class="flex justify-end gap-2 border-t border-base-content/10 pt-3">
      <Button variant="ghost" disabled={store.saving} onclick={requestClose}>{m.cancel()}</Button>
      <Button variant="primary" disabled={!ready || invalidFields.length > 0} loading={store.saving} onclick={() => void save()} data-testid="ai-host-save">{m.save()}</Button>
    </div>
  </div>
</Modal>
