import type { Page } from '@playwright/test'
import process from 'node:process'
import { expect, test } from '@playwright/test'

const upstream = process.env.MOCK_UPSTREAM_BASE_URL || `http://127.0.0.1:${process.env.MOCK_UPSTREAM_PORT || '3998'}`
const web = process.env.HAI_E2E_WEB_URL || 'http://127.0.0.1:4173'

/** 通过真实登录和加密 API 打开目标编辑器，数据只来自本轮独立夹具。 */
async function openTargets(page: Page) {
  await page.goto(web)
  await page.locator('#login-username').fill('admin')
  await page.getByTestId('login-form').locator('input[type="password"]').fill(process.env.E2E_ADMIN_PASSWORD || 'Scaffold-test-Admin123!')
  await page.getByTestId('login-form').getByRole('button', { name: /登录|Sign in|Login|Log in/i }).click()
  await expect(page.getByTestId('logout')).toBeVisible()
  const later = page.getByTestId('guide-later')
  await later.waitFor({ state: 'visible', timeout: 2000 }).catch(() => undefined)
  if (await later.isVisible())
    await later.click()
  await page.getByTestId('nav-ai-queue').click()
  await page.getByTestId('native-queue-target-settings-open').click()
  await expect(page.getByTestId('native-queue-target-mode')).toBeVisible()
  await expect(page.locator('#queue-target-runtime-0')).toHaveValue('')
}

test.beforeEach(async ({ request }) => {
  await request.post(`${upstream}/__reset`)
  await request.post(`${upstream}/__native-queue`)
})

if (process.env.HAI_E2E_NATIVE_QUEUE_TARGET_MODE === 'database') {
  test('database targets use environment fallback until saved and retain drafts on conflict', async ({ page, browser }) => {
    // 两个独立登录会话包含两次页面及加密初始化，断言仍使用默认超时。
    test.setTimeout(60_000)
    await openTargets(page)
    const form = page.getByTestId('native-queue-target-settings')
    await expect(form).toContainText(/尚无覆盖|No database override/)
    const other = await browser.newPage()
    try {
      await openTargets(other)
      await page.locator('#queue-target-id-0').fill('fixture-copy')
      await form.getByRole('button', { name: /保存目标|Save targets/, exact: true }).click()
      await expect(form).toContainText(/目标已保存|Targets saved/)
      await other.locator('#queue-target-id-0').fill('conflicting-draft')
      await other.getByRole('dialog').getByRole('button', { name: /保存目标|Save targets/, exact: true }).click()
      await expect(other.getByRole('dialog')).toContainText('queue_targets_conflict')
      await expect(other.locator('#queue-target-id-0')).toHaveValue('conflicting-draft')
      for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: 900 })
        expect(await page.getByRole('dialog').evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
      }
    }
    finally {
      await other.close()
    }
  })

  test('database targets persist an empty override and reconnect after restoration', async ({ page }) => {
    // 单独验证多轮保存与重读，避免并发编辑场景占用此流程的预算。
    test.setTimeout(60_000)
    await openTargets(page)
    const form = page.getByTestId('native-queue-target-settings')
    await form.getByRole('button', { name: /移除此目标|Remove this target/ }).click()
    await expect(form).toContainText(/保存空列表|Saving an empty list/)
    await form.getByRole('button', { name: /保存目标|Save targets/, exact: true }).click()
    await expect(form).toContainText(/目标已保存|Targets saved/)
    await form.getByRole('button', { name: /重新加载|Reload/ }).click()
    await expect(form.locator('fieldset')).toHaveCount(0)
    await expect(form).not.toContainText(/尚无覆盖|No database override/)
    await form.getByRole('button', { name: /取消|Cancel/, exact: true }).click()
    await expect(page.getByTestId('native-queue-blocked')).toContainText(/管理目标|management target|実行先|目标/)

    // 恢复本轮夹具目标，验证无需重启服务即可继续读取队列。
    await page.getByTestId('native-queue-target-settings-open').click()
    await page.getByRole('dialog').getByRole('button', { name: /添加目标|Add target/ }).click()
    await page.locator('#queue-target-id-0').fill('fixture')
    await page.getByRole('dialog').getByRole('button', { name: /保存目标|Save targets/, exact: true }).click()
    await expect(page.getByRole('dialog')).toContainText(/目标已保存|Targets saved/)
    await page.getByRole('dialog').getByRole('button', { name: /取消|Cancel/, exact: true }).click()
    await expect(page.getByTestId('native-queue-state')).toContainText(/可用|Healthy/)
  })
}
else {
  test('default environment targets remain read-only and show the effective source', async ({ page }, info) => {
    await openTargets(page)
    const form = page.getByTestId('native-queue-target-settings')
    await expect(form).toContainText(/只读|read-only/)
    await expect(page.locator('#queue-target-id-0')).toBeDisabled()
    await expect(form.getByRole('button', { name: /保存目标|Save targets/, exact: true })).toHaveCount(0)
    await expect(page.locator('#queue-target-id-0')).toHaveValue('fixture')
    await page.setViewportSize({ width: 390, height: 844 })
    expect(await page.getByRole('dialog').evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: info.outputPath('targets-environment-390.png'), fullPage: true })
  })
}
