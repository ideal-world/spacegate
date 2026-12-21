interface OverviewMetricCounts {
  gatewayCount: number
  routeCount: number
  pluginCount: number
  onlineCount: number
  instanceTotal: number
}

export function buildMiniOverviewMetrics(counts: OverviewMetricCounts) {
  return [
    { key: 'instances', labelKey: 'mini_instance_online', value: `${counts.onlineCount}/${counts.instanceTotal}`, page: 'instances' },
    { key: 'gateways', labelKey: 'mini_gateway_count', value: String(counts.gatewayCount), page: 'gateways' },
    { key: 'routes', labelKey: 'mini_route_count', value: String(counts.routeCount), page: 'routes' },
    { key: 'plugins', labelKey: 'mini_plugin_count', value: String(counts.pluginCount), page: 'plugins' },
  ] as const
}
