import { afterEach, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ login: vi.fn(), loginWithLdap: vi.fn() }))
vi.mock('../miniprogram/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../miniprogram/lib/api')>()
  return { ...actual, login: api.login, loginWithLdap: api.loginWithLdap }
})

interface LoginPage {
  data: Record<string, unknown>
  setData: (patch: Record<string, unknown>) => void
  onSubmit: () => Promise<void>
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
  vi.clearAllMocks()
})

it('submits the configured credential login mode and reports unauthorized credentials', async () => {
  vi.resetModules()
  let page: LoginPage | undefined
  vi.stubGlobal('Page', (options: LoginPage) => {
    page = options
  })
  api.login.mockRejectedValue(new Error('unauthorized'))
  const navigate = vi.fn()
  vi.stubGlobal('wx', { reLaunch: navigate })
  await import('../miniprogram/pages/login/index')
  if (!page)
    throw new Error('login page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)
  target.setData({ identifier: ' admin ', password: 'secret', ldapMode: false })

  await target.onSubmit()

  expect(api.login).toHaveBeenCalledWith('admin', 'secret')
  expect(target.data.error).toBeTruthy()
  expect(target.data.loading).toBe(false)
  expect(navigate).not.toHaveBeenCalled()
})
