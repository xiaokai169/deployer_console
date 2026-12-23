import { createWriteStream } from 'fs'
import { mkdir, unlink } from 'fs/promises'
import { dirname } from 'path'
import archiver from 'archiver'

export interface PackageOptions {
  distDir: string
  outFile: string
  signal?: AbortSignal
  onProgress?: (percent: number) => void
}

export async function createArchive(options: PackageOptions): Promise<void> {
  await mkdir(dirname(options.outFile), { recursive: true })
  if (options.signal?.aborted) throw new Error('已取消')

  const signal = options.signal
  await new Promise<void>((resolve, reject) => {
    const output = createWriteStream(options.outFile)
    const archive = archiver('tar', { gzip: true, gzipOptions: { level: 9 } })
    let settled = false

    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      fn()
    }

    // 压缩是 CPU 密集的本地操作，取消时直接中止归档并删掉半成品文件
    const onAbort = (): void => {
      try {
        archive.abort()
      } catch {
        /* ignore */
      }
      try {
        output.destroy()
      } catch {
        /* ignore */
      }
      void unlink(options.outFile).catch(() => undefined)
      finish(() => reject(new Error('已取消')))
    }

    output.on('close', () => finish(resolve))
    output.on('error', (err) => finish(() => reject(err)))

    archive.on('warning', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') finish(() => reject(err))
    })
    archive.on('error', (err) => finish(() => reject(err)))

    let lastEmit = 0
    archive.on('progress', (data) => {
      if (!options.onProgress) return
      const total = data?.entries?.total ?? 0
      const processed = data?.entries?.processed ?? 0
      if (total <= 0) return
      const now = Date.now()
      if (now - lastEmit > 120 || processed === total) {
        lastEmit = now
        options.onProgress(Math.min(100, Math.round((processed / total) * 100)))
      }
    })

    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    archive.pipe(output)
    archive.directory(options.distDir, false)
    archive.finalize().catch((err) => finish(() => reject(err)))
  })
}
