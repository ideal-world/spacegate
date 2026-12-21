import { isRecord, spacegate } from '../../lib/api'
import { labelsFor, t } from '../../lib/i18n'
import { backToOverview, ensureSession, setPageTitle } from '../../lib/nav'
import { buildNativeSchemaFields, updateNativeSchemaField, validateNativeSchemaFields, type NativeSchemaField } from '../../lib/schema-form'
import { confirmAction, confirmDelete, datasetIndex, describeError, FormError, parseJsonObject, prettyJson, shortJson, toastDone } from '../../lib/ui'

const PAGE_LABELS = [
  'mini_nav_ai_queue',
  'mini_back',
  'mini_section_ai_rules',
  'mini_section_ai_tools',
  'mini_label_tenant',
  'mini_label_model',
  'mini_label_path',
  'mini_label_policy',
  'ai_rps',
  'ai_burst',
  'ai_cost',
  'ai_ttl',
  'ai_ttl_placeholder',
  'ai_key_preview',
  'ai_validation_tenant',
  'ai_validation_separator',
  'ai_validation_number',
  'ai_validation_cost',
  'ai_validation_ttl',
  'mini_policy_any',
  'mini_policy_abandon',
  'mini_policy_queue',
  'mini_policy_wait',
  'mini_label_rule',
  'mini_label_extra',
  'mini_button_create',
  'mini_button_save',
  'mini_button_delete',
  'mini_button_edit',
  'mini_button_resolve',
  'mini_button_readme',
  'mini_button_rule_schema',
  'mini_button_refresh',
  'mini_rule_editing',
  'mini_rule_new',
  'mini_ai_extra_hint',
  'mini_resolve_result',
  'mini_readme',
  'mini_schema',
  'mini_empty',
  'mini_required',
  'ai_host_title',
  'plugin_image_url',
  'ai_host_service',
  'ai_host_plugin_name',
  'ai_host_fail_strategy',
  'ai_host_vm_pool',
  'ai_host_wait_pool',
  'ai_host_plugin_config',
  'ai_host_validation',
  'ai_host_reload_hint',
  'ai_host_schema_unavailable',
  'search',
] as const

const POLICIES = [
  { value: '', key: 'mini_policy_any' },
  { value: 'abandon', key: 'mini_policy_abandon' },
  { value: 'queue', key: 'mini_policy_queue' },
  { value: 'wait', key: 'mini_policy_wait' },
] as const

const HOST_ID = { code: 'wasm', kind: 'named' as const, name: 'ai-gateway-queue' }

interface RuleRow {
  index: number
  preview: string
  summary: string
  ruleJson: string
}

function ruleField(value: unknown, key: string): string {
  return isRecord(value) && typeof value[key] === 'string' ? value[key] : ''
}

function ruleNumber(value: unknown, key: string, fallback: number | undefined): string {
  return isRecord(value) && typeof value[key] === 'number' && Number.isFinite(value[key]) ? String(value[key]) : fallback === undefined ? '' : String(fallback)
}

function buildRuleKeyPreview(tenant: string, model: string, path: string, policy: string): string {
  const sanitize = (value: string) => value.replace(/[^a-zA-Z0-9:_\-.]/g, '_')
  let key = `ai:tenant:ratelimit:${tenant.trim() ? sanitize(tenant.trim()) : '{tenant}'}`
  if (model.trim()) key += `:model:${sanitize(model.trim())}`
  if (path.trim()) key += `:path:${sanitize(path.trim())}`
  if (policy) key += `:policy:${policy}`
  return key
}

function toRuleRow(item: unknown, index: number): RuleRow {
  const tenant = ruleField(item, 'tenant')
  const model = ruleField(item, 'model')
  const path = ruleField(item, 'path')
  const policy = ruleField(item, 'policy')
  const summary = [tenant || '-', model || '-', path || '-', policy || '-'].join(' · ')
  return { index, preview: shortJson(item), summary, ruleJson: prettyJson(item) }
}

