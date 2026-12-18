<!--
  @component PluginPicker
  插件绑定表单：选择插件类型、复用现有实例或为当前资源新建实例，并设置执行优先级。
-->
<script lang="ts">
  import type { ManagementStore } from '../../stores/management-store.svelte.js'
  import type { PluginInstance, PluginPick } from '../../spacegate/model.js'
  import { Empty, FormField, Modal, Tabs } from '@h-ai/ui/components/compounds/index'
  import { Button, Input, Select } from '@h-ai/ui/components/primitives/index'
  import { tick } from 'svelte'
  import * as m from '../../paraglide/messages.js'
  import {
    asRecord,
    isWasmPluginCode,
    isWasmPluginDefinition,
    pluginKey,
    pluginReferenceName,
    readString,
  } from '../../spacegate/model.js'

  import PluginEditor from './PluginEditor.svelte'
  import WasmBindingEditor from './WasmBindingEditor.svelte'
  import EditorFeedback from './EditorFeedback.svelte'

  interface Props {
    store: ManagementStore
    open?: boolean
    /** 插件实例白名单；缺省时使用 store.plugins。 */
    instances?: PluginInstance[]
    /** 仅允许 Wasm 扩展（例如插件中心的 Wasm 页签）。 */
    wasmOnly?: boolean
    /** 是否允许创建插件实例。 */
    allowCreate?: boolean
    /** 已在当前路由级绑定的插件代码；复刻旧选择器，不允许再次选择。 */
    blockedPluginCodes?: string[]
    draftVersion?: number
    scope?: string
    owner?: string
    gatewayName?: string
    oncreated?: (instance: PluginInstance, version: number, priority: number) => void
    onpick: (pick: PluginPick) => void
  }
  let { store, open = $bindable(false), instances, wasmOnly = false, allowCreate = true, blockedPluginCodes = [], draftVersion = 0, scope = 'route', owner = '', gatewayName, oncreated, onpick }: Props = $props()

  interface PluginCard {
    code: string
    title: string
    description: string
    version: string
    mono: boolean
  }

  let activeTab = $state<'native' | 'wasm'>('native')
  let selectionMode = $state<'reference' | 'create'>('reference')
  let selectedCode = $state('')
  let nativeEditor: PluginEditor | undefined = $state()
  let wasmEditor: WasmBindingEditor | undefined = $state()
  let selectedInstanceKey = $state('')
  let selectedWasmKey = $state('')
  let priority = $state('0')
  let previousOpen = false
  let controlsReady = $state(false)

  const tabItems = $derived(wasmOnly
    ? [{ key: 'wasm', label: m.plugin_tab_wasm() }]
    : [{ key: 'native', label: m.plugin_tab_native() }, { key: 'wasm', label: m.plugin_tab_wasm() }])
  const pool = $derived(instances ?? store.plugins)
  const nativeCards = $derived(store.pluginAttrs
    .map((attr): PluginCard => {
      const meta = asRecord(attr.meta) ?? {}
      const code = readString(attr, 'code')
      return {
        code,
        title: readString(meta, 'title') || code,
        description: readString(meta, 'description'),
        version: readString(meta, 'version'),
        mono: attr.mono === true,
      }
    })
    .filter(card => !isWasmPluginCode(card.code) && !blockedPluginCodes.includes(card.code))
    .sort((a, b) => a.title.localeCompare(b.title) || a.code.localeCompare(b.code)))
  const nativeOptions = $derived(nativeCards.map(card => ({ value: card.code, label: `${card.title} · ${card.code}${card.version ? ` · v${card.version}` : ''}` })))
  const nativeInstances = $derived(pool
    .filter(instance => instance.ref.kind === 'named' && !isWasmPluginCode(instance.ref.code))
    .sort((a, b) => instanceTitle(a).localeCompare(instanceTitle(b)) || pluginReferenceName(a.ref).localeCompare(pluginReferenceName(b.ref))))
  const existingOptions = $derived(nativeInstances
    .filter(instance => instance.ref.code === selectedCode)
    .map(instance => ({
      value: pluginKey(instance.ref),
      label: `${instanceTitle(instance)} · ${pluginReferenceName(instance.ref)}`,
    })))
  const wasmInstances = $derived(pool
    .filter(isWasmPluginDefinition)
    .filter(instance => !blockedPluginCodes.includes(instance.ref.code))
    .sort((a, b) => instanceTitle(a).localeCompare(instanceTitle(b)) || pluginReferenceName(a.ref).localeCompare(pluginReferenceName(b.ref))))
  const wasmOptions = $derived(wasmInstances.map(instance => ({
    value: pluginKey(instance.ref),
    label: `${instanceTitle(instance)} · ${pluginReferenceName(instance.ref)}`,
  })))
  const selectedCard = $derived(nativeCards.find(card => card.code === selectedCode))
  const parsedPriority = $derived(Number(priority))
  const validPriority = $derived(Number.isInteger(parsedPriority) && parsedPriority >= -2_147_483_648 && parsedPriority <= 2_147_483_647)

  $effect(() => {
    if (open && !previousOpen) {
      activeTab = wasmOnly ? 'wasm' : 'native'
      selectionMode = 'reference'
      selectedCode = ''
      selectedInstanceKey = ''
      selectedWasmKey = ''
      priority = '0'
    }
    previousOpen = open
  })

  // Modal 完成初始焦点处理后再挂载 Select，避免焦点自动展开选项。
  $effect(() => {
    if (!open) {
      controlsReady = false
      return
    }
    let cancelled = false
    void tick().then(() => {
      if (!cancelled)
        controlsReady = true
    })
    return () => {
      cancelled = true
    }
  })

  $effect(() => {
    if (!selectedCode || existingOptions.some(option => option.value === selectedInstanceKey))
      return
    selectedInstanceKey = existingOptions[0]?.value ?? ''
  })

  $effect(() => {
    if (!selectedWasmKey || wasmOptions.some(option => option.value === selectedWasmKey))
      return
    selectedWasmKey = wasmOptions[0]?.value ?? ''
  })

  function instanceTitle(instance: PluginInstance): string {
    return instance.displayName
      || readString(instance.spec, 'title')
      || readString(instance.spec, 'plugin_name')
      || pluginReferenceName(instance.ref)
  }

  const selectedWasm = $derived(wasmInstances.find(item => pluginKey(item.ref) === selectedWasmKey) ?? null)
  const creating = $derived(activeTab === 'native' && selectionMode === 'create' && allowCreate && !!selectedCode && !selectedCard?.mono)

  function requestClose() {
    if (store.saving) {
      open = true
      return
    }
    if (creating && nativeEditor)
      nativeEditor.requestClose()
    else if (activeTab === 'wasm' && wasmEditor)
      wasmEditor.requestClose()
    else
      open = false
  }

  function created(instance: PluginInstance, version: number) {
    oncreated?.(instance, version, parsedPriority)
    open = false
  }

  function saveSelection() {
    if (!validPriority)
      return

    const instance = nativeInstances.find(item => pluginKey(item.ref) === selectedInstanceKey && item.ref.code === selectedCode)
    if (!instance)
      return
    onpick({ type: 'instance', instance, priority: parsedPriority })
    open = false
  }
