<script lang="ts">
  import type { SpacegateDiscoveryObservabilityOutput } from 'spacegate-admin-contract'
  import { Alert, FormField, FormLayout } from '@h-ai/ui/components/compounds/index'
  import { Button, Input } from '@h-ai/ui/components/primitives/index'
  import { managementApi } from '../../api/api-client.js'
  import * as m from '../../paraglide/messages.js'

  /** 配置键仅用于后端解析运行时名，不从编辑草稿或保存值推导 OTLP 状态。 */
  const { gatewayName }: { gatewayName: string | null } = $props()
  let nodes = $state<SpacegateDiscoveryObservabilityOutput['nodes']>([])
  let loading = $state(false)
  let failed = $state(false)
  let refresh = $state(0)

  $effect(() => {
    const name = gatewayName
    // 显式刷新重新查询；关闭或切换网关时取消旧请求，迟到响应不能覆盖当前结果。
    void refresh
    const controller = new AbortController()
    nodes = []
    failed = false
    loading = !!name
    if (name) {
      void managementApi.spacegate.discovery.observability({ name }, { signal: controller.signal }).then((result) => {
        if (controller.signal.aborted)
          return
        failed = !result.success
        nodes = result.success ? result.data.nodes : []
      }).catch(() => {
        if (!controller.signal.aborted)
          failed = true
      }).finally(() => {
        if (!controller.signal.aborted)
          loading = false
      })
    }
    return () => controller.abort()
  })

  function statusLabel(status: SpacegateDiscoveryObservabilityOutput['nodes'][number]['status']) {
    const labels = {
      available: m.gateway_otlp_available,
      unsupported: m.gateway_otlp_unsupported,
      unreachable: m.gateway_otlp_unreachable,
      invalid_response: m.gateway_otlp_invalid_response,
      gateway_not_loaded: m.gateway_otlp_not_loaded,
      uninitialized: m.gateway_otlp_uninitialized,
    }
    return labels[status]()
  }

  function onOff(value: boolean) {
    return value ? m.gateway_otlp_on() : m.gateway_otlp_off()
  }

  function exporter(active: boolean, enabled: boolean) {
    return active ? m.gateway_otlp_exporter_active() : enabled ? m.gateway_otlp_exporter_failed() : m.gateway_otlp_off()
  }

  // TODO(后台配置 OTLP): 后续接入进程全局配置的保存/分发与逐节点应用确认；
  // 必须先实现 Provider 重建和旧导出器刷新，不能重新启用 parameters.observability 编辑框冒充生效。
</script>

<section class="space-y-3" data-testid="gateway-observability" aria-busy={loading}>
  <div class="flex flex-wrap items-center justify-between gap-2">
    <h3 class="text-sm font-semibold">{m.gateway_observability()}</h3>
    <Button size="sm" variant="outline" disabled={!gatewayName || loading} loading={loading} onclick={() => { refresh++ }}>{m.gateway_otlp_refresh()}</Button>
  </div>
  <p class="text-xs leading-relaxed text-base-content/60">{m.gateway_otlp_hint()}</p>
  {#if !gatewayName}
    <Alert variant="info">{m.gateway_otlp_save_first()}</Alert>
  {:else if failed}
    <Alert variant="info" class="border-warning/40 bg-warning/10 text-base-content">{m.gateway_otlp_query_failed()}</Alert>
  {:else if !loading && nodes.length === 0}
    <Alert variant="info">{m.gateway_otlp_no_nodes()}</Alert>
  {/if}
  {#each nodes as node (`${node.instance}:${node.address}`)}
    <div class="min-w-0 space-y-3 rounded-lg border border-base-300 p-4" data-testid="gateway-otlp-node">
      <div class="break-all text-xs text-base-content/60">{node.instance} · {node.address}</div>
      {#if node.status === 'available' && node.snapshot}
        {@const snapshot = node.snapshot}
        {@const config = snapshot.config}
        {#if snapshot.initialization_failed}<Alert variant="info" class="border-warning/40 bg-warning/10 text-base-content">{m.gateway_otlp_init_failed()}</Alert>{/if}
        <FormLayout columns={2}>
          <FormField label={m.gateway_otlp_enabled()}><Input readonly value={onOff(config.enabled)} /></FormField>
          <FormField label={m.gateway_otlp_service()}><Input readonly value={config.service_name} /></FormField>
          <FormField label={m.gateway_otlp_endpoint()}><Input readonly value={config.otlp_endpoint} /></FormField>
          <FormField label={m.gateway_otlp_protocol()}><Input readonly value={config.protocol === 'grpc' ? 'gRPC' : 'HTTP / Protobuf'} /></FormField>
          <FormField label={m.gateway_otlp_traces()}><Input readonly value={exporter(snapshot.traces_active, config.enabled && config.traces.enabled)} /></FormField>
          <FormField label={m.gateway_otlp_sampling()}><Input readonly value={`${config.traces.sample_ratio * 100}%`} /></FormField>
          <FormField label={m.gateway_otlp_metrics()}><Input readonly value={exporter(snapshot.metrics_active, config.enabled && config.metrics.enabled)} /></FormField>
          <FormField label={m.gateway_otlp_interval()}><Input readonly value={String(config.metrics.export_interval_ms)} /></FormField>
          <FormField label={m.gateway_otlp_logs()}><Input readonly value={exporter(snapshot.logs_active, config.enabled && config.logs.enabled)} /></FormField>
          <FormField label={m.gateway_otlp_level()}><Input readonly value={config.logs.level} /></FormField>
        </FormLayout>
      {:else}
        <Alert variant="info" class="border-warning/40 bg-warning/10 text-base-content">{statusLabel(node.status)}</Alert>
      {/if}
    </div>
  {/each}
</section>
