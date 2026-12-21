<script lang="ts">
import { Alert, FormField, FormLayout, Modal } from '@h-ai/ui/components/compounds/index'
import { Button, Input, Select } from '@h-ai/ui/components/primitives/index'
import { onMount } from 'svelte'
import * as m from '../../paraglide/messages.js'
import { queueError } from '../../spacegate/native-queue.js'
import { NativeQueueTargetStore } from '../../stores/native-queue-target-store.svelte.js'

/** 全局 Admin 连接目标编辑器，复用现有 Modal 和表单；不编辑网关插件。 */
interface Props {
  open: boolean
  gateway: string
  locale: string
  onSaved: () => void | Promise<void>
}
let { open = $bindable(), gateway, locale, onSaved }: Props = $props()
const targets = new NativeQueueTargetStore()
const destinations = $derived([...new Set(targets.settings?.allowlist.map(entry => entry.baseUrl) ?? [])].map(value => ({ value, label: value })))
const disallowed = $derived(targets.settings?.mode === 'database' && targets.draft.some(target => !targets.settings?.allowlist.some(entry => entry.baseUrl === target.baseUrl && entry.tokenEnvs.includes(target.tokenEnv))))

onMount(() => {
  void targets.load()
  return () => targets.dispose()
})

function destinationOptions(current: string) {
  return destinations.some(option => option.value === current) || !current ? destinations : [{ value: current, label: current }, ...destinations]
}
function secretOptions(baseUrl: string, current: string) {
  const values = targets.settings?.allowlist.filter(entry => entry.baseUrl === baseUrl).flatMap(entry => entry.tokenEnvs) ?? []
  return [...new Set(current ? [current, ...values] : values)].map(value => ({ value, label: value }))
}
function add() {
  const first = targets.settings?.allowlist[0]
  if (targets.editable && first)
    targets.draft = [...targets.draft, { id: '', gateway, baseUrl: first.baseUrl, tokenEnv: first.tokenEnvs[0] ?? '' }]
}
async function save() {
  if (await targets.save())
    await onSaved()
}
</script>

