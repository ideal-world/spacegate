import type { PluginInstanceId, SpacegatePluginUpsertInput } from 'spacegate-admin-contract'
import type { PluginAttributeRow } from '../../lib/plugin-attributes'
import type { NativeSchemaField } from '../../lib/schema-form'
import type { WasmDefinitionDraft } from '../../lib/wasm-definition'
import type { WasmPluginCard } from '../../lib/wasm-plugin-cards'
import { isRecord, spacegate } from '../../lib/api'
import { loadGatewaySelection } from '../../lib/gateways'
import { labelsFor, t } from '../../lib/i18n'
import { backToOverview, ensureSession, setPageTitle } from '../../lib/nav'
import { buildPluginAttributeRows, filterPluginAttributeRows, filterPluginInstanceRows } from '../../lib/plugin-attributes'
import { buildNativeSchemaExample, buildNativeSchemaFields, updateNativeSchemaField, validateNativeSchemaFields } from '../../lib/schema-form'
import { markPluginConfigRevision } from '../../lib/state'
import { confirmAction, datasetIndex, describeError, FormError, parseJsonValue, prettyJson, shortJson, toastDone } from '../../lib/ui'
import { buildWasmDefinitionPluginConfig, createWasmDefinitionDraft, loadWasmDefinitionDraft, refreshWasmBindingSource } from '../../lib/wasm-definition'
import { buildWasmPluginCards, filterWasmPluginCards, isWasmPluginCode, planMiniGatewayWasmBinding } from '../../lib/wasm-plugin-cards'

const PAGE_LABELS = [
  'mini_nav_plugins',
  'mini_back',
  'mini_section_plugin_editor',
  'mini_section_plugin_tools',
  'mini_label_code',
  'mini_label_kind',
  'mini_kind_named',
  'mini_kind_anon',
  'plugin_kind_mono',
  'mini_label_name',
  'mini_plugin_instance_name_hint',
  'mini_plugin_mono_hint',
  'mini_label_uid',
  'mini_label_display_name',
  'mini_plugin_display_name_shared_hint',
  'mini_label_spec',
  'mini_label_version',
  'mini_search_plugin_code',
  'mini_button_create',
  'mini_button_save',
  'mini_button_delete',
  'mini_button_edit',
  'mini_route_plugin_missing',
  'mini_plugin_shared_config_hint',
  'mini_plugin_metadata',
  'mini_plugin_delete_warning',
  'mini_schema_example_apply',
  'mini_schema_example_copy',
  'mini_schema_example_applied',
  'mini_schema_example_copied',
  'mini_wasm_instance_description',
  'mini_wasm_gateway_enable_required',
  'mini_wasm_gateway_reload_hint',
  'mini_wasm_gateway_binding_partial',
  'mini_wasm_gateway_binding_rolled_back',
  'route_wasm_binding_write_uncertain',
  'wasm_binding_identity_conflict',
  'mini_nav_instances',
  'mini_wasm_plugin_card_title',
  'mini_wasm_priority',
  'mini_wasm_priority_hint',
  'mini_plugin_version',
  'mini_plugin_authors',
  'mini_plugin_homepage',
  'mini_plugin_repository',
  'mini_json_copy',
  'mini_button_refresh',
  'mini_button_view_schema',
  'mini_loading',
  'mini_button_wasm_schema',
  'mini_button_preview',
  'mini_label_image_url',
  'mini_label_schema_path',
  'mini_label_http_headers',
  'mini_plugin_filter_placeholder',
  'mini_spec_hint',
  'mini_no_wasm_schema',
  'mini_empty',
  'mini_required',
  'mini_schema',
  'mini_show_advanced_json',
  'mini_hide_advanced_json',
  'mini_sensitive_config_hint',
  'mini_add_custom_wasm',
  'mini_wasm_tab_definition',
  'mini_wasm_tab_default',
  'mini_wasm_tab_rules',
  'mini_wasm_tab_advanced',
  'mini_wasm_tab_oci',
  'mini_wasm_tab_http',
  'mini_wasm_description',
  'mini_wasm_phase',
  'mini_wasm_priority',
  'mini_wasm_pull_policy',
  'mini_wasm_pull_secret',
  'mini_wasm_sha256',
  'mini_wasm_plugin_name',
  'mini_wasm_fail_strategy',
  'mini_wasm_default_disabled',
  'mini_wasm_default_config',
  'mini_wasm_match_rules',
  'mini_wasm_plugin_root_id',
  'mini_wasm_plugin_vm_id',
  'mini_wasm_module_cache_key',
  'mini_wasm_use_cache',
  'mini_wasm_vm_pool_size',
  'mini_wasm_wait_vm_pool_size',
  'mini_wasm_clusters',
  'mini_wasm_limits',
  'mini_wasm_registry',
  'mini_wasm_username',
  'mini_wasm_password',
  'mini_wasm_bearer_token',
  'mini_wasm_identity_token',
  'mini_wasm_header_name',
  'mini_wasm_header_value',
  'mini_wasm_add_header',
  'mini_wasm_remove_header',
  'mini_wasm_name_hint',
  'mini_wasm_saved_reload_hint',
  'mini_wasm_header_both_required',
  'mini_wasm_write_uncertain',
  'mini_wasm_update_partial',
  'mini_wasm_deleted_reload_hint',
] as const

