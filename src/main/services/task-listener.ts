import { app, BrowserWindow, Notification } from 'electron'
import { hostname } from 'os'
import type {
  LocalTaskMatch,
  LogEntry,
  LogLevel,
  PublishTask,
  QueueAgent,
  QueueListenerConfig
} from '@shared/types'
import { lastLine, runGit } from '../utils/git'
import { logTime } from '../utils/time'
import { configStore } from './config-store'
import { deployEngine, type JobCompletion } from './deploy-engine'
import { resolveRemoteBranchCommit } from './git-workspace'
import { resolveOperator } from './operator'
import { friendlySshError } from './ssh-client'
import { slugify } from './team-repo'
import {
  claimTask,
  completeTask,
  createQueueClient,
  heartbeatTask,
  matchLocalTask,
  markStaleTasks,
  readQueueState,
  removeAgent,
  upsertAgent,
  type TaskQueueClient
} from './task-queue'

/** 执行中心跳刷新周期（毫秒） */
const HEARTBEAT_MS = 30_000
/** 执行方失联租约（毫秒）：超过该时间心跳未更新则标记失败 */
const LEASE_MS = 10 * 60 * 1000
/** 跳过原因日志冷却（毫秒） */
const SKIP_LOG_COOLDOWN_MS = 5 * 60 * 1000
/** 轮询调度检查周期（毫秒） */
const TICK_MS = 1000

/**
 * 发布任务领取监听器：
 * - 开启后在配置服务器登记本机（agents.json），按间隔拉取任务清单；
 * - 匹配（公开发 / 指定本机）且本地具备条件时，锁内把「发布」改为「执行中」；
 * - 冲突（已是执行中）时提示「有人先一步接取了任务」并停止执行；
 * - 调用 deployEngine（worktree 源）执行，完成后把状态写回「完成 / 失败」。
 */
