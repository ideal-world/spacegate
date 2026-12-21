<script lang="ts">
  import { Alert, FormField, FormLayout } from '@h-ai/ui/components/compounds/index'
  import { Button, Select, Switch } from '@h-ai/ui/components/primitives/index'
  import * as m from '../../paraglide/messages.js'
  import { asRecord } from '../../spacegate/model.js'
  import { orderedSchemaProperties } from '../../spacegate/schema.js'
  import { moveQuotaRule, quotaSchema, quotaValue, removeQuotaPool, selectBodyMode, setQuotaValue, validateQuotaDraft } from '../../spacegate/quota-editor.js'
  import type { QuotaPath } from '../../spacegate/quota-editor.js'
  import QuotaField from './QuotaField.svelte'

  interface Props {
    schema: unknown
    value: unknown
    disabled?: boolean
    onchange: (value: unknown) => void
    onvaliditychange?: (id: symbol, valid: boolean) => void
  }
  const { schema, value, disabled = false, onchange, onvaliditychange }: Props = $props()
  const queue = $derived(asRecord(asRecord(value)?.queue) ?? {})
  const pools = $derived(Array.isArray(queue.pools) ? queue.pools : [])
  const rules = $derived(Array.isArray(queue.rules) ? queue.rules : [])
  const enabled = $derived(quotaValue(value, schema, ['queue', 'enabled']) === true)
  const bodyEnabled = $derived(quotaValue(value, schema, ['queue', 'body_storage', 'enabled']))
  const body = $derived(asRecord(quotaValue(value, schema, ['queue', 'body_storage', 's3'])))
  const s3Schema = $derived(quotaSchema(schema, ['queue', 'body_storage', 's3']))
  const providerAvailable = $derived(Boolean(asRecord(s3Schema.properties)?.provider))
  const storageProvider = $derived(String(quotaValue(value, schema, ['queue', 'body_storage', 's3', 'provider']) ?? 's3'))
  const storageMode = $derived(bodyEnabled === false ? 'inline' : body || asRecord(queue.body_storage)?.enabled === true ? 's3' : '')
  const issues = $derived(validateQuotaDraft(value, schema))
  const poolOptions = $derived(pools.flatMap(pool => typeof asRecord(pool)?.id === 'string' ? [{ value: String(asRecord(pool)?.id), label: String(asRecord(pool)?.id) }] : []))
  const grouping = $derived([
    { value: 'fixed', label: m.quota_fixed() },
    { value: 'asset_id', label: m.quota_asset_id() },
    { value: 'asset_type', label: m.quota_asset_type() },
    { value: 'request_model', label: m.quota_request_model() },
    { value: 'effective_model', label: m.quota_effective_model() },
  ])
  const policies = $derived([{ value: 'wait', label: m.quota_wait() }, { value: 'abandon', label: m.quota_abandon() }])
  let deletionError = $state(false)
  // 展开状态独立于配置草稿；字段更新不能收起正在编辑的卡片。
  const poolOpen = $state<boolean[]>([])
  const ruleOpen = $state<boolean[]>([])

  function set(path: QuotaPath, next: unknown) {
    onchange(setQuotaValue(value, path, next))
  }
  function newId(items: unknown[], prefix: string) {
    let index = items.length + 1
    while (items.some(item => asRecord(item)?.id === `${prefix}-${index}`))
      index++
    return `${prefix}-${index}`
  }
  function addPool() {
    poolOpen[pools.length] = true
    set(['queue', 'pools'], [...pools, { id: newId(pools, 'pool'), key_by: 'fixed' }])
  }
  function addRule() {
    ruleOpen[rules.length] = true
    set(['queue', 'rules'], [...rules, { id: newId(rules, 'rule'), match: {}, action: 'queue' }])
  }
  function deletePool(index: number) {
    const next = removeQuotaPool(value, index)
    deletionError = next === null
    if (next)
      onchange(next)
  }
  function keys(path: QuotaPath, excluded: string[] = []) {
    return orderedSchemaProperties(quotaSchema(schema, path), schema).map(([key]) => key).filter(key => !excluded.includes(key))
  }
  function setAction(index: number, action: string) {
    let next = setQuotaValue(value, ['queue', 'rules', index, 'action'], action)
    if (action === 'bypass')
      next = setQuotaValue(next, ['queue', 'rules', index, 'pool'], undefined)
    onchange(next)
  }
  function setStorageProvider(provider: string) {
    onchange(setQuotaValue(value, ['queue', 'body_storage', 's3', 'provider'], provider === 's3' ? undefined : provider))
  }
  function fieldHint(key: string): string | undefined {
    if (key === 'request_retention_secs')
      return m.quota_retention_hint()
    if (key === 'heartbeat_ms')
      return m.quota_heartbeat_hint()
    if (key === 'scheduler_drain_batch_size' || key === 'max_preparing_per_group')
      return m.quota_window_hint()
    if (key === 'redis_rpc_timeout_ms')
      return m.quota_redis_hint()
    if (key === 'orphan_retention_secs')
      return m.quota_s3_hint()
    if (key === 'max_buffer_bytes_per_instance' || key === 'multipart_part_bytes' || key === 'max_parallel_uploads_per_instance')
      return m.quota_shared_hint()
    return undefined
  }
  function reason(code: string) {
    return code === 'timing' ? m.quota_timing_error() : code === 'identifier' ? m.quota_identifier() : code === 'capacity' ? m.quota_capacity() : code === 'reference' ? m.quota_reference() : code === 'models' ? m.quota_models() : code === 's3' ? m.quota_s3_error() : code === 'inline' ? m.quota_inline_error() : code === 'provider' ? m.quota_provider_error() : m.quota_required()
  }