const WASM_TAB_IDS = ['definition', 'default', 'rules', 'advanced', 'oci', 'http'] as const
let nativeSchemaRequestId = 0
const WASM_PHASES = ['UNSPECIFIED_PHASE', 'AUTHN', 'AUTHZ', 'STATS']
const WASM_PULL_POLICIES = ['UNSPECIFIED_POLICY', 'IfNotPresent', 'Always']

const KINDS: PluginInstanceId['kind'][] = ['named', 'anon', 'mono']
const SENSITIVE_SPEC_KEY_FRAGMENTS = ['password', 'token', 'secret', 'credential', 'authorization', 'apikey', 'privatekey']
interface SpecFieldEvent { currentTarget: { dataset: Record<string, unknown> } }

interface PluginRow {
  index: number
  label: string
  displayName: string
  preview: string
  idJson: string
  code: string
  kind: PluginInstanceId['kind']
  name: string
  uid: string
  specJson: string
}

function redactPluginPreview(value: unknown, headerValues = false): unknown {
  if (Array.isArray(value))
    return value.map(item => redactPluginPreview(item, headerValues))
  if (!isRecord(value))
    return headerValues && typeof value === 'string' && value ? '[redacted]' : value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '')
    if (key.toLowerCase() === 'http_headers')
      return [key, redactPluginPreview(item, true)]
    if (headerValues || SENSITIVE_SPEC_KEY_FRAGMENTS.some(fragment => normalized.includes(fragment)))
      return [key, item === '' || item === null || item === undefined ? item : '[redacted]']
    return [key, redactPluginPreview(item)]
  }))
}

function hasPluginSecrets(value: unknown, headerValues = false): boolean {
  if (Array.isArray(value))
    return value.some(item => hasPluginSecrets(item, headerValues))
  if (!isRecord(value))
    return headerValues && typeof value === 'string' && value.length > 0
  return Object.entries(value).some(([key, item]) => {
    if (key.toLowerCase() === 'http_headers')
      return hasPluginSecrets(item, true)
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '')
    if (SENSITIVE_SPEC_KEY_FRAGMENTS.some(fragment => normalized.includes(fragment)))
      return item !== '' && item !== null && item !== undefined
    return hasPluginSecrets(item)
  })
}

function pluginInstanceKey(value: unknown): string {
  let source = value
  if (typeof source === 'string') {
    try {
      source = JSON.parse(source) as unknown
    }
    catch {
      return ''
    }
  }
  if (!isRecord(source) || typeof source.code !== 'string')
    return ''
  const kind = typeof source.kind === 'string' ? source.kind : 'named'
  return `${source.code}\u0000${kind}\u0000${String(source.name ?? '')}\u0000${String(source.uid ?? '')}`
}

function toPluginRow(item: unknown, index: number): PluginRow {
  const record = isRecord(item) ? item : {}
  const rawId = isRecord(record.id) ? record.id : record
  const kind: PluginInstanceId['kind'] = rawId.kind === 'anon' ? 'anon' : rawId.kind === 'mono' ? 'mono' : 'named'
  const code = typeof rawId.code === 'string' ? rawId.code : ''
  const name = typeof rawId.name === 'string' ? rawId.name : ''
  const uid = typeof rawId.uid === 'string' ? rawId.uid : ''
  const displayName = typeof record.display_name === 'string' ? record.display_name : typeof record.displayName === 'string' ? record.displayName : ''
  const id: PluginInstanceId = kind === 'anon' ? { code, kind, uid } : kind === 'mono' ? { code, kind } : { code, kind, name }
  return {
    index,
    label: `${code} · ${kind === 'anon' ? uid : kind === 'mono' ? t('plugin_kind_mono') : name}`,
    displayName,
    preview: shortJson(redactPluginPreview(record.spec)),
    idJson: JSON.stringify(id),
    code,
    kind,
    name,
    uid,
    specJson: prettyJson(record.spec ?? {}),
  }
}

