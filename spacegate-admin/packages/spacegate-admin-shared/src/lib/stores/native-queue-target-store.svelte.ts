import type { NativeQueueTarget, NativeQueueTargetSettings } from 'spacegate-admin-contract'
import { NativeQueueTargetSaveInputSchema } from 'spacegate-admin-contract'
import { managementApi } from '../api/api-client.js'

/**
 * 全局连接目标草稿；加载失败和修订冲突保留用户输入，保存失败不更新所见修订号。
 * @example const store = new NativeQueueTargetStore(); await store.load(); store.draft = []; await store.save(); store.dispose()
 */
export class NativeQueueTargetStore {
  /** 最后一次确认的服务端设置。 */
  settings = $state<NativeQueueTargetSettings | null>(null)
  /** 所有网关的完整草稿，仅含 Secret 引用。 */
  draft = $state<NativeQueueTarget[]>([])
  loading = $state(false)
  saving = $state(false)
  error = $state('')
  saved = $state(false)
  private loadFailed = $state(false)
  private generation = 0
  private disposed = false
  private controller = new AbortController()

  /** 数据库模式且已确认设置时才能编辑；网络失败后先重新加载。@example if (store.editable) store.draft = [] */
  get editable() { return this.settings?.mode === 'database' && !this.loading && !this.saving && !this.loadFailed && !this.disposed }

  /** 显式重新加载会替换草稿；失败保留草稿，旧响应失效。@example await store.load() */
  async load() {
    if (this.saving || this.disposed)
      return
    this.controller.abort()
    this.controller = new AbortController()
    const generation = ++this.generation
    this.loading = true
    this.error = ''
    this.saved = false
    try {
      const result = await managementApi.spacegate.nativeQueue.targets.get({}, { signal: this.controller.signal })
      if (this.disposed || generation !== this.generation)
        return
      this.loadFailed = !result.success
      if (result.success)
        this.apply(result.data)
      else
        this.error = result.error.message
    }
    catch {
      if (!this.disposed && generation === this.generation) {
        this.loadFailed = true
        this.error = 'queue_targets_unavailable'
      }
    }
    finally {
      if (generation === this.generation)
        this.loading = false
    }
  }

  /** 仅保存已观察修订号；空数组会明确提交。连接中断时结果未知，需要重新读取。@returns 服务端确认成功时为 true。@example if (await store.save()) refreshQueue() */
  async save(): Promise<boolean> {
    if (!this.editable || !this.settings)
      return false
    const targets = this.draft.map(({ runtimeGateway, ...target }) => ({ ...target, ...(runtimeGateway?.trim() ? { runtimeGateway: runtimeGateway.trim() } : {}) }))
    const input = NativeQueueTargetSaveInputSchema.safeParse({ revision: this.settings.revision, targets })
    if (!input.success) {
      this.error = 'queue_targets_invalid'
      return false
    }
    this.saving = true
    this.saved = false
    this.error = ''
    try {
      const result = await managementApi.spacegate.nativeQueue.targets.save(input.data, { signal: this.controller.signal })
      if (this.disposed)
        return false
      if (!result.success) {
        this.error = result.error.message
        return false
      }
      this.apply(result.data)
      this.saved = true
      return true
    }
    catch {
      if (!this.disposed)
        this.error = 'queue_targets_save_unknown'
      return false
    }
    finally {
      this.saving = false
    }
  }

  private apply(settings: NativeQueueTargetSettings) {
    this.settings = settings
    this.draft = settings.targets.map(target => ({ ...target }))
  }

  /** 组件卸载时取消读取并使旧响应失效；不把中断当作服务端回滚。@example store.dispose() */
  dispose() {
    this.disposed = true
    this.generation++
    this.controller.abort()
  }
}
