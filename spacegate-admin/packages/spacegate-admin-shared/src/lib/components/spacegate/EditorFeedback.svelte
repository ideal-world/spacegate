<!-- @component EditorFeedback 最上层编辑器的错误与放弃确认弹窗，取消不依赖表单校验。 -->
<script lang="ts">
  import type { ManagementStore } from '../../stores/management-store.svelte.js'
  import { Modal } from '@h-ai/ui/components/compounds/index'
  import { Button } from '@h-ai/ui/components/primitives/index'
  import { untrack } from 'svelte'
  import * as m from '../../paraglide/messages.js'
  import VersionConflictBanner from './VersionConflictBanner.svelte'

  interface Props {
    store: ManagementStore
    active: boolean
    prefix: string
    discardOpen?: boolean
    discardMessage?: string
    ondiscard: () => void
    /** 纯操作反馈只需确认，不显示编辑草稿的放弃按钮。 */
    onacknowledge?: () => void
  }
  let { store, active, prefix, discardOpen = $bindable(false), discardMessage = m.draft_discard_confirm(), ondiscard, onacknowledge }: Props = $props()
  const owner = Symbol('editor-feedback')
  const current = $derived(store.editorFeedbackScopes.at(-1) === owner)

  // 只让最上层编辑器处理反馈；关闭后清理本次操作消息，避免泄漏到下层页面。
  $effect(() => {
    if (!active)
      return
    untrack(() => {
      store.editorFeedbackScopes = [...store.editorFeedbackScopes, owner]
      store.notice = ''
    })
    return () => untrack(() => {
      store.editorFeedbackScopes = store.editorFeedbackScopes.filter(item => item !== owner)
      store.notice = ''
    })
  })

  function discard() {
    discardOpen = false
    store.error = ''
    store.notice = ''
    ondiscard()
  }

  function dismissError() {
    store.error = ''
    onacknowledge?.()
  }
</script>

<Modal open={active && current && !!store.error && !discardOpen} title={m.editor_action_failed()} size="md" width="min(32rem, calc(100vw - 2rem))" height="auto" closeOnBackdrop={false} onclose={dismissError} data-testid={`${prefix}-error-dialog`}>
  <p class="whitespace-pre-wrap break-words text-sm leading-6" role="alert">{store.error}</p>
  {#if store.conflict}<div class="mt-4"><VersionConflictBanner {store} /></div>{/if}
  {#snippet footer()}
    {#if !onacknowledge}<Button variant="ghost" onclick={discard} data-testid={`${prefix}-error-exit`}>{m.editor_discard_exit()}</Button>{/if}
    <Button variant="primary" onclick={dismissError} data-testid={`${prefix}-error-edit`}>{onacknowledge ? m.editor_acknowledge() : m.editor_continue_edit()}</Button>
  {/snippet}
</Modal>

<Modal open={active && discardOpen} title={m.editor_discard_title()} size="md" width="min(32rem, calc(100vw - 2rem))" height="auto" closeOnBackdrop={false} onclose={() => { discardOpen = false }} data-testid={`${prefix}-discard-confirm`}>
  <p class="whitespace-pre-wrap break-words text-sm leading-6">{discardMessage}</p>
  {#snippet footer()}
    <Button variant="ghost" onclick={() => { discardOpen = false }} data-testid={`${prefix}-discard-cancel`}>{m.editor_continue_edit()}</Button>
    <Button variant="error" onclick={discard} data-testid={`${prefix}-discard-apply`}>{m.editor_discard_exit()}</Button>
  {/snippet}
</Modal>
