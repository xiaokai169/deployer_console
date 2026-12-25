import { promises as fs } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { app, BrowserWindow, type WebContents } from 'electron'
import type {
  DiffResult,
  EnvironmentConfig,
  GitRefInfo,
  JobKind,
  JobStartPayload,
  JobState,
  JobStatus,
  LogEntry,
  LogLevel,
  Manifest,
  Project,
  ServerConfig,
  StartJobResult,
  Target,
  TargetProgress,
  TargetProgressStatus
} from '@shared/types'
import { configStore } from './config-store'
import { buildManifest, validateArtifacts, walkFiles, type WalkedFile } from './artifact'
import { runCommand } from './build-runner'
import { groupEnvironments, parseBuildEnv, profileFor, type BuildProfile } from './build-profile'
import { createSnapshot, profileFingerprint, resolveSnapshot } from './artifact-store'
import { createArchive } from './packager'
import { SshClient, friendlySshError } from './ssh-client'
import {
  acquireDeployLock,
  deployRemote,
  ensureDeployRoot,
  getCurrentRelease,
  listReleaseDirs,
  preflightRemote,
  readCurrentDeployed,
  remotePaths,
  rollbackRemote,
  type DeployLockHandle
} from './remote-deployer'
import { diffManifests } from './diff'
import {
  prepareWorkspace,
  removeWorkspace,
  resolveRemoteBranchCommit,
  workspaceDir
} from './git-workspace'
import { runtimeTargetFor, serverFor } from './runtime-target'
import { resolveOperator } from './operator'
import { notifyJobFinished } from './notify'
import { runRsync } from './rsync'
import { runWithConcurrency } from '../utils/semaphore'
import { readLocalGitInfo } from '../utils/git'
import { withRetry } from '../utils/retry'
import { archiveTimestamp, formatBytes, logTime, releaseTimestamp, toError } from '../utils/time'
import { pjoin, shq } from '../utils/shell'

interface BuildArtifacts {
  distDir: string
  files: WalkedFile[]
  manifest: Manifest
  totalBytes: number
  archivePath?: string
  archiveName?: string
  /** 本次产物固化成的快照 */
  snapshotId?: string
  snapshotFingerprint?: string
  snapshotCommit?: string
}

/** 任务结束时回传给队列等内部调用方的结果 */
export interface JobCompletion {
  status: JobStatus
  message: string
  releaseName?: string
  gitRef?: GitRefInfo
}

interface BuildOptions {
  base: number
  span: number
  needArchive: boolean
  /** 仅发布模式：跳过构建命令，直接使用现有产物 */
  skipBuildCommand?: boolean
  /** 从独立部署工作区构建（不影响用户当前分支） */
  workspace?: { commit: string; branch?: string }
  /** 本组目标的有效构建配置 */
  profile: BuildProfile
  /** 本组构建结果服务的环境（写入快照元信息） */
  environments: EnvironmentConfig[]
}

function kindName(kind: JobKind): string {
  switch (kind) {
    case 'preflight':
      return '预检'
    case 'build':
      return '构建'
    case 'deploy':
      return '发布'
    case 'deploy-only':
      return '快照发布'
    case 'rollback':
      return '回滚'
    default:
      return '任务'
  }
}