</script>

<Modal bind:open title={m.plugin_picker_title()} size="lg" width="min(48rem, calc(100vw - clamp(2rem, 5.2vw, 4rem)))" class="min-w-0" height="calc(100dvh - 4rem)" bodyOverflow="hidden" bodyClass="flex min-w-0 flex-col" closeOnBackdrop={false} closeOnEscape={!store.saving} onclose={requestClose} data-testid="plugin-picker">
  <div class="flex h-full min-h-0 flex-col gap-4">
    <EditorFeedback {store} active={open && !creating && !(activeTab === 'wasm' && selectedWasm)} prefix="plugin-picker" ondiscard={() => { open = false }} />
    <p class="text-sm leading-6 text-base-content/60">{m.plugin_picker_desc()}</p>
    {#if controlsReady}
    <div class="max-h-[65%] shrink-0 space-y-4 overflow-y-auto">
    {#if !wasmOnly}
      <Tabs items={tabItems} active={activeTab} onchange={(key) => { activeTab = key === 'wasm' ? 'wasm' : 'native' }} />
    {/if}
    {#if activeTab === 'native'}
      <FormField label={m.plugin_select_label()}>
        <Select value={selectedCode} options={nativeOptions} filterable disabled={store.saving} placeholder={m.select_placeholder()} onchange={(value) => { selectedCode = value }} data-testid="plugin-type-select" />
      </FormField>
      {#if selectedCode}
      {#if selectedCard?.description}<p class="text-xs leading-5 text-base-content/55">{selectedCard.description}</p>{/if}
      <FormField label={m.plugin_config_mode()}>
        <div class="flex flex-wrap gap-2">
          <Button variant={selectionMode === 'reference' ? 'primary' : 'outline'} size="sm" disabled={store.saving} onclick={() => { selectionMode = 'reference' }} data-testid="plugin-selection-mode-reference">{m.plugin_reference_existing()}</Button>
          <Button variant={selectionMode === 'create' ? 'primary' : 'outline'} size="sm" disabled={store.saving || !allowCreate || !selectedCode || selectedCard?.mono} onclick={() => { selectionMode = 'create' }} data-testid="plugin-selection-mode-create">{m.plugin_create_new()}</Button>
        </div>
      </FormField>
      {#if !creating}
        <FormField label={m.plugin_instance_label()}>
          {#if existingOptions.length > 0}
            <Select value={selectedInstanceKey} options={existingOptions} filterable disabled={store.saving} placeholder={m.select_placeholder()} onchange={(value) => { selectedInstanceKey = value }} data-testid="plugin-instance-select" />
          {:else}
            <p class="text-sm text-base-content/55" data-testid="plugin-instance-empty">{m.plugin_instance_empty()}</p>
          {/if}
        </FormField>
      {/if}
      {/if}
    {:else}
      <FormField label={m.plugin_select_label()}>
        {#if wasmOptions.length > 0}
          <Select value={selectedWasmKey} options={wasmOptions} filterable disabled={store.saving} placeholder={m.select_placeholder()} onchange={(value) => { selectedWasmKey = value }} data-testid="plugin-wasm-select" />
        {:else}
          <Empty size="sm" title={m.plugin_wasm_empty()} description={m.plugin_wasm_bind_hint()} />
        {/if}
      </FormField>
    {/if}
    {#if activeTab === 'native' ? selectedCode : selectedWasmKey}
    <FormField class="max-w-56" label={m.binding_priority()} hint={m.plugin_priority_hint()}>
      <Input type="number" value={priority} disabled={store.saving} min={-2_147_483_648} max={2_147_483_647} step={1} error={validPriority ? undefined : m.plugin_priority_invalid()} oninput={(event) => { priority = event.currentTarget.value }} data-testid="plugin-priority" />
    </FormField>
    {/if}
    </div>
    {#if open && creating}
      {#key selectedCode}
        <PluginEditor bind:this={nativeEditor} bind:open embedded {store} createCode={selectedCode} createVersion={draftVersion} oncreated={created} saveDisabled={!validPriority} />
      {/key}
    {:else if open && activeTab === 'wasm' && selectedWasm}
      {#key selectedWasmKey}
        <WasmBindingEditor bind:this={wasmEditor} bind:open embedded {store} base={selectedWasm} {scope} {owner} {gatewayName} {draftVersion} oncreated={created} saveDisabled={!validPriority} />
      {/key}
    {:else}
      <div class="mt-auto flex shrink-0 justify-end gap-2 border-t border-base-content/10 bg-base-100 pt-3">
        <Button variant="ghost" disabled={store.saving} onclick={requestClose} data-testid="plugin-picker-cancel">{m.cancel()}</Button>
        <Button variant="primary" disabled={store.saving || !validPriority || activeTab !== 'native' || !selectedInstanceKey} onclick={saveSelection} data-testid="plugin-picker-save">{m.save()}</Button>
      </div>
    {/if}
    {/if}
  </div>
</Modal>
