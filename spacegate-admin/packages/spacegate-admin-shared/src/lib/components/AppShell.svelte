<script lang="ts">
  import type { Snippet } from 'svelte'
  import type { ManagementPage, ManagementStore } from '../stores/management-store.svelte.js'
  import type { SpacegateAdminUiPlugin } from '../plugin-extension.js'
  import { Avatar, Badge, BareButton, Button, Select } from '@h-ai/ui/components/primitives/index'
  import * as m from '../paraglide/messages.js'

  interface Props {
    platform: 'web' | 'app' | 'desktop' | 'miniapp'
    store: ManagementStore
    children: Snippet
    onhelp: () => void
    plugins?: readonly SpacegateAdminUiPlugin[]
  }
  const { platform, store, children, onhelp, plugins = [] }: Props = $props()
  type NavItem = { id: string, label: string, icon: string, order?: number, insertAfter?: string }
  const pluginItems = $derived(plugins.flatMap(plugin => (plugin.pages ?? []).filter(page => !page.nav.requiresAdmin || store.isAdmin).map(page => ({ id: page.id, label: page.nav.label(), icon: page.nav.icon, order: page.nav.order ?? 0, insertAfter: page.nav.insertAfter }))))
  const pluginNavItems = $derived([...pluginItems].sort((a, b) => a.order - b.order))
  let menuOpen = $state(false)
  let desktopMenuCollapsed = $state(false)
  const baseItems = $derived<NavItem[]>([
    ...(store.isAdmin
? [
      { id: 'overview' as const, label: m.nav_overview(), icon: 'icon-[tabler--layout-dashboard]' },
      { id: 'gateways' as const, label: m.nav_gateways(), icon: 'icon-[tabler--network]' },
      { id: 'routes' as const, label: m.nav_routes(), icon: 'icon-[tabler--route]' },
      { id: 'plugins' as const, label: m.nav_plugins(), icon: 'icon-[tabler--plug]' },
      { id: 'instances' as const, label: m.nav_instances(), icon: 'icon-[tabler--server-2]' },
      { id: 'users' as const, label: m.nav_users(), icon: 'icon-[tabler--users]' },
      { id: 'roles' as const, label: m.nav_roles(), icon: 'icon-[tabler--shield-lock]' },
      { id: 'audit' as const, label: m.nav_audit(), icon: 'icon-[tabler--file-text]' },
    ]
: []),
    { id: 'settings' as const, label: m.settings_title(), icon: 'icon-[tabler--settings]' },
  ])
  const items = $derived(pluginNavItems.reduce<NavItem[]>((items, item) => {
    const index = item.insertAfter ? items.findIndex(existing => existing.id === item.insertAfter) : -1
    return index < 0 ? [...items, item] : [...items.slice(0, index + 1), item, ...items.slice(index + 1)]
  }, baseItems))
  const title = $derived(items.find(item => item.id === store.page)?.label ?? store.info?.name ?? '')
  const gatewayOptions = $derived(store.gateways.map(name => ({ value: name, label: name })))

  function navigate(page: ManagementPage) {
    menuOpen = false
    void store.navigate(page)
  }

  async function refreshGatewayContext() {
    const previous = store.selectedGateway
    await store.loadGateways()
    if (previous !== store.selectedGateway && store.selectedGateway)
      await store.selectGateway(store.selectedGateway)
  }
</script>

