<script lang="ts">
  import type { ManagementStore } from '../../stores/management-store.svelte.js'
  import type { JsonRecord, PluginInstance, PluginReference } from '../../spacegate/model.js'
  import { Alert, FormField, FormLayout, Modal, Tabs } from '@h-ai/ui/components/compounds/index'
  import { Button, Input } from '@h-ai/ui/components/primitives/index'
  import { onDestroy, tick, untrack } from 'svelte'
  import * as m from '../../paraglide/messages.js'
  import { buildWasmDefinitionSpec, normalizeWasmDefinitionName } from '../../spacegate/wasm-definition.js'
  import { normalizeWasmAuth } from '../../spacegate/wasm-auth.js'
  import {
    asRecord,
    cloneRecord,
    formatJson,
    isWasmPluginCode,
    parseJson,
    pluginConfigOf,
    pluginKey,
    readString,
  } from '../../spacegate/model.js'
  import { haiPluginSchema } from '../../spacegate/hai-plugin-schema.js'
  import { missingRequiredPaths, schemaExample, schemaKind } from '../../spacegate/schema.js'
  import JsonTextarea from './JsonTextarea.svelte'
  import SchemaForm from './SchemaForm.svelte'
  import QuotaEditor from './QuotaEditor.svelte'
  import { validateQuotaDraft } from '../../spacegate/quota-editor.js'
  import EditorFeedback from './EditorFeedback.svelte'

  interface Props {
    store: ManagementStore
    open?: boolean
    /** 在绑定对话框中复用表单，不再创建第二个浮层。 */
    embedded?: boolean
    /** 外层绑定字段校验未通过时禁止保存。 */
    saveDisabled?: boolean
    instanceKey?: string | null
    /** 新建入口固定的插件代码；不读取其他页面的共享选择状态。 */
    createCode?: string
    /** 资源编辑器创建实例时沿用所属草稿读取的版本。 */
    createVersion?: number
    editVersion?: number
    bindingPriority?: number | null
    onbindingprioritysave?: (priority: number) => void
    /** 新建成功后回传实例引用，调用方可以立即把它加入插件链。 */
    oncreated?: (instance: PluginInstance, version: number) => void
    onupdated?: (instance: PluginInstance, previousVersion: number, version: number) => Promise<void>
  }
  let { store, open = $bindable(false), embedded = false, saveDisabled = false, instanceKey = null, createCode = '', createVersion, editVersion, bindingPriority = null, onbindingprioritysave, oncreated, onupdated }: Props = $props()

  let original = $state<PluginInstance | null>(null)
  let code = $state('')
  let kind = $state<'named' | 'anon' | 'mono'>('named')
  let instanceName = $state('')
  let uid = $state('')
  let displayName = $state('')
  let bindingPriorityDraft = $state<number | null>(null)
  let spec = $state<JsonRecord>({})
  let defaultConfigValid = $state(true)
  let matchRulesValid = $state(true)
  let clustersValid = $state(true)
  let limitsValid = $state(true)
  let editMode = $state<'form' | 'json'>('form')
  let exampleCopied = $state(false)
  let wasmTab = $state('definition')
  let ociAuth = $state<JsonRecord>({})
  let headers = $state<Array<{ name: string, value: string }>>([])
  let jsonValid = $state(true)
  let initializing = $state(true)
  let invalidFields = $state<symbol[]>([])
  let initialDraft = $state('')
  let confirmDiscard = $state(false)
  function schemaValidity(id: symbol, valid: boolean) {
    invalidFields = valid ? invalidFields.filter(item => item !== id) : [...new Set([...invalidFields, id])]
  }
  let initializedFor = $state<string | null>(null)
  let loadedSchemaFor = $state('')
  let initializationGeneration = 0
  onDestroy(() => {
    initializationGeneration++
  })
  let seenEpoch = $state(untrack(() => store.reloadEpoch))

  const isCreate = $derived(instanceKey === null)
  const isWasmDefinition = $derived(isWasmPluginCode(code) && kind === 'named' && !original?.spec.binding_scope && original?.spec.plugin_name !== 'ai-gateway-queue')
  const wasmTabs = $derived([
    { key: 'definition', label: m.wasm_tab_definition() },
    { key: 'default', label: m.wasm_default_config() },
    { key: 'rules', label: m.wasm_match_rules() },
    { key: 'advanced', label: m.wasm_tab_advanced() },
    { key: 'oci', label: m.wasm_tab_oci() },
    { key: 'http', label: m.wasm_tab_http() },
  ])
  const schema = $derived(haiPluginSchema(code, store.pluginSchema))
  const headersValid = $derived(!isWasmDefinition || headers.every(item => Boolean(item.name.trim()) === Boolean(item.value.trim())))
  const schemaAvailable = $derived(schema !== null && schema !== undefined && schemaKind(schema, schema) !== 'json')
  /** 与旧管理端一致：无 schema 时只能编辑 JSON，有 schema 时默认表单并可切换。 */
  const activeMode = $derived(schemaAvailable ? editMode : 'json')
  const specExample = $derived(formatJson(schemaAvailable ? schemaExample(schema, schema) : {}))
  const editModeItems = $derived([{ key: 'form', label: m.plugin_mode_form() }, { key: 'json', label: m.plugin_mode_json() }])

  function applyExample() {
    const parsed = parseJson(specExample)
    if (!parsed.ok || !asRecord(parsed.value))
      return
    spec = cloneRecord(parsed.value)
    editMode = 'json'
  }

  async function copyExample() {
    if (typeof navigator === 'undefined' || !navigator.clipboard)
      return
    try {
      await navigator.clipboard.writeText(specExample)
      exampleCopied = true
    }
    catch {
      exampleCopied = false
    }
  }

  $effect(() => {
    if (store.reloadEpoch !== seenEpoch) {
      seenEpoch = store.reloadEpoch
      if (open)
        open = false
    }
  })

  $effect(() => {
    if (!open) {
      initializationGeneration++
      initializedFor = null
      return
    }
    const target = instanceKey ?? `new:${createCode}`
    if (initializedFor === target)
      return
    initializedFor = target
    bindingPriorityDraft = bindingPriority
    void initialize(instanceKey)
  })

  // schema 到达后补齐默认值，但不覆盖用户已填写的字段。
  $effect(() => {
    if (!open || isWasmDefinition || !code || !schema || loadedSchemaFor === code)
      return
    loadedSchemaFor = code
  })

  async function initialize(key: string | null) {
    const generation = ++initializationGeneration
    const current = () => open && generation === initializationGeneration
    initializing = true
    initialDraft = ''
    ociAuth = {}
    headers = []
    invalidFields = []
    defaultConfigValid = true
    matchRulesValid = true
    clustersValid = true
    limitsValid = true
    confirmDiscard = false
    jsonValid = true
    wasmTab = 'definition'
    editMode = 'form'
    exampleCopied = false
    store.error = ''
    store.wasmSchema = null
    store.wasmSchemaPreview = null
    store.pluginSchema = null
    if (key) {
      let instance = store.plugins.find(item => pluginKey(item.ref) === key) ?? null
      if (!instance && store.plugin && pluginKey(store.plugin.ref) === key)
        instance = store.plugin
      if (!instance) {
        await store.loadPlugins()
        if (!current())
          return
        instance = store.plugins.find(item => pluginKey(item.ref) === key) ?? null
      }
      // 编辑器必须持有该实例的读取快照版本，不能复用列表/上一条实例的版本。
      const loaded = instance ? await store.loadPlugin(instance.ref) : false
      if (!current())
        return
      if (!loaded || !store.plugin || pluginKey(store.plugin.ref) !== key) {
        store.error ||= m.operation_failed()
        open = false
        initializing = false
        return
      }
      const fresh = store.plugin
      original = fresh
      if (fresh) {
        code = fresh.ref.code
        kind = fresh.ref.kind
        instanceName = fresh.ref.kind === 'named' ? fresh.ref.name : ''
        uid = fresh.ref.kind === 'anon' ? fresh.ref.uid : ''
        displayName = fresh.displayName
        spec = cloneRecord(fresh.spec)
        ociAuth = cloneRecord(asRecord(spec.oci_auth) ?? {})
        const httpHeaders = asRecord(spec.http_headers)
        headers = httpHeaders
          ? Object.entries(httpHeaders).filter((entry): entry is [string, string] => typeof entry[1] === 'string').map(([name, value]) => ({ name, value }))
          : []
      }
    }
    else {
      original = null
      code = createCode
      if (!code) {
        store.error = m.plugin_select_code()
        open = false
        initializing = false
        return
      }
      kind = store.pluginAttrs.some(attr => attr.code === code && attr.mono === true) ? 'mono' : 'named'
      instanceName = isWasmPluginCode(code) ? 'custom-wasm-plugin' : code ? `${code}-instance` : ''
      uid = ''
      displayName = ''
      spec = {}
      ociAuth = {}
      headers = []
    }
    loadedSchemaFor = ''
    if (isWasmDefinition) {
      if (!Object.hasOwn(spec, 'default_config'))
        spec.default_config = spec.plugin_config ?? {}
      spec.image_url = wasmImageSource()
      spec.schema_path ??= 'schema.json'
      spec.clusters ??= {}
      spec.limits ??= {}
      displayName ||= readString(spec, 'display_name') || readString(spec, 'title')
    }
    else if (code) {
      await store.loadPluginSchema(code)
      if (!current())
        return
    }
    await tick()
    if (!current())
      return
    initialDraft = draftSnapshot()
    initializing = false
  }

  function draftSnapshot(): string {
    return JSON.stringify([code, kind, instanceName, uid, displayName, spec, ociAuth, headers])
  }

  export function requestClose() {
    if (store.saving) {
      open = true
      return
    }
    if (initializing) {
      initializationGeneration++
      open = false
      return
    }
    if (!jsonValid || !defaultConfigValid || !matchRulesValid || !clustersValid || !limitsValid || !headersValid || invalidFields.length > 0 || (initialDraft && draftSnapshot() !== initialDraft)) {
      open = true
      confirmDiscard = true
      return
    }
    open = false
  }

  function normalizeInstanceName() {
    if (isCreate && isWasmDefinition)
      instanceName = normalizeWasmDefinitionName(instanceName)
  }

  function currentReference(): PluginReference | null {
    if (!code)
      return null
    if (kind === 'mono')
      return { code, kind }
    if (kind === 'anon')
      return uid ? { code, kind: 'anon', uid } : null
    return instanceName ? { code, kind: 'named', name: instanceName } : null
  }

  function setSpecFromSchema(value: unknown) {
    const next = asRecord(value)
    if (next)
      spec = cloneRecord(next)
  }

  function setSpecFromJson(value: unknown) {
    const next = asRecord(value)
    if (next)
      spec = cloneRecord(next)
  }

  function setWasmField(key: string, value: unknown) {
    spec = { ...cloneRecord(spec), [key]: value }
    if (key === 'image_url') {
      spec.url = String(value)
      spec.image_repository = ''
      spec.image_version = ''
    }
    if (key === 'image_pull_policy' && value === 'Always')
      spec.use_cache = false
  }

  function wasmImageSource(): string {
    const direct = readString(spec, 'image_url') || readString(spec, 'url')
    if (direct)
      return direct
    const repository = readString(spec, 'image_repository')
    const version = readString(spec, 'image_version')
    return repository && version ? `${repository}:${version}` : repository
  }

  function addHeader() {
    headers = [...headers, { name: '', value: '' }]
  }

  function removeHeader(index: number) {
    headers = headers.filter((_, itemIndex) => itemIndex !== index)
  }

  function setHeader(index: number, key: 'name' | 'value', value: string) {
    headers = headers.map((item, itemIndex) => itemIndex === index ? { ...item, [key]: value } : item)
  }

  function setOciAuthField(key: string, value: string) {
    ociAuth = { ...ociAuth, [key]: value }
  }

  async function save() {
    if (saveDisabled)
      return
    if (initializing || store.saving)
      return
    if (store.conflict) {
      store.error = m.version_conflict({ version: String(store.conflictServerVersion ?? '?') })
      return
    }
    if (!headersValid || !jsonValid || !defaultConfigValid || !matchRulesValid || !clustersValid || !limitsValid || invalidFields.length > 0) {
      const field = !headersValid ? m.plugin_http_headers() : !defaultConfigValid ? m.wasm_default_config() : !matchRulesValid ? m.wasm_match_rules() : !clustersValid ? m.wasm_clusters() : !limitsValid ? m.wasm_limits() : m.plugin_runtime_spec()
      store.error = m.editor_field_error({ field, message: m.editor_invalid_fields() })
      return
    }
    const quotaIssues = code === 'hai-quota' && schemaAvailable ? validateQuotaDraft(spec, schema) : []
    if (quotaIssues.length) {
      store.error = `${m.quota_validation()}: ${quotaIssues.map(issue => issue.path).join(', ')}`
      return
    }
    const missing = !isWasmDefinition && schemaAvailable ? missingRequiredPaths(schema, spec) : []
    if (missing.length > 0) {
      store.error = m.schema_required_fields({ fields: missing.join(', ') })
      return
    }
    normalizeInstanceName()
    const reference = currentReference()
    if (!reference) {
      store.error = m.validation_name()
      return
    }
    if (isCreate && store.plugins.some(item => pluginKey(item.ref) === pluginKey(reference))) {
      store.error = m.plugin_instance_exists({ name: instanceName || code })
      return
    }
    if (isWasmDefinition && !wasmImageSource().trim()) {
      store.error = m.wasm_definition_image_required()
      return
    }
    if (isWasmDefinition) {
      try {
        spec = buildWasmDefinitionSpec(reference.kind === 'named' ? reference.name : code, displayName, spec)
      }
      catch {
        store.error = m.json_invalid()
        return
      }
      const auth = normalizeWasmAuth(ociAuth, headers)
      if (auth.ociAuth)
        spec.oci_auth = auth.ociAuth
      else
        delete spec.oci_auth
      if (Object.keys(auth.httpHeaders).length > 0)
        spec.http_headers = auth.httpHeaders
      else
        delete spec.http_headers
    }
    const instance: PluginInstance = {
      ref: reference,
      displayName,
      spec,
      raw: original?.raw ?? {},
    }
    const config = pluginConfigOf(instance, spec, displayName)
    if (!config) {
      store.error = m.validation_name()
      return
    }
    const created = isCreate
    const previousVersion = editVersion ?? store.pluginEditVersion
    if (await store.savePlugin(created, config, created ? createVersion : editVersion)) {
      // 保存成功后 store 已刷新实例列表；把新实例回传给调用方，避免重新查找。
      const saved = store.plugins.find(item => pluginKey(item.ref) === pluginKey(reference)) ?? null
      if (created)
        oncreated?.(saved ?? instance, store.pluginEditVersion)
      else if (!created && onupdated)
        await onupdated(saved ?? instance, previousVersion, store.pluginEditVersion)
      if (!created && bindingPriorityDraft !== null)
        onbindingprioritysave?.(bindingPriorityDraft)
      open = false
    }
  }

