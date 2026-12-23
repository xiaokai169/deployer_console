import { defineStore } from 'pinia'
import type {
  DiffPayload,
  DiffResult,
  JobDonePayload,
  JobKind,
  JobSource,
  JobState,
  LogEntry,
  LogLevel,
  ProgressPayload,
  StartJobResult,
  StagePayload,
  TargetProgress,
  TargetProgressPayload
} from '@shared/types'
import { useProjectStore } from './project'

type LogFilter = 'all' | 'info' | 'warn' | 'error' | 'cmd'

let bound = false
let subscriptions: number[] = []
let localLogSeq = 0

const MAX_LOGS = 3000
const IDLE_STATE: JobState = { kind: null, status: 'idle', stage: '', percent: 0, text: '空闲' }

interface LastStartArgs {
  kind: JobKind
  environmentIds: string[]
  releaseName?: string
  snapshotId?: string
  /** 远程构建的来源（本地构建为 undefined） */
  source?: JobSource
}

function localTime(): string {
  const now = new Date()
  return [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':')
}

function idleFor(projectId: string): JobState {
  return { ...IDLE_STATE, projectId }
}

/**
 * 任务状态按项目分组保存：
 * 主进程允许不同项目并行执行任务，界面只展示当前项目的状态与日志，
 * 切换项目时看到的始终是该项目自己的任务，互不串台。
 */
