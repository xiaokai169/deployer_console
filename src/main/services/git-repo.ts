import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { WebContents } from 'electron'
import type {
  EnvironmentConfig,
  EnvironmentGitStatus,
  GitBranchOption,
  GitCherryPickResult,
  GitCommitItem,
  GitMergePayload,
  GitMergePreview,
  GitMergeResult,
  GitPullResult,
  Project
} from '@shared/types'
import { configStore } from './config-store'
import { deployEngine } from './deploy-engine'
import { lastLine, probeGitRepo, resolveGitRemote, runGit } from '../utils/git'

/** git log 字段分隔符，避免提交信息里出现普通分隔符导致解析错位 */
const FIELD_SEP = '\x1f'
const GIT_TIMEOUT = 60000
const FETCH_TIMEOUT = 120000
const MAX_STATUS_COMMITS = 30
const MAX_PREVIEW_COMMITS = 50

/** 同一项目同一时刻只允许一个合并 / 拣选操作 */
const merging = new Set<string>()
const cherryPicking = new Set<string>()

interface RepoContext {
  root: string
  remote: string
}

interface ResolvedBranch {
  branch: string
  ref: string
  source: 'local' | 'remote'
  sha: string
  localSha: string | null
  remoteSha: string | null
  checkedOut: boolean
}

function parseBranchList(raw: string): string[] {
  return (raw || '')
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

/** execFile 不经过 shell，这里只拦截明显的非法值（空值 / 以 - 开头的选项注入） */
function safeBranchName(name: string): boolean {
  const value = (name || '').trim()
  return (
    value.length > 0 &&
    value.length <= 200 &&
    !value.startsWith('-') &&
    !/[\s\x00-\x1f]/.test(value)
  )
}

function displayRef(source: 'local' | 'remote', remote: string, branch: string): string {
  return source === 'remote' ? `${remote}/${branch}` : branch
}

async function repoContext(project: Project): Promise<
  { ok: true; ctx: RepoContext } | { ok: false; message: string }
> {
  const localPath = (project.localPath || '').trim()
  if (!localPath) return { ok: false, message: '请先在项目设置中配置本地项目目录' }
  const probe = await probeGitRepo(localPath)
  if (!probe.ok) {
    return { ok: false, message: [probe.reason, probe.detail].filter(Boolean).join('：') }
  }
  const remote = (project.gitWatch?.remote || 'origin').trim() || 'origin'
  return { ok: true, ctx: { root: probe.toplevel, remote } }
}

async function resolveSha(root: string, ref: string): Promise<string | null> {
  const result = await runGit(root, ['rev-parse', '--verify', '--quiet', ref], GIT_TIMEOUT)
  const sha = result.stdout.trim()
  return result.ok && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null
}

async function currentBranch(root: string): Promise<string> {
  const result = await runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'], GIT_TIMEOUT)
  const name = result.ok ? result.stdout.trim() : ''
  return name && name !== 'HEAD' ? name : ''
}

async function listRemotes(root: string): Promise<string[]> {
  const result = await runGit(root, ['remote'], GIT_TIMEOUT)
  if (!result.ok) return []
  return result.stdout
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean)
}

/**
 * 解析分支引用。
 * 默认本地优先（用于展示用户仓库里的分支）；合并时 preferRemote=true，
 * 以远程跟踪分支为基准，保证推送到远程时是快进、不会回退已部署的提交。
 */
async function resolveBranchRef(
  root: string,
  remote: string,
  branch: string,
  current: string,
  preferRemote = false
): Promise<ResolvedBranch | null> {
  const localSha = await resolveSha(root, `refs/heads/${branch}`)
  const remoteSha = await resolveSha(root, `refs/remotes/${remote}/${branch}`)
  const sha = preferRemote ? remoteSha ?? localSha : localSha ?? remoteSha
  if (!sha) return null
  const source: 'local' | 'remote' = preferRemote
    ? remoteSha
      ? 'remote'
      : 'local'
    : localSha
      ? 'local'
      : 'remote'
  const ref =
    source === 'local' ? `refs/heads/${branch}` : `refs/remotes/${remote}/${branch}`
  return { branch, ref, source, sha, localSha, remoteSha, checkedOut: current === branch }
}

