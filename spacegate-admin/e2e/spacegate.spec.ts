import type { APIRequestContext, Page } from '@playwright/test'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import process from 'node:process'
import { expect, test } from '@playwright/test'
import { stableWasmBindingId } from '../packages/spacegate-admin-shared/src/lib/spacegate/wasm-binding.js'

/**
 * SpaceGate 管理端浏览器验收：Web/App/Desktop 共用共享页面、contract 与 store。
 *
 * 服务进程连接 `e2e/mock-spacegate-upstream.mjs`，因此断言直接读取夹具状态，
 * 不写真实 Rust 配置文件，也不依赖外部 Kubernetes / AI Gateway。
 */
const mockBaseUrl = process.env.MOCK_UPSTREAM_BASE_URL
  || `http://127.0.0.1:${process.env.MOCK_UPSTREAM_PORT || '3998'}`
const adminPassword = process.env.E2E_ADMIN_PASSWORD || 'Scaffold-test-Admin123!'
const frontends = {
  web: process.env.HAI_E2E_WEB_URL || 'http://127.0.0.1:4173',
  app: process.env.HAI_E2E_APP_URL || 'http://127.0.0.1:5175',
  desktop: process.env.HAI_E2E_DESKTOP_URL || 'http://127.0.0.1:5176',
}

/** 夹具状态的可断言子集；未知字段保持宽松，避免测试绑定全部上游结构。 */
interface MockState {
  version: number
  versionedWriteAttempts: number
  gateways: Record<string, Record<string, unknown>>
  routes: Record<string, Record<string, Record<string, unknown>>>
  plugins: Array<Record<string, unknown>>
  instances: string[]
  health: Record<string, boolean>
  aiRules: Array<Record<string, unknown>>
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function gatewayOf(state: MockState, name: string): Record<string, unknown> {
  return record(state.gateways[name])
}

function listenerPortOf(state: MockState, name: string): unknown {
  const listeners = gatewayOf(state, name).listeners
  return Array.isArray(listeners) ? record(listeners[0]).port : undefined
}

function redisUrlOf(state: MockState, name: string): unknown {
  return record(gatewayOf(state, name).parameters).redis_url
}

function routeOf(state: MockState, gateway: string, route: string): Record<string, unknown> {
  return record(record(state.routes[gateway])[route])
}

function routePriorityOf(state: MockState, gateway: string, route: string): unknown {
  return routeOf(state, gateway, route).priority
}

function routePathOf(state: MockState, gateway: string, route: string): unknown {
  const rules = routeOf(state, gateway, route).rules
  const firstRule = Array.isArray(rules) ? record(rules[0]) : {}
  const matches = firstRule.matches
  const firstMatch = Array.isArray(matches) ? record(matches[0]) : {}
  return record(firstMatch.path).value
}

async function readState(request: APIRequestContext): Promise<MockState> {
  const response = await request.get(`${mockBaseUrl}/__state`)
  expect(response.ok()).toBe(true)
  return await response.json() as MockState
}

/** 解析 JSON 编辑器内容，修改后重新序列化；非对象直接失败，避免静默覆盖。 */
function editJson(text: string, mutate: (draft: Record<string, unknown>) => void): string {
  const parsed: unknown = JSON.parse(text)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error('JSON editor does not contain an object')
  const draft = parsed as Record<string, unknown>
  mutate(draft)
  return JSON.stringify(draft, null, 2)
}

async function submitLogin(page: Page, username: string, password: string) {
  await expect(page.getByTestId('login-form')).toBeVisible()
  await page.locator('#login-username').fill(username)
  await page.getByTestId('login-form').locator('input[type="password"]').fill(password)
  await page.getByTestId('login-form').getByRole('button', { name: /登录|Sign in|Login|Log in/i }).click()
}

/**
 * 登录并关闭首次引导提示；引导异步恢复，先等待它出现再决定是否关闭。
 * @param page - 目标前端页面
 * @param url - Web/App/Desktop 预览地址
 */
async function login(page: Page, url: string) {
  await page.goto(url)
  await submitLogin(page, 'admin', adminPassword)
  await expect(page.getByTestId('logout')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('overview-page')).toBeVisible()
  const later = page.getByTestId('guide-later')
  await later.waitFor({ state: 'visible', timeout: 2_000 }).catch(() => undefined)
  if (await later.isVisible())
    await later.click()
}

/** 打开唯一网关的编辑器；桌面表格与移动卡片都通过可见按钮点击。 */
async function openGatewayEditor(page: Page) {
  const edit = page.getByTestId('gateways-page').locator('button:visible').filter({ hasText: /编辑|Edit/ }).first()
  await edit.click()
  await expect(page.getByTestId('gateway-editor')).toBeVisible()
  // 高级 JSON 默认折叠；先展开，再等待真实网关名出现后填写，避免覆盖默认草稿。
  const advanced = page.getByTestId('gateway-editor').locator('details').first()
  if (await advanced.count() > 0 && !(await advanced.evaluate(element => (element as HTMLDetailsElement).open)))
    await advanced.locator('summary').first().click()
  await expect(page.getByTestId('gateway-json').locator('textarea')).toHaveValue(/"name":\s*"gateway-a"/)
}

/** 打开唯一路由的编辑器，并切到“高级 JSON”页签。 */
async function openRouteEditor(page: Page) {
  const edit = page.getByTestId('routes-page').locator('button:visible').filter({ hasText: /编辑|Edit/ }).first()
  await edit.click()
  await expect(page.getByTestId('route-editor')).toBeVisible()
  // 高级 JSON 与旧管理端一致放在独立页签；先切换再等待真实路由名。
  const jsonTab = page.getByTestId('route-editor').getByRole('tab').filter({ hasText: /高级 JSON|Advanced JSON/ })
  if (await jsonTab.isVisible().catch(() => false))
    await jsonTab.click()
  await expect(page.getByTestId('route-json').locator('textarea')).toHaveValue(/"route_name":\s*"route-a"/)
}

async function saveGateway(page: Page) {
  await page.getByTestId('gateway-save').click()
  await expect(page.getByTestId('gateway-editor')).not.toBeVisible()
}

async function saveRoute(page: Page) {
  await page.getByTestId('route-save').click()
  await expect(page.getByTestId('route-editor')).not.toBeVisible()
}

/** 通过旧版绑定步骤：选插件、复用指定实例并显式保存；Wasm 后续进入作用域绑定编辑器。 */
async function savePluginBindingSelection(page: Page, pluginName: RegExp, instanceName: RegExp, wasm = false) {
  const picker = page.getByTestId('plugin-picker')
  if (wasm)
    await picker.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  if (wasm) {
    const selector = picker.getByTestId('plugin-wasm-select')
    await selector.click()
    await page.getByRole('option').filter({ hasText: pluginName }).click()
  }
  else {
    await picker.getByTestId('plugin-type-select').click()
    await page.getByRole('option').filter({ hasText: pluginName }).click()
  }
  if (!wasm) {
    await picker.getByTestId('plugin-selection-mode-reference').click()
    const instanceSelector = picker.getByTestId('plugin-instance-select')
    await instanceSelector.click()
    await page.getByRole('option').filter({ hasText: instanceName }).first().click()
  }
  if (!wasm)
    await picker.getByTestId('plugin-picker-save').click()
}

test.beforeEach(async ({ request }) => {
  // 每个用例从相同版本与配置开始，避免 Web/App/Desktop 串行执行时互相污染。
  const response = await request.post(`${mockBaseUrl}/__reset`)
  expect(response.ok()).toBe(true)
})

test('spacegate web: overview counts and gateway/route writes reach the upstream fixture', async ({ page, request }) => {
  test.setTimeout(60_000)
  await login(page, frontends.web)

  await expect(page.getByTestId('overview-gateways')).toHaveText('1')
  await expect(page.getByTestId('overview-routes')).toHaveText('1')
  await expect(page.getByTestId('overview-plugins')).toHaveText('1')
  await expect(page.getByTestId('overview-health')).toHaveText('1/1')

  await page.getByTestId('nav-gateways').click()
  await expect(page.getByTestId('gateways-page')).toBeVisible()
  await openGatewayEditor(page)

  const gatewayJson = page.getByTestId('gateway-json').locator('textarea')
  await gatewayJson.fill(editJson(await gatewayJson.inputValue(), (draft) => {
    const listeners = Array.isArray(draft.listeners) ? draft.listeners : []
    const listener = record(listeners[0])
    listener.port = 18081
    listeners[0] = listener
    draft.listeners = listeners
    const parameters = record(draft.parameters)
    parameters.redis_url = 'redis://127.0.0.1:6391'
    draft.parameters = parameters
  }))
  const beforeGatewaySave = await readState(request)
  await saveGateway(page)
  await expect(page.getByTestId('notice')).toBeVisible()
  const gatewayTable = page.getByTestId('gateways-page').getByRole('table')
  await expect(gatewayTable.getByText('http:18081')).toBeVisible()
  await page.getByTestId('gateways-page').getByRole('button', { name: /刷新|Refresh/ }).click()
  await expect(gatewayTable.getByText('http:18081')).toBeVisible()

  const afterGatewaySave = await readState(request)
  expect(afterGatewaySave.version).toBe(beforeGatewaySave.version + 1)
  expect(listenerPortOf(afterGatewaySave, 'gateway-a')).toBe(18081)
  expect(redisUrlOf(afterGatewaySave, 'gateway-a')).toBe('redis://127.0.0.1:6391')

  await page.getByTestId('nav-routes').click()
  await expect(page.getByTestId('routes-page')).toBeVisible()
  await openRouteEditor(page)

  const routeJson = page.getByTestId('route-json').locator('textarea')
  await routeJson.fill(editJson(await routeJson.inputValue(), (draft) => {
    draft.priority = 7
    const rules = Array.isArray(draft.rules) ? draft.rules : []
    const rule = record(rules[0])
    const matches = Array.isArray(rule.matches) ? rule.matches : []
    const match = record(matches[0])
    match.path = { ...record(match.path), value: '/api/v2' }
    matches[0] = match
    rule.matches = matches
    rules[0] = rule
    draft.rules = rules
  }))
  const beforeRouteSave = await readState(request)
  await saveRoute(page)

  const afterRouteSave = await readState(request)
  expect(afterRouteSave.version).toBe(beforeRouteSave.version + 1)
  expect(routePriorityOf(afterRouteSave, 'gateway-a', 'route-a')).toBe(7)
  expect(routePathOf(afterRouteSave, 'gateway-a', 'route-a')).toBe('/api/v2')
})

test('desktop navigation can collapse while the mobile drawer keeps labels', async ({ page }) => {
  await login(page, frontends.web)
  const sidebar = page.getByTestId('app-sidebar')
  await expect(sidebar).toHaveClass(/lg:w-60/)
  const toggle = page.getByTestId('desktop-menu-toggle')
  await toggle.click()
  await expect(sidebar).toHaveClass(/lg:w-20/)
  await expect(page.getByTestId('nav-overview')).toHaveAttribute('aria-label', /Overview|概览/)
  await toggle.click()
  await expect(sidebar).toHaveClass(/lg:w-60/)

  await page.setViewportSize({ width: 390, height: 844 })
  await expect(toggle).toBeHidden()
  await page.getByTestId('mobile-menu').click()
  await expect(page.getByTestId('nav-overview')).toContainText(/Overview|概览/)
})

test('global gateway context can change, refresh, and open gateway management', async ({ page, request }) => {
  await login(page, frontends.web)
  const context = page.getByTestId('gateway-context-select')
  await expect(context).toContainText('gateway-a')

  const state = await readState(request)
  const created = await request.put(`${mockBaseUrl}/config/item/gateway-b/gateway`, {
    headers: { 'x-client-version': String(state.version) },
    data: { name: 'gateway-b', listeners: [{ name: 'http', port: 9080, protocol: { type: 'http' } }], plugins: [] },
  })
  expect(created.ok()).toBe(true)
  await page.getByTestId('gateway-context-refresh').click()
  await context.getByRole('combobox').click()
  await page.getByRole('option', { name: 'gateway-b' }).click()
  await expect(context).toContainText('gateway-b')

  await page.getByTestId('gateway-context-manage').click()
  await expect(page.getByTestId('gateways-page')).toBeVisible()
})

test('gateway Redis pool settings appear after entering a Redis URL and are saved', async ({ page, request }) => {
  test.setTimeout(60_000)
  await login(page, frontends.web)
  await page.getByTestId('nav-gateways').click()
  await expect(page.getByTestId('gateways-page')).toBeVisible()
  await openGatewayEditor(page)

  const redisUrl = page.getByLabel(/Redis URL|Redis 地址/)
  const poolMaxSize = page.getByLabel(/Redis pool max size|连接池最大连接数/)
  await redisUrl.fill('')
  await expect(poolMaxSize).toHaveCount(0)

  await redisUrl.fill('redis://127.0.0.1:6392')
  await expect(poolMaxSize).toBeVisible()
  await poolMaxSize.fill('48')
  await saveGateway(page)

  const state = await readState(request)
  expect(record(gatewayOf(state, 'gateway-a').parameters)).toMatchObject({
    redis_url: 'redis://127.0.0.1:6392',
    redis_pool_max_size: 48,
  })
})

test('gateway operational parameters save through the editor', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-gateways').click()
  await openGatewayEditor(page)
  const editor = page.getByTestId('gateway-editor')
  await editor.getByLabel(/日志级别|Log level/).click()
  await page.getByRole('option', { name: 'debug', exact: true }).click()
  await editor.getByLabel(/语言|Language/).click()
  await page.getByRole('option', { name: 'en', exact: true }).click()
  await editor.getByTestId('gateway-x-request-id').locator('input').uncheck()
  await editor.getByTestId('gateway-ignore-tls').locator('input').check()
  await editor.getByTestId('gateway-redis-wait-timeout').locator('input').fill('2100')
  await editor.getByTestId('gateway-redis-create-timeout').locator('input').fill('3200')
  await editor.getByTestId('gateway-redis-recycle-timeout').locator('input').fill('4300')
  await saveGateway(page)
  expect(record(gatewayOf(await readState(request), 'gateway-a').parameters)).toMatchObject({
    log_level: 'debug',
    lang: 'en',
    enable_x_request_id: false,
    ignore_tls_verification: true,
    redis_pool_wait_timeout_ms: 2100,
    redis_pool_create_timeout_ms: 3200,
    redis_pool_recycle_timeout_ms: 4300,
  })
})

test('gateway effective OTLP is read-only, per node, and never uses saved JSON', async ({ page, request }, testInfo) => {
  const snapshot = { config: { enabled: true, service_name: 'effective-runtime-a', otlp_endpoint: 'http://collector-runtime:4317', protocol: 'grpc', traces: { enabled: true, sample_ratio: 0.25 }, metrics: { enabled: true, export_interval_ms: 30000 }, logs: { enabled: true, level: 'info' } }, traces_active: true, metrics_active: true, logs_active: true, initialization_failed: false }
  const first = { instance: 'pod-a', address: 'http://10.0.0.8:9876', status: 'available', snapshot }
  const second = { instance: 'pod-b', address: 'http://10.0.0.9:9876', status: 'unsupported', snapshot: null }
  expect((await request.post(`${mockBaseUrl}/__otlp-nodes`, { data: [first, second] })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-gateways').click()
  await openGatewayEditor(page)
  const panel = page.getByTestId('gateway-observability')
  await expect(panel.getByTestId('gateway-otlp-node')).toHaveCount(2)
  await expect(panel.getByLabel(/服务名称|Service name/)).toHaveValue('effective-runtime-a')
  await expect(panel.getByLabel(/Collector/)).toHaveValue('http://collector-runtime:4317')
  await expect(panel.getByLabel(/链路采样率|Trace sampling ratio/)).toHaveValue('25%')
  const inputs = panel.locator('input')
  expect(await inputs.count()).toBe(10)
  for (const input of await inputs.all())
    await expect(input).toHaveAttribute('readonly', '')
  await expect(panel.locator('textarea')).toHaveCount(0)
  await expect(panel.getByText(/该节点尚不支持|This node does not support/)).toBeVisible()
  // 可观测性查询及刷新不得更改任何保存配置或版本。
  const before = await readState(request)
  await panel.getByRole('button').click()
  await expect(panel.getByLabel(/服务名称|Service name/)).toHaveValue('effective-runtime-a')
  expect((await readState(request)).version).toBe(before.version)
  expect(gatewayOf(await readState(request), 'gateway-a')).toEqual(gatewayOf(before, 'gateway-a'))
  await panel.screenshot({ path: testInfo.outputPath('otlp-readonly-desktop.png') })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(panel.getByLabel(/服务名称|Service name/)).toHaveValue('effective-runtime-a')
  const fits = await panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1)
  expect(fits).toBe(true)
  await panel.screenshot({ path: testInfo.outputPath('otlp-readonly-mobile.png') })
  expect((await request.post(`${mockBaseUrl}/__otlp-nodes`, { data: [{ ...first, status: 'unreachable', snapshot: null }] })).ok()).toBe(true)
  await panel.getByRole('button').click()
  await expect(panel.getByText(/无法连接此节点|Cannot reach this node/)).toBeVisible()
  await expect(panel.locator('input')).toHaveCount(0)
})

test('gateway editor preserves multiple listeners on save', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-gateways').click()
  await openGatewayEditor(page)
  const editor = page.getByTestId('gateway-editor')
  await editor.getByTestId('add-gateway-listener').click()
  await editor.getByTestId('gateway-listener-name-1').locator('input').fill('metrics')
  await editor.getByTestId('gateway-listener-port-1').locator('input').fill('9090')
  await saveGateway(page)
  expect(gatewayOf(await readState(request), 'gateway-a').listeners).toMatchObject([
    { name: 'http', port: 8080 },
    { name: 'metrics', port: 9090, protocol: { type: 'http' } },
  ])
  await openGatewayEditor(page)
  await page.getByTestId('gateway-editor').getByTestId('remove-gateway-listener-1').click()
  await saveGateway(page)
  expect(gatewayOf(await readState(request), 'gateway-a').listeners).toMatchObject([{ name: 'http', port: 8080 }])
})

