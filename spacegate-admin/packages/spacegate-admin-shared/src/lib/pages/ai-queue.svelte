<script lang="ts">
import type { NativeQueueRequest } from 'spacegate-admin-contract'
import type { ManagementStore } from '../stores/management-store.svelte.js'
import { Alert, Card, Empty, FormField, FormLayout, Modal, Tabs } from '@h-ai/ui/components/compounds/index'
import { Badge, Button, Input, Select, Textarea } from '@h-ai/ui/components/primitives/index'
import { onMount, untrack } from 'svelte'
import * as m from '../paraglide/messages.js'
import { asRecordArray, formatJson, pluginKey, readString } from '../spacegate/model.js'
import { cleanupLabel, outcomeLabel, phaseLabel, queueError, requestTimeLabel } from '../spacegate/native-queue.js'
import { identityKey, NativeQueueStore } from '../stores/native-queue-store.svelte.js'
import PluginEditor from '../components/spacegate/PluginEditor.svelte'
import NativeQueueMaintenanceModal from '../components/spacegate/NativeQueueMaintenanceModal.svelte'
import NativeQueueTargets from '../components/spacegate/NativeQueueTargets.svelte'
import DataSurface from '../components/layouts/DataSurface.svelte'
import ListPageLayout from '../components/layouts/ListPageLayout.svelte'

interface Props {
    store: ManagementStore
}
const { store }: Props = $props()
const queue = new NativeQueueStore()
let tab = $state('runtime')
let editorOpen = $state(false)
let targetsOpen = $state(false)
let maintenanceOpen = $state(false)
let maintenanceTab = $state<'basic' | 'recover' | 'purge'>('basic')
let requestId = $state('')
let poolFilter = $state('')
let phaseFilter = $state<NativeQueueRequest['phase'] | ''>('')
let reason = $state('')
let confirmOpen = $state(false)
let detailOpen = $state(false)
let action = $state<Parameters<NativeQueueStore['command']>[0] | null>(null)
const tabs = $derived([{ key: 'runtime', label: m.native_q_runtime() }, { key: 'requests', label: m.native_q_requests() }, { key: 'config', label: m.native_q_config() }])
const pools = $derived(asRecordArray(queue.item?.queue.pools))
const rules = $derived(asRecordArray(queue.item?.queue.rules))
const phaseOptions = $derived([{ value: '', label: m.native_q_all_phases() }, ...(['receiving', 'storing', 'ready', 'waiting', 'preparing', 'granted', 'running', 'terminal'] as const).map(value => ({ value, label: phaseLabel(value) }))])
const poolOptions = $derived([{ value: '', label: m.native_q_all_pools() }, ...pools.map(pool => ({ value: readString(pool, 'id'), label: readString(pool, 'id') }))])
const refreshOptions = [
    { value: '2000', label: `2 ${m.native_q_seconds()}` },
    { value: '5000', label: `5 ${m.native_q_seconds()}` },
    { value: '10000', label: `10 ${m.native_q_seconds()}` },
    { value: '30000', label: `30 ${m.native_q_seconds()}` },
    { value: '60000', label: `1 ${m.native_q_minute()}` },
    { value: '', label: m.native_q_refresh_never() },
]
const runtimeState = $derived(queue.snapshot?.local_draining ? m.native_q_draining() : queue.snapshot?.state === 'healthy' ? m.native_q_healthy() : queue.snapshot?.state === 'uninitialized' ? m.native_q_uninitialized() : queue.snapshot?.state === 'recovery_required' ? m.native_q_recovery_required() : queue.snapshot?.state ?? '—')
const configMatches = $derived(queue.blocked !== 'queue_configuration_changed' && queue.blocked !== 'queue_targets_changed' && queue.snapshot?.saved_version === queue.version ? queue.snapshot?.config_matches : null)
const needsAttention = $derived(
    queue.snapshot?.state === 'uninitialized'
    || queue.snapshot?.state === 'recovery_required'
    || Boolean(queue.snapshot?.startup_error)
    || queue.snapshot?.has_residual_keys === true,
)
function openMaintenance(tab?: 'basic' | 'recover' | 'purge') {
    if (tab) {
        maintenanceTab = tab
    }
    else if (queue.snapshot?.state === 'recovery_required') {
        maintenanceTab = 'recover'
    }
    else if (
        (queue.snapshot?.state === 'uninitialized' && queue.snapshot.has_residual_keys)
        || queue.snapshot?.startup_error === 'queue_body_unavailable'
        || queue.snapshot?.startup_error === 'queue_body_budget_exhausted'
    ) {
        maintenanceTab = 'purge'
    }
    else {
        maintenanceTab = 'basic'
    }
    maintenanceOpen = true
}
$effect(() => {
    const gateway = store.selectedGateway
    if (gateway) {
        untrack(() => {
            confirmOpen = false
            detailOpen = false
            maintenanceOpen = false
            void queue.open(gateway)
        })
    }
})
onMount(() => {
    const visible = () => queue.setVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', visible)
    return () => {
        document.removeEventListener('visibilitychange', visible)
        queue.dispose()
    }
})
function selectInstance(selected: string, target: string) {
    confirmOpen = false
    detailOpen = false
    maintenanceOpen = false
    poolFilter = ''
    phaseFilter = ''
    requestId = ''
    void queue.select(selected, target)
}
function confirm(next: Parameters<NativeQueueStore['command']>[0]) {
    action = next
    reason = ''
    queue.actionError = ''
    confirmOpen = true
}
async function submit() {
    if (action && await queue.command(action, reason))
        confirmOpen = false
}
async function showDetail(id: string) {
    detailOpen = true
    await queue.showDetail(id)
}
function quantity(value: unknown) {
  return typeof value === 'number' || typeof value === 'string' ? String(value) : '—'
}
</script>