async function isAncestor(root: string, ancestor: string, descendant: string): Promise<boolean> {
  const result = await runGit(
    root,
    ['merge-base', '--is-ancestor', ancestor, descendant],
    GIT_TIMEOUT
  )
  return result.ok
}

/**
 * 环境分支来源：环境配置优先；未配置时优先当前检出分支，其次项目全局分支，
 * 这样开箱即用时也能看到有意义的历史。
 */
async function resolveEnvironmentBranch(
  ctx: RepoContext,
  project: Project,
  environment: EnvironmentConfig
): Promise<{ branch: string; configured: boolean }> {
  const exists = async (name: string): Promise<boolean> =>
    Boolean(
      (await resolveSha(ctx.root, `refs/heads/${name}`)) ||
        (await resolveSha(ctx.root, `refs/remotes/${ctx.remote}/${name}`))
    )

  const explicit = (environment.gitBranch || '').trim()
  if (explicit) return { branch: explicit, configured: true }

  const current = await currentBranch(ctx.root)
  if (current) return { branch: current, configured: false }

  const configured = parseBranchList(project.gitWatch?.branches || '')
  for (const name of configured) {
    if (await exists(name)) return { branch: name, configured: false }
  }
  return { branch: configured[0] || '', configured: false }
}

async function readCommits(
  root: string,
  refs: string | string[],
  limit: number
): Promise<GitCommitItem[]> {
  const format = `%H${FIELD_SEP}%h${FIELD_SEP}%an${FIELD_SEP}%aI${FIELD_SEP}%s`
  const targets = Array.isArray(refs) ? refs : [refs]
  const result = await runGit(
    root,
    ['log', '-n', String(Math.max(1, limit)), `--format=${format}`, ...targets],
    GIT_TIMEOUT
  )
  if (!result.ok) return []
  return result.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(FIELD_SEP)
      const [sha = '', shortSha = '', author = '', date = '', ...subject] = parts
      return { sha, shortSha, author, date, subject: subject.join(FIELD_SEP) }
    })
}

