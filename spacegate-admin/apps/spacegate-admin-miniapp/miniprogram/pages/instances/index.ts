import { spacegate } from '../../lib/api'
import { gatewayAt, loadGatewaySelection } from '../../lib/gateways'
import { labelsFor, t } from '../../lib/i18n'
import { startMiniHealthPolling } from '../../lib/health-poll'
import { backToOverview, ensureSession, setPageTitle } from '../../lib/nav'
import { setCurrentGateway } from '../../lib/state'
import { confirmAction, datasetString, describeError, toastDone } from '../../lib/ui'

const PAGE_LABELS = [
  'mini_nav_instances',
  'mini_back',
  'mini_section_health',
  'mini_section_reload',
  'mini_label_instance',
  'mini_label_route',
  'mini_label_version',
  'mini_status_online',
  'mini_status_offline',
  'mini_status_unknown',
  'mini_button_reload_gateway',
  'mini_button_reload_global',
  'mini_button_reload_route',
  'mini_button_copy_instance_id',
  'mini_instance_id_copied',
  'mini_instance_copy_unavailable',
  'mini_button_refresh',
  'mini_empty',
  'mini_select_gateway',
  'mini_required',
  'mini_reload_route_hint',
] as const

interface InstanceRow {
  name: string
  online: boolean | null
  status: string
  statusClass: string
}

function instanceHealthRow(name: string, health?: Record<string, boolean>): InstanceRow {
  const online = health && Object.prototype.hasOwnProperty.call(health, name) ? health[name] : null
  return {
    name,
    online,
    status: online === true ? t('mini_status_online') : online === false ? t('mini_status_offline') : t('mini_status_unknown'),
    statusClass: online === true ? 'chip-ok' : online === false ? 'chip-bad' : 'chip-unknown',
  }
}

let stopHealthPolling: (() => void) | undefined
let healthRequestId = 0
let healthPageVisible = false

Page({
  data: {
    labels: labelsFor(PAGE_LABELS),
    instances: [] as InstanceRow[],
    gatewayNames: [] as string[],
    gatewayIndex: 0,
    gateway: '',
    routeName: '',
    version: 0,
    loading: false,
    reloading: '',
    error: '',
  },
  onShow() {
    if (!ensureSession())
      return
    setPageTitle(t('mini_nav_instances'))
    this.setData({ labels: labelsFor(PAGE_LABELS) })
    healthPageVisible = true
    stopHealthPolling?.()
    stopHealthPolling = startMiniHealthPolling(() => void this.refreshHealth())
    void this.load()
  },
  onHide() {
    healthPageVisible = false
    healthRequestId += 1
    stopHealthPolling?.()
    stopHealthPolling = undefined
  },
  async refreshHealth() {
    if (!healthPageVisible)
      return
    const requestId = ++healthRequestId
    try {
      const health = await spacegate.discovery.health()
      if (!healthPageVisible || requestId !== healthRequestId)
        return
      this.setData({ instances: this.data.instances.map(instance => instanceHealthRow(instance.name, health.health)) })
    }
    catch {
      if (healthPageVisible && requestId === healthRequestId)
        this.setData({ instances: this.data.instances.map(instance => instanceHealthRow(instance.name)) })
    }
  },
  async load() {
    this.setData({ loading: true, error: '' })
    try {
      const selection = await loadGatewaySelection()
      const [instancesResult, healthResult] = await Promise.allSettled([
        spacegate.discovery.instances(),
        spacegate.discovery.health(),
      ])
      if (instancesResult.status === 'rejected')
        throw instancesResult.reason
      const instances = instancesResult.value
      const health = healthResult.status === 'fulfilled' ? healthResult.value.health : undefined
      this.setData({
        gatewayNames: selection.names,
        gatewayIndex: Math.max(0, selection.names.indexOf(selection.current)),
        gateway: selection.current,
        version: instances.version,
        instances: instances.items.map(name => instanceHealthRow(name, health)),
      })
    }
    catch (error) {
      this.setData({ error: describeError(error) })
    }
    finally {
      this.setData({ loading: false })
    }
  },
  onGatewayChange(event: WxPickerEvent) {
    const index = Number(event.detail.value)
    const name = gatewayAt(this.data.gatewayNames, index)
    if (!name)
      return
    setCurrentGateway(name)
    this.setData({ gatewayIndex: index, gateway: name })
  },
  onRouteInput(event: WxInputEvent) {
    this.setData({ routeName: event.detail.value })
  },
  onCopyInstanceId(event: WxTapEvent) {
    const instance = datasetString(event, 'name')
    if (!instance) {
      this.setData({ error: this.data.labels.mini_required })
      return
    }
    if (!wx.setClipboardData) {
      this.setData({ error: this.data.labels.mini_instance_copy_unavailable })
      return
    }
    wx.setClipboardData({
      data: instance,
      success: () => wx.showToast?.({ title: this.data.labels.mini_instance_id_copied, icon: 'none' }),
      fail: error => this.setData({ error: describeError(error) }),
    })
  },
  async onReloadGateway(event: WxTapEvent) {
    const instance = datasetString(event, 'name')
    if (!instance || !this.data.gateway) {
      this.setData({ error: this.data.labels.mini_select_gateway })
      return
    }
    await this.reload('gateway', instance, () => spacegate.discovery.reloadGateway({ instance, gateway: this.data.gateway, version: this.data.version }))
  },
  async onReloadGlobal(event: WxTapEvent) {
    const instance = datasetString(event, 'name')
    if (!instance) {
      this.setData({ error: this.data.labels.mini_required })
      return
    }
    if (!await confirmAction(t('instance_reload_confirm_title'), t('instance_reload_global_confirm', { instance }), t('instance_reload_confirm_action')))
      return
    await this.reload('global', instance, () => spacegate.discovery.reloadGlobal({ instance, version: this.data.version }))
  },
  async onReloadRoute(event: WxTapEvent) {
    const instance = datasetString(event, 'name')
    const route = this.data.routeName.trim()
    if (!instance || !this.data.gateway || !route) {
      this.setData({ error: this.data.labels.mini_required })
      return
    }
    await this.reload('route', instance, () => spacegate.discovery.reloadRoute({ instance, gateway: this.data.gateway, route, version: this.data.version }))
  },
  async reload(kind: string, instance: string, action: () => Promise<{ version: number }>) {
    if (this.data.reloading)
      return
    this.setData({ reloading: `${kind}:${instance}`, error: '' })
    try {
      const result = await action()
      this.setData({ version: result.version })
      toastDone()
      await this.load()
    }
    catch (error) {
      const message = describeError(error)
      // 重载也是写操作，会推进版本；冲突后必须重新读取。
      await this.load()
      this.setData({ error: message })
    }
    finally {
      this.setData({ reloading: '' })
    }
  },
  onRefresh() {
    void this.load()
  },
  onBack() {
    backToOverview()
  },
})
