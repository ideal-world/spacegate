<script lang="ts">
  import { FormField, FormLayout } from '@h-ai/ui/components/compounds/index'
  import { Button, Input, Select, Switch } from '@h-ai/ui/components/primitives/index'
  import { onDestroy } from 'svelte'
  import * as m from '../../paraglide/messages.js'
  import { asRecord, cloneRecord } from '../../spacegate/model.js'
  import {
    enumOptions,
    enumValueFromToken,
    enumValueToken,
    initSchemaDefaults,
    newSchemaArrayItem,
    orderedSchemaProperties,
    parseNumberInput,
    resolveSchema,
    schemaBranches,
    schemaDescription,
    schemaFieldKey,
    schemaFieldLabel,
    schemaInputValue,
    schemaItems,
    schemaKind,
    schemaPropertySections,
    schemaRequired,
    schemaTitle,
    schemaUiAdvanced,
    schemaUiHelp,
    schemaUiReadonly,
    schemaUiSection,
  } from '../../spacegate/schema.js'
  import JsonTextarea from './JsonTextarea.svelte'
  import SchemaForm from './SchemaForm.svelte'

  interface Props {
    schema: unknown
    value?: unknown
    root?: unknown
    label?: string
    path?: string
    required?: boolean
    disabled?: boolean
    depth?: number
    onvaliditychange?: (id: symbol, valid: boolean) => void
    onchange: (value: unknown) => void
  }
  const { schema, value, root = schema, label, path, required = false, disabled = false, depth = 0, onchange, onvaliditychange }: Props = $props()

  let branchIndex = $state(0)
  const fieldId = Symbol('schema-json')
  let invalid = false
  function reportValidity(valid: boolean) {
    invalid = !valid
    onvaliditychange?.(fieldId, valid)
  }
  onDestroy(() => {
    if (invalid)
      onvaliditychange?.(fieldId, true)
  })
  const resolved = $derived(resolveSchema(schema, root))
  const kind = $derived(schemaKind(resolved, root))
  const title = $derived(label ?? schemaTitle(resolved, path ?? '', root))
  const fieldKey = $derived(schemaFieldKey(title, path))
  const fieldLabel = $derived(schemaFieldLabel(title, path))
  const description = $derived(schemaDescription(resolved, root))
  const uiHelp = $derived(schemaUiHelp(resolved, root))
  const requiredNames = $derived(schemaRequired(resolved, root))
  const properties = $derived(orderedSchemaProperties(resolved, root))
  const options = $derived(enumOptions(resolved, root))
  const branches = $derived(schemaBranches(resolved, root))
  const itemSchema = $derived(schemaItems(resolved, root))
  const currentRecord = $derived(asRecord(value) ?? {})
  const branch = $derived(branches[branchIndex] ?? branches[0] ?? {})
  const advancedProperties = $derived(depth === 0
    ? properties.filter(([, property]) => schemaUiAdvanced(property, root) || schemaUiSection(property, root) === 'advanced')
    : [])
  const basicProperties = $derived(advancedProperties.length > 0
    ? properties.filter(([, property]) => !schemaUiAdvanced(property, root) && schemaUiSection(property, root) !== 'advanced')
    : properties)
  const basicSections = $derived(schemaPropertySections(basicProperties, root))
  function fieldHint(property: unknown): string {
    const propertyRecord = resolveSchema(property, root)
    const parts: string[] = []
    const desc = schemaDescription(propertyRecord, root)
    const help = schemaUiHelp(propertyRecord, root)
    if (desc)
      parts.push(desc)
    if (help && help !== desc)
      parts.push(help)
    if (propertyRecord.default !== undefined)
      parts.push(m.schema_default({ value: JSON.stringify(propertyRecord.default) }))
    return parts.join(' · ')
  }
  const resolvedHint = $derived(fieldHint(resolved))

  function stringText(value: unknown): string {
    return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
  }

  function setField(key: string, next: unknown) {
    const record = cloneRecord(value)
    record[key] = next
    onchange(record)
  }

  function setArrayItem(index: number, next: unknown) {
    const list = Array.isArray(value) ? [...value] : []
    list[index] = next
    onchange(list)
  }

  function addArrayItem() {
    const list = Array.isArray(value) ? [...value] : []
    list.push(initSchemaDefaults(itemSchema, newSchemaArrayItem(itemSchema, root), root))
    onchange(list)
  }

  function removeArrayItem(index: number) {
    if (!Array.isArray(value))
      return
    onchange(value.filter((_, itemIndex) => itemIndex !== index))
  }

  function chooseBranch(token: string) {
    const index = Number(token)
    if (!Number.isInteger(index) || !branches[index])
      return
    branchIndex = index
    onchange(initSchemaDefaults(branches[index], value, root))
  }
</script>

