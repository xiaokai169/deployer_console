import { execFile } from 'child_process'
import { statSync } from 'fs'
import { join } from 'path'

export interface GitResult {
  ok: boolean
  stdout: string
  stderr: string
  /** 进程错误码：ENOENT 表示找不到 git 或工作目录无效 */
  code?: string | number
  /** 是否因超时被终止 */
  timedOut?: boolean
}

/** 执行 git 命令（非交互，禁止终端凭据弹窗） */
export function runGit(cwd: string, args: string[], timeoutMs = 20000): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
      },
      (error, stdout, stderr) => {
        if (error) {
          const failure = error as NodeJS.ErrnoException & { killed?: boolean }
          resolve({
            ok: false,
            stdout: stdout ?? '',
            stderr: stderr || error.message,
            code: failure.code,
            timedOut: Boolean(failure.killed)
          })
        } else {
          resolve({ ok: true, stdout: stdout ?? '', stderr: stderr ?? '' })
        }
      }
    )
  })
}

export type GitRepoProbe =
  | { ok: true; toplevel: string; gitDir: string }
  | { ok: false; reason: string; detail: string }

/**
 * 统一判断目录能否作为 Git 工作区使用，失败时返回可读原因。
 * 只接受工作树内的仓库：bare 仓库无法检出代码，不参与构建与自动发布。
 */
export async function probeGitRepo(path: string): Promise<GitRepoProbe> {
  const dir = (path || '').trim()
  if (!dir) return { ok: false, reason: '未配置本地项目目录', detail: '' }

  let isDirectory = false
  try {
    isDirectory = statSync(dir).isDirectory()
  } catch {
    return { ok: false, reason: '本地项目目录不存在或无法访问', detail: dir }
  }
  if (!isDirectory) return { ok: false, reason: '本地项目目录不是文件夹', detail: dir }

  const topLevel = await runGit(dir, ['rev-parse', '--show-toplevel'])
  if (!topLevel.ok) {
    return { ok: false, reason: describeGitFailure(topLevel), detail: lastLine(topLevel.stderr) }
  }
  const toplevel = topLevel.stdout.trim()
  if (!toplevel) {
    return { ok: false, reason: '无法解析 Git 工作目录', detail: lastLine(topLevel.stderr) }
  }

  const absolute = await runGit(dir, ['rev-parse', '--absolute-git-dir'])
  const gitDir = (absolute.ok ? absolute.stdout.trim() : '') || join(toplevel, '.git')
  return { ok: true, toplevel, gitDir }
}

/** 把 git 的失败输出归类成可读原因（ENOENT 无法从 stderr 区分，需先判断目录存在） */
function describeGitFailure(result: GitResult): string {
  if (result.timedOut) return 'git 执行超时：目录可能位于网络盘或同步盘'
  if (result.code === 'ENOENT') return '未找到 git 命令：请确认已安装 Git 并加入 PATH'
  const detail = lastLine(result.stderr)
  if (/dubious ownership/i.test(detail)) {
    return 'Git 拒绝访问：仓库属主与当前用户不一致（受 safe.directory 限制）'
  }
  if (/must be run in a work tree/i.test(detail)) return '本地目录是 bare 仓库，无法作为构建工作区'
  if (/not a git repository/i.test(detail)) return '本地目录不是 Git 仓库'
  return '本地目录无法识别为 Git 仓库'
}

export async function gitTopLevel(path: string): Promise<string | null> {
  if (!path) return null
  const result = await runGit(path, ['rev-parse', '--show-toplevel'])
  if (!result.ok) return null
  const root = result.stdout.trim()
  return root || null
}

/**
 * 解析仓库实际可用的远程名：配置值存在则原样返回；
 * 配置值与仓库实际 remote 不一致且仓库只有一个 remote 时，回退使用实际的 remote。
 */
export async function resolveGitRemote(root: string, configured: string): Promise<string> {
  const wanted = (configured || 'origin').trim() || 'origin'
  const result = await runGit(root, ['remote'])
  if (!result.ok) return wanted
  const remotes = result.stdout
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean)
  if (remotes.length === 0 || remotes.includes(wanted)) return wanted
  return remotes.length === 1 ? remotes[0] : wanted
}

/**
 * 读取远程跟踪分支 reflog 中最近一次"本机 push"的提交。
 * 只认 `update by push` 记录，fetch / pull 更新不会被当成自己的推送。
 */
export async function latestPushedSha(
  gitRoot: string,
  remote: string,
  branch: string
): Promise<string | null> {
  const ref = `refs/remotes/${remote}/${branch}`
  const result = await runGit(gitRoot, ['reflog', 'show', '--format=%H%x09%gs', ref, '-n', '80'])
  if (!result.ok) return null
  for (const line of result.stdout.split(/\r?\n/)) {
    const tab = line.indexOf('\t')
    if (tab < 0) continue
    const sha = line.slice(0, tab).trim()
    const message = line.slice(tab + 1)
    if (/^[0-9a-f]{7,64}$/i.test(sha) && /update by push/i.test(message)) return sha
  }
  return null
}

export interface LocalGitInfo {
  branch?: string
  commit?: string
  subject?: string
  author?: string
  dirty?: boolean
}

/**
 * 读取本地工作区的当前分支 / HEAD 提交 / 是否含未提交改动。
 * 非 Git 仓库或读取失败返回 null，不阻塞发布流程。
 */
export async function readLocalGitInfo(path: string): Promise<LocalGitInfo | null> {
  if (!path) return null
  const head = await runGit(path, ['rev-parse', 'HEAD'])
  if (!head.ok) return null
  const commit = head.stdout.trim()
  if (!commit) return null

  const [branchResult, logResult, statusResult] = await Promise.all([
    runGit(path, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(path, ['log', '-1', '--format=%an%x09%s', commit]),
    runGit(path, ['status', '--porcelain'])
  ])

  // 分离 HEAD 时 --abbrev-ref 返回 "HEAD"，此时不记录分支名
  const branch = branchResult.ok ? branchResult.stdout.trim() : ''
  const [author, subject] = (logResult.ok ? logResult.stdout.trim() : '').split('\t')

  return {
    branch: branch && branch !== 'HEAD' ? branch : undefined,
    commit,
    subject: subject?.trim() || undefined,
    author: author?.trim() || undefined,
    dirty: statusResult.ok ? statusResult.stdout.trim().length > 0 : undefined
  }
}

export function lastLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return (lines[lines.length - 1] || '').slice(0, 220)
}