<ListPageLayout title={m.nav_ai_queue()} description={m.native_q_description()} testid="ai-queue-page">
  {#snippet actions()}
    <Button variant="outline" size="sm" onclick={() => { targetsOpen = true }} data-testid="native-queue-target-settings-open">{m.native_q_targets_title()}</Button>
    <div class="flex items-center gap-2 text-sm"><label for="queue-refresh-interval">{m.native_q_auto()}</label><div class="w-36"><Select id="queue-refresh-interval" value={String(queue.refreshInterval ?? '')} options={refreshOptions} onchange={value => queue.setRefreshInterval(value ? Number(value) : null)} /></div></div>
    <Button variant="outline" size="sm" loading={queue.discovering || queue.refreshing} onclick={() => void queue.open(store.selectedGateway)}>{m.native_q_refresh()}</Button>
    <Button size="sm" disabled={!queue.item} onclick={() => { editorOpen = true }} data-testid="native-queue-edit">{m.native_q_edit()}</Button>
  {/snippet}
  {#snippet toolbar()}
    <div class="min-w-48 flex-1"><label for="queue-plugin" class="mb-1 block text-xs text-base-content/60">{m.native_q_plugin()}</label><Select id="queue-plugin" value={queue.selected} options={queue.items.map(item => ({ value: identityKey(item.id), label: item.label }))} onchange={value => selectInstance(value, queue.target)} /></div>
    <div class="min-w-48 flex-1"><label for="queue-target" class="mb-1 block text-xs text-base-content/60">{m.native_q_target()}</label><Select id="queue-target" value={queue.target} options={queue.targets.map(target => ({ value: target.id, label: target.id }))} onchange={value => selectInstance(queue.selected, value)} /></div>
  {/snippet}

  {#if queue.error}<Alert variant="error">{queueError(queue.error)}</Alert>
  {:else if queue.discovering}<p role="status">{m.native_q_loading()}</p>
  {:else if !queue.item}<Empty title={m.native_q_no_binding()} />
  {:else}
    <div class="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2 rounded-lg border border-base-content/10 px-4 py-3 text-sm">
      <span>{m.native_q_namespace()}: <strong class="break-all font-mono">{queue.item.namespace || '—'}</strong></span>
      <span>{m.native_q_saved()}: <strong>{queue.version}</strong></span>
      <span class="min-w-0 break-all text-base-content/65">{m.native_q_bindings()}: {queue.item.bindings.join(' · ')}</span>
    </div>
    {#if queue.blocked}<Alert variant="warning" data-testid="native-queue-blocked">{queueError(queue.blocked)}</Alert>{/if}
    {#if queue.notice}<Alert variant="success">{queue.notice === 'queue_cancel_accepted' ? m.native_q_cancel_accepted() : m.native_q_control_applied()}</Alert>{/if}
    <Alert variant="info">{m.native_q_reload_policy()}</Alert>
    <Tabs items={tabs} bind:active={tab} />

    {#if tab === 'runtime'}
      {#if queue.snapshotError}<Alert variant="error">{queueError(queue.snapshotError)} {queue.snapshot ? m.native_q_stale() : ''}</Alert>{/if}
      <Card bordered>
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div><p class="text-xs text-base-content/60">{m.native_q_state()}</p><p class="mt-1 text-xl font-semibold" data-testid="native-queue-state">{runtimeState}</p></div>
          <div class="flex flex-wrap items-center gap-3">
            <p class="text-xs text-base-content/60">{m.native_q_updated()}: {queue.updatedAt ? new Date(queue.updatedAt).toLocaleTimeString(store.locale) : '—'}</p>
            <Button size="sm" variant={needsAttention ? 'primary' : 'outline'} disabled={!queue.snapshot || Boolean(queue.blocked)} onclick={() => openMaintenance()} data-testid="native-queue-maintenance-open">{m.native_q_maint_open()}</Button>
          </div>
        </div>
        {#if queue.snapshot?.startup_error}<Alert variant="error" class="mt-3">{queueError(queue.snapshot.startup_error)}</Alert>{/if}
        {#if queue.snapshot && !queue.snapshot.local_operational}<p class="mt-3 text-sm text-base-content/65">{m.native_q_not_started()}</p>{/if}
        {#if queue.snapshot?.state === 'uninitialized'}
          <Alert variant="warning" class="mt-3">{queue.snapshot.has_residual_keys ? m.native_q_maint_sug_uninit_residual() : m.native_q_initialize_hint()}</Alert>
          <div class="mt-3 flex flex-wrap items-center gap-3">
            {#if !queue.snapshot.has_residual_keys}
              <Button size="sm" variant="primary" loading={queue.bootstrapPending} disabled={queue.bootstrapPending || queue.refreshing} onclick={() => void queue.bootstrap()}>{m.native_q_initialize()}</Button>
            {:else}
              <Button size="sm" variant="error" disabled={queue.refreshing} onclick={() => openMaintenance('purge')}>{m.native_q_maint_tab_purge()}</Button>
            {/if}
            {#if queue.actionError}<span class="text-sm text-error">{queueError(queue.actionError)}</span>{/if}
          </div>
        {:else if queue.snapshot?.state === 'recovery_required'}
          <Alert variant="error" class="mt-3">{m.native_q_maint_sug_recovery()}</Alert>
          <div class="mt-3 flex flex-wrap items-center gap-2">
            <Button size="sm" variant="primary" disabled={queue.refreshing} onclick={() => openMaintenance('recover')}>{m.native_q_maint_tab_recover()}</Button>
            <Button size="sm" variant="outline" disabled={queue.refreshing} onclick={() => openMaintenance('purge')}>{m.native_q_maint_tab_purge()}</Button>
          </div>
        {/if}
        {#if queue.notice === 'queue_bootstrap_completed'}<Alert variant="success" class="mt-3">{m.native_q_bootstrap_completed()}</Alert>{/if}
        <p class="mt-3 text-sm" data-testid="native-queue-application">{configMatches === true ? m.native_q_matched() : configMatches === false ? m.native_q_mismatch() : m.native_q_unconfirmed()}</p>
        <p class="mt-3 break-all font-mono text-xs text-base-content/60">{m.native_q_fingerprint()}: {queue.snapshot?.config_fingerprint ?? '—'}</p>
        {#if queue.snapshot?.redis_pool_max_size !== undefined}<p class="mt-3 text-sm">{m.native_q_effective_redis_pool()}: {queue.snapshot.redis_pool_max_size}</p>{/if}
      </Card>
      <DataSurface>
        {#snippet toolbar()}<div><h2 class="font-semibold">{m.native_q_pool()}</h2><p class="mt-1 text-xs text-base-content/60">{m.native_q_pause_hint()}</p></div>{/snippet}
        <div class="overflow-x-auto"><table class="table table-sm"><thead><tr><th>{m.native_q_pool()}</th><th>{m.native_q_key_by()}</th><th>{m.native_q_capacity()}</th><th>{m.native_q_waiters()}</th><th>{m.native_q_state()}</th><th></th></tr></thead><tbody>
          {#each pools as pool (quantity(pool.id))}
            {@const control = queue.snapshot?.pools.find(item => item.pool_id === pool.id)}
            <tr><td class="font-mono">{quantity(pool.id)}</td><td>{quantity(pool.key_by)}</td><td>{quantity(control?.max_concurrent)}</td><td>{quantity(control?.max_waiters)}</td><td>{control ? control.paused ? m.native_q_paused() : m.native_q_active() : '—'}</td><td><Button size="sm" variant="outline" disabled={!control || Boolean(queue.snapshotError) || Boolean(queue.blocked)} onclick={() => control && confirm({ kind: 'pool', pool: control.pool_id, paused: !control.paused, revision: control.control_revision, operationId: crypto.randomUUID() })}>{control?.paused ? m.native_q_resume() : m.native_q_pause()}</Button></td></tr>
          {/each}
        </tbody></table></div>
      </DataSurface>
      <DataSurface>
        {#snippet toolbar()}<div><h2 class="font-semibold">{m.native_q_groups()}</h2><p class="mt-1 text-xs text-base-content/60">{m.native_q_group_hint()}</p></div>{/snippet}
        <div class="overflow-x-auto"><table class="table table-sm"><thead><tr><th>{m.native_q_pool()}</th><th>{m.native_q_groups()}</th><th>{m.native_q_executing()}</th><th>{m.native_q_queued()}</th></tr></thead><tbody>
          {#each queue.snapshot?.groups ?? [] as group (group.group_id)}<tr><td>{group.pool_id ?? '—'}</td><td class="max-w-96 break-all font-mono text-xs">{group.group ?? group.group_id}</td><td>{group.executing}</td><td>{group.queued}</td></tr>{/each}
        </tbody></table>{#if !queue.snapshot?.groups.length}<p class="p-4 text-sm text-base-content/60">{queue.snapshot && !queue.snapshotError ? m.native_q_empty() : '—'}</p>{/if}</div>
        {#snippet footer()}<Button size="sm" variant="outline" disabled={!queue.snapshot || queue.refreshing} onclick={() => void queue.nextGroups()}>{queue.snapshot?.next_cursor === '0' ? m.native_q_first() : m.native_q_next()}</Button>{/snippet}
      </DataSurface>
      <Card bordered title={m.native_q_body()}><div class="grid gap-4 sm:grid-cols-2"><div><p class="text-xs text-base-content/60">{m.native_q_body_managed()}</p><p class="mt-1 text-2xl tabular-nums">{queue.snapshot?.body?.managed ?? '—'}</p></div><div><p class="text-xs text-base-content/60">{m.native_q_body_unassigned()}</p><p class="mt-1 text-2xl tabular-nums">{queue.snapshot?.body?.unassigned ?? '—'}</p></div></div><p class="mt-3 text-xs text-base-content/60">{m.native_q_body_hint()}</p></Card>
    {:else if tab === 'requests'}
      <p class="text-sm text-base-content/65">{m.native_q_recent_hint()} {m.native_q_waiting_hint()}</p>
      {#if queue.requestsError}<Alert variant="error">{queueError(queue.requestsError)} {m.native_q_stale()}</Alert>{/if}
      <DataSurface>
        {#snippet toolbar()}
          <div class="w-48 shrink-0"><label for="queue-pool-filter" class="sr-only">{m.native_q_pool()}</label><Select id="queue-pool-filter" bind:value={poolFilter} options={poolOptions} disabled={queue.refreshing} onchange={value => void queue.filter(value, phaseFilter)} /></div>
          <div class="w-48 shrink-0"><label for="queue-phase-filter" class="sr-only">{m.native_q_phase()}</label><Select id="queue-phase-filter" bind:value={phaseFilter} options={phaseOptions} disabled={queue.refreshing} onchange={value => void queue.filter(poolFilter, value as NativeQueueRequest['phase'] | '')} /></div>
          <form class="flex min-w-64 flex-1 items-center gap-2" onsubmit={(event) => {
 event.preventDefault()
if (requestId.trim())
void queue.filter(poolFilter, phaseFilter, requestId)
}}><label for="queue-request-id" class="sr-only">{m.native_q_search()}</label><div class="min-w-0 flex-1"><Input id="queue-request-id" bind:value={requestId} maxlength={256} placeholder={m.native_q_search()} /></div><Button size="md" type="submit" disabled={!requestId.trim() || queue.refreshing}>{m.native_q_find()}</Button>{#if queue.query}<Button size="md" variant="ghost" disabled={queue.refreshing} onclick={() => {
requestId = ''
void queue.filter(poolFilter, phaseFilter, '')
}}>{m.native_q_clear_search()}</Button>{/if}</form>
        {/snippet}
        <div class="overflow-x-auto"><table class="table table-sm" data-testid="native-queue-requests"><thead><tr><th>{m.native_q_queue_request_id()}</th><th>{m.native_q_request_id()}</th><th>{m.native_q_request_time()}</th><th>{m.native_q_pool()}</th><th>{m.native_q_asset_id()}</th><th>{m.native_q_model()}</th><th>{m.native_q_phase()}</th><th>{m.native_q_outcome()}</th><th>{m.native_q_cleanup()}</th><th>{m.native_q_waiting_ms()}</th><th></th></tr></thead><tbody>
          {#each queue.requests as request (request.queue_request_id)}
            <tr>
              <td><code class="block w-40 truncate text-xs" title={request.queue_request_id}>{request.queue_request_id}</code></td>
              <td><code class="block w-48 truncate text-xs text-base-content/70" title={request.request_id}>{request.request_id || '—'}</code></td>
              <td class="whitespace-nowrap text-xs tabular-nums">{requestTimeLabel(request.created_at_ms, store.locale)}</td>
              <td><span class="block max-w-48 truncate text-xs" title={request.pool_id ?? ''}>{request.pool_id ?? '—'}</span></td>
              <td><code class="block w-48 truncate text-xs" title={request.asset_id ?? ''}>{request.asset_id ?? '—'}</code></td>
              <td class="text-xs"><span class="block max-w-48 truncate" title={request.effective_model || request.request_model || ''}>{request.effective_model || request.request_model || m.native_q_model_unrecorded()}</span></td>
              <td class="whitespace-nowrap"><Badge size="sm" variant={request.status_stale || request.cancel_requested ? 'warning' : 'ghost'}>{phaseLabel(request.phase, request)}</Badge></td>
              <td class="whitespace-nowrap">{outcomeLabel(request.outcome, request.status_stale || request.remote_result_unknown)}</td>
              <td class="whitespace-nowrap text-base-content/70">{cleanupLabel(request.cleanup_status)}</td>
              <td class="tabular-nums">{request.waiting_ms}</td>
              <td class="sticky right-0 bg-base-100"><div class="flex items-center gap-2 whitespace-nowrap"><Button size="xs" variant="ghost" onclick={() => void showDetail(request.queue_request_id)}>{m.native_q_detail()}</Button><Button size="xs" variant="outline" disabled={request.phase === 'terminal' || request.cancel_requested || Boolean(queue.requestsError)} onclick={() => confirm({ kind: 'cancel', request, operationId: crypto.randomUUID() })}>{m.native_q_cancel_request()}</Button></div></td>
            </tr>
          {/each}
        </tbody></table>{#if !queue.requests.length}<p class="p-4 text-sm text-base-content/60">{queue.requestsError || queue.blocked ? '—' : queue.query ? m.native_q_search_empty() : m.native_q_empty()}</p>{/if}</div>
        {#if queue.query && queue.nextCursor !== null}<p class="px-4 pb-3 text-xs text-base-content/60">{m.native_q_search_continue()}</p>{/if}
        {#snippet footer()}<div class="flex gap-2"><Button size="sm" variant="outline" disabled={!queue.previousCursors.length || queue.refreshing} onclick={() => void queue.previousPage()}>{m.native_q_previous()}</Button><Button size="sm" variant="outline" disabled={queue.nextCursor === null || queue.refreshing} onclick={() => void queue.nextPage()}>{m.native_q_next()}</Button></div>{/snippet}
      </DataSurface>
    {:else}
      <Alert variant="info">{m.native_q_application()}</Alert>
      <Card title={m.native_q_pool()} bordered><div class="grid gap-3 lg:grid-cols-2">{#each pools as pool (quantity(pool.id))}<div class="rounded-lg border border-base-content/10 p-4"><h3 class="font-mono font-semibold">{quantity(pool.id)}</h3><dl class="mt-3 grid grid-cols-2 gap-2 text-sm"><dt>{m.native_q_key_by()}</dt><dd>{quantity(pool.key_by)}</dd><dt>{m.native_q_capacity()}</dt><dd>{quantity(pool.max_concurrent)}</dd><dt>{m.native_q_waiters()}</dt><dd>{quantity(pool.max_waiters)}</dd></dl></div>{/each}</div></Card>
      <Card title={m.native_q_rules()} bordered>{#each rules as rule, index (quantity(rule.id))}<details class="border-b border-base-content/10 py-3"><summary class="cursor-pointer text-sm"><strong class="font-mono">{index + 1}. {quantity(rule.id)}</strong> → {quantity(rule.pool ?? rule.action)}</summary><pre class="mt-3 overflow-x-auto text-xs">{formatJson(rule)}</pre></details>{/each}</Card>
      <details class="rounded-lg border border-base-content/10 p-4"><summary class="cursor-pointer text-sm font-medium">{m.native_q_body_policy()}</summary><pre class="mt-4 overflow-x-auto text-xs">{formatJson(queue.item.queue.body_storage ?? {})}</pre></details>
      <details class="rounded-lg border border-base-content/10 p-4"><summary class="cursor-pointer text-sm font-medium">{m.native_q_advanced()}</summary><pre class="mt-4 overflow-x-auto text-xs">{formatJson(queue.item.queue)}</pre></details>
    {/if}
  {/if}
</ListPageLayout>

{#if targetsOpen}
  <NativeQueueTargets bind:open={targetsOpen} gateway={store.selectedGateway} locale={store.locale} onSaved={() => queue.open(store.selectedGateway)} />
{/if}

<NativeQueueMaintenanceModal bind:open={maintenanceOpen} {queue} initialTab={maintenanceTab} />

<Modal bind:open={confirmOpen} title={m.native_q_confirm()} closeOnBackdrop={!queue.actionPending} closeOnEscape={!queue.actionPending} showClose={!queue.actionPending}>
  {#if action}<p class="mb-3 break-all text-sm">{m.native_q_scope()}: {queue.gateway} / {queue.item?.namespace} / {action.kind === 'cancel' ? action.request.queue_request_id : action.pool}</p><p class="mb-3 break-all font-mono text-xs">{m.native_q_operation_id()}: {action.operationId}</p>{/if}
  <form onsubmit={(event) => {
 event.preventDefault()
void submit()
}} class="space-y-4">
    <FormLayout><FormField label={m.native_q_reason()} for="queue-command-reason"><Textarea id="queue-command-reason" bind:value={reason} placeholder={m.native_q_reason()} required maxlength={512} disabled={queue.actionPending} /></FormField></FormLayout>
    {#if queue.actionError}<Alert variant="error">{queueError(queue.actionError)}</Alert>{/if}
    <div class="flex justify-end gap-2"><Button variant="ghost" disabled={queue.actionPending} onclick={() => { confirmOpen = false }}>{m.native_q_cancel()}</Button><Button type="submit" loading={queue.actionPending} disabled={!reason.trim()}>{m.native_q_confirm()}</Button></div>
  </form>
</Modal>
<Modal bind:open={detailOpen} title={m.native_q_detail()}>
  {#if queue.detailError}<Alert variant="error">{queueError(queue.detailError)}</Alert>{/if}
  {#if queue.detail}
    <div class="max-h-[65vh] space-y-4 overflow-y-auto">
      {#if queue.detail.status_stale}<Alert variant="warning">{m.native_q_status_stale_hint()} {m.native_q_last_phase()}: {phaseLabel(queue.detail.phase)}</Alert>{/if}
      <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-3 text-sm">
        <dt class="text-base-content/60">{m.native_q_queue_request_id()}</dt><dd class="break-all font-mono text-xs">{queue.detail.queue_request_id}</dd>
        <dt class="text-base-content/60">{m.native_q_request_id()}</dt><dd class="break-all font-mono text-xs">{queue.detail.request_id || '—'}</dd>
        <dt class="text-base-content/60">{m.native_q_pool()}</dt><dd class="break-all">{queue.detail.pool_id ?? '—'}</dd>
        <dt class="text-base-content/60">{m.native_q_asset()}</dt><dd class="break-all">{queue.detail.effective_model || queue.detail.request_model || m.native_q_model_unrecorded()}<p class="text-base-content/60">{queue.detail.asset_id ?? '—'}</p></dd>
        <dt class="text-base-content/60">{m.native_q_phase()}</dt><dd>{phaseLabel(queue.detail.phase, queue.detail)}</dd>
        <dt class="text-base-content/60">{m.native_q_outcome()}</dt><dd>{outcomeLabel(queue.detail.outcome, queue.detail.status_stale || queue.detail.remote_result_unknown)}</dd>
        <dt class="text-base-content/60">{m.native_q_cleanup()}</dt><dd>{cleanupLabel(queue.detail.cleanup_status)}</dd>
        <dt class="text-base-content/60">{m.native_q_body()}</dt><dd>{queue.detail.body_bytes} B{#if queue.detail.body_storage} · {queue.detail.body_storage}{/if}</dd>
        <dt class="text-base-content/60">{m.native_q_waiting_ms()}</dt><dd>{queue.detail.waiting_ms}</dd>
      </dl>
      <details class="border-t border-base-content/10 pt-3"><summary class="cursor-pointer text-sm text-base-content/65">{m.native_q_raw_data()}</summary><pre class="mt-3 overflow-auto whitespace-pre-wrap break-all text-xs">{formatJson(queue.detail)}</pre></details>
    </div>
  {:else if queue.detailLoading}<p>{m.native_q_loading()}</p>{:else if !queue.detailError}<p>{m.native_q_search_empty()}</p>{/if}
</Modal>
<PluginEditor {store} bind:open={editorOpen} instanceKey={queue.item ? pluginKey(queue.item.id) : null} onupdated={async () => {
  // 重新发现会清空实例列表；先关闭编辑器，避免空引用触发新建插件校验。
  editorOpen = false
  await queue.open(store.selectedGateway)
}} />