test('gateway listeners keep independent HTTP and HTTPS TLS settings', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-gateways').click()
  await openGatewayEditor(page)
  const editor = page.getByTestId('gateway-editor')
  await editor.getByTestId('add-gateway-listener').click()
  const httpsListener = editor.getByTestId('gateway-listener-1')
  await expect(editor.getByTestId('gateway-listener-name-1').locator('input')).toHaveValue('new listener')
  await editor.getByTestId('gateway-listener-name-1').locator('input').fill('secure-api')
  await editor.getByTestId('gateway-listener-port-1').locator('input').fill('9443')
  await httpsListener.getByLabel('协议').click()
  await page.getByRole('option', { name: 'HTTPS' }).click()
  await httpsListener.getByLabel('证书').fill('second-listener-cert')
  await httpsListener.getByLabel('私钥').fill('second-listener-key')
  await httpsListener.getByLabel('模式').click()
  await page.getByRole('option', { name: 'Passthrough' }).click()
  await httpsListener.getByLabel('启用 HTTP/2').check()
  await saveGateway(page)

  const listeners = gatewayOf(await readState(request), 'gateway-a').listeners as unknown[]
  expect(listeners).toHaveLength(2)
  expect(record(record(listeners[0]).protocol)).toMatchObject({ type: 'http' })
  expect(record(listeners[1])).toMatchObject({
    name: 'secure-api',
    port: 9443,
    protocol: { type: 'https', tls: { mode: 'Passthrough', cert: 'second-listener-cert', key: 'second-listener-key', http2: true } },
  })
})

test('gateway HTTPS listener saves TLS mode, certificate, key, and HTTP/2 through the form', async ({ page, request }) => {
  test.setTimeout(60_000)
  await login(page, frontends.web)
  await page.getByTestId('nav-gateways').click()
  await expect(page.getByTestId('gateways-page')).toBeVisible()
  await openGatewayEditor(page)

  const protocol = page.getByLabel('协议')
  await protocol.click()
  await page.getByRole('option', { name: 'HTTPS' }).click()
  await page.getByLabel('证书').fill('test-certificate')
  await page.getByLabel('私钥').fill('test-private-key')
  const tlsMode = page.getByLabel('模式')
  await tlsMode.click()
  await page.getByRole('option', { name: 'Passthrough' }).click()
  await page.getByLabel('启用 HTTP/2').check()
  await saveGateway(page)

  const listeners = gatewayOf(await readState(request), 'gateway-a').listeners as unknown[]
  expect(record(record(listeners[0]).protocol)).toEqual({
    type: 'https',
    tls: { mode: 'Passthrough', key: 'test-private-key', cert: 'test-certificate', http2: true },
  })
})

test('gateway JSON import and export preserve the edit name and round-trip config', async ({ page, request }) => {
  test.setTimeout(60_000)
  await login(page, frontends.web)
  await page.getByTestId('nav-gateways').click()
  await expect(page.getByTestId('gateways-page')).toBeVisible()
  await openGatewayEditor(page)
  await expect(page.getByTestId('gateway-name').locator('input')).toHaveAttribute('readonly', '')

  const json = page.getByTestId('gateway-json').locator('textarea')
  const originalJson = await json.inputValue()
  await page.getByTestId('gateway-import-file').setInputFiles({
    name: 'invalid-gateway.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{ invalid json'),
  })
  await expect(json).toHaveValue(originalJson)
  await page.getByTestId('gateway-import-file').setInputFiles({
    name: 'invalid-gateway-structure.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ name: 'gateway-a', listeners: [{ port: 'not-a-number' }] })),
  })
  await expect(json).toHaveValue(originalJson)

  await page.getByTestId('gateway-import-file').setInputFiles({
    name: 'imported-gateway.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({
      name: 'renamed-by-import',
      listeners: [{ name: 'imported-listener', ip: '127.0.0.1', port: 18088, protocol: { type: 'http' }, hostname: null }],
      parameters: {
        redis_url: null,
        redis_pool_max_size: null,
        log_level: 'debug',
        extra_runtime_field: true,
        observability: {
          enabled: true,
          service_name: 'gateway-a-e2e',
          otlp_endpoint: 'http://otel-fixture:4317',
          protocol: 'grpc',
          traces: { enabled: true, sample_ratio: 0.25 },
          metrics: { enabled: true, export_interval_ms: 30000 },
          logs: { enabled: false, level: 'warn' },
        },
      },
      plugins: [],
    })),
  })
  await expect(page.getByLabel(/网关名称/)).toHaveValue('gateway-a')
  await expect(json).toHaveValue(/"name":\s*"gateway-a"/)
  await expect(json).toHaveValue(/"extra_runtime_field":\s*true/)
  await expect(json).toHaveValue(/"service_name":\s*"gateway-a-e2e"/)

  let exportWarningMessage = ''
  page.once('dialog', async (dialog) => {
    exportWarningMessage = dialog.message()
    await dialog.accept()
  })
  const downloadPromise = page.waitForEvent('download')
  await page.getByTestId('gateway-export-file').click()
  expect(exportWarningMessage).toMatch(/敏感|密钥|凭据|访问令牌|credentials|tokens|sensitive/i)
  const download = await downloadPromise
  expect(download.suggestedFilename()).toBe('gateway-a.json')

  await saveGateway(page)
  const state = await readState(request)
  expect(gatewayOf(state, 'gateway-a')).toMatchObject({
    name: 'gateway-a',
    listeners: [{ name: 'imported-listener', port: 18088 }],
    parameters: {
      log_level: 'debug',
      extra_runtime_field: true,
      observability: {
        enabled: true,
        service_name: 'gateway-a-e2e',
        otlp_endpoint: 'http://otel-fixture:4317',
        traces: { enabled: true, sample_ratio: 0.25 },
        metrics: { enabled: true, export_interval_ms: 30000 },
        logs: { enabled: false, level: 'warn' },
      },
    },
  })
})

test('gateway plugin bindings can select an instance, set priority, and save', async ({ page, request }) => {
  test.setTimeout(60_000)
  await login(page, frontends.web)
  await page.setViewportSize({ width: 1920, height: 1080 })
  await page.getByTestId('nav-gateways').click()
  await expect(page.getByTestId('gateways-page')).toBeVisible()
  await openGatewayEditor(page)

  const bindings = page.getByTestId('gateway-editor').getByTestId('plugin-bindings')
  await bindings.getByTestId('plugin-bind').click()
  const pickerLayer = page.getByTestId('plugin-picker')
  await expect(pickerLayer.getByTestId('plugin-selection-mode-reference')).not.toBeVisible()
  await expect(pickerLayer.getByTestId('plugin-type-select')).toBeVisible()
  await expect(pickerLayer.getByTestId('plugin-picker-save')).toBeInViewport()
  await pickerLayer.getByTestId('plugin-type-select').click()
  await page.getByRole('option').filter({ hasText: /Basic auth/ }).click()
  await pickerLayer.getByTestId('plugin-priority').locator('input').fill('17')
  await pickerLayer.getByTestId('plugin-picker-save').click()
  await saveGateway(page)

  expect(gatewayOf(await readState(request), 'gateway-a').plugins).toEqual([
    { code: 'basic', kind: 'named', name: 'basic-a', priority: 17 },
  ])
})

test('gateway delete confirmation reports the route impact and cancellation preserves resources', async ({ page, request }) => {
  test.setTimeout(60_000)
  await login(page, frontends.web)
  await page.getByTestId('nav-gateways').click()
  await expect(page.getByTestId('gateways-page')).toBeVisible()
  await openGatewayEditor(page)

  await page.getByTestId('gateway-editor').getByRole('button', { name: '删除' }).click()
  await expect(page.getByText(/当前网关有 1 条路由/)).toBeVisible()
  await page.getByTestId('gateway-delete-cancel').click()
  await expect(page.getByTestId('gateway-editor')).toBeVisible()

  const state = await readState(request)
  expect(gatewayOf(state, 'gateway-a').name).toBe('gateway-a')
  expect(routeOf(state, 'gateway-a', 'route-a').route_name).toBe('route-a')
})

test('spacegate web: version conflict requires explicit reload and never retries automatically', async ({ page, request }) => {
  test.setTimeout(60_000)
  await login(page, frontends.web)
  await page.getByTestId('nav-gateways').click()
  await expect(page.getByTestId('gateways-page')).toBeVisible()

  // 先完成一次正常写入，获得编辑器的最新读版本。
  await openGatewayEditor(page)
  const gatewayJson = page.getByTestId('gateway-json').locator('textarea')
  await gatewayJson.fill(editJson(await gatewayJson.inputValue(), (draft) => {
    const listeners = Array.isArray(draft.listeners) ? draft.listeners : []
    const listener = record(listeners[0])
    listener.port = 18091
    listeners[0] = listener
    draft.listeners = listeners
  }))
  await saveGateway(page)
  const saved = await readState(request)
  expect(listenerPortOf(saved, 'gateway-a')).toBe(18091)

  // 打开编辑器建立读版本快照，再推进服务端版本，模拟其他管理员已提交配置。
  await openGatewayEditor(page)
  await gatewayJson.fill(editJson(await gatewayJson.inputValue(), (draft) => {
    const listeners = Array.isArray(draft.listeners) ? draft.listeners : []
    const listener = record(listeners[0])
    listener.port = 18092
    listeners[0] = listener
    draft.listeners = listeners
  }))
  const bump = await request.post(`${mockBaseUrl}/__bump`)
  expect(bump.ok()).toBe(true)
  const bumped = await readState(request)
  expect(bumped.version).toBe(saved.version + 1)

  // 过期版本保存：显示冲突横幅，草稿保留，上游不被覆盖。
  const attemptsBeforeConflict = bumped.versionedWriteAttempts
  await page.getByTestId('gateway-save').click()
  const editor = page.getByTestId('gateway-editor')
  await expect(editor.getByTestId('version-conflict')).toBeVisible()
  await expect(editor).toBeVisible()

  const conflicted = await readState(request)
  expect(conflicted.version).toBe(bumped.version)
  expect(conflicted.versionedWriteAttempts).toBe(attemptsBeforeConflict + 1)
  expect(listenerPortOf(conflicted, 'gateway-a')).toBe(18091)

  // 给潜在的自动重试留出时间：版本、写次数和配置都必须保持不变。
  await page.waitForTimeout(600)
  const stillConflicted = await readState(request)
  expect(stillConflicted.version).toBe(bumped.version)
  expect(stillConflicted.versionedWriteAttempts).toBe(attemptsBeforeConflict + 1)
  expect(listenerPortOf(stillConflicted, 'gateway-a')).toBe(18091)

  // 关闭错误说明后再次保存仍应可见地提示冲突，而不是无反应或自动重试。
  await editor.getByTestId('gateway-error-edit').click()
  await page.getByTestId('gateway-save').click()
  await expect(editor.getByTestId('gateway-error-dialog')).toBeVisible()
  expect((await readState(request)).versionedWriteAttempts).toBe(attemptsBeforeConflict + 1)

  // 显式刷新关闭过期编辑器并重新读取版本。
  await editor.getByTestId('version-conflict-reload').click()
  await expect(editor.getByTestId('version-conflict-confirm')).toBeVisible()
  await editor.getByTestId('version-conflict-cancel').click()
  await expect(editor).toBeVisible()
  expect(record((record(JSON.parse(await gatewayJson.inputValue())).listeners as unknown[])[0]).port).toBe(18092)
  await editor.getByTestId('version-conflict-reload').click()
  await editor.getByTestId('version-conflict-confirm').click()
  await expect(page.getByTestId('gateway-editor')).not.toBeVisible()

  await openGatewayEditor(page)
  await gatewayJson.fill(editJson(await gatewayJson.inputValue(), (draft) => {
    const listeners = Array.isArray(draft.listeners) ? draft.listeners : []
    const listener = record(listeners[0])
    listener.port = 18093
    listeners[0] = listener
    draft.listeners = listeners
  }))
  await saveGateway(page)

  const recovered = await readState(request)
  expect(recovered.version).toBe(bumped.version + 1)
  expect(listenerPortOf(recovered, 'gateway-a')).toBe(18093)
})

for (const frontend of [
  { target: 'app', url: frontends.app, viewport: { width: 390, height: 844 }, port: 18101 },
  { target: 'desktop', url: frontends.desktop, viewport: { width: 1440, height: 960 }, port: 18111 },
] as const) {
  test(`spacegate ${frontend.target}: preview logs in, shows overview and writes a gateway upstream`, async ({ browser, request }) => {
    test.setTimeout(60_000)
    const page = await browser.newPage({ viewport: frontend.viewport })
    const pageErrors: string[] = []
    page.on('pageerror', error => pageErrors.push(error.message))
    try {
      await page.goto(frontend.url)
      await submitLogin(page, 'admin', adminPassword)
      await expect(page.getByTestId('logout')).toBeVisible()
      await expect(page.getByTestId('overview-page')).toBeVisible()
      await expect(page.getByTestId('overview-gateways')).toHaveText('1')
      await expect(page.getByTestId('overview-health')).toHaveText('1/1')
      const later = page.getByTestId('guide-later')
      await later.waitFor({ state: 'visible', timeout: 2_000 }).catch(() => undefined)
      if (await later.isVisible())
        await later.click()

      if (frontend.target === 'app') {
        await page.getByTestId('mobile-menu').click()
      }
      await page.getByTestId('nav-gateways').click()
      await expect(page.getByTestId('gateways-page')).toBeVisible()

      await openGatewayEditor(page)
      const gatewayJson = page.getByTestId('gateway-json').locator('textarea')
      await gatewayJson.fill(editJson(await gatewayJson.inputValue(), (draft) => {
        const listeners = Array.isArray(draft.listeners) ? draft.listeners : []
        const listener = record(listeners[0])
        listener.port = frontend.port
        listeners[0] = listener
        draft.listeners = listeners
      }))
      await saveGateway(page)

      const state = await readState(request)
      expect(listenerPortOf(state, 'gateway-a')).toBe(frontend.port)
      expect(pageErrors).toEqual([])
    }
    finally {
      await page.close()
    }
  })
}

test('spacegate non-admin: only personal settings are visible and management hash routes fall back', async ({ page, browser }) => {
  test.setTimeout(90_000)
  const username = `spacegate-member-${randomUUID().replaceAll('-', '').slice(0, 10)}`
  const password = 'Member-test-Pass123!'

  await login(page, frontends.web)
  await page.getByTestId('nav-users').click()
  await expect(page.getByTestId('users-page')).toBeVisible()
  await page.getByTestId('create-user').click()
  await page.getByTestId('user-username').locator('input').fill(username)
  await page.getByTestId('user-display-name').locator('input').fill('SpaceGate member')
  await page.getByTestId('user-email').locator('input').fill(`${username}@example.com`)
  await page.getByTestId('user-password').locator('input').fill(password)
  await page.getByTestId('user-save').click()
  await expect(page.getByTestId('user-editor')).not.toBeVisible()

  const userContext = await browser.newContext()
  const userPage = await userContext.newPage()
  try {
    await userPage.goto(frontends.web)
    await submitLogin(userPage, username, password)
    await expect(userPage.getByTestId('logout')).toBeVisible()
    await expect(userPage.getByTestId('settings-page')).toBeVisible()

    for (const pageId of ['overview', 'gateways', 'routes', 'plugins', 'ai-queue', 'instances', 'users', 'roles', 'audit'])
      await expect(userPage.getByTestId(`nav-${pageId}`)).toHaveCount(0)
    await expect(userPage.getByTestId('nav-settings')).toBeVisible()
    await expect(userPage.getByTestId('profile-form')).toBeVisible()

    // 直接访问管理 hash 只能回落到个人设置，服务端权限仍是最终边界。
    await userPage.goto(`${frontends.web}/#/gateways`)
    await expect(userPage.getByTestId('settings-page')).toBeVisible()
    await expect(userPage).toHaveURL(/#\/settings$/)
  }
  finally {
    await userContext.close()
  }

  // 清理测试账号，避免影响后续用户列表断言。
  await page.getByTestId('users-search').locator('input').fill(username)
  await page.getByTestId('users-page').getByRole('button', { name: /查询|Search/ }).click()
  const row = page.getByRole('row').filter({ hasText: username })
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: /删除|Delete/, exact: true }).click()
  await page.getByTestId('confirm-delete-user').click()
  await expect(page.getByRole('row').filter({ hasText: username })).toHaveCount(0)
})

test('route editor saves rule and backend plugin bindings independently', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.setViewportSize({ width: 1920, height: 1080 })
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  const routeDialog = page.getByRole('dialog', { name: /编辑路由|Edit route/ })
  await expect(routeDialog).toBeVisible()
  const bounds = await routeDialog.boundingBox()
  expect(bounds).not.toBeNull()
  expect(Math.abs(bounds!.x + bounds!.width / 2 - 960)).toBeLessThan(3)
  expect(bounds!.width).toBeLessThan(1920 - 32)
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await expect(editor.getByTestId('rule-plugin-bindings-0')).toBeVisible()
  const ruleBindings = editor.getByTestId('rule-plugin-bindings-0')
  await ruleBindings.getByTestId('plugin-bind').click()
  await savePluginBindingSelection(page, /Basic auth/, /Basic auth/)
  await expect(ruleBindings.getByText('Basic auth')).toBeVisible()
  await editor.getByRole('tab').filter({ hasText: /目标后端|Backend/ }).click()
  const backendBindings = editor.getByTestId('backend-plugin-bindings-0-0')
  await backendBindings.getByTestId('plugin-bind').click()
  await savePluginBindingSelection(page, /Basic auth/, /Basic auth/)
  await expect(backendBindings.getByText('Basic auth')).toBeVisible()
  await saveRoute(page)
  const route = routeOf(await readState(request), 'gateway-a', 'route-a')
  const rule = record((route.rules as unknown[])[0])
  const backend = record((rule.backends as unknown[])[0])
  expect(route.plugins).toEqual([])
  expect(rule.plugins).toEqual([{ code: 'basic', kind: 'named', name: 'basic-a', priority: 0 }])
  expect(backend.plugins).toEqual([{ code: 'basic', kind: 'named', name: 'basic-a', priority: 0 }])
})