<div class="flex h-dvh overflow-hidden bg-base-200/50 text-base-content" class:hai-safe-area={platform === 'app'}>
  {#if menuOpen}
    <BareButton class="fixed inset-0 z-30 bg-black/30 lg:hidden" ariaLabel={m.close_menu()} onclick={() => { menuOpen = false }} />
  {/if}
  <aside id="app-sidebar" class="fixed inset-y-0 left-0 z-40 flex w-60 shrink-0 flex-col border-r border-base-300 bg-base-100 transition-[width,transform] duration-200 lg:sticky lg:top-0 lg:h-dvh lg:translate-x-0 {desktopMenuCollapsed ? 'lg:w-20' : 'lg:w-60'} {menuOpen ? 'translate-x-0' : '-translate-x-full'}" data-testid="app-sidebar">
    <div class="flex h-16 items-center gap-3 border-b border-base-300 px-5 lg:justify-center lg:px-3">
      <span class="grid size-8 shrink-0 place-items-center rounded-lg bg-primary text-primary-content"><span class="icon-[tabler--hexagon-letter-h] size-5"></span></span>
      <span class="truncate text-sm font-semibold {desktopMenuCollapsed ? 'lg:hidden' : ''}" data-testid="app-name">{store.info?.name}</span>
    </div>
    <nav class="flex-1 space-y-1 overflow-y-auto p-3" aria-label={m.navigation()}>
      {#each items as item (item.id)}
        <button type="button" class="flex w-full items-center gap-3 rounded-md border-l-2 px-3 py-2.5 text-left text-sm transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary {desktopMenuCollapsed ? 'lg:justify-center lg:px-2' : ''} {store.page === item.id ? 'border-primary bg-primary/8 font-medium text-primary' : 'border-transparent text-base-content/65 hover:bg-base-content/4 hover:text-base-content'}" onclick={() => navigate(item.id)} data-testid="nav-{item.id}" aria-label={item.label} aria-current={store.page === item.id ? 'page' : undefined} title={desktopMenuCollapsed ? item.label : undefined}>
          <span class="{item.icon} size-4.5 shrink-0"></span><span class={desktopMenuCollapsed ? 'lg:hidden' : ''}>{item.label}</span>
        </button>
      {/each}
    </nav>
    <div class="border-t border-base-300 p-4 text-xs text-base-content/55"><span data-testid="app-version">v{store.info?.version}</span></div>
  </aside>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col">
    <header class="sticky top-0 z-20 flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-base-300 bg-base-100/95 px-3 py-2 backdrop-blur sm:h-16 sm:flex-nowrap sm:px-4 sm:py-0 lg:px-6">
      <div class="flex min-w-0 flex-1 basis-full items-center gap-2 sm:basis-auto sm:gap-3">
        <button type="button" class="rounded-md p-2 hover:bg-base-content/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary lg:hidden" aria-label={menuOpen ? m.close_menu() : m.open_menu()} aria-controls="app-sidebar" aria-expanded={menuOpen} onclick={() => { menuOpen = !menuOpen }} data-testid="mobile-menu"><span class="icon-[tabler--menu-2] size-5" aria-hidden="true"></span></button>
        <button type="button" class="hidden rounded-md p-2 hover:bg-base-content/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary lg:inline-flex" aria-label={desktopMenuCollapsed ? m.expand_menu() : m.collapse_menu()} aria-controls="app-sidebar" aria-expanded={!desktopMenuCollapsed} onclick={() => { desktopMenuCollapsed = !desktopMenuCollapsed }} data-testid="desktop-menu-toggle"><span class="{desktopMenuCollapsed ? 'icon-[tabler--chevron-right]' : 'icon-[tabler--chevron-left]'} size-5" aria-hidden="true"></span></button>
        <span class="truncate text-sm font-medium">{title}</span>
        {#if store.isAdmin}
          <div class="w-32 max-w-[28vw] shrink-0 sm:w-44"><Select value={store.selectedGateway} options={gatewayOptions} placeholder={m.select_gateway()} onchange={name => void store.selectGateway(name)} data-testid="gateway-context-select" /></div>
          <BareButton class="shrink-0 rounded-md p-2 hover:bg-base-content/5" ariaLabel={m.gateway_refresh()} onclick={() => void refreshGatewayContext()} data-testid="gateway-context-refresh"><span class="icon-[tabler--refresh] size-4"></span></BareButton>
          <BareButton class="shrink-0 rounded-md p-2 hover:bg-base-content/5" ariaLabel={m.gateway_manage()} onclick={() => navigate('gateways')} data-testid="gateway-context-manage"><span class="icon-[tabler--settings] size-4"></span></BareButton>
        {/if}
      </div>
      <div class="ml-auto flex shrink-0 items-center gap-1.5 sm:gap-3">
        <Button variant="ghost" size="sm" onclick={onhelp} data-guide="admin-help" data-testid="admin-help" ariaLabel={m.guide_help_title()}><span class="icon-[tabler--help-circle] size-4"></span><span class="hidden sm:inline">{m.guide_help_title()}</span></Button>
        <Badge variant="ghost" size="sm" data-testid="app-environment">{store.info?.env}</Badge>
        {#if store.user}
          <BareButton class="flex items-center gap-2 rounded-md px-1 py-1 hover:bg-base-content/5 sm:px-2" ariaLabel={m.settings_title()} onclick={() => navigate('settings')} data-guide="admin-profile">
            <Avatar name={store.user.displayName || store.user.username} src={store.user.avatarUrl} size="sm" />
            <span class="hidden max-w-36 truncate text-sm sm:block">{store.user.displayName || store.user.username}</span>
          </BareButton>
        {/if}
        <Button variant="ghost" size="sm" loading={store.saving} onclick={() => void store.logout()} data-testid="logout">{m.logout()}</Button>
      </div>
    </header>
    <main class="flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-auto p-4 pb-8 sm:p-6 lg:p-7 2xl:px-9" data-guide="admin-content">{@render children()}</main>
    <footer class="shrink-0 border-t border-base-300 px-6 py-3 text-center text-xs text-base-content/55">{store.info?.name} · v{store.info?.version}</footer>
  </div>
</div>
