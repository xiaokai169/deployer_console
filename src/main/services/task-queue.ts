import { statSync } from 'fs'
import { hostname } from 'os'
import type {
  AgentsFile,
  EnvironmentConfig,
  LocalTaskMatch,
  Project,
  PublishQueueSnapshot,
  PublishTask,
  PublishTaskAssignee,
  PublishTaskEnqueuePayload,
  PublishTaskEnqueueResult,
  PublishTaskRunner,
  PublishTaskStatus,
  PublishTaskStatusUpdateResult,
  PublishTaskTarget,
  QueueAgent,
  QueueListenerConfig,
  ServerConfig,
  TaskListFile,
  TeamRepoConfig
} from '@shared/types'
import { uid } from '@shared/defaults'
import { resolveDeployRoot } from '@shared/paths'
import { probeGitRepo, readLocalGitInfo, runGit } from '../utils/git'
import { pjoin, shq } from '../utils/shell'
import { configStore } from './config-store'
import { resolveOperator } from './operator'
import { expandHome, friendlySshError, SshClient } from './ssh-client'
import {
  resolveBaseDir,
  resolveRepoConnection,
  slugify,
  type RepoConnection
} from './team-repo'

/** 任务清单保留条数（超出后清理最早的终态记录） */
const MAX_TASKS = 200
/** 写锁超时（毫秒） */
const LOCK_TIMEOUT_MS = 6000
/** 锁目录残留判定（毫秒）：持锁方崩溃后超过该时间可清理 */
const LOCK_STALE_MS = 30_000

export interface QueueServerInfo {
  /** 服务器显示名 / 自定义连接标签 */
  label: string
  host: string
  /** 实际解析后的仓库目录 */
  repoDir: string
}

export interface ClaimResult {
  ok: boolean
  task?: PublishTask
  code?: 'not-found' | 'conflict' | 'already-done' | 'target-busy' | 'error'
  message?: string
}

export interface CompleteTaskUpdate {
  status: 'success' | 'failed'
  result: { releaseName?: string; commit?: string; message?: string; skipped?: string[] }
  finishedAt: string
}

