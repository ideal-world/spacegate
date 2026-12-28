<script lang="ts">
  import type {
    SpacegateDylibCandidate,
    SpacegateDylibReloadPreview,
    SpacegateDylibReloadReport,
  } from 'spacegate-admin-contract'
  import type { ManagementStore } from '../stores/management-store.svelte.js'
  import { Alert, Card, Empty, Modal, Skeleton } from '@h-ai/ui/components/compounds/index'
  import { Badge, Button, Select } from '@h-ai/ui/components/primitives/index'
  import * as m from '../paraglide/messages.js'
  import DataSurface from '../components/layouts/DataSurface.svelte'
  import ListPageLayout from '../components/layouts/ListPageLayout.svelte'
  import ResponsiveList from '../components/layouts/ResponsiveList.svelte'
  import VersionConflictBanner from '../components/spacegate/VersionConflictBanner.svelte'

  interface Props { store: ManagementStore }
  const { store }: Props = $props()

  const gatewayOptions = $derived(store.gateways.map(name => ({ value: name, label: name })))
  const routeOptions = $derived(store.routes.map(item => ({ value: item.name, label: item.name })))
  const online = $derived(store.instances.filter(instance => store.health[instance] === true).length)
  let copiedInstance = $state('')
  let globalReloadTarget = $state('')
  let dylibTarget = $state('')
  let dylibPreviewLoading = $state(false)
  let dylibPreview = $state<SpacegateDylibReloadPreview | null>(null)
  let dylibReport = $state<SpacegateDylibReloadReport | null>(null)
  let dylibError = $state('')
  let dylibTokenInvalid = $state(false)
  let dylibRequestId = 0

  async function copyInstance(instance: string) {
    if (typeof navigator === 'undefined' || !navigator.clipboard)
      return
    try {
      await navigator.clipboard.writeText(instance)
      copiedInstance = instance
    }
    catch {
      copiedInstance = ''
    }
  }

  async function reloadGateway(instance: string) {
    await store.reloadGateway(instance)
  }

  async function reloadGlobal(instance: string) {
    globalReloadTarget = ''
    await store.reloadGlobal(instance)
  }

  async function confirmGlobalReload() {
    if (!globalReloadTarget)
      return
    await reloadGlobal(globalReloadTarget)
  }

  async function reloadRoute(instance: string) {
    await store.reloadRoute(instance)
  }

  async function openDylibReload(instance: string) {
    dylibTarget = instance
    dylibPreview = null
    dylibReport = null
    dylibError = ''
    dylibTokenInvalid = false
    await runDylibPreview(instance)
  }

  async function runDylibPreview(instance: string) {
    const reqId = ++dylibRequestId
    dylibPreviewLoading = true
    dylibError = ''
    dylibReport = null
    dylibTokenInvalid = false
    const result = await store.previewReloadDylibs(instance)
    if (reqId !== dylibRequestId || dylibTarget !== instance)
      return
    dylibPreviewLoading = false
    if (!result) {
      dylibError = m.network_error()
      return
    }
    if (!result.success) {
      dylibError = result.error.message || m.operation_failed()
      return
    }
    if (result.data.error) {
      dylibError = result.data.error
      return
    }
    if (result.data.preview) {
      dylibPreview = result.data.preview
      return
    }
    dylibError = m.operation_failed()
  }

  async function confirmDylibReload() {
    if (!dylibTarget || !dylibPreview?.confirmToken || store.saving || dylibPreviewLoading || dylibTokenInvalid)
      return
    const instance = dylibTarget
    const token = dylibPreview.confirmToken
    const reqId = ++dylibRequestId
    dylibError = ''
    const result = await store.reloadDylibs(instance, token)
    if (reqId !== dylibRequestId || dylibTarget !== instance)
      return
    if (!result) {
      dylibError = m.network_error()
      return
    }
    if (!result.success) {
      dylibError = result.error.message || m.operation_failed()
      return
    }
    if (!result.data.executed) {
      dylibTokenInvalid = true
      dylibError = result.data.error || m.operation_failed()
      return
    }
    dylibReport = result.data.report ?? {
      updatedCodes: [],
      skippedUnchanged: 0,
      rejectedCount: 0,
      results: [],
    }
    dylibPreview = null
  }

  function closeDylibReload() {
    if (store.saving || dylibPreviewLoading)
      return
    dylibRequestId++
    dylibTarget = ''
    dylibPreview = null
    dylibReport = null
    dylibError = ''
    dylibTokenInvalid = false
  }

  function formatBytes(bytes: number): string {
    if (bytes < 1024)
      return `${bytes} B`
    if (bytes < 1024 * 1024)
      return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  }

  function candidateBadgeVariant(status: SpacegateDylibCandidate['status']): 'primary' | 'warning' | 'ghost' | 'error' {
    if (status === 'new')
      return 'primary'
    if (status === 'upgrade')
      return 'warning'
    if (status === 'rejected')
      return 'error'
    return 'ghost'
  }

  function candidateStatusLabel(status: SpacegateDylibCandidate['status']): string {
    if (status === 'new')
      return m.instance_reload_dylibs_status_new()
    if (status === 'upgrade')
      return m.instance_reload_dylibs_status_upgrade()
    if (status === 'rejected')
      return m.instance_reload_dylibs_status_rejected()
    return m.instance_reload_dylibs_status_unchanged()
  }

  function resultBadgeVariant(status: string): 'success' | 'ghost' | 'error' {
    if (status === 'loaded')
      return 'success'
    if (status === 'rejected')
      return 'error'
    return 'ghost'
  }

  function resultStatusLabel(status: string): string {
    if (status === 'loaded')
      return m.instance_reload_dylibs_status_loaded()
    if (status === 'rejected')
      return m.instance_reload_dylibs_status_rejected()
    if (status === 'unchanged')
      return m.instance_reload_dylibs_status_unchanged()
    return status
  }

  async function selectGateway(name: string) {
    store.selectedGateway = name
    // 网关切换后旧路由不再属于当前网关，必须清空，避免用错网关/路由组合触发重载。
    store.selectedRoute = ''
    await store.loadRoutes(name)
  }