function materializeArchiveName(project: Project): string {
  const template = (project.build.archiveName || '{name}-{timestamp}.tar.gz').trim()
  const safeName =
    project.name
      .replace(/[\\/:*?"<>|\s]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'app'
  const now = new Date()
  const name = template
    .replace(/\{timestamp\}/g, archiveTimestamp(now))
    .replace(/\{(name|project)\}/g, safeName)
    .replace(/[\\/]+/g, '-')
  return name || `${safeName}-${archiveTimestamp(now)}.tar.gz`
}

export class DeployEngine {
  private readonly projectId: string
  private readonly jobId: string
  private readonly onFinished?: () => void
  private readonly onComplete?: (completion: JobCompletion) => void
  private state: JobState
  private controller: AbortController | null = null
  private sender: WebContents | null = null
  private logSeq = 0
  /** 本次发布生成的版本名（供队列执行器写入任务结果） */
  private lastReleaseName?: string
  /** 本次任务产生或使用的快照，用于写入流水记录 */
  private lastSnapshotId?: string
  /** 本次构建对应的分支 / 提交，用于流水溯源 */
  private gitRef?: GitRefInfo
  /** 本次任务因目标环境已在该提交上而整体跳过（未实际构建/发布） */
  private skipped = false
  /** 本地工作区本次任务是否已自增过版本号（多构建分组时只加一次） */
  private versionBumped = false
  /** 全局进度只增不减，避免并发目标互相把进度条拉回去 */
  private lastPercent = 0
  /** 当前构建分组的进度上下文（构建 0-40%，部署 40-100%） */
  private groupProgress: {
    base: number
    span: number
    fractions: Map<string, number>
  } | null = null
  /** 每个目标（环境）的独立进度，key 为环境 ID */
  private targetStates = new Map<string, TargetProgress>()

  /**
   * 每个项目一个独立实例：状态、日志序号、进度与取消控制器都互不共享，
   * 因此不同项目的任务可以真正并行；同一项目由注册表保证串行。
   */
  constructor(options: {
    projectId: string
    jobId: string
    onFinished?: () => void
    onComplete?: (completion: JobCompletion) => void
  }) {
    this.projectId = options.projectId
    this.jobId = options.jobId
    this.onFinished = options.onFinished
    this.onComplete = options.onComplete
    this.state = {
      kind: null,
      status: 'idle',
      stage: '',
      percent: 0,
      text: '空闲',
      projectId: this.projectId,
      jobId: this.jobId
    }
  }

  getState(): JobState {
    return { ...this.state }
  }

  isRunning(): boolean {
    return this.controller !== null
  }

  async start(
    payload: JobStartPayload,
    sender: WebContents | null
  ): Promise<{ started: boolean; message?: string }> {
    if (this.controller) {
      return { started: false, message: '已有任务正在执行，请等待结束或先取消' }
    }
    const project = configStore.getProjectRaw(payload.projectId)
    if (!project) return { started: false, message: '项目不存在或已被删除' }

    let worktreeSource: { commit: string; branch?: string } | undefined
    let effectivePayload = payload
    let remoteWarning: string | undefined

    const environments = project.environments.filter((env) =>
      payload.environmentIds.includes(env.id)
    )
    if (
      (payload.kind === 'preflight' ||
        payload.kind === 'deploy' ||
        payload.kind === 'deploy-only' ||
        payload.kind === 'rollback') &&
      environments.length === 0
    ) {
      return { started: false, message: '请先勾选要操作的环境' }
    }
    if (
      (payload.kind === 'build' || payload.kind === 'deploy' || payload.kind === 'preflight') &&
      !project.localPath.trim()
    ) {
      return { started: false, message: '请先配置本地项目目录' }
    }
    if (payload.kind === 'deploy-only' && !payload.snapshotId) {
      return { started: false, message: '仅发布必须选择一个产物快照，禁止直接发布本地 dist' }
    }

    // 远程构建：自动触发自带触发提交；手动远程构建只带分支，需要解析远程分支最新提交
    if (payload.source?.mode === 'worktree') {
      let commit = payload.source.commit || ''
      let branch = payload.source.branch
      if (!/^[0-9a-f]{7,64}$/i.test(commit)) {
        if (!branch) return { started: false, message: '远程构建需要指定远程分支' }
        const resolved = await resolveRemoteBranchCommit(
          project.localPath.trim(),
          project.gitWatch?.remote || 'origin',
          branch
        )
        // 解析远程分支期间可能有其他任务启动，重新检查占用
        if (this.controller) {
          return { started: false, message: '已有任务正在执行，请等待结束或先取消' }
        }
        if (!resolved.ok || !resolved.commit) {
          return { started: false, message: resolved.message || '无法解析远程分支提交' }
        }
        commit = resolved.commit
        branch = resolved.branch ?? branch
        remoteWarning = resolved.warning
        effectivePayload = {
          ...payload,
          source: { mode: 'worktree', commit, branch },
          gitRef: payload.gitRef ?? { branch, commit }
        }
      }
      if (!/^[0-9a-f]{7,64}$/i.test(commit)) {
        return { started: false, message: '构建提交信息无效' }
      }
      worktreeSource = { commit, branch }
    }

    this.sender = sender
    this.controller = new AbortController()
    this.lastPercent = 0
    this.groupProgress = null
    this.skipped = false
    // 每个目标单独维护进度，界面据此为每个服务器显示各自的进度条
    this.targetStates.clear()
    for (const environment of environments) {
      this.targetStates.set(environment.id, {
        percent: 0,
        text: '等待执行',
        status: 'waiting'
      })
    }
    this.setState({
      kind: effectivePayload.kind,
      status: 'running',
      stage: 'start',
      percent: 0,
      text: '准备中...',
      targets: this.snapshotTargets(),
      trigger: effectivePayload.trigger ?? 'manual'
    })
    if (remoteWarning) this.log('WARN', remoteWarning)
    const environmentNames = environments.map((env) => env.name).join('、')
    this.log(
      'INFO',
      `${kindName(effectivePayload.kind)}开始：${project.name}${
        environmentNames ? ` → ${environmentNames}` : ''
      }${worktreeSource ? '（远程构建）' : ''}`
    )

    void this.run(effectivePayload, project, environments, this.controller.signal)
    return { started: true }
  }

  cancel(): void {
    if (!this.controller) return
    if (this.state.status !== 'running') return
    this.log('WARN', '收到取消指令，正在终止任务...')
    // 立即更新状态文案，界面能马上感知到“正在取消”，而不是等任务真正结束
    this.setState({ ...this.state, text: '正在取消，等待当前步骤中止...' })
    this.controller.abort()
  }

  private async run(
    payload: JobStartPayload,
    project: Project,
    environments: EnvironmentConfig[],
    signal: AbortSignal
  ): Promise<void> {
    const startedAt = new Date().toISOString()
    const logBase = this.logSeq
    this.lastSnapshotId = payload.snapshotId
    let status: JobStatus = 'failed'
    try {
      this.gitRef = await this.resolveGitRef(payload, project)
      if (this.gitRef) {
        this.setState({ ...this.state, gitRef: this.gitRef })
        const refLabel =
          [this.gitRef.branch, this.gitRef.commit?.slice(0, 8)].filter(Boolean).join(' @ ') || ''
        if (refLabel) {
          this.log(
            'INFO',
            `构建来源：${refLabel}${this.gitRef.dirty ? '（工作区含未提交改动）' : ''}`
          )
        }
      }
      let message = ''
      const workspace =
        payload.source?.mode === 'worktree' && payload.source.commit
          ? { commit: payload.source.commit, branch: payload.source.branch }
          : undefined
      if (payload.kind === 'preflight')
        message = await this.doPreflight(project, environments, signal)
      else if (payload.kind === 'build')
        message = await this.doBuildOnly(project, environments, signal)
      else if (payload.kind === 'deploy')
        message = await this.doDeploy(project, environments, signal, false, workspace)
      else if (payload.kind === 'deploy-only')
        message = await this.doDeploy(project, environments, signal, true, workspace, payload.snapshotId)
      else message = await this.doRollback(project, environments, payload.releaseName, signal)

      if (signal.aborted) throw new Error('已取消')
      status = 'success'
      this.setState({ ...this.state, status: 'success', percent: 100, text: message })
      this.log('OK', message)
    } catch (err) {
      const canceled = signal.aborted
      const message = canceled ? '任务已取消' : friendlySshError(err)
      status = canceled ? 'canceled' : 'failed'
      if (!canceled) this.log('ERROR', `任务失败：${message}`)
      this.setState({ ...this.state, status, text: message })
    } finally {
      const finalMessage = this.state.text
      try {
        // 项目已被删除时不再写回流水，避免把配置重新“复活”
        if (configStore.getProjectRaw(project.id)) {
          await configStore.addFlow(project.id, {
            id: `${Date.now().toString(36)}-${(this.logSeq + 1).toString(36)}`,
            projectId: project.id,
            kind: payload.kind,
            status,
            startedAt,
            finishedAt: new Date().toISOString(),
            message: finalMessage,
            environmentIds: environments.map((env) => env.id),
            snapshotId: this.lastSnapshotId,
            logCount: Math.max(0, this.logSeq - logBase),
            trigger: payload.trigger ?? 'manual',
            gitRef: this.gitRef
          })
        }
      } catch (err) {
        console.error('[flow] 流水记录写入失败', err)
      }
      // 钉钉通知：发布 / 构建 / 回滚结束后推送（预检属于准备工作，不打扰群）
      if (payload.kind !== 'preflight') {
        notifyJobFinished({
          projectName: project.name,
          kind: payload.kind,
          status,
          message: finalMessage,
          environmentNames: environments.map((environment) => environment.name),
          trigger: payload.trigger ?? 'manual',
          gitRef: this.gitRef,
          startedAt,
          finishedAt: new Date().toISOString(),
          skipped: status === 'success' && this.skipped
        })
      }
      this.finalizeTargets(status)
      // 流水落盘后再通知渲染进程，保证刷新时能看到本次记录
      this.emit('job:done', { status, message: finalMessage })
      this.controller = null
      this.sender = null
      this.onFinished?.()
      this.onComplete?.({
        status,
        message: finalMessage,
        releaseName: this.lastReleaseName,
        gitRef: this.gitRef
      })
    }
  }

  /**
   * 解析本次发布对应的分支 / 提交，仅用于流水溯源。
   * 优先级：调用方显式传入（自动发布）> 快照记录的构建来源 > 本地工作区当前 HEAD。
   * 任何失败都只返回 undefined，不阻塞发布。
   */
  private async resolveGitRef(
    payload: JobStartPayload,
    project: Project
  ): Promise<GitRefInfo | undefined> {
    if (payload.gitRef && (payload.gitRef.branch || payload.gitRef.commit)) {
      const ref: GitRefInfo = { ...payload.gitRef }
      // 本地工作区构建时补充「未提交改动」标记；独立工作区是从提交检出的，始终干净
      if (ref.dirty === undefined && payload.source?.mode !== 'worktree') {
        const localPath = project.localPath.trim()
        if (localPath) {
          const info = await readLocalGitInfo(localPath)
          if (info) ref.dirty = info.dirty
        }
      }
      return ref
    }

    if (payload.kind === 'deploy-only' && payload.snapshotId) {
      try {
        const resolved = await resolveSnapshot(project.id, payload.snapshotId)
        const meta = resolved.snapshot
        if (meta.branch || meta.commit) {
          return { branch: meta.branch, commit: meta.commit }
        }
      } catch {
        // 快照读取失败由后续加载流程统一报错
      }
    }

    const localPath = project.localPath.trim()
    if (!localPath) return undefined
    try {
      return (await readLocalGitInfo(localPath)) ?? undefined
    } catch {
      return undefined
    }
  }

  private async doPreflight(
    project: Project,
    environments: EnvironmentConfig[],
    signal: AbortSignal
  ): Promise<string> {
    this.setStage('preflight', '环境预检')
    this.setProgress(0, '检查本地环境...')
    const errors: string[] = []
    const localPath = project.localPath.trim()

    if (!localPath) {
      errors.push('未配置本地项目目录')
      this.log('ERROR', '未配置本地项目目录')
    } else {
      const isDir = await fs
        .stat(localPath)
        .then((s) => s.isDirectory())
        .catch(() => false)
      if (!isDir) {
        errors.push('本地项目目录不存在')
        this.log('ERROR', `本地项目目录不存在：${localPath}`)
      } else {
        this.log('OK', `本地项目目录：${localPath}`)
        if (project.build.mode !== 'artifact' && /npm|pnpm|yarn/.test(project.build.buildCommand)) {
          const hasPkg = await fs
            .stat(join(localPath, 'package.json'))
            .then((s) => s.isFile())
            .catch(() => false)
          if (hasPkg) this.log('INFO', '检测到 package.json')
          else {
            errors.push('项目缺少 package.json')
            this.log('ERROR', '项目缺少 package.json，无法执行包管理器构建命令')
          }
        }
        this.log(
          'INFO',
          `${
            project.build.mode === 'artifact' ? '成品目录（直接校验）' : '构建产物目录（构建后校验）'
          }：${join(localPath, project.build.distDir)}`
        )
      }
    }

    this.setProgress(10, '检查环境服务器...')
    if (environments.length === 0) {
      this.log('WARN', '未勾选环境，仅完成本地检查')
    } else {
      await runWithConcurrency(
        environments,
        Math.max(1, project.strategy.concurrency || 1),
        async (environment) => {
          if (signal.aborted) throw new Error('已取消')
          this.setProgress(20, `[${environment.name}] 连接测试...`)
          let server: ServerConfig
          let target: Target
          try {
            server = serverFor(environment)
            target = runtimeTargetFor(project, environment)
          } catch (err) {
            const msg = toError(err).message
            this.log('ERROR', `[${environment.name}] ${msg}`, environment.id)
            errors.push(`[${environment.name}] ${msg}`)
            return
          }
          const ssh = new SshClient(
            server,
            configStore.getSecret(server.id),
            Math.min((project.strategy.timeoutSec || 60) * 1000, 60000),
            signal
          )
          try {
            await ssh.connect()
            this.log(
              'OK',
              `[${environment.name}] SSH 连接成功（${server.username}@${server.host}:${server.port}）`,
              environment.id
            )
            const profile = profileFor(project, environment)
            const modeLabel =
              project.build.mode === 'artifact'
                ? '成品模式（不执行构建）'
                : `构建命令：${profile.buildCommand || '（跳过）'}`
            const dirLabel = project.build.mode === 'artifact' ? '成品目录' : '产物目录'
            this.log(
              'INFO',
              `[${environment.name}] ${modeLabel}；${dirLabel}：${profile.distDir}`,
              environment.id
            )
            const remoteErrors = await preflightRemote(
              ssh,
              target,
              (level, msg) => this.log(level, `[${environment.name}] ${msg}`, environment.id),
              (project.strategy.timeoutSec || 300) * 1000
            )
            for (const remoteError of remoteErrors) {
              errors.push(`[${environment.name}] ${remoteError}`)
            }
          } catch (err) {
            const msg = friendlySshError(err)
            this.log('ERROR', `[${environment.name}] ${msg}`, environment.id)
            errors.push(`[${environment.name}] ${msg}`)
          } finally {
            ssh.close()
          }
        },
        { signal }
      )
    }

    this.setProgress(95, '汇总预检结果...')
    if (errors.length > 0) throw new Error(`预检未通过：${errors.length} 项错误`)
    return '预检通过，可以发布'
  }

  private async doBuildOnly(
    project: Project,
    environments: EnvironmentConfig[],
    signal: AbortSignal
  ): Promise<string> {
    const effectiveEnvironments =
      environments.length > 0 ? environments : project.environments
    const groups = groupEnvironments(project, effectiveEnvironments)
    if (groups.length === 0) {
      groups.push({ key: 'default', profile: profileFor(project), environments: [] })
    }
    let fileCount = 0
    let totalBytes = 0
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index]
      const base = (index / groups.length) * 95
      const span = 95 / groups.length
      const label =
        group.environments.length > 0
          ? group.environments.map((env) => env.name).join('、')
          : '项目默认'
      this.log(
        'INFO',
        `构建配置 ${index + 1}/${groups.length}：${label}（命令：${
          group.profile.buildCommand || '跳过'
        }）`
      )
      const artifacts = await this.runBuild(project, signal, {
        base,
        span,
        needArchive: project.build.package,
        profile: group.profile,
        environments: group.environments
      })
      const diffEnvironments =
        group.environments.length > 0 ? group.environments : project.environments
      this.emitDiffs(project, diffEnvironments, artifacts.manifest)
      fileCount += artifacts.files.length
      totalBytes += artifacts.totalBytes
    }
    this.setProgress(100, '构建完成')
    return `构建完成：${fileCount} 个文件，${formatBytes(totalBytes)}`
  }

  private async doDeploy(
    project: Project,
    environments: EnvironmentConfig[],
    signal: AbortSignal,
    skipBuildCommand = false,
    workspace?: { commit: string; branch?: string },
    snapshotId?: string
  ): Promise<string> {
    // 自动发布去重：构建前先确认目标服务器是否已在该提交上，避免多台机器重复构建发布
    let activeEnvironments = environments
    const commit = this.gitRef?.commit
    if (
      (this.state.trigger === 'auto' || this.state.trigger === 'queue') &&
      commit &&
      !snapshotId &&
      !this.gitRef?.dirty
    ) {
      const pending = await this.filterPendingEnvironments(project, environments, commit, signal)
      if (pending.length === 0) {
        const short = commit.slice(0, 8)
        this.skipped = true
        this.log('INFO', `目标服务器均已在该提交上（${short}），跳过本次发布`)
        return `已跳过：${environments.map((env) => env.name).join('、')} 均已在提交 ${short} 上`
      }
      if (pending.length !== environments.length) {
        const skipped = environments.filter((env) => !pending.includes(env))
        this.log(
          'INFO',
          `已在本次提交上、本次跳过：${skipped.map((env) => env.name).join('、')}`
        )
      }
      activeEnvironments = pending
    }

    let snapshotArtifacts: BuildArtifacts | null = null
    let groups: ReturnType<typeof groupEnvironments>
    if (skipBuildCommand) {
      snapshotArtifacts = await this.loadSnapshotArtifacts(
        project,
        activeEnvironments,
        snapshotId || '',
        signal
      )
      groups = [
        {
          key: 'snapshot',
          profile: profileFor(project, activeEnvironments[0]),
          environments: activeEnvironments
        }
      ]
    } else {
      groups = groupEnvironments(project, activeEnvironments)
    }
    const releaseName = releaseTimestamp()
    this.lastReleaseName = releaseName
    const timeoutMs = (project.strategy.timeoutSec || 300) * 1000
    const concurrency = Math.max(1, project.strategy.concurrency || 1)
    const retries = Math.max(0, project.strategy.retries || 0)
    const policy = project.strategy.failPolicy
    let stopped = false
    let successCount = 0
    const failures: string[] = []
    this.groupProgress = null

    const totalGroups = Math.max(1, groups.length)
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
      if (stopped || signal.aborted) break
      const group = groups[groupIndex]
      const base = (groupIndex / totalGroups) * 100
      const span = 100 / totalGroups
      const groupNames = group.environments.map((env) => env.name).join('、')
      if (groups.length > 1) {
        this.log(
          'INFO',
          `构建环境 ${groupIndex + 1}/${groups.length}：${groupNames}（命令：${
            group.profile.buildCommand || '跳过'
          }）`
        )
      }

      let artifacts: BuildArtifacts
      try {
        artifacts =
          snapshotArtifacts ??
          (await this.runBuild(project, signal, {
            base,
            span: span * 0.4,
            needArchive: project.build.package && project.build.transfer !== 'rsync',
            skipBuildCommand,
            workspace,
            profile: group.profile,
            environments: group.environments
          }))
      } catch (err) {
        if (signal.aborted) throw new Error('已取消')
        const message = friendlySshError(err)
        this.log('ERROR', `构建失败（${groupNames}）：${message}`)
        failures.push(`${groupNames}：${message}`)
        if (policy === 'stop') {
          stopped = true
          throw new Error(`构建失败：${message}`)
        }
        continue
      }

      this.beginGroupProgress(base + span * 0.4, span * 0.6, group.environments)
      const results = await runWithConcurrency(
        group.environments,
        concurrency,
        async (environment) => {
          const previous = configStore.getManifest(project.id, environment.id)
          const diff = diffManifests(previous, artifacts.manifest)
          this.emit('job:diff', { targetId: environment.id, diff })

          let server: ServerConfig
          let target: Target
          try {
            server = serverFor(environment)
            target = runtimeTargetFor(project, environment)
          } catch (err) {
            const error = toError(err)
            this.log('ERROR', `[${environment.name}] ${error.message}`, environment.id)
            throw error
          }

          try {
            await withRetry(
              async (attempt) => {
                if (signal.aborted) throw new Error('已取消')
                if (attempt > 1) {
                  this.log(
                    'WARN',
                    `[${environment.name}] 第 ${attempt} 次尝试...`,
                    environment.id
                  )
                  this.setTarget(environment.id, {
                    percent: 0,
                    text: '重试中',
                    status: 'running'
                  })
                }
                await this.deployToTarget({
                  project,
                  server,
                  target,
                  artifacts,
                  releaseName,
                  diff,
                  signal,
                  timeoutMs
                })
              },
              retries,
              (error, attempt) =>
                this.log(
                  'WARN',
                  `[${environment.name}] 部署失败（${friendlySshError(error)}），准备第 ${attempt} 次重试`,
                  environment.id
                ),
              signal
            )

            successCount += 1
            this.setTarget(environment.id, {
              percent: 100,
              text: '发布成功',
              status: 'success'
            })
            await configStore.setManifest(project.id, environment.id, artifacts.manifest)
            await configStore.addHistory(project.id, environment.id, {
              name: releaseName,
              operator: await resolveOperator(project),
              createdAt: new Date().toISOString(),
              snapshotId: artifacts.snapshotId,
              commit: artifacts.snapshotCommit
            })
          } catch (err) {
            const error = toError(err)
            this.log(
              'ERROR',
              `[${environment.name}] 发布失败：${friendlySshError(error)}`,
              environment.id
            )
            this.setTarget(environment.id, { text: '发布失败', status: 'failed' })
            if (policy === 'stop') stopped = true
            if (policy === 'rollback' && !signal.aborted) {
              await this.autoRollback(project, server, target, releaseName, timeoutMs)
            }
            throw error
          }
        },
        { signal, shouldStop: () => stopped }
      )

      for (const result of results) {
        if (!result.ok) failures.push(`[${result.item.name}] ${friendlySshError(result.error)}`)
      }
    }

    if (signal.aborted) throw new Error('已取消')
    if (failures.length > 0) {
      throw new Error(`${failures.length} 项发布失败：${failures.join('；')}`)
    }
    if (workspace && !project.gitWatch.keepWorkspace) {
      try {
        await removeWorkspace(
          project.localPath.trim(),
          workspaceDir(app.getPath('userData'), project.id)
        )
        this.log('INFO', '已清理部署工作区')
      } catch (err) {
        this.log('WARN', `清理部署工作区失败：${toError(err).message}`)
      }
    }

    this.setProgress(100, skipBuildCommand ? '快照发布完成' : '发布完成')
    return `${skipBuildCommand ? '快照发布' : '发布'}完成：${successCount} 个目标，版本 ${releaseName}`
  }

  /**
   * 自动发布去重：并发查询各环境目标服务器当前实际部署的提交，
   * 返回仍需发布的环境。查询失败按“未发布”处理，交给正常流程报错，避免漏发。
   */
  private async filterPendingEnvironments(
    project: Project,
    environments: EnvironmentConfig[],
    commit: string,
    signal: AbortSignal
  ): Promise<EnvironmentConfig[]> {
    const timeoutMs = Math.min((project.strategy.timeoutSec || 300) * 1000, 60000)
    const results = await runWithConcurrency(
      environments,
      Math.max(1, project.strategy.concurrency || 1),
      async (environment) => {
        let ssh: SshClient | null = null
        try {
          const server = serverFor(environment)
          const target = runtimeTargetFor(project, environment)
          ssh = new SshClient(server, configStore.getSecret(server.id), timeoutMs, signal)
          await ssh.connect()
          return await readCurrentDeployed(ssh, target, timeoutMs)
        } finally {
          ssh?.close()
        }
      },
      { signal }
    )

    const pending: EnvironmentConfig[] = []
    for (let index = 0; index < environments.length; index += 1) {
      const environment = environments[index]
      const result = results[index]
      let by = ''
      let deployed = false
      if (result?.ok && result.value?.commit === commit) {
        deployed = true
        by = [result.value.operator, result.value.deployedAt].filter(Boolean).join(' ')
      }
      if (deployed) {
        this.log(
          'INFO',
          `[${environment.name}] 目标已在该提交上${by ? `（由 ${by} 发布）` : ''}，跳过`,
          environment.id
        )
        continue
      }
      pending.push(environment)
    }
    return pending
  }

  private async deployToTarget(args: {
    project: Project
    server: ServerConfig
    target: Target
    artifacts: BuildArtifacts
    releaseName: string
    diff: DiffResult
    signal: AbortSignal
    timeoutMs: number
  }): Promise<void> {
    const { project, server, target, artifacts, releaseName, diff, signal, timeoutMs } = args
    const report = (fraction: number, text: string): void => {
      this.reportTargetProgress(target.id, fraction, `[${target.name}] ${text}`)
    }

    const ssh = new SshClient(
      server,
      configStore.getSecret(server.id),
      Math.min(timeoutMs, 60000),
      signal
    )
    let lock: DeployLockHandle | null = null
    try {
      report(0.02, '连接服务器...')
      this.log('INFO', `[${target.name}] 连接 ${target.username}@${target.host}:${target.port}`, target.id)
      await ssh.connect()
      this.log('OK', `[${target.name}] SSH 连接成功`, target.id)

      await ensureDeployRoot(ssh, target, timeoutMs, (level, msg) =>
        this.log(level, `[${target.name}] ${msg}`, target.id)
      )

      lock = await acquireDeployLock(
        ssh,
        target,
        {
          operator: await resolveOperator(project),
          projectName: project.name,
          releaseName
        },
        timeoutMs,
        (level, msg) => this.log(level, `[${target.name}] ${msg}`, target.id)
      )

      // 并发兜底：拿到锁后再次确认，避免两台机器同时通过预检后重复部署同一提交
      if (
        (this.state.trigger === 'auto' || this.state.trigger === 'queue') &&
        this.gitRef?.commit &&
        !this.gitRef.dirty
      ) {
        const deployed = await readCurrentDeployed(ssh, target, timeoutMs)
        if (deployed?.commit === this.gitRef.commit) {
          const by = [deployed.operator, deployed.deployedAt].filter(Boolean).join(' ')
          report(1, '已是最新，跳过')
          this.log(
            'OK',
            `[${target.name}] 目标已在该提交上${by ? `（由 ${by} 发布）` : ''}，跳过重复发布`,
            target.id
          )
          return
        }
      }

      const paths = remotePaths(target)
      const releaseDir = pjoin(paths.releases, releaseName)
      const remoteOptions = {
        ssh,
        target,
        releaseName,
        timeoutMs,
        log: (level: LogLevel, msg: string) => this.log(level, `[${target.name}] ${msg}`, target.id),
        operator: await resolveOperator(project),
        projectName: project.name,
        gitRef: this.gitRef,
        diff
      }

      if (project.build.transfer === 'rsync') {
        report(0.08, 'rsync 同步中...')
        await ssh.exec(`mkdir -p ${shq(paths.releases)} ${shq(releaseDir)}`, { timeoutMs })
        await runRsync({
          target,
          localDir: artifacts.distDir,
          remoteDir: releaseDir,
          timeoutMs,
          signal,
          onProgress: (percent) => report(0.08 + 0.57 * (percent / 100), `rsync 同步中 ${percent}%`),
          onLine: (line, stream) =>
            this.log(stream === 'stderr' ? 'WARN' : 'INFO', `[${target.name}] ${line}`, target.id)
        })
        this.log('OK', `[${target.name}] rsync 同步完成`, target.id)
        report(0.7, '远端切换...')
        await deployRemote({ ...remoteOptions, skipExtract: true, signal })
      } else if (artifacts.archivePath && artifacts.archiveName) {
        report(0.08, '上传压缩包...')
        const remoteArchive = pjoin(paths.uploads, artifacts.archiveName)
        await ssh.exec(`mkdir -p ${shq(paths.uploads)}`, { timeoutMs })
        await ssh.upload(artifacts.archivePath, remoteArchive, (transferred, total) => {
          const percent = total > 0 ? Math.round((transferred / total) * 100) : 0
          report(0.08 + 0.57 * (percent / 100), `上传中 ${percent}%`)
        })
        this.log('OK', `[${target.name}] 上传完成：${artifacts.archiveName}`, target.id)
        report(0.7, '远端解压与切换...')
        await deployRemote({ ...remoteOptions, archiveRemotePath: remoteArchive, signal })
      } else {
        const files = artifacts.files
        report(0.08, '逐文件上传...')
        await ssh.uploadDirectory(
          artifacts.distDir,
          releaseDir,
          files,
          (percent, text) => report(0.08 + 0.57 * (percent / 100), `上传中 ${percent}%（${text.split('/').pop()}）`),
          signal
        )
        this.log('OK', `[${target.name}] 上传完成：${files.length} 个文件`, target.id)
        report(0.7, '远端切换...')
        await deployRemote({ ...remoteOptions, skipExtract: true, signal })
      }

      report(1, `版本 ${releaseName}`)
      this.log('OK', `[${target.name}] 发布完成（版本 ${releaseName}）`, target.id)
    } finally {
      if (lock) await lock.release()
      ssh.close()
    }
  }

  private async autoRollback(
    project: Project,
    server: ServerConfig,
    target: Target,
    failedReleaseName: string,
    timeoutMs: number
  ): Promise<void> {
    const ssh = new SshClient(
      server,
      configStore.getSecret(server.id),
      Math.min(timeoutMs, 60000)
    )
    let lock: DeployLockHandle | null = null
    try {
      await ssh.connect()
      lock = await acquireDeployLock(
        ssh,
        target,
        { operator: '自动回滚', projectName: project.name, releaseName: failedReleaseName },
        timeoutMs,
        (level, msg) => this.log(level, `[${target.name}] ${msg}`, target.id)
      )
      const paths = remotePaths(target)
      const current = await getCurrentRelease(ssh, target, timeoutMs)
      const failedDir = pjoin(paths.releases, failedReleaseName)
      if (current !== failedDir) {
        this.log('WARN', `[${target.name}] current 尚未切换到失败版本，无需自动回滚`, target.id)
        return
      }
      const releases = await listReleaseDirs(ssh, paths.releases, timeoutMs)
      const previous = releases.find((r) => r.name !== failedReleaseName)
      if (!previous) {
        this.log('WARN', `[${target.name}] 没有可回滚的历史版本`, target.id)
        return
      }
      await rollbackRemote({
        ssh,
        target,
        releaseName: previous.name,
        timeoutMs,
        log: (level, msg) => this.log(level, `[${target.name}] ${msg}`, target.id)
      })
      this.log('OK', `[${target.name}] 已自动回滚到 ${previous.name}`, target.id)
    } catch (err) {
      this.log('ERROR', `[${target.name}] 自动回滚失败：${friendlySshError(err)}`, target.id)
    } finally {
      if (lock) await lock.release()
      ssh.close()
    }
  }

  private async doRollback(
    project: Project,
    environments: EnvironmentConfig[],
    releaseName: string | undefined,
    signal: AbortSignal
  ): Promise<string> {
    this.setStage('rollback', '回滚版本')
    const timeoutMs = (project.strategy.timeoutSec || 300) * 1000
    const results = await runWithConcurrency(
      environments,
      Math.max(1, project.strategy.concurrency || 1),
      async (environment, index) => {
        if (signal.aborted) throw new Error('已取消')
        const server = serverFor(environment)
        const target = runtimeTargetFor(project, environment)
        const ssh = new SshClient(
          server,
          configStore.getSecret(server.id),
          Math.min(timeoutMs, 60000),
          signal
        )
        let lock: DeployLockHandle | null = null
        try {
          this.log('INFO', `[${environment.name}] 连接服务器...`, environment.id)
          await ssh.connect()
          lock = await acquireDeployLock(
            ssh,
            target,
            {
              operator: await resolveOperator(project),
              projectName: project.name,
              releaseName: releaseName || '回滚'
            },
            timeoutMs,
            (level, msg) => this.log(level, `[${environment.name}] ${msg}`, environment.id)
          )
          const name = await rollbackRemote({
            ssh,
            target,
            releaseName,
            timeoutMs,
            signal,
            log: (level, msg) => this.log(level, `[${environment.name}] ${msg}`, environment.id)
          })
          this.setProgress(
            ((index + 1) / Math.max(1, environments.length)) * 100,
            `[${environment.name}] 已回滚到 ${name}`
          )
          return name
        } finally {
          if (lock) await lock.release()
          ssh.close()
        }
      },
      { signal }
    )

    if (signal.aborted) throw new Error('已取消')
    const failures = results.filter((r) => !r.ok)
    if (failures.length > 0) {
      const detail = failures
        .map((r) => (r.ok ? '' : friendlySshError(r.error)))
        .filter(Boolean)
        .join('；')
      throw new Error(`回滚失败 ${failures.length} 个环境：${detail}`)
    }
    return `回滚完成：${results.length} 个环境`
  }

  /**
   * 构建前把 package.json 的 version 按 patch +1（1.2.3 → 1.2.4）。
   * 只替换 version 字段的文本，保留原有格式；读取 / 解析失败时记录警告并继续构建。
   */
  private async bumpPackageVersion(buildRoot: string): Promise<void> {
    const file = join(buildRoot, 'package.json')
    let raw = ''
    try {
      raw = await fs.readFile(file, 'utf8')
    } catch {
      this.log('WARN', `未找到 ${file}，跳过版本号自增`)
      return
    }

    let version = ''
    try {
      const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw) as { version?: unknown }
      version = typeof parsed.version === 'string' ? parsed.version.trim() : ''
    } catch {
      this.log('WARN', 'package.json 解析失败，跳过版本号自增')
      return
    }

    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
    if (!match) {
      this.log('WARN', `package.json version「${version || '空'}」不是 x.y.z 格式，跳过版本号自增`)
      return
    }
    const next = `${match[1]}.${match[2]}.${Number(match[3]) + 1}`
    const replaced = raw.replace(/("version"\s*:\s*")[^"]*(")/, `$1${next}$2`)
    if (replaced === raw) {
      this.log('WARN', 'package.json 中未找到 version 字段，跳过版本号自增')
      return
    }

    try {
      await fs.writeFile(file, replaced, 'utf8')
      this.log('OK', `版本号已自增：${version} → ${next}`)
    } catch (err) {
      this.log('WARN', `写入 package.json 版本失败：${toError(err).message}`)
    }
  }

  private async runBuild(project: Project, signal: AbortSignal, options: BuildOptions): Promise<BuildArtifacts> {
    const { base, span } = options
    const localPath = project.localPath.trim()
    let buildRoot = localPath
    let distDir = join(localPath, options.profile.distDir)
    const timeoutMs = (project.strategy.timeoutSec || 300) * 1000
    let usedWorkspace = false

    if (options.workspace) {
      if (!localPath) throw new Error('请先配置本地项目目录')
      const dir = workspaceDir(app.getPath('userData'), project.id)
      this.setStage('workspace', '准备部署工作区')
      this.setProgress(base + span * 0.02, '准备部署工作区...')
      await prepareWorkspace({
        repoPath: localPath,
        dir,
        commit: options.workspace.commit,
        gitWatch: project.gitWatch,
        log: (level, msg) => this.log(level, msg),
        progress: (fraction, text) =>
          this.setProgress(base + span * (0.02 + 0.18 * fraction), text),
        signal,
        gitTimeoutMs: 60000,
        installTimeoutMs: Math.max(600000, timeoutMs * 2),
        toolsDir: join(app.getPath('userData'), 'tools')
      })
      buildRoot = dir
      distDir = join(dir, options.profile.distDir)
      usedWorkspace = true
      this.log('OK', `部署工作区已就绪：${dir}`)
    }
    if (signal.aborted) throw new Error('已取消')

    const phase = usedWorkspace
      ? { build: 0.22, validate: 0.4, manifest: 0.5, package: 0.62 }
      : { build: 0.05, validate: 0.35, manifest: 0.45, package: 0.6 }

    const isArtifact = project.build.mode === 'artifact'
    this.setStage('build', isArtifact || options.skipBuildCommand ? '使用现有产物' : '构建产物')
    const command = isArtifact ? '' : (options.profile.buildCommand || '').trim()
    const buildEnv = parseBuildEnv(options.profile.envVars)
    const envKeys = Object.keys(buildEnv)
    if (envKeys.length > 0) this.log('INFO', `构建环境变量：${envKeys.join('、')}`)
    if (isArtifact) {
      this.log('INFO', '成品模式：不执行构建命令，直接使用成品目录')
    } else if (options.skipBuildCommand) {
      this.log('INFO', '仅发布模式：跳过构建命令，直接使用现有产物')
    } else if (command) {
      this.log('CMD', command)
      // 构建前自增 package.json 版本：只改用户本地工作区，且每个任务只加一次。
      // 独立工作区从提交重建、改动会被丢弃，因此不在这里自增（使用提交里的版本）。
      if (project.build.autoVersion !== false && !options.workspace && !this.versionBumped) {
        await this.bumpPackageVersion(buildRoot)
        this.versionBumped = true
      }
      this.setProgress(base + span * phase.build, '执行构建命令...')
      const code = await runCommand({
        command,
        cwd: buildRoot,
        timeoutMs,
        signal,
        env: buildEnv,
        onLine: (line, stream) => this.log(stream === 'stderr' ? 'WARN' : 'INFO', line)
      })
      if (code !== 0) throw new Error(`构建命令退出码 ${code}`)
      this.log('OK', '构建命令执行完成')
    } else {
      this.log('INFO', '未配置构建命令，跳过构建')
    }
    if (signal.aborted) throw new Error('已取消')

    if (signal.aborted) throw new Error('已取消')
    this.setStage('validate', '产物校验')
    this.setProgress(base + span * phase.validate, '校验产物完整性...')
    const validation = await validateArtifacts(distDir, project.validation, signal)
    if (!validation.ok) throw new Error(`产物校验失败：${validation.errors.join('；')}`)
    this.log(
      'OK',
      `校验通过：${validation.fileCount} 个文件，共 ${formatBytes(validation.totalBytes)}`
    )

    if (signal.aborted) throw new Error('已取消')
    this.setStage('manifest', '生成文件清单')
    this.setProgress(base + span * phase.manifest, '生成文件清单...')
    const files = await walkFiles(distDir, signal)
    const manifest = await buildManifest(distDir, files, signal)
    this.log('INFO', `文件清单已生成：${files.length} 个文件`)

    if (signal.aborted) throw new Error('已取消')
    // 固化产物快照：之后的发布只从快照读取，dist 再被覆盖也不会发错包
    this.setStage('snapshot', '生成产物快照')
    this.setProgress(
      base + span * (phase.manifest + (phase.package - phase.manifest) * 0.5),
      '生成产物快照...'
    )
    const snapshot = await createSnapshot({
      project,
      environments: options.environments,
      srcDir: distDir,
      profile: options.profile,
      files,
      manifest,
      totalBytes: validation.totalBytes,
      source: usedWorkspace ? 'worktree' : 'local',
      // 独立工作区用触发提交；本地工作区用当前 HEAD，保证快照也能溯源
      branch: options.workspace?.branch ?? this.gitRef?.branch,
      commit: options.workspace?.commit ?? this.gitRef?.commit
    })
    distDir = snapshot.filesDir
    this.lastSnapshotId = snapshot.snapshot.id
    this.log(
      'OK',
      `产物快照：${snapshot.snapshot.id}（指纹 ${snapshot.snapshot.manifestHash.slice(0, 8)}）`
    )

    const artifacts: BuildArtifacts = {
      distDir,
      files: snapshot.files,
      manifest,
      totalBytes: validation.totalBytes,
      snapshotId: snapshot.snapshot.id,
      snapshotFingerprint: snapshot.snapshot.profileFingerprint,
      snapshotCommit: snapshot.snapshot.commit
    }

    if (options.needArchive) {
      this.setStage('package', '打包压缩')
      this.setProgress(base + span * phase.package, '打包压缩...')
      const archiveName = materializeArchiveName(project)
      const tempDir = join(tmpdir(), 'deploye', project.id)
      await fs.mkdir(tempDir, { recursive: true })
      const archivePath = join(tempDir, archiveName)
      await createArchive({
        distDir,
        outFile: archivePath,
        signal,
        onProgress: (percent) =>
          this.setProgress(
            base + span * (phase.package + (1 - phase.package) * (percent / 100)),
            `打包压缩 ${percent}%`
          )
      })
      artifacts.archivePath = archivePath
      artifacts.archiveName = archiveName
      const size = await fs.stat(archivePath).then((s) => s.size).catch(() => 0)
      this.log('OK', `打包完成：${archiveName}（${formatBytes(size)}）`)
    }

    this.setProgress(base + span, '构建就绪')
    return artifacts
  }

  /**
   * 仅发布模式：从磁盘上的产物快照加载部署内容。
   * 绝不读取本地 dist，避免把上一次构建（可能是别的环境）的产物发出去。
   */
  private async loadSnapshotArtifacts(
    project: Project,
    environments: EnvironmentConfig[],
    snapshotId: string,
    signal: AbortSignal
  ): Promise<BuildArtifacts> {
    if (!snapshotId) throw new Error('仅发布必须选择一个产物快照，禁止直接发布本地 dist')
    this.setStage('snapshot', '加载产物快照')
    this.setProgress(5, '读取产物快照...')
    if (signal.aborted) throw new Error('已取消')

    const resolved = await resolveSnapshot(project.id, snapshotId)
    const meta = resolved.snapshot
    this.log(
      'OK',
      `使用产物快照 ${meta.id}：${meta.fileCount} 个文件，${formatBytes(meta.totalBytes)}`
    )
    this.log(
      'INFO',
      `快照构建信息：${meta.buildCommand || '（跳过构建）'} · ${meta.distDir}${
        meta.commit ? ` · ${meta.commit.slice(0, 8)}` : ''
      } · ${meta.source === 'worktree' ? '独立工作区' : '本地工作区'}`
    )

    for (const environment of environments) {
      const current = profileFingerprint(profileFor(project, environment))
      if (current !== meta.profileFingerprint) {
        this.log(
          'WARN',
          `[${environment.name}] 快照的构建配置与环境当前配置不一致，请确认这是要发布的产物`,
          environment.id
        )
      }
    }

    const artifacts: BuildArtifacts = {
      distDir: resolved.filesDir,
      files: resolved.files,
      manifest: resolved.manifest,
      totalBytes: meta.totalBytes,
      snapshotId: meta.id,
      snapshotFingerprint: meta.profileFingerprint,
      snapshotCommit: meta.commit
    }

    if (project.build.package && project.build.transfer !== 'rsync') {
      this.setStage('package', '打包压缩')
      const archiveName = materializeArchiveName(project)
      const tempDir = join(tmpdir(), 'deploye', project.id)
      await fs.mkdir(tempDir, { recursive: true })
      const archivePath = join(tempDir, archiveName)
      await createArchive({
        distDir: resolved.filesDir,
        outFile: archivePath,
        signal,
        onProgress: (percent) => this.setProgress(5 + percent * 0.1, `打包压缩 ${percent}%`)
      })
      artifacts.archivePath = archivePath
      artifacts.archiveName = archiveName
    }

    return artifacts
  }

  private emitDiffs(
    project: Project,
    environments: EnvironmentConfig[],
    manifest: Manifest
  ): void {
    for (const environment of environments) {
      const previous = configStore.getManifest(project.id, environment.id)
      const diff = diffManifests(previous, manifest)
      this.emit('job:diff', { targetId: environment.id, diff })
      this.log(
        'INFO',
        `[${environment.name}] 变更预览：新增 ${diff.added} / 更新 ${diff.modified} / 删除 ${diff.deleted}`,
        environment.id
      )
    }
  }

  private log(level: LogLevel, msg: string, targetId?: string): void {
    this.logSeq += 1
    const entry: LogEntry = { id: this.logSeq, ts: logTime(), level, msg, targetId }
    this.emit('job:log', entry)
  }

  private snapshotTargets(): Record<string, TargetProgress> {
    return Object.fromEntries(this.targetStates)
  }

  /** 更新单个目标的进度：写入任务状态并实时推送给界面 */
  private setTarget(targetId: string, patch: Partial<TargetProgress>): void {
    const previous: TargetProgress = this.targetStates.get(targetId) ?? {
      percent: 0,
      text: '',
      status: 'running'
    }
    const next: TargetProgress = { ...previous, ...patch }
    this.targetStates.set(targetId, next)
    this.state = { ...this.state, targets: this.snapshotTargets() }
    this.emit('job:target-progress', { targetId, ...next })
  }

  /** 任务结束时把仍未完结的目标统一收敛为终态，避免界面一直停留在“进行中” */
  private finalizeTargets(status: JobStatus): void {
    const finalStatus: TargetProgressStatus =
      status === 'success' ? 'success' : status === 'canceled' ? 'canceled' : 'failed'
    const finalText =
      finalStatus === 'success' ? '完成' : finalStatus === 'canceled' ? '已取消' : '未完成'
    for (const [targetId, item] of this.targetStates) {
      if (item.status === 'success' || item.status === 'failed' || item.status === 'canceled') {
        continue
      }
      this.setTarget(targetId, {
        status: finalStatus,
        percent: finalStatus === 'success' ? 100 : item.percent,
        text: finalStatus === 'success' ? '完成' : finalText
      })
    }
  }

  /** 汇总多目标进度：构建阶段占 0-30%，发布阶段占 30-100%，取各目标进度的平均值 */
  private beginGroupProgress(
    base: number,
    span: number,
    environments: EnvironmentConfig[]
  ): void {
    this.groupProgress = {
      base,
      span,
      fractions: new Map(environments.map((environment) => [environment.id, 0]))
    }
    for (const environment of environments) {
      this.setTarget(environment.id, { percent: 0, text: '准备发布', status: 'running' })
    }
  }

  private reportTargetProgress(targetId: string, fraction: number, text: string): void {
    const clamped = Math.max(0, Math.min(1, fraction))
    this.setTarget(targetId, {
      percent: Math.round(clamped * 100),
      text,
      status: 'running'
    })
    const group = this.groupProgress
    if (!group) {
      this.setProgress(clamped * 100, text)
      return
    }
    const previous = group.fractions.get(targetId) ?? 0
    group.fractions.set(targetId, Math.max(previous, clamped))
    let sum = 0
    for (const value of group.fractions.values()) sum += value
    const average = group.fractions.size > 0 ? sum / group.fractions.size : 0
    this.setProgress(group.base + group.span * (0.4 + 0.6 * average), text)
  }

  private setProgress(percent: number, text: string): void {
    const clamped = Math.max(0, Math.min(100, Math.round(percent)))
    // 全局单调：并发目标的上报交错时永不回退
    this.lastPercent = Math.max(this.lastPercent, clamped)
    this.state = { ...this.state, percent: this.lastPercent, text }
    this.emit('job:progress', { percent: this.lastPercent, text })
  }

  private setStage(stage: string, _label: string): void {
    this.state = { ...this.state, stage }
    this.emit('job:stage', { stage, label: _label })
    this.emit('job:state', { ...this.state })
  }

  private setState(state: JobState): void {
    this.state = state
    this.emit('job:state', { ...state })
  }

  private emit(channel: string, payload: object): void {
    const message = {
      ...payload,
      projectId: this.projectId,
      jobId: this.jobId
    }
    if (this.sender && !this.sender.isDestroyed()) {
      // 所有事件都带上来源项目，渲染进程据此把状态与日志分流到对应项目
      this.sender.send(channel, message)
      return
    }
    // 队列任务 / 自动发布等没有发起窗口的任务：广播到所有窗口，
    // 界面仍可看到实时日志、进度与目标状态，而不是结束才弹出结果
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, message)
    }
  }
}