test('copying a route opens a new draft and preserves the original configuration', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await page.locator('[data-testid="route-copy-route-a"]:visible').click()
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /高级 JSON|Advanced JSON/ }).click()
  const json = editor.getByTestId('route-json').locator('textarea')
  await expect(json).toHaveValue(/"route_name":\s*"route-a-copy"/)
  await saveRoute(page)
  const state = await readState(request)
  expect(routeOf(state, 'gateway-a', 'route-a-copy')).toEqual({ ...routeOf(state, 'gateway-a', 'route-a'), route_name: 'route-a-copy' })
})

test('creating a plugin inside a route editor can be followed by saving the route', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bind').click()
  const pickerLayer = page.getByTestId('plugin-picker')
  await pickerLayer.getByTestId('plugin-type-select').click()
  await page.getByRole('option').filter({ hasText: /Basic auth/ }).click()
  await pickerLayer.getByTestId('plugin-selection-mode-create').click()
  await pickerLayer.getByTestId('plugin-priority').locator('input').fill('23')
  await expect(pickerLayer.getByTestId('plugin-editor')).toBeVisible()
  await expect(pickerLayer.getByTestId('plugin-save')).toBeInViewport()
  await pickerLayer.getByTestId('plugin-save').click()
  await expect(page.getByTestId('plugin-editor')).not.toBeVisible()
  await expect(editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bindings')).toContainText('basic-instance')
  await saveRoute(page)
  const state = await readState(request)
  expect(routeOf(state, 'gateway-a', 'route-a').plugins).toEqual([{ code: 'basic', kind: 'named', name: 'basic-instance', priority: 23 }])
  expect(state.plugins.some(item => item.name === 'basic-instance')).toBe(true)
})

test('creating a different plugin preserves existing binding references and scopes feedback to the dialog', async ({ page, request }) => {
  let state = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=other-native&kind=named&name=other-instance`, {
    headers: { 'x-client-version': String(state.version) },
    data: {},
  })).ok()).toBe(true)
  state = await readState(request)
  const existing = { code: 'other-native', kind: 'named', name: 'other-instance', priority: 0 }
  expect((await request.put(`${mockBaseUrl}/config/item/gateway-a/route/item/route-a`, {
    headers: { 'x-client-version': String(state.version) },
    data: { ...routeOf(state, 'gateway-a', 'route-a'), plugins: [existing] },
  })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  const bindings = editor.getByTestId('route-plugin-bindings')
  await bindings.getByTestId('plugin-bind').click()
  const picker = page.getByTestId('plugin-picker')
  await picker.getByTestId('plugin-type-select').click()
  await page.getByRole('option').filter({ hasText: /Basic auth/ }).click()
  await picker.getByTestId('plugin-selection-mode-create').click()
  await picker.getByTestId('plugin-save').click()
  await expect(picker).not.toBeVisible()
  await expect(bindings.getByTestId('plugin-binding-missing')).toHaveCount(0)
  await expect(bindings).toContainText('other-instance')
  await expect(bindings).toContainText('basic-instance')
  await expect(page.getByTestId('error')).not.toBeVisible()
  await expect(page.getByTestId('notice')).not.toBeVisible()
  await saveRoute(page)
  expect(routeOf(await readState(request), 'gateway-a', 'route-a').plugins).toEqual([existing, { code: 'basic', kind: 'named', name: 'basic-instance', priority: 0 }])
})

test('plugin binding keeps creation in one dialog and confirms discarding an edited draft', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bind').click()
  const picker = page.getByTestId('plugin-picker')
  await picker.getByTestId('plugin-type-select').click()
  await page.getByRole('option').filter({ hasText: /Basic auth/ }).click()
  await picker.getByTestId('plugin-selection-mode-create').click()
  await picker.getByLabel(/展示名称|Display name/).fill('unsaved-binding')
  await picker.getByTestId('plugin-priority').locator('input').fill('2147483648')
  await expect(picker.getByTestId('plugin-save')).toBeDisabled()
  await picker.getByTestId('plugin-priority').locator('input').fill('0')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(picker.getByTestId('plugin-save')).toBeInViewport()
  await page.screenshot({ path: 'test-results/plugin-binding-mobile.png' })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.screenshot({ path: 'test-results/plugin-binding-desktop.png' })
  await picker.getByRole('button', { name: /关闭|Close/, exact: true }).click()
  await expect(picker.getByTestId('plugin-discard-confirm')).toBeVisible()
  await picker.getByTestId('plugin-discard-cancel').click()
  await expect(picker.getByLabel(/展示名称|Display name/)).toHaveValue('unsaved-binding')
  await picker.getByRole('button', { name: /关闭|Close/, exact: true }).click()
  await picker.getByTestId('plugin-discard-apply').click()
  await expect(picker).not.toBeVisible()
  expect((await readState(request)).plugins.some(item => item.display_name === 'unsaved-binding')).toBe(false)
})

test('plugin binding opens before its options and waits for an explicit plugin choice', async ({ page }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bind').click()
  const picker = page.getByTestId('plugin-picker')
  await expect(picker).toBeVisible()
  const selector = picker.getByTestId('plugin-type-select').getByRole('combobox')
  await expect(selector).toHaveAttribute('aria-expanded', 'false')
  await expect(selector).toHaveValue('')
  await expect(page.getByRole('listbox')).not.toBeVisible()
  await picker.getByTestId('plugin-type-select').click()
  await expect(selector).toHaveAttribute('aria-expanded', 'true')
  await page.getByRole('option').filter({ hasText: /Basic auth/ }).click()
  await expect(selector).toHaveValue(/Basic auth/)
})

for (const [scenario, width] of [['input-cancel', 1440], ['array-close', 1440], ['input-cancel', 390], ['array-close', 390]] as const) {
  test(`Schema plugin draft can be discarded without clearing fields: ${scenario} at ${width}`, async ({ page, request }) => {
    const properties: Record<string, unknown> = {}
    for (let index = 0; index < 12; index++)
      properties[`field${index}`] = { type: 'string', title: `Field ${index}` }
    properties.entries = { type: 'array', title: 'Entries', items: { type: 'string' } }
    expect((await request.post(`${mockBaseUrl}/__plugin-schema?code=basic`, { data: { type: 'object', properties } })).ok()).toBe(true)
    await login(page, frontends.web)
    await page.getByTestId('nav-routes').click()
    await openRouteEditor(page)
    const editor = page.getByTestId('route-editor')
    await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
    await editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bind').click()
    await page.setViewportSize({ width, height: 900 })
    const picker = page.getByTestId('plugin-picker')
    await picker.getByTestId('plugin-type-select').click()
    await page.getByRole('option').filter({ hasText: /Basic auth/ }).click()
    await picker.getByTestId('plugin-selection-mode-create').click()
    const field = picker.getByLabel('Field 11', { exact: true })
    if (scenario === 'input-cancel') {
      await field.fill('keep this draft')
    }
    else {
      const entries = picker.getByRole('group', { name: 'Entries', exact: true })
      await entries.getByRole('button', { name: /添加项|Add item/ }).click()
      await expect(entries.getByRole('textbox')).toHaveCount(1)
    }
    const before = await readState(request)
    const close = scenario === 'input-cancel'
      ? picker.getByTestId('plugin-editor').getByRole('button', { name: /取消|Cancel/, exact: true })
      : picker.getByRole('button', { name: /关闭|Close/, exact: true })
    await close.click()
    await expect(picker.getByTestId('plugin-discard-confirm')).toBeInViewport()
    await expect(picker.getByTestId('plugin-discard-apply')).toBeInViewport()
    await page.screenshot({ path: `test-results/schema-discard-${scenario}-${width}.png` })
    await picker.getByTestId('plugin-discard-cancel').click()
    if (scenario === 'input-cancel')
      await expect(field).toHaveValue('keep this draft')
    else
      await expect(picker.getByRole('group', { name: 'Entries', exact: true }).getByRole('textbox')).toHaveCount(1)
    await close.click()
    await picker.getByTestId('plugin-discard-apply').click()
    await expect(picker).not.toBeVisible()
    expect((await readState(request)).versionedWriteAttempts).toBe(before.versionedWriteAttempts)
  })
}

test('management dialogs stay centered with visible actions on desktop and mobile', async ({ page }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const route = page.getByTestId('route-editor')
  await route.getByRole('tab').filter({ hasText: /基础信息|Basic/ }).click()
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 })
    const dialog = page.getByRole('dialog', { name: /编辑路由|Edit route/ })
    const bounds = await dialog.boundingBox()
    expect(bounds).not.toBeNull()
    expect(bounds!.x).toBeGreaterThanOrEqual(0)
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width)
    expect(Math.abs(bounds!.x + bounds!.width / 2 - width / 2)).toBeLessThan(3)
    await expect(route.getByTestId('route-save')).toBeInViewport()
    await page.screenshot({ path: `test-results/route-modal-${width}.png` })
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await route.getByRole('button', { name: /取消|Cancel/, exact: true }).click()
})

test('native instance creation is fixed to its plugin and contains only native configuration', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-plugins').click()
  await page.getByTestId('plugin-card').filter({ hasText: 'Basic auth' }).click()
  await page.getByRole('button', { name: /新建插件实例|Create plugin instance/ }).click()
  const editor = page.getByTestId('plugin-editor')
  await expect(editor.getByRole('combobox')).toHaveCount(0)
  await expect(editor.getByText(/Wasm.*Schema|镜像 Schema/)).not.toBeVisible()
  await editor.getByLabel(/实例名称|Instance name/).fill('native-config')
  await editor.locator('textarea').fill('{"http_headers":{"X-Custom":"keep"},"custom":true}')
  await editor.getByTestId('plugin-save').click()
  await expect(editor).not.toBeVisible()
  expect((await readState(request)).plugins.find(item => item.name === 'native-config')).toMatchObject({ code: 'basic', kind: 'named', spec: { http_headers: { 'X-Custom': 'keep' }, custom: true } })
})

test('plugin create entry stays isolated after cancellation and duplicate names do not write', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-plugins').click()
  await page.getByTestId('plugin-card').filter({ hasText: 'Basic auth' }).click()
  await page.getByRole('button', { name: /新建插件实例|Create plugin instance/ }).click()
  const editor = page.getByTestId('plugin-editor')
  await editor.getByLabel(/实例名称|Instance name/).fill('basic-a')
  const before = await readState(request)
  await editor.getByTestId('plugin-save').click()
  await expect(editor).toContainText(/basic-a.*已存在|basic-a.*already exists/)
  expect((await readState(request)).versionedWriteAttempts).toBe(before.versionedWriteAttempts)
  await editor.getByTestId('plugin-error-edit').click()
  await editor.getByRole('button', { name: /取消|Cancel/, exact: true }).click()
  await editor.getByTestId('plugin-discard-apply').click()
  await page.getByRole('button', { name: /返回插件列表|Back to plugins/ }).click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  await page.getByRole('button', { name: /添加自定义插件|Add custom plugin/ }).click()
  await expect(editor.getByRole('tab')).toHaveCount(6)
  await editor.getByRole('tab', { name: /OCI 认证|OCI authentication/, exact: true }).click()
  await editor.getByTestId('wasm-oci-password').locator('input').fill('unsaved-password')
  await editor.getByRole('button', { name: /取消|Cancel/, exact: true }).click()
  await expect(editor.getByTestId('plugin-discard-confirm')).toBeInViewport()
  await editor.getByTestId('plugin-discard-cancel').click()
  await expect(editor.getByTestId('wasm-oci-password').locator('input')).toHaveValue('unsaved-password')
  await editor.getByRole('button', { name: /取消|Cancel/, exact: true }).last().click()
  await editor.getByTestId('plugin-discard-apply').click()
  await page.getByRole('button', { name: /添加自定义插件|Add custom plugin/ }).click()
  await expect(editor.getByLabel(/^(插件名称|Plugin name)(\s*\*)?$/)).toHaveValue('custom-wasm-plugin')
  await editor.getByRole('tab', { name: /OCI 认证|OCI authentication/, exact: true }).click()
  await expect(editor.getByTestId('wasm-oci-password').locator('input')).toHaveValue('')
  expect((await readState(request)).versionedWriteAttempts).toBe(before.versionedWriteAttempts)
})

test('a closed plugin detail request cannot close a newly opened instance editor', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-plugins').click()
  await page.getByTestId('plugin-card').filter({ hasText: 'Basic auth' }).click()
  await request.post(`${mockBaseUrl}/__hold-plugin-read?name=basic-a`)
  const oldResponse = page.waitForResponse(response => response.url().includes('/spacegate/plugin/get'))
  try {
    await page.getByRole('button', { name: /编辑|Edit/, exact: true }).click()
    await expect.poll(async () => (await (await request.get(`${mockBaseUrl}/__state`)).json()).heldPluginRead).toBe(true)
    const editor = page.getByTestId('plugin-editor')
    await editor.getByRole('button', { name: /取消|Cancel/, exact: true }).click()
    await expect(editor).not.toBeVisible()
    await page.getByRole('button', { name: /新建插件实例|Create plugin instance/ }).click()
    await expect(editor.getByLabel(/实例名称|Instance name/)).toHaveValue('basic-instance')
    await request.post(`${mockBaseUrl}/__release-plugin-read`)
    await (await oldResponse).finished()
    await editor.getByLabel(/实例名称|Instance name/).fill('fresh-instance')
    await expect(editor).toBeVisible()
    await expect(editor.getByLabel(/实例名称|Instance name/)).toHaveValue('fresh-instance')
  }
  finally {
    await request.post(`${mockBaseUrl}/__release-plugin-read`)
  }
})

test('singleton plugin can be created and then edited by its identity', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-plugins').click()
  await page.getByTestId('plugin-card').filter({ hasText: 'Singleton plugin' }).click()
  await page.getByRole('button', { name: /新建插件实例|Create plugin instance/ }).click()
  const pluginEditor = page.getByTestId('plugin-editor')
  await expect(pluginEditor).toBeVisible()
  await pluginEditor.getByTestId('plugin-save').click()
  await expect(pluginEditor).not.toBeVisible()
  await expect(page.getByTestId('plugins-page')).toContainText('singleton')
  await page.getByTestId('plugins-page').getByRole('button', { name: /编辑|Edit/ }).first().click()
  await expect(pluginEditor).toBeVisible()
  await pluginEditor.getByTestId('plugin-save').click()
  await expect(pluginEditor).not.toBeVisible()
  const state = await readState(request)
  expect(state.plugins.filter(plugin => plugin.code === 'singleton')).toEqual([{ code: 'singleton', kind: 'mono', spec: {} }])
})

test('binding a Wasm definition creates a scoped instance before saving the route', async ({ page, request }) => {
  const initial = await readState(request)
  const seed = await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=demo`, {
    headers: { 'x-client-version': String(initial.version) },
    data: { image_url: 'oci://example/demo', plugin_name: 'demo-runtime', fail_strategy: 'fail_close', default_config: { threshold: 5 } },
  })
  expect(seed.ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bind').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  await savePluginBindingSelection(page, /demo/, /demo/, true)
  await expect(page.getByTestId('wasm-binding-editor')).toBeVisible()
  const summary = page.getByTestId('wasm-binding-summary')
  await expect(summary).toContainText('oci://example/demo')
  await expect(summary).toContainText('demo-runtime')
  await expect(summary).toContainText('fail_close')
  await page.getByTestId('wasm-binding-save').click()
  await expect(page.getByTestId('wasm-binding-editor')).not.toBeVisible()
  await saveRoute(page)
  const state = await readState(request)
  expect(routeOf(state, 'gateway-a', 'route-a').plugins).toEqual([{ code: 'wasm', kind: 'named', name: stableWasmBindingId('route', 'route-a-route', 'demo', 'gateway-a'), priority: 0 }])
  expect(state.plugins.find(plugin => plugin.name === stableWasmBindingId('route', 'route-a-route', 'demo', 'gateway-a'))).toMatchObject({ spec: { binding_scope: 'route', binding_owner: 'route-a-route', binding_base_plugin: 'demo', plugin_config: { threshold: 5 } } })
})

test('invalid route JSON cannot save a stale previous draft', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const before = await readState(request)
  await page.getByTestId('route-json').locator('textarea').fill('{ invalid')
  await page.getByTestId('route-editor').getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await expect(page.getByTestId('route-json').locator('textarea')).toHaveValue('{ invalid')
  await page.getByTestId('route-save').click()
  await expect(page.getByTestId('route-editor')).toBeVisible()
  expect((await readState(request)).versionedWriteAttempts).toBe(before.versionedWriteAttempts)

  await page.getByTestId('route-editor').getByRole('tab').filter({ hasText: /高级 JSON|Advanced JSON/ }).click()
  const json = page.getByTestId('route-json').locator('textarea')
  const invalidStructure = JSON.stringify({ route_name: 'route-a', rules: [{ matches: 'not-an-array', backends: [] }] })
  await json.fill(invalidStructure)
  await page.getByTestId('route-editor').getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await expect(json).toHaveValue(invalidStructure)
  await page.getByTestId('route-save').click()
  await expect(page.getByTestId('route-editor')).toBeVisible()
  expect((await readState(request)).versionedWriteAttempts).toBe(before.versionedWriteAttempts)
})

test('warns before copying route JSON and does not copy when cancelled', async ({ page }) => {
  await login(page, frontends.web)
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /高级 JSON|Advanced JSON/ }).click()
  const copyButton = page.getByTestId('route-json').getByRole('button', { name: /复制|Copy/ })

  let cancelWarningMessage = ''
  page.once('dialog', async (dialog) => {
    cancelWarningMessage = dialog.message()
    await dialog.dismiss()
  })
  await copyButton.click()
  expect(cancelWarningMessage).toMatch(/敏感|密钥|凭据|访问令牌|credentials|tokens|sensitive/i)
  await expect(copyButton).toHaveText(/复制|Copy/)

  let confirmWarningMessage = ''
  page.once('dialog', async (dialog) => {
    confirmWarningMessage = dialog.message()
    await dialog.accept()
  })
  await copyButton.click()
  expect(confirmWarningMessage).toMatch(/敏感|密钥|凭据|访问令牌|credentials|tokens|sensitive/i)
  await expect(copyButton).toHaveText(/已复制|Copied/)
})

