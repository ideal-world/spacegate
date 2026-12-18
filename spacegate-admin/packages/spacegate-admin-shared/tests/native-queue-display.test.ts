import { describe, expect, it } from 'vitest'
import * as m from '../src/lib/paraglide/messages.js'
import { phaseLabel, requestTimeLabel } from '../src/lib/spacegate/native-queue.js'

describe('native queue stage presentation', () => {
  it('shows only a recorded request time and leaves legacy or invalid timestamps unknown', () => {
    expect(requestTimeLabel(undefined, 'zh-CN')).toBe('—')
    expect(requestTimeLabel(null, 'zh-CN')).toBe('—')
    expect(requestTimeLabel(Number.NaN, 'zh-CN')).toBe('—')
    expect(requestTimeLabel(-1, 'zh-CN')).toBe('—')
    const timestamp = Date.UTC(2026, 10, 22, 12, 34, 56)
    expect(requestTimeLabel(timestamp, 'zh-CN')).toBe(new Date(timestamp).toLocaleString('zh-CN', { hour12: false }))
  })
  it('shows stale status instead of presenting the old phase as current', () => {
    expect(phaseLabel('receiving', { status_stale: true, cancel_requested: false })).toBe(m.native_q_status_stale())
    expect(phaseLabel('running', { status_stale: true, cancel_requested: true })).toBe(m.native_q_status_stale())
  })

  it('keeps cancellation pending distinct from a confirmed terminal result', () => {
    expect(phaseLabel('waiting', { cancel_requested: true })).toBe(m.native_q_cancel_requested())
    expect(phaseLabel('terminal', { cancel_requested: true })).toBe(m.native_q_terminal())
    expect(phaseLabel('running')).toBe(m.native_q_running())
  })
})
