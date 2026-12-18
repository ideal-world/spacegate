<script lang="ts">
  import type { ManagementStore } from '../../stores/management-store.svelte.js'
  import type { JsonRecord, PluginInstance, PluginPick } from '../../spacegate/model.js'
  import { FormField, FormLayout, Modal } from '@h-ai/ui/components/compounds/index'
  import { Button, Input, Select, Switch, Textarea } from '@h-ai/ui/components/primitives/index'
  import * as m from '../../paraglide/messages.js'
  import { isGatewayResourceConfig } from '../../spacegate/gateway-config.js'
  import {
    asRecord,
    bindingReferenceOf,
    cloneRecord,
    createBinding,
    isWasmPluginDefinition,
    newGateway,
    newListener,
    pluginKey,
    readBoolean,
    readNumber,
    readRecord,
    readString,
  } from '../../spacegate/model.js'
  import JsonTextarea from './JsonTextarea.svelte'
  import GatewayObservability from './GatewayObservability.svelte'
  import PluginBindingEditor from './PluginBindingEditor.svelte'
  import PluginEditor from './PluginEditor.svelte'
  import PluginPicker from './PluginPicker.svelte'
  import EditorFeedback from './EditorFeedback.svelte'
  import WasmBindingEditor from './WasmBindingEditor.svelte'

  interface Props {
    store: ManagementStore
    open?: boolean
    gatewayName?: string | null
  }
  let { store, open = $bindable(false), gatewayName = null }: Props = $props()

  let draft = $state<JsonRecord>(newGateway('new-gateway'))
  let gatewayFileInput = $state<HTMLInputElement | null>(null)
  let gatewayNameInput = $state('new-gateway')
  let originalRuntimeName = $state('')
  let deleting = $state(false)
  // 用 undefined 表示“尚未初始化”，避免新建（目标为 null）与初始值相等而被跳过。
  let initializedFor = $state<string | null | undefined>(undefined)
  let seenEpoch = $state(0)
  let draftVersion = $state(0)
  let jsonValid = $state(true)
  let initialDraft = $state('')
  let confirmDiscard = $state(false)
  // 从插件选择器“新建实例”进入时，创建完成后直接追加到网关级插件链。
  let pluginEditorOpen = $state(false)
  let pickerOpen = $state(false)
  let pendingPluginBinding = $state<((instance: PluginInstance) => void) | null>(null)
  let pendingPickPriority = $state(0)
  let pluginCreateCode = $state('')
  let pluginEditingKey = $state<string | null>(null)
  let bindingPriority = $state<number | null>(null)
  let bindingPrioritySave = $state<((priority: number) => void) | null>(null)
  let wasmEditorOpen = $state(false)
  let wasmBase = $state<PluginInstance | null>(null)
  let wasmExisting = $state<PluginInstance | null>(null)
  let wasmScope = $state('gateway')
  let wasmOwner = $state('')

  const isCreate = $derived(!gatewayName)
  const parameters = $derived(readRecord(draft, 'parameters') ?? {})
  const listeners = $derived(Array.isArray(draft.listeners) ? draft.listeners : [])
  const bindings = $derived(Array.isArray(draft.plugins) ? draft.plugins : [])
  const scopedWasmBindings = $derived(bindings.flatMap((value) => {
    const ref = bindingReferenceOf(value)
    const instance = ref ? store.plugins.find(item => pluginKey(item.ref) === pluginKey(ref)) : undefined
    return instance?.spec.binding_scope ? [instance] : []
  }))
  const nameLocked = $derived(isCreate && scopedWasmBindings.length > 0)
  const gatewayRouteCount = $derived(store.gatewaySummaries.find(item => item.name === gatewayName)?.routeCount ?? 0)

  const protocolOptions = [{ value: 'http', label: 'HTTP' }, { value: 'https', label: 'HTTPS' }]
  const tlsModeOptions = [{ value: 'Terminate', label: 'Terminate' }, { value: 'Passthrough', label: 'Passthrough' }]
  const logLevelOptions = [{ value: '', label: m.none() }, { value: 'trace', label: 'trace' }, { value: 'debug', label: 'debug' }, { value: 'info', label: 'info' }, { value: 'warn', label: 'warn' }, { value: 'error', label: 'error' }]
  const languageOptions = [{ value: '', label: m.none() }, { value: 'zh-CN', label: 'zh-CN' }, { value: 'en', label: 'en' }]

  $effect(() => {
    if (store.reloadEpoch !== seenEpoch) {
      seenEpoch = store.reloadEpoch
      if (open)
        open = false
    }
  })

  $effect(() => {
    if (!open) {
      initializedFor = undefined
      return
    }
    const target = gatewayName
    if (initializedFor === target)
      return
    initializedFor = target
    void initialize(target)
  })

  async function initialize(name: string | null) {
    deleting = false
    confirmDiscard = false
    jsonValid = true
    store.error = ''
    if (name) {
      // 先清空旧草稿，避免重新打开时短暂显示或提交上一个快照；随后总是重新读取。
      draft = {}
      gatewayNameInput = name
      if (!await store.loadGateway(name)) {
        store.error ||= m.operation_failed()
        open = false
        return
      }
      draft = cloneRecord(store.gatewayConfig ?? store.gateway)
      originalRuntimeName = readString(draft, 'name')
      draftVersion = store.gatewayEditVersion
      gatewayNameInput = name
    }
    else {
      draft = newGateway('new-gateway')
      originalRuntimeName = ''
      gatewayNameInput = 'new-gateway'
      draftVersion = store.version
    }
    initialDraft = JSON.stringify([draft, gatewayNameInput])
    // 插件属性与实例需要同时就绪，否则插件选择器只剩空白页签。
    await store.loadPlugins()
  }

  function requestClose() {
    if (store.saving) {
      open = true
      return
    }
    if (!jsonValid || (initialDraft && JSON.stringify([draft, gatewayNameInput]) !== initialDraft)) {
      open = true
      confirmDiscard = true
      return
    }
    open = false
  }

  function openPluginCreate(code: string, priority: number) {
    bindingPriority = null
    bindingPrioritySave = null
    pluginEditingKey = null
    pluginCreateCode = code
    store.selectedPluginCode = code
    pendingPluginBinding = (instance) => {
      draft = { ...cloneRecord(draft), plugins: [...bindings, createBinding(instance.ref, priority)] }
    }
    pluginEditorOpen = true
  }

  async function openPicker() {
    await store.loadPlugins()
    pickerOpen = true
  }

  /** 选择器选中已有实例时追加到网关级插件链；选择“新建实例”时转入编辑器。 */
  function handlePick(pick: PluginPick) {
    pendingPickPriority = pick.priority
    if (pick.type === 'instance' && pick.instance && isWasmPluginDefinition(pick.instance)) {
      bindingPriority = null
      bindingPrioritySave = null
      wasmBase = pick.instance
      wasmExisting = null
      wasmScope = 'gateway'
      wasmOwner = `${gatewayNameInput}-gateway`
      pendingPluginBinding = (instance) => {
        draft = { ...cloneRecord(draft), plugins: [...bindings, createBinding(instance.ref, pick.priority)] }
      }
      wasmEditorOpen = true
    }
    else if (pick.type === 'instance' && pick.instance) {
      draft = { ...cloneRecord(draft), plugins: [...bindings, createBinding(pick.instance.ref, pick.priority)] }
    }
    else if (pick.type === 'plugin' && pick.code) {
      openPluginCreate(pick.code, pick.priority)
    }
  }

  function editWasmBinding(base: PluginInstance, scope: string, owner: string, priority: number, savePriority: (priority: number) => void, instance: PluginInstance) {
    bindingPriority = priority
    bindingPrioritySave = savePriority
    wasmBase = base
    wasmExisting = instance
    wasmScope = scope
    wasmOwner = owner
    pendingPluginBinding = null
    wasmEditorOpen = true
  }

  function editNativeBinding(instance: PluginInstance, priority: number, savePriority: (priority: number) => void) {
    bindingPriority = priority
    bindingPrioritySave = savePriority
    pluginEditingKey = pluginKey(instance.ref)
    pendingPluginBinding = null
    pluginEditorOpen = true
  }

  async function handlePluginUpdated(instance: PluginInstance, _previous: number, version: number) {
    handlePluginCreated(instance, version)
  }

  /** 同一绑定窗口保存实例后更新草稿版本并立即回填绑定。 */
  function handlePickerCreated(instance: PluginInstance, version: number, priority: number) {
    pendingPluginBinding = (created) => {
      draft = { ...cloneRecord(draft), plugins: [...bindings, createBinding(created.ref, priority)] }
    }
    handlePluginCreated(instance, version)
  }

  function handlePluginCreated(instance: PluginInstance, version: number) {
    if (version !== draftVersion + 1) {
      store.conflict = true
      store.conflictServerVersion = version
      store.error = m.plugin_saved_version_uncertain()
      pendingPluginBinding = null
      return
    }
    draftVersion = version
    if (isWasmPluginDefinition(instance)) {
      handlePick({ type: 'instance', instance, priority: pendingPickPriority })
      return
    }
    pendingPluginBinding?.(instance)
    pendingPluginBinding = null
  }

  function setParameter(key: string, value: unknown) {
    draft = { ...cloneRecord(draft), parameters: { ...cloneRecord(parameters), [key]: value } }
  }

  function setListener(index: number, patch: Record<string, unknown>) {
    const items = listeners.map(item => cloneRecord(item))
    items[index] = { ...items[index], ...patch }
    draft = { ...cloneRecord(draft), listeners: items }
  }

  function setProtocol(index: number, type: string) {
    if (type === 'https')
      setListener(index, { protocol: { type: 'https', tls: { mode: 'Terminate', key: '', cert: '', http2: false } } })
    else
      setListener(index, { protocol: { type: 'http' } })
  }

  function protocolOf(listener: unknown): JsonRecord {
    return readRecord(asRecord(listener), 'protocol') ?? { type: 'http' }
  }

  /** 监听器端点摘要：协议 + 地址 + 端口，用于卡片头部快速辨识。 */
  function listenerEndpoint(listener: unknown): string {
    const record = asRecord(listener)
    const protocol = readString(protocolOf(listener), 'type') || 'http'
    const ip = readString(record, 'ip') || '0.0.0.0'
    const port = readNumber(record, 'port')
    return `${protocol}://${ip}:${port ?? ''}`
  }

  function addListener() {
    draft = { ...cloneRecord(draft), listeners: [...listeners, newListener()] }
  }

  function removeListener(index: number) {
    draft = { ...cloneRecord(draft), listeners: listeners.filter((_, itemIndex) => itemIndex !== index) }
  }

  function setGatewayJson(value: unknown) {
    const next = asRecord(value)
    if (!next)
      return false
    const nextName = readString(next, 'name').trim()
    if (nameLocked && nextName && nextName !== gatewayNameInput.trim()) {
      store.error = m.wasm_gateway_name_locked()
      return false
    }
    draft = cloneRecord(next)
    if (!isCreate && originalRuntimeName)
      draft.name = originalRuntimeName
    if (isCreate)
      gatewayNameInput = readString(draft, 'name') || gatewayNameInput
    return true
  }

  async function importGatewayFile(event: Event & { currentTarget: HTMLInputElement }) {
    const input = event.currentTarget
    const file = input.files?.[0]
    if (!file)
      return
    try {
      const parsed: unknown = JSON.parse(await file.text())
      if (!isGatewayResourceConfig(parsed))
        throw new Error('Gateway JSON does not match the gateway resource structure')
      if (setGatewayJson(parsed)) {
        jsonValid = true
        store.error = ''
      }
    }
    catch {
      store.error = m.json_invalid()
    }
    finally {
      input.value = ''
    }
  }

  function exportGatewayFile() {
    // eslint-disable-next-line no-alert -- 导出可能含敏感字段的网关配置 JSON 前保留浏览器二次确认
    if (typeof window === 'undefined' || !window.confirm(m.json_sensitive_export_warning()))
      return
    const blob = new Blob([JSON.stringify(draft, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${gatewayNameInput.trim() || 'gateway'}.json`
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }

  async function save() {
    if (store.conflict) {
      store.error = m.version_conflict({ version: String(store.conflictServerVersion ?? '?') })
      return
    }
    if (!jsonValid)
      return
    const targetName = (gatewayNameInput || readString(draft, 'name')).trim()
    if (isCreate && scopedWasmBindings.some(item => item.spec.binding_scope !== 'gateway'
      || item.spec.binding_owner !== `${targetName}-gateway`
      || (item.spec.binding_gateway !== undefined && item.spec.binding_gateway !== targetName))) {
      store.error = m.wasm_gateway_name_locked()
      return
    }
    const saved = await store.saveGateway(isCreate, targetName, draft, draftVersion)
    if (saved)
      open = false
  }

  async function confirmDelete() {
    if (gatewayName && await store.deleteGateway(gatewayName)) {
      deleting = false
      open = false
    }
  }
</script>

<Modal bind:open title={isCreate ? m.gateway_create() : m.gateway_edit()} size="4xl" width="min(72rem, calc(100vw - clamp(2rem, 5.2vw, 4rem)))" height="calc(100dvh - 4rem)" bodyOverflow="auto" closeOnBackdrop={!store.saving} closeOnEscape={!store.saving} onclose={requestClose} data-testid="gateway-editor">
  {#snippet footer()}
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        {#if !isCreate && !deleting}<Button variant="ghost" size="sm" class="text-error" disabled={store.saving} onclick={() => { deleting = true }}>{m.delete()}</Button>{/if}
      </div>
      <div class="flex gap-2">
        <Button variant="ghost" disabled={store.saving} onclick={requestClose}>{m.cancel()}</Button>
        <Button variant="primary" loading={store.saving} onclick={() => void save()} data-testid="gateway-save">{m.save()}</Button>
      </div>
    </div>
  {/snippet}

  <div class="space-y-7">
    <EditorFeedback {store} active={open} prefix="gateway" bind:discardOpen={confirmDiscard} ondiscard={() => { open = false }} />

    <section class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
      <div>
        <h3 class="text-sm font-semibold">{m.gateway_section_basic()}</h3>
        <p class="mt-0.5 text-xs text-base-content/50">{m.gateway_section_basic_desc()}</p>
      </div>
      <FormField label={m.gateway_name()} required hint={nameLocked ? m.wasm_gateway_name_locked() : undefined}>
        <Input bind:value={gatewayNameInput} readonly={!isCreate || nameLocked} required maxlength={128} data-testid="gateway-name" />
      </FormField>
    </section>

    <section class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
      <div>
        <h3 class="text-sm font-semibold">{m.gateway_parameters()}</h3>
        <p class="mt-0.5 text-xs text-base-content/50">{m.gateway_section_params_desc()}</p>
      </div>
      <FormLayout columns={2}>
        <FormField label={m.gateway_redis_url()}>
          <Input value={readString(parameters, 'redis_url')} placeholder="redis://127.0.0.1:6379" oninput={event => setParameter('redis_url', event.currentTarget.value || null)} />
        </FormField>
        {#if readString(parameters, 'redis_url')}
          <FormField label={m.gateway_redis_pool_max_size()}>
            <Input type="number" min={1} step={1} placeholder={m.gateway_optional()} value={String(readNumber(parameters, 'redis_pool_max_size') ?? '')} oninput={event => setParameter('redis_pool_max_size', event.currentTarget.value ? Number(event.currentTarget.value) : null)} />
          </FormField>
          <FormField label={m.gateway_redis_wait_timeout()}>
            <Input type="number" min={1} step={100} placeholder={m.gateway_optional()} value={String(readNumber(parameters, 'redis_pool_wait_timeout_ms') ?? '')} oninput={event => setParameter('redis_pool_wait_timeout_ms', event.currentTarget.value ? Number(event.currentTarget.value) : null)} data-testid="gateway-redis-wait-timeout" />
          </FormField>
          <FormField label={m.gateway_redis_create_timeout()}>
            <Input type="number" min={1} step={100} placeholder={m.gateway_optional()} value={String(readNumber(parameters, 'redis_pool_create_timeout_ms') ?? '')} oninput={event => setParameter('redis_pool_create_timeout_ms', event.currentTarget.value ? Number(event.currentTarget.value) : null)} data-testid="gateway-redis-create-timeout" />
          </FormField>
          <FormField label={m.gateway_redis_recycle_timeout()}>
            <Input type="number" min={1} step={100} placeholder={m.gateway_optional()} value={String(readNumber(parameters, 'redis_pool_recycle_timeout_ms') ?? '')} oninput={event => setParameter('redis_pool_recycle_timeout_ms', event.currentTarget.value ? Number(event.currentTarget.value) : null)} data-testid="gateway-redis-recycle-timeout" />
          </FormField>
        {/if}
        <FormField label={m.gateway_log_level()}>
          <Select value={readString(parameters, 'log_level')} options={logLevelOptions} onchange={value => setParameter('log_level', value || null)} />
        </FormField>
        <FormField label={m.gateway_language()}>
          <Select value={readString(parameters, 'lang')} options={languageOptions} onchange={value => setParameter('lang', value || null)} />
        </FormField>
        <FormField label={m.gateway_x_request_id()}>
          <Switch checked={readBoolean(parameters, 'enable_x_request_id') === true} onchange={checked => setParameter('enable_x_request_id', checked)} data-testid="gateway-x-request-id" />
        </FormField>
        <FormField label={m.gateway_ignore_tls()}>
          <Switch checked={readBoolean(parameters, 'ignore_tls_verification') === true} onchange={checked => setParameter('ignore_tls_verification', checked)} data-testid="gateway-ignore-tls" />
        </FormField>
      </FormLayout>
      {#if open}<GatewayObservability {gatewayName} />{/if}
    </section>

    <section class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 class="text-sm font-semibold">{m.gateway_listeners()}</h3>
          <p class="mt-0.5 text-xs text-base-content/50">{m.gateway_section_listeners_desc()}</p>
        </div>
        <Button size="sm" variant="outline" onclick={addListener} disabled={store.saving} data-testid="add-gateway-listener"><span class="icon-[tabler--plus] size-4" aria-hidden="true"></span>{m.add()}</Button>
      </div>
      {#each listeners as listener, index (index)}
        {@const protocol = protocolOf(listener)}
        {@const tls = readRecord(protocol, 'tls')}
        <div class="space-y-3 rounded-xl border border-base-content/10" data-testid="gateway-listener-{index}">
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-base-content/8 px-4 py-2.5">
            <div class="min-w-0">
              <p class="truncate text-sm font-medium">{readString(asRecord(listener), 'name') || m.gateway_listener_index({ index: String(index + 1) })}</p>
              <p class="truncate font-mono text-xs text-base-content/45">{listenerEndpoint(listener)}</p>
            </div>
            <Button size="xs" variant="ghost" class="text-error" disabled={store.saving} onclick={() => removeListener(index)} data-testid="remove-gateway-listener-{index}">{m.remove()}</Button>
          </div>
          <div class="space-y-3 px-4 pb-4">
            <FormLayout columns={2}>
              <FormField label={m.gateway_listener_name()} required>
                <Input value={readString(asRecord(listener), 'name')} required oninput={event => setListener(index, { name: event.currentTarget.value })} data-testid="gateway-listener-name-{index}" />
              </FormField>
              <FormField label={m.gateway_listener_protocol()}>
                <Select value={readString(protocol, 'type') || 'http'} options={protocolOptions} onchange={type => setProtocol(index, type)} />
              </FormField>
              <FormField label={m.gateway_listener_ip()}>
                <Input value={readString(asRecord(listener), 'ip')} placeholder="0.0.0.0" oninput={event => setListener(index, { ip: event.currentTarget.value || null })} />
              </FormField>
              <FormField label={m.gateway_listener_port()} required>
                <Input type="number" min={0} max={65535} step={1} value={String(readNumber(asRecord(listener), 'port') ?? 8080)} oninput={event => setListener(index, { port: Number(event.currentTarget.value) })} data-testid="gateway-listener-port-{index}" />
              </FormField>
              <FormField label={m.gateway_listener_hostname()}>
                <Input value={readString(asRecord(listener), 'hostname')} placeholder={m.gateway_optional()} oninput={event => setListener(index, { hostname: event.currentTarget.value || null })} />
              </FormField>
            </FormLayout>
            {#if readString(protocol, 'type') === 'https'}
              <div class="space-y-3 rounded-lg bg-base-200/50 p-3">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="text-xs font-medium">{m.gateway_tls()}</span>
                  <label class="flex items-center gap-2 text-xs">{m.gateway_tls_http2()}<Switch checked={readBoolean(tls, 'http2') === true} onchange={checked => setListener(index, { protocol: { ...protocol, tls: { ...cloneRecord(tls), http2: checked } } })} /></label>
                </div>
                <FormField label={m.gateway_tls_mode()}>
                  <Select value={readString(tls, 'mode') || 'Terminate'} options={tlsModeOptions} onchange={mode => setListener(index, { protocol: { ...protocol, tls: { ...cloneRecord(tls), mode } } })} />
                </FormField>
                <FormField label={m.gateway_tls_cert()}>
                  <Textarea rows={3} class="font-mono text-xs" value={readString(tls, 'cert')} oninput={event => setListener(index, { protocol: { ...protocol, tls: { ...cloneRecord(tls), cert: event.currentTarget.value } } })} />
                </FormField>
                <FormField label={m.gateway_tls_key()}>
                  <Textarea rows={3} class="font-mono text-xs" value={readString(tls, 'key')} oninput={event => setListener(index, { protocol: { ...protocol, tls: { ...cloneRecord(tls), key: event.currentTarget.value } } })} />
                </FormField>
              </div>
            {/if}
          </div>
        </div>
      {/each}
      {#if listeners.length === 0}<p class="text-xs text-base-content/45">{m.gateway_no_listener()}</p>{/if}
    </section>

    <section class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
      <div>
        <h3 class="text-sm font-semibold">{m.gateway_plugins()}</h3>
        <p class="mt-0.5 text-xs text-base-content/50">{m.gateway_section_plugins_desc()}</p>
      </div>
      <PluginBindingEditor bindings={bindings} instances={store.plugins} disabled={store.saving} oneditNative={editNativeBinding} oneditWasm={editWasmBinding} onrequestPick={openPicker} onchange={(items) => { draft = { ...cloneRecord(draft), plugins: items } }} />
    </section>

    <details class="group rounded-xl border border-base-content/8">
      <summary class="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-sm font-semibold">
        {m.gateway_advanced_toggle()}
        <span class="icon-[tabler--chevron-down] size-4 text-base-content/40 transition-transform group-open:rotate-180" aria-hidden="true"></span>
      </summary>
      <div class="space-y-2 border-t border-base-content/8 p-4">
        <p class="text-xs text-base-content/50">{m.gateway_json_hint()}</p>
        <div class="flex flex-wrap gap-2">
          <input bind:this={gatewayFileInput} type="file" accept=".json,application/json" class="sr-only" onchange={importGatewayFile} data-testid="gateway-import-file" />
          <Button size="sm" variant="outline" disabled={store.saving} onclick={() => gatewayFileInput?.click()} data-testid="gateway-import-trigger">{m.gateway_json_import_file()}</Button>
          <Button size="sm" variant="outline" disabled={store.saving} onclick={exportGatewayFile} data-testid="gateway-export-file">{m.gateway_json_export_file()}</Button>
        </div>
        <JsonTextarea value={draft} rows={12} disabled={store.saving} validate={isGatewayResourceConfig} onchange={setGatewayJson} onvaliditychange={(value) => { jsonValid = value }} testid="gateway-json" />
      </div>
    </details>

    {#if deleting}
      <div class="rounded-xl border border-error/30 bg-error/5 p-3">
        <p class="text-sm">{m.gateway_delete_confirm({ name: gatewayName ?? '' })}</p>
        <p class="mt-1 text-xs text-base-content/55">{m.gateway_delete_hint()}</p>
        {#if gatewayRouteCount > 0}
          <p class="mt-1 text-xs text-base-content/55">{m.gateway_delete_route_impact({ count: String(gatewayRouteCount) })}</p>
        {/if}
        <div class="mt-3 flex justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={store.saving} onclick={() => { deleting = false }} data-testid="gateway-delete-cancel">{m.cancel()}</Button>
          <Button variant="error" size="sm" loading={store.saving} onclick={() => void confirmDelete()}>{m.delete()}</Button>
        </div>
      </div>
    {/if}
  </div>
</Modal>

<PluginPicker bind:open={pickerOpen} {store} instances={store.plugins} draftVersion={draftVersion} scope="gateway" owner={`${gatewayNameInput.trim()}-gateway`} gatewayName={gatewayNameInput.trim()} oncreated={handlePickerCreated} onpick={handlePick} />
<PluginEditor bind:open={pluginEditorOpen} instanceKey={pluginEditingKey} createCode={pluginCreateCode} createVersion={draftVersion} editVersion={draftVersion} {bindingPriority} onbindingprioritysave={priority => bindingPrioritySave?.(priority)} {store} oncreated={handlePluginCreated} onupdated={handlePluginUpdated} />
<WasmBindingEditor bind:open={wasmEditorOpen} base={wasmBase} existingInstance={wasmExisting} scope={wasmScope} owner={wasmOwner} gatewayName={gatewayNameInput.trim()} {draftVersion} {bindingPriority} onbindingprioritysave={priority => bindingPrioritySave?.(priority)} {store} oncreated={handlePluginCreated} />
