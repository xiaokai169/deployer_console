import { BrowserWindow, type WebContents } from 'electron'
import { statSync, watch, type FSWatcher } from 'fs'
import { join } from 'path'
import type {
  GitBranchStatus,
  GitProbeItem,
  GitProbeResult,
  GitWatchStatus,
  LogEntry,
  LogLevel,
  Project
} from '@shared/types'
import { configStore } from './config-store'
import { deployEngine } from './deploy-engine'
import { lastLine, latestPushedSha, probeGitRepo, runGit } from '../utils/git'
import { logTime } from '../utils/time'

interface ProjectRuntime {
  status: GitWatchStatus
  nextCheckAt: number
  nextFetchAt: number
  lastWarnings: Map<string, number>
  /** 仅本机推送模式：监听 reflog 目录的 watcher */
  watcher: FSWatcher | null
  /** 当前 watcher 对应的标识（本地目录 + 远程名），配置变化时重建 */
  watchKey: string
  /** 建立监听中的防重入标记 */
  watchPending: boolean
  /** 建立监听失败后的重试退避时间 */
  nextEnsureAt: number
  /** 监听事件触发的防抖定时器 */
  watchDebounce: NodeJS.Timeout | null
  /** 监听无法建立时的兜底检查时间 */
  nextFallbackAt: number
  /** 单个项目检查进行中，避免并发重入 */
  checking: boolean
}

const TICK_MS = 5000
const WARN_COOLDOWN_MS = 5 * 60 * 1000
const WATCH_DEBOUNCE_MS = 400
const WATCH_FALLBACK_MS = 60 * 1000

