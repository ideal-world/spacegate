<script lang="ts">
  import type { QuotaPath } from '../../spacegate/quota-editor.js'
  import { FormField } from '@h-ai/ui/components/compounds/index'
  import { Button, Input, Select, Switch, Textarea } from '@h-ai/ui/components/primitives/index'
  import { onDestroy } from 'svelte'
  import * as m from '../../paraglide/messages.js'
  import { asRecord, formatJson } from '../../spacegate/model.js'
  import { enumOptions, schemaKind, schemaTitle } from '../../spacegate/schema.js'
  import { quotaSchema, quotaValue, setQuotaValue } from '../../spacegate/quota-editor.js'
  import { quotaFieldLabel } from '../../spacegate/quota-labels.js'
  import JsonTextarea from './JsonTextarea.svelte'

  interface Props {
    spec: unknown
    schema: unknown
    path: QuotaPath
    label?: string
    hint?: string
    options?: Array<{ value: string, label: string }>
    required?: boolean
    disabled?: boolean
    onchange: (value: unknown) => void
    onvaliditychange?: (id: symbol, valid: boolean) => void
  }
  const { spec, schema, path, label, hint, options, required = false, disabled = false, onchange, onvaliditychange }: Props = $props()
  const field = $derived(quotaSchema(schema, path))
  const value = $derived(quotaValue(spec, schema, path))
  const explicit = $derived(path.reduce<unknown>((current, key) => Array.isArray(current) && typeof key === 'number' ? current[key] : asRecord(current)?.[key], spec))
  const defaultValue = $derived(quotaValue({}, schema, path))
  const title = $derived(label ?? quotaFieldLabel(String(path.at(-1)), schemaTitle(field, String(path.at(-1)), schema)))
  const kind = $derived(schemaKind(field, schema))
  const choices = $derived(options ?? enumOptions(field, schema).map(item => ({ value: String(item.value), label: item.label })))
  // 保留输入中的换行和空行；只有配置值被外部替换时才同步，避免逐字输入时光标跳动。
  let listText = $state('')
  let listSnapshot = $state('')
  $effect(() => {
    const next = JSON.stringify(value)
    if (next !== listSnapshot) {
      listSnapshot = next
      listText = Array.isArray(value) ? value.join('\n') : ''
    }
  })
  function setList(text: string) {
    listText = text
    const next = text.split('\n').map(item => item.trim()).filter(Boolean)
    listSnapshot = JSON.stringify(next)
    set(next)
  }
  const id = Symbol('quota-json')
  let invalid = false
  onDestroy(() => {
    if (invalid)
      onvaliditychange?.(id, true)
  })
  function set(value: unknown) {
    onchange(setQuotaValue(spec, path, value))
  }
  function validity(valid: boolean) {
    invalid = !valid
    onvaliditychange?.(id, valid)
  }
</script>

<div class="min-w-0 space-y-1" data-quota-field={path.join('.')}>
  <FormField label={kind === 'boolean' ? '' : title} {required} hint={hint ?? (typeof field.description === 'string' ? field.description : undefined)}>
    {#if options !== undefined || choices.length}
      <Select value={typeof value === 'string' ? value : ''} options={choices} {disabled} placeholder={m.select_placeholder()} clearable={!required} onchange={next => set(next || undefined)} />
    {:else if kind === 'boolean'}
      <Switch label={title} checked={value === true} {disabled} onchange={set} />
    {:else if kind === 'number' || kind === 'integer'}
      <Input type="number" step={kind === 'integer' ? 1 : 0.01} value={typeof value === 'number' ? String(value) : ''} {disabled} {required} oninput={event => set(event.currentTarget.value === '' ? undefined : Number(event.currentTarget.value))} />
    {:else if kind === 'array' && schemaKind(field.items, schema) === 'string'}
      <Textarea rows={3} value={listText} {disabled} oninput={event => setList(event.currentTarget.value)} />
    {:else if kind === 'object' || kind === 'array' || kind === 'json'}
      <JsonTextarea value={value ?? (kind === 'array' ? [] : {})} rows={3} {disabled} onchange={set} onvaliditychange={validity} />
    {:else}
      <Input value={typeof value === 'string' ? value : ''} {disabled} {required} oninput={event => set(event.currentTarget.value)} />
    {/if}
  </FormField>
  <div class="flex flex-wrap items-center gap-2 text-xs text-base-content/55">
    <span>{explicit !== undefined ? m.quota_custom() : defaultValue !== undefined ? m.quota_default({ value: formatJson(defaultValue) }) : ''}</span>
    {#if explicit !== undefined && !required}
      <Button size="xs" variant="ghost" {disabled} onclick={() => set(undefined)}>{m.quota_reset()}</Button>
    {/if}
  </div>
</div>