test('overview summarizes gateway, route, and instance fixtures and links to routes', async ({ page }) => {
  await login(page, frontends.web)
  const overview = page.getByTestId('overview-page')
  await expect(overview.getByTestId('overview-gateways')).toHaveText('1')
  await expect(overview.getByTestId('overview-routes')).toHaveText('1')
  await expect(overview).toContainText('http:8080/http')
  await expect(overview).toContainText(/Gateway plugins\s+0|网关级插件\s+0/)
  await expect(overview).toContainText('redis://127.0.0.1:6379')
  await expect(overview).toContainText('instance-a')
  await expect(overview).toContainText(/Online|在线/)
  await expect(overview).toContainText('route-a')
  await expect(overview).toContainText('Prefix /api')
  await expect(overview).toContainText('127.0.0.1')
  await expect(overview).toContainText('0')
  await expect(overview).toContainText(/AI gateway governance backlog|AI 网关治理待完善/)
  await overview.getByRole('button', { name: /View all routes|查看全部路由/ }).click()
  await expect(page.getByTestId('routes-page')).toBeVisible()
})

test('instance reload actions send the selected gateway and route scopes', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-instances').click()
  await expect(page.getByTestId('instances-page')).toContainText(/instance-a/)
  await expect(page.getByTestId('instances-page')).toContainText(/Online|在线/)
  await page.getByTestId('instance-gateway-select').getByRole('combobox').click()
  await page.getByRole('option', { name: 'gateway-a', exact: true }).click()
  await page.getByTestId('instance-route-select').getByRole('combobox').click()
  await page.getByRole('option', { name: 'route-a', exact: true }).click()
  const gatewayButton = page.getByTestId('instances-page').getByRole('button', { name: /网关重载|Reload gateway/ }).first()
  const routeButton = page.getByTestId('instances-page').getByRole('button', { name: /路由重载|Reload route/ }).first()
  const globalButton = page.getByTestId('instances-page').getByRole('button', { name: /全局重载|Reload globally|Reload global/ }).first()
  const gatewayReload = page.waitForResponse(response => response.url().includes('/spacegate/discovery/reload-gateway'))
  await gatewayButton.click()
  await gatewayReload
  await expect(gatewayButton).toBeEnabled()
  const routeReload = page.waitForResponse(response => response.url().includes('/spacegate/discovery/reload-route'))
  await routeButton.click()
  await routeReload
  await expect(routeButton).toBeEnabled()
  await globalButton.click()
  const globalConfirm = page.getByRole('dialog')
  await expect(globalConfirm).toBeVisible()
  await expect(globalConfirm).toContainText('instance-a')
  await globalConfirm.getByRole('button', { name: /取消|Cancel/ }).click()
  await expect(globalConfirm).toHaveCount(0)
  expect((await readState(request)).reloadActions).toHaveLength(2)

  await globalButton.click()
  await expect(globalConfirm).toBeVisible()
  const globalReload = page.waitForResponse(response => response.url().includes('/spacegate/discovery/reload-global'))
  await globalConfirm.getByRole('button', { name: /继续|Continue/ }).click()
  await globalReload
  expect((await readState(request)).reloadActions).toEqual([
    { path: '/discovery/instance/reload/gateway', query: { instance: 'instance-a', gateway: 'gateway-a' } },
    { path: '/discovery/instance/reload/route', query: { instance: 'instance-a', gateway: 'gateway-a', route: 'route-a' } },
    { path: '/discovery/instance/reload/global', query: { instance: 'instance-a' } },
  ])
})

test('blocks creating a duplicate route name before sending the write request', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  const before = await readState(request)
  await page.getByTestId('route-create').click()
  const editor = page.getByTestId('route-editor')
  await expect(editor).toBeVisible()
  await editor.getByTestId('route-name').locator('input').fill('route-a')
  await editor.getByTestId('route-save').click()
  await expect(editor).toContainText(/route-a.*already exists|route-a.*已存在/i)
  expect((await readState(request)).version).toBe(before.version)
})

test('Wasm rule and backend bindings keep their configurations separate', async ({ page, request }) => {
  const initial = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=demo`, {
    headers: { 'x-client-version': String(initial.version) },
    data: { image_url: 'oci://example/demo', default_config: { threshold: 5 } },
  })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('rule-plugin-bindings-0').getByTestId('plugin-bind').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  await savePluginBindingSelection(page, /demo/, /demo/, true)
  await page.getByTestId('wasm-binding-save').click()
  await expect(page.getByTestId('wasm-binding-editor')).not.toBeVisible()
  await editor.getByRole('tab').filter({ hasText: /目标后端|Backend/ }).click()
  await editor.getByTestId('backend-plugin-bindings-0-0').getByTestId('plugin-bind').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  await savePluginBindingSelection(page, /demo/, /demo/, true)
  const bindingEditor = page.getByTestId('wasm-binding-editor')
  await bindingEditor.getByRole('tab', { name: 'JSON' }).click()
  await bindingEditor.locator('textarea').fill('{"threshold": 8}')
  await bindingEditor.getByTestId('wasm-binding-save').click()
  await expect(bindingEditor).not.toBeVisible()
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  const ruleBindings = editor.getByTestId('rule-plugin-bindings-0')
  await ruleBindings.getByTestId('wasm-binding-edit').click()
  const ruleBindingEditor = page.getByTestId('wasm-binding-editor')
  await ruleBindingEditor.getByRole('tab', { name: 'JSON' }).click()
  await ruleBindingEditor.locator('textarea').fill('{"threshold": 6}')
  await ruleBindingEditor.getByTestId('wasm-binding-save').click()
  await expect(ruleBindingEditor).not.toBeVisible()
  await editor.getByRole('tab').filter({ hasText: /目标后端|Backend/ }).click()
  const backendBindings = editor.getByTestId('backend-plugin-bindings-0-0')
  await backendBindings.getByTestId('wasm-binding-edit').click()
  const backendBindingEditor = page.getByTestId('wasm-binding-editor')
  await backendBindingEditor.getByRole('tab', { name: 'JSON' }).click()
  await backendBindingEditor.locator('textarea').fill('{"threshold": 9}')
  await backendBindingEditor.getByTestId('wasm-binding-save').click()
  await expect(backendBindingEditor).not.toBeVisible()
  await saveRoute(page)
  const state = await readState(request)
  const rule = record((routeOf(state, 'gateway-a', 'route-a').rules as unknown[])[0])
  const backend = record((rule.backends as unknown[])[0])
  expect(rule.plugins).toEqual([{ code: 'wasm', kind: 'named', name: stableWasmBindingId('rule', 'route-a-rule-1', 'demo', 'gateway-a'), priority: 0 }])
  expect(backend.plugins).toEqual([{ code: 'wasm', kind: 'named', name: stableWasmBindingId('backend', 'route-a-rule-1-backend-1', 'demo', 'gateway-a'), priority: 0 }])
  expect(state.plugins.find(plugin => plugin.name === stableWasmBindingId('rule', 'route-a-rule-1', 'demo', 'gateway-a'))).toMatchObject({ spec: { binding_scope: 'rule', plugin_config: { threshold: 6 } } })
  expect(state.plugins.find(plugin => plugin.name === stableWasmBindingId('backend', 'route-a-rule-1-backend-1', 'demo', 'gateway-a'))).toMatchObject({ spec: { binding_scope: 'backend', plugin_config: { threshold: 9 } } })
})

test('copy refuses a route deleted after the list was loaded', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  await page.getByTestId('route-editor').getByRole('button', { name: /取消|Cancel/ }).click()
  const before = await readState(request)
  expect((await request.delete(`${mockBaseUrl}/config/item/gateway-a/route/item/route-a`, { headers: { 'x-client-version': String(before.version) } })).ok()).toBe(true)
  await page.locator('[data-testid="route-copy-route-a"]:visible').click()
  await expect(page.getByTestId('route-editor')).not.toBeVisible()
  expect(routeOf(await readState(request), 'gateway-a', 'route-a-copy')).toEqual({})
})

test('Wasm binding does not overwrite an unrelated instance with the same generated ID', async ({ page, request }) => {
  const initial = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=demo`, { headers: { 'x-client-version': String(initial.version) }, data: { image_url: 'oci://example/demo' } })).ok()).toBe(true)
  const afterBase = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=${stableWasmBindingId('route', 'route-a-route', 'demo', 'gateway-a')}`, { headers: { 'x-client-version': String(afterBase.version) }, data: { binding_scope: 'route', binding_owner: 'another-route', binding_base_plugin: 'different', plugin_config: { keep: true } } })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bind').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  await savePluginBindingSelection(page, /demo/, /demo/, true)
  const bindingEditor = page.getByTestId('wasm-binding-editor')
  await expect(bindingEditor.getByTestId('wasm-error-dialog')).toBeVisible()
  expect((await readState(request)).plugins.find(plugin => plugin.name === stableWasmBindingId('route', 'route-a-route', 'demo', 'gateway-a'))).toMatchObject({ spec: { binding_owner: 'another-route', plugin_config: { keep: true } } })
})

test('route plugin chain rejects the same plugin code twice', async ({ page }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bind').click()
  await savePluginBindingSelection(page, /Basic auth/, /Basic auth/)
  await editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bind').click()
  const picker = page.getByTestId('plugin-picker')
  await picker.getByTestId('plugin-type-select').click()
  await expect(page.getByRole('option').filter({ hasText: /Basic auth/ })).toHaveCount(0)
  await picker.getByTestId('plugin-type-select').click()
  await picker.getByTestId('plugin-picker-cancel').click()
  await editor.getByRole('tab').filter({ hasText: /高级 JSON|Advanced JSON/ }).click()
  const route = JSON.parse(await editor.getByTestId('route-json').locator('textarea').inputValue()) as { plugins: unknown[] }
  expect(route.plugins).toHaveLength(1)
})

test('existing XML Wasm binding remains editable without losing its configuration', async ({ page, request }) => {
  const initial = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=demo`, { headers: { 'x-client-version': String(initial.version) }, data: { image_url: 'oci://example/demo' } })).ok()).toBe(true)
  const baseState = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=bind-4c95e8f4`, { headers: { 'x-client-version': String(baseState.version) }, data: { binding_scope: 'route', binding_owner: 'route-a-route', binding_base_plugin: 'demo', binding_config_mode: 'xml', plugin_config: '<config>old</config>' } })).ok()).toBe(true)
  const beforeRoute = await readState(request)
  expect((await request.put(`${mockBaseUrl}/config/item/gateway-a/route/item/route-a`, {
    headers: { 'x-client-version': String(beforeRoute.version) },
    data: { ...routeOf(beforeRoute, 'gateway-a', 'route-a'), plugins: [{ code: 'wasm', kind: 'named', name: 'bind-4c95e8f4', priority: 0 }] },
  })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('route-plugin-bindings').getByTestId('wasm-binding-edit').click()
  const bindingEditor = page.getByTestId('wasm-binding-editor')
  await expect(bindingEditor.locator('textarea')).toHaveValue('<config>old</config>')
  await bindingEditor.locator('textarea').fill('<config>updated</config>')
  await bindingEditor.getByTestId('wasm-binding-save').click()
  await expect(bindingEditor).not.toBeVisible()
  const state = await readState(request)
  expect(state.plugins.find(plugin => plugin.name === 'bind-4c95e8f4')).toMatchObject({ spec: { binding_config_mode: 'xml', plugin_config: '<config>updated</config>' } })
})

test('Wasm YAML binding rejects invalid text and saves parsed configuration', async ({ page, request }) => {
  const initial = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=demo`, { headers: { 'x-client-version': String(initial.version) }, data: { image_url: 'oci://example/demo' } })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bind').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  await savePluginBindingSelection(page, /demo/, /demo/, true)
  const bindingEditor = page.getByTestId('wasm-binding-editor')
  await bindingEditor.getByRole('tab', { name: 'YAML' }).click()
  await bindingEditor.locator('textarea').fill('bad: [')
  await bindingEditor.getByTestId('wasm-binding-save').click()
  await expect(bindingEditor.getByTestId('wasm-error-dialog')).toBeVisible()
  await bindingEditor.getByTestId('wasm-error-edit').click()
  await bindingEditor.locator('textarea').fill('limit: 8\nnested:\n  enabled: true')
  await bindingEditor.getByTestId('wasm-binding-save').click()
  await expect(bindingEditor).not.toBeVisible()
  const state = await readState(request)
  expect(state.plugins.find(plugin => plugin.name === stableWasmBindingId('route', 'route-a-route', 'demo', 'gateway-a'))).toMatchObject({ spec: { binding_config_mode: 'yaml', plugin_config: { limit: 8, nested: { enabled: true } } } })
})

test('an existing route Wasm binding can be edited without adding a duplicate', async ({ page, request }) => {
  const initial = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=demo`, { headers: { 'x-client-version': String(initial.version) }, data: { image_url: 'oci://example/demo', default_config: { limit: 1 } } })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bind').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  await savePluginBindingSelection(page, /demo/, /demo/, true)
  await page.getByTestId('wasm-binding-save').click()
  await expect(page.getByTestId('wasm-binding-editor')).not.toBeVisible()
  await editor.getByTestId('wasm-binding-edit').click()
  const bindingEditor = page.getByTestId('wasm-binding-editor')
  await expect(page.getByTestId('plugin-binding-detail')).toBeVisible()
  const priority = bindingEditor.getByTestId('binding-priority').locator('input')
  await expect(priority).toHaveAttribute('min', '-2147483648')
  await expect(priority).toHaveAttribute('max', '2147483647')
  await priority.fill('2147483648')
  await expect(priority).toHaveValue('2147483647')
  await priority.fill('-2147483649')
  await expect(priority).toHaveValue('-2147483648')
  await priority.fill('3.8')
  await expect(priority).toHaveValue('3')
  await bindingEditor.getByTestId('wasm-binding-display-name').locator('input').fill('Route security binding')
  await bindingEditor.getByRole('tab', { name: 'JSON' }).click()
  await bindingEditor.locator('textarea').fill('{"limit": 7}')
  await bindingEditor.getByTestId('wasm-binding-save').click()
  await expect(bindingEditor).not.toBeVisible()
  await saveRoute(page)
  const state = await readState(request)
  expect(routeOf(state, 'gateway-a', 'route-a').plugins).toEqual([{ code: 'wasm', kind: 'named', name: stableWasmBindingId('route', 'route-a-route', 'demo', 'gateway-a'), priority: 3 }])
  expect(state.plugins.find(plugin => plugin.name === stableWasmBindingId('route', 'route-a-route', 'demo', 'gateway-a'))).toMatchObject({ display_name: 'Route security binding', spec: { plugin_config: { limit: 7 } } })
})

test('a missing plugin instance stays visible in the route binding list', async ({ page, request }) => {
  const state = await readState(request)
  const route = routeOf(state, 'gateway-a', 'route-a')
  expect((await request.put(`${mockBaseUrl}/config/item/gateway-a/route/item/route-a`, {
    headers: { 'x-client-version': String(state.version) },
    data: { ...route, plugins: [{ code: 'wasm', kind: 'named', name: 'missing-binding', priority: 3 }] },
  })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  const bindings = editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bindings')
  await expect(bindings.getByTestId('plugin-binding-missing')).toContainText(/插件实例不存在|Plugin instance is missing/)
  await expect(bindings).toContainText('missing-binding')
})

test('moving route plugin bindings changes and persists their array order', async ({ page, request }) => {
  let state = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=singleton&kind=mono`, {
    headers: { 'x-client-version': String(state.version) },
    data: {},
  })).ok()).toBe(true)
  state = await readState(request)
  const route = routeOf(state, 'gateway-a', 'route-a')
  expect((await request.put(`${mockBaseUrl}/config/item/gateway-a/route/item/route-a`, {
    headers: { 'x-client-version': String(state.version) },
    data: { ...route, plugins: [
      { code: 'basic', kind: 'named', name: 'basic-a', priority: 5 },
      { code: 'singleton', kind: 'mono', priority: 5 },
    ] },
  })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  const bindings = editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bindings')
  await bindings.getByRole('button', { name: /Move up|上移/ }).nth(1).click()
  await saveRoute(page)
  expect(routeOf(await readState(request), 'gateway-a', 'route-a').plugins).toEqual([
    { code: 'singleton', kind: 'mono', priority: 5 },
    { code: 'basic', kind: 'named', name: 'basic-a', priority: 5 },
  ])
})

