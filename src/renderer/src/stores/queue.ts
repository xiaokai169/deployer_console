import { defineStore } from 'pinia'
import type {
  LocalTaskMatch,
  PublishQueueSnapshot,
  PublishTask,
  PublishTaskEnqueuePayload,
  PublishTaskEnqueueResult,
  PublishTaskStatus,
  PublishTaskStatusUpdateResult,
  QueueAgent,
  QueueListenerConfig
} from '@shared/types'

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function sortByRequestedAt(tasks: PublishTask[]): PublishTask[] {
  return [...tasks].sort((a, b) => (b.requestedAt || '').localeCompare(a.requestedAt || ''))
}

export const useQueueStore = defineStore('queue', {
  state: () => ({
    snapshot: null as PublishQueueSnapshot | null,
    loading: false,
    error: '',
    subscriptionId: 0,
    previewTaskId: '',
    preview: null as LocalTaskMatch | null,
    previewLoading: false
  }),
  getters: {
    local(state): PublishQueueSnapshot['local'] | null {
      return state.snapshot?.local ?? null
    },
    listener(): QueueListenerConfig {
      return this.local?.listener ?? { enabled: false, intervalSec: 15 }
    },
    agents(state): QueueAgent[] {
      return state.snapshot?.agents ?? []
    },
    /** 服务器任务 + 本机任务，按发起时间倒序 */
    allTasks(state): PublishTask[] {
      return sortByRequestedAt([
        ...(state.snapshot?.tasks ?? []),
        ...(state.snapshot?.localTasks ?? [])
      ])
    },
    /** 我发布的任务（按本机 machineId 匹配，旧数据回退 hostname + operator） */
    myTasks(state): PublishTask[] {
      const local = state.snapshot?.local
      if (!local) return []
      return sortByRequestedAt(
        [
          ...(state.snapshot?.tasks ?? []),
          ...(state.snapshot?.localTasks ?? [])
        ].filter((task) =>
          task.sender.machineId
            ? task.sender.machineId === local.machineId
            : task.sender.hostname === local.hostname && task.sender.operator === local.operator
        )
      )
    },
    /** 未结束的任务数量（发布 / 执行中），用于顶栏角标 */
    activeCount(state): number {
      return [
        ...(state.snapshot?.tasks ?? []),
        ...(state.snapshot?.localTasks ?? [])
      ].filter((task) => task.status === 'published' || task.status === 'running').length
    }
  },
  actions: {
    async refresh(): Promise<void> {
      this.loading = true
      try {
        this.snapshot = await window.api.getQueueState()
        this.error = ''
      } catch (err) {
        this.error = err instanceof Error ? err.message : String(err)
      } finally {
        this.loading = false
      }
    },
    bind(): void {
      if (this.subscriptionId) return
      this.subscriptionId = window.api.onQueueChanged(() => {
        void this.refresh()
      })
      void this.refresh()
    },
    unbind(): void {
      if (!this.subscriptionId) return
      window.api.off(this.subscriptionId)
      this.subscriptionId = 0
    },
    async saveListener(config: QueueListenerConfig): Promise<QueueListenerConfig> {
      const saved = await window.api.saveQueueListener(plain(config))
      await this.refresh()
      return saved
    },
    async enqueue(payload: PublishTaskEnqueuePayload): Promise<PublishTaskEnqueueResult> {
      const result = await window.api.enqueuePublishTask(plain(payload))
      await this.refresh()
      return result
    },
    async previewTask(taskId: string): Promise<LocalTaskMatch> {
      this.previewTaskId = taskId
      this.preview = null
      this.previewLoading = true
      try {
        this.preview = await window.api.previewTaskLocal(taskId)
        return this.preview
      } catch (err) {
        const fallback: LocalTaskMatch = {
          ok: false,
          reason: err instanceof Error ? err.message : String(err),
          details: []
        }
        this.preview = fallback
        return fallback
      } finally {
        this.previewLoading = false
      }
    },
    clearPreview(): void {
      this.previewTaskId = ''
      this.preview = null
    },
    /** 手动调整任务状态（发布重新排队 / 完成 / 失败） */
    async updateTaskStatus(
      taskId: string,
      status: PublishTaskStatus
    ): Promise<PublishTaskStatusUpdateResult> {
      const result = await window.api.updatePublishTaskStatus(taskId, status)
      await this.refresh()
      return result
    }
  }
})