/** 读取环境对应分支的状态与最近提交 */
export async function getEnvironmentGitStatus(
  projectId: string,
  environmentId: string,
  limit = MAX_STATUS_COMMITS
): Promise<EnvironmentGitStatus> {
  const checkedAt = new Date().toISOString()
  const base = (message?: string): EnvironmentGitStatus => ({
    ok: false,
    projectId,
    environmentId,
    message,
    commits: [],
    checkedAt
  })

  const project = configStore.getProjectRaw(projectId)
  if (!project) return base('项目不存在')
  const environment = project.environments.find((item) => item.id === environmentId)
  if (!environment) return base('环境不存在')

  const context = await repoContext(project)
  if (!context.ok) return base(context.message)
  const { ctx } = context

  const resolved = await resolveEnvironmentBranch(ctx, project, environment)
  if (!resolved.branch) {
    return base('该环境未配置分支：请在环境设置里填写「环境分支」')
  }
  const branch = resolved.branch
  const current = await currentBranch(ctx.root)
  const ref = await resolveBranchRef(ctx.root, ctx.remote, branch, current)
  if (!ref) {
    return {
      ...base(`未找到分支 ${branch}：请检查环境分支配置，或先拉取该分支`),
      branch,
      branchConfigured: resolved.configured
    }
  }

  // 历史取本地分支与远程跟踪分支的并集，逐条标记是否已在本地
  const historyRefs: string[] = []
  if (ref.localSha) historyRefs.push(`refs/heads/${branch}`)
  if (ref.remoteSha) historyRefs.push(`refs/remotes/${ctx.remote}/${branch}`)
  const commits = await readCommits(
    ctx.root,
    historyRefs.length > 0 ? historyRefs : ref.ref,
    limit
  )

  let ahead: number | undefined
  let behind: number | undefined
  if (ref.localSha && ref.remoteSha) {
    const [counts, localOnlyResult, remoteOnlyResult] = await Promise.all([
      runGit(
        ctx.root,
        [
          'rev-list',
          '--left-right',
          '--count',
          `refs/heads/${branch}...refs/remotes/${ctx.remote}/${branch}`
        ],
        GIT_TIMEOUT
      ),
      runGit(ctx.root, ['rev-list', `${ref.remoteSha}..${ref.localSha}`], GIT_TIMEOUT),
      runGit(ctx.root, ['rev-list', `${ref.localSha}..${ref.remoteSha}`], GIT_TIMEOUT)
    ])
    if (counts.ok) {
      const [a, b] = counts.stdout.trim().split(/\s+/)
      const aheadValue = Number(a)
      const behindValue = Number(b)
      if (Number.isFinite(aheadValue)) ahead = aheadValue
      if (Number.isFinite(behindValue)) behind = behindValue
    }
    if (localOnlyResult.ok && remoteOnlyResult.ok) {
      const toSet = (text: string): Set<string> =>
        new Set(text.split(/\r?\n/).filter(Boolean))
      const localOnly = toSet(localOnlyResult.stdout)
      const remoteOnly = toSet(remoteOnlyResult.stdout)
      for (const commit of commits) {
        commit.inLocal = !localOnly.has(commit.sha)
        commit.inRemote = !remoteOnly.has(commit.sha)
      }
    }
  }

  let dirty: boolean | undefined
  if (ref.checkedOut) {
    const status = await runGit(ctx.root, ['status', '--porcelain'], GIT_TIMEOUT)
    dirty = status.ok && status.stdout.trim().length > 0
  }

  return {
    ok: true,
    projectId,
    environmentId,
    branch,
    branchConfigured: resolved.configured,
    displayRef: displayRef(ref.source, ctx.remote, branch),
    source: ref.source,
    checkedOut: ref.checkedOut,
    ahead,
    behind,
    dirty,
    localSha: ref.localSha ?? undefined,
    remoteSha: ref.remoteSha ?? undefined,
    commits,
    checkedAt
  }
}

/**
 * 拉取环境分支：
 * - all=true：fetch 所有远程分支（只更新远程跟踪引用，不改工作区）
 * - all=false：分支正在检出时执行 pull --ff-only；否则只 fetch 该分支
 */
export async function pullEnvironment(
  projectId: string,
  environmentId: string,
  all: boolean
): Promise<GitPullResult> {
  const project = configStore.getProjectRaw(projectId)
  if (!project) return { ok: false, message: '项目不存在' }
  const environment = project.environments.find((item) => item.id === environmentId)
  if (!environment) return { ok: false, message: '环境不存在' }
  if (deployEngine.isRunning(projectId)) {
    return { ok: false, message: '该项目有任务正在执行，请等待结束后再拉取' }
  }

  const context = await repoContext(project)
  if (!context.ok) return { ok: false, message: context.message }
  const { ctx } = context

  const remotes = await listRemotes(ctx.root)
  if (!remotes.includes(ctx.remote)) {
    return {
      ok: false,
      message: remotes.length
        ? `仓库没有远程 ${ctx.remote}（现有：${remotes.join('、')}）`
        : '仓库没有配置任何远程'
    }
  }

  const refresh = async (): Promise<EnvironmentGitStatus | undefined> => {
    try {
      return await getEnvironmentGitStatus(projectId, environmentId)
    } catch {
      return undefined
    }
  }

  if (all) {
    const fetched = await runGit(ctx.root, ['fetch', '--all', '--prune'], FETCH_TIMEOUT)
    if (!fetched.ok) {
      return { ok: false, message: `拉取全部失败：${lastLine(fetched.stderr)}` }
    }
    return {
      ok: true,
      message: '已拉取全部远程分支（只更新远程跟踪引用，不修改工作区）',
      status: await refresh()
    }
  }

  const resolved = await resolveEnvironmentBranch(ctx, project, environment)
  if (!resolved.branch) {
    return { ok: false, message: '该环境未配置分支：请先在环境设置里填写「环境分支」' }
  }
  const branch = resolved.branch
  const current = await currentBranch(ctx.root)

  if (current === branch) {
    const pulled = await runGit(
      ctx.root,
      ['pull', '--ff-only', ctx.remote, branch],
      FETCH_TIMEOUT
    )
    if (!pulled.ok) {
      return { ok: false, message: `拉取 ${branch} 失败：${lastLine(pulled.stderr)}` }
    }
    return {
      ok: true,
      message: `已拉取 ${ctx.remote}/${branch}`,
      status: await refresh()
    }
  }

  // 非当前分支无法直接 pull：只更新远程跟踪引用，避免切换用户工作区
  const fetched = await runGit(ctx.root, ['fetch', ctx.remote, branch], FETCH_TIMEOUT)
  if (!fetched.ok) {
    return { ok: false, message: `拉取 ${branch} 失败：${lastLine(fetched.stderr)}` }
  }
  return {
    ok: true,
    message: `已拉取 ${ctx.remote}/${branch}（当前工作区未检出该分支，仅更新远程引用）`,
    status: await refresh()
  }
}

