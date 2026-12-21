import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ currentUser: vi.fn(), updateProfile: vi.fn(), changePassword: vi.fn(), logout: vi.fn() }))
vi.mock('../miniprogram/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../miniprogram/lib/api')>()
  return { ...actual, ...api }
})

interface ProfilePage {
  data: Record<string, unknown>
  setData: (patch: Record<string, unknown>) => void
  onLocaleChange: (event: { detail: { value: string } }) => Promise<void>
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.resetModules()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

it('switches miniapp profile language immediately and syncs the selected locale preference', async () => {
  api.updateProfile.mockRejectedValue(new Error('preference unavailable'))
  let page: ProfilePage | undefined
  vi.stubGlobal('Page', (options: ProfilePage) => {
    page = options
  })
  const showToast = vi.fn()
  vi.stubGlobal('wx', { showToast, setNavigationBarTitle: vi.fn() })
  const i18n = await import('../miniprogram/lib/i18n')
  i18n.setLocale('zh-CN')
  await import('../miniprogram/pages/profile/index')
  if (!page)
    throw new Error('profile page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)

  await target.onLocaleChange({ detail: { value: '1' } })

  expect(api.updateProfile).toHaveBeenCalledWith({ locale: 'en-US' })
  expect(i18n.getLocale()).toBe('en-US')
  expect(target.data.localeIndex).toBe(1)
  expect((target.data.labels as Record<string, string>).mini_nav_profile).toBe(i18n.t('mini_nav_profile'))
  expect((target.data.locales as Array<{ value: string }>).map(option => option.value)).toEqual(i18n.localeOptions().map(option => option.value))
  expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'The operation could not be completed. Please try again.' }))
})

it('shows the localized success notice after the selected language preference is saved', async () => {
  api.updateProfile.mockResolvedValue({})
  let page: ProfilePage | undefined
  vi.stubGlobal('Page', (options: ProfilePage) => {
    page = options
  })
  const showToast = vi.fn()
  vi.stubGlobal('wx', { showToast, setNavigationBarTitle: vi.fn() })
  const i18n = await import('../miniprogram/lib/i18n')
  await import('../miniprogram/pages/profile/index')
  if (!page)
    throw new Error('profile page was not registered')
  const target = page
  target.setData = patch => Object.assign(target.data, patch)

  await target.onLocaleChange({ detail: { value: '2' } })

  expect(api.updateProfile).toHaveBeenCalledWith({ locale: 'ja-JP' })
  expect(i18n.getLocale()).toBe('ja-JP')
  expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: '言語を切り替えました' }))
})