export const useJobStore = defineStore('job', {
  state: () => ({
    statesByProject: {} as Record<string, JobState>,
    /** 每目标（环境 ID）独立进度，按项目隔离 */
    targetProgressByProject: {} as Record<string, Record<string, TargetProgress>>,
    logsByProject: {} as Record<string, LogEntry[]>,
    diffByProject: {} as Record<string, Record<string, DiffResult>>,
    lastDiffByProject: {} as Record<string, DiffResult | null>,
    /** 已发出取消指令、但任务尚未结束的项目 */
    cancelingByProject: {} as Record<string, boolean>,
    /** 每个项目最近一次启动的任务参数，失败或取消后可一键重试 */
    lastStartByProject: {} as Record<string, LastStartArgs | undefined>,
    logFilter: 'all' as LogFilter
  }),
  getters: {
    /** 当前项目 */
    projectId(): string | null {
      return useProjectStore().currentId
    },
    state(): JobState {
      const pid = useProjectStore().currentId
      if (!pid) return { ...IDLE_STATE }
      return this.statesByProject[pid] ?? idleFor(pid)
    },
    running(): boolean {
      return this.state.status === 'running'
    },
    /** 当前项目正在取消收尾中 */
    canceling(): boolean {
      const pid = useProjectStore().currentId
      return pid ? this.cancelingByProject[pid] === true : false
    },
    /** 当前项目失败或取消后，是否有可重试的上一次任务参数 */
    canRetry(): boolean {
      const pid = useProjectStore().currentId
      if (!pid) return false
      if (!this.lastStartByProject[pid]) return false
      const status = this.state.status
      return status === 'failed' || status === 'canceled'
    },
    logs(): LogEntry[] {
      const pid = useProjectStore().currentId
      return pid ? this.logsByProject[pid] ?? [] : []
    },
    filteredLogs(): LogEntry[] {
      switch (this.logFilter) {
        case 'info':
          return this.logs.filter((l) => l.level === 'INFO' || l.level === 'OK')
        case 'warn':
          return this.logs.filter((l) => l.level === 'WARN')
        case 'error':
          return this.logs.filter((l) => l.level === 'ERROR')
        case 'cmd':
          return this.logs.filter((l) => l.level === 'CMD')
        default:
          return this.logs
      }
    },
    statusText(): string {
      const s = this.state
      if (s.status === 'running') {
        return s.kind === 'deploy' || s.kind === 'deploy-only'
          ? '发布中'
          : s.kind === 'build'
            ? '构建中'
            : s.kind === 'preflight'
              ? '预检中'
              : s.kind === 'rollback'
                ? '回滚中'
                : '执行中'
      }
      if (s.status === 'success') {
        return s.kind === 'deploy' || s.kind === 'deploy-only'
          ? '发布成功'
          : s.kind === 'build'
            ? '构建成功'
            : s.kind === 'preflight'
              ? '预检通过'
              : '回滚完成'
      }
      if (s.status === 'failed') return '失败'
      if (s.status === 'canceled') return '已取消'
      return '空闲'
    },
    /** 当前项目各环境的独立进度，key 为环境 ID */
    targetProgress(): Record<string, TargetProgress> {
      const pid = useProjectStore().currentId
      return pid ? this.targetProgressByProject[pid] ?? {} : {}
    },
    diffByTarget(): Record<string, DiffResult> {
      const pid = useProjectStore().currentId
      return pid ? this.diffByProject[pid] ?? {} : {}
    },
    lastDiff(): DiffResult | null {
      const pid = useProjectStore().currentId
      return pid ? this.lastDiffByProject[pid] ?? null : null
    }
  },
  actions: {
    bind() {
      if (bound) return
      bound = true
      subscriptions = [
        window.api.onLog((entry) => this.pushLog(entry)),
        window.api.onProgress((payload) => this.applyProgress(payload)),
        window.api.onTargetProgress((payload) => this.applyTargetProgress(payload)),
        window.api.onStage((payload) => this.applyStage(payload)),
        window.api.onState((state) => this.applyState(state)),
        window.api.onDiff((payload) => this.applyDiff(payload)),
        window.api.onDone((payload) => this.applyDone(payload))
      ]
      void this.refreshState()
    },
    unbind() {
      for (const id of subscriptions) window.api.off(id)
      subscriptions = []
      bound = false
    },
    /** 拉取指定项目（默认当前项目）的最新状态 */
    async refreshState(projectId?: string) {
      const pid = projectId ?? useProjectStore().currentId
      if (!pid) return
      const state = await window.api.getJobState(pid)
      this.statesByProject[pid] = state
      if (state.targets) this.targetProgressByProject[pid] = { ...state.targets }
      if (state.status !== 'running') this.clearCanceling(pid)
    },
    clearCanceling(projectId: string) {
      if (!this.cancelingByProject[projectId]) return
      const next = { ...this.cancelingByProject }
      delete next[projectId]
      this.cancelingByProject = next
    },
    applyState(state: JobState) {
      const pid = state.projectId
      if (!pid) return
      const previousStatus = this.statesByProject[pid]?.status
      this.statesByProject[pid] = { ...state }
      if (state.targets) this.targetProgressByProject[pid] = { ...state.targets }
      if (state.status !== 'running') this.clearCanceling(pid)
      // 只有当前项目的界面需要跟着刷新数据
      const projectStore = useProjectStore()
      if (pid !== projectStore.currentId) return
      if (previousStatus !== 'running') return
      if (
        state.status !== 'success' &&
        state.status !== 'failed' &&
        state.status !== 'canceled'
      ) {
        return
      }
      void projectStore.loadFlows()
      if (state.status !== 'success') return
      if (state.kind === 'build' || state.kind === 'deploy' || state.kind === 'deploy-only') {
        void projectStore.loadSnapshots()
      }
      if (state.kind === 'deploy' || state.kind === 'rollback') {
        void projectStore.loadReleases()
      }
    },
    applyProgress(payload: ProgressPayload) {
      const pid = payload.projectId
      if (!pid) return
      const previous = this.statesByProject[pid] ?? idleFor(pid)
      this.statesByProject[pid] = {
        ...previous,
        percent: payload.percent,
        text: payload.text
      }
    },
    applyTargetProgress(payload: TargetProgressPayload) {
      const pid = payload.projectId
      if (!pid) return
      const current = this.targetProgressByProject[pid] ?? {}
      this.targetProgressByProject[pid] = {
        ...current,
        [payload.targetId]: {
          percent: payload.percent,
          text: payload.text,
          status: payload.status
        }
      }
    },
    applyStage(payload: StagePayload) {
      const pid = payload.projectId
      if (!pid) return
      const previous = this.statesByProject[pid] ?? idleFor(pid)
      this.statesByProject[pid] = { ...previous, stage: payload.stage }
    },
    applyDiff(payload: DiffPayload) {
      const pid = payload.projectId
      if (!pid) return
      this.lastDiffByProject[pid] = payload.diff
      if (payload.targetId) {
        this.diffByProject[pid] = {
          ...(this.diffByProject[pid] ?? {}),
          [payload.targetId]: payload.diff
        }
      }
    },
    applyDone(payload: JobDonePayload) {
      const pid = payload.projectId
      if (!pid) return
      this.clearCanceling(pid)
      void this.refreshState(pid)
      // 主进程在写入流水记录后才派发 done，这里刷新才能看到本次记录与快照
      const projectStore = useProjectStore()
      if (pid !== projectStore.currentId) return
      void projectStore.loadFlows()
      void projectStore.loadSnapshots()
    },
    pushLog(entry: LogEntry) {
      const pid = entry.projectId ?? useProjectStore().currentId
      if (!pid) return
      const list = this.logsByProject[pid] ?? []
      list.push(entry)
      if (list.length > MAX_LOGS) list.splice(0, list.length - MAX_LOGS)
      // 保持引用稳定，避免每条日志都复制整个数组
      this.logsByProject[pid] = list
    },
    pushLocal(level: LogLevel, msg: string) {
      const pid = useProjectStore().currentId
      if (!pid) return
      localLogSeq += 1
      this.pushLog({ id: -localLogSeq, ts: localTime(), level, msg, projectId: pid })
    },
    async start(
      kind: JobKind,
      environmentIds: string[],
      releaseName?: string,
      snapshotId?: string,
      source?: JobSource
    ): Promise<StartJobResult> {
      const projectStore = useProjectStore()
      const projectId = projectStore.currentId
      if (!projectId) {
        this.pushLocal('WARN', '请先选择项目')
        return { started: false, message: '请先选择项目' }
      }
      const result = await window.api.startJob({
        kind,
        projectId,
        environmentIds,
        releaseName,
        snapshotId,
        source
      })
      if (!result.started && result.message) this.pushLocal('WARN', result.message)
      // 新任务开始：清掉上一次各目标的进度，等待主进程重建
      if (result.started) {
        this.lastStartByProject = {
          ...this.lastStartByProject,
          [projectId]: {
            kind,
            environmentIds: [...environmentIds],
            releaseName,
            snapshotId,
            source
          }
        }
        this.targetProgressByProject[projectId] = {}
        this.clearCanceling(projectId)
      }
      return result
    },
    /** 按上一次成功启动的任务参数重新执行（失败或取消后可用） */
    async retry(): Promise<StartJobResult | undefined> {
      const pid = useProjectStore().currentId
      if (!pid) return undefined
      const last = this.lastStartByProject[pid]
      if (!last) return undefined
      return this.start(
        last.kind,
        last.environmentIds,
        last.releaseName,
        last.snapshotId,
        last.source
      )
    },
    async cancel() {
      // 只取消当前项目的任务，其他项目继续执行
      const pid = useProjectStore().currentId
      if (!pid || this.cancelingByProject[pid]) return
      this.cancelingByProject = { ...this.cancelingByProject, [pid]: true }
      await window.api.cancelJob(pid)
    },
    clearLogs() {
      const pid = useProjectStore().currentId
      if (pid) this.logsByProject[pid] = []
    },
    async exportLogs() {
      const content = this.logs
        .map((entry) => `${entry.ts} ${entry.level.padEnd(5)} ${entry.msg}`)
        .join('\n')
      if (!content) {
        this.pushLocal('INFO', '暂无日志可导出')
        return
      }
      try {
        const result = await window.api.exportLogs(content)
        if (result.saved && result.path) this.pushLocal('OK', `日志已导出：${result.path}`)
        else this.pushLocal('INFO', '已取消导出')
      } catch (err) {
        this.pushLocal('ERROR', `导出日志失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
})