</script>

{#snippet editorBody()}
  <div class="flex min-h-0 flex-1 flex-col gap-4" data-testid="plugin-editor">
    <EditorFeedback {store} active={open} prefix="plugin" bind:discardOpen={confirmDiscard} ondiscard={() => { open = false }} />
    <div class="min-h-0 flex-1 space-y-6 overflow-y-auto pr-1">

    {#if !initializing}
    {#if isWasmDefinition}
      <Tabs items={wasmTabs} active={wasmTab} onchange={(key) => { wasmTab = key }} />
    {:else if !embedded}
      <Alert variant="default" class="border-primary/15 bg-primary/5 text-base-content">{m.plugin_native_intro()}</Alert>
      <p class="font-mono text-sm text-base-content/65">{code}</p>
    {/if}
    <div hidden={isWasmDefinition && wasmTab !== 'definition'}>
    <fieldset class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
      <legend class="px-1 text-sm font-semibold">{m.plugin_instance_label()}</legend>
    <FormLayout columns={2}>
      <FormField label={m.plugin_display_name()}>
        <Input bind:value={displayName} maxlength={128} disabled={store.saving} />
        <p class="mt-1 text-xs text-base-content/50">{m.plugin_display_name_shared_hint()}</p>
      </FormField>
      {#if bindingPriorityDraft !== null}
        <FormField class="max-w-56" label={m.binding_priority()}>
          <Input type="number" step={1} min={-2147483648} max={2147483647} value={String(bindingPriorityDraft)} disabled={store.saving} data-testid="binding-priority" oninput={(event) => { bindingPriorityDraft = Math.min(2147483647, Math.max(-2147483648, Math.trunc(Number(event.currentTarget.value) || 0))) }} />
        </FormField>
      {/if}
      {#if kind === 'named'}
        <FormField label={isWasmDefinition ? m.wasm_definition_name() : m.plugin_instance_name()} required hint={isWasmDefinition ? m.wasm_definition_name_hint() : m.plugin_instance_name_hint()}>
          <Input bind:value={instanceName} required readonly={!isCreate || store.saving} onblur={normalizeInstanceName} />
        </FormField>
      {:else if kind === 'anon'}
        <FormField label={m.plugin_uid()} required>
          <Input bind:value={uid} required readonly />
        </FormField>
      {/if}
    </FormLayout>
    </fieldset>
    </div>

    {#if kind === 'mono'}
      <Alert variant="info">{m.plugin_mono_hint()}</Alert>
    {/if}

    {#if isWasmDefinition}
      <section hidden={wasmTab !== 'definition'} class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4" data-testid="wasm-definition-form">
        <h3 class="text-sm font-semibold">{m.wasm_definition_source()}</h3>
        <FormLayout columns={2}>
          <FormField label={m.plugin_image_url()} required>
            <div data-testid="wasm-definition-image"><Input value={wasmImageSource()} oninput={event => setWasmField('image_url', event.currentTarget.value)} placeholder="oci://registry/repository:tag" /></div>
          </FormField>
          <FormField label={m.plugin_schema_path()}><Input value={readString(spec, 'schema_path')} oninput={event => setWasmField('schema_path', event.currentTarget.value)} placeholder="schema.json" /></FormField>
          <FormField label={m.wasm_runtime_plugin_name()}><Input value={readString(spec, 'plugin_name')} oninput={event => setWasmField('plugin_name', event.currentTarget.value)} /></FormField>
          <FormField label={m.wasm_definition_description()}><Input value={readString(spec, 'description')} oninput={event => setWasmField('description', event.currentTarget.value)} /></FormField>
        </FormLayout>
        <FormLayout columns={2}>
          <FormField label={m.wasm_phase()} hint={m.wasm_phase_hint()}>
            <select class="select select-bordered w-full" data-testid="wasm-phase" value={readString(spec, 'phase') || 'UNSPECIFIED_PHASE'} onchange={event => setWasmField('phase', event.currentTarget.value)}>
              <option value="UNSPECIFIED_PHASE">{m.route_option_default()}</option>
              <option value="AUTHN">{m.wasm_phase_authn()}</option>
              <option value="AUTHZ">{m.wasm_phase_authz()}</option>
              <option value="STATS">{m.wasm_phase_stats()}</option>
            </select>
          </FormField>
          <FormField label={m.wasm_priority()} hint={m.wasm_priority_hint()}>
            <Input type="number" min={-100000} max={100000} value={String(spec.priority ?? 0)} oninput={event => setWasmField('priority', Math.min(100000, Math.max(-100000, Number(event.currentTarget.value) || 0)))} data-testid="wasm-priority" />
          </FormField>
          <FormField label={m.wasm_pull_policy()}>
            <select class="select select-bordered w-full" data-testid="wasm-pull-policy" value={readString(spec, 'image_pull_policy') || 'IfNotPresent'} onchange={event => setWasmField('image_pull_policy', event.currentTarget.value)}>
              <option value="Always">{m.wasm_pull_always()}</option>
              <option value="IfNotPresent">{m.wasm_pull_missing()}</option>
              <option value="UNSPECIFIED_POLICY">{m.route_option_default()}</option>
              {#if readString(spec, 'image_pull_policy') === 'Never'}<option value="Never">Never</option>{/if}
            </select>
          </FormField>
          <FormField label={m.wasm_pull_secret()}>
            <Input value={readString(spec, 'image_pull_secret')} oninput={event => setWasmField('image_pull_secret', event.currentTarget.value)} />
          </FormField>
          <FormField label={m.wasm_sha256()}>
            <Input value={readString(spec, 'sha256')} oninput={event => setWasmField('sha256', event.currentTarget.value)} placeholder="sha256:<hex>" />
          </FormField>
          <FormField label={m.ai_host_fail_strategy()}>
            <select class="select select-bordered w-full" data-testid="wasm-fail-strategy" value={readString(spec, 'fail_strategy') || 'fail_open'} onchange={event => setWasmField('fail_strategy', event.currentTarget.value)}>
              <option value="fail_open">{m.wasm_failure_open()}</option>
              <option value="fail_close">{m.wasm_failure_close()}</option>
            </select>
          </FormField>
        </FormLayout>
      </section>
      <section hidden={wasmTab !== 'default'} class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
        <h3 class="text-sm font-semibold">{m.wasm_default_config()}</h3>
        <FormField label={m.wasm_default_config_disable()}>
          <input class="toggle toggle-primary" type="checkbox" checked={spec.default_config_disable === true} onchange={event => setWasmField('default_config_disable', event.currentTarget.checked)} />
        </FormField>
        <FormField label={m.wasm_default_config()}>
          <JsonTextarea value={spec.default_config ?? null} rows={8} disabled={store.saving || spec.default_config_disable === true} onchange={value => setWasmField('default_config', value)} onvaliditychange={(valid) => { defaultConfigValid = valid }} testid="wasm-default-config" />
        </FormField>
      </section>
      <section hidden={wasmTab !== 'rules'} class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
        <h3 class="text-sm font-semibold">{m.wasm_match_rules()}</h3>
        <FormField label={m.wasm_match_rules()}>
          <JsonTextarea value={spec.match_rules ?? []} rows={8} disabled={store.saving} validate={Array.isArray} onchange={value => setWasmField('match_rules', value)} onvaliditychange={(valid) => { matchRulesValid = valid }} testid="wasm-match-rules" />
        </FormField>
      </section>
      <section hidden={wasmTab !== 'advanced'} class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
        <h3 class="text-sm font-semibold">{m.wasm_tab_advanced()}</h3>
        <FormLayout columns={2}>
          <FormField label={m.wasm_plugin_root_id()}><Input value={readString(spec, 'plugin_root_id')} oninput={event => setWasmField('plugin_root_id', event.currentTarget.value)} data-testid="wasm-plugin-root-id" /></FormField>
          <FormField label={m.wasm_plugin_vm_id()}><Input value={readString(spec, 'plugin_vm_id')} oninput={event => setWasmField('plugin_vm_id', event.currentTarget.value)} data-testid="wasm-plugin-vm-id" /></FormField>
          <FormField label={m.wasm_module_cache_key()}><Input value={readString(spec, 'module_cache_key')} oninput={event => setWasmField('module_cache_key', event.currentTarget.value)} data-testid="wasm-module-cache-key" /></FormField>
          <FormField label={m.wasm_vm_pool_size()}><Input type="number" min={1} max={64} value={String(spec.vm_pool_size ?? 1)} oninput={event => setWasmField('vm_pool_size', Math.min(64, Math.max(1, Number(event.currentTarget.value) || 1)))} data-testid="wasm-vm-pool-size" /></FormField>
          <FormField label={m.wasm_wait_vm_pool_size()}><Input type="number" min={0} max={64} value={String(spec.wait_vm_pool_size ?? 0)} oninput={event => setWasmField('wait_vm_pool_size', Math.min(64, Math.max(0, Number(event.currentTarget.value) || 0)))} data-testid="wasm-wait-vm-pool-size" /></FormField>
          <FormField label={m.wasm_use_cache()}><input class="toggle toggle-primary" type="checkbox" checked={spec.use_cache !== false} onchange={event => setWasmField('use_cache', event.currentTarget.checked)} /></FormField>
        </FormLayout>
        <FormLayout columns={2}>
          <FormField label={m.wasm_clusters()}><JsonTextarea value={spec.clusters ?? {}} rows={8} disabled={store.saving} validate={value => asRecord(value) !== null} onchange={value => setWasmField('clusters', value)} onvaliditychange={(valid) => { clustersValid = valid }} testid="wasm-clusters" /></FormField>
          <FormField label={m.wasm_limits()}><JsonTextarea value={spec.limits ?? {}} rows={8} disabled={store.saving} validate={value => asRecord(value) !== null} onchange={value => setWasmField('limits', value)} onvaliditychange={(valid) => { limitsValid = valid }} testid="wasm-limits" /></FormField>
        </FormLayout>
      </section>
      <section hidden={wasmTab !== 'oci'} class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
        <h3 class="text-sm font-semibold">{m.wasm_tab_oci()}</h3>
          <FormField label={m.wasm_oci_registry()}><Input value={readString(ociAuth, 'registry')} oninput={event => setOciAuthField('registry', event.currentTarget.value)} data-testid="wasm-oci-registry" /></FormField>
          <FormField label={m.wasm_oci_username()}><Input value={readString(ociAuth, 'username')} oninput={event => setOciAuthField('username', event.currentTarget.value)} data-testid="wasm-oci-username" /></FormField>
          <FormField label={m.wasm_oci_password()}><Input type="password" value={readString(ociAuth, 'password')} oninput={event => setOciAuthField('password', event.currentTarget.value)} data-testid="wasm-oci-password" /></FormField>
          <FormField label={m.wasm_oci_bearer_token()}><Input type="password" value={readString(ociAuth, 'bearer_token')} oninput={event => setOciAuthField('bearer_token', event.currentTarget.value)} data-testid="wasm-oci-bearer-token" /></FormField>
          <FormField label={m.wasm_oci_identity_token()}><Input type="password" value={readString(ociAuth, 'identity_token')} oninput={event => setOciAuthField('identity_token', event.currentTarget.value)} data-testid="wasm-oci-identity-token" /></FormField>
      </section>
      <section hidden={wasmTab !== 'http'} class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
        <h3 class="text-sm font-semibold">{m.wasm_tab_http()}</h3>
          <div class="space-y-2">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-medium">{m.plugin_http_headers()}</span>
              <Button size="xs" variant="ghost" onclick={addHeader} data-testid="wasm-add-http-header">{m.add()}</Button>
            </div>
            {#each headers as header, index (index)}
              <div class="flex flex-wrap items-center gap-2">
                <Input class="w-40" value={header.name} placeholder={m.plugin_header_name()} oninput={event => setHeader(index, 'name', event.currentTarget.value)} data-testid="wasm-http-header-name" />
                <Input class="w-52" type="password" value={header.value} placeholder={m.plugin_header_value()} oninput={event => setHeader(index, 'value', event.currentTarget.value)} data-testid="wasm-http-header-value" />
                <Button size="xs" variant="ghost" class="text-error" onclick={() => removeHeader(index)}>{m.remove()}</Button>
              </div>
            {/each}
          </div>
          {#if !headersValid}<p class="text-xs text-error" role="alert">{m.wasm_http_header_incomplete()}</p>{/if}
      </section>
    {:else}
    <section class="min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-100 p-4">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 class="text-sm font-semibold">{m.plugin_runtime_spec()}</h3>
          <p class="mt-0.5 text-xs text-base-content/50">{activeMode === 'form' ? m.plugin_form_mode_desc() : m.plugin_json_mode_desc()}</p>
        </div>
        <div class="flex shrink-0 gap-1">
          <Button size="xs" variant="ghost" onclick={() => void copyExample()}>{exampleCopied ? m.json_copied() : m.plugin_copy_example()}</Button>
          <Button size="xs" variant="outline" onclick={applyExample}>{m.plugin_fill_example()}</Button>
        </div>
      </div>
      {#if schemaAvailable}
        <Tabs items={editModeItems} active={editMode} onchange={(key) => {
          if (jsonValid && invalidFields.length === 0)
            editMode = key === 'json' ? 'json' : 'form'
        }} />
      {/if}
      {#if activeMode === 'json'}
          <JsonTextarea value={spec} rows={16} disabled={store.saving} validate={value => asRecord(value) !== null} onchange={setSpecFromJson} onvaliditychange={(value) => { jsonValid = value }} />
        {#if !schemaAvailable}<p class="text-xs text-base-content/50">{m.plugin_no_schema()}</p>{/if}
        <details class="rounded-lg border border-base-content/8">
          <summary class="cursor-pointer list-none px-3 py-2 text-xs font-medium text-base-content/60">{m.plugin_json_example()}</summary>
          <pre class="max-h-56 overflow-auto border-t border-base-content/8 p-3 font-mono text-xs">{specExample}</pre>
        </details>
      {:else}
        {#if code === 'hai-quota'}
          <QuotaEditor {schema} value={spec} disabled={store.saving} onvaliditychange={schemaValidity} onchange={setSpecFromSchema} />
        {:else}
          <SchemaForm schema={schema} value={spec} root={schema} onvaliditychange={schemaValidity} onchange={setSpecFromSchema} />
        {/if}
        <p class="text-xs text-base-content/45">{m.plugin_form_hint()}</p>
      {/if}
    </section>

    {/if}

    {/if}
    </div>

    <div class="bg-base-100 flex shrink-0 justify-end gap-2 border-t border-base-content/8 pt-3">
      <Button variant="ghost" disabled={store.saving} onclick={requestClose}>{m.cancel()}</Button>
      <Button variant="primary" loading={store.saving} disabled={saveDisabled || initializing} onclick={() => void save()} data-testid="plugin-save">{m.save()}</Button>
    </div>
  </div>
{/snippet}

{#if embedded}
  {@render editorBody()}
{:else if open && bindingPriorityDraft !== null}
  <Modal bind:open title={m.binding_detail_title()} size="lg" width="min(48rem, calc(100vw - clamp(2rem, 5.2vw, 4rem)))" height="calc(100dvh - 4rem)" bodyOverflow="hidden" bodyClass="flex min-w-0 flex-col" closeOnBackdrop={!store.saving} closeOnEscape={!store.saving} onclose={requestClose} data-testid="plugin-binding-detail">
    {@render editorBody()}
  </Modal>
{:else if open}
  <Modal bind:open title={isWasmDefinition ? isCreate ? m.plugin_wasm_add() : m.wasm_definition_edit() : isCreate ? m.plugin_create() : m.plugin_edit()} size="4xl" width="min(72rem, calc(100vw - clamp(2rem, 5.2vw, 4rem)))" height="calc(100dvh - 4rem)" bodyOverflow="hidden" bodyClass="flex min-w-0 flex-col" closeOnEscape={!store.saving} closeOnBackdrop={!store.saving} onclose={requestClose}>
    {@render editorBody()}
  </Modal>
{/if}