{#if depth > 10}
  <JsonTextarea {value} rows={8} label={fieldLabel} {disabled} onchange={onchange} onvaliditychange={reportValidity} />
{:else if kind === 'object'}
  <fieldset class={depth > 0 ? 'min-w-0 space-y-4 rounded-xl border border-base-300 bg-base-200/20 p-4' : 'min-w-0 space-y-4'} data-testid="schema-object">
    {#if label}
      <legend class="px-1 text-sm font-semibold">{title}{#if fieldKey}<code class="ml-1.5 rounded bg-base-200 px-1.5 py-0.5 font-mono text-[11px] font-normal text-base-content/55">{fieldKey}</code>{/if}{#if required}<span class="ml-1 text-error">*</span>{/if}</legend>
    {/if}
    {#if description || uiHelp}<p class="text-xs leading-5 text-base-content/55">{description && uiHelp && uiHelp !== description ? `${description} · ${uiHelp}` : description || uiHelp}</p>{/if}
    {#if properties.length === 0}
      <JsonTextarea {value} rows={8} {disabled} validate={value => asRecord(value) !== null} onchange={onchange} onvaliditychange={reportValidity} />
    {:else}
      {#each basicSections as section (section.section)}
        <section class="min-w-0 space-y-3" data-schema-section={section.section || undefined} aria-label={section.title || undefined}>
          {#if section.title}<h3 class="text-sm font-semibold">{section.title}</h3>{/if}
          <FormLayout columns={2}>
            {#each section.properties as [key, property] (key)}
              <SchemaForm
                schema={property}
                root={root}
                value={currentRecord[key]}
                path={key}
                label={schemaTitle(property, key, root)}
                required={requiredNames.has(key)}
                disabled={disabled || schemaUiReadonly(property, root)}
                depth={depth + 1}
                {onvaliditychange}
                onchange={(next: unknown) => setField(key, next)}
              />
            {/each}
          </FormLayout>
        </section>
      {/each}
      {#if advancedProperties.length > 0}
        <details class="rounded-xl border border-base-300 p-4" data-testid="schema-advanced">
          <summary class="cursor-pointer text-sm font-semibold">{m.schema_advanced()}</summary>
          <div class="mt-4"><FormLayout columns={2}>
            {#each advancedProperties as [key, property] (key)}
              <SchemaForm
                schema={property}
                root={root}
                value={currentRecord[key]}
                path={key}
                label={schemaTitle(property, key, root)}
                required={requiredNames.has(key)}
                disabled={disabled || schemaUiReadonly(property, root)}
                depth={depth + 1}
                {onvaliditychange}
                onchange={(next: unknown) => setField(key, next)}
              />
            {/each}
          </FormLayout></div>
        </details>
      {/if}
    {/if}
  </fieldset>
{:else if kind === 'array'}
  <fieldset class="min-w-0 space-y-3 rounded-xl border border-base-300 bg-base-200/20 p-4" data-testid="schema-array">
    <legend class="px-1 text-sm font-semibold">{title}{#if fieldKey}<code class="ml-1.5 rounded bg-base-200 px-1.5 py-0.5 font-mono text-[11px] font-normal text-base-content/55">{fieldKey}</code>{/if}{#if required}<span class="ml-1 text-error">*</span>{/if}</legend>
    <div class="flex items-center justify-between gap-2">
      {#if description || uiHelp}<p class="text-xs leading-5 text-base-content/55">{description && uiHelp && uiHelp !== description ? `${description} · ${uiHelp}` : description || uiHelp}</p>{/if}
      <Button size="xs" variant="outline" {disabled} onclick={addArrayItem}>{m.schema_add_item()}</Button>
    </div>
    {#if !Array.isArray(value) || value.length === 0}
      <p class="text-xs text-base-content/45">{m.schema_empty_array()}</p>
    {:else}
      {#each value as item, index (index)}
        <div class="min-w-0 space-y-3 rounded-lg border border-base-300 bg-base-100 p-3">
          <div class="mb-2 flex items-center justify-between gap-2">
            <span class="text-xs text-base-content/50">{m.schema_item({ index: String(index + 1) })}</span>
            <Button size="xs" variant="ghost" class="text-error" {disabled} onclick={() => removeArrayItem(index)}>{m.remove()}</Button>
          </div>
          <SchemaForm
            schema={itemSchema}
            root={root}
            value={item}
            {disabled}
            depth={depth + 1}
            {onvaliditychange}
            onchange={(next: unknown) => setArrayItem(index, next)}
          />
        </div>
      {/each}
    {/if}
  </fieldset>
{:else if kind === 'enum'}
  <FormField label={fieldLabel} hint={resolvedHint} {required}>
    <Select
      value={value === undefined ? '' : enumValueToken(value)}
      options={options.map(option => ({ value: enumValueToken(option.value), label: option.label }))}
      placeholder={m.select_placeholder()}
      clearable={!required}
      {disabled}
      onchange={token => onchange(token ? enumValueFromToken(token) : undefined)}
    />
  </FormField>
{:else if kind === 'boolean'}
  <FormField label={fieldLabel} hint={resolvedHint}>
    <Switch checked={value === true} {disabled} onchange={checked => onchange(checked)} />
  </FormField>
{:else if kind === 'number' || kind === 'integer'}
  <FormField label={fieldLabel} hint={resolvedHint} {required}>
    <Input
      type="number"
      step={kind === 'integer' ? 1 : 0.01}
      value={schemaInputValue(value)}
      {disabled}
      onchange={event => onchange(parseNumberInput(event.currentTarget.value, kind === 'integer'))}
    />
  </FormField>
{:else if kind === 'string'}
  <FormField label={fieldLabel} hint={resolvedHint} {required}>
    <Input value={stringText(value)} {disabled} required={required} oninput={event => onchange(event.currentTarget.value)} />
  </FormField>
{:else if kind === 'oneOf'}
  <div class="min-w-0 space-y-3 rounded-xl border border-base-300 bg-base-200/20 p-4" data-testid="schema-one-of">
    <FormField label={fieldLabel} hint={resolvedHint}>
      <Select
        value={String(branchIndex)}
        options={branches.map((item, index) => ({ value: String(index), label: schemaTitle(item, m.schema_variant({ index: String(index + 1) }), root) }))}
        {disabled}
        onchange={chooseBranch}
      />
    </FormField>
    <SchemaForm
      schema={branch}
      root={root}
      value={value}
      {disabled}
      depth={depth + 1}
      {onvaliditychange}
      onchange={onchange}
    />
  </div>
{:else}
  <JsonTextarea {value} rows={8} label={fieldLabel || m.schema_value()} {disabled} onchange={onchange} onvaliditychange={reportValidity} />
{/if}
