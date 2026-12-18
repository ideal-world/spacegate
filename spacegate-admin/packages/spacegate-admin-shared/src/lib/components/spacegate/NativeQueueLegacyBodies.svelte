<script lang="ts">
import type { NativeQueueStore } from '../../stores/native-queue-store.svelte.js'
import { Alert, FormField, FormLayout } from '@h-ai/ui/components/compounds/index'
import { Button, Input, Textarea } from '@h-ai/ui/components/primitives/index'
import * as m from '../../paraglide/messages.js'

/** 仅在既有维护窗口内预览与确认，存储位置由网关返回，浏览器不能指定任意删除目标。 */
const { queue }: { queue: NativeQueueStore } = $props()
let reason = $state('')
let namespace = $state('')
let confirmed = $state(false)
const preview = $derived(queue.legacyBodyPreview)
const eligible = $derived(preview?.items.filter(item => item.eligible).length ?? 0)
const busy = $derived(queue.maintenancePending || Boolean(queue.blocked))
$effect(() => {
  // 每次扫描及切换运行目标后重新确认，旧勾选不能批准新的一页对象。
  if (preview) {
    confirmed = false
    namespace = ''
  }
})
/** 清理失败原因使用当前语言展示，不把未知原因显示为已删除。 */
function blockedLabel(value: string | null): string {
  if (value === 'scheduled')
return m.native_q_legacy_pending()
  if (value === 'active')
return m.native_q_legacy_active()
  if (value === 'busy')
return m.native_q_legacy_busy()
  if (value === 'object_key_mismatch')
return m.native_q_legacy_mismatch()
  return m.native_q_legacy_other()
}
</script>

<div class="space-y-4" data-testid="native-queue-legacy-body">
  <Alert variant="info">{m.native_q_legacy_hint()}</Alert>
  <div class="flex flex-wrap gap-2">
    <Button size="sm" variant="outline" loading={queue.maintenancePending} disabled={busy} onclick={() => void queue.previewLegacyBodies()} data-testid="legacy-body-scan">{m.native_q_legacy_scan()}</Button>
    {#if preview?.next_cursor !== null && preview?.next_cursor !== undefined}
      <Button size="sm" variant="outline" disabled={busy} onclick={() => void queue.previewLegacyBodies(preview?.next_cursor ?? 0)}>{m.native_q_legacy_next()}</Button>
    {/if}
  </div>
  {#if queue.legacyBodyResults}
    <Alert variant="info">{m.native_q_legacy_scheduled()}</Alert>
    <ul class="space-y-1 text-xs" data-testid="legacy-body-results">
      {#each queue.legacyBodyResults.results as result (result.queue_request_id)}
        <li class="break-all"><span class="font-mono">{result.queue_request_id}</span> · {result.status === 'scheduled' ? m.native_q_legacy_result_scheduled() : result.status === 'already_scheduled' ? m.native_q_legacy_result_already() : `${m.native_q_legacy_result_skipped()} · ${blockedLabel(result.reason)}`}</li>
      {/each}
    </ul>
  {/if}
  {#if preview}
    <section class="rounded-lg border border-base-content/10 p-4 space-y-3">
      <h4 class="text-sm font-semibold">{m.native_q_legacy_target()}</h4>
      <FormLayout columns={2}>
        <FormField label={m.native_q_legacy_provider()} for="legacy-body-provider"><Input id="legacy-body-provider" value={preview.target.provider} readonly /></FormField>
        <FormField label={m.native_q_legacy_region()} for="legacy-body-region"><Input id="legacy-body-region" value={preview.target.region} readonly /></FormField>
        <FormField label={m.native_q_legacy_endpoint()} for="legacy-body-endpoint" colSpan={2}><Input id="legacy-body-endpoint" value={preview.target.endpoint} readonly /></FormField>
        <FormField label={m.native_q_legacy_bucket()} for="legacy-body-bucket"><Input id="legacy-body-bucket" value={preview.target.bucket} readonly /></FormField>
        <FormField label={m.native_q_legacy_prefix()} for="legacy-body-prefix"><Input id="legacy-body-prefix" value={preview.target.prefix} readonly /></FormField>
      </FormLayout>
    </section>
    <div class="overflow-x-auto">
      <table class="table table-sm min-w-[40rem]"><thead><tr><th>{m.native_q_legacy_id()}</th><th>{m.native_q_legacy_object()}</th><th>{m.native_q_legacy_bytes()}</th><th>{m.native_q_legacy_status()}</th></tr></thead>
        <tbody>{#each preview.items as item (item.queue_request_id)}<tr><td class="whitespace-nowrap font-mono text-xs">{item.queue_request_id}</td><td class="max-w-64 break-all font-mono text-xs">{item.object_key}</td><td class="tabular-nums">{item.managed_bytes}</td><td>{item.eligible ? m.native_q_legacy_eligible() : blockedLabel(item.blocked_reason)}</td></tr>{/each}</tbody>
      </table>
      {#if !preview.items.length}<p class="p-3 text-sm text-base-content/60">{m.native_q_legacy_empty()}</p>{/if}
    </div>
    {#if eligible}
      <FormLayout>
        <FormField label={m.native_q_reason()} for="legacy-body-reason"><Textarea id="legacy-body-reason" bind:value={reason} maxlength={512} disabled={busy} /></FormField>
        <FormField label={`${m.native_q_legacy_confirm_namespace()} (${preview.namespace})`} for="legacy-body-namespace"><Input id="legacy-body-namespace" bind:value={namespace} disabled={busy} /></FormField>
        <label class="flex cursor-pointer items-start gap-2.5 text-sm leading-5"><input class="checkbox checkbox-sm mt-0.5 shrink-0" type="checkbox" bind:checked={confirmed} disabled={busy} data-testid="legacy-body-confirm-target" /><span>{m.native_q_legacy_confirm_target()}</span></label>
      </FormLayout>
      <div class="flex justify-end"><Button size="sm" variant="error" loading={queue.maintenancePending} disabled={busy || !reason.trim() || namespace !== preview.namespace || !confirmed} onclick={() => void queue.cleanupLegacyBodies(reason, namespace, confirmed)} data-testid="legacy-body-submit">{m.native_q_legacy_submit()} ({eligible})</Button></div>
    {/if}
  {/if}
</div>
