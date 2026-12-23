import type { EnvironmentConfig, Project } from '@shared/types'

export function parseBranches(raw: string): string[] {
  return (raw || '')
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

/** 项目全局配置里的第一个监听分支 */
export function firstGlobalBranch(project: Project | null): string {
  if (!project) return ''
  return parseBranches(project.gitWatch?.branches || '')[0] ?? ''
}

/**
 * 环境分支：优先环境自己的配置，未配置时回退到项目全局分支。
 * 界面展示时请优先使用主进程返回的 status.branch（它会进一步回退到当前检出分支）。
 */
export function environmentBranch(
  project: Project | null,
  environment: EnvironmentConfig | null
): string {
  if (!environment) return ''
  return (environment.gitBranch || '').trim() || firstGlobalBranch(project)
}

/** 与发布确认弹窗保持一致：名称包含生产 / prod 视为生产环境 */
export function isProductionName(name: string): boolean {
  return /生产|prod|production/i.test(name)
}

export function formatRelativeTime(iso?: string): string {
  if (!iso) return ''
  const time = new Date(iso).getTime()
  if (!Number.isFinite(time)) return ''
  const diff = Date.now() - time
  if (diff < 0) return '刚刚'
  const minute = 60 * 1000
  const hour = 60 * minute
  const day = 24 * hour
  if (diff < minute) return '刚刚'
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`
  if (diff < 30 * day) return `${Math.floor(diff / day)} 天前`
  const date = new Date(time)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}