<Modal bind:open title={m.native_q_targets_title()} closeOnBackdrop={!targets.saving} closeOnEscape={!targets.saving} showClose={!targets.saving}>
  <form class="space-y-4" onsubmit={(event) => {
    event.preventDefault()
    void save()
  }} data-testid="native-queue-target-settings">
    <p class="text-sm text-base-content/65">{m.native_q_targets_description()}</p>
    {#if targets.loading}<p role="status">{m.native_q_loading()}</p>{/if}
    {#if targets.settings}
      <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
        <dt>{m.native_q_targets_mode()}</dt><dd data-testid="native-queue-target-mode">{targets.settings.mode === 'environment' ? m.native_q_targets_environment() : m.native_q_targets_database()}</dd>
        <dt>{m.native_q_targets_source()}</dt><dd>{targets.settings.source === 'database' ? m.native_q_targets_database() : m.native_q_targets_environment()}</dd>
        <dt>{m.native_q_targets_revision()}</dt><dd>{targets.settings.revision ?? '—'}</dd>
        {#if targets.settings.updatedAt}<dt>{m.native_q_updated()}</dt><dd>{new Date(targets.settings.updatedAt).toLocaleString(locale)}</dd>{/if}
        {#if targets.settings.updatedBy}<dt>{m.native_q_targets_operator()}</dt><dd class="break-all font-mono text-xs">{targets.settings.updatedBy}</dd>{/if}
      </dl>
      {#if targets.settings.mode === 'environment'}
        <Alert variant="info">{m.native_q_targets_readonly()}</Alert>
      {:else if targets.settings.source === 'environment'}
        <Alert variant="info">{m.native_q_targets_fallback()}</Alert>
      {/if}
      {#if targets.settings.mode === 'database' && !destinations.length}<Alert variant="warning">{m.native_q_targets_allowlist_empty()}</Alert>{/if}
      {#if disallowed}<Alert variant="warning">{m.native_q_targets_error_not_allowed()}</Alert>{/if}
      <div class="max-h-[50vh] space-y-4 overflow-y-auto pr-1">
        {#each targets.draft as target, index (index)}
          <fieldset class="min-w-0 space-y-3 rounded-lg border border-base-content/15 p-4" disabled={!targets.editable}>
            <legend class="px-1 text-sm font-medium">{m.native_q_target()} {index + 1}</legend>
            <FormLayout>
              <FormField label={m.native_q_targets_id()} for={`queue-target-id-${index}`}><Input id={`queue-target-id-${index}`} bind:value={target.id} required maxlength={128} pattern={'[A-Za-z0-9]([A-Za-z0-9_.]|-){0,127}'} /></FormField>
              <FormField label={m.native_q_targets_gateway()} for={`queue-target-gateway-${index}`}><Input id={`queue-target-gateway-${index}`} bind:value={target.gateway} required maxlength={128} /></FormField>
              <FormField label={m.native_q_targets_runtime()} for={`queue-target-runtime-${index}`}><Input id={`queue-target-runtime-${index}`} value={target.runtimeGateway ?? ''} oninput={(event) => { target.runtimeGateway = event.currentTarget.value }} maxlength={128} placeholder={target.gateway} /></FormField>
              <FormField label={m.native_q_targets_url()} for={`queue-target-url-${index}`}>
                {#if targets.settings.mode === 'environment'}<Input id={`queue-target-url-${index}`} value={target.baseUrl} readonly />
                {:else}<Select id={`queue-target-url-${index}`} value={target.baseUrl} options={destinationOptions(target.baseUrl)} disabled={!targets.editable} required onchange={(value) => {
                  target.baseUrl = value
                  target.tokenEnv = targets.settings?.allowlist.find(entry => entry.baseUrl === value)?.tokenEnvs[0] ?? ''
                }} />{/if}
              </FormField>
              <FormField label={m.native_q_targets_secret()} for={`queue-target-secret-${index}`}>
                {#if targets.settings.mode === 'environment'}<Input id={`queue-target-secret-${index}`} value={target.tokenEnv} readonly />
                {:else}<Select id={`queue-target-secret-${index}`} bind:value={target.tokenEnv} options={secretOptions(target.baseUrl, target.tokenEnv)} disabled={!targets.editable} required />{/if}
              </FormField>
            </FormLayout>
            {#if targets.settings.mode === 'database'}<div class="flex justify-end"><Button variant="ghost" size="sm" disabled={!targets.editable} onclick={() => { targets.draft = targets.draft.filter((_, row) => row !== index) }}>{m.native_q_targets_remove()}</Button></div>{/if}
          </fieldset>
        {/each}
        {#if !targets.draft.length}<p class="text-sm text-base-content/60">{m.native_q_no_target()}</p>{/if}
      </div>
      {#if targets.settings.mode === 'database'}
        <Button variant="outline" size="sm" disabled={!targets.editable || !destinations.length || targets.draft.length >= 100} onclick={add}>{m.native_q_targets_add()}</Button>
        <p class="text-xs text-base-content/60">{m.native_q_targets_secret_hint()}</p>
        {#if !targets.draft.length}<Alert variant="warning">{m.native_q_targets_empty_override()}</Alert>{/if}
      {/if}
    {/if}
    {#if targets.error}<Alert variant="error">{queueError(targets.error)}</Alert>{/if}
    {#if targets.saved}<Alert variant="success">{m.native_q_targets_saved()}</Alert>{/if}
    <div class="flex flex-wrap justify-end gap-2">
      <Button variant="ghost" disabled={targets.loading || targets.saving} onclick={() => void targets.load()}>{m.native_q_targets_reload()}</Button>
      <Button variant="outline" disabled={targets.saving} onclick={() => { open = false }}>{m.native_q_cancel()}</Button>
      {#if targets.settings?.mode === 'database'}<Button type="submit" loading={targets.saving} disabled={!targets.editable}>{m.native_q_targets_save()}</Button>{/if}
    </div>
  </form>
</Modal>
