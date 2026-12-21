<script lang="ts">
  import type { ManagementStore } from '../stores/management-store.svelte.js'
  import { Card, Empty, PageHeader, Skeleton } from '@h-ai/ui/components/compounds/index'
  import { Badge, Button } from '@h-ai/ui/components/primitives/index'
  import * as m from '../paraglide/messages.js'
  import { asRecord, asRecordArray, backendSummary, readNumber, readString, routeMatchSummary } from '../spacegate/model.js'
  import StatCard from '../components/layouts/StatCard.svelte'

  interface Props { store: ManagementStore }
  const { store }: Props = $props()

  const online = $derived(store.instances.filter(instance => store.health[instance] === true).length)
  const healthBadgeVariant = $derived<'ghost' | 'success' | 'error' | 'warning'>(
    store.instances.length === 0
      ? 'ghost'
      : online === store.instances.length
        ? 'success'
        : online === 0
          ? 'error'
          : 'warning',
  )
  const gateway = $derived(asRecord(store.gateway))
  const gatewayName = $derived(readString(gateway, 'name') || store.selectedGateway)
  const listeners = $derived(asRecordArray(gateway?.listeners))
  const parameters = $derived(asRecord(gateway?.parameters))
  const redisUrl = $derived(readString(parameters, 'redis_url') || '—')
  const routePreview = $derived(store.routes.slice(0, 6))
  const listenerItems = $derived(listeners.map((item) => {
    const protocol = asRecord(item.protocol)
    const name = readString(item, 'name')
    const port = readNumber(item, 'port')
    const type = readString(protocol, 'type')
    const endpoint = port !== undefined ? `${name}:${port}` : name
    return type ? `${endpoint}/${type}` : endpoint
  }).filter(Boolean))

  function routeBackends(route: Record<string, unknown>): unknown[] {
    if (route.kind === 'MCPRoute')
      return asRecordArray(route.backends)
    return asRecordArray(route.rules).flatMap(rule => asRecordArray(rule.backends))
  }

  function routeBackendSummary(route: Record<string, unknown>): string {
    const backends = routeBackends(route)
    const first = backendSummary(backends[0])
    if (!first)
      return '—'
    return backends.length > 1 ? `${first} +${backends.length - 1}` : first
  }

  function routePriorityText(route: Record<string, unknown>): string {
    if (route.kind === 'MCPRoute')
      return '—'
    const priority = readNumber(route, 'priority')
    return priority !== undefined ? String(priority) : '—'
  }
</script>

