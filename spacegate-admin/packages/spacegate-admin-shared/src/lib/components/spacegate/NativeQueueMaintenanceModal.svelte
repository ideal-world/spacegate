<script lang="ts">
import type { NativeQueueStore } from '../../stores/native-queue-store.svelte.js'
import { Alert, FormField, FormLayout, Modal, Tabs } from '@h-ai/ui/components/compounds/index'
import { Badge, Button, Input, Textarea } from '@h-ai/ui/components/primitives/index'
import * as m from '../../paraglide/messages.js'
import NativeQueueLegacyBodies from './NativeQueueLegacyBodies.svelte'
import { queueError } from '../../spacegate/native-queue.js'

interface Props {
  open?: boolean
  queue: NativeQueueStore
  initialTab?: 'basic' | 'recover' | 'purge' | 'legacy'
}

let { open = $bindable(false), queue, initialTab = 'basic' }: Props = $props()

let activeTab = $state<'basic' | 'recover' | 'purge' | 'legacy'>('basic')
let recoverReason = $state('')
let recoverConfirmedStopped = $state(false)
let recoverOperationId = $state('')
let recoverNewEpoch = $state('')

let purgeReason = $state('')
let purgeConfirmNamespace = $state('')
let purgeForce = $state(false)
let purgeOperationId = $state('')

const tabs = $derived([
  { key: 'basic', label: m.native_q_maint_tab_basic() },
  { key: 'recover', label: m.native_q_maint_tab_recover() },
  { key: 'legacy', label: m.native_q_legacy_title() },
  { key: 'purge', label: m.native_q_maint_tab_purge() },
])

const snapshot = $derived(queue.snapshot)
const namespace = $derived(snapshot?.namespace || queue.item?.namespace || '')
const executingTotal = $derived((snapshot?.groups ?? []).reduce((sum, group) => sum + group.executing, 0))
const queuedTotal = $derived((snapshot?.groups ?? []).reduce((sum, group) => sum + group.queued, 0))
const hasResidual = $derived(snapshot?.has_residual_keys === true)
const runIdMismatch = $derived(
  Boolean(snapshot?.recorded_run_id && snapshot?.observed_run_id && snapshot.recorded_run_id !== snapshot.observed_run_id),
)
const canRecover = $derived(
  Boolean(
    snapshot?.state === 'recovery_required'
    && snapshot.epoch
    && snapshot.recorded_run_id
    && snapshot.observed_run_id,
  ),
)
const busy = $derived(queue.maintenancePending || queue.bootstrapPending)

const stateLabel = $derived(
  snapshot?.local_draining
    ? m.native_q_draining()
    : snapshot?.state === 'healthy'
      ? m.native_q_healthy()
      : snapshot?.state === 'uninitialized'
        ? m.native_q_uninitialized()
        : snapshot?.state === 'recovery_required'
          ? m.native_q_recovery_required()
          : snapshot?.state ?? '—',
)

const stateBadgeVariant = $derived<'success' | 'warning' | 'error' | 'ghost'>(
  snapshot?.state === 'healthy' && !snapshot.startup_error
    ? 'success'
    : snapshot?.state === 'recovery_required' || Boolean(snapshot?.startup_error)
      ? 'error'
      : snapshot?.state === 'uninitialized'
        ? 'warning'
        : 'ghost',
)

const suggestion = $derived.by((): { variant: 'info' | 'warning' | 'error', text: string } => {
  if (snapshot?.startup_error === 'queue_body_unavailable' || snapshot?.startup_error === 'queue_body_budget_exhausted')
    return { variant: 'error', text: m.native_q_maint_sug_body() }
  if (snapshot?.state === 'recovery_required')
    return { variant: 'error', text: m.native_q_maint_sug_recovery() }
  if (snapshot?.state === 'uninitialized' && hasResidual)
    return { variant: 'warning', text: m.native_q_maint_sug_uninit_residual() }
  if (snapshot?.state === 'uninitialized')
    return { variant: 'warning', text: m.native_q_maint_sug_uninit_clean() }
  return { variant: 'info', text: m.native_q_maint_sug_healthy() }
})

