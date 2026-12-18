import type { NativeQueueRequest } from 'spacegate-admin-contract'
import * as m from '../paraglide/messages.js'

/** 展示真实请求时间；旧记录缺失时不使用更新时间冒充。@example requestTimeLabel(null, 'zh-CN') */
export function requestTimeLabel(timestamp: number | null | undefined, locale: string): string {
  if (timestamp === null || timestamp === undefined || !Number.isFinite(timestamp) || timestamp <= 0)
    return '—'
  const date = new Date(timestamp)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString(locale, { hour12: false })
}

/** 管理错误映射为可操作说明，保留稳定码便于诊断。@example queueError('queue_management_disabled') */
export function queueError(code: string): string {
  const messages: Record<string, () => string> = {
    queue_legacy_body_target_changed: m.native_q_legacy_target_changed,
    queue_no_binding: m.native_q_no_binding,
    queue_plugin_not_found: m.native_q_targets_plugin_missing,
    queue_targets_readonly: m.native_q_targets_readonly,
    queue_targets_invalid: m.native_q_targets_error_invalid,
    queue_targets_unavailable: m.native_q_targets_error_unavailable,
    queue_targets_conflict: m.native_q_targets_error_conflict,
    queue_targets_changed: m.native_q_targets_changed,
    queue_targets_not_allowed: m.native_q_targets_error_not_allowed,
    queue_target_gateway_unavailable: m.native_q_targets_error_gateway,
    queue_targets_save_unknown: m.native_q_targets_save_unknown,
    queue_disabled: m.native_q_queue_disabled,
    queue_management_disabled: m.native_q_management_disabled,
    queue_target_not_configured: m.native_q_no_target,
    queue_management_not_configured: m.native_q_credentials,
    queue_namespace_not_found: m.native_q_unregistered,
    queue_upstream_unavailable: m.native_q_unreachable,
    queue_redis_unavailable: m.native_q_unreachable,
    queue_management_unauthorized: m.native_q_forbidden,
    queue_management_forbidden: m.native_q_forbidden,
    queue_state_conflict: m.native_q_conflict,
    queue_config_conflict: m.native_q_conflict,
    queue_configuration_changed: m.native_q_conflict,
    queue_invalid_request: m.native_q_invalid,
    queue_command_unknown: m.native_q_command_unknown,
    queue_bootstrap_completed: m.native_q_bootstrap_completed,
    queue_purge_busy: m.native_q_err_purge_busy,
    queue_recovery_required: m.native_q_err_recovery_required,
    queue_recovery_busy: m.native_q_err_recovery_busy,
    queue_recovery_body_pending: m.native_q_err_recovery_body_pending,
    queue_recovery_unknown_requests: m.native_q_err_recovery_unknown_requests,
    queue_recovery_scan_limit: m.native_q_err_recovery_scan_limit,
    queue_body_unavailable: m.native_q_err_body_unavailable,
    queue_body_budget_exhausted: m.native_q_err_body_budget,
  }
  return `${(messages[code] ?? m.native_q_error)()} (${code})`
}

/** 列表优先显示失联/取消中，筛选项只传phase以保留原阶段。@example phaseLabel('waiting', request) */
export function phaseLabel(phase: NativeQueueRequest['phase'], state?: Pick<NativeQueueRequest, 'status_stale' | 'cancel_requested'>): string {
  if (state?.status_stale)
    return m.native_q_status_stale()
  if (state?.cancel_requested && phase !== 'terminal')
    return m.native_q_cancel_requested()
  return ({ receiving: m.native_q_receiving, storing: m.native_q_storing, ready: m.native_q_ready, waiting: m.native_q_waiting, preparing: m.native_q_preparing, granted: m.native_q_granted, running: m.native_q_running, terminal: m.native_q_terminal })[phase]()
}

/** 执行结果只翻译展示；失联或远端结果未知时不伪造确定结果。@example outcomeLabel('succeeded') */
export function outcomeLabel(value: NativeQueueRequest['outcome'], uncertain = false): string {
  if (uncertain)
    return m.native_q_result_unknown()
  if (!value)
    return '—'
  const labels: Record<string, () => string> = {
    succeeded: m.native_q_result_succeeded,
    upstream_error: m.native_q_result_upstream_error,
    cancelled: m.native_q_result_cancelled,
    timed_out: m.native_q_result_timed_out,
    rejected: m.native_q_result_rejected,
    failed: m.native_q_result_failed,
    owner_lost: m.native_q_status_stale,
    unknown: m.native_q_result_unknown,
  }
  return labels[value]?.() ?? value
}

/** 正文清理与执行结果分别展示，清理完成不代表模型执行成功。@example cleanupLabel('complete') */
export function cleanupLabel(value: string): string {
  const labels: Record<string, () => string> = {
    not_required: m.native_q_cleanup_not_required,
    pending: m.native_q_cleanup_pending,
    complete: m.native_q_cleanup_complete,
    failed: m.native_q_cleanup_failed,
  }
  return labels[value]?.() ?? value
}