test('rule and backend plugin chains reorder independently', async ({ page, request }) => {
  let state = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=singleton&kind=mono`, {
    headers: { 'x-client-version': String(state.version) },
    data: {},
  })).ok()).toBe(true)
  state = await readState(request)
  const route = routeOf(state, 'gateway-a', 'route-a')
  const rules = route.rules as Record<string, unknown>[]
  const firstRule = record(rules[0])
  const backends = firstRule.backends as Record<string, unknown>[]
  const firstBackend = record(backends[0])
  const bindings = [
    { code: 'basic', kind: 'named', name: 'basic-a', priority: 5 },
    { code: 'singleton', kind: 'mono', priority: 5 },
  ]
  rules[0] = { ...firstRule, plugins: bindings, backends: [{ ...firstBackend, plugins: bindings }] }
  expect((await request.put(`${mockBaseUrl}/config/item/gateway-a/route/item/route-a`, {
    headers: { 'x-client-version': String(state.version) },
    data: { ...route, rules },
  })).ok()).toBe(true)

  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('rule-plugin-bindings-0').getByRole('button', { name: /Move up|上移/ }).nth(1).click()
  await editor.getByRole('tab').filter({ hasText: /目标后端|Backends/ }).click()
  const backendBindings = editor.getByTestId('backend-plugin-bindings-0-0')
  await backendBindings.getByRole('button', { name: /Move up|上移/ }).nth(1).click()
  await backendBindings.getByRole('button', { name: /移除|Remove/ }).first().click()
  await saveRoute(page)
  const savedRoute = routeOf(await readState(request), 'gateway-a', 'route-a')
  expect(savedRoute.plugins).toEqual([])
  const savedRule = record((savedRoute.rules as unknown[])[0])
  expect(savedRule.plugins).toEqual([...bindings].reverse())
  expect((savedRule.backends as Record<string, unknown>[])[0].plugins).toEqual([...bindings].reverse().slice(1))
})

test('rule and backend plugin edits stay scoped across multiple rules and backends', async ({ page, request }) => {
  let state = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=singleton&kind=mono`, {
    headers: { 'x-client-version': String(state.version) },
    data: {},
  })).ok()).toBe(true)
  state = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=basic&kind=named&name=basic-b&display_name=Basic%20auth%20secondary`, {
    headers: { 'x-client-version': String(state.version) },
    data: { users: [] },
  })).ok()).toBe(true)
  state = await readState(request)

  const route = routeOf(state, 'gateway-a', 'route-a')
  const baseRule = record((route.rules as unknown[])[0])
  const baseBackend = record((baseRule.backends as unknown[])[0])
  const basic = { code: 'basic', kind: 'named', name: 'basic-a', priority: 5 }
  const singleton = { code: 'singleton', kind: 'mono', priority: 5 }
  const originalBindings = [basic, singleton]
  const backend = (host: string, plugins: unknown[]) => ({
    ...baseBackend,
    host: { kind: 'Host', host },
    port: 8080,
    plugins,
  })
  const rules = [
    {
      ...baseRule,
      plugins: originalBindings,
      backends: [backend('rule-0-backend-0.internal', originalBindings), backend('rule-0-backend-1.internal', [])],
    },
    {
      ...baseRule,
      matches: [{ path: { kind: 'Prefix', value: '/admin', replace: null }, header: null, query: null, method: null }],
      plugins: [],
      backends: [backend('rule-1-backend-0.internal', originalBindings), backend('rule-1-backend-1.internal', [])],
    },
  ]
  expect((await request.put(`${mockBaseUrl}/config/item/gateway-a/route/item/route-a`, {
    headers: { 'x-client-version': String(state.version) },
    data: { ...route, rules },
  })).ok()).toBe(true)

  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  const pick = async (chain: ReturnType<typeof editor.getByTestId>, cardName: RegExp, instanceName: RegExp) => {
    await chain.getByTestId('plugin-bind').click()
    await savePluginBindingSelection(page, cardName, instanceName)
  }
  const editOrderAndRemoveFirst = async (chain: ReturnType<typeof editor.getByTestId>, priority: number, addBindings: boolean) => {
    if (addBindings) {
      await pick(chain, /Basic auth/, /Basic auth/)
      await pick(chain, /Basic auth/, /secondary/i)
    }
    await chain.getByTestId('native-binding-edit').first().click()
    const bindingDetail = page.getByTestId('plugin-binding-detail')
    await bindingDetail.getByTestId('binding-priority').locator('input').fill(String(priority))
    await bindingDetail.getByTestId('plugin-save').click()
    await expect(bindingDetail).not.toBeVisible()
    await chain.getByRole('button', { name: /Move up|上移/ }).nth(1).click()
    await chain.getByRole('button', { name: /移除|Remove/ }).first().click()
  }

  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  const rule0 = editor.getByTestId('rule-plugin-bindings-0')
  await editOrderAndRemoveFirst(rule0, 11, false)
  await editor.getByRole('tab').filter({ hasText: /匹配条件|Match/ }).click()
  await editor.getByText(/规则 2/).locator('xpath=..').locator('input[type="checkbox"]').first().check()
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  const rule1 = editor.getByTestId('rule-plugin-bindings-1')
  await editOrderAndRemoveFirst(rule1, 22, true)

  await editor.getByRole('tab').filter({ hasText: /目标后端|Backends/ }).click()
  await editOrderAndRemoveFirst(editor.getByTestId('backend-plugin-bindings-0-0'), 31, false)
  await editOrderAndRemoveFirst(editor.getByTestId('backend-plugin-bindings-0-1'), 32, true)
  await editor.getByText(/规则 2/).locator('xpath=..').locator('input[type="checkbox"]').first().check()
  await editOrderAndRemoveFirst(editor.getByTestId('backend-plugin-bindings-1-0'), 33, false)
  await editOrderAndRemoveFirst(editor.getByTestId('backend-plugin-bindings-1-1'), 34, true)

  await saveRoute(page)
  const savedRoute = routeOf(await readState(request), 'gateway-a', 'route-a')
  expect(savedRoute.plugins).toEqual([])
  const savedRules = savedRoute.rules as Record<string, unknown>[]
  expect(savedRules.map(rule => rule.plugins)).toEqual([
    [{ code: 'basic', kind: 'named', name: 'basic-a', priority: 11 }],
    [{ code: 'basic', kind: 'named', name: 'basic-a', priority: 22 }],
  ])
  expect(savedRules.map(rule => (rule.backends as Record<string, unknown>[]).map(item => item.plugins))).toEqual([
    [
      [{ code: 'basic', kind: 'named', name: 'basic-a', priority: 31 }],
      [{ code: 'basic', kind: 'named', name: 'basic-a', priority: 32 }],
    ],
    [
      [{ code: 'basic', kind: 'named', name: 'basic-a', priority: 33 }],
      [{ code: 'basic', kind: 'named', name: 'basic-a', priority: 34 }],
    ],
  ])
})

test('MCP route saves legacy SSE transport and multiple configured backends', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await page.getByTestId('route-create').click()
  const editor = page.getByTestId('route-editor')
  await editor.getByTestId('route-type-control').getByRole('combobox').click()
  await page.getByRole('option', { name: /MCP 路由|MCP route/ }).click()
  await editor.getByTestId('route-name').locator('input').fill('mcp-legacy-route')
  await editor.getByRole('tab').filter({ hasText: /传输|Transport/ }).click()
  await editor.getByRole('combobox').nth(0).click()
  await page.getByRole('option', { name: /SSE（兼容模式）|Legacy SSE/ }).click()
  const transportInputs = editor.getByRole('textbox')
  await transportInputs.nth(0).fill('/events')
  await transportInputs.nth(1).fill('/messages')
  await editor.getByRole('combobox').nth(1).click()
  await page.getByRole('option', { name: /请求超时|Request timeout/ }).click()
  await editor.getByRole('combobox').nth(2).click()
  await page.getByRole('option', { name: /不启用会话亲和|No session affinity/, exact: true }).click()
  await editor.getByRole('tab').filter({ hasText: /目标后端|Backends/ }).click()
  const backendHosts = editor.getByRole('textbox')
  await backendHosts.nth(0).fill('mcp-primary.internal')
  const backendNumbers = editor.getByRole('spinbutton')
  await backendNumbers.nth(0).fill('70000')
  await editor.getByTestId('route-save').click()
  await expect(editor).toContainText(/端口必须在 1 到 65535 之间|port must be between 1 and 65535/i)
  await editor.getByTestId('route-error-edit').click()
  await backendNumbers.nth(0).fill('80')
  await editor.getByRole('button', { name: /添加后端|Add backend/ }).click()
  await backendHosts.nth(1).fill('mcp-secondary.internal')
  const secondBackendBindings = editor.getByTestId('backend-plugin-bindings-mcp-1')
  await secondBackendBindings.getByTestId('plugin-bind').click()
  await savePluginBindingSelection(page, /Basic auth/, /Basic auth/)
  await editor.getByTestId('route-save').click()
  await expect(editor).not.toBeVisible()
  const route = routeOf(await readState(request), 'gateway-a', 'mcp-legacy-route')
  expect(route).toMatchObject({
    kind: 'MCPRoute',
    transport: 'legacy_sse',
    legacy_sse: { sse_path: '/events', message_path: '/messages' },
    timeout_mode: 'request',
    session_affinity: 'none',
    backends: [
      { host: { kind: 'Host', host: 'mcp-primary.internal' }, plugins: [] },
      { host: { kind: 'Host', host: 'mcp-secondary.internal' }, plugins: [{ code: 'basic', kind: 'named', name: 'basic-a', priority: 0 }] },
    ],
  })
})

test('streamable HTTP MCP route can be created and edited', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await page.getByTestId('route-create').click()
  let editor = page.getByTestId('route-editor')
  await editor.getByTestId('route-type-control').getByRole('combobox').click()
  await page.getByRole('option', { name: /MCP 路由|MCP route/ }).click()
  await editor.getByTestId('route-name').locator('input').fill('mcp-streamable-route')
  await saveRoute(page)

  const routeRow = page.getByRole('row').filter({ hasText: 'mcp-streamable-route' })
  await routeRow.getByRole('button', { name: /编辑|Edit/ }).click()
  editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /传输|Transport/ }).click()
  await editor.getByRole('textbox').fill('/gateway/mcp')
  await saveRoute(page)
  expect(routeOf(await readState(request), 'gateway-a', 'mcp-streamable-route')).toMatchObject({
    kind: 'MCPRoute',
    transport: 'streamable_http',
    path: '/gateway/mcp',
    legacy_sse: null,
  })
})

test('route editor saves additional path matches and rules', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /匹配条件|Match/ }).click()
  await editor.getByRole('button', { name: /添加匹配|Add match/ }).click()
  await editor.locator('input[placeholder="/api/"]').last().fill('/admin')
  await editor.getByRole('button', { name: /添加规则|Add rule/ }).click()
  await saveRoute(page)
  const route = routeOf(await readState(request), 'gateway-a', 'route-a')
  expect(route.rules).toHaveLength(2)
  expect((route.rules as Record<string, unknown>[])[0].matches).toMatchObject([
    { path: { kind: 'Prefix', value: '/api', replace: null } },
    { path: { kind: 'Prefix', value: '/admin', replace: null } },
  ])
  expect((route.rules as Record<string, unknown>[])[1]).toMatchObject({
    matches: [{ path: { kind: 'Prefix', value: '/', replace: null } }],
    backends: [{ host: { kind: 'Host', host: '127.0.0.1' } }],
  })
})

test('route backend port and weight validation blocks invalid values before saving', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /目标后端|Backends/ }).click()
  const numbers = editor.getByRole('spinbutton')
  await numbers.nth(0).fill('70000')
  await editor.getByTestId('route-save').click()
  await expect(editor).toContainText(/端口.*1 到 65535|port.*1 to 65535/i)
  await expect(editor).toBeVisible()
  await expect(editor.getByTestId('route-error-dialog')).toBeInViewport()
  await expect(page.getByTestId('error')).not.toBeVisible()
  await editor.getByTestId('route-error-edit').click()
  await numbers.nth(0).fill('8080')
  await numbers.nth(1).fill('-1')
  await editor.getByTestId('route-save').click()
  await expect(editor).toContainText(/权重不能为负数|weight cannot be negative/i)
  await expect(editor).toBeVisible()
  await editor.getByTestId('route-error-edit').click()
  await numbers.nth(1).fill('1')
  await saveRoute(page)
  const route = routeOf(await readState(request), 'gateway-a', 'route-a')
  expect((record((route.rules as unknown[])[0]).backends as Record<string, unknown>[])[0]).toMatchObject({ port: 8080, weight: 1 })
})

test('route match saves method, header, and query constraints', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /匹配条件|Match/ }).click()
  await editor.getByRole('checkbox', { name: 'GET' }).check()
  await editor.getByRole('button', { name: /添加请求头|Add header/ }).click()
  await editor.getByTestId('route-match-header-name').locator('input:visible').first().fill('x-client-tier')
  await editor.getByPlaceholder(/^(值|Value)$/).first().fill('gold')
  await editor.getByRole('button', { name: /添加查询参数|Add query/ }).click()
  await editor.getByPlaceholder(/^(参数名|Key)$/).first().fill('tier')
  await editor.getByPlaceholder(/^(参数值|Value)$/).last().fill('pro')
  await saveRoute(page)
  const route = routeOf(await readState(request), 'gateway-a', 'route-a')
  expect((record((route.rules as unknown[])[0]).matches as Record<string, unknown>[])[0]).toMatchObject({
    method: ['GET'],
    header: [{ kind: 'exact', name: 'x-client-tier', value: 'gold', replace: null }],
    query: [{ kind: 'exact', value: { key: 'tier', value: 'pro' } }],
  })
})

test('route match saves regular expression header and query constraints', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /匹配条件|Match/ }).click()
  await editor.getByRole('button', { name: /添加请求头|Add header/ }).click()
  await editor.getByTestId('route-match-header-name').locator('input:visible').first().fill('x-stage')
  await editor.getByRole('combobox').nth(1).click()
  await page.getByRole('option', { name: /正则匹配|Regular expression/, exact: true }).click()
  await editor.getByPlaceholder(/正则|Regex/).first().fill('^(prod|stage)$')
  await editor.getByPlaceholder(/重写值|Replace with/).first().fill('normalized')
  await editor.getByRole('button', { name: /添加查询参数|Add query/ }).click()
  await editor.getByPlaceholder(/^(参数名|Key)$/).last().fill('version')
  await editor.getByRole('combobox').nth(2).click()
  await page.getByRole('option', { name: /正则匹配|Regular expression/, exact: true }).click()
  await editor.getByPlaceholder(/正则|Regex/).last().fill('^v[0-9]+$')
  await saveRoute(page)
  const route = routeOf(await readState(request), 'gateway-a', 'route-a')
  expect((record((route.rules as unknown[])[0]).matches as Record<string, unknown>[])[0]).toMatchObject({
    header: [{ kind: 'reg_exp', name: 'x-stage', re: '^(prod|stage)$', replace: 'normalized' }],
    query: [{ kind: 'regular', value: { key: 'version', re: '^v[0-9]+$' } }],
  })
})

test('File backend saves without a network port', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await page.getByTestId('route-create').click()
  const editor = page.getByTestId('route-editor')
  await editor.getByTestId('route-name').locator('input').fill('file-route')
  await editor.getByRole('tab').filter({ hasText: /目标后端|Backends/ }).click()
  await editor.getByRole('combobox').first().click()
  await page.getByRole('option', { name: /本地文件 \/ 目录|Local file \/ directory/, exact: true }).click()
  await editor.getByRole('textbox').first().fill('/srv/www/public')
  await saveRoute(page)
  const route = routeOf(await readState(request), 'gateway-a', 'file-route')
  expect((record((route.rules as unknown[])[0]).backends as Record<string, unknown>[])[0]).toMatchObject({
    host: { kind: 'File', path: '/srv/www/public' },
    port: null,
  })
})

test('backend discovery failure leaves manual backend values editable', async ({ page, request }) => {
  expect((await request.post(`${mockBaseUrl}/__fail-backend-discovery`)).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /目标后端|Backends/ }).click()
  const host = editor.getByRole('textbox').first()
  await host.fill('manual-fallback.internal')
  await editor.getByTestId('backend-discover-0-0').click()
  await expect(page.getByTestId('route-backend-discovery-error')).toContainText(/当前后端配置未更改|current backend values are unchanged/i)
  await expect(host).toHaveValue('manual-fallback.internal')
  await page.getByTestId('backend-discovery-cancel').click()
  await saveRoute(page)
  expect((record((routeOf(await readState(request), 'gateway-a', 'route-a').rules as unknown[])[0]).backends as Record<string, unknown>[])[0]).toMatchObject({
    host: { kind: 'Host', host: 'manual-fallback.internal' },
    port: 9000,
  })
})

test('discovered K8s backend selection preserves the configured port', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /目标后端|Backends/ }).click()
  await editor.getByTestId('backend-discover-0-0').click()
  await expect(page.getByTestId('backend-discovery-drawer')).toBeVisible()
  await page.getByTestId('backend-discovery-item-1').click()
  await page.getByTestId('backend-discovery-apply').click()
  await expect(editor.getByRole('textbox').nth(0)).toHaveValue('api')
  await expect(editor.getByRole('textbox').nth(1)).toHaveValue('prod')
  await expect(editor.getByRole('spinbutton').nth(0)).toHaveValue('9000')
  await saveRoute(page)
  expect((record((routeOf(await readState(request), 'gateway-a', 'route-a').rules as unknown[])[0]).backends as Record<string, unknown>[])[0]).toMatchObject({
    host: { kind: 'K8sService', name: 'api', namespace: 'prod' },
    port: 9000,
  })
})

test('discovered File backend selection clears the network port', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await page.getByTestId('route-create').click()
  const editor = page.getByTestId('route-editor')
  await editor.getByTestId('route-name').locator('input').fill('discovered-file-route')
  await editor.getByRole('tab').filter({ hasText: /目标后端|Backends/ }).click()
  await editor.getByTestId('backend-discover-0-0').click()
  await page.getByTestId('backend-discovery-item-2').click()
  await page.getByTestId('backend-discovery-apply').click()
  await expect(editor.getByRole('textbox').first()).toHaveValue('/srv/discovered')
  await saveRoute(page)
  expect((record((routeOf(await readState(request), 'gateway-a', 'discovered-file-route').rules as unknown[])[0]).backends as Record<string, unknown>[])[0]).toMatchObject({
    host: { kind: 'File', path: '/srv/discovered' },
    port: null,
  })
})

test('route form gives long values room and keeps numeric controls compact', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await page.setViewportSize({ width: 1440, height: 1000 })
  await editor.getByRole('tab').filter({ hasText: /匹配条件|Match/ }).click()
  await editor.getByRole('button', { name: /添加请求头|Add header/ }).click()
  const header = editor.getByTestId('route-header-row-0-0-0')
  await header.getByLabel(/名称|Name/, { exact: true }).fill('X-Organization-Subscription-Environment')
  await header.getByLabel(/匹配方式|Match mode/).click()
  await page.getByRole('option', { name: /正则匹配|Regular expression/, exact: true }).click()
  const regex = header.getByLabel(/正则|Regex/, { exact: true })
  await regex.fill('^(production|staging)-[a-z0-9-]+$')
  const modeWidth = (await header.getByRole('combobox').boundingBox())!.width
  expect((await regex.boundingBox())!.width).toBeGreaterThan(modeWidth + 40)
  await page.screenshot({ path: 'test-results/route-match-layout-desktop.png' })
  await page.setViewportSize({ width: 390, height: 900 })
  const headerBounds = await header.boundingBox()
  expect(headerBounds!.x).toBeGreaterThanOrEqual(0)
  expect(headerBounds!.x + headerBounds!.width).toBeLessThanOrEqual(390)
  const regexBounds = await regex.boundingBox()
  expect(regexBounds!.x).toBeGreaterThanOrEqual(headerBounds!.x)
  expect(regexBounds!.x + regexBounds!.width).toBeLessThanOrEqual(headerBounds!.x + headerBounds!.width)
  await page.screenshot({ path: 'test-results/route-match-layout-mobile.png' })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await editor.getByRole('tab').filter({ hasText: /目标后端|Backends/ }).click()
  const backend = editor.getByTestId('route-backend-0-0')
  const host = backend.getByLabel(/主机|Host/, { exact: true })
  await host.fill('orders-api.production.svc.cluster.local')
  const port = backend.getByLabel(/端口|Port/, { exact: true })
  expect((await host.boundingBox())!.width).toBeGreaterThan((await port.boundingBox())!.width * 2)
  await page.screenshot({ path: 'test-results/route-backend-layout-desktop.png' })
  await saveRoute(page)
  const rule = record((routeOf(await readState(request), 'gateway-a', 'route-a').rules as unknown[])[0])
  expect((rule.matches as unknown[]).map(record)[0]).toMatchObject({ header: [{ kind: 'reg_exp', name: 'X-Organization-Subscription-Environment', re: '^(production|staging)-[a-z0-9-]+$', replace: null }] })
  expect((rule.backends as unknown[]).map(record)[0]).toMatchObject({ host: { kind: 'Host', host: 'orders-api.production.svc.cluster.local' } })
})

test('route match saves Exact and RegExp path kinds with rewrite values', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /匹配条件|Match/ }).click()
  await editor.getByTestId('route-path-kind-0-0').getByRole('combobox').click()
  await page.getByRole('option', { name: /精确匹配|Exact match/, exact: true }).click()
  await editor.locator('input[placeholder="/api/"]').first().fill('/exact')
  await editor.locator('input[placeholder="/"]').first().fill('/target')
  await editor.getByRole('button', { name: /添加匹配|Add match/ }).click()
  await editor.getByTestId('route-path-kind-0-1').getByRole('combobox').click()
  await page.getByRole('option', { name: /正则匹配|Regular expression/, exact: true }).click()
  await editor.locator('input[placeholder="/api/"]').last().fill('/v[0-9]+')
  await saveRoute(page)
  const route = routeOf(await readState(request), 'gateway-a', 'route-a')
  expect((record((route.rules as unknown[])[0]).matches as Record<string, unknown>[])).toMatchObject([
    { path: { kind: 'Exact', value: '/exact', replace: '/target' } },
    { path: { kind: 'RegExp', value: '/v[0-9]+', replace: null } },
  ])
})

test('HTTP route priority and hostnames persist from the basic form', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /基础信息|Basic/ }).click()
  await editor.getByRole('spinbutton').fill('42')
  const hostname = editor.getByPlaceholder('example.com')
  await hostname.fill('api.example.com')
  await hostname.press('Enter')
  await saveRoute(page)
  expect(routeOf(await readState(request), 'gateway-a', 'route-a')).toMatchObject({
    priority: 42,
    hostnames: ['api.example.com'],
  })
})

test('HTTP rule timeout and weighted backends persist at their own scope', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /匹配条件|Match/ }).click()
  await editor.getByRole('spinbutton').fill('3500')
  await editor.getByRole('combobox').last().click()
  await page.getByRole('option', { name: /按客户端 IP 分配|Client IP hash/, exact: true }).click()
  await editor.getByRole('tab').filter({ hasText: /目标后端|Backends/ }).click()
  const hosts = editor.getByRole('textbox')
  await hosts.nth(0).fill('primary.internal')
  await editor.getByRole('button', { name: /添加后端|Add backend/ }).click()
  await hosts.nth(1).fill('secondary.internal')
  const backendNumbers = editor.getByRole('spinbutton')
  await backendNumbers.nth(1).fill('3')
  await backendNumbers.nth(4).fill('7')
  await saveRoute(page)
  const route = routeOf(await readState(request), 'gateway-a', 'route-a')
  expect((route.rules as Record<string, unknown>[])[0]).toMatchObject({
    timeout_ms: 3500,
    balance_policy: 'ip_hash',
    backends: [
      { host: { kind: 'Host', host: 'primary.internal' }, weight: 3 },
      { host: { kind: 'Host', host: 'secondary.internal' }, weight: 7 },
    ],
  })
})

test('HTTP match-all stores null matches and the final rule cannot be removed', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /匹配条件|Match/ }).click()
  await editor.getByText(/匹配全部|Match all/).click()
  await editor.getByRole('button', { name: /移除|Remove/ }).first().click()
  await expect(editor).toContainText(/至少保留一条规则|Keep at least one rule/i)
  await saveRoute(page)
  expect((routeOf(await readState(request), 'gateway-a', 'route-a').rules as Record<string, unknown>[])).toMatchObject([
    { matches: null },
  ])
})

test('route quick examples overwrite the draft and save the old template payload', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await page.getByTestId('route-create').click()
  const editor = page.getByTestId('route-editor')
  await editor.getByTestId('route-name').locator('input').fill('template-guard')
  await editor.getByRole('tab').filter({ hasText: /高级 JSON|Advanced JSON/ }).click()
  await editor.getByTestId('route-json').locator('textarea').fill('{invalid')
  await editor.getByRole('button', { name: /API 路由|API route/ }).click()
  await expect(editor.getByTestId('route-template-confirm')).toHaveCount(0)
  await expect(editor.getByTestId('route-save')).toBeEnabled()
  await expect(editor.getByTestId('route-json').locator('textarea')).toHaveValue(/"route_name": "template-guard"[\s\S]*"priority": 100/)
  await editor.getByRole('button', { name: /静态文件|Static files/ }).click()
  await expect(editor.getByTestId('route-template-confirm')).toHaveCount(0)
  await saveRoute(page)
  const route = routeOf(await readState(request), 'gateway-a', 'template-guard')
  expect((route.rules as Record<string, unknown>[])[0].backends).toMatchObject([
    { host: { kind: 'File', path: '/var/www/spacegate-admin' }, port: null },
  ])
  await page.getByTestId('route-create').click()
  const k8sEditor = page.getByTestId('route-editor')
  await expect(k8sEditor.getByTestId('route-name').locator('input')).toHaveValue('new-route')
  await k8sEditor.getByTestId('route-name').locator('input').fill('template-k8s')
  await k8sEditor.getByRole('button', { name: /K8s 服务|K8s service/ }).click()
  await expect(k8sEditor.getByTestId('route-template-confirm')).toHaveCount(0)
  await saveRoute(page)
  expect((routeOf(await readState(request), 'gateway-a', 'template-k8s').rules as Record<string, unknown>[])[0].backends).toMatchObject([
    { host: { kind: 'K8sService', name: 'service-name', namespace: 'default' }, port: 80 },
  ])
})

test('route quick example directly replaces an existing route draft', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  const json = editor.getByTestId('route-json').locator('textarea')
  await editor.getByRole('button', { name: /静态文件|Static files/ }).click()
  await expect(editor.getByTestId('route-template-confirm')).toHaveCount(0)
  const appliedRoute = JSON.parse(await json.inputValue())
  expect(appliedRoute.route_name).toBe('route-a')
  expect(appliedRoute.rules[0].backends[0]).toMatchObject({ host: { kind: 'File', path: '/var/www/spacegate-admin' }, port: null })
  await saveRoute(page)
  expect(routeOf(await readState(request), 'gateway-a', 'route-a')).toMatchObject({ route_name: 'route-a', rules: [{ backends: [{ host: { kind: 'File', path: '/var/www/spacegate-admin' }, port: null }] }] })
})

test('route deletion requires confirmation and removes the selected route', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('button', { name: /删除|Delete/, exact: true }).first().click()
  await expect(editor).toContainText(/确认删除.*route-a|delete.*route-a/i)
  await editor.getByRole('button', { name: /取消|Cancel/ }).first().click()
  await expect(editor).toBeVisible()
  expect(record((await readState(request)).routes['gateway-a'])).toHaveProperty('route-a')
  await editor.getByRole('button', { name: /删除|Delete/, exact: true }).first().click()
  await editor.getByRole('button', { name: /删除|Delete/, exact: true }).last().click()
  await expect(editor).not.toBeVisible()
  expect(record((await readState(request)).routes['gateway-a'])).not.toHaveProperty('route-a')
})

test('Wasm plugin list keeps legacy titles, priority order and definition scope', async ({ page, request }) => {
  for (const [name, spec] of [
    ['low', { image_url: 'oci://example/low:v1', plugin_name: 'low', priority: 1 }],
    ['high', { image_url: 'oci://example/high:v1', plugin_name: 'high', display_name: 'Legacy authorizer', priority: 50 }],
    ['resource-binding', { image_url: 'oci://example/bound:v1', binding_scope: 'route', binding_owner: 'route-a', priority: 100 }],
    ['internal-queue', { image_url: 'oci://example/queue:v1', plugin_name: 'ai-gateway-queue', priority: 100 }],
  ] as const) {
    const state = await readState(request)
    expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=${name}`, { headers: { 'x-client-version': String(state.version) }, data: spec })).ok()).toBe(true)
  }
  await login(page, frontends.web)
  await page.getByTestId('nav-plugins').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  const cards = page.getByTestId('plugin-card')
  await expect(cards).toHaveCount(2)
  await expect(cards.first()).toContainText('Legacy authorizer')
  await expect(cards.first()).toContainText('oci://example/high:v1')
  await page.screenshot({ path: 'test-results/plugin-center-list.png' })
  await page.getByRole('searchbox').fill('Legacy authorizer')
  await expect(cards).toHaveCount(1)
  await expect(cards.first()).toContainText('high')
})