const noticeText = $derived.by(() => {
  if (queue.maintenanceNotice === 'queue_drain_completed')
    return m.native_q_maint_drain_done()
  if (queue.maintenanceNotice === 'queue_recover_preview_ok')
    return m.native_q_maint_recover_preview_ok()
  if (queue.maintenanceNotice === 'queue_recover_completed')
    return m.native_q_maint_recover_done()
  if (queue.maintenanceNotice === 'queue_purge_completed')
    return `${m.native_q_maint_purge_done()}${queue.lastPurge ? ` (${queue.lastPurge.deleted_keys})` : ''}`
  if (queue.notice === 'queue_bootstrap_completed')
    return m.native_q_bootstrap_completed()
  return ''
})

$effect(() => {
  if (open) {
    activeTab = initialTab
    queue.clearMaintenanceFeedback()
    recoverReason = ''
    recoverConfirmedStopped = false
    recoverOperationId = crypto.randomUUID()
    recoverNewEpoch = crypto.randomUUID()
    purgeReason = ''
    purgeConfirmNamespace = ''
    purgeForce = false
    purgeOperationId = crypto.randomUUID()
  }
})

async function runDryRun() {
  if (!snapshot?.epoch || !snapshot.recorded_run_id || !snapshot.observed_run_id)
    return
  recoverOperationId = crypto.randomUUID()
  recoverNewEpoch = crypto.randomUUID()
  await queue.recover({
    expectedEpoch: snapshot.epoch,
    expectedRunId: snapshot.recorded_run_id,
    observedRunId: snapshot.observed_run_id,
    newEpoch: recoverNewEpoch,
    operationId: recoverOperationId,
    reason: recoverReason,
    dryRun: true,
  })
}

async function commitRecovery() {
  if (!snapshot?.epoch || !snapshot.recorded_run_id || !snapshot.observed_run_id || !queue.recoveryPreview)
    return
  await queue.recover({
    expectedEpoch: snapshot.epoch,
    expectedRunId: snapshot.recorded_run_id,
    observedRunId: snapshot.observed_run_id,
    newEpoch: recoverNewEpoch,
    operationId: recoverOperationId,
    reason: recoverReason,
    dryRun: false,
  })
}

async function submitPurge() {
  const ok = await queue.purge({
    operationId: purgeOperationId,
    confirmNamespace: purgeConfirmNamespace,
    force: purgeForce,
    reason: purgeReason,
  })
  if (ok) {
    purgeConfirmNamespace = ''
    purgeForce = false
    purgeOperationId = crypto.randomUUID()
  }
}
</script>

<Modal
  bind:open
  title={m.native_q_maint_title()}
  size="lg"
  closeOnBackdrop={!busy}
  closeOnEscape={!busy}
  showClose={!busy}