</script>

<ListPageLayout title={m.nav_instances()} description={m.instances_description()} testid="instances-page" contentClass="min-h-0 flex-1">
  {#snippet actions()}
    <Button variant="outline" size="sm" loading={store.loading} onclick={() => void store.loadInstances()}>{m.home_refresh()}</Button>
  {/snippet}

  <Card bordered>
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex min-w-0 flex-wrap items-center gap-2 text-sm">
        <Badge variant={online === store.instances.length && store.instances.length > 0 ? 'success' : online === 0 ? 'error' : 'warning'}>{m.instance_health_summary({ online: String(online), total: String(store.instances.length) })}</Badge>
        <span class="text-xs text-base-content/45 sm:text-sm">{m.instance_reload_hint()}</span>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <Select class="w-full sm:w-48" value={store.selectedGateway} options={gatewayOptions} placeholder={m.select_gateway()} onchange={name => void selectGateway(name)} data-testid="instance-gateway-select" />
        <Select class="w-full sm:w-48" value={store.selectedRoute} options={routeOptions} placeholder={m.select_route()} onchange={(value) => { store.selectedRoute = value }} data-testid="instance-route-select" />
      </div>
    </div>
  </Card>

  <DataSurface class="min-h-0 flex-1">
    {#if store.instances.length === 0}
      <div class="p-6">
        <Empty title={m.instance_empty()} description={m.instances_description()} />
      </div>
    {:else}
      <ResponsiveList items={store.instances} keyOf={instance => instance}>
        {#snippet desktop()}
          <table class="table w-full text-sm">
            <thead>
              <tr class="text-left text-xs text-base-content/50">
                <th class="px-3 py-2">{m.instance_id()}</th>
                <th class="px-3 py-2">{m.instance_status()}</th>
                <th class="px-3 py-2">{m.actions()}</th>
              </tr>
            </thead>
            <tbody>
              {#each store.instances as instance (instance)}
                <tr class="border-t border-base-content/8">
                  <td class="break-all px-3 py-2 font-mono text-xs">{instance} <Button size="xs" variant="ghost" onclick={() => void copyInstance(instance)}>{copiedInstance === instance ? m.json_copied() : m.json_copy()}</Button></td>
                  <td class="px-3 py-2">
                    <Badge size="sm" variant={store.health[instance] === true ? 'success' : store.health[instance] === false ? 'error' : 'ghost'}>
                      {store.health[instance] === true ? m.instance_online() : store.health[instance] === false ? m.instance_offline() : m.instance_unknown()}
                    </Badge>
                  </td>
                  <td class="px-3 py-2">
                    <div class="flex flex-wrap gap-1">
                      <Button size="xs" variant="outline" loading={store.saving} disabled={!store.selectedGateway} onclick={() => void reloadGateway(instance)}>{m.instance_reload_gateway()}</Button>
                      <Button size="xs" variant="ghost" loading={store.saving} onclick={() => void reloadRoute(instance)} disabled={!store.selectedGateway || !store.selectedRoute}>{m.instance_reload_route()}</Button>
                      <Button size="xs" variant="outline" disabled={store.saving || dylibPreviewLoading} onclick={() => void openDylibReload(instance)} data-testid="instance-reload-dylibs">{m.instance_reload_dylibs()}</Button>
                      <Button size="xs" variant="error" loading={store.saving} onclick={() => { globalReloadTarget = instance }}>{m.instance_reload_global()}</Button>
                    </div>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        {/snippet}
        {#snippet mobile(instance)}
          <Card bordered>
            <div class="flex items-start justify-between gap-2">
              <span class="min-w-0 break-all font-mono text-xs">{instance}</span>
              <Badge size="sm" variant={store.health[instance] === true ? 'success' : store.health[instance] === false ? 'error' : 'ghost'}>
                {store.health[instance] === true ? m.instance_online() : store.health[instance] === false ? m.instance_offline() : m.instance_unknown()}
              </Badge>
            </div>
            <div class="mt-3 flex flex-wrap gap-1">
              <Button size="xs" variant="ghost" onclick={() => void copyInstance(instance)}>{copiedInstance === instance ? m.json_copied() : m.json_copy()}</Button>
              <Button size="xs" variant="outline" loading={store.saving} disabled={!store.selectedGateway} onclick={() => void reloadGateway(instance)}>{m.instance_reload_gateway()}</Button>
              <Button size="xs" variant="ghost" loading={store.saving} onclick={() => void reloadRoute(instance)} disabled={!store.selectedGateway || !store.selectedRoute}>{m.instance_reload_route()}</Button>
              <Button size="xs" variant="outline" disabled={store.saving || dylibPreviewLoading} onclick={() => void openDylibReload(instance)} data-testid="instance-reload-dylibs-mobile">{m.instance_reload_dylibs()}</Button>
              <Button size="xs" variant="error" loading={store.saving} onclick={() => { globalReloadTarget = instance }}>{m.instance_reload_global()}</Button>
            </div>
          </Card>
        {/snippet}
      </ResponsiveList>
    {/if}
  </DataSurface>
</ListPageLayout>

<Modal open={!!globalReloadTarget} title={m.instance_reload_confirm_title()} onclose={() => { globalReloadTarget = '' }} closeOnBackdrop={!store.saving} closeOnEscape={!store.saving}>
  <p class="text-sm leading-6 text-base-content/70">{m.instance_reload_global_confirm({ instance: globalReloadTarget })}</p>
  {#snippet footer()}
    <Button variant="ghost" disabled={store.saving} onclick={() => { globalReloadTarget = '' }}>{m.cancel()}</Button>
    <Button variant="error" loading={store.saving} onclick={() => void confirmGlobalReload()}>{m.instance_reload_confirm_action()}</Button>
  {/snippet}
</Modal>

<Modal
  open={!!dylibTarget}
  title={m.instance_reload_dylibs_title()}
  size="3xl"
  onclose={closeDylibReload}
  closeOnBackdrop={!store.saving && !dylibPreviewLoading}
  closeOnEscape={!store.saving && !dylibPreviewLoading}
  data-testid="dylib-reload-modal"
>
  <div class="space-y-4">
    <p class="break-all font-mono text-xs text-base-content/60">{m.instance_reload_dylibs_target({ instance: dylibTarget })}</p>

    {#if store.conflict}
      <VersionConflictBanner {store} />
    {/if}

    {#if dylibError}
      <Alert variant="info" class="border-error/40 bg-error/10 text-error" data-testid="dylib-reload-error">{dylibError}</Alert>
    {/if}

    {#if dylibPreviewLoading}
      <div class="space-y-2 py-2" data-testid="dylib-reload-loading">
        <p class="text-sm text-base-content/60">{m.instance_reload_dylibs_previewing()}</p>
        <Skeleton class="h-10 w-full" />
        <Skeleton class="h-10 w-full" />
      </div>
    {:else if dylibReport}
      <Alert variant="success" data-testid="dylib-reload-report">
        {m.instance_reload_dylibs_report_summary({
          updated: dylibReport.updatedCodes.length > 0 ? dylibReport.updatedCodes.join(', ') : m.instance_reload_dylibs_none(),
          skipped: String(dylibReport.skippedUnchanged),
          rejected: String(dylibReport.rejectedCount),
        })}
      </Alert>

      {#if dylibReport.results.length > 0}
        <div class="max-h-72 overflow-auto rounded-lg border border-base-content/10">
          <table class="table w-full text-xs">
            <thead>
              <tr class="text-left text-base-content/50">
                <th class="px-3 py-2">{m.instance_reload_dylibs_file()}</th>
                <th class="px-3 py-2">{m.instance_reload_dylibs_status()}</th>
              </tr>
            </thead>
            <tbody>
              {#each dylibReport.results as item (item.path)}
                <tr class="border-t border-base-content/8 align-top">
                  <td class="px-3 py-2">
                    <div class="break-all font-mono">{item.path}</div>
                    {#if item.codes.length > 0}
                      <div class="mt-1 flex flex-wrap gap-1">
                        {#each item.codes as code (code)}
                          <Badge size="sm" variant="ghost">{code}</Badge>
                        {/each}
                      </div>
                    {/if}
                    {#if item.error}
                      <p class="mt-1 break-words text-error">{item.error}</p>
                    {/if}
                  </td>
                  <td class="whitespace-nowrap px-3 py-2">
                    <Badge size="sm" variant={resultBadgeVariant(item.status)}>{resultStatusLabel(item.status)}</Badge>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    {:else if dylibPreview}
      {#if dylibPreview.warnings.length > 0}
        <Alert variant="info" class="border-warning/40 bg-warning/10 text-base-content" title={m.instance_reload_dylibs_risk_title()} data-testid="dylib-reload-warnings">
          <ul class="list-disc space-y-1 pl-4 text-xs leading-5">
            {#each dylibPreview.warnings as warning (warning)}
              <li>{warning}</li>
            {/each}
          </ul>
        </Alert>
      {/if}

      <div class="space-y-1 text-xs text-base-content/70">
        {#if dylibPreview.dirs.length > 0}
          <div class="break-all">
            <span class="font-medium text-base-content/80">{m.instance_reload_dylibs_dirs()}:</span>
            <span class="ml-1 font-mono">{dylibPreview.dirs.join(', ')}</span>
          </div>
        {/if}
        <div>
          {m.instance_reload_dylibs_summary({
            pending: String(dylibPreview.pendingChanges),
            expires: String(dylibPreview.expiresInSecs),
          })}
        </div>
      </div>

      {#if dylibPreview.candidates.length === 0}
        <Empty title={m.instance_reload_dylibs_empty()} />
      {:else}
        <div class="max-h-72 overflow-auto rounded-lg border border-base-content/10">
          <table class="table w-full text-xs">
            <thead>
              <tr class="text-left text-base-content/50">
                <th class="px-3 py-2">{m.instance_reload_dylibs_file()}</th>
                <th class="px-3 py-2">{m.instance_reload_dylibs_size()}</th>
                <th class="px-3 py-2">{m.instance_reload_dylibs_status()}</th>
              </tr>
            </thead>
            <tbody>
              {#each dylibPreview.candidates as item (item.path)}
                <tr class="border-t border-base-content/8 align-top">
                  <td class="px-3 py-2">
                    <div class="break-all font-mono">{item.path}</div>
                    {#if item.sha256}
                      <div class="mt-0.5 font-mono text-[11px] text-base-content/45" title={item.sha256}>sha256: {item.sha256.slice(0, 12)}…</div>
                    {/if}
                    {#if item.reason}
                      <p class="mt-1 break-words text-error">{item.reason}</p>
                    {/if}
                  </td>
                  <td class="whitespace-nowrap px-3 py-2 tabular-nums text-base-content/70">{formatBytes(item.fileSize)}</td>
                  <td class="whitespace-nowrap px-3 py-2">
                    <Badge size="sm" variant={candidateBadgeVariant(item.status)}>{candidateStatusLabel(item.status)}</Badge>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}

      {#if dylibPreview.pendingChanges === 0}
        <p class="text-xs text-base-content/60">{m.instance_reload_dylibs_no_pending()}</p>
      {/if}
    {/if}
  </div>

  {#snippet footer()}
    {#if dylibReport}
      <Button variant="primary" onclick={closeDylibReload}>{m.close()}</Button>
    {:else}
      <Button variant="ghost" disabled={store.saving || dylibPreviewLoading} onclick={closeDylibReload}>{m.cancel()}</Button>
      <Button variant="outline" loading={dylibPreviewLoading} disabled={store.saving} onclick={() => void runDylibPreview(dylibTarget)} data-testid="dylib-reload-repreview">{m.instance_reload_dylibs_repreview()}</Button>
      {#if dylibPreview}
        <Button
          variant="error"
          loading={store.saving}
          disabled={dylibPreviewLoading || dylibTokenInvalid || dylibPreview.pendingChanges === 0 || !dylibPreview.confirmToken}
          onclick={() => void confirmDylibReload()}
          data-testid="dylib-reload-confirm"
        >
          {m.instance_reload_dylibs_confirm()}
        </Button>
      {/if}
    {/if}
  {/snippet}
</Modal>
