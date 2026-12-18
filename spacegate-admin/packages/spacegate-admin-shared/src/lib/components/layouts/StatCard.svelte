<!--
  @component StatCard
  概览页指标卡：标签、图标、数值、补充说明与可选行动入口。

  数值节点单独接收 `valueTestId`，保证验收脚本对数值断言不会混入标签文案。

  @example
  ```svelte
  <StatCard label="网关" value={3} icon="icon-[tabler--network]" valueTestId="overview-gateways" />
  ```
-->
<script lang="ts">
  import type { Snippet } from 'svelte'

  interface Props {
    /** 指标名称。 */
    label: string
    /** 指标数值，已格式化好的字符串或数字。 */
    value: string | number
    /** 右上角图标类名（如 icon-[tabler--network]）。 */
    icon?: string
    /** 数值下方的补充说明，例如在线实例比例。 */
    hint?: string
    /** 数值节点的 data-testid。 */
    valueTestId?: string
    /** 数值下方的行动入口（跳转或刷新）。 */
    action?: Snippet
  }
  const { label, value, icon, hint, valueTestId, action }: Props = $props()
</script>

<div class="flex min-w-0 flex-col justify-between rounded-xl border border-base-300 bg-base-100 p-4 shadow-sm transition-colors hover:border-primary/30">
  <div class="flex items-center justify-between gap-2">
    <p class="truncate text-xs font-medium text-base-content/60">{label}</p>
    {#if icon}
      <span class="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary" aria-hidden="true"><span class="{icon} size-4"></span></span>
    {/if}
  </div>
  <div class="mt-3 flex items-end justify-between gap-2">
    <div class="min-w-0">
      <p class="break-words text-2xl font-semibold leading-none tracking-tight tabular-nums" data-testid={valueTestId}>{value}</p>
      {#if hint}<p class="mt-1.5 text-xs text-base-content/50">{hint}</p>{/if}
    </div>
    {#if action}<div class="-mb-0.5 -mr-1.5 shrink-0">{@render action()}</div>{/if}
  </div>
</div>