test('Wasm definition can be enabled and disabled on the current gateway', async ({ page, request }) => {
  const initial = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=demo`, { headers: { 'x-client-version': String(initial.version) }, data: { image_url: 'oci://example/demo' } })).ok()).toBe(true)
  await login(page, frontends.web)
  const gatewaySelector = page.getByTestId('gateway-context-select')
  await expect(gatewaySelector).toContainText('gateway-a')
  await page.getByTestId('nav-plugins').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  const card = page.getByTestId('plugin-card').filter({ hasText: 'demo' })
  await card.getByTestId('wasm-gateway-toggle').click()
  await expect(card.getByText(/当前网关已启用|Enabled on current gateway/)).toBeVisible()
  let state = await readState(request)
  const name = stableWasmBindingId('gateway', 'gateway-a-gateway', 'demo', 'gateway-a')
  expect(record(state.gateways['gateway-a']).plugins).toContainEqual({ code: 'wasm', kind: 'named', name, priority: 0 })
  expect(state.plugins.find(item => item.name === name)).toMatchObject({ spec: { binding_gateway: 'gateway-a', binding_scope: 'gateway', binding_base_plugin: 'demo', binding_config_mode: 'default' } })
  await card.getByTestId('wasm-gateway-toggle').click()
  await expect(card.getByText(/当前网关未启用|Disabled on current gateway/)).toBeVisible()
  state = await readState(request)
  expect(record(state.gateways['gateway-a']).plugins).not.toContainEqual({ code: 'wasm', kind: 'named', name, priority: 0 })
})

test('Wasm card recognizes scoped gateway bindings and preserves their configuration when reenabled', async ({ page, request }) => {
  let state = await readState(request)
  const name = stableWasmBindingId('gateway', 'gateway-a-gateway', 'demo', 'gateway-a')
  for (const [id, spec] of [
    ['demo', { image_url: 'oci://example/demo', plugin_config: { threshold: 5 } }],
    [name, { image_url: 'oci://example/demo', binding_gateway: 'gateway-a', binding_scope: 'gateway', binding_owner: 'gateway-a-gateway', binding_base_plugin: 'demo', plugin_config: { threshold: 99 } }],
  ] as const) {
    expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=${id}`, { headers: { 'x-client-version': String(state.version) }, data: spec })).ok()).toBe(true)
    state = await readState(request)
  }
  expect((await request.put(`${mockBaseUrl}/config/item/gateway-a/gateway`, {
    headers: { 'x-client-version': String(state.version) },
    data: { ...gatewayOf(state, 'gateway-a'), plugins: [{ code: 'wasm', kind: 'named', name, priority: 9 }, { code: 'wasm', kind: 'named', name: 'demo', priority: 1 }] },
  })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-plugins').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  const card = page.getByTestId('plugin-card').filter({ hasText: 'demo' })
  await expect(card).toContainText(/当前网关已启用|Enabled on current gateway/)
  await card.getByTestId('wasm-gateway-toggle').click()
  await expect(card).toContainText(/当前网关未启用|Disabled on current gateway/)
  state = await readState(request)
  expect(record(state.gateways['gateway-a']).plugins ?? []).toEqual([])
  expect(state.plugins.find(item => item.name === name)).toMatchObject({ spec: { plugin_config: { threshold: 99 } } })
  await card.getByTestId('wasm-gateway-toggle').click()
  await expect(card).toContainText(/当前网关已启用|Enabled on current gateway/)
  state = await readState(request)
  expect(record(state.gateways['gateway-a']).plugins).toEqual([{ code: 'wasm', kind: 'named', name, priority: 0 }])
  expect(state.plugins.find(item => item.name === name)).toMatchObject({ spec: { plugin_config: { threshold: 99 } } })
})

test('editing a legacy default-copy Wasm binding preserves its saved snapshot and reference', async ({ page, request }) => {
  let state = await readState(request)
  for (const [name, spec] of [
    ['demo', { image_url: 'oci://example/demo', plugin_config: { threshold: 5 } }],
    ['bind-4c95e8f4', { image_url: 'oci://example/demo', binding_scope: 'route', binding_owner: 'route-a-route', binding_base_plugin: 'demo', binding_config_mode: 'default', default_config: { threshold: 99 } }],
  ] as const) {
    expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=${name}`, { headers: { 'x-client-version': String(state.version) }, data: spec })).ok()).toBe(true)
    state = await readState(request)
  }
  expect((await request.put(`${mockBaseUrl}/config/item/gateway-a/route/item/route-a`, {
    headers: { 'x-client-version': String(state.version) },
    data: { ...routeOf(state, 'gateway-a', 'route-a'), plugins: [{ code: 'wasm', kind: 'named', name: 'bind-4c95e8f4', priority: 3 }] },
  })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('route-plugin-bindings').getByTestId('wasm-binding-edit').click()
  await page.getByTestId('wasm-binding-save').click()
  await expect(page.getByTestId('wasm-binding-editor')).not.toBeVisible()
  state = await readState(request)
  expect(state.plugins.find(item => item.name === 'bind-4c95e8f4')).toMatchObject({ spec: { plugin_config: { threshold: 99 } } })
  await editor.getByTestId('route-plugin-bindings').getByTestId('wasm-binding-edit').click()
  await page.getByTestId('wasm-copy-defaults').click()
  await page.getByTestId('wasm-binding-save').click()
  await expect(page.getByTestId('wasm-binding-editor')).not.toBeVisible()
  expect((await readState(request)).plugins.find(item => item.name === 'bind-4c95e8f4')).toMatchObject({ spec: { plugin_config: { threshold: 5 } } })
  await saveRoute(page)
  expect(routeOf(await readState(request), 'gateway-a', 'route-a').plugins).toEqual([{ code: 'wasm', kind: 'named', name: 'bind-4c95e8f4', priority: 3 }])
})

test('updating a Wasm definition refreshes bound sources and preserves their configuration', async ({ page, request }) => {
  const initial = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=demo`, { headers: { 'x-client-version': String(initial.version) }, data: { image_url: 'old', plugin_config: { base: true } } })).ok()).toBe(true)
  const baseState = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=bound`, { headers: { 'x-client-version': String(baseState.version) }, data: { image_url: 'old', binding_scope: 'route', binding_owner: 'owner', binding_base_plugin: 'demo', plugin_config: { own: true }, default_config: { own: true } } })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-plugins').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  await page.getByTestId('plugin-card').filter({ hasText: 'demo' }).getByRole('button', { name: /编辑|Edit/ }).click()
  const editor = page.getByTestId('plugin-editor')
  await expect(editor).toContainText(/display name.*shared|展示名称.*共享/i)
  await editor.getByTestId('wasm-definition-image').locator('input').fill('oci://example/new')
  await editor.getByTestId('plugin-save').click()
  await expect(editor).not.toBeVisible()
  expect((await readState(request)).plugins.find(plugin => plugin.name === 'bound')).toMatchObject({ spec: { image_url: 'oci://example/new', plugin_config: { own: true }, default_config: { own: true } } })
})

test('partial Wasm source synchronization reports the completed bindings', async ({ page, request }) => {
  for (const [name, spec] of [
    ['demo', { image_url: 'old' }],
    ['bound-a', { image_url: 'old', binding_scope: 'route', binding_owner: 'a', binding_base_plugin: 'demo', plugin_config: { own: 1 } }],
    ['bound-b', { image_url: 'old', binding_scope: 'route', binding_owner: 'b', binding_base_plugin: 'demo', plugin_config: { own: 2 } }],
  ] as const) {
    const state = await readState(request)
    expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=${name}`, { headers: { 'x-client-version': String(state.version) }, data: spec })).ok()).toBe(true)
  }
  await request.post(`${mockBaseUrl}/__fail-plugin-update?name=bound-b`)
  await login(page, frontends.web)
  await page.getByTestId('nav-plugins').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  await page.getByTestId('plugin-card').filter({ hasText: 'demo' }).getByRole('button', { name: /编辑|Edit/ }).click()
  const editor = page.getByTestId('plugin-editor')
  await editor.getByTestId('wasm-definition-image').locator('input').fill('oci://example/new')
  await editor.getByTestId('plugin-save').click()
  await expect(editor).not.toBeVisible()
  await expect(page.getByTestId('wasm-sync-warning')).toContainText(/1/)
  const state = await readState(request)
  expect(state.plugins.find(plugin => plugin.name === 'bound-a')).toMatchObject({ spec: { image_url: 'oci://example/new', plugin_config: { own: 1 } } })
  expect(state.plugins.find(plugin => plugin.name === 'bound-b')).toMatchObject({ spec: { image_url: 'old', plugin_config: { own: 2 } } })
})

