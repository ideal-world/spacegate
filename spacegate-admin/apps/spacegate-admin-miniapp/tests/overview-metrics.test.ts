import { expect, it } from 'vitest'
import { buildMiniOverviewMetrics } from '../miniprogram/lib/overview-metrics'

it('matches the four legacy overview metrics to their management pages', () => {
  expect(buildMiniOverviewMetrics({ gatewayCount: 2, routeCount: 3, pluginCount: 4, onlineCount: 5, instanceTotal: 6 })).toEqual([
    { key: 'instances', labelKey: 'mini_instance_online', value: '5/6', page: 'instances' },
    { key: 'gateways', labelKey: 'mini_gateway_count', value: '2', page: 'gateways' },
    { key: 'routes', labelKey: 'mini_route_count', value: '3', page: 'routes' },
    { key: 'plugins', labelKey: 'mini_plugin_count', value: '4', page: 'plugins' },
  ])
})