/** 列出本地分支与配置远程的分支，本地优先 */
export async function listGitBranches(projectId: string): Promise<GitBranchOption[]> {
  const project = configStore.getProjectRaw(projectId)
  if (!project) return []
  const context = await repoContext(project)
  if (!context.ok) return []
  const { ctx } = context

  const current = await currentBranch(ctx.root)
  const options: GitBranchOption[] = []
  const seen = new Set<string>()

  const localResult = await runGit(
    ctx.root,
    ['for-each-ref', '--format=%(refname:short)\t%(objectname)', 'refs/heads'],
    GIT_TIMEOUT
  )
  if (localResult.ok) {
    for (const line of localResult.stdout.split(/\r?\n/)) {
      const [name, sha] = line.split('\t')
      const branch = (name || '').trim()
      if (!branch || !sha) continue
      options.push({ name: branch, source: 'local', sha, current: branch === current })
      seen.add(branch)
    }
  }

  const remoteResult = await runGit(
    ctx.root,
    ['for-each-ref', '--format=%(refname:short)\t%(objectname)', 'refs/remotes'],
    GIT_TIMEOUT
  )
  if (remoteResult.ok) {
    for (const line of remoteResult.stdout.split(/\r?\n/)) {
      const [fullName, sha] = line.split('\t')
      const full = (fullName || '').trim()
      if (!full || !sha || full.endsWith('/HEAD')) continue
      if (!full.startsWith(`${ctx.remote}/`)) continue
      const name = full.slice(ctx.remote.length + 1)
      if (!name || seen.has(name)) continue
      options.push({ name, source: 'remote', sha })
      seen.add(name)
    }
  }

  options.sort((a, b) => {
    if (a.source !== b.source) return a.source === 'local' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return options
}

/**
 * 只列出远程跟踪分支（用于远程构建选择分支）。
 * 与 listGitBranches 不同：不按同名本地分支去重，否则本地分支与远程同名时远程分支会全部消失。
 */
export async function listRemoteBranches(projectId: string): Promise<GitBranchOption[]> {
  const project = configStore.getProjectRaw(projectId)
  if (!project) return []
  const context = await repoContext(project)
  if (!context.ok) return []
  const { ctx } = context
  const remote = await resolveGitRemote(ctx.root, ctx.remote)

  const result = await runGit(
    ctx.root,
    ['for-each-ref', '--format=%(refname:short)\t%(objectname)', `refs/remotes/${remote}`],
    GIT_TIMEOUT
  )
  if (!result.ok) return []
  const options: GitBranchOption[] = []
  for (const line of result.stdout.split(/\r?\n/)) {
    const [fullName, sha] = line.split('\t')
    const full = (fullName || '').trim()
    // refs/remotes/<remote>/HEAD 的 short 名为 <remote>，不包含 /，自然被下面过滤掉
    if (!full || !sha || full.endsWith('/HEAD')) continue
    if (!full.startsWith(`${remote}/`)) continue
    const name = full.slice(remote.length + 1)
    if (!name) continue
    options.push({ name, source: 'remote', sha })
  }
  options.sort((a, b) => a.name.localeCompare(b.name))
  return options
}

/** 预览合并清单：目标分支尚未包含的源分支提交 */
export async function previewGitMerge(
  projectId: string,
  source: string,
  target: string,
  preferRemote = true
): Promise<GitMergePreview> {
  const base: GitMergePreview = {
    ok: false,
    source,
    target,
    upToDate: false,
    commits: []
  }
  if (!safeBranchName(source) || !safeBranchName(target)) {
    return { ...base, message: '分支名不合法' }
  }
  if (source === target) return { ...base, message: '源分支与目标分支不能相同' }

  const project = configStore.getProjectRaw(projectId)
  if (!project) return { ...base, message: '项目不存在' }
  const context = await repoContext(project)
  if (!context.ok) return { ...base, message: context.message }
  const { ctx } = context

  const current = await currentBranch(ctx.root)
  // 推送时以远程跟踪分支为基准（保证快进）；仅本地合并时以本地分支为基准
  const sourceRef = await resolveBranchRef(ctx.root, ctx.remote, source, current, preferRemote)
  if (!sourceRef) return { ...base, message: `未找到源分支 ${source}` }
  const targetRef = await resolveBranchRef(ctx.root, ctx.remote, target, current, preferRemote)
  if (!targetRef) return { ...base, message: `未找到目标分支 ${target}` }

  const ancestor = await runGit(
    ctx.root,
    ['merge-base', '--is-ancestor', sourceRef.sha, targetRef.sha],
    GIT_TIMEOUT
  )
  const upToDate = ancestor.ok
  const commits = upToDate
    ? []
    : await readCommits(ctx.root, `${targetRef.sha}..${sourceRef.sha}`, MAX_PREVIEW_COMMITS)

  return {
    ok: true,
    source,
    target,
    sourceRef: displayRef(sourceRef.source, ctx.remote, source),
    targetRef: displayRef(targetRef.source, ctx.remote, target),
    sourceSha: sourceRef.sha,
    targetSha: targetRef.sha,
    upToDate,
    commits
  }
}

/**
 * 执行合并：
 * 在临时 worktree（detached 到目标提交）完成 merge，不触碰用户当前工作区；
 * 冲突时中止并返回冲突文件；成功后可选推送、同步本地目标分支、以及自动发布。
 */
export async function mergeGitBranch(
  payload: GitMergePayload,
  sender: WebContents | null
): Promise<GitMergeResult> {
  const { projectId, source, target } = payload
  const project = configStore.getProjectRaw(projectId)
  if (!project) return { ok: false, message: '项目不存在' }
  if (!safeBranchName(source) || !safeBranchName(target)) {
    return { ok: false, message: '分支名不合法' }
  }
  if (source === target) return { ok: false, message: '源分支与目标分支不能相同' }
  if (payload.deployEnvironmentId) {
    const deployEnv = project.environments.find((env) => env.id === payload.deployEnvironmentId)
    if (!deployEnv) return { ok: false, message: '要自动发布的环境不存在' }
  }
  if (merging.has(projectId)) return { ok: false, message: '已有合并操作正在进行，请稍候' }
  if (deployEngine.isRunning(projectId)) {
    return { ok: false, message: '该项目有任务正在执行，请等待结束后再合并' }
  }

  const context = await repoContext(project)
  if (!context.ok) return { ok: false, message: context.message }
  const { ctx } = context
  const notes: string[] = []

  // 合并前尽量更新远程引用；失败时使用本地分支继续
  const remotes = await listRemotes(ctx.root)
  if (remotes.includes(ctx.remote)) {
    const fetched = await runGit(ctx.root, ['fetch', ctx.remote, '--prune'], FETCH_TIMEOUT)
    if (!fetched.ok) {
      notes.push(`远程更新失败，已使用本地分支（${lastLine(fetched.stderr)}）`)
    }
  }

  const preview = await previewGitMerge(projectId, source, target, payload.push)
  if (!preview.ok || !preview.sourceSha || !preview.targetSha) {
    return { ok: false, message: preview.message || '无法读取分支信息', preview }
  }
  if (preview.upToDate) {
    return {
      ok: true,
      upToDate: true,
      message: `目标分支 ${target} 已包含 ${source} 的全部提交，无需合并`,
      preview
    }
  }

  const current = await currentBranch(ctx.root)
  const targetCheckedOut = current === target
  if (!payload.push && targetCheckedOut) {
    return {
      ok: false,
      message:
        '目标分支正在当前工作区检出，无法只合并到本地。请勾选「合并后推送」，或先切换到其他分支后重试',
      preview
    }
  }
  const localTargetSha = await resolveSha(ctx.root, `refs/heads/${target}`)

  merging.add(projectId)
  let baseDir = ''
  let worktreeDir = ''
  try {
    baseDir = await fs.mkdtemp(join(tmpdir(), 'deploye-merge-'))
    worktreeDir = join(baseDir, 'wt')
    const added = await runGit(
      ctx.root,
      ['worktree', 'add', '--detach', '--force', worktreeDir, preview.targetSha],
      GIT_TIMEOUT
    )
    if (!added.ok) {
      return { ok: false, message: `创建合并工作区失败：${lastLine(added.stderr)}`, preview }
    }

    const mergeMessage = `Merge branch '${source}' into '${target}'`
    const merged = await runGit(
      worktreeDir,
      ['merge', '--no-ff', preview.sourceSha, '-m', mergeMessage],
      FETCH_TIMEOUT
    )
    if (!merged.ok) {
      const unmerged = await runGit(
        worktreeDir,
        ['diff', '--name-only', '--diff-filter=U'],
        GIT_TIMEOUT
      )
      const conflicts = unmerged.stdout
        .split(/\r?\n/)
        .map((item) => item.trim())
        .filter(Boolean)
      await runGit(worktreeDir, ['merge', '--abort'], GIT_TIMEOUT)
      return {
        ok: false,
        conflicts,
        message: conflicts.length
          ? `合并存在 ${conflicts.length} 个冲突文件，已中止：${conflicts.join('、')}`
          : `合并失败：${lastLine(merged.stderr)}`,
        preview
      }
    }

    const head = await runGit(worktreeDir, ['rev-parse', 'HEAD'], GIT_TIMEOUT)
    const mergeCommit = head.stdout.trim()
    if (!head.ok || !/^[0-9a-f]{7,64}$/i.test(mergeCommit)) {
      return { ok: false, message: '合并完成但无法读取提交号', preview }
    }

    let pushed = false
    // 合并提交是否已写入远程或本地分支（否则会在工作区清理后丢失）
    let persisted = false
    if (payload.push) {
      const pushedResult = await runGit(
        ctx.root,
        ['push', ctx.remote, `${mergeCommit}:refs/heads/${target}`],
        FETCH_TIMEOUT
      )
      if (!pushedResult.ok) {
        // 合并只存在于临时工作区，随清理一起丢弃，本地与远程均未改动
        return {
          ok: false,
          mergeCommit,
          preview,
          message: `推送失败，合并未保留（本地与远程均未改动）：${lastLine(
            pushedResult.stderr
          )}`
        }
      }
      pushed = true
      persisted = true
    }

    // 同步本地目标分支；已被检出或包含未推送提交的分支不能安全移动
    if (!targetCheckedOut) {
      if (localTargetSha) {
        if (!(await isAncestor(ctx.root, localTargetSha, mergeCommit))) {
          notes.push(`本地分支 ${target} 包含未推送提交，未自动移动，请手动处理`)
        } else {
          const updated = await runGit(
            ctx.root,
            ['update-ref', `refs/heads/${target}`, mergeCommit, localTargetSha],
            GIT_TIMEOUT
          )
          if (updated.ok) persisted = true
          else notes.push(`本地分支 ${target} 在合并期间有变化，未自动更新，请执行 git pull`)
        }
      } else {
        const created = await runGit(ctx.root, ['branch', target, mergeCommit], GIT_TIMEOUT)
        if (created.ok) persisted = true
        else notes.push(`未能创建本地分支 ${target}：${lastLine(created.stderr)}`)
      }
    } else if (pushed) {
      notes.push(`本地 ${target} 正在检出，稍后执行 git pull 即可同步`)
    }

    let deployStarted = false
    if (payload.deployEnvironmentId) {
      const environment = project.environments.find(
        (env) => env.id === payload.deployEnvironmentId
      )
      if (!environment) {
        notes.push('要自动发布的环境已不存在，已跳过发布')
      } else if (!persisted) {
        notes.push('合并结果未写入任何分支，已跳过自动发布')
      } else {
        const started = await deployEngine.start(
          {
            kind: 'deploy',
            projectId,
            environmentIds: [environment.id],
            trigger: 'manual',
            gitRef: { branch: target, commit: mergeCommit, subject: mergeMessage },
            source: { mode: 'worktree', commit: mergeCommit, branch: target }
          },
          sender
        )
        deployStarted = started.started
        if (!started.started) {
          notes.push(`自动发布未启动：${started.message || '未知原因'}`)
        }
      }
    }

    const summary = `已合并 ${source} → ${target}（${mergeCommit.slice(0, 8)}）${
      pushed
        ? `，已推送 ${ctx.remote}/${target}`
        : persisted
          ? '，已更新本地分支'
          : '，本地分支未移动'
    }`
    return {
      ok: true,
      message: [summary, ...notes].join('；'),
      mergeCommit,
      pushed,
      deployStarted,
      preview
    }
  } finally {
    merging.delete(projectId)
    if (worktreeDir) {
      await runGit(ctx.root, ['worktree', 'remove', '--force', worktreeDir], GIT_TIMEOUT)
      await fs.rm(worktreeDir, { recursive: true, force: true }).catch(() => undefined)
      await runGit(ctx.root, ['worktree', 'prune'], GIT_TIMEOUT)
    }
    if (baseDir) {
      await fs.rm(baseDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

/**
 * 拣选指定提交到环境本地分支（cherry-pick）。
 * 只应用勾选的提交，不整分支拉取；失败 / 冲突时自动中止，不改动本地分支。
 * 当前工作区正好在该分支时原地执行，否则在临时 worktree 完成并移动本地分支引用。
 */
export async function cherryPickCommits(
  projectId: string,
  environmentId: string,
  shas: string[]
): Promise<GitCherryPickResult> {
  const project = configStore.getProjectRaw(projectId)
  if (!project) return { ok: false, message: '项目不存在' }
  const environment = project.environments.find((item) => item.id === environmentId)
  if (!environment) return { ok: false, message: '环境不存在' }

  const picks = Array.from(
    new Set(
      (Array.isArray(shas) ? shas : [])
        .map((sha) => (sha || '').trim())
        .filter((sha) => /^[0-9a-f]{7,64}$/i.test(sha))
    )
  )
  if (picks.length === 0) return { ok: false, message: '请选择要拣选的提交' }
  if (picks.length > 50) return { ok: false, message: '一次最多拣选 50 个提交' }
  if (deployEngine.isRunning(projectId)) {
    return { ok: false, message: '该项目有任务正在执行，请等待结束后再拣选' }
  }
  if (merging.has(projectId) || cherryPicking.has(projectId)) {
    return { ok: false, message: '已有合并 / 拣选操作正在进行，请稍候' }
  }

  const context = await repoContext(project)
  if (!context.ok) return { ok: false, message: context.message }
  const { ctx } = context

  const resolved = await resolveEnvironmentBranch(ctx, project, environment)
  if (!resolved.branch) {
    return { ok: false, message: '该环境未配置分支：请先在环境设置里填写「环境分支」' }
  }
  const branch = resolved.branch
  const localSha = await resolveSha(ctx.root, `refs/heads/${branch}`)
  if (!localSha) {
    return {
      ok: false,
      message: `本地还没有分支 ${branch}：请先拉取或检出该分支后再拣选`
    }
  }

  // 校验提交存在（远程提交在 fetch 后本地已有对象）
  const missing: string[] = []
  for (const sha of picks) {
    const exists = await runGit(ctx.root, ['cat-file', '-e', `${sha}^{commit}`], GIT_TIMEOUT)
    if (!exists.ok) missing.push(sha.slice(0, 8))
  }
  if (missing.length > 0) {
    return { ok: false, message: `以下提交不存在，请先刷新远程：${missing.join('、')}` }
  }

  // 已在本地分支中的提交不允许重复拣选
  const alreadyLocal: string[] = []
  for (const sha of picks) {
    if (await isAncestor(ctx.root, sha, localSha)) alreadyLocal.push(sha.slice(0, 8))
  }
  if (alreadyLocal.length > 0) {
    return { ok: false, message: `以下提交已在本地分支中：${alreadyLocal.join('、')}` }
  }

  // 按提交时间从旧到新应用，避免顺序问题
  const meta = await runGit(
    ctx.root,
    ['log', '--no-walk', `--format=%ct${FIELD_SEP}%H`, ...picks],
    GIT_TIMEOUT
  )
  const ordered = meta.ok
    ? meta.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [ct, sha] = line.split(FIELD_SEP)
          return { ct: Number(ct) || 0, sha: sha || '' }
        })
        .filter((item) => item.sha)
        .sort((a, b) => a.ct - b.ct)
        .map((item) => item.sha)
    : picks.slice().reverse()
  if (ordered.length === 0) return { ok: false, message: '无法解析要拣选的提交' }

  // 手动发布使用当前工作区构建：必须检出该环境分支，拣选结果才会进入构建
  const current = await currentBranch(ctx.root)
  if (current !== branch) {
    return {
      ok: false,
      message: `本地分支 ${branch} 当前未检出：请先在项目目录切换到该分支后再拣选（发布使用当前工作区构建）`
    }
  }

  cherryPicking.add(projectId)
  try {
    const status = await runGit(ctx.root, ['status', '--porcelain'], GIT_TIMEOUT)
    if (status.ok && status.stdout.trim()) {
      return {
        ok: false,
        message: '当前工作区有未提交改动：请先提交或暂存后再拣选'
      }
    }

    const picked = await runGit(ctx.root, ['cherry-pick', '-x', ...ordered], FETCH_TIMEOUT)
    if (!picked.ok) {
      const unmerged = await runGit(
        ctx.root,
        ['diff', '--name-only', '--diff-filter=U'],
        GIT_TIMEOUT
      )
      const conflicts = unmerged.stdout
        .split(/\r?\n/)
        .map((item) => item.trim())
        .filter(Boolean)
      await runGit(ctx.root, ['cherry-pick', '--abort'], GIT_TIMEOUT)
      return {
        ok: false,
        conflicts,
        message: conflicts.length
          ? `拣选存在 ${conflicts.length} 个冲突文件，已中止：${conflicts.join('、')}`
          : `拣选失败，已中止：${lastLine(picked.stderr)}`
      }
    }

    const appliedResult = await runGit(
      ctx.root,
      ['rev-list', '--reverse', `${localSha}..HEAD`],
      GIT_TIMEOUT
    )
    const applied = appliedResult.ok
      ? appliedResult.stdout.split(/\r?\n/).filter(Boolean)
      : []
    return {
      ok: true,
      message: `已拣选 ${applied.length || ordered.length} 个提交到本地分支 ${branch}`,
      applied
    }
  } finally {
    cherryPicking.delete(projectId)
  }
}