test('custom Wasm flow uses six tabs and rebuilds runtime config when edited', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-plugins').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  await page.getByRole('button', { name: /添加自定义插件|Add custom plugin/ }).click()
  const editor = page.getByTestId('plugin-editor')
  await expect(editor.getByRole('tab')).toHaveCount(6)
  await expect(editor.getByRole('heading', { name: /运行时配置|Runtime configuration/ })).not.toBeVisible()
  await editor.getByLabel(/^(插件名称|Plugin name)(\s*\*)?$/).fill('Custom_Auth')
  await editor.getByLabel(/展示名称|Display name/).fill('Authorizer')
  await editor.getByTestId('wasm-definition-image').locator('input').fill('oci://example/auth:v1')
  await page.screenshot({ path: 'test-results/custom-wasm-definition.png' })
  await editor.getByRole('tab', { name: /默认配置|Default config/, exact: true }).click()
  await editor.getByTestId('wasm-default-config').locator('textarea').fill('false')
  await editor.getByRole('tab', { name: /匹配规则|Match rules/, exact: true }).click()
  await editor.getByTestId('wasm-match-rules').locator('textarea').fill('[{"domain":["api.example.com"],"config":{"allow":true}}]')
  await editor.getByTestId('plugin-save').click()
  await expect(editor).not.toBeVisible()
  const created = (await readState(request)).plugins.find(item => item.name === 'custom-auth')
  expect(created).toMatchObject({ code: 'wasm', kind: 'named', spec: { default_config: false, plugin_config: { _config_: false, _rules_: [{ domain: ['api.example.com'], config: { allow: true } }] } } })
  const card = page.getByTestId('plugin-card').filter({ hasText: 'Authorizer' })
  await expect(card).toBeVisible()
  await card.getByRole('button', { name: /编辑|Edit/ }).click()
  await expect(editor.getByLabel(/^(插件名称|Plugin name)(\s*\*)?$/)).toHaveAttribute('readonly')
  await editor.getByRole('tab', { name: /默认配置|Default config/, exact: true }).click()
  await editor.getByTestId('wasm-default-config').locator('textarea').fill('["changed"]')
  await editor.getByRole('tab', { name: /匹配规则|Match rules/, exact: true }).click()
  await editor.getByTestId('wasm-match-rules').locator('textarea').fill('[]')
  await editor.getByTestId('plugin-save').click()
  await expect(editor).not.toBeVisible()
  expect((await readState(request)).plugins.find(item => item.name === 'custom-auth')).toMatchObject({ spec: { default_config: ['changed'], plugin_config: { _config_: ['changed'] } } })
})

test('Wasm definition form creates a usable module source', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-plugins').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  await page.getByRole('button', { name: /添加自定义插件|Add custom plugin/ }).click()
  const editor = page.getByTestId('plugin-editor')
  await editor.getByTestId('wasm-definition-image').locator('input').fill('oci://registry.example/plugin:v1')
  await editor.getByTestId('wasm-phase').selectOption('AUTHZ')
  await editor.getByTestId('wasm-pull-policy').selectOption('Always')
  await editor.getByTestId('wasm-priority').locator('input').fill('25')
  await editor.getByTestId('wasm-fail-strategy').selectOption('fail_close')
  await editor.getByRole('tab', { name: /默认配置|Default config/, exact: true }).click()
  await editor.getByTestId('wasm-default-config').locator('textarea').fill('{"enabled": true}')
  await editor.getByRole('tab', { name: /高级参数|Advanced settings/, exact: true }).click()
  await editor.getByTestId('wasm-plugin-root-id').locator('input').fill('root-custom')
  await editor.getByTestId('wasm-plugin-vm-id').locator('input').fill('vm-custom')
  await editor.getByTestId('wasm-module-cache-key').locator('input').fill('artifact-v2')
  await editor.getByTestId('wasm-vm-pool-size').locator('input').fill('4')
  await editor.getByTestId('wasm-wait-vm-pool-size').locator('input').fill('2')
  await editor.getByTestId('wasm-clusters').locator('textarea').fill('{"prod":"cluster-a"}')
  await editor.getByTestId('wasm-limits').locator('textarea').fill('{"cpu":"500m"}')
  await editor.getByRole('tab', { name: /OCI 认证|OCI authentication/, exact: true }).click()
  await editor.getByTestId('wasm-oci-registry').locator('input').fill('registry.example.com')
  await editor.getByTestId('wasm-oci-username').locator('input').fill('robot')
  await editor.getByTestId('wasm-oci-password').locator('input').fill('secret-password')
  await editor.getByTestId('wasm-oci-bearer-token').locator('input').fill('secret-bearer')
  await editor.getByTestId('wasm-oci-identity-token').locator('input').fill('secret-identity')
  await editor.getByRole('tab', { name: /HTTP\(S\) 认证|HTTP\(S\) authentication/, exact: true }).click()
  await editor.getByTestId('wasm-add-http-header').click()
  await editor.getByRole('tab', { name: /HTTP\(S\) 认证|HTTP\(S\) authentication/, exact: true }).click()
  await editor.getByTestId('wasm-http-header-name').last().locator('input').fill('Authorization')
  await editor.getByTestId('plugin-save').click()
  await expect(editor.getByTestId('plugin-error-dialog')).toBeVisible()
  await editor.getByTestId('plugin-error-edit').click()
  await editor.getByRole('tab', { name: /HTTP\(S\) 认证|HTTP\(S\) authentication/, exact: true }).click()
  await editor.getByTestId('wasm-http-header-value').last().locator('input').fill('Bearer secret-header')
  await expect(editor.getByTestId('plugin-save')).toBeEnabled()
  await editor.getByRole('tab', { name: /匹配规则|Match rules/, exact: true }).click()
  const matchRules = editor.getByTestId('wasm-match-rules').locator('textarea')
  await matchRules.fill('{ invalid')
  await editor.getByTestId('plugin-save').click()
  await expect(editor.getByTestId('plugin-error-dialog')).toBeVisible()
  await editor.getByTestId('plugin-error-edit').click()
  await matchRules.fill('[{"domain":["api.example.com"],"config":{"enabled":true}}]')
  await editor.getByTestId('plugin-save').click()
  await expect(editor).not.toBeVisible()
  const plugin = (await readState(request)).plugins.find(item => item.name === 'custom-wasm-plugin')
  expect(plugin).toMatchObject({ code: 'wasm', spec: { category: 'custom', image_url: 'oci://registry.example/plugin:v1', plugin_name: 'custom-wasm-plugin', phase: 'AUTHZ', priority: 25, image_pull_policy: 'Always', fail_strategy: 'fail_close', default_config: { enabled: true }, plugin_config: { enabled: true, _rules_: [{ domain: ['api.example.com'], config: { enabled: true } }] }, match_rules: [{ domain: ['api.example.com'], config: { enabled: true } }], plugin_root_id: 'root-custom', plugin_vm_id: 'vm-custom', module_cache_key: 'artifact-v2', vm_pool_size: 4, wait_vm_pool_size: 2, clusters: { prod: 'cluster-a' }, limits: { cpu: '500m' }, oci_auth: { registry: 'registry.example.com', username: 'robot', password: 'secret-password', bearer_token: 'secret-bearer', identity_token: 'secret-identity' }, http_headers: { Authorization: 'Bearer secret-header' } } })
})

test('Wasm definition numeric fields enforce legacy minimum and maximum values', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-plugins').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  await page.getByRole('button', { name: /添加自定义插件|Add custom plugin/ }).click()
  const editor = page.getByTestId('plugin-editor')
  await editor.getByTestId('wasm-definition-image').locator('input').fill('oci://registry.example/bounds:v1')

  const priority = editor.getByTestId('wasm-priority').locator('input')
  await editor.getByRole('tab', { name: /高级参数|Advanced settings/, exact: true }).click()
  const vmPool = editor.getByTestId('wasm-vm-pool-size').locator('input')
  const waitPool = editor.getByTestId('wasm-wait-vm-pool-size').locator('input')
  await editor.getByRole('tab', { name: /插件定义|Plugin definition/, exact: true }).click()
  await priority.fill('100001')
  await editor.getByRole('tab', { name: /高级参数|Advanced settings/, exact: true }).click()
  await vmPool.fill('65')
  await waitPool.fill('65')
  await expect(priority).toHaveValue('100000')
  await expect(vmPool).toHaveValue('64')
  await expect(waitPool).toHaveValue('64')

  await editor.getByRole('tab', { name: /插件定义|Plugin definition/, exact: true }).click()
  await priority.fill('-100001')
  await editor.getByRole('tab', { name: /高级参数|Advanced settings/, exact: true }).click()
  await vmPool.fill('0')
  await waitPool.fill('-1')
  await expect(priority).toHaveValue('-100000')
  await expect(vmPool).toHaveValue('1')
  await expect(waitPool).toHaveValue('0')
  await editor.getByTestId('plugin-save').click()
  await expect(editor).not.toBeVisible()
  expect((await readState(request)).plugins.find(item => item.name === 'custom-wasm-plugin')).toMatchObject({ spec: { priority: -100000, vm_pool_size: 1, wait_vm_pool_size: 0 } })
})

test('editing a Wasm definition masks and trims secrets while preserving unknown OCI auth fields', async ({ page, request }) => {
  const initial = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=private-module`, {
    headers: { 'x-client-version': String(initial.version) },
    data: { category: 'custom', image_url: 'oci://registry.example/private:v1', plugin_name: 'private-module', oci_auth: { registry: 'registry.example.com', username: 'robot', password: 'old-password', custom_auth: 42 }, http_headers: { Authorization: 'Bearer old-header' } },
  })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-plugins').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  const card = page.getByTestId('plugin-card').filter({ hasText: 'private-module' })
  await card.getByRole('button', { name: /编辑|Edit/ }).click()
  const editor = page.getByTestId('plugin-editor')
  await editor.getByRole('tab', { name: /OCI 认证|OCI authentication/, exact: true }).click()
  const password = editor.getByTestId('wasm-oci-password').locator('input')
  await expect(password).toHaveAttribute('type', 'password')
  await password.fill('  updated-password  ')
  await editor.getByTestId('wasm-oci-registry').locator('input').fill(' registry.example.com ')
  await editor.getByRole('tab', { name: /HTTP\(S\) 认证|HTTP\(S\) authentication/, exact: true }).click()
  await editor.getByTestId('wasm-http-header-value').locator('input').fill(' Bearer updated-header ')
  await editor.getByTestId('plugin-save').click()
  await expect(editor).not.toBeVisible()
  expect((await readState(request)).plugins.find(item => item.name === 'private-module')).toMatchObject({ spec: { oci_auth: { registry: 'registry.example.com', password: 'updated-password', custom_auth: 42 }, http_headers: { Authorization: 'Bearer updated-header' } } })
})

test('clearing Wasm OCI credentials and editing header rows follows legacy normalization', async ({ page, request }) => {
  const initial = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=clear-auth-module`, {
    headers: { 'x-client-version': String(initial.version) },
    data: {
      category: 'custom',
      image_url: 'oci://registry.example/clear-auth:v1',
      plugin_name: 'clear-auth-module',
      oci_auth: { registry: 'registry.example.com', username: 'robot', password: 'old-password', bearer_token: 'old-bearer', identity_token: 'old-identity' },
      http_headers: { 'Authorization': 'Bearer old-token', 'X-Trace-Id': 'keep-this-header' },
    },
  })).ok()).toBe(true)

  await login(page, frontends.web)
  await page.getByTestId('nav-plugins').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  const card = page.getByTestId('plugin-card').filter({ hasText: 'clear-auth-module' })
  await card.getByRole('button', { name: /编辑|Edit/ }).click()
  const editor = page.getByTestId('plugin-editor')
  await editor.getByRole('tab', { name: /OCI 认证|OCI authentication/, exact: true }).click()

  for (const field of ['registry', 'username', 'password', 'bearer-token', 'identity-token'])
    await editor.getByTestId(`wasm-oci-${field}`).locator('input').fill('')

  await editor.getByRole('tab', { name: /HTTP\(S\) 认证|HTTP\(S\) authentication/, exact: true }).click()
  await editor.getByTestId('wasm-http-header-value').first().locator('input').fill(' Bearer first-token ')
  await editor.getByRole('tab', { name: /HTTP\(S\) 认证|HTTP\(S\) authentication/, exact: true }).click()
  await editor.getByTestId('wasm-add-http-header').click()
  await editor.getByRole('tab', { name: /HTTP\(S\) 认证|HTTP\(S\) authentication/, exact: true }).click()
  await editor.getByTestId('wasm-http-header-name').last().locator('input').fill('Authorization')
  await editor.getByRole('tab', { name: /HTTP\(S\) 认证|HTTP\(S\) authentication/, exact: true }).click()
  await editor.getByTestId('wasm-http-header-value').last().locator('input').fill(' Bearer last-token ')
  await editor.getByRole('tab', { name: /HTTP\(S\) 认证|HTTP\(S\) authentication/, exact: true }).click()
  await editor.getByTestId('wasm-add-http-header').click()
  await expect(editor.getByTestId('plugin-save')).toBeEnabled()
  await editor.getByTestId('plugin-save').click()
  await expect(editor).not.toBeVisible()

  const saved = (await readState(request)).plugins.find(item => item.name === 'clear-auth-module')
  expect(saved?.spec).not.toHaveProperty('oci_auth')
  expect(saved?.spec.http_headers).toEqual({ 'Authorization': 'Bearer last-token', 'X-Trace-Id': 'keep-this-header' })
})

test('editing a bound native plugin preserves its route binding', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bind').click()
  await savePluginBindingSelection(page, /Basic auth/, /Basic auth/)
  await editor.getByTestId('native-binding-edit').click()
  const plugin = page.getByTestId('plugin-editor')
  const json = plugin.locator('textarea').first()
  await json.fill('{"user": "updated"}')
  await plugin.getByTestId('plugin-save').click()
  await expect(plugin).not.toBeVisible()
  await saveRoute(page)
  const state = await readState(request)
  expect(state.plugins.find(item => item.code === 'basic' && item.name === 'basic-a')).toMatchObject({ spec: { user: 'updated' } })
  expect(routeOf(state, 'gateway-a', 'route-a').plugins).toEqual([{ code: 'basic', kind: 'named', name: 'basic-a', priority: 0 }])
})

test('bound native plugin details edit priority together with the shared instance', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bind').click()
  await savePluginBindingSelection(page, /Basic auth/, /Basic auth/)
  await editor.getByTestId('native-binding-edit').click()
  const plugin = page.getByTestId('plugin-editor')
  const priority = plugin.getByTestId('binding-priority').locator('input')
  await expect(priority).toBeVisible()
  await priority.fill('7')
  await plugin.getByTestId('plugin-save').click()
  await expect(plugin).not.toBeVisible()
  await saveRoute(page)
  expect(routeOf(await readState(request), 'gateway-a', 'route-a').plugins).toEqual([
    { code: 'basic', kind: 'named', name: 'basic-a', priority: 7 },
  ])
})

test('bound native plugin update does not bypass a stale route version', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bind').click()
  await savePluginBindingSelection(page, /Basic auth/, /Basic auth/)
  await request.post(`${mockBaseUrl}/__bump`)
  await editor.getByTestId('native-binding-edit').click()
  const plugin = page.getByTestId('plugin-editor')
  await plugin.locator('textarea').first().fill('{"unsafe": true}')
  await plugin.getByTestId('plugin-save').click()
  await expect(plugin.getByTestId('version-conflict')).toBeVisible()
  expect((await readState(request)).plugins.find(item => item.code === 'basic' && item.name === 'basic-a')).not.toMatchObject({ spec: { unsafe: true } })
})

test('changing a modified new route type directly replaces its draft', async ({ page }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await page.getByTestId('route-create').click()
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /高级 JSON|Advanced JSON/ }).click()
  const json = editor.getByTestId('route-json').locator('textarea')
  await json.fill(editJson(await json.inputValue(), (draft) => {
    draft.priority = 77
  }))
  await editor.getByRole('tab').filter({ hasText: /基础|Basic/ }).click()
  await editor.getByTestId('route-type-control').getByRole('combobox').click()
  await page.getByRole('option', { name: 'MCP 路由' }).click()
  await expect(editor.getByTestId('route-type-confirm')).toHaveCount(0)
  await expect(editor.getByRole('tab').filter({ hasText: /传输|Transport/ })).toBeVisible()
  await editor.getByRole('tab').filter({ hasText: /高级 JSON|Advanced JSON/ }).click()
  expect(JSON.parse(await json.inputValue())).toMatchObject({ kind: 'MCPRoute', route_name: 'new-route' })
})

test('route editor asks before discarding unsaved edits', async ({ page }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  const json = editor.getByTestId('route-json').locator('textarea')
  await json.fill(editJson(await json.inputValue(), (draft) => {
    draft.priority = 77
  }))
  await editor.getByRole('button', { name: /取消|Cancel/ }).last().click()
  await expect(editor.getByTestId('route-discard-confirm')).toBeVisible()
  await editor.getByTestId('route-discard-cancel').click()
  expect(record(JSON.parse(await json.inputValue())).priority).toBe(77)
  await editor.getByRole('button', { name: /取消|Cancel/ }).last().click()
  await editor.getByTestId('route-discard-apply').click()
  await expect(editor).not.toBeVisible()
})

test('gateway editor asks before discarding unsaved edits', async ({ page }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-gateways').click()
  await openGatewayEditor(page)
  const editor = page.getByTestId('gateway-editor')
  const json = editor.getByTestId('gateway-json').locator('textarea')
  await json.fill(editJson(await json.inputValue(), (draft) => {
    record(draft.parameters).redis_url = 'redis://changed'
  }))
  await editor.getByRole('button', { name: /取消|Cancel/ }).last().click()
  await expect(editor.getByTestId('gateway-discard-confirm')).toBeVisible()
  await editor.getByTestId('gateway-discard-cancel').click()
  await expect(editor).toBeVisible()
  await editor.getByRole('button', { name: /取消|Cancel/ }).last().click()
  await editor.getByTestId('gateway-discard-apply').click()
  await expect(editor).not.toBeVisible()
})

test('plugin editor asks before discarding unsaved configuration', async ({ page }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bind').click()
  await savePluginBindingSelection(page, /Basic auth/, /Basic auth/)
  await editor.getByTestId('native-binding-edit').click()
  const plugin = page.getByTestId('plugin-editor')
  await plugin.locator('textarea').first().fill('{"changed": true}')
  await plugin.getByRole('button', { name: /取消|Cancel/ }).last().click()
  await expect(plugin.getByTestId('plugin-discard-confirm')).toBeVisible()
  await plugin.getByTestId('plugin-discard-cancel').click()
  await expect(plugin.locator('textarea').first()).toHaveValue('{"changed": true}')
  await plugin.getByRole('button', { name: /取消|Cancel/ }).last().click()
  await plugin.getByTestId('plugin-discard-apply').click()
  await expect(plugin).not.toBeVisible()
})