export function publishStatusLabel(status: PublishTaskStatus): string {
  switch (status) {
    case 'published':
      return '发布'
    case 'running':
      return '执行中'
    case 'success':
      return '完成'
    case 'failed':
      return '失败'
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 统一比较部署根目录：去首尾空白与末尾斜杠，统一分隔符 */
export function normalizeRoot(dir: string): string {
  const value = (dir || '').trim().replace(/\\/g, '/')
  if (value.length <= 1) return value
  return value.replace(/\/+$/, '')
}

/**
 * 任务清单客户端：绑定一个团队配置仓库连接，复用同一条 SSH 会话。
 * tasks.json / agents.json 的读改写通过 queue/.lock 目录锁串行化。
 */
export class TaskQueueClient {
  private ssh: SshClient | null = null
  private baseDir = ''

  constructor(
    private readonly config: TeamRepoConfig,
    private readonly connection: RepoConnection
  ) {}

  get info(): QueueServerInfo {
    return {
      label: this.connection.label,
      host: this.connection.server.host,
      repoDir: this.baseDir
    }
  }

  get connected(): boolean {
    return this.ssh !== null && this.ssh.alive
  }

  async connect(): Promise<void> {
    if (this.ssh?.alive) return
    if (this.ssh) {
      this.ssh.close()
      this.ssh = null
    }
    const ssh = new SshClient(this.connection.server, this.connection.secret, 20000)
    await ssh.connect()
    try {
      this.baseDir = await resolveBaseDir(ssh, this.config.baseDir)
      const dir = this.queueDir()
      const res = await ssh.exec(`mkdir -p ${shq(dir)}`, { timeoutMs: 15000 })
      if (res.code !== 0) {
        throw new Error(`无法创建队列目录：${res.stderr.trim() || res.code}`)
      }
    } catch (err) {
      ssh.close()
      throw err
    }
    this.ssh = ssh
  }

  close(): void {
    this.ssh?.close()
    this.ssh = null
    this.baseDir = ''
  }

  queueDir(): string {
    return pjoin(this.baseDir, 'queue')
  }

  private get conn(): SshClient {
    if (!this.ssh) throw new Error('任务清单连接尚未建立')
    return this.ssh
  }

  private exec(command: string, timeoutMs = 15000): Promise<{
    code: number
    stdout: string
    stderr: string
  }> {
    return this.conn.exec(command, { timeoutMs })
  }

  async readTasks(): Promise<TaskListFile> {
    return this.readJson<TaskListFile>(pjoin(this.queueDir(), 'tasks.json'), {
      version: 1,
      updatedAt: '',
      tasks: []
    })
  }

  async writeTasks(file: TaskListFile): Promise<void> {
    if (!Array.isArray(file.tasks)) file.tasks = []
    file.version = 1
    file.updatedAt = file.updatedAt || new Date().toISOString()
    await this.writeJson(pjoin(this.queueDir(), 'tasks.json'), file)
  }

  async readAgents(): Promise<AgentsFile> {
    const file = await this.readJson<AgentsFile>(pjoin(this.queueDir(), 'agents.json'), {
      version: 1,
      updatedAt: '',
      agents: []
    })
    if (!Array.isArray(file.agents)) file.agents = []
    return file
  }

  async writeAgents(file: AgentsFile): Promise<void> {
    if (!Array.isArray(file.agents)) file.agents = []
    file.version = 1
    file.updatedAt = file.updatedAt || new Date().toISOString()
    await this.writeJson(pjoin(this.queueDir(), 'agents.json'), file)
  }

  /** 在目录锁内执行一次读改写；异常路径也会释放锁 */
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquireLock()
    try {
      return await fn()
    } finally {
      await this.releaseLock()
    }
  }

  private async acquireLock(): Promise<void> {
    const qdir = this.queueDir()
    const mkdir = await this.exec(`mkdir -p ${shq(qdir)}`, 15000)
    if (mkdir.code !== 0) {
      throw new Error(`无法创建队列目录：${mkdir.stderr.trim() || mkdir.code}`)
    }
    const lock = pjoin(qdir, '.lock')
    const deadline = Date.now() + LOCK_TIMEOUT_MS
    for (;;) {
      const res = await this.exec(`mkdir ${shq(lock)} 2>/dev/null`, 10000)
      if (res.code === 0) return
      // 残留锁清理：锁目录 mtime 超过 30 秒视为持锁方已崩溃
      const stat = await this.exec(`stat -c %Y ${shq(lock)} 2>/dev/null || echo 0`, 10000)
      const mtimeSec = Number(stat.stdout.trim())
      if (Number.isFinite(mtimeSec) && mtimeSec > 0 && Date.now() - mtimeSec * 1000 > LOCK_STALE_MS) {
        await this.exec(`rmdir ${shq(lock)} 2>/dev/null`, 10000)
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error('任务清单正在被其他客户端写入，获取写锁超时，请稍后重试')
      }
      await sleep(120 + Math.floor(Math.random() * 100))
    }
  }

  private async releaseLock(): Promise<void> {
    try {
      await this.exec(`rmdir ${shq(pjoin(this.queueDir(), '.lock'))} 2>/dev/null`, 10000)
    } catch {
      /* 连接断开等场景忽略释放失败，锁会按 mtime 超时清理 */
    }
  }

  private async readJson<T>(path: string, fallback: T): Promise<T> {
    let text: string
    try {
      const buf = await this.conn.readFile(path)
      text = buf.toString('utf8').trim()
    } catch (err) {
      const e = err as { code?: number | string; message?: string }
      // 只把「文件不存在」视为空清单；网络 / 权限等读取失败必须抛出，
      // 避免把空数据写回覆盖服务器上的任务清单
      const missing =
        e?.code === 2 ||
        e?.code === 'ENOENT' ||
        /no such file/i.test(e?.message || '')
      if (missing) return fallback
      throw err
    }
    if (!text) return fallback
    try {
      return JSON.parse(text) as T
    } catch (err) {
      throw new Error(
        `任务清单文件格式损坏（${path}）：${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  private async writeJson(path: string, data: unknown): Promise<void> {
    const qdir = this.queueDir()
    const mkdir = await this.exec(`mkdir -p ${shq(qdir)}`, 15000)
    if (mkdir.code !== 0) {
      throw new Error(`无法创建队列目录：${mkdir.stderr.trim() || mkdir.code}`)
    }
    const tmp = `${path}.tmp-${process.pid}-${Date.now().toString(36)}`
    await this.conn.writeFile(tmp, JSON.stringify(data, null, 2))
    const moved = await this.exec(`mv -f ${shq(tmp)} ${shq(path)}`, 15000)
    if (moved.code !== 0) {
      throw new Error(`写入任务清单失败：${moved.stderr.trim() || moved.code}`)
    }
  }
}

/** 根据当前团队配置仓库创建客户端；未配置返回 null */
export function createQueueClient(): TaskQueueClient | null {
  const config = configStore.getTeamRepo()
  if (!config || (!config.linkTargetId && !config.host)) return null
  try {
    const connection = resolveRepoConnection(config)
    return new TaskQueueClient(config, connection)
  } catch {
    return null
  }
}

/** 清理过旧任务记录：保留全部进行中的任务，终态记录按数量上限截断 */
function pruneTasks(tasks: PublishTask[]): PublishTask[] {
  if (tasks.length <= MAX_TASKS) return tasks
  const active = tasks.filter((t) => t.status === 'published' || t.status === 'running')
  const done = tasks
    .filter((t) => t.status === 'success' || t.status === 'failed')
    .sort((a, b) => (b.requestedAt || '').localeCompare(a.requestedAt || ''))
  const remain = Math.max(0, MAX_TASKS - active.length)
  return [...active, ...done.slice(0, remain)].sort((a, b) =>
    (b.requestedAt || '').localeCompare(a.requestedAt || '')
  )
}

/** 登记 / 更新领取客户端心跳 */
export async function upsertAgent(client: TaskQueueClient, agent: QueueAgent): Promise<void> {
  await client.withLock(async () => {
    const file = await client.readAgents()
    const index = file.agents.findIndex((item) => item.agentId === agent.agentId)
    if (index >= 0) file.agents[index] = agent
    else file.agents.push(agent)
    file.updatedAt = agent.lastSeenAt
    await client.writeAgents(file)
  })
}

/** 关闭任务领取时移除登记 */
export async function removeAgent(client: TaskQueueClient, agentId: string): Promise<void> {
  await client.withLock(async () => {
    const file = await client.readAgents()
    const next = file.agents.filter((item) => item.agentId !== agentId)
    if (next.length === file.agents.length) return
    file.agents = next
    file.updatedAt = new Date().toISOString()
    await client.writeAgents(file)
  })
}

/** 只读读取任务清单与登记客户端 */
export async function readQueueState(
  client: TaskQueueClient
): Promise<{ tasks: PublishTask[]; agents: QueueAgent[] }> {
  const taskFile = await client.readTasks()
  const agentFile = await client.readAgents()
  return { tasks: taskFile.tasks, agents: agentFile.agents }
}

/** 尝试从本地远程跟踪分支读取提交 SHA（拿不到返回 undefined，由执行方解析） */
async function resolveLocalTrackingCommit(
  localPath: string,
  remote: string,
  branch: string
): Promise<string | undefined> {
  if (!localPath) return undefined
  const ref = `refs/remotes/${remote || 'origin'}/${branch}`
  const res = await runGit(localPath, ['rev-parse', '--verify', '--quiet', ref])
  const sha = res.stdout.trim()
  if (!res.ok || !/^[0-9a-f]{7,64}$/i.test(sha)) return undefined
  return sha
}

function parseBranchNames(raw: string): string[] {
  return (raw || '')
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

/**
 * 按项目配置推导发布分支（不再让用户手选）：
 * 所选环境的 gitBranch → 项目 gitWatch.branches 第一项 → 本机当前分支。
 */
async function resolveTaskBranch(
  project: Project,
  environments: EnvironmentConfig[],
  explicit?: string
): Promise<string> {
  const given = (explicit || '').trim()
  if (given) return given
  const configured = [
    ...environments.map((env) => (env.gitBranch || '').trim()),
    ...parseBranchNames(project.gitWatch?.branches || '')
  ].filter(Boolean)
  if (configured.length > 0) return configured[0]
  const info = await readLocalGitInfo((project.localPath || '').trim())
  return (info?.branch || '').trim()
}

function buildTaskTargets(project: Project, environmentIds: string[]): PublishTaskTarget[] {
  return project.environments
    .filter((env) => environmentIds.includes(env.id))
    .map((env) => {
      const server = configStore.getServer(env.serverId)
      return {
        environmentName: env.name,
        rootDir: resolveDeployRoot(project.name, project.id, env),
        serverHost: server?.host || undefined,
        serverUser: server?.username || undefined
      }
    })
}

/**
 * 创建发布任务：
 * - remote：写入配置服务器的 queue/tasks.json（加锁）
 * - local：记录到本机任务记录，由本机直接执行
 */
export async function enqueueTask(
  payload: PublishTaskEnqueuePayload
): Promise<PublishTaskEnqueueResult> {
  const project = configStore.getProjectRaw(payload.projectId)
  if (!project) return { ok: false, message: '项目不存在' }
  const environmentIds = Array.from(new Set(payload.environmentIds || [])).filter(Boolean)
  const environments = project.environments.filter((env) => environmentIds.includes(env.id))
  if (environments.length === 0) return { ok: false, message: '请至少选择一个目标环境' }
  const branch = await resolveTaskBranch(project, environments, payload.branch)
  if (!branch) {
    return { ok: false, message: '无法确定发布分支：请在环境或项目的自动发布分支中配置' }
  }
  if (payload.sendMode !== 'local' && payload.sendMode !== 'remote') {
    return { ok: false, message: '发送方式无效' }
  }
  if (payload.assigneeType === 'specific' && !payload.assigneeAgentId) {
    return { ok: false, message: '请选择要指定的客户端' }
  }

  const operator = await resolveOperator(project)
  const host = hostname()
  const machineId = configStore.getMachineId()
  const now = new Date().toISOString()
  const projectKey = project.teamKey || slugify(project.name)
  const targets = buildTaskTargets(project, environmentIds)
  // 远程构建（worktree）需要明确提交；本地构建（领取方本机工作区）不需要固定提交
  let commit: string | undefined
  if (payload.sendMode === 'remote') {
    commit = (payload.commit || '').trim() || undefined
    if (!commit) {
      commit = await resolveLocalTrackingCommit(
        project.localPath.trim(),
        project.gitWatch?.remote || 'origin',
        branch
      )
    }
  }
  const assignee: PublishTaskAssignee =
    payload.assigneeType === 'specific'
      ? { type: 'specific', agentId: payload.assigneeAgentId }
      : { type: 'public' }

  const baseTask: PublishTask = {
    version: 1,
    id: uid(),
    projectKey,
    projectName: project.name,
    branch,
    commit,
    targets,
    status: 'published',
    sender: {
      operator,
      hostname: host,
      machineId,
      sendMode: payload.sendMode
    },
    storedOn: { configServer: '本机', host, repoDir: '' },
    assignee,
    requestedAt: now,
    updatedAt: now,
    note: (payload.note || '').trim() || undefined
  }

  const client = createQueueClient()
  if (!client) return { ok: false, message: '请先配置团队配置仓库连接' }
  try {
    await client.connect()
    const task = await client.withLock(async () => {
      const file = await client.readTasks()
      const full: PublishTask = {
        ...baseTask,
        storedOn: {
          configServer: client.info.label,
          host: client.info.host,
          repoDir: client.info.repoDir
        }
      }
      if (full.assignee.type === 'specific') {
        const agents = await client.readAgents()
        const found = agents.agents.find((agent) => agent.agentId === full.assignee.agentId)
        if (found) {
          full.assignee.operator = found.operator
          full.assignee.hostname = found.hostname
        }
      }
      file.tasks = pruneTasks([full, ...file.tasks])
      file.updatedAt = new Date().toISOString()
      await client.writeTasks(file)
      return full
    })
    return { ok: true, message: '发布任务已提交，等待在线客户端领取', task }
  } catch (err) {
    return { ok: false, message: friendlySshError(err) }
  } finally {
    client.close()
  }
}

/**
 * 领取任务（在锁内完成「发布 → 执行中」的原子状态切换）：
 * - 状态已是执行中 → 返回 conflict（有人先一步接取）；
 * - 同目标存在其它执行中任务 → target-busy；
 * - 成功才返回 task。
 */
export async function claimTask(
  client: TaskQueueClient,
  taskId: string,
  runner: PublishTaskRunner
): Promise<ClaimResult> {
  try {
    return await client.withLock(async () => {
      const file = await client.readTasks()
      const task = file.tasks.find((item) => item.id === taskId)
      if (!task) return { ok: false, code: 'not-found', message: '任务不存在或已被清理' }
      if (task.status === 'running') {
        const who = task.runner
          ? `${task.runner.operator}@${task.runner.hostname}`
          : '其他客户端'
        return { ok: false, code: 'conflict', message: `任务已被 ${who} 先一步接取` }
      }
      if (task.status !== 'published') {
        return {
          ok: false,
          code: 'already-done',
          message: `任务已处于「${publishStatusLabel(task.status)}」状态`
        }
      }
      const busy = file.tasks.find(
        (other) =>
          other.id !== task.id &&
          other.status === 'running' &&
          other.projectKey === task.projectKey &&
          other.targets.some((t) =>
            task.targets.some((m) => normalizeRoot(t.rootDir) === normalizeRoot(m.rootDir))
          )
      )
      if (busy) {
        return {
          ok: false,
          code: 'target-busy',
          message: '同一目标已有任务正在执行中，稍后重试'
        }
      }
      const now = new Date().toISOString()
      task.status = 'running'
      task.runner = { ...runner, claimedAt: runner.claimedAt || now, lastHeartbeatAt: now }
      task.updatedAt = now
      file.updatedAt = now
      await client.writeTasks(file)
      return { ok: true, task }
    })
  } catch (err) {
    return { ok: false, code: 'error', message: friendlySshError(err) }
  }
}

/** 刷新执行中心跳 */
export async function heartbeatTask(
  client: TaskQueueClient,
  taskId: string,
  agentId: string
): Promise<void> {
  await client.withLock(async () => {
    const file = await client.readTasks()
    const task = file.tasks.find((item) => item.id === taskId)
    if (!task || task.status !== 'running') return
    if (agentId && task.runner?.agentId && task.runner.agentId !== agentId) return
    const now = new Date().toISOString()
    task.runner = {
      ...(task.runner ?? { operator: '', hostname: '', claimedAt: now }),
      lastHeartbeatAt: now
    }
    task.updatedAt = now
    file.updatedAt = now
    await client.writeTasks(file)
  })
}

/** 写回执行结果（执行中 → 完成 / 失败） */
export async function completeTask(
  client: TaskQueueClient,
  taskId: string,
  update: CompleteTaskUpdate
): Promise<void> {
  await client.withLock(async () => {
    const file = await client.readTasks()
    const task = file.tasks.find((item) => item.id === taskId)
    if (!task) return
    if (task.status !== 'running' && task.status !== 'published') return
    task.status = update.status
    task.finishedAt = update.finishedAt
    task.updatedAt = update.finishedAt
    task.result = { ...(task.result || {}), ...update.result }
    file.updatedAt = update.finishedAt
    await client.writeTasks(file)
  })
}

/** 将任务切换到手动调整后的状态，并记录调整人与原状态 */
function applyManualStatus(
  task: PublishTask,
  status: PublishTaskStatus,
  by: string,
  at: string
): void {
  const from = task.status
  task.status = status
  task.updatedAt = at
  task.manualAdjust = { by, at, from }
  if (status === 'published') {
    // 重新排队：清空执行方与完成信息，等待执行方重新领取
    delete task.runner
    delete task.finishedAt
    delete task.result
  } else {
    task.finishedAt = at
  }
}

/**
 * 手动调整任务状态，用于解除卡死任务：
 * - 改为「发布」：重新进入待领取队列；
 * - 改为「完成」/「失败」：人工终结任务，记录调整人。
 * 不允许手动改为「执行中」（没有执行方会刷新心跳，只会继续卡住）。
 */
export async function updateTaskStatus(
  taskId: string,
  status: PublishTaskStatus
): Promise<PublishTaskStatusUpdateResult> {
  if (status === 'running') {
    return { ok: false, message: '不能手动改为「执行中」，请改为 发布 / 完成 / 失败' }
  }
  if (status !== 'published' && status !== 'success' && status !== 'failed') {
    return { ok: false, message: '无效的任务状态' }
  }
  let operator = ''
  try {
    operator = await resolveOperator({})
  } catch {
    operator = ''
  }
  const who = `${operator || '未知'} @ ${hostname() || '未知主机'}`
  const now = new Date().toISOString()

  // 本机任务记录（历史本地发送任务）
  const localTask = configStore.getLocalTasks().find((item) => item.id === taskId)
  if (localTask) {
    if (localTask.status === status) {
      return { ok: false, message: `任务已是「${publishStatusLabel(status)}」状态` }
    }
    applyManualStatus(localTask, status, who, now)
    await configStore.saveLocalTask(localTask)
    return { ok: true, message: `任务已手动调整为「${publishStatusLabel(status)}」` }
  }

  const client = createQueueClient()
  if (!client) return { ok: false, message: '请先配置团队配置仓库连接' }
  try {
    await client.connect()
    return await client.withLock(async () => {
      const file = await client.readTasks()
      const task = file.tasks.find((item) => item.id === taskId)
      if (!task) return { ok: false, message: '任务不存在或已被清理' }
      if (task.status === status) {
        return { ok: false, message: `任务已是「${publishStatusLabel(status)}」状态` }
      }
      applyManualStatus(task, status, who, now)
      file.updatedAt = now
      await client.writeTasks(file)
      return { ok: true, message: `任务已手动调整为「${publishStatusLabel(status)}」` }
    })
  } catch (err) {
    return { ok: false, message: friendlySshError(err) }
  } finally {
    client.close()
  }
}

/** 将执行方失联（超过租约无心跳）的执行中任务标记为失败并记录原因 */
export async function markStaleTasks(
  client: TaskQueueClient,
  leaseMs: number
): Promise<PublishTask[]> {
  return client.withLock(async () => {
    const file = await client.readTasks()
    const now = Date.now()
    const stale: PublishTask[] = []
    for (const task of file.tasks) {
      if (task.status !== 'running') continue
      const last = Date.parse(
        task.runner?.lastHeartbeatAt || task.runner?.claimedAt || task.updatedAt || task.requestedAt
      )
      if (!Number.isFinite(last) || now - last <= leaseMs) continue
      const finishedAt = new Date().toISOString()
      task.status = 'failed'
      task.result = {
        ...(task.result || {}),
        message: '执行方失联（超过租约无心跳），请重新发布任务'
      }
      task.finishedAt = finishedAt
      task.updatedAt = finishedAt
      stale.push(task)
    }
    if (stale.length > 0) {
      file.updatedAt = new Date().toISOString()
      await client.writeTasks(file)
    }
    return stale
  })
}

function checkServerCredentials(server: ServerConfig): string | null {
  if (server.authType === 'password') {
    const secret = configStore.getSecret(server.id)
    return secret.password ? null : '本机未保存该服务器的登录密码'
  }
  const keyPath = (server.privateKeyPath || '').trim()
  if (!keyPath) return '服务器未配置密钥文件路径'
  const expanded = expandHome(keyPath)
  try {
    statSync(expanded)
    return null
  } catch {
    return `密钥文件不存在：${expanded}`
  }
}

/**
 * 当前客户端对某条发布任务的本地匹配结果（不含远端写入）。
 * 匹配项目 → 环境 → 部署根目录 → 服务器信息 → 本机凭据 → 本地 Git 仓库。
 */
export async function matchLocalTask(task: PublishTask): Promise<LocalTaskMatch> {
  const projects = configStore.getProjectsRaw()
  let candidates = projects.filter((p) => p.teamKey && p.teamKey === task.projectKey)
  if (candidates.length === 0) {
    candidates = projects.filter(
      (p) => slugify(p.name) === task.projectKey || p.name === task.projectName
    )
  }
  if (candidates.length === 0) {
    return { ok: false, reason: '本地没有匹配的项目配置', details: [] }
  }
  if (candidates.length > 1) {
    return {
      ok: false,
      reason: `匹配到 ${candidates.length} 个本地项目，无法唯一确定`,
      details: []
    }
  }
  const project = candidates[0]
  const details: LocalTaskMatch['details'] = []
  const environmentIds: string[] = []

  for (const target of task.targets) {
    const environment = project.environments.find((env) => env.name === target.environmentName)
    if (!environment) {
      details.push({
        environmentName: target.environmentName,
        ok: false,
        reason: '本地项目没有同名环境'
      })
      continue
    }
    const localRoot = resolveDeployRoot(project.name, project.id, environment)
    if (normalizeRoot(localRoot) !== normalizeRoot(target.rootDir)) {
      details.push({
        environmentName: target.environmentName,
        ok: false,
        reason: `部署根目录不一致（本地：${localRoot}）`
      })
      continue
    }
    if (!environment.serverId) {
      details.push({
        environmentName: target.environmentName,
        ok: false,
        reason: '环境未绑定服务器'
      })
      continue
    }
    const server = configStore.getServer(environment.serverId)
    if (!server) {
      details.push({
        environmentName: target.environmentName,
        ok: false,
        reason: '本机没有该环境的服务器配置'
      })
      continue
    }
    if (target.serverHost && server.host !== target.serverHost) {
      details.push({
        environmentName: target.environmentName,
        ok: false,
        reason: `服务器主机不一致（本地：${server.host}）`
      })
      continue
    }
    if (target.serverUser && server.username !== target.serverUser) {
      details.push({
        environmentName: target.environmentName,
        ok: false,
        reason: `服务器用户不一致（本地：${server.username}）`
      })
      continue
    }
    const credReason = checkServerCredentials(server)
    if (credReason) {
      details.push({
        environmentName: target.environmentName,
        ok: false,
        reason: credReason
      })
      continue
    }
    details.push({ environmentName: target.environmentName, ok: true })
    environmentIds.push(environment.id)
  }

  if (environmentIds.length === 0) {
    return {
      ok: false,
      reason: details.map((d) => `${d.environmentName}：${d.reason}`).join('；') || '没有可执行的环境',
      projectId: project.id,
      projectName: project.name,
      details
    }
  }

  const localPath = (project.localPath || '').trim()
  if (!localPath) {
    return {
      ok: false,
      reason: '项目未配置本地项目目录',
      projectId: project.id,
      projectName: project.name,
      details
    }
  }
  const probe = await probeGitRepo(localPath)
  if (!probe.ok) {
    return {
      ok: false,
      reason: `本地仓库不可用：${probe.reason}`,
      projectId: project.id,
      projectName: project.name,
      details
    }
  }

  return {
    ok: true,
    projectId: project.id,
    projectName: project.name,
    environmentIds,
    details
  }
}

/** 读取任务清单快照（含本机信息、本机任务记录）；只读不加锁 */
export async function getQueueSnapshot(): Promise<PublishQueueSnapshot> {
  const listener = configStore.getQueueListener()
  const machineId = configStore.getMachineId()
  const localTasks = configStore.getLocalTasks()
  let operator = ''
  try {
    operator = await resolveOperator({})
  } catch {
    operator = ''
  }
  const local = {
    machineId,
    agentId: machineId,
    operator,
    hostname: hostname(),
    listener
  }
  const client = createQueueClient()
  if (!client) {
    return {
      ok: false,
      message: '请先配置团队配置仓库连接',
      tasks: [],
      agents: [],
      local,
      localTasks
    }
  }
  try {
    await client.connect()
    const { tasks, agents } = await readQueueState(client)
    return { ok: true, tasks, agents, local, localTasks }
  } catch (err) {
    return {
      ok: false,
      message: friendlySshError(err),
      tasks: [],
      agents: [],
      local,
      localTasks
    }
  } finally {
    client.close()
  }
}

/** 本地可执行性预览：对指定任务计算本机匹配结果，不写任何状态 */
export async function previewLocalTask(taskId: string): Promise<LocalTaskMatch> {
  const localTask = configStore.getLocalTasks().find((item) => item.id === taskId)
  if (localTask) return matchLocalTask(localTask)
  const client = createQueueClient()
  if (!client) {
    return { ok: false, reason: '请先配置团队配置仓库连接', details: [] }
  }
  try {
    await client.connect()
    const file = await client.readTasks()
    const task = file.tasks.find((item) => item.id === taskId)
    if (!task) return { ok: false, reason: '任务不存在', details: [] }
    return await matchLocalTask(task)
  } catch (err) {
    return { ok: false, reason: friendlySshError(err), details: [] }
  } finally {
    client.close()
  }
}

/** 本机默认监听配置（供 UI 读取） */
export function getDefaultListenerConfig(): QueueListenerConfig {
  return configStore.getQueueListener()
}
