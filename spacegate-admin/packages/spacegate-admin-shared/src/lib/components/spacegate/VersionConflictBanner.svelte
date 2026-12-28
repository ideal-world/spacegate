<script lang="ts">
  import type { ManagementStore } from '../../stores/management-store.svelte.js'
  import { Alert } from '@h-ai/ui/components/compounds/index'
  import { Button } from '@h-ai/ui/components/primitives/index'
  import * as m from '../../paraglide/messages.js'

  interface Props { store: ManagementStore }
  const { store }: Props = $props()
  let confirming = $state(false)
</script>

{#if store.conflict}
  <Alert variant="info" class="border-warning/40 bg-warning/10 text-base-content" title={m.version_conflict_title()} data-testid="version-conflict">
    <div class="space-y-3">
      <p class="text-sm leading-6">{m.version_conflict({ version: String(store.conflictServerVersion ?? '?') })}</p>
      <p class="text-xs text-base-content/60">{m.version_conflict_hint()}</p>
      {#if confirming}
        <div class="flex flex-wrap gap-2" data-testid="version-conflict-confirmation">
          <Button size="sm" variant="ghost" onclick={() => { confirming = false }} data-testid="version-conflict-cancel">{m.cancel()}</Button>
          <Button size="sm" variant="error" loading={store.loading} onclick={() => void store.reloadAfterConflict()} data-testid="version-conflict-confirm">{m.version_conflict_reload()}</Button>
        </div>
      {:else}
        <Button size="sm" variant="outline" onclick={() => { confirming = true }} data-testid="version-conflict-reload">{m.version_conflict_reload()}</Button>
      {/if}
    </div>
  </Alert>
{/if}