Page({
  data: {
    labels: labelsFor(PAGE_LABELS),
    kinds: KINDS.map(kind => ({ kind, label: t(kind === 'named' ? 'mini_kind_named' : kind === 'anon' ? 'mini_kind_anon' : 'plugin_kind_mono') })),
    kindIndex: 0,
    filterCode: '',
    version: 0,
    draftVersion: 0,
    draftInitialized: false,
    draftInitial: '',
    pluginRows: [] as PluginRow[],
    visiblePluginRows: [] as PluginRow[],
    pluginAttributes: [] as PluginAttributeRow[],
    visiblePluginAttributes: [] as PluginAttributeRow[],
    wasmCards: [] as WasmPluginCard[],
    visibleWasmCards: [] as WasmPluginCard[],
    wasmGatewayName: '',
    wasmGatewayConfig: null as unknown,
    wasmGatewayVersion: 0,
    wasmGatewayAvailable: false,
    wasmGatewayHint: '',
    wasmToggleIndex: -1,
    pendingPluginIdJson: '',
    openedFromBinding: false,
    catalog: [] as string[],
    editingIdJson: '',
    code: '',
    name: '',
    uid: '',
    displayName: '',
    specJson: '{}',
    specSchema: null as unknown,
    schemaLoading: false,
    specFields: [] as NativeSchemaField[],
    showAdvancedJson: false,
    createMode: true,
    schemaJson: '',
    schemaExampleJson: '',
    wasmJson: '',
    specHasSecrets: false,
    wasmDefinitionMode: false,
    wasmActiveTab: 'definition',
    wasmTabs: [] as Array<{ id: string, label: string }>,
    wasmPhases: WASM_PHASES,
    wasmPullPolicies: WASM_PULL_POLICIES,
    wasmFailStrategies: ['fail_open', 'fail_close'],
    wasmPhaseIndex: 0,
    wasmPolicyIndex: 1,
    wasmFailStrategyIndex: 0,
    wasmDraft: createWasmDefinitionDraft() as WasmDefinitionDraft,
    wasmSavedHint: '',
    versionUncertain: false,
    previewJson: '',
    loading: false,
    saving: false,
    error: '',
  },
  onShow() {
    if (!ensureSession())
      return
    setPageTitle(t('mini_nav_plugins'))
    const labels = labelsFor(PAGE_LABELS)
    this.setData({ labels, wasmTabs: WASM_TAB_IDS.map(id => ({ id, label: labels[`mini_wasm_tab_${id}`] })) })
    void this.load()
  },
  onLoad(options: Record<string, string | undefined>) {
    const pluginId = options.pluginId
    if (pluginId && pluginInstanceKey(pluginId))
      this.setData({ pendingPluginIdJson: pluginId, openedFromBinding: true })
  },
  async load(refreshDraftVersion = false) {
    this.setData({ loading: true, error: '' })
    try {
      const attrRequest = typeof spacegate.plugin.attrAll === 'function'
        ? Promise.resolve().then(() => spacegate.plugin.attrAll()).catch(() => null)
        : Promise.resolve(null)
      const gatewayRequest = loadGatewaySelection().then(async (selection) => {
        if (!selection.current)
          return { name: '', gateway: null as unknown, version: selection.version }
        try {
          const detail = await spacegate.gateway.get(selection.current)
          return { name: selection.current, gateway: detail.gateway, version: detail.version }
        }
        catch {
          return { name: selection.current, gateway: null as unknown, version: selection.version }
        }
      }).catch(() => ({ name: '', gateway: null as unknown, version: 0 }))
      const [list, catalog, attributes, gatewayContext] = await Promise.all([
        spacegate.plugin.list({}),
        spacegate.plugin.catalog(),
        attrRequest,
        gatewayRequest,
      ])
      const pluginRows = list.items.map(toPluginRow)
      const pluginAttributes = buildPluginAttributeRows(attributes?.items ?? [])
      const nativeRows = pluginRows.filter(row => !isWasmPluginCode(row.code))
      const wasmCards = buildWasmPluginCards(pluginRows, gatewayContext.gateway, this.data.labels.mini_wasm_instance_description, gatewayContext.name)
      this.setData({
        version: list.version,
        ...(!this.data.draftInitialized || refreshDraftVersion ? { draftVersion: list.version, draftInitialized: true } : {}),
        ...(refreshDraftVersion ? { versionUncertain: false, error: '' } : {}),
        pluginRows,
        visiblePluginRows: filterPluginInstanceRows(nativeRows, this.data.filterCode),
        pluginAttributes,
        visiblePluginAttributes: filterPluginAttributeRows(pluginAttributes, this.data.filterCode),
        wasmCards,
        visibleWasmCards: filterWasmPluginCards(wasmCards, this.data.filterCode),
        wasmGatewayName: gatewayContext.name,
        wasmGatewayConfig: gatewayContext.gateway,
        wasmGatewayVersion: gatewayContext.version,
        wasmGatewayAvailable: Boolean(gatewayContext.name && isRecord(gatewayContext.gateway)),
        catalog: [...catalog.items],
      })
      if (!this.data.draftInitial)
        this.markDraft()
      const pendingId = this.data.pendingPluginIdJson
      if (pendingId) {
        this.setData({ pendingPluginIdJson: '' })
        const targetKey = pluginInstanceKey(pendingId)
        const index = pluginRows.findIndex(row => pluginInstanceKey(row.idJson) === targetKey)
        if (index >= 0) {
          await this.onSelectPlugin({ currentTarget: { dataset: { index, all: 'true' } } })
        }
        else {
          this.setData({ error: this.data.labels.mini_route_plugin_missing })
        }
      }
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
    finally {
      this.setData({ loading: false })
    }
  },
  draftSnapshot() {
    return JSON.stringify([this.data.code, this.data.kindIndex, this.data.name, this.data.uid, this.data.displayName, this.data.specJson, this.data.wasmDraft, this.data.wasmDefinitionMode, this.data.createMode])
  },
  markDraft() {
    this.setData({ draftInitial: this.draftSnapshot(), draftInitialized: true })
  },
  async mayDiscard() {
    if (!this.data.draftInitialized || this.draftSnapshot() === this.data.draftInitial)
      return true
    return confirmAction(t('draft_discard_confirm'), '', t('route_discard_apply'))
  },
  onFilterInput(event: WxInputEvent) {
    const filterCode = event.detail.value
    const nativeRows = this.data.pluginRows.filter(row => !isWasmPluginCode(row.code))
    this.setData({
      filterCode,
      visiblePluginRows: filterPluginInstanceRows(nativeRows, filterCode),
      visiblePluginAttributes: filterPluginAttributeRows(this.data.pluginAttributes, filterCode),
      visibleWasmCards: filterWasmPluginCards(this.data.wasmCards, filterCode),
    })
  },
  async onEditWasmCard(event: WxTapEvent) {
    const index = datasetIndex(event, 'index')
    const card = this.data.visibleWasmCards[index]
    if (!card)
      return
    await this.onSelectPlugin({ currentTarget: { dataset: { index: card.rowIndex, all: 'true' } } })
  },
  async onWasmGatewayToggle(event: WxTapEvent & { detail: { value: boolean } }) {
    const index = datasetIndex(event, 'index')
    const card = this.data.visibleWasmCards[index]
    if (!card || !this.data.wasmGatewayAvailable || this.data.wasmToggleIndex >= 0)
      return
    const gatewayName = this.data.wasmGatewayName
    this.setData({ wasmToggleIndex: index, error: '' })
    let instanceSaved = false
    let instanceRolledBack = false
    try {
      const current = await spacegate.gateway.get(gatewayName)
      if (!isRecord(current.gateway))
        throw new FormError(this.data.labels.mini_wasm_gateway_enable_required)
      const list = await spacegate.plugin.list({})
      if (list.version !== current.version)
        throw new FormError(this.data.labels.route_wasm_binding_write_uncertain)
      const base = list.items.find((item) => {
        if (!isRecord(item))
          return false
        const id = isRecord(item.id) ? item.id : item
        return id.code === card.id.code && id.kind === card.id.kind && id.name === (card.id.kind === 'named' ? card.id.name : '')
      })
      let plan: ReturnType<typeof planMiniGatewayWasmBinding>
      try {
        plan = planMiniGatewayWasmBinding(base, current.gateway, list.items, gatewayName, event.detail.value)
      }
      catch (error) {
        if (error instanceof Error && error.message === 'WASM_BINDING_IDENTITY_CONFLICT')
          throw new FormError(this.data.labels.wasm_binding_identity_conflict)
        throw error
      }
      let version = current.version
      let createdPluginId: PluginInstanceId | undefined
      if (plan.create) {
        const result = await spacegate.plugin.upsert({ plugin: plan.create, version, create: true })
        instanceSaved = true
        createdPluginId = plan.create.id
        if (result.version !== version + 1)
          throw new FormError(this.data.labels.route_wasm_binding_write_uncertain)
        version = result.version
        markPluginConfigRevision(result.version)
      }
      if (plan.gateway !== current.gateway) {
        try {
          const result = await spacegate.gateway.upsert({ name: gatewayName, gateway: plan.gateway, version, create: false })
          if (result.version !== version + 1)
            throw new FormError(this.data.labels.route_wasm_binding_write_uncertain)
        }
        catch (gatewayError) {
          if (createdPluginId) {
            const rolledBack = await spacegate.plugin.delete({ id: createdPluginId, version })
              .then((res) => {
                markPluginConfigRevision(res.version)
                return true
              })
              .catch(() => false)
            if (rolledBack) {
              instanceSaved = false
              instanceRolledBack = true
            }
          }
          throw gatewayError
        }
      }
      this.setData({ wasmGatewayHint: this.data.labels.mini_wasm_gateway_reload_hint })
      await this.load(true)
    }
    catch (error) {
      const prefix = instanceRolledBack
        ? `${this.data.labels.mini_wasm_gateway_binding_rolled_back || this.data.labels.mini_wasm_gateway_binding_partial} `
        : instanceSaved
          ? `${this.data.labels.mini_wasm_gateway_binding_partial} `
          : ''
      const message = `${prefix}${describeError(error)}`
      await this.load()
      this.setData({ error: message })
    }
    finally {
      this.setData({ wasmToggleIndex: -1 })
    }
  },
  onOpenInstances() {
    if (typeof wx !== 'undefined' && typeof wx.navigateTo === 'function')
      wx.navigateTo({ url: '/pages/instances/index' })
  },
  onKindChange(event: WxPickerEvent) {
    this.setData({ kindIndex: Number(event.detail.value) })
  },
  onCodeInput(event: WxInputEvent) {
    return this.selectPluginCode(event.detail.value)
  },
  selectPluginCode(code: string) {
    const previousKindWasMono = this.data.kindIndex === 2
    const isMono = this.data.pluginAttributes.find(item => item.code === code.trim())?.mono === true
    const kindIndex = isMono ? 2 : previousKindWasMono ? 0 : this.data.kindIndex
    this.setData({
      code,
      kindIndex,
      name: kindIndex === 0 ? (previousKindWasMono || !this.data.name ? 'new-instance' : this.data.name) : '',
      uid: kindIndex === 1 ? this.data.uid : '',
      schemaLoading: false,
      schemaJson: '',
      schemaExampleJson: '',
      specSchema: null,
      specFields: [],
    })
    const normalizedCode = code.trim()
    if (!normalizedCode) {
      nativeSchemaRequestId += 1
      return
    }
    return this.loadNativeSchema(normalizedCode)
  },
  onNameInput(event: WxInputEvent) {
    this.setData({ name: event.detail.value })
  },
  onUidInput(event: WxInputEvent) {
    this.setData({ uid: event.detail.value })
  },
  onDisplayNameInput(event: WxInputEvent) {
    this.setData({ displayName: event.detail.value })
  },
  onSpecInput(event: WxInputEvent) {
    const specJson = event.detail.value
    if (this.data.specSchema) {
      try {
        const parsed = JSON.parse(specJson)
        const form = buildNativeSchemaFields(this.data.specSchema, parsed)
        this.setData({ specJson, specFields: form.fields, specHasSecrets: hasPluginSecrets(parsed) })
      }
      catch {
        this.setData({ specJson, specFields: [] })
      }
      return
    }
    try {
      this.setData({ specJson, specHasSecrets: hasPluginSecrets(JSON.parse(specJson)) })
    }
    catch {
      this.setData({ specJson })
    }
  },
  onSpecFieldInput(event: WxInputEvent & SpecFieldEvent) {
    this.updateSpecField(event, event.detail.value)
  },
  onSpecFieldSwitch(event: WxTapEvent & { detail: { value: boolean } }) {
    this.updateSpecField(event, event.detail.value)
  },
  onSpecFieldEnumChange(event: WxPickerEvent & SpecFieldEvent) {
    const index = Number(event.currentTarget.dataset.index)
    const field = this.data.specFields[index]
    const option = field?.options[Number(event.detail.value)]
    if (field && option) {
      let value: unknown
      try {
        value = JSON.parse(option.valueJson)
      }
      catch {
        return
      }
      this.updateSpecField(event, value)
    }
  },
  updateSpecField(event: SpecFieldEvent, raw: string | boolean | unknown) {
    const index = Number(event.currentTarget.dataset.index)
    const field = this.data.specFields[index]
    if (!field)
      return
    try {
      const current = JSON.parse(this.data.specJson) as Record<string, unknown>
      const next = updateNativeSchemaField(current, field, raw as string | boolean)
      this.setData({ specJson: prettyJson(next), specFields: buildNativeSchemaFields(this.data.specSchema, next).fields, specHasSecrets: hasPluginSecrets(next), error: '' })
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
  },
  async onToggleAdvancedJson() {
    if (!this.data.showAdvancedJson && this.data.specHasSecrets && !await confirmAction(t('mini_sensitive_config_confirm'), t('mini_sensitive_config_hint'), t('mini_sensitive_config_reveal')))
      return
    this.setData({ showAdvancedJson: !this.data.showAdvancedJson })
  },
  onCatalogTap(event: WxTapEvent) {
    if (!this.data.createMode)
      return
    const index = datasetIndex(event, 'index')
    const code = this.data.catalog[index]
    if (code)
      return this.selectPluginCode(code)
  },
  onCopyPluginLink(event: WxTapEvent) {
    const url = String(event.currentTarget.dataset.url ?? '')
    if (!url || typeof wx === 'undefined' || typeof wx.setClipboardData !== 'function')
      return
    wx.setClipboardData({ data: url, success: () => wx.showToast?.({ title: t('mini_json_copied'), icon: 'success' }) })
  },
  async onSelectPlugin(event: WxTapEvent) {
    const index = datasetIndex(event, 'index')
    const row = event.currentTarget.dataset.all === 'true' ? this.data.pluginRows[index] : this.data.visiblePluginRows[index] ?? this.data.pluginRows[index]
    if (!row)
      return
    if (!await this.mayDiscard())
      return
    const spec = JSON.parse(row.specJson) as Record<string, unknown>
    const pluginCode = row.code.toLowerCase()
    const wasmDefinitionMode = row.kind === 'named'
      && (pluginCode === 'wasm' || pluginCode.startsWith('wasm.') || pluginCode.startsWith('wasm-'))
      && spec.binding_scope === undefined
    this.setData({
      editingIdJson: row.idJson,
      code: row.code,
      kindIndex: KINDS.indexOf(row.kind),
      name: row.name,
      uid: row.uid,
      displayName: row.displayName,
      specJson: row.specJson,
      specHasSecrets: hasPluginSecrets(JSON.parse(row.specJson)),
      specSchema: null,
      schemaLoading: false,
      specFields: [],
      showAdvancedJson: false,
      wasmDefinitionMode,
      wasmActiveTab: 'definition',
      wasmDraft: wasmDefinitionMode ? loadWasmDefinitionDraft({ code: row.code, kind: row.kind, name: row.name, display_name: row.displayName, spec }) : createWasmDefinitionDraft(),
      wasmPhaseIndex: Math.max(0, WASM_PHASES.indexOf(wasmDefinitionMode ? String(spec.phase ?? 'UNSPECIFIED_PHASE') : 'UNSPECIFIED_PHASE')),
      wasmPolicyIndex: Math.max(0, WASM_PULL_POLICIES.indexOf(wasmDefinitionMode ? String(spec.image_pull_policy ?? 'IfNotPresent') : 'IfNotPresent')),
      wasmFailStrategyIndex: wasmDefinitionMode && spec.fail_strategy === 'fail_close' ? 1 : 0,
      wasmSavedHint: '',
      schemaJson: '',
      schemaExampleJson: '',
      draftVersion: this.data.version,
      draftInitialized: true,
      createMode: false,
      error: '',
    })
    if (!isWasmPluginCode(row.code))
      await this.loadNativeSchema(row.code)
    this.markDraft()
  },
  async onStartCreate() {
    if (!await this.mayDiscard())
      return
    this.setData({ editingIdJson: '', code: '', kindIndex: 0, name: '', uid: '', displayName: '', specJson: '{}', specHasSecrets: false, specSchema: null, specFields: [], schemaJson: '', schemaExampleJson: '', showAdvancedJson: false, wasmDefinitionMode: false, wasmDraft: createWasmDefinitionDraft(), wasmSavedHint: '', createMode: true, draftVersion: this.data.version, draftInitialized: true, error: '' })
    this.markDraft()
  },
  async onStartCreateWasm() {
    if (!await this.mayDiscard())
      return
    const wasmDraft = createWasmDefinitionDraft()
    this.setData({ editingIdJson: '', code: 'wasm', kindIndex: 0, name: wasmDraft.instanceName, uid: '', displayName: '', specJson: '{}', specHasSecrets: false, specSchema: null, specFields: [], schemaJson: '', showAdvancedJson: false, wasmDefinitionMode: true, wasmActiveTab: 'definition', wasmPhaseIndex: 0, wasmPolicyIndex: 1, wasmFailStrategyIndex: 0, wasmDraft, wasmSavedHint: '', createMode: true, draftVersion: this.data.version, draftInitialized: true, error: '' })
    this.markDraft()
  },
  onWasmTab(event: WxTapEvent) {
    const index = datasetIndex(event, 'index')
    const tab = this.data.wasmTabs[index]
    if (tab)
      this.setData({ wasmActiveTab: tab.id })
  },
  onWasmDraftInput(event: WxInputEvent & { currentTarget: { dataset: Record<string, unknown> } }) {
    const field = String(event.currentTarget.dataset.field) as keyof WasmDefinitionDraft
    const value = event.detail.value
    const numericFields: Array<keyof WasmDefinitionDraft> = ['priority', 'vmPoolSize', 'waitVmPoolSize']
    this.setData({ wasmDraft: { ...this.data.wasmDraft, [field]: numericFields.includes(field) ? Number(value) : value } })
  },
  onWasmDraftSwitch(event: WxTapEvent & { detail: { value: boolean }, currentTarget: { dataset: Record<string, unknown> } }) {
    const field = String(event.currentTarget.dataset.field) as keyof WasmDefinitionDraft
    this.setData({ wasmDraft: { ...this.data.wasmDraft, [field]: event.detail.value } })
  },
  onWasmPolicyChange(event: WxPickerEvent) {
    const wasmPolicyIndex = Number(event.detail.value)
    const imagePullPolicy = WASM_PULL_POLICIES[wasmPolicyIndex] ?? 'IfNotPresent'
    this.setData({ wasmPolicyIndex, wasmDraft: { ...this.data.wasmDraft, imagePullPolicy, ...(imagePullPolicy === 'Always' ? { useCache: false } : {}) } })
  },
  onWasmPhaseChange(event: WxPickerEvent) {
    const wasmPhaseIndex = Number(event.detail.value)
    this.setData({ wasmPhaseIndex, wasmDraft: { ...this.data.wasmDraft, phase: WASM_PHASES[wasmPhaseIndex] ?? 'UNSPECIFIED_PHASE' } })
  },
  onWasmFailStrategyChange(event: WxPickerEvent) {
    const wasmFailStrategyIndex = Number(event.detail.value)
    this.setData({ wasmFailStrategyIndex, wasmDraft: { ...this.data.wasmDraft, failStrategy: wasmFailStrategyIndex === 1 ? 'fail_close' : 'fail_open' } })
  },
  onWasmHeaderInput(event: WxInputEvent & { currentTarget: { dataset: Record<string, unknown> } }) {
    const index = Number(event.currentTarget.dataset.index)
    const field = String(event.currentTarget.dataset.field) === 'name' ? 'name' : 'value'
    const httpHeaders = this.data.wasmDraft.httpHeaders.map((header, current) => current === index ? { ...header, [field]: event.detail.value } : header)
    this.setData({ wasmDraft: { ...this.data.wasmDraft, httpHeaders } })
  },
  onAddWasmHeader() {
    this.setData({ wasmDraft: { ...this.data.wasmDraft, httpHeaders: [...this.data.wasmDraft.httpHeaders, { name: '', value: '' }] } })
  },
  onRemoveWasmHeader(event: WxTapEvent) {
    const index = datasetIndex(event, 'index')
    this.setData({ wasmDraft: { ...this.data.wasmDraft, httpHeaders: this.data.wasmDraft.httpHeaders.filter((_, current) => current !== index) } })
  },
  buildId(): PluginInstanceId {
    const code = this.data.code.trim()
    if (!code)
      throw new FormError(this.data.labels.mini_required)
    const kind = KINDS[this.data.kindIndex] ?? 'named'
    if (kind === 'mono')
      return { code, kind }
    if (kind === 'anon') {
      const uid = this.data.uid.trim()
      if (!uid)
        throw new FormError(this.data.labels.mini_required)
      return { code, kind, uid }
    }
    const name = this.data.name.trim()
    if (!name)
      throw new FormError(this.data.labels.mini_required)
    return { code, kind, name }
  },
  async onSave() {
    if (this.data.saving)
      return
    if (this.data.versionUncertain) {
      this.setData({ error: this.data.labels.mini_wasm_write_uncertain })
      return
    }
    if (this.data.wasmDefinitionMode) {
      await this.onSaveWasmDefinition()
      return
    }
    let id: PluginInstanceId
    let spec: SpacegatePluginUpsertInput['plugin']['spec']
    try {
      id = this.data.createMode ? this.buildId() : JSON.parse(this.data.editingIdJson) as PluginInstanceId
      if (this.data.createMode && id.kind === 'mono' && this.data.pluginRows.some(row => row.kind === 'mono' && row.code === id.code))
        throw new FormError(this.data.labels.mini_plugin_mono_hint)
      // JSON.parse 的返回值天然是 JSON 值；契约类型在提交前由服务端再次校验。
      spec = parseJsonValue(this.data.specJson, this.data.labels.mini_label_spec) as SpacegatePluginUpsertInput['plugin']['spec']
      if (this.data.specSchema && !validateNativeSchemaFields(this.data.specFields))
        throw new FormError(this.data.labels.mini_required)
    }
    catch (error) {
      this.setData({ error: describeError(error) })
      return
    }
    this.setData({ saving: true, error: '' })
    try {
      const displayName = this.data.displayName.trim()
      const result = await spacegate.plugin.upsert({
        plugin: { id, ...(!this.data.createMode || displayName ? { displayName } : {}), spec },
        version: this.data.draftVersion,
        create: this.data.createMode,
      })
      markPluginConfigRevision(result.version)
      this.setData({ version: result.version, draftVersion: result.version, editingIdJson: JSON.stringify(id), createMode: false })
      this.markDraft()
      toastDone()
      await this.load()
    }
    catch (error) {
      // 失败时保留草稿和读取版本，由用户决定是否刷新。
      this.setData({ error: describeError(error) })
    }
    finally {
      this.setData({ saving: false })
    }
  },
  async onSaveWasmDefinition() {
    if (this.data.versionUncertain) {
      this.setData({ error: this.data.labels.mini_wasm_write_uncertain })
      return
    }
    if (this.data.versionUncertain) {
      this.setData({ error: this.data.labels.mini_wasm_write_uncertain })
      return
    }
    let plugin: ReturnType<typeof buildWasmDefinitionPluginConfig>
    try {
      const existing = this.data.createMode ? undefined : { name: this.data.name, spec: JSON.parse(this.data.specJson) as Record<string, unknown> }
      plugin = buildWasmDefinitionPluginConfig(this.data.wasmDraft, existing)
    }
    catch (error) {
      this.setData({ error: describeError(error) })
      return
    }
    this.setData({ saving: true, error: '' })
    let currentVersion = this.data.draftVersion
    let baseSaved = false
    try {
      const result = await spacegate.plugin.upsert({ plugin, version: currentVersion, create: this.data.createMode })
      currentVersion = result.version
      baseSaved = true
      if (!this.data.createMode) {
        const base = { code: plugin.id.code, kind: plugin.id.kind, name: plugin.id.name, display_name: plugin.displayName, spec: plugin.spec }
        for (const row of this.data.pluginRows) {
          if (row.code !== plugin.id.code || row.kind !== 'named' || row.name === plugin.id.name)
            continue
          const bindingSpec = JSON.parse(row.specJson) as Record<string, unknown>
          if (bindingSpec.binding_scope === undefined || bindingSpec.binding_base_plugin !== plugin.id.name)
            continue
          const bindingId = JSON.parse(row.idJson) as PluginInstanceId
          const binding = refreshWasmBindingSource(base, { ...bindingId, name: row.name, display_name: row.displayName, spec: bindingSpec })
          if (!binding)
            continue
          const bindingResult = await spacegate.plugin.upsert({ plugin: binding as SpacegatePluginUpsertInput['plugin'], version: currentVersion, create: false })
          currentVersion = bindingResult.version
        }
      }
      this.setData({ version: currentVersion, draftVersion: currentVersion, editingIdJson: JSON.stringify(plugin.id), name: plugin.id.name, displayName: plugin.displayName ?? '', specJson: prettyJson(plugin.spec), createMode: false, wasmDraft: { ...this.data.wasmDraft, instanceName: plugin.id.name }, error: '', wasmSavedHint: this.data.labels.mini_wasm_saved_reload_hint })
      markPluginConfigRevision(currentVersion)
      this.markDraft()
      toastDone()
      await this.load()
    }
    catch (error) {
      this.setData({ version: currentVersion, draftVersion: currentVersion, versionUncertain: true, wasmSavedHint: baseSaved ? this.data.labels.mini_wasm_update_partial : this.data.labels.mini_wasm_write_uncertain, error: describeError(error) })
    }
    finally {
      this.setData({ saving: false })
    }
  },
  async onWasmDefinitionPreview() {
    try {
      const draft = this.data.wasmDraft
      if (!draft.imageUrl.trim())
        throw new FormError(this.data.labels.mini_required)
      const headers = Object.fromEntries(draft.httpHeaders.filter(header => header.name.trim() && header.value.trim()).map(header => [header.name.trim(), header.value.trim()]))
      if (draft.httpHeaders.some(header => Boolean(header.name.trim()) !== Boolean(header.value.trim())))
        throw new FormError(this.data.labels.mini_wasm_header_both_required)
      const ociAuth = Object.fromEntries(Object.entries({ registry: draft.ociRegistry, username: draft.ociUsername, password: draft.ociPassword, bearer_token: draft.ociBearerToken, identity_token: draft.ociIdentityToken }).filter(([, value]) => value.trim()))
      const result = await spacegate.plugin.previewWasmSchema({ imageUrl: draft.imageUrl, ...(draft.schemaPath.trim() ? { schemaPath: draft.schemaPath.trim() } : {}), ...(Object.keys(headers).length ? { httpHeaders: headers } : {}), ...(Object.keys(ociAuth).length ? { ociAuth } : {}) })
      this.setData({ previewJson: prettyJson(result.schema), error: '' })
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
  },
  async onDelete() {
    if (this.data.saving || this.data.versionUncertain || !this.data.editingIdJson)
      return
    let id: PluginInstanceId
    try {
      id = JSON.parse(this.data.editingIdJson) as PluginInstanceId
    }
    catch {
      return
    }
    if (!await confirmAction(t('mini_confirm_delete'), `${id.code} · ${id.kind}\n${t('mini_plugin_delete_warning')}`))
      return
    this.setData({ saving: true, error: '' })
    try {
      const result = await spacegate.plugin.delete({ id, version: this.data.draftVersion })
      markPluginConfigRevision(result.version)
      this.setData({ version: result.version, draftVersion: result.version, editingIdJson: '', createMode: true, ...(this.data.wasmDefinitionMode ? { wasmDraft: createWasmDefinitionDraft(), wasmSavedHint: this.data.labels.mini_wasm_deleted_reload_hint } : {}) })
      this.markDraft()
      toastDone()
      await this.load()
    }
    catch (error) {
      // 失败时保留草稿和读取版本，由用户决定是否刷新。
      this.setData({ error: describeError(error) })
    }
    finally {
      this.setData({ saving: false })
    }
  },
  async loadNativeSchema(code: string) {
    const requestId = ++nativeSchemaRequestId
    this.setData({ schemaLoading: true, error: '' })
    try {
      const result = await spacegate.plugin.schema(code)
      if (requestId !== nativeSchemaRequestId || this.data.code.trim() !== code)
        return
      const schema = result.schema
      const form = buildNativeSchemaFields(schema, JSON.parse(this.data.specJson))
      const schemaExampleJson = prettyJson(buildNativeSchemaExample(schema))
      this.setData({ schemaJson: prettyJson(schema), schemaExampleJson, specSchema: schema, specJson: prettyJson(form.value), specFields: form.fields, error: '' })
    }
    catch (error) {
      if (requestId === nativeSchemaRequestId && this.data.code.trim() === code)
        this.setData({ schemaJson: '', schemaExampleJson: '', specSchema: null, specFields: [], error: describeError(error) })
    }
    finally {
      if (requestId === nativeSchemaRequestId)
        this.setData({ schemaLoading: false })
    }
  },
  async onSchema() {
    const code = this.data.code.trim()
    if (!code) {
      this.setData({ error: this.data.labels.mini_required })
      return
    }
    await this.loadNativeSchema(code)
  },
  onApplySchemaExample() {
    try {
      const value = parseJsonValue(this.data.schemaExampleJson, this.data.labels.mini_label_spec) as Record<string, unknown>
      const form = buildNativeSchemaFields(this.data.specSchema, value)
      this.setData({ specJson: prettyJson(form.value), specFields: form.fields, specHasSecrets: hasPluginSecrets(form.value), showAdvancedJson: false, error: '' })
      toastDone(this.data.labels.mini_schema_example_applied)
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
  },
  onCopySchemaExample() {
    if (!this.data.schemaExampleJson || typeof wx === 'undefined' || typeof wx.setClipboardData !== 'function')
      return
    wx.setClipboardData({ data: this.data.schemaExampleJson, success: () => toastDone(this.data.labels.mini_schema_example_copied) })
  },
  async onWasmSchema() {
    if (!this.data.editingIdJson) {
      this.setData({ error: this.data.labels.mini_required })
      return
    }
    try {
      const id = JSON.parse(this.data.editingIdJson) as PluginInstanceId
      const result = await spacegate.plugin.wasmSchema(id)
      this.setData({ wasmJson: prettyJson(result.schema), error: '' })
    }
    catch (error) {
      this.setData({ error: describeError(error) })
      this.setData({ wasmJson: this.data.labels.mini_no_wasm_schema })
    }
  },
  async onRefresh() {
    try {
      const result = await spacegate.plugin.refresh()
      this.setData({ version: result.version })
      toastDone()
      await this.load(true)
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
  },
  async onBack() {
    if (!await this.mayDiscard())
      return
    if (this.data.openedFromBinding && typeof wx !== 'undefined' && typeof wx.navigateBack === 'function') {
      wx.navigateBack({ delta: 1 })
      return
    }
    backToOverview()
  },
})
