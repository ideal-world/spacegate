import { afterEach, expect, it, vi } from 'vitest'
import { buildMiniHealthRows, startMiniHealthPolling, summarizeMiniHealth } from '../miniprogram/lib/health-poll'

afterEach(() => vi.useRealTimers())

it('summarizes total and online instances from the health map', () => {
  expect(summarizeMiniHealth({ a: true, b: false, c: true })).toEqual({ total: 3, online: 2 })
})

it('builds an overview health row for every discovered instance, including unknown and offline states', () => {
  expect(buildMiniHealthRows(['a', 'b', 'c'], { a: true, b: false })).toEqual([
    { name: 'a', online: true },
    { name: 'b', online: false },
    { name: 'c', online: false },
  ])
})

it('runs native health refreshes every five seconds and stops on page hide', async () => {
  vi.useFakeTimers()
  const refresh = vi.fn()
  const stop = startMiniHealthPolling(refresh)

  await vi.advanceTimersByTimeAsync(4999)
  expect(refresh).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(refresh).toHaveBeenCalledTimes(1)

  stop()
  await vi.advanceTimersByTimeAsync(5000)
  expect(refresh).toHaveBeenCalledTimes(1)
})