const IDLE_STATE: JobState = { kind: null, status: 'idle', stage: '', percent: 0, text: '空闲' }

/**
 * 任务注册表：按 projectId 隔离任务实例。
 * 同一项目同一时刻只允许一个任务（避免构建目录、工作区互相踩踏），
 * 不同项目之间完全独立、可以并行。
 */
class DeployEngineRegistry {
  private readonly jobs = new Map<string, DeployEngine>()
  /** 任务结束后保留最终状态，渲染层随后查询时仍能看到“成功/失败”而不是 idle */
  private readonly lastStates = new Map<string, JobState>()
  private seq = 0

  isRunning(projectId?: string): boolean {
    if (projectId) return this.jobs.has(projectId)
    return this.jobs.size > 0
  }

  async start(
    payload: JobStartPayload,
    sender: WebContents | null,
    options?: { onComplete?: (completion: JobCompletion) => void }
  ): Promise<StartJobResult> {
    if (this.jobs.has(payload.projectId)) {
      return { started: false, message: '该项目已有任务正在执行，请等待结束或先取消' }
    }
    this.seq += 1
    const engine = new DeployEngine({
      projectId: payload.projectId,
      jobId: `job-${Date.now().toString(36)}-${this.seq}`,
      onFinished: () => {
        if (this.jobs.get(payload.projectId) !== engine) return
        this.jobs.delete(payload.projectId)
        this.lastStates.set(payload.projectId, engine.getState())
      },
      onComplete: options?.onComplete
    })
    this.jobs.set(payload.projectId, engine)
    try {
      const result = await engine.start(payload, sender)
      if (!result.started && this.jobs.get(payload.projectId) === engine) {
        this.jobs.delete(payload.projectId)
      }
      if (result.started) this.lastStates.delete(payload.projectId)
      return result
    } catch (err) {
      if (this.jobs.get(payload.projectId) === engine) this.jobs.delete(payload.projectId)
      throw err
    }
  }

  /** 传 projectId 时只取消该项目；不传则取消全部（兼容旧调用） */
  cancel(projectId?: string): void {
    if (projectId) {
      this.jobs.get(projectId)?.cancel()
      return
    }
    for (const engine of this.jobs.values()) engine.cancel()
  }

  getState(projectId?: string): JobState {
    if (!projectId) return { ...IDLE_STATE }
    return (
      this.jobs.get(projectId)?.getState() ??
      this.lastStates.get(projectId) ?? { ...IDLE_STATE, projectId }
    )
  }

  getRunningProjectIds(): string[] {
    return Array.from(this.jobs.keys())
  }

  /** 删除项目时清理残留状态，避免内存与查询结果悬挂 */
  forget(projectId: string): void {
    const running = this.jobs.get(projectId)
    if (running) {
      running.cancel()
      this.jobs.delete(projectId)
    }
    this.lastStates.delete(projectId)
  }
}

export const deployEngine = new DeployEngineRegistry()