test('Wasm binding editor protects unsaved YAML when closing', async ({ page, request }) => {
  const initial = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=demo`, { headers: { 'x-client-version': String(initial.version) }, data: { image_url: 'oci://example/demo' } })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
  await editor.getByTestId('route-plugin-bindings').getByTestId('plugin-bind').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  await savePluginBindingSelection(page, /demo/, /demo/, true)
  const binding = page.getByTestId('wasm-binding-editor')
  await binding.getByRole('tab', { name: 'YAML' }).click()
  await binding.locator('textarea').fill('limit: 8')
  await binding.getByRole('button', { name: /取消|Cancel/ }).click()
  await expect(binding.getByTestId('wasm-discard-confirm')).toBeVisible()
  await binding.getByTestId('wasm-discard-cancel').click()
  await expect(binding.locator('textarea')).toHaveValue('limit: 8')
  await binding.getByRole('button', { name: /取消|Cancel/ }).last().click()
  await binding.getByTestId('wasm-discard-apply').click()
  await expect(binding).not.toBeVisible()
})

test('route search and summaries cover names, hostnames, all match conditions, and backends', async ({ page, request }) => {
  const state = await readState(request)
  const original = routeOf(state, 'gateway-a', 'route-a')
  const rules = original.rules as Record<string, unknown>[]
  const firstRule = rules[0]
  const backends = firstRule.backends as Record<string, unknown>[]
  const secondBackend = { ...backends[0], host: { kind: 'Host', host: '10.0.0.2' }, port: 8081 }
  const updatedRoute = {
    ...original,
    hostnames: ['api.example.com'],
    rules: [{
      ...firstRule,
      matches: [{
        path: { kind: 'Prefix', value: '/api', replace: null },
        method: ['GET'],
        header: [{ kind: 'exact', name: 'x-client-mode', value: 'gold', replace: null }],
        query: [{ kind: 'exact', value: { key: 'region', value: 'west' } }],
      }],
      backends: [...backends, secondBackend],
    }, ...rules.slice(1)],
  }
  const update = await request.put(`${mockBaseUrl}/config/item/gateway-a/route/item/route-a`, {
    headers: { 'x-client-version': String(state.version) },
    data: updatedRoute,
  })
  expect(update.ok()).toBe(true)

  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  const routes = page.getByTestId('routes-page')
  await expect(routes.getByText('api.example.com', { exact: true }).first()).toBeVisible()
  await expect(routes).toContainText('127.0.0.1:9000  +1 more')
  const search = routes.getByRole('searchbox')
  for (const term of ['ROUTE-A', 'API.EXAMPLE.COM', '/api', 'GET', 'x-client-mode', 'gold', 'region', 'west', '127.0.0.1', '10.0.0.2']) {
    await search.fill(term)
    await expect(routes).toContainText('route-a')
  }
  await search.fill('missing-host')
  await expect(routes).not.toContainText('route-a')
  await page.setViewportSize({ width: 390, height: 844 })
  await search.fill('')
  await expect(routes.locator('p').filter({ hasText: 'api.example.com' })).toBeVisible()
})

test('route example overwrites a modified draft immediately', async ({ page }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  const json = editor.getByTestId('route-json').locator('textarea')
  await json.fill(editJson(await json.inputValue(), (draft) => {
    draft.priority = 77
  }))
  await editor.getByRole('button', { name: /API 路由|API route/ }).click()
  await expect(editor.getByTestId('route-template-confirm')).toHaveCount(0)
  expect(record(JSON.parse(await json.inputValue())).priority).toBe(100)
})

test('copying a route isolates its Wasm binding configuration', async ({ page, request }) => {
  let state = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=demo`, { headers: { 'x-client-version': String(state.version) }, data: { image_url: 'oci://example/demo' } })).ok()).toBe(true)
  state = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=bind-4c95e8f4`, { headers: { 'x-client-version': String(state.version) }, data: { image_url: 'oci://example/demo', binding_scope: 'route', binding_owner: 'route-a-route', binding_base_plugin: 'demo', binding_config_mode: 'yaml', plugin_config: { limit: 8 }, default_config: { limit: 8 } } })).ok()).toBe(true)
  state = await readState(request)
  const original = routeOf(state, 'gateway-a', 'route-a')
  expect((await request.put(`${mockBaseUrl}/config/item/gateway-a/route/item/route-a`, { headers: { 'x-client-version': String(state.version) }, data: { ...original, plugins: [{ code: 'wasm', kind: 'named', name: 'bind-4c95e8f4', priority: 3 }] } })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await page.locator('[data-testid="route-copy-route-a"]:visible').click()
  await saveRoute(page)
  state = await readState(request)
  const copied = routeOf(state, 'gateway-a', 'route-a-copy')
  const copiedBinding = record((copied.plugins as unknown[])[0])
  expect(copiedBinding.name).not.toBe('bind-4c95e8f4')
  expect(state.plugins.find(item => item.name === copiedBinding.name)).toMatchObject({ spec: { binding_owner: 'route-a-copy-route', plugin_config: { limit: 8 }, binding_config_mode: 'yaml' } })
  expect(routeOf(state, 'gateway-a', 'route-a').plugins).toEqual([{ code: 'wasm', kind: 'named', name: 'bind-4c95e8f4', priority: 3 }])
})

for (const mode of ['create', 'edit'] as const) {
  test(`Wasm conflict reload closes stale parent and child dialogs during ${mode}`, async ({ page, request }) => {
    let state = await readState(request)
    const seeds = [
      ['demo', { image_url: 'oci://example/demo' }],
      ...(mode === 'edit' ? [['bind-4c95e8f4', { binding_scope: 'route', binding_owner: 'route-a-route', binding_base_plugin: 'demo', plugin_config: {} }]] : []),
    ] as const
    for (const [name, spec] of seeds) {
      expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=${name}`, { headers: { 'x-client-version': String(state.version) }, data: spec })).ok()).toBe(true)
      state = await readState(request)
    }
    if (mode === 'edit') {
      expect((await request.put(`${mockBaseUrl}/config/item/gateway-a/route/item/route-a`, {
        headers: { 'x-client-version': String(state.version) },
        data: { ...routeOf(state, 'gateway-a', 'route-a'), plugins: [{ code: 'wasm', kind: 'named', name: 'bind-4c95e8f4', priority: 0 }] },
      })).ok()).toBe(true)
    }
    await login(page, frontends.web)
    await page.getByTestId('nav-routes').click()
    await openRouteEditor(page)
    const route = page.getByTestId('route-editor')
    await route.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
    const bindings = route.getByTestId('route-plugin-bindings')
    if (mode === 'create') {
      await bindings.getByTestId('plugin-bind').click()
      await savePluginBindingSelection(page, /demo/, /demo/, true)
    }
    else {
      await bindings.getByRole('button', { name: /编辑|Edit/, exact: true }).click()
    }
    const child = page.getByTestId('wasm-binding-editor')
    await expect(child.getByTestId('wasm-binding-save')).toBeEnabled()
    state = await readState(request)
    expect((await request.post(`${mockBaseUrl}/config/plugin?code=basic&kind=named&name=concurrent-change`, { headers: { 'x-client-version': String(state.version) }, data: {} })).ok()).toBe(true)
    await child.getByTestId('wasm-binding-save').click()
    await expect(child.getByTestId('wasm-error-dialog')).toBeVisible()
    await child.getByTestId('version-conflict-reload').click()
    await child.getByTestId('version-conflict-confirm').click()
    await expect(route).not.toBeVisible()
    await expect(child).not.toBeVisible()
    await expect(page.getByTestId('plugin-picker')).not.toBeVisible()
    await expect(page.getByTestId('route-create')).toBeEnabled()
    await openRouteEditor(page)
    await route.getByRole('tab').filter({ hasText: /插件链|Plugins/ }).click()
    await bindings.getByTestId('plugin-bind').click()
    const picker = page.getByTestId('plugin-picker')
    await picker.getByTestId('plugin-type-select').click()
    await page.getByRole('option').filter({ hasText: /Basic auth/ }).click()
    await picker.getByTestId('plugin-selection-mode-create').click()
    await expect(picker.getByTestId('plugin-editor')).toBeVisible()
  })
}

test('partially copied Wasm bindings require refresh before safely resuming', async ({ page, request }) => {
  let state = await readState(request)
  for (const [name, spec] of [
    ['demo', { image_url: 'oci://example/demo' }],
    ['old-route', { binding_scope: 'route', binding_owner: 'route-a-route', binding_base_plugin: 'demo', binding_config_mode: 'json', plugin_config: { value: 1 } }],
    ['old-rule', { binding_scope: 'rule', binding_owner: 'route-a-rule-1', binding_base_plugin: 'demo', binding_config_mode: 'json', plugin_config: { value: 2 } }],
  ] as const) {
    expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=${name}`, { headers: { 'x-client-version': String(state.version) }, data: spec })).ok()).toBe(true)
    state = await readState(request)
  }
  const original = routeOf(state, 'gateway-a', 'route-a')
  const rules = original.rules as Array<Record<string, unknown>>
  const copy = { ...original, plugins: [{ code: 'wasm', kind: 'named', name: 'old-route', priority: 0 }], rules: [{ ...rules[0], plugins: [{ code: 'wasm', kind: 'named', name: 'old-rule', priority: 0 }] }] }
  expect((await request.put(`${mockBaseUrl}/config/item/gateway-a/route/item/route-a`, { headers: { 'x-client-version': String(state.version) }, data: copy })).ok()).toBe(true)
  await request.post(`${mockBaseUrl}/__fail-binding-create?owner=route-a-copy-rule-1`)
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await page.locator('[data-testid="route-copy-route-a"]:visible').click()
  const editor = page.getByTestId('route-editor')
  await editor.getByTestId('route-save').click()
  await expect(editor.getByRole('alert').filter({ hasText: /已创建 1|Created 1/ })).toBeVisible()
  state = await readState(request)
  expect(routeOf(state, 'gateway-a', 'route-a-copy')).toEqual({})
  expect(state.plugins.filter(item => record(item.spec).binding_owner === 'route-a-copy-route')).toHaveLength(1)
  await request.post(`${mockBaseUrl}/__fail-binding-create`)
  await expect(editor.getByTestId('version-conflict')).toBeVisible()
  const attempts = state.versionedWriteAttempts
  await editor.getByTestId('route-error-edit').click()
  await editor.getByTestId('route-save').click()
  expect((await readState(request)).versionedWriteAttempts).toBe(attempts)
  await editor.getByTestId('version-conflict-reload').click()
  await editor.getByTestId('version-conflict-confirm').click()
  await expect(editor).not.toBeVisible()
  await expect(page.getByTestId('route-create')).toBeEnabled()
  await page.locator('[data-testid="route-copy-route-a"]:visible').click()
  await expect(editor).toBeVisible()
  await expect(editor.getByTestId('route-save')).toBeEnabled()
  await editor.getByTestId('route-save').click()
  await expect(editor).not.toBeVisible()
  state = await readState(request)
  expect(state.plugins.filter(item => record(item.spec).binding_owner === 'route-a-copy-route')).toHaveLength(1)
  expect(state.plugins.filter(item => record(item.spec).binding_owner === 'route-a-copy-rule-1')).toHaveLength(1)
  expect(routeOf(state, 'gateway-a', 'route-a-copy').route_name).toBe('route-a-copy')
})

test('renaming a route moves its full configuration to the new resource name', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /基础|Basic/ }).click()
  await editor.getByTestId('route-name').locator('input').fill('route-renamed')
  await editor.getByTestId('route-save').click()
  await expect(editor).not.toBeVisible()

  const state = await readState(request)
  expect(routeOf(state, 'gateway-a', 'route-a')).toEqual({})
  expect(routeOf(state, 'gateway-a', 'route-renamed')).toMatchObject({
    route_name: 'route-renamed',
    priority: 0,
    rules: [{ matches: [{ path: { kind: 'Prefix', value: '/api' } }] }],
  })
  await expect(page.getByTestId('routes-page')).toContainText('route-renamed')
})

test('partial route rename blocks retries until the actual routes are reloaded', async ({ page, request }) => {
  await request.post(`${mockBaseUrl}/__fail-rename-after-create`)
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)
  const editor = page.getByTestId('route-editor')
  await editor.getByRole('tab').filter({ hasText: /基础|Basic/ }).click()
  await editor.getByTestId('route-name').locator('input').fill('route-renamed')
  await editor.getByTestId('route-save').click()
  await expect(editor.getByTestId('version-conflict')).toBeVisible()
  await expect(editor.getByRole('alert').filter({ hasText: /重命名可能|rename may/ })).toBeVisible()
  const state = await readState(request)
  expect(routeOf(state, 'gateway-a', 'route-a').route_name).toBe('route-a')
  expect(routeOf(state, 'gateway-a', 'route-renamed').route_name).toBe('route-renamed')
  await editor.getByTestId('route-save').click()
  expect((await readState(request)).versionedWriteAttempts).toBe(state.versionedWriteAttempts)
})

test('route delete confirmation can be cancelled and then removes only the selected route', async ({ page, request }) => {
  await login(page, frontends.web)
  await page.getByTestId('nav-routes').click()
  await openRouteEditor(page)

  const editor = page.getByTestId('route-editor')
  await editor.getByRole('button', { name: /删除|Delete/ }).first().click()
  await expect(editor).toContainText(/确认删除.*route-a|Delete route route-a/i)
  await editor.getByRole('button', { name: /取消|Cancel/ }).first().click()
  expect(routeOf(await readState(request), 'gateway-a', 'route-a')).toHaveProperty('route_name', 'route-a')

  await editor.getByRole('button', { name: /删除|Delete/ }).first().click()
  await editor.getByRole('button', { name: /删除|Delete/ }).click()
  await expect(editor).not.toBeVisible()

  const state = await readState(request)
  expect(routeOf(state, 'gateway-a', 'route-a')).toEqual({})
  expect(state.routes['gateway-a']).not.toHaveProperty('route-a')
})

test('new gateway Wasm binding uses its draft name and prevents later name drift', async ({ page, request }) => {
  const initial = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=demo`, {
    headers: { 'x-client-version': String(initial.version) },
    data: { image_url: 'oci://example/demo', default_config: { threshold: 5 } },
  })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-gateways').click()
  await page.getByTestId('gateway-create').click()
  const editor = page.getByTestId('gateway-editor')
  await editor.getByTestId('gateway-name').locator('input').fill('gateway-b')
  await editor.getByTestId('plugin-bind').click()
  await savePluginBindingSelection(page, /demo/, /demo/, true)
  await page.getByTestId('wasm-binding-save').click()
  await expect(page.getByTestId('plugin-picker')).not.toBeVisible()
  const name = stableWasmBindingId('gateway', 'gateway-b-gateway', 'demo', 'gateway-b')
  expect((await readState(request)).plugins.find(item => item.name === name)).toMatchObject({ spec: { binding_gateway: 'gateway-b', binding_owner: 'gateway-b-gateway' } })
  await expect(editor.getByTestId('gateway-name').locator('input')).toHaveAttribute('readonly', '')
  await editor.getByTestId('gateway-import-file').setInputFiles({
    name: 'renamed.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ name: 'gateway-c', listeners: [], plugins: [] })),
  })
  await expect(editor.getByTestId('gateway-error-dialog')).toBeVisible()
  await editor.getByTestId('gateway-error-edit').click()
  await expect(editor.getByTestId('gateway-name').locator('input')).toHaveValue('gateway-b')
  await saveGateway(page)
  expect(gatewayOf(await readState(request), 'gateway-b').plugins).toEqual([{ code: 'wasm', kind: 'named', name, priority: 0 }])
  await page.getByRole('row').filter({ hasText: 'gateway-b' }).getByRole('button', { name: /编辑|Edit/, exact: true }).click()
  await expect(editor.getByTestId('gateway-name').locator('input')).toHaveValue('gateway-b')
  await editor.getByTestId('wasm-binding-edit').click()
  await expect(page.getByTestId('wasm-binding-editor')).toBeVisible()
  await expect(page.getByTestId('wasm-error-dialog')).not.toBeVisible()
  await page.getByTestId('wasm-binding-save').click()
  await expect(page.getByTestId('wasm-binding-editor')).not.toBeVisible()
  await saveGateway(page)
})

test('Wasm gateway toggle retains its saved instance when the parent write fails and reuses it on retry', async ({ page, request }) => {
  const initial = await readState(request)
  expect((await request.post(`${mockBaseUrl}/config/plugin?code=wasm&kind=named&name=demo`, {
    headers: { 'x-client-version': String(initial.version) },
    data: { image_url: 'oci://example/demo', default_config: { threshold: 5 } },
  })).ok()).toBe(true)
  await login(page, frontends.web)
  await page.getByTestId('nav-plugins').click()
  await page.getByRole('tab').filter({ hasText: /Wasm/ }).click()
  const card = page.getByTestId('plugin-card').filter({ hasText: 'demo' })
  await page.route('**/spacegate/gateway/upsert', route => route.abort('failed'), { times: 1 })
  await card.getByTestId('wasm-gateway-toggle').click()
  const feedback = page.getByTestId('wasm-gateway-error-dialog')
  await expect(feedback).toBeVisible()
  await expect(feedback).toContainText(/实例已保存|instance was saved/i)
  const beforeRetry = await readState(request)
  const name = stableWasmBindingId('gateway', 'gateway-a-gateway', 'demo', 'gateway-a')
  expect(beforeRetry.plugins.filter(item => item.name === name)).toHaveLength(1)
  expect(gatewayOf(beforeRetry, 'gateway-a').plugins ?? []).toEqual([])
  await feedback.getByTestId('wasm-gateway-error-edit').click()
  await card.getByTestId('wasm-gateway-toggle').click()
  await expect(card).toContainText(/当前网关已启用|Enabled on current gateway/)
  const afterRetry = await readState(request)
  expect(afterRetry.plugins.filter(item => item.name === name)).toHaveLength(1)
  expect(afterRetry.version).toBe(beforeRetry.version + 1)
  expect(gatewayOf(afterRetry, 'gateway-a').plugins).toEqual([{ code: 'wasm', kind: 'named', name, priority: 0 }])
})