>
  <div class="max-h-[75vh] space-y-4 overflow-y-auto pr-1" data-testid="native-queue-maintenance-modal">
    <section class="rounded-lg border border-base-content/10 bg-base-200/40 p-4 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="text-sm font-semibold">{m.native_q_maint_diag()}</h3>
        <div class="flex items-center gap-2">
          <Badge size="sm" variant={stateBadgeVariant}>{stateLabel}</Badge>
          <Badge size="sm" variant={snapshot?.local_operational ? 'success' : 'ghost'}>
            {m.native_q_maint_local_scheduler()}: {snapshot?.local_operational ? m.native_q_maint_started() : m.native_q_maint_stopped()}
          </Badge>
        </div>
      </div>

      <dl class="grid grid-cols-1 gap-x-6 gap-y-2 text-xs sm:grid-cols-2">
        <div>
          <dt class="text-base-content/60">{m.native_q_namespace()}</dt>
          <dd class="mt-0.5 break-all font-mono">{namespace || '—'}</dd>
        </div>
        <div>
          <dt class="text-base-content/60">{m.native_q_maint_active_summary()}</dt>
          <dd class="mt-0.5 tabular-nums">{executingTotal} / {queuedTotal}</dd>
        </div>
        <div>
          <dt class="text-base-content/60">{m.native_q_maint_body_summary()}</dt>
          <dd class="mt-0.5 tabular-nums">
            {snapshot?.body ? `${snapshot.body.managed} B / ${snapshot.body.unassigned} B / ${snapshot.body.due_count ?? 0}` : '—'}
          </dd>
        </div>
        <div>
          <dt class="text-base-content/60">{m.native_q_maint_residual()}</dt>
          <dd class="mt-0.5 {hasResidual ? 'font-medium text-warning' : ''}">
            {hasResidual ? m.native_q_maint_residual_yes() : m.native_q_maint_residual_no()}
          </dd>
        </div>
        {#if snapshot?.epoch}
          <div class="sm:col-span-2">
            <dt class="text-base-content/60">Epoch</dt>
            <dd class="mt-0.5 break-all font-mono">{snapshot.epoch}</dd>
          </div>
        {/if}
        {#if runIdMismatch || snapshot?.state === 'recovery_required'}
          <div>
            <dt class="text-base-content/60">{m.native_q_maint_run_id_recorded()}</dt>
            <dd class="mt-0.5 break-all font-mono">{snapshot?.recorded_run_id ?? '—'}</dd>
          </div>
          <div>
            <dt class="text-base-content/60">{m.native_q_maint_run_id_observed()}</dt>
            <dd class="mt-0.5 break-all font-mono {runIdMismatch ? 'text-error' : ''}">{snapshot?.observed_run_id ?? '—'}</dd>
          </div>
        {/if}
      </dl>

      {#if snapshot?.startup_error}
        <Alert variant="error">{queueError(snapshot.startup_error)}</Alert>
      {/if}
      <Alert variant={suggestion.variant}>
        <strong>{m.native_q_maint_suggestion()}：</strong>{suggestion.text}
      </Alert>
    </section>

    {#if queue.maintenanceError || queue.actionError}
      <Alert variant="error">{queueError(queue.maintenanceError || queue.actionError)}</Alert>
    {/if}
    {#if noticeText}
      <Alert variant="success">{noticeText}</Alert>
    {/if}

    <Tabs items={tabs} bind:active={activeTab} />

    {#if activeTab === 'basic'}
      <div class="space-y-4">
        <div class="rounded-lg border border-base-content/10 p-4 space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 class="text-sm font-semibold">{m.native_q_initialize()}</h4>
              <p class="mt-1 text-xs text-base-content/70">{m.native_q_initialize_hint()}</p>
            </div>
            <Button
              size="sm"
              variant="primary"
              loading={queue.bootstrapPending}
              disabled={busy || Boolean(queue.blocked) || snapshot?.state !== 'uninitialized' || hasResidual}
              onclick={() => void queue.bootstrap()}
              data-testid="native-queue-maint-bootstrap"
            >
              {m.native_q_initialize()}
            </Button>
          </div>
          {#if snapshot?.state === 'uninitialized' && hasResidual}
            <Alert variant="warning">{m.native_q_maint_sug_uninit_residual()}</Alert>
          {/if}
        </div>

        <div class="rounded-lg border border-base-content/10 p-4 flex flex-wrap items-center justify-between gap-3">
          <div class="min-w-0 flex-1">
            <h4 class="text-sm font-semibold">{m.native_q_maint_drain_btn()}</h4>
            <p class="mt-1 text-xs text-base-content/70">{m.native_q_maint_drain_desc()}</p>
          </div>
          <Button
            size="sm"
            variant="outline"
            loading={queue.maintenancePending}
            disabled={busy || Boolean(queue.blocked)}
            onclick={() => void queue.drain()}
            data-testid="native-queue-maint-drain"
          >
            {m.native_q_maint_drain_btn()}
          </Button>
        </div>
      </div>
    {:else if activeTab === 'recover'}
      <div class="space-y-4">
        <p class="text-xs text-base-content/75">{m.native_q_maint_recover_desc()}</p>
        {#if !canRecover}
          <Alert variant="info">{m.native_q_maint_recover_not_needed()}</Alert>
        {:else}
          <FormLayout>
            <FormField label={m.native_q_reason()} for="queue-recover-reason">
              <Textarea
                id="queue-recover-reason"
                bind:value={recoverReason}
                placeholder={m.native_q_reason()}
                maxlength={512}
                disabled={busy}
              />
            </FormField>
            <label class="flex items-start gap-2.5 text-sm leading-5 cursor-pointer">
              <input type="checkbox" class="checkbox checkbox-sm mt-0.5 shrink-0" bind:checked={recoverConfirmedStopped} disabled={busy} />
              <span class="font-medium">{m.native_q_maint_recover_confirm_stopped()}</span>
            </label>
          </FormLayout>

          {#if queue.recoveryPreview?.checks}
            <div class="rounded-lg border border-success/30 bg-success/5 p-3 text-xs space-y-1">
              <p class="font-medium text-success">{m.native_q_maint_recover_preview_ok()}</p>
              <p class="font-mono text-base-content/70">operation_id: {recoverOperationId}</p>
              <p class="font-mono text-base-content/70">new_epoch: {recoverNewEpoch}</p>
              <p class="text-base-content/70">
                keys: {queue.recoveryPreview.checks.keys} · body: {queue.recoveryPreview.checks.body_records} · requests: {queue.recoveryPreview.checks.request_records} · stale: {queue.recoveryPreview.checks.stale_predispatch}
              </p>
            </div>
          {/if}

          <div class="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              loading={queue.maintenancePending}
              disabled={busy || Boolean(queue.blocked) || !recoverReason.trim() || !recoverConfirmedStopped}
              onclick={() => void runDryRun()}
              data-testid="native-queue-maint-recover-dryrun"
            >
              {m.native_q_maint_recover_dry_run()}
            </Button>
            <Button
              size="sm"
              variant="primary"
              loading={queue.maintenancePending}
              disabled={busy || Boolean(queue.blocked) || !queue.recoveryPreview || !recoverReason.trim() || !recoverConfirmedStopped}
              onclick={() => void commitRecovery()}
              data-testid="native-queue-maint-recover-commit"
            >
              {m.native_q_maint_recover_commit()}
            </Button>
          </div>
        {/if}
      </div>
    {:else if activeTab === 'legacy'}
      <NativeQueueLegacyBodies {queue} />
    {:else}
      <div class="space-y-4">
        <Alert variant="error">{m.native_q_maint_purge_warn()}</Alert>
        <FormLayout>
          <FormField label={m.native_q_reason()} for="queue-purge-reason">
            <Textarea
              id="queue-purge-reason"
              bind:value={purgeReason}
              placeholder={m.native_q_reason()}
              maxlength={512}
              disabled={busy}
            />
          </FormField>
          <FormField label={`${m.native_q_maint_purge_confirm_label()} (${namespace})`} for="queue-purge-namespace">
            <Input
              id="queue-purge-namespace"
              bind:value={purgeConfirmNamespace}
              placeholder={namespace}
              maxlength={128}
              disabled={busy}
            />
          </FormField>
          <label class="flex items-start gap-2.5 text-sm leading-5 cursor-pointer">
            <input type="checkbox" class="checkbox checkbox-sm checkbox-error mt-0.5 shrink-0" bind:checked={purgeForce} disabled={busy} />
            <span class="font-semibold text-error">{m.native_q_maint_purge_force()}</span>
          </label>
        </FormLayout>
        <div class="flex justify-end">
          <Button
            size="sm"
            variant="error"
            loading={queue.maintenancePending}
            disabled={busy || Boolean(queue.blocked) || !namespace || purgeConfirmNamespace.trim() !== namespace || !purgeReason.trim()}
            onclick={() => void submitPurge()}
            data-testid="native-queue-maint-purge-submit"
          >
            {m.native_q_maint_purge_btn()}
          </Button>
        </div>
      </div>
    {/if}
  </div>
</Modal>
