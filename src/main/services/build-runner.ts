import { spawn, type ChildProcess } from 'child_process'

export interface RunCommandOptions {
  command: string
  cwd: string
  timeoutMs?: number
  signal?: AbortSignal
  onLine: (line: string, stream: 'stdout' | 'stderr') => void
  env?: NodeJS.ProcessEnv
}

/**
 * 部署流水线必须在无人值守下运行：CI 与包管理器的交互式确认（如 pnpm 询问是否清空
 * node_modules）在非 TTY 子进程里会一直等待输入，直接卡死任务。
 */
const NON_INTERACTIVE_ENV: Record<string, string> = {
  CI: 'true',
  npm_config_confirm_modules_purge: 'false',
  npm_config_update_notifier: 'false'
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      try {
        child.kill('SIGTERM')
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 在本地项目目录执行构建命令，流式输出 stdout/stderr，支持超时与取消。
 * 返回退出码（非 0 时由调用方决定是否中止流水线）。
 */
export function runCommand(options: RunCommandOptions): Promise<number> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawn(options.command, {
        cwd: options.cwd,
        shell: true,
        windowsHide: true,
        // 关闭 stdin：任何未预期的交互式提示会立即读到 EOF 失败，而不是挂起到超时
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...NON_INTERACTIVE_ENV, ...options.env },
        detached: process.platform !== 'win32'
      })
    } catch (err) {
      reject(err)
      return
    }

    let settled = false
    let timer: NodeJS.Timeout | undefined

    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const onAbort = (): void => {
      killTree(child)
      finish(() => reject(new Error('已取消')))
    }

    if (options.signal) {
      if (options.signal.aborted) {
        killTree(child)
        reject(new Error('已取消'))
        return
      }
      options.signal.addEventListener('abort', onAbort)
    }

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        killTree(child)
        finish(() => reject(new Error(`命令执行超时（${Math.round((options.timeoutMs ?? 0) / 1000)}s）`)))
      }, options.timeoutMs)
    }

    const pipe = (stream: NodeJS.ReadableStream, kind: 'stdout' | 'stderr'): void => {
      let buffer = ''
      stream.setEncoding('utf8')
      stream.on('data', (chunk: string) => {
        buffer += chunk
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (line.trim() !== '') options.onLine(line, kind)
        }
      })
      stream.on('end', () => {
        if (buffer.trim() !== '') options.onLine(buffer, kind)
      })
    }

    if (child.stdout) pipe(child.stdout, 'stdout')
    if (child.stderr) pipe(child.stderr, 'stderr')

    child.on('error', (err) => finish(() => reject(err)))
    child.on('close', (code) => finish(() => resolve(code ?? 1)))
  })
}