</script>

{#snippet field(path: QuotaPath, required = false)}
  <QuotaField spec={value} {schema} {path} hint={fieldHint(String(path.at(-1)))} {required} {disabled} {onchange} {onvaliditychange} />
{/snippet}

<div class="min-w-0 space-y-5" data-testid="quota-editor">
  <div class="rounded-xl border border-primary/30 bg-primary/5 p-4" data-testid="quota-enabled">
    <Switch label={m.quota_enabled()} checked={enabled} {disabled} onchange={next => set(['queue', 'enabled'], next)} />
    <p class="mt-2 text-xs leading-5 text-base-content/65">{m.quota_intro()}</p>
  </div>
  <section class="min-w-0 space-y-3" aria-label={m.hai_redis_section()} data-testid="quota-redis-connection">
    <h3 class="text-sm font-semibold">{m.hai_redis_section()}</h3>
    <FormLayout columns={2}>
      {@render field(['redis_url'])}
      {@render field(['queue', 'management', 'request_retention_secs'])}
    </FormLayout>
    <p class="text-xs leading-5 text-base-content/60">{m.quota_redis_pool_hint()}</p>
    <FormLayout columns={2}>
      {#each keys(['redis_pool']) as key (key)}{@render field(['redis_pool', key])}{/each}
      {@render field(['queue', 'runtime', 'redis_rpc_timeout_ms'])}
    </FormLayout>
  </section>
  {#if issues.length}
    <details class="rounded-lg border border-warning/30 p-3" data-testid="quota-validation">
      <summary class="cursor-pointer text-sm font-medium">{m.quota_validation()} ({issues.length})</summary>
      <ul class="mt-2 space-y-2 text-xs" role="alert">{#each issues as issue (issue.path + issue.code)}<li class="break-words"><code>{issue.path}</code>: {reason(issue.code)}</li>{/each}</ul>
    </details>
  {/if}
  <section class="min-w-0 space-y-4" aria-label={m.quota_basic()}>
    <h3 class="text-sm font-semibold">{m.quota_basic()}</h3>
    <FormLayout columns={2}>
      {@render field(['queue', 'namespace'], true)}
      <FormField label={m.quota_storage()} required>
        <Select value={storageMode} options={[{ value: 'inline', label: m.quota_inline() }, { value: 's3', label: m.quota_s3() }]} placeholder={m.quota_choose_storage()} {disabled} onchange={(mode) => {
 if (mode === 'inline' || mode === 's3')
onchange(selectBodyMode(value, schema, mode))
}} />
      </FormField>
    </FormLayout>
    <p class="text-xs leading-5 text-base-content/60">{m.quota_storage_hint()}</p>
    {#if storageMode === 'inline' || storageMode === 's3'}
      <FormLayout columns={2}>
        {@render field(['queue', 'body_storage', 'max_body_bytes'])}
        {@render field(['queue', 'body_storage', 'offload_threshold_bytes'])}
        {#if storageMode === 's3'}
          {#if providerAvailable}
            <FormField label={m.quota_provider()} hint={m.quota_provider_hint()}>
              <Select value={storageProvider} options={[{ value: 's3', label: m.quota_provider_s3() }, { value: 'huawei_obs', label: m.quota_provider_huawei_obs() }]} {disabled} onchange={setStorageProvider} />
            </FormField>
          {/if}
          {#each ['endpoint', 'region', 'bucket', 'prefix'] as key (key)}{@render field(['queue', 'body_storage', 's3', key], true)}{/each}
          {#if storageProvider === 'huawei_obs'}<p class="text-xs leading-5 text-base-content/60 sm:col-span-2">{m.quota_provider_huawei_hint()}</p>{/if}
        {/if}
      </FormLayout>
    {:else if bodyEnabled === true}
      <!-- S3 连接信息未填时保持选择可见，用户可明确选内存或开始配置 S3。 -->
      {#if asRecord(asRecord(queue.body_storage)?.s3) || asRecord(queue.body_storage)?.enabled === true}
        <FormLayout columns={2}>{#each ['endpoint', 'region', 'bucket', 'prefix'] as key (key)}{@render field(['queue', 'body_storage', 's3', key], true)}{/each}</FormLayout>
      {/if}
    {/if}
  </section>

  <section class="min-w-0 space-y-3" aria-label={m.quota_pools()}>
    <div class="flex items-center justify-between gap-2"><h3 class="text-sm font-semibold">{m.quota_pools()}</h3><Button size="sm" variant="outline" {disabled} onclick={addPool}>{m.quota_add_pool()}</Button></div>
    <p class="text-xs leading-5 text-base-content/60">{m.quota_group_hint()}</p>
    <p class="text-xs leading-5 text-base-content/60">{m.quota_rate_hint()}</p>
    {#if deletionError}<Alert variant="warning">{m.quota_referenced()}</Alert>{/if}
    {#each pools as pool, index (index)}
      {@const record = asRecord(pool) ?? {}}
      {@const modelGrouping = record.key_by === 'request_model' || record.key_by === 'effective_model'}
      <details class="min-w-0 rounded-xl border border-base-300 bg-base-200/15 p-4" bind:open={poolOpen[index]}>
        <summary class="cursor-pointer break-words text-sm"><strong>{String(record.id ?? index + 1)}</strong> · {grouping.find(item => item.value === record.key_by)?.label ?? String(record.key_by ?? '—')} · {m.quota_f_max_concurrent()}: {String(record.max_concurrent ?? '—')} · {m.quota_f_max_waiters()}: {String(quotaValue(value, schema, ['queue', 'pools', index, 'max_waiters']) ?? '—')}</summary>
        <div class="mt-4 space-y-4">
          <FormLayout columns={2}>
            {@render field(['queue', 'pools', index, 'id'], true)}
            <QuotaField spec={value} {schema} path={['queue', 'pools', index, 'key_by']} options={grouping} required {disabled} {onchange} {onvaliditychange} />
            {@render field(['queue', 'pools', index, 'max_concurrent'], true)}
            {@render field(['queue', 'pools', index, 'max_waiters'])}
            {@render field(['queue', 'pools', index, 'max_wait_ms'])}
          </FormLayout>
          {#if modelGrouping}
            {@render field(['queue', 'pools', index, 'allowed_values'], true)}
          {:else if (Array.isArray(record.allowed_values) && record.allowed_values.length) || Object.keys(asRecord(record.model_aliases) ?? {}).length}
            <Button size="sm" variant="outline" {disabled} onclick={() => onchange(setQuotaValue(setQuotaValue(value, ['queue', 'pools', index, 'allowed_values'], undefined), ['queue', 'pools', index, 'model_aliases'], undefined))}>{m.quota_clear_models()}</Button>
          {/if}
          <details class="rounded-lg border border-base-300 p-3"><summary class="cursor-pointer text-xs font-medium">{m.quota_more()}</summary><div class="mt-3"><FormLayout columns={2}>
            <QuotaField spec={value} {schema} path={['queue', 'pools', index, 'default_policy']} options={policies} {disabled} {onchange} {onvaliditychange} />
            {@render field(['queue', 'pools', index, 'qps_limit'])}
            {@render field(['queue', 'pools', index, 'max_waiters_per_tenant'])}
            {@render field(['queue', 'pools', index, 'max_concurrent_per_tenant'])}
            {@render field(['queue', 'pools', index, 'tenant_dimension'])}
            {@render field(['queue', 'pools', index, 'allow_client_priority'])}
            {@render field(['queue', 'pools', index, 'allow_client_abandon'])}
            {#if modelGrouping}{@render field(['queue', 'pools', index, 'model_aliases'])}{/if}
          </FormLayout></div></details>
          <Button size="xs" variant="ghost" class="text-error" {disabled} onclick={() => deletePool(index)}>{m.remove()}</Button>
        </div>
      </details>
    {/each}
  </section>

  <section class="min-w-0 space-y-3" aria-label={m.quota_rules()}>
    <div class="flex items-center justify-between gap-2"><h3 class="text-sm font-semibold">{m.quota_rules()}</h3><Button size="sm" variant="outline" {disabled} onclick={addRule}>{m.quota_add_rule()}</Button></div>
    <p class="text-xs leading-5 text-base-content/60">{m.quota_rules_hint()}</p>
    {#each rules as rule, index (index)}
      {@const record = asRecord(rule) ?? {}}
      {@const conditions = asRecord(record.match) ?? {}}
      <details class="min-w-0 rounded-xl border border-base-300 bg-base-200/15 p-4" bind:open={ruleOpen[index]}>
        <summary class="cursor-pointer break-words text-sm"><strong>{index + 1}. {String(record.id ?? '—')}</strong> → {record.action === 'bypass' ? m.quota_bypass() : String(record.pool ?? '—')}{#if Object.values(conditions).every(item => Array.isArray(item) && item.length === 0)} · {m.quota_all_requests()}{/if}</summary>
        <div class="mt-4 space-y-4">
          <div class="flex flex-wrap gap-2"><Button size="xs" variant="outline" disabled={disabled || index === 0} onclick={() => onchange(moveQuotaRule(value, index, -1))}>{m.quota_up()}</Button><Button size="xs" variant="outline" disabled={disabled || index === rules.length - 1} onclick={() => onchange(moveQuotaRule(value, index, 1))}>{m.quota_down()}</Button><Button size="xs" variant="ghost" class="text-error" {disabled} onclick={() => set(['queue', 'rules'], rules.filter((_, i) => i !== index))}>{m.remove()}</Button></div>
          <FormLayout columns={2}>
            {@render field(['queue', 'rules', index, 'id'], true)}
            <FormField label={m.quota_action()} required><Select value={String(record.action ?? '')} options={[{ value: 'queue', label: m.quota_queue() }, { value: 'bypass', label: m.quota_bypass() }]} {disabled} onchange={action => setAction(index, action)} /></FormField>
            {#if record.action === 'queue'}<QuotaField spec={value} {schema} path={['queue', 'rules', index, 'pool']} label={m.quota_pool_reference()} options={poolOptions} required {disabled} {onchange} {onvaliditychange} />{/if}
            {@render field(['queue', 'rules', index, 'match', 'asset_ids'])}
          </FormLayout>
          <details class="rounded-lg border border-base-300 p-3"><summary class="cursor-pointer text-xs font-medium">{m.quota_more()}</summary><div class="mt-3"><FormLayout columns={2}>
            {#each ['asset_types', 'path_prefixes', 'methods', 'request_models', 'effective_models'] as key (key)}{@render field(['queue', 'rules', index, 'match', key])}{/each}
          </FormLayout></div></details>
        </div>
      </details>
    {/each}
  </section>

  <details class="min-w-0 rounded-xl border border-base-300 p-4" data-testid="quota-advanced">
    <summary class="cursor-pointer text-sm font-semibold">{m.quota_advanced()}</summary>
    <div class="mt-4 space-y-5">
      <p class="text-xs leading-5 text-base-content/60">{m.quota_shared_hint()}</p>
      <p class="text-xs leading-5 text-base-content/60">{m.quota_unsupported()}</p>
      <details><summary class="cursor-pointer text-sm">{m.quota_runtime()}</summary><div class="mt-3"><FormLayout columns={2}>{#each keys(['queue', 'runtime'], ['redis_rpc_timeout_ms']) as key (key)}{@render field(['queue', 'runtime', key])}{/each}</FormLayout></div></details>
      <details><summary class="cursor-pointer text-sm">{m.quota_body_advanced()}</summary><div class="mt-3 space-y-4"><FormLayout columns={2}>
        {#each keys(['queue', 'body_storage'], ['enabled', 'max_body_bytes', 'offload_threshold_bytes', 's3']) as key (key)}{@render field(['queue', 'body_storage', key])}{/each}
        {#if storageMode === 's3'}{#each ['multipart_part_bytes', 'max_parallel_uploads_per_instance', 'orphan_retention_secs'] as key (key)}{@render field(['queue', 'body_storage', 's3', key])}{/each}{/if}
      </FormLayout><p class="text-xs leading-5 text-base-content/60">{m.quota_s3_hint()}</p></div></details>
      <div class="space-y-3">
        <Switch label={m.quota_management()} checked={quotaValue(value, schema, ['queue', 'management', 'enabled']) === true} {disabled} onchange={next => set(['queue', 'management', 'enabled'], next)} />
        {#if quotaValue(value, schema, ['queue', 'management', 'enabled']) === true}<FormLayout columns={2}>{@render field(['queue', 'management', 'operator_id'], true)}{@render field(['queue', 'management', 'scopes'], true)}</FormLayout>{/if}
        <p class="text-xs leading-5 text-base-content/60">{m.quota_management_hint()}</p>
      </div>
      <FormLayout columns={2}>{#each keys([], ['queue', 'redis_pool', 'redis_url']) as key (key)}{@render field([key])}{/each}</FormLayout>
    </div>
  </details>
</div>