export class TaskListener {
  private timer: NodeJS.Timeout | null = null
  private initialTimer: NodeJS.Timeout | null = null
  private client: TaskQueueClient | null = null
  private clientConfigKey = ''
  private polling = false
  private nextPollAt = 0
  /** 本机是否正在执行任务（全局串行） */
  private executing = false
  /** 正在执行的远程任务 ID（用于心跳） */
  private executingRemoteId: string | null = null
  private logSeq = 0
  private lastPollAt?: string
  private lastError?: string
  private skipLogAt = new Map<string, number>()

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.tick(), TICK_MS)
    this.initialTimer = setTimeout(() => void this.tick(), 2500)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    if (this.initialTimer) clearTimeout(this.initialTimer)
    this.timer = null
    this.initialTimer = null
    this.client?.close()
    this.client = null
    this.clientConfigKey = ''
  }

  /** 配置变更（开关 / 间隔）后调用：开启立即拉取，关闭时移除登记 */
  async reload(): Promise<void> {
    const config = configStore.getQueueListener()
    this.nextPollAt = 0
    if (!config.enabled && this.client) {
      const client = this.client
      this.client = null
      this.clientConfigKey = ''
      try {
        await removeAgent(client, configStore.getMachineId())
      } catch {
        /* 离线或网络异常时忽略，登记会按心跳超时判离线 */
      }
      client.close()
    }
    this.broadcastChanged()
  }

  getStatus(): {
    enabled: boolean
    intervalSec: number
    polling: boolean
    executing: boolean
    lastPollAt?: string
    lastError?: string
  } {
    const config = configStore.getQueueListener()
    return {
      enabled: config.enabled,
      intervalSec: config.intervalSec,
      polling: this.polling,
      executing: this.executing,
      lastPollAt: this.lastPollAt,
      lastError: this.lastError
    }
  }

  /** 广播给渲染层：任务清单有变化，刷新面板 */
  broadcastChanged(): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('queue:changed')
    }
  }

  private async tick(): Promise<void> {
    const config = configStore.getQueueListener()
    if (!config.enabled) return
    if (this.polling) return
    if (Date.now() < this.nextPollAt) return
    this.polling = true
    try {
      await this.poll(config)
      this.lastError = undefined
    } catch (err) {
      this.lastError = friendlySshError(err)
      this.log('ERROR', `发布任务拉取失败：${this.lastError}`)
      // 连接异常：下次轮询重建客户端
      this.client?.close()
      this.client = null
      this.clientConfigKey = ''
    } finally {
      this.polling = false
      const interval = configStore.getQueueListener().intervalSec || 15
      this.nextPollAt = Date.now() + interval * 1000
    }
  }

  private announce(): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('queue:changed')
    }
  }

  private async ensureClient(config: QueueListenerConfig): Promise<TaskQueueClient | null> {
    const repo = configStore.getTeamRepo()
    if (!repo || (!repo.linkTargetId && !repo.host)) return null
    const key = JSON.stringify([
      repo.linkTargetId,
      repo.host,
      repo.port,
      repo.username,
      repo.baseDir
    ])
    if (this.client && this.clientConfigKey === key && this.client.connected) return this.client
    if (this.client) this.client.close()
    this.client = null
    const client = createQueueClient()
    if (!client) return null
    await client.connect()
    this.client = client
    this.clientConfigKey = key
    return client
  }

  private async resolveLocalOperator(): Promise<string> {
    try {
      return await resolveOperator({})
    } catch {
      return hostname() || 'unknown'
    }
  }

  private buildAgent(operator: string, config: QueueListenerConfig): QueueAgent {
    const machineId = configStore.getMachineId()
    return {
      agentId: machineId,
      operator,
      hostname: hostname(),
      machineId,
      pollIntervalSec: config.intervalSec,
      lastSeenAt: new Date().toISOString(),
      version: app.getVersion(),
      projectKeys: configStore
        .getProjectsRaw()
        .map((project) => project.teamKey || slugify(project.name))
    }
  }

  private async poll(config: QueueListenerConfig): Promise<void> {
    this.lastPollAt = new Date().toISOString()
    const client = await this.ensureClient(config)
    if (!client) {
      this.lastError = '请先配置团队配置仓库连接'
      return
    }
    const operator = await this.resolveLocalOperator()
    const agent = this.buildAgent(operator, config)
    const agentId = agent.agentId

    // 每次拉取都刷新登记心跳
    await upsertAgent(client, agent)

    // 失联任务的失败记录
    const stale = await markStaleTasks(client, LEASE_MS)
    for (const task of stale) {
      this.log(
        'WARN',
        `[任务 ${task.id.slice(0, 8)}] 执行方失联，已标记失败：${task.projectName} ${task.branch}`
      )
    }
    if (stale.length > 0) this.announce()

    // 本机正在执行：只刷新心跳，不领取新任务（全局串行）
    if (this.executing) {
      if (this.executingRemoteId) {
        await heartbeatTask(client, this.executingRemoteId, agentId)
      }
      return
    }

    const { tasks } = await readQueueState(client)
    const candidates = tasks
      .filter(
        (task) =>
          task.status === 'published' &&
          (task.assignee.type === 'public' || task.assignee.agentId === agentId)
      )
      .sort((a, b) => (a.requestedAt || '').localeCompare(b.requestedAt || ''))

    for (const task of candidates) {
      if (this.executing) break
      if (this.executingRemoteId) break
      const match = await matchLocalTask(task)
      if (!match.ok) {
        this.logSkipOnce(task.id, match.reason || '本机不满足执行条件')
        continue
      }
      if (match.projectId && deployEngine.isRunning(match.projectId)) {
        this.logSkipOnce(task.id, '本机已有该项目的任务在执行，稍后重试')
        continue
      }
      const now = new Date().toISOString()
      const claimed = await claimTask(client, task.id, {
        agentId,
        operator,
        hostname: hostname(),
        claimedAt: now,
        lastHeartbeatAt: now
      })
      if (!claimed.ok) {
        if (claimed.code === 'conflict') {
          const message = `有人先一步接取了任务（${task.projectName} ${task.branch}，${claimed.message || '已被其他客户端领取'}），本机停止执行`
          this.log('WARN', `[任务 ${task.id.slice(0, 8)}] ${message}`)
          this.notifyConflict(message)
          this.announce()
        } else if (claimed.code === 'target-busy' || claimed.code === 'not-found') {
          this.logSkipOnce(task.id, claimed.message || '暂不可领取')
        } else if (claimed.code === 'already-done') {
          // 状态已终态，通知面板刷新即可
          this.announce()
        } else {
          this.logSkipOnce(task.id, claimed.message || '领取失败')
        }
        continue
      }
      this.announce()
      // 异步执行，避免长时间阻塞轮询（执行期间本机只刷新心跳、不再领取新任务）
      void this.runClaimedTask(client, claimed.task as PublishTask, match, agentId)
      break
    }
  }

  private logSkipOnce(taskId: string, reason: string): void {
    const key = `${taskId}:${reason}`
    const last = this.skipLogAt.get(key) ?? 0
    if (Date.now() - last < SKIP_LOG_COOLDOWN_MS) return
    this.skipLogAt.set(key, Date.now())
    this.log('INFO', `[任务 ${taskId.slice(0, 8)}] 跳过：${reason}`)
  }

  private notifyConflict(message: string): void {
    try {
      if (Notification.isSupported()) {
        new Notification({ title: '发布任务', body: message }).show()
      }
    } catch {
      /* 系统通知不可用时忽略，日志与面板仍可见 */
    }
  }

  /** 执行远程认领的任务，并把结果写回服务器任务清单 */
  private async runClaimedTask(
    client: TaskQueueClient,
    task: PublishTask,
    match: LocalTaskMatch,
    agentId: string
  ): Promise<void> {
    this.executing = true
    this.executingRemoteId = task.id
    try {
      await this.executeTask(task, match, {
        onHeartbeat: async () => {
          if (!client.connected) return
          try {
            await heartbeatTask(client, task.id, agentId)
          } catch {
            /* 心跳失败由失联租约兜底 */
          }
        },
        complete: async (update) => {
          try {
            if (!client.connected) throw new Error('任务清单连接已断开')
            await completeTask(client, task.id, update)
          } catch {
            // 断线重连后重试一次，避免任务结果丢失而一直停留「执行中」
            const fresh = await this.ensureClient(configStore.getQueueListener())
            if (!fresh) throw new Error('无法重新连接任务清单服务器')
            await completeTask(fresh, task.id, update)
          }
        }
      })
    } finally {
      this.executing = false
      this.executingRemoteId = null
      this.announce()
    }
  }

  /** 本地发送：直接在本机执行并记录到本机任务记录 */
  async runLocalTask(task: PublishTask): Promise<void> {
    const now = new Date().toISOString()
    if (this.executing) {
      await configStore.saveLocalTask({
        ...task,
        status: 'failed',
        finishedAt: now,
        updatedAt: now,
        result: { ...(task.result || {}), message: '本机已有发布任务正在执行，请稍后重试' }
      })
      this.log('WARN', `[任务 ${task.id.slice(0, 8)}] 本机已有发布任务正在执行，已标记失败`)
      this.announce()
      return
    }
    const match = await matchLocalTask(task)
    if (!match.ok) {
      const reason = match.reason || '本地不满足执行条件'
      await configStore.saveLocalTask({
        ...task,
        status: 'failed',
        finishedAt: now,
        updatedAt: now,
        result: { ...(task.result || {}), message: reason }
      })
      this.log('WARN', `[任务 ${task.id.slice(0, 8)}] 本地发布任务失败：${reason}`)
      this.announce()
      return
    }
    const operator = await this.resolveLocalOperator()
    const agentId = configStore.getMachineId()
    const running: PublishTask = {
      ...task,
      status: 'running',
      runner: {
        agentId,
        operator,
        hostname: hostname(),
        claimedAt: now,
        lastHeartbeatAt: now
      },
      updatedAt: now
    }
    await configStore.saveLocalTask(running)
    this.announce()

    this.executing = true
    try {
      await this.executeTask(running, match, {
        onHeartbeat: async () => {
          const current = configStore.getLocalTasks().find((item) => item.id === running.id)
          if (!current || current.status !== 'running') return
          const heartbeatAt = new Date().toISOString()
          await configStore.saveLocalTask({
            ...current,
            updatedAt: heartbeatAt,
            runner: current.runner
              ? { ...current.runner, lastHeartbeatAt: heartbeatAt }
              : current.runner
          })
        },
        complete: async (update) => {
          const current =
            configStore.getLocalTasks().find((item) => item.id === running.id) ?? running
          await configStore.saveLocalTask({
            ...current,
            status: update.status,
            result: { ...(current.result || {}), ...update.result },
            finishedAt: update.finishedAt,
            updatedAt: update.finishedAt
          })
        }
      })
    } finally {
      this.executing = false
      this.announce()
    }
  }

  private async executeTask(
    task: PublishTask,
    match: LocalTaskMatch,
    hooks: {
      onHeartbeat: () => Promise<void> | void
      complete: (update: {
        status: 'success' | 'failed'
        result: { releaseName?: string; commit?: string; message?: string; skipped?: string[] }
        finishedAt: string
      }) => Promise<void>
    }
  ): Promise<void> {
    const shortId = task.id.slice(0, 8)
    const project = configStore.getProjectRaw(match.projectId || '')
    if (!project) {
      await hooks.complete({
        status: 'failed',
        result: { message: '本地项目配置不存在' },
        finishedAt: new Date().toISOString()
      })
      return
    }
    const environmentIds = match.environmentIds ?? []
    const envNames = project.environments
      .filter((env) => environmentIds.includes(env.id))
      .map((env) => env.name)
      .join('、')
    this.log(
      'OK',
      `[任务 ${shortId}] 开始执行：${project.name} ${task.branch}${
        task.commit ? ` @ ${task.commit.slice(0, 8)}` : ''
      } → ${envNames || '无环境'}`
    )

    const heartbeatTimer = setInterval(() => {
      void hooks.onHeartbeat()
    }, HEARTBEAT_MS)
    try {
      const resolved = await this.resolveCommit(task, project)
      if (!resolved.ok || !resolved.commit) {
        const message = resolved.message || '无法解析提交'
        this.log('ERROR', `[任务 ${shortId}] ${message}`)
        await hooks.complete({
          status: 'failed',
          result: { message },
          finishedAt: new Date().toISOString()
        })
        return
      }
      const commit = resolved.commit
      const completion = await this.startEngineAndWait(project.id, environmentIds, task.branch, commit)
      const success = completion.status === 'success'
      const message =
        completion.status === 'canceled' ? `任务已取消：${completion.message}` : completion.message
      await hooks.complete({
        status: success ? 'success' : 'failed',
        result: { releaseName: completion.releaseName, commit, message },
        finishedAt: new Date().toISOString()
      })
      this.log(success ? 'OK' : 'ERROR', `[任务 ${shortId}] ${success ? '完成' : '失败'}：${message}`)
    } catch (err) {
      const message = friendlySshError(err)
      this.log('ERROR', `[任务 ${shortId}] 执行异常：${message}`)
      try {
        await hooks.complete({
          status: 'failed',
          result: { message },
          finishedAt: new Date().toISOString()
        })
      } catch {
        /* 结果写回失败由失联租约兜底 */
      }
    } finally {
      clearInterval(heartbeatTimer)
    }
  }

  private async resolveCommit(
    task: PublishTask,
    project: { localPath: string; gitWatch?: { remote?: string } }
  ): Promise<{ ok: boolean; commit?: string; message?: string }> {
    const localPath = (project.localPath || '').trim()
    const remote = project.gitWatch?.remote || 'origin'
    if (!localPath) return { ok: false, message: '项目未配置本地项目目录' }
    if (task.commit) {
      if (await this.commitExists(localPath, task.commit)) {
        return { ok: true, commit: task.commit }
      }
      const fetch = await runGit(localPath, ['fetch', remote, task.branch], 60000)
      if (await this.commitExists(localPath, task.commit)) {
        return { ok: true, commit: task.commit }
      }
      return {
        ok: false,
        message: `提交 ${task.commit.slice(0, 8)} 在本机不存在${
          fetch.ok ? '' : `，且 git fetch 失败：${lastLine(fetch.stderr)}`
        }`
      }
    }
    const resolved = await resolveRemoteBranchCommit(localPath, remote, task.branch)
    if (!resolved.ok || !resolved.commit) {
      return { ok: false, message: resolved.message || '无法解析远程分支提交' }
    }
    return { ok: true, commit: resolved.commit }
  }

  private async commitExists(cwd: string, sha: string): Promise<boolean> {
    const res = await runGit(cwd, ['cat-file', '-e', `${sha}^{commit}`])
    return res.ok
  }

  private startEngineAndWait(
    projectId: string,
    environmentIds: string[],
    branch: string,
    commit: string
  ): Promise<JobCompletion> {
    return new Promise<JobCompletion>((resolve) => {
      let settled = false
      const done = (completion: JobCompletion): void => {
        if (settled) return
        settled = true
        resolve(completion)
      }
      void deployEngine
        .start(
          {
            kind: 'deploy',
            projectId,
            environmentIds,
            trigger: 'queue',
            gitRef: { branch, commit },
            source: { mode: 'worktree', commit, branch }
          },
          null,
          { onComplete: done }
        )
        .then((result) => {
          if (!result.started) {
            done({ status: 'failed', message: result.message || '任务启动失败' })
          }
        })
        .catch((err) => {
          done({ status: 'failed', message: friendlySshError(err) })
        })
    })
  }

  private log(level: LogLevel, msg: string): void {
    this.logSeq += 1
    const entry: LogEntry = {
      id: 2_000_000_000 + this.logSeq,
      ts: logTime(),
      level,
      msg
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('job:log', entry)
    }
    console.log(`[task-queue][${level}] ${msg}`)
  }
}

export const taskListener = new TaskListener()