function parseBranches(raw: string): string[] {
  return (raw || 'main, master')
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

async function resolveRef(gitRoot: string, ref: string): Promise<string | null> {
  const result = await runGit(gitRoot, ['rev-parse', '--verify', '--quiet', ref])
  const sha = result.stdout.trim()
  if (!result.ok || !/^[0-9a-f]{7,64}$/i.test(sha)) return null
  return sha
}

/**
 * Git 主分支监听：轮询本地仓库的远程跟踪分支，发现新提交后自动触发发布。
 * 首次开启只记录基线，不会立即发布；工作区 HEAD 与新提交不一致时跳过并告警。
 */
export class GitWatcher {
  private timer: NodeJS.Timeout | null = null
  private initialTimer: NodeJS.Timeout | null = null
  private runtimes = new Map<string, ProjectRuntime>()
  private ticking = false
  private logSeq = 0

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.tick()
    }, TICK_MS)
    this.initialTimer = setTimeout(() => {
      void this.tick()
    }, 2500)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    if (this.initialTimer) clearTimeout(this.initialTimer)
    this.timer = null
    this.initialTimer = null
    for (const runtime of this.runtimes.values()) this.closeWatcher(runtime)
    this.runtimes.clear()
  }

  getStatus(projectId: string): GitWatchStatus {
    const project = configStore.getProjectRaw(projectId)
    if (!project) {
      return { projectId, enabled: false, branches: [], error: '项目不存在' }
    }
    const runtime = this.runtimes.get(projectId)
    return (
      runtime?.status ?? {
        projectId,
        enabled: Boolean(project.gitWatch?.enabled),
        branches: []
      }
    )
  }

  /** 立即检查一次（可能触发发布），用于界面上的「立即检查」 */
  async checkNow(projectId: string): Promise<GitWatchStatus> {
    const project = configStore.getProjectRaw(projectId)
    if (!project) {
      return { projectId, enabled: false, branches: [], error: '项目不存在' }
    }
    if (!project.gitWatch?.enabled) {
      return { projectId, enabled: false, branches: [], error: '未开启 Git 自动发布' }
    }
    const runtime = this.runtime(projectId)
    await this.runCheck(project, runtime, true)
    return runtime.status
  }

  /** 仓库检测：一次性检查自动发布所依赖的本地环境，返回分项结果 */
  async probeProject(projectId: string): Promise<GitProbeResult> {
    const project = configStore.getProjectRaw(projectId)
    const checkedAt = new Date().toISOString()
    if (!project) return { ok: false, summary: '项目不存在', items: [], checkedAt }

    const localPath = (project.localPath || '').trim()
    const remote = (project.gitWatch.remote || 'origin').trim() || 'origin'
    const triggerMode: 'own' | 'any' = project.gitWatch.triggerMode === 'any' ? 'any' : 'own'
    const items: GitProbeItem[] = []

    if (!localPath) {
      items.push({ label: '本地项目目录', ok: false, detail: '未配置，请先在项目设置中选择目录' })
      return this.finishProbe(items, checkedAt)
    }

    let directoryOk = false
    try {
      directoryOk = statSync(localPath).isDirectory()
    } catch {
      /* 目录不存在或不可访问 */
    }
    items.push({
      label: '本地项目目录',
      ok: directoryOk,
      detail: directoryOk ? localPath : `不存在或无法访问：${localPath}`
    })
    if (!directoryOk) return this.finishProbe(items, checkedAt)

    const version = await runGit(localPath, ['--version'])
    items.push({
      label: 'git 命令',
      ok: version.ok,
      detail: version.ok
        ? version.stdout.trim()
        : version.code === 'ENOENT'
          ? '未找到 git：请安装 Git 并加入 PATH'
          : lastLine(version.stderr) || 'git 执行失败'
    })

    const probe = await probeGitRepo(localPath)
    items.push({
      label: 'Git 仓库',
      ok: probe.ok,
      detail: probe.ok ? probe.toplevel : [probe.reason, probe.detail].filter(Boolean).join('｜')
    })
    if (!probe.ok) return this.finishProbe(items, checkedAt)

    const remotesResult = await runGit(probe.toplevel, ['remote'])
    const remotes = remotesResult.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    const hasRemote = remotes.includes(remote)
    items.push({
      label: `远程 ${remote}`,
      ok: hasRemote,
      detail: hasRemote
        ? undefined
        : remotes.length
          ? `仓库现有远程：${remotes.join('、')}`
          : '仓库未配置任何远程'
    })

    const { branches } = this.resolveBranches(project)
    if (branches.length === 0) {
      items.push({
        label: '监听分支',
        ok: false,
        detail: '未配置：请为环境设置「自动发布分支」，或填写项目全局分支'
      })
    }
    for (const branch of branches) {
      if (triggerMode === 'own') {
        const sha = await latestPushedSha(probe.toplevel, remote, branch)
        items.push({
          label: `本机推送 ${remote}/${branch}`,
          ok: Boolean(sha),
          detail: sha
            ? `最近本机推送 ${sha.slice(0, 7)}`
            : '未检测到本机推送记录，执行一次 git push 后开始监听'
        })
      } else {
        const sha = await resolveRef(probe.toplevel, `refs/remotes/${remote}/${branch}`)
        items.push({
          label: `远程分支 ${remote}/${branch}`,
          ok: Boolean(sha),
          detail: sha ? sha.slice(0, 7) : `本地还没有该远程跟踪分支，需先 git fetch ${remote}`
        })
      }
    }

    return this.finishProbe(items, checkedAt)
  }

  private finishProbe(items: GitProbeItem[], checkedAt: string): GitProbeResult {
    const failed = items.filter((item) => !item.ok)
    return {
      ok: failed.length === 0,
      summary:
        failed.length === 0
          ? '检测通过：自动发布环境已就绪'
          : `发现 ${failed.length} 项问题：${failed.map((item) => item.label).join('、')}`,
      items,
      checkedAt
    }
  }

  /** 分支来源：环境级「自动发布分支」优先；都未配置时使用项目全局分支 */
  private resolveBranches(project: Project): {
    branches: string[]
    environmentsByBranch: Map<string, string[]>
  } {
    const autoEnvironments = project.environments.filter((env) => env.autoDeploy !== false)
    const environmentBranchEntries = autoEnvironments
      .map((environment) => ({ environment, branch: (environment.gitBranch || '').trim() }))
      .filter((entry) => entry.branch !== '')

    const environmentsByBranch = new Map<string, string[]>()
    let branches: string[] = []
    if (environmentBranchEntries.length > 0) {
      for (const entry of environmentBranchEntries) {
        const list = environmentsByBranch.get(entry.branch) ?? []
        list.push(entry.environment.id)
        environmentsByBranch.set(entry.branch, list)
      }
      branches = Array.from(environmentsByBranch.keys())
    } else {
      branches = parseBranches(project.gitWatch.branches)
      const ids = autoEnvironments.map((env) => env.id)
      for (const branch of branches) environmentsByBranch.set(branch, ids)
    }
    return { branches, environmentsByBranch }
  }

  private runtime(projectId: string): ProjectRuntime {
    let runtime = this.runtimes.get(projectId)
    if (!runtime) {
      runtime = {
        status: { projectId, enabled: true, branches: [] },
        nextCheckAt: 0,
        nextFetchAt: 0,
        lastWarnings: new Map(),
        watcher: null,
        watchKey: '',
        watchPending: false,
        nextEnsureAt: 0,
        watchDebounce: null,
        nextFallbackAt: 0,
        checking: false
      }
      this.runtimes.set(projectId, runtime)
    }
    return runtime
  }

  private async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      const now = Date.now()
      const alive = new Set<string>()
      for (const project of configStore.getProjectsRaw()) {
        const config = project.gitWatch
        if (!config?.enabled) {
          const runtime = this.runtimes.get(project.id)
          if (runtime) {
            // 应用运行期间关闭监听：清空基线，再次开启时重新记录，避免补发历史提交
            this.closeWatcher(runtime)
            this.runtimes.delete(project.id)
            await configStore.setGitStates(project.id, {})
          }
          continue
        }
        alive.add(project.id)
        const runtime = this.runtime(project.id)
        const mode: 'own' | 'any' = config.triggerMode === 'any' ? 'any' : 'own'

        if (mode === 'own') {
          // 仅本机推送：靠 reflog 目录监听触发，不做定时检查，也不执行 fetch
          await this.ensureWatcher(project, runtime)
          if (!runtime.watcher && now >= runtime.nextFallbackAt) {
            // 监听无法建立（目录缺失 / git 不可用）时的兜底，避免永久不触发
            runtime.nextFallbackAt = now + WATCH_FALLBACK_MS
            await this.runCheck(project, runtime, false)
          }
          continue
        }

        // 任意人推送：关闭 reflog 监听，走定时检查 + 定期 fetch
        this.closeWatcher(runtime)
        if (now < runtime.nextCheckAt) continue
        runtime.nextCheckAt = now + Math.max(5, Number(config.intervalSec) || 15) * 1000
        await this.runCheck(project, runtime, false)
      }
      for (const [projectId, runtime] of Array.from(this.runtimes.entries())) {
        if (!alive.has(projectId)) {
          this.closeWatcher(runtime)
          this.runtimes.delete(projectId)
        }
      }
    } finally {
      this.ticking = false
    }
  }

  /** 单项目检查入口，带重入保护，避免定时/监听/手动同时触发 */
  private async runCheck(project: Project, runtime: ProjectRuntime, manual: boolean): Promise<void> {
    if (runtime.checking) return
    runtime.checking = true
    try {
      await this.checkProject(project, runtime, manual)
    } finally {
      runtime.checking = false
    }
  }

  /**
   * 仅本机推送模式：监听 reflog 目录（.git/logs/refs/remotes/<remote>），
   * push 改写该目录后立即触发一次检查，替代定时轮询。
   */
  private async ensureWatcher(project: Project, runtime: ProjectRuntime): Promise<void> {
    const now = Date.now()
    const localPath = (project.localPath || '').trim()
    const remote = (project.gitWatch.remote || 'origin').trim() || 'origin'
    const key = `${localPath} ${remote}`

    if (runtime.watcher && runtime.watchKey === key) return
    if (runtime.watchPending || now < runtime.nextEnsureAt) return

    runtime.watchPending = true
    try {
      const probe = await probeGitRepo(localPath)
      if (!probe.ok) {
        this.setError(runtime, probe.reason)
        runtime.nextEnsureAt = Date.now() + WATCH_FALLBACK_MS
        return
      }

      const watchDir = this.pickWatchDir(probe.gitDir, remote)
      if (!watchDir) {
        // 还没有任何 reflog：退避后重试，期间由兜底检查接管
        runtime.nextEnsureAt = Date.now() + WATCH_FALLBACK_MS
        runtime.nextFallbackAt = Date.now()
        return
      }

      this.closeWatcher(runtime)
      try {
        const watcher = watch(watchDir, { persistent: false }, () => {
          this.scheduleWatchCheck(project.id)
        })
        watcher.on('error', () => {
          // 目录被删除或权限变化：关闭后由下一个 tick 重建，期间由兜底检查接管
          this.closeWatcher(runtime)
          runtime.nextEnsureAt = Date.now() + WATCH_FALLBACK_MS
          runtime.nextFallbackAt = Date.now()
        })
        runtime.watcher = watcher
        runtime.watchKey = key
        runtime.nextEnsureAt = 0
        // 建立监听后立即检查一次，用于记录基线（首次开启不发布）
        this.scheduleWatchCheck(project.id)
      } catch {
        runtime.nextEnsureAt = Date.now() + WATCH_FALLBACK_MS
        runtime.nextFallbackAt = Date.now()
      }
    } finally {
      runtime.watchPending = false
    }
  }

  /**
   * 优先监听 remote 的 reflog 目录；目录尚未创建时逐级回退到存在的上级，
   * 这样首次 push 也能被感知（上级目录变化同样会触发检查）。
   */
  private pickWatchDir(gitDir: string, remote: string): string | null {
    const candidates = [
      join(gitDir, 'logs', 'refs', 'remotes', remote),
      join(gitDir, 'logs', 'refs', 'remotes'),
      join(gitDir, 'logs')
    ]
    for (const dir of candidates) {
      try {
        if (statSync(dir).isDirectory()) return dir
      } catch {
        /* 不存在则尝试上级 */
      }
    }
    return null
  }

  private closeWatcher(runtime: ProjectRuntime): void {
    if (runtime.watchDebounce) {
      clearTimeout(runtime.watchDebounce)
      runtime.watchDebounce = null
    }
    if (runtime.watcher) {
      try {
        runtime.watcher.close()
      } catch {
        /* ignore */
      }
      runtime.watcher = null
    }
    runtime.watchKey = ''
  }

  /** reflog 变化后防抖，合并同一次 push 产生的多次文件事件 */
  private scheduleWatchCheck(projectId: string): void {
    const runtime = this.runtimes.get(projectId)
    if (!runtime) return
    if (runtime.watchDebounce) clearTimeout(runtime.watchDebounce)
    runtime.watchDebounce = setTimeout(() => {
      runtime.watchDebounce = null
      void this.watchCheck(projectId)
    }, WATCH_DEBOUNCE_MS)
  }

  private async watchCheck(projectId: string): Promise<void> {
    const project = configStore.getProjectRaw(projectId)
    if (!project?.gitWatch?.enabled) return
    if (project.gitWatch.triggerMode === 'any') return
    const runtime = this.runtimes.get(projectId)
    if (!runtime) return
    await this.runCheck(project, runtime, false)
  }

  private async checkProject(
    project: Project,
    runtime: ProjectRuntime,
    manual: boolean
  ): Promise<void> {
    const config = project.gitWatch
    const now = Date.now()
    const projectId = project.id
    const localPath = (project.localPath || '').trim()

    runtime.status = {
      projectId,
      enabled: Boolean(config.enabled),
      branches: [],
      lastChecked: new Date().toISOString()
    }

    if (!localPath) {
      this.setError(runtime, '未配置本地项目目录')
      return
    }

    const probe = await probeGitRepo(localPath)
    if (!probe.ok) {
      this.setError(runtime, probe.reason)
      return
    }
    const gitRoot = probe.toplevel
    const remote = (config.remote || 'origin').trim() || 'origin'
    const triggerMode: 'own' | 'any' = config.triggerMode === 'any' ? 'any' : 'own'

    // 触发来源变化时重置基线，避免用旧模式的记录误触发
    const persistedMode = configStore.getGitTriggerMode(projectId)
    if (persistedMode !== triggerMode) {
      await configStore.setGitStates(projectId, {})
      await configStore.setGitTriggerMode(projectId, triggerMode)
      if (persistedMode) {
        this.log('INFO', `[${project.name}] 触发来源已切换，重新记录基线（不会立即发布）`)
      }
    }

    // 仅本机推送模式不需要感知别人的提交，因此不执行 fetch
    if (triggerMode === 'any' && config.fetchRemote && (manual || now >= runtime.nextFetchAt)) {
      runtime.nextFetchAt = now + Math.max(30, Number(config.fetchIntervalSec) || 300) * 1000
      const fetched = await runGit(gitRoot, ['fetch', remote, '--prune'], 60000)
      if (!fetched.ok) {
        this.warnOnce(runtime, 'fetch', `git fetch ${remote} 失败：${lastLine(fetched.stderr)}`)
      }
    }

    // 分支来源：环境级「自动发布分支」优先；没有配置时使用项目全局分支
    const { branches, environmentsByBranch } = this.resolveBranches(project)
    if (branches.length === 0) {
      this.setError(runtime, '未配置监听分支：请为环境设置「自动发布分支」，或填写项目全局分支')
      return
    }

    const remotesResult = await runGit(gitRoot, ['remote'])
    const remotes = remotesResult.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    const hasRemote = remotes.includes(remote)

    const snapshot: Record<string, string> = {}
    const branchStatuses: GitBranchStatus[] = []
    for (const branch of branches) {
      let sha: string | undefined
      if (triggerMode === 'own') {
        sha = (await latestPushedSha(gitRoot, remote, branch)) ?? undefined
      } else {
        const remoteSha = await resolveRef(gitRoot, `refs/remotes/${remote}/${branch}`)
        const localSha =
          !remoteSha && !hasRemote ? await resolveRef(gitRoot, `refs/heads/${branch}`) : null
        sha = remoteSha ?? localSha ?? undefined
      }
      if (sha) snapshot[branch] = sha
      branchStatuses.push({ branch, sha, checkedAt: runtime.status.lastChecked })
    }
    runtime.status.branches = branchStatuses
    runtime.status.error = undefined

    if (Object.keys(snapshot).length === 0) {
      this.setError(
        runtime,
        triggerMode === 'own'
          ? `未检测到本机向 ${remote}/${branches.join('、')} 的推送记录；请在本地执行 git push，或把触发来源改为“任意人推送”`
          : hasRemote
            ? `未找到 ${remote}/${branches.join('、')}，请确认分支已推送到远程`
            : `未找到本地分支 ${branches.join('、')}`
      )
      return
    }

    const stored = configStore.getGitStates(projectId)
    const baselines: Record<string, string> = {}
    const changed: Array<{ branch: string; sha: string }> = []
    for (const [branch, sha] of Object.entries(snapshot)) {
      if (!stored[branch]) baselines[branch] = sha
      else if (stored[branch] !== sha) changed.push({ branch, sha })
    }

    if (changed.length === 0) {
      if (Object.keys(baselines).length > 0) {
        await configStore.setGitStates(projectId, { ...stored, ...baselines })
        const detail = Object.entries(baselines)
          .map(([branch, sha]) => `${remote}/${branch}=${sha.slice(0, 7)}`)
          .join('，')
        this.log('INFO', `[${project.name}] 已记录主分支基线：${detail}（不触发发布）`)
      }
      return
    }

    const isolated = Boolean(config.isolatedWorkspace)
    let trigger: { branch: string; sha: string }

    if (isolated) {
      // 独立工作区模式：从指定提交检出构建，不要求用户工作区在该提交上
      trigger = changed[0]
    } else {
      // 默认模式：工作区 HEAD 必须正好在触发提交上，避免构建未推送/未拉取的代码
      const headResult = await runGit(gitRoot, ['rev-parse', 'HEAD'])
      const head = headResult.ok ? headResult.stdout.trim() : ''
      const matched = changed.find((c) => c.sha === head)
      if (!matched) {
        const first = changed[0]
        this.warnOnce(
          runtime,
          `head:${first.sha}`,
          `[${project.name}] 检测到 ${remote}/${first.branch} 更新（${first.sha.slice(0, 7)}），但当前工作区 HEAD 不在该提交上；请切换到该分支并 git pull，之后会自动发布`
        )
        return
      }
      trigger = matched
    }

    if (deployEngine.isRunning(projectId)) {
      this.warnOnce(
        runtime,
        `busy:${trigger.sha}`,
        `[${project.name}] 检测到 ${remote}/${trigger.branch} 更新（${trigger.sha.slice(0, 7)}），但已有任务在执行，稍后重试`
      )
      return
    }

    const environmentIds = environmentsByBranch.get(trigger.branch) ?? []
    if (environmentIds.length === 0) {
      this.warnOnce(
        runtime,
        `notarget:${trigger.sha}`,
        `[${project.name}] 分支 ${trigger.branch} 没有关联的自动发布环境，已跳过`
      )
      await configStore.setGitStates(projectId, { ...stored, ...snapshot })
      return
    }
    const triggerEnvironments = project.environments.filter((env) =>
      environmentIds.includes(env.id)
    )

    const commitResult = await runGit(gitRoot, ['log', '-1', '--format=%h|%an|%s', trigger.sha])
    const commitInfo = commitResult.ok ? commitResult.stdout.trim() : ''
    // subject 本身可能含 "|"，只按前两个分隔符切分
    const [shortSha, author, ...subjectParts] = commitInfo.split('|')
    const subject = subjectParts.join('|')
    this.log(
      'OK',
      `[${project.name}] 检测到 ${remote}/${trigger.branch} 更新：${shortSha || trigger.sha.slice(0, 7)}${
        author ? `（${author}）` : ''
      }${subject ? ` ${subject}` : ''}`
    )
    this.log(
      'INFO',
      `[${project.name}] 触发自动发布${isolated ? '（独立工作区）' : ''} → ${triggerEnvironments
        .map((env) => env.name)
        .join('、')}`
    )

    const started = await deployEngine.start(
      {
        kind: 'deploy',
        projectId,
        environmentIds,
        trigger: 'auto',
        gitRef: {
          branch: trigger.branch,
          commit: trigger.sha,
          subject: subject || undefined,
          author: author || undefined
        },
        source: isolated
          ? { mode: 'worktree', commit: trigger.sha, branch: trigger.branch }
          : undefined
      },
      this.activeWebContents()
    )
    if (!started.started) {
      this.warnOnce(
        runtime,
        `startfail:${trigger.sha}`,
        `[${project.name}] 自动发布启动失败：${started.message || '未知原因'}`
      )
      return
    }
    await configStore.setGitStates(projectId, { ...stored, ...snapshot })
  }

  private setError(runtime: ProjectRuntime, message: string): void {
    runtime.status.error = message
    this.warnOnce(runtime, `error:${message}`, message)
  }

  private warnOnce(runtime: ProjectRuntime, key: string, message: string): void {
    const last = runtime.lastWarnings.get(key) ?? 0
    if (Date.now() - last < WARN_COOLDOWN_MS) return
    runtime.lastWarnings.set(key, Date.now())
    this.log('WARN', message)
  }

  private log(level: LogLevel, msg: string): void {
    this.logSeq += 1
    const entry: LogEntry = { id: 1_000_000_000 + this.logSeq, ts: logTime(), level, msg }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('job:log', entry)
    }
    console.log(`[git-watch][${level}] ${msg}`)
  }

  private activeWebContents(): WebContents | null {
    const win = BrowserWindow.getAllWindows()[0]
    return win && !win.isDestroyed() ? win.webContents : null
  }
}

export const gitWatcher = new GitWatcher()