Page({
  data: {
    labels: labelsFor(PAGE_LABELS),
    policies: POLICIES.map(item => ({ value: item.value, label: t(item.key) })),
    policyIndex: 0,
    filterPolicyIndex: 0,
    pluginName: '',
    filterTenant: '',
    filterModel: '',
    filterPath: '',
    rules: [] as RuleRow[],
    editingIndex: -1,
    ruleJson: '{}',
    originalRuleJson: '',
    ruleInitial: '',
    ruleInitialized: false,
    tenant: '',
    model: '',
    path: '',
    rps: '10',
    burst: '20',
    cost: '1',
    ttl: '',
    keyPreview: 'ai:tenant:ratelimit:{tenant}',
    extraJson: '',
    resolveJson: '',
    readme: '',
    schemaJson: '',
    loading: false,
    saving: false,
    error: '',
    hostOpen: false,
    hostReady: false,
    hostExists: false,
    hostVersion: 0,
    hostSpec: {} as Record<string, unknown>,
    hostDisplayName: 'AI Gateway Queue',
    hostUrl: '',
    hostService: 'http://127.0.0.1:18080',
    hostPluginName: 'ai-gateway-queue',
    hostFailStrategy: 'fail_close',
    hostVmPool: '4',
    hostWaitPool: '4',
    hostConfigJson: '{}',
    hostSchemaJson: '',
    hostSchemaFields: [] as NativeSchemaField[],
    hostPluginConfig: {} as Record<string, unknown>,
    hostSchemaInvalid: false,
    hostSaving: false,
    hostInitial: '',
  },
  onShow() {
    if (!ensureSession())
      return
    setPageTitle(t('mini_nav_ai_queue'))
    this.setData({ labels: labelsFor(PAGE_LABELS), policies: POLICIES.map(item => ({ value: item.value, label: t(item.key) })) })
    if (!this.data.ruleInitialized)
      this.markRuleDraft()
    void this.loadRules()
  },
  ruleDraftSnapshot() {
    return JSON.stringify([this.data.ruleJson, this.data.tenant, this.data.model, this.data.path, this.data.policyIndex, this.data.rps, this.data.burst, this.data.cost, this.data.ttl, this.data.extraJson])
  },
  updateRuleKeyPreview() {
    this.setData({ keyPreview: buildRuleKeyPreview(this.data.tenant, this.data.model, this.data.path, this.policyValue(this.data.policyIndex)) })
  },
  markRuleDraft() {
    this.setData({ ruleInitial: this.ruleDraftSnapshot(), ruleInitialized: true })
  },
  async mayDiscardRule() {
    if (!this.data.ruleInitialized || this.ruleDraftSnapshot() === this.data.ruleInitial)
      return true
    return confirmAction(t('draft_discard_confirm'), '', t('route_discard_apply'))
  },
  onPluginInput(event: WxInputEvent) {
    this.setData({ pluginName: event.detail.value })
  },
  async onLoadHost() {
    if (this.data.hostOpen && this.data.hostReady && this.hostDraftSnapshot() !== this.data.hostInitial) {
      if (!await confirmAction(t('draft_discard_confirm'), '', t('route_discard_apply')))
        return
    }
    this.setData({ hostOpen: true, hostReady: false, error: '' })
    try {
      const result = await spacegate.plugin.get(HOST_ID)
      let schema: unknown = null
      try {
        schema = (await spacegate.aiQueue.schema()).schema
      }
      catch {
        // 已有参数仍可编辑；未能读取 schema 时展示提示。
      }
      const plugin = isRecord(result.plugin) ? result.plugin : null
      const spec = plugin && isRecord(plugin.spec) ? plugin.spec : {}
      const clusters = isRecord(spec.clusters) ? spec.clusters : {}
      let fallback: unknown = {}
      if (isRecord(schema) && typeof schema['x-example-raw'] === 'string') {
        try { fallback = JSON.parse(schema['x-example-raw']) }
        catch { fallback = {} }
      }
      const configuredPlugin = isRecord(spec.plugin_config) ? spec.plugin_config : isRecord(fallback) ? fallback : {}
      const hostForm = schema ? buildNativeSchemaFields(schema, configuredPlugin) : { value: configuredPlugin, fields: [] as NativeSchemaField[] }
      this.setData({
        hostExists: plugin !== null,
        hostVersion: result.version,
        hostSpec: spec,
        hostDisplayName: typeof plugin?.display_name === 'string' ? plugin.display_name : typeof plugin?.displayName === 'string' ? plugin.displayName : 'AI Gateway Queue',
        hostUrl: typeof spec.url === 'string' ? spec.url : '',
        hostService: typeof clusters['ai-gateway-service'] === 'string' ? clusters['ai-gateway-service'] : 'http://127.0.0.1:18080',
        hostPluginName: typeof spec.plugin_name === 'string' ? spec.plugin_name : 'ai-gateway-queue',
        hostFailStrategy: spec.fail_strategy === 'fail_open' ? 'fail_open' : 'fail_close',
        hostVmPool: String(typeof spec.vm_pool_size === 'number' ? spec.vm_pool_size : 4),
        hostWaitPool: String(typeof spec.wait_vm_pool_size === 'number' ? spec.wait_vm_pool_size : 4),
        hostConfigJson: prettyJson(hostForm.value),
        hostPluginConfig: hostForm.value,
        hostSchemaFields: hostForm.fields,
        hostSchemaInvalid: false,
        hostSchemaJson: schema ? prettyJson(schema) : '',
        hostReady: true,
      })
      this.setData({ hostInitial: this.hostDraftSnapshot() })
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
  },
  hostDraftSnapshot() {
    return JSON.stringify([this.data.hostUrl, this.data.hostService, this.data.hostPluginName, this.data.hostFailStrategy, this.data.hostVmPool, this.data.hostWaitPool, this.data.hostPluginConfig, this.data.hostSchemaFields, this.data.hostConfigJson])
  },
  async onCloseHost() {
    if (this.data.hostReady && this.hostDraftSnapshot() !== this.data.hostInitial) {
      if (!await confirmAction(t('draft_discard_confirm'), '', t('route_discard_apply')))
        return
    }
    this.setData({ hostOpen: false })
  },
  onHostUrlInput(event: WxInputEvent) { this.setData({ hostUrl: event.detail.value }) },
  onHostServiceInput(event: WxInputEvent) { this.setData({ hostService: event.detail.value }) },
  onHostNameInput(event: WxInputEvent) { this.setData({ hostPluginName: event.detail.value }) },
  onHostStrategyChange(event: WxPickerEvent) { this.setData({ hostFailStrategy: Number(event.detail.value) === 1 ? 'fail_open' : 'fail_close' }) },
  onHostVmInput(event: WxInputEvent) { this.setData({ hostVmPool: event.detail.value }) },
  onHostWaitInput(event: WxInputEvent) { this.setData({ hostWaitPool: event.detail.value }) },
  onHostConfigInput(event: WxInputEvent) { this.setData({ hostConfigJson: event.detail.value }) },
  onHostSchemaInput(event: WxInputEvent) {
    const index = Number(event.currentTarget.dataset.index)
    const field = this.data.hostSchemaFields[index]
    if (!field) return
    const hostSchemaFields = this.data.hostSchemaFields.map((item, itemIndex) => itemIndex === index ? { ...item, text: event.detail.value } : item)
    try {
      this.setData({ hostSchemaFields, hostPluginConfig: updateNativeSchemaField(this.data.hostPluginConfig, field, event.detail.value), hostSchemaInvalid: false })
    }
    catch {
      this.setData({ hostSchemaFields, hostSchemaInvalid: true })
    }
  },
  onHostSchemaBooleanChange(event: { detail: { value: boolean }, currentTarget: { dataset: Record<string, unknown> } }) {
    const index = Number(event.currentTarget.dataset.index)
    const field = this.data.hostSchemaFields[index]
    if (!field) return
    const hostSchemaFields = this.data.hostSchemaFields.map((item, itemIndex) => itemIndex === index ? { ...item, checked: event.detail.value } : item)
    this.setData({ hostSchemaFields, hostPluginConfig: updateNativeSchemaField(this.data.hostPluginConfig, field, event.detail.value), hostSchemaInvalid: false })
  },
  onHostSchemaEnumChange(event: WxPickerEvent & { currentTarget: { dataset: Record<string, unknown> } }) {
    const index = Number(event.currentTarget.dataset.index)
    const field = this.data.hostSchemaFields[index]
    if (!field) return
    const selectedIndex = Number(event.detail.value)
    const option = field.options[selectedIndex]
    if (!option) return
    const hostSchemaFields = this.data.hostSchemaFields.map((item, itemIndex) => itemIndex === index ? { ...item, selectedIndex } : item)
    this.setData({ hostSchemaFields, hostPluginConfig: updateNativeSchemaField(this.data.hostPluginConfig, field, option.valueJson), hostSchemaInvalid: false })
  },
  async onSaveHost() {
    if (!this.data.hostReady || this.data.hostSaving)
      return
    const vmPool = Number(this.data.hostVmPool)
    const waitPool = Number(this.data.hostWaitPool)
    if (!this.data.hostUrl.trim() || !this.data.hostService.trim() || !this.data.hostPluginName.trim() || !Number.isInteger(vmPool) || vmPool < 1 || !Number.isInteger(waitPool) || waitPool < 0) {
      this.setData({ error: this.data.labels.ai_host_validation })
      return
    }
    let pluginConfig: Record<string, unknown>
    try {
      if (this.data.hostSchemaInvalid || !validateNativeSchemaFields(this.data.hostSchemaFields))
        throw new FormError(this.data.labels.ai_host_plugin_config)
      pluginConfig = this.data.hostSchemaFields.length > 0
        ? this.data.hostPluginConfig
        : parseJsonObject(this.data.hostConfigJson, this.data.labels.ai_host_plugin_config)
    }
    catch (error) {
      this.setData({ error: describeError(error) })
      return
    }
    const spec = this.data.hostSpec
    const clusters = isRecord(spec.clusters) ? spec.clusters : {}
    this.setData({ hostSaving: true, error: '' })
    try {
      const result = await spacegate.plugin.upsert({
        plugin: { id: HOST_ID, displayName: this.data.hostDisplayName, spec: { ...spec, url: this.data.hostUrl.trim(), plugin_name: this.data.hostPluginName.trim(), fail_strategy: this.data.hostFailStrategy, vm_pool_size: vmPool, wait_vm_pool_size: waitPool, plugin_config: pluginConfig, clusters: { ...clusters, 'ai-gateway-service': this.data.hostService.trim() } } },
        version: this.data.hostVersion,
        create: !this.data.hostExists,
      })
      this.setData({ hostVersion: result.version, hostOpen: false })
      toastDone()
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
    finally {
      this.setData({ hostSaving: false })
    }
  },
  onFilterTenantInput(event: WxInputEvent) {
    this.setData({ filterTenant: event.detail.value })
  },
  onFilterModelInput(event: WxInputEvent) {
    this.setData({ filterModel: event.detail.value })
  },
  onFilterPathInput(event: WxInputEvent) {
    this.setData({ filterPath: event.detail.value })
  },
  onFilterPolicyChange(event: WxPickerEvent) {
    this.setData({ filterPolicyIndex: Number(event.detail.value) })
  },
  policyValue(index: number): string {
    return POLICIES[index]?.value ?? ''
  },
  filterPolicy(): 'abandon' | 'queue' | 'wait' | undefined {
    const value = this.policyValue(this.data.filterPolicyIndex)
    return value === 'abandon' || value === 'queue' || value === 'wait' ? value : undefined
  },
  async loadRules() {
    this.setData({ loading: true, error: '' })
    try {
      const filters: { tenant?: string, model?: string, path?: string, policy?: 'abandon' | 'queue' | 'wait' } = {}
      if (this.data.filterTenant.trim())
        filters.tenant = this.data.filterTenant.trim()
      if (this.data.filterModel.trim())
        filters.model = this.data.filterModel.trim()
      if (this.data.filterPath.trim())
        filters.path = this.data.filterPath.trim()
      const policy = this.filterPolicy()
      if (policy)
        filters.policy = policy
      const result = await spacegate.aiQueue.rules({ filters })
      this.setData({ rules: result.items.map(toRuleRow) })
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
    finally {
      this.setData({ loading: false })
    }
  },
  async onSelectRule(event: WxTapEvent) {
    const index = datasetIndex(event, 'index')
    const row = this.data.rules[index]
    if (!row)
      return
    if (!await this.mayDiscardRule())
      return
    try {
      this.applyRule(index, JSON.parse(row.ruleJson) as unknown)
    }
    catch {
      this.setData({ error: this.data.labels.mini_empty })
    }
  },
  applyRule(index: number, rule: unknown) {
    const tenant = ruleField(rule, 'tenant')
    const model = ruleField(rule, 'model')
    const path = ruleField(rule, 'path')
    const policy = ruleField(rule, 'policy')
    const policyIndex = POLICIES.findIndex(item => item.value === policy)
    this.setData({
      editingIndex: index,
      ruleJson: prettyJson(rule),
      originalRuleJson: prettyJson(rule),
      tenant,
      model,
      path,
      rps: ruleNumber(rule, 'rps', 10),
      burst: ruleNumber(rule, 'burst', 20),
      cost: ruleNumber(rule, 'cost', 1),
      ttl: ruleNumber(rule, 'ttl_secs', undefined),
      policyIndex: policyIndex < 0 ? 0 : policyIndex,
      extraJson: '',
      error: '',
    })
    this.updateRuleKeyPreview()
    this.markRuleDraft()
  },
  async onStartCreate() {
    if (!await this.mayDiscardRule())
      return
    this.setData({ editingIndex: -1, ruleJson: '{}', originalRuleJson: '', tenant: '', model: '', path: '', policyIndex: 0, rps: '10', burst: '20', cost: '1', ttl: '', extraJson: '', error: '' })
    this.updateRuleKeyPreview()
    this.markRuleDraft()
  },
  onTenantInput(event: WxInputEvent) {
    this.setData({ tenant: event.detail.value })
    this.updateRuleKeyPreview()
  },
  onModelInput(event: WxInputEvent) {
    this.setData({ model: event.detail.value })
    this.updateRuleKeyPreview()
  },
  onPathInput(event: WxInputEvent) {
    this.setData({ path: event.detail.value })
    this.updateRuleKeyPreview()
  },
  onQuotaInput(event: WxInputEvent & { currentTarget: { dataset: Record<string, unknown> } }) {
    const field = String(event.currentTarget.dataset.field)
    if (field === 'rps' || field === 'burst' || field === 'cost' || field === 'ttl')
      this.setData({ [field]: event.detail.value })
  },
  onPolicyChange(event: WxPickerEvent) {
    this.setData({ policyIndex: Number(event.detail.value) })
    this.updateRuleKeyPreview()
  },
  onRuleJsonInput(event: WxInputEvent) {
    this.setData({ ruleJson: event.detail.value })
  },
  onExtraInput(event: WxInputEvent) {
    this.setData({ extraJson: event.detail.value })
  },
  buildRule(): Record<string, unknown> {
    const base = parseJsonObject(this.data.ruleJson.trim() || '{}', this.data.labels.mini_label_rule)
    const extra = this.data.extraJson.trim()
      ? parseJsonObject(this.data.extraJson, this.data.labels.mini_label_extra)
      : {}
    const tenant = this.data.tenant.trim()
    if (!tenant || tenant.includes(':'))
      throw new FormError(this.data.labels.ai_validation_tenant)
    if (this.data.model.trim().includes(':') || this.data.path.trim().includes(':'))
      throw new FormError(this.data.labels.ai_validation_separator)
    const rps = Number(this.data.rps)
    const burst = Number(this.data.burst)
    const cost = Number(this.data.cost)
    const ttl = String(this.data.ttl).trim()
    if (!(rps > 0) || !(burst > 0) || !(cost > 0) || !Number.isFinite(rps + burst + cost))
      throw new FormError(this.data.labels.ai_validation_number)
    if (cost > burst)
      throw new FormError(this.data.labels.ai_validation_cost)
    if (ttl && (!(Number(ttl) > 0) || !Number.isFinite(Number(ttl))))
      throw new FormError(this.data.labels.ai_validation_ttl)
    const policy = this.policyValue(this.data.policyIndex)
    // 输入框为空表示清除维度，不能从旧 JSON 或附加字段里把旧值带回来。
    delete base.model
    delete base.path
    delete base.policy
    delete extra.model
    delete extra.path
    delete extra.policy
    const result: Record<string, unknown> = {
      ...base,
      ...extra,
      tenant,
      rps,
      burst,
      cost,
      ...(ttl ? { ttl_secs: Number(ttl) } : {}),
      ...(this.data.model.trim() ? { model: this.data.model.trim() } : {}),
      ...(this.data.path.trim() ? { path: this.data.path.trim() } : {}),
      ...(policy ? { policy } : {}),
    }
    if (!ttl)
      delete result.ttl_secs
    delete result.ttl_remaining_secs
    delete result.key
    return result
  },
  async onSaveRule() {
    if (this.data.saving)
      return
    let rule: Record<string, unknown>
    try {
      rule = this.buildRule()
    }
    catch (error) {
      this.setData({ error: describeError(error) })
      return
    }
    this.setData({ saving: true, error: '' })
    try {
      const result = await spacegate.aiQueue.upsert({ rule })
      this.applyRule(this.data.editingIndex, result.rule)
      toastDone()
      await this.loadRules()
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
    finally {
      this.setData({ saving: false })
    }
  },
  async onDeleteRule() {
    if (this.data.saving || !this.data.originalRuleJson)
      return
    let rule: Record<string, unknown>
    try {
      rule = parseJsonObject(this.data.originalRuleJson, this.data.labels.mini_label_rule)
    }
    catch (error) {
      this.setData({ error: describeError(error) })
      return
    }
    if (!await confirmDelete(ruleField(rule, 'tenant') || 'rule'))
      return
    this.setData({ saving: true, error: '' })
    try {
      const result = await spacegate.aiQueue.delete({ rule })
      if (result.deleted < 1) {
        this.setData({ error: t('mini_empty') })
        return
      }
      toastDone(t('mini_operation_done'))
      this.setData({ editingIndex: -1, ruleJson: '{}', originalRuleJson: '', tenant: '', model: '', path: '', policyIndex: 0, rps: '10', burst: '20', cost: '1', ttl: '', extraJson: '' })
      this.markRuleDraft()
      await this.loadRules()
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
    finally {
      this.setData({ saving: false })
    }
  },
  async onResolve() {
    const tenant = this.data.filterTenant.trim() || this.data.tenant.trim()
    if (!tenant) {
      this.setData({ error: this.data.labels.mini_required })
      return
    }
    try {
      const policy = this.filterPolicy()
      const result = await spacegate.aiQueue.resolve({
        tenant,
        ...(this.data.filterModel.trim() ? { model: this.data.filterModel.trim() } : {}),
        ...(this.data.filterPath.trim() ? { path: this.data.filterPath.trim() } : {}),
        ...(policy ? { policy } : {}),
      })
      this.setData({ resolveJson: prettyJson(result.resolution), error: '' })
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
  },
  async onReadme() {
    try {
      const plugin = this.data.pluginName.trim()
      const result = await spacegate.aiQueue.readme(plugin || undefined)
      this.setData({ readme: result.markdown, error: '' })
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
  },
  async onSchema() {
    try {
      const plugin = this.data.pluginName.trim()
      const result = await spacegate.aiQueue.schema(plugin || undefined)
      this.setData({ schemaJson: prettyJson(result.schema), error: '' })
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
  },
  async onBack() {
    if (this.data.hostOpen && this.data.hostReady && this.hostDraftSnapshot() !== this.data.hostInitial) {
      if (!await confirmAction(t('draft_discard_confirm'), '', t('route_discard_apply')))
        return
    }
    if (!await this.mayDiscardRule())
      return
    backToOverview()
  },
})