<section class="min-w-0 shrink-0 space-y-5" data-testid="overview-page">
  <PageHeader class="mb-0" title={m.nav_overview()} description={m.overview_description()}>
    {#snippet actions()}
      <div class="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" loading={store.loading} onclick={() => void store.loadOverview()}>{m.home_refresh()}</Button>
        <Button variant="primary" size="sm" onclick={() => void store.navigate('gateways')}>{m.gateway_create()}</Button>
      </div>
    {/snippet}
  </PageHeader>

  <div class="grid grid-cols-1 gap-4 min-[420px]:grid-cols-2 xl:grid-cols-4">
    <StatCard label={m.overview_gateway_count()} value={store.gateways.length} icon="icon-[tabler--network]" valueTestId="overview-gateways">
      {#snippet action()}
        <Button size="xs" variant="ghost" class="gap-0.5 text-base-content/60 hover:text-primary" onclick={() => void store.navigate('gateways')}>
          {m.overview_open()}<span class="icon-[tabler--chevron-right] size-3.5" aria-hidden="true"></span>
        </Button>
      {/snippet}
    </StatCard>
    <StatCard label={m.overview_route_count()} value={store.routes.length} icon="icon-[tabler--route]" valueTestId="overview-routes">
      {#snippet action()}
        <Button size="xs" variant="ghost" class="gap-0.5 text-base-content/60 hover:text-primary" onclick={() => void store.navigate('routes')}>
          {m.overview_open()}<span class="icon-[tabler--chevron-right] size-3.5" aria-hidden="true"></span>
        </Button>
      {/snippet}
    </StatCard>
    <StatCard label={m.overview_plugin_count()} value={store.plugins.length} icon="icon-[tabler--plug]" valueTestId="overview-plugins">
      {#snippet action()}
        <Button size="xs" variant="ghost" class="gap-0.5 text-base-content/60 hover:text-primary" onclick={() => void store.navigate('plugins')}>
          {m.overview_open()}<span class="icon-[tabler--chevron-right] size-3.5" aria-hidden="true"></span>
        </Button>
      {/snippet}
    </StatCard>
    <StatCard label={m.overview_instance_health()} value={`${online}/${store.instances.length}`} icon="icon-[tabler--server-2]" valueTestId="overview-health">
      {#snippet action()}
        <Button size="xs" variant="ghost" class="gap-0.5 text-base-content/60 hover:text-primary" onclick={() => void store.navigate('instances')}>
          {m.overview_open()}<span class="icon-[tabler--chevron-right] size-3.5" aria-hidden="true"></span>
        </Button>
      {/snippet}
    </StatCard>
  </div>

  <div class="grid items-stretch gap-5 lg:grid-cols-2">
    <Card bordered class="h-full">
      {#snippet header()}
        <div class="flex w-full min-w-0 items-center justify-between gap-2">
          <h2 class="truncate text-sm font-semibold">{m.overview_current_gateway()}</h2>
          {#if gateway}
            <Badge size="sm" variant="ghost" class="shrink-0">{m.version()} {store.version}</Badge>
          {/if}
        </div>
      {/snippet}
      {#if store.loading && !gateway}
        <div class="flex-1 space-y-3 pt-1"><Skeleton variant="title" /><Skeleton count={3} /></div>
      {:else if gateway}
        <div class="flex flex-1 flex-col gap-4 pt-1">
          <div class="flex min-w-0 items-center gap-2.5">
            <span class="grid size-7 shrink-0 place-items-center rounded-md bg-primary/10 text-primary" aria-hidden="true">
              <span class="icon-[tabler--network] size-4"></span>
            </span>
            <span class="min-w-0 truncate text-base font-semibold" title={gatewayName}>{gatewayName}</span>
          </div>
          <dl class="divide-y divide-base-300/60 rounded-lg border border-base-300/70 bg-base-200/30 text-sm">
            <div class="grid gap-1 px-3 py-2.5 sm:grid-cols-[6.5rem_minmax(0,1fr)] sm:items-baseline sm:gap-3">
              <dt class="text-xs text-base-content/55">{m.gateway_listeners()}</dt>
              <dd class="min-w-0">
                {#if listenerItems.length > 0}
                  <div class="flex flex-wrap gap-1.5">
                    {#each listenerItems as listener, index (`${listener}-${index}`)}
                      <span class="inline-flex max-w-full break-all rounded bg-base-100 px-1.5 py-0.5 font-mono text-xs ring-1 ring-inset ring-base-300">{listener}</span>
                    {/each}
                  </div>
                {:else}
                  <span class="font-mono text-xs text-base-content/50">—</span>
                {/if}
              </dd>
            </div>
            <div class="grid gap-1 px-3 py-2.5 sm:grid-cols-[6.5rem_minmax(0,1fr)] sm:items-baseline sm:gap-3">
              <dt class="text-xs text-base-content/55">{m.gateway_plugins()}</dt>
              <dd class="font-mono text-xs font-medium tabular-nums">{asRecordArray(gateway?.plugins).length}</dd>
            </div>
            <div class="grid gap-1 px-3 py-2.5 sm:grid-cols-[6.5rem_minmax(0,1fr)] sm:items-baseline sm:gap-3">
              <dt class="text-xs text-base-content/55">{m.gateway_redis_url()}</dt>
              <dd class="min-w-0 break-all font-mono text-xs text-base-content/85">{redisUrl}</dd>
            </div>
          </dl>
          <div class="mt-auto flex flex-wrap items-center gap-2 border-t border-base-300/60 pt-3">
            <Button size="sm" variant="outline" onclick={() => void store.navigate('gateways')}>{m.gateway_edit()}</Button>
            <Button size="sm" variant="ghost" onclick={() => void store.navigate('routes')}>{m.overview_configure_routes()}</Button>
          </div>
        </div>
      {:else}
        <div class="flex flex-1 items-center justify-center">
          <Empty size="sm" title={m.overview_no_gateway()} description={m.gateway_empty()}>
            {#snippet action()}
              <Button size="sm" variant="primary" onclick={() => void store.navigate('gateways')}>{m.gateway_create()}</Button>
            {/snippet}
          </Empty>
        </div>
      {/if}
    </Card>

    <Card bordered class="h-full">
      {#snippet header()}
        <div class="flex w-full min-w-0 items-center justify-between gap-2">
          <h2 class="truncate text-sm font-semibold">{m.overview_instance_health()}</h2>
          <Badge size="sm" variant={healthBadgeVariant} class="shrink-0 tabular-nums">{online}/{store.instances.length}</Badge>
        </div>
      {/snippet}
      <div class="flex flex-1 flex-col gap-4 pt-1">
        {#if store.loading && store.instances.length === 0}
          <div class="flex-1 space-y-2.5"><Skeleton count={3} /></div>
        {:else if store.instances.length === 0}
          <div class="flex flex-1 items-center justify-center">
            <Empty size="sm" title={m.instance_empty()} />
          </div>
        {:else}
          <ul class="max-h-56 flex-1 divide-y divide-base-300/60 overflow-y-auto rounded-lg border border-base-300/70 bg-base-200/30">
            {#each store.instances as instance (instance)}
              {@const status = store.health[instance]}
              <li class="flex items-center justify-between gap-3 px-3 py-2.5 text-sm transition-colors hover:bg-base-100/70">
                <div class="flex min-w-0 flex-1 items-center gap-2.5">
                  <span
                    class="size-2 shrink-0 rounded-full {status === true ? 'bg-success' : status === false ? 'bg-error' : 'bg-base-content/30'}"
                    aria-hidden="true"
                  ></span>
                  <span class="min-w-0 truncate font-mono text-xs" title={instance}>{instance}</span>
                </div>
                <Badge size="sm" variant={status === true ? 'success' : status === false ? 'error' : 'ghost'} class="shrink-0 whitespace-nowrap">
                  {status === true ? m.instance_online() : status === false ? m.instance_offline() : m.instance_unknown()}
                </Badge>
              </li>
            {/each}
          </ul>
        {/if}
        <div class="mt-auto flex items-center justify-end border-t border-base-300/60 pt-3">
          <Button size="sm" variant="outline" onclick={() => void store.navigate('instances')}>{m.overview_open()}</Button>
        </div>
      </div>
    </Card>
  </div>

  <Card bordered>
    {#snippet header()}
      <div class="flex w-full min-w-0 flex-wrap items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-2">
          <h2 class="truncate text-sm font-semibold">{m.overview_routes()}</h2>
          {#if store.routes.length > 0}
            <Badge size="sm" variant="ghost" class="shrink-0 tabular-nums">
              {routePreview.length < store.routes.length ? `${routePreview.length} / ${store.routes.length}` : store.routes.length}
            </Badge>
          {/if}
        </div>
        {#if routePreview.length > 0}
          <Button size="sm" variant="outline" onclick={() => void store.navigate('routes')}>{m.overview_view_all_routes()}</Button>
        {/if}
      </div>
    {/snippet}
    {#if store.loading && routePreview.length === 0}
      <div class="space-y-2.5 pt-1"><Skeleton count={3} /></div>
    {:else if routePreview.length === 0}
      <Empty size="sm" title={m.route_empty()} description={m.routes_description()}>
        {#snippet action()}
          <Button size="sm" variant="outline" onclick={() => void store.navigate('routes')}>{m.overview_configure_routes()}</Button>
        {/snippet}
      </Empty>
    {:else}
      <div class="hidden pt-1 md:block">
        <div class="overflow-x-auto rounded-lg border border-base-300/70">
          <table class="table table-sm w-full">
            <thead>
              <tr class="bg-base-200/40 text-xs text-base-content/55">
                <th class="font-medium">{m.route_name()}</th>
                <th class="w-28 font-medium">{m.route_type()}</th>
                <th class="font-medium">{m.route_match()}</th>
                <th class="font-medium">{m.route_backends()}</th>
                <th class="w-32 text-right font-medium">{m.route_priority()}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-base-300/60">
              {#each routePreview as item (item.name)}
                {@const record = asRecord(item.route) ?? {}}
                {@const matchText = routeMatchSummary(record) || '*'}
                {@const backendText = routeBackendSummary(record)}
                <tr class="transition-colors hover:bg-base-200/35">
                  <td class="max-w-52 truncate font-medium" title={item.name}>{item.name}</td>
                  <td class="whitespace-nowrap">
                    <Badge size="sm" variant="ghost">{record.kind === 'MCPRoute' ? m.route_type_mcp() : m.route_type_http()}</Badge>
                  </td>
                  <td class="max-w-64 truncate font-mono text-xs text-base-content/75" title={matchText}>{matchText}</td>
                  <td class="max-w-56 truncate font-mono text-xs text-base-content/75" title={backendText}>{backendText}</td>
                  <td class="whitespace-nowrap text-right font-mono text-xs tabular-nums text-base-content/70">{routePriorityText(record)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </div>
      <div class="space-y-2.5 pt-1 md:hidden">
        {#each routePreview as item (item.name)}
          {@const record = asRecord(item.route) ?? {}}
          {@const matchText = routeMatchSummary(record) || '*'}
          {@const backendText = routeBackendSummary(record)}
          <div class="min-w-0 rounded-lg border border-base-300/70 bg-base-200/25 px-3 py-2.5 text-sm">
            <div class="flex min-w-0 items-center justify-between gap-2">
              <span class="min-w-0 truncate font-medium" title={item.name}>{item.name}</span>
              <Badge size="sm" variant="ghost" class="shrink-0 whitespace-nowrap">{record.kind === 'MCPRoute' ? m.route_type_mcp() : m.route_type_http()}</Badge>
            </div>
            <dl class="mt-2 space-y-1.5 text-xs">
              <div class="flex min-w-0 items-baseline justify-between gap-3">
                <dt class="shrink-0 text-base-content/50">{m.route_match()}</dt>
                <dd class="min-w-0 truncate text-right font-mono text-base-content/80" title={matchText}>{matchText}</dd>
              </div>
              <div class="flex min-w-0 items-baseline justify-between gap-3">
                <dt class="shrink-0 text-base-content/50">{m.route_backends()}</dt>
                <dd class="min-w-0 truncate text-right font-mono text-base-content/80" title={backendText}>{backendText}</dd>
              </div>
              <div class="flex min-w-0 items-baseline justify-between gap-3">
                <dt class="shrink-0 text-base-content/50">{m.route_priority()}</dt>
                <dd class="font-mono tabular-nums text-base-content/80">{routePriorityText(record)}</dd>
              </div>
            </dl>
          </div>
        {/each}
      </div>
    {/if}
  </Card>

  <Card bordered>
    <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div class="flex min-w-0 items-start gap-3">
        <span class="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary" aria-hidden="true">
          <span class="icon-[tabler--info-circle] size-4"></span>
        </span>
        <div class="min-w-0 space-y-1">
          <h2 class="text-sm font-semibold">{m.overview_ai_title()}</h2>
          <p class="text-sm leading-relaxed text-base-content/65">{m.overview_ai_description()}</p>
        </div>
      </div>
      <div class="shrink-0">
        <Button size="sm" variant="outline" onclick={() => void store.navigate('plugins')}>{m.overview_ai_plugins()}</Button>
      </div>
    </div>
  </Card>
</section>
