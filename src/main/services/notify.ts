import { createHmac } from 'crypto'
import type {
  GitRefInfo,
  JobKind,
  JobStatus,
  JobTrigger,
  NotifyConfig,
  NotifyTestResult
} from '@shared/types'
import { configStore } from './config-store'

/** 一次任务结束后传给通知服务的信息 */
export interface JobNotifyPayload {
  projectName: string
  kind: JobKind
  status: JobStatus
  message: string
  environmentNames: string[]
  trigger: JobTrigger
  gitRef?: GitRefInfo
  startedAt: string
  finishedAt: string
  /** 整次任务因目标已在该提交上而跳过（未实际构建/发布） */
  skipped?: boolean
}

const REQUEST_TIMEOUT_MS = 10_000
/** 钉钉 markdown 单条上限约 20000 字符，这里只截断冗长的错误信息 */
const MAX_DETAIL_CHARS = 500

function jobKindLabel(kind: JobKind): string {
  switch (kind) {
    case 'build':
      return '构建'
    case 'deploy':
      return '发布'
    case 'deploy-only':
      return '快照发布'
    case 'rollback':
      return '回滚'
    case 'preflight':
      return '预检'
    default:
      return '任务'
  }
}

/**
 * 按钉钉「加签」规则追加 timestamp + sign。
 * 算法：HmacSHA256(`${timestamp}\n${secret}`, secret) → Base64 → URL 编码。
 */
function withSignature(webhook: string, secret: string): string {
  const key = secret.trim()
  if (!key) return webhook
  const timestamp = Date.now()
  const sign = createHmac('sha256', key).update(`${timestamp}\n${key}`).digest('base64')
  const separator = webhook.includes('?') ? '&' : '?'
  return `${webhook}${separator}timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`
}

function formatDuration(startedAt: string, finishedAt: string): string {
  const ms = new Date(finishedAt).getTime() - new Date(startedAt).getTime()
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const totalSec = Math.round(ms / 1000)
  if (totalSec < 60) return `${totalSec} 秒`
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return sec > 0 ? `${min} 分 ${sec} 秒` : `${min} 分钟`
}

function formatLocalTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('zh-CN', { hour12: false })
}

function truncate(text: string, max = MAX_DETAIL_CHARS): string {
  const value = (text || '').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/**
 * 发送 markdown 消息到钉钉群机器人。
 * 不抛异常：任何失败都以 { ok: false } 返回，调用方按需处理，避免影响发布流程。
 */
export async function sendDingTalkMessage(
  config: NotifyConfig,
  title: string,
  text: string
): Promise<NotifyTestResult> {
  const webhook = (config.webhook || '').trim()
  if (!webhook) return { ok: false, message: '未配置钉钉 Webhook 地址' }
  if (!/^https?:\/\//i.test(webhook)) {
    return { ok: false, message: 'Webhook 地址需以 http:// 或 https:// 开头' }
  }

  let url: string
  try {
    url = withSignature(webhook, config.secret || '')
  } catch (err) {
    return { ok: false, message: `生成加签失败：${err instanceof Error ? err.message : String(err)}` }
  }

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    const body = await response.text()
    let errcode: number | undefined
    let errmsg = ''
    try {
      const parsed = JSON.parse(body) as { errcode?: number; errmsg?: string }
      errcode = parsed.errcode
      errmsg = parsed.errmsg || ''
    } catch {
      /* 非 JSON 响应，下面按状态码处理 */
    }
    if (!response.ok) {
      return { ok: false, message: `钉钉返回 HTTP ${response.status}：${truncate(body, 200)}` }
    }
    if (errcode !== 0) {
      return { ok: false, message: errmsg || truncate(body, 200) || '钉钉返回未知错误' }
    }
    return { ok: true, message: '发送成功' }
  } catch (err) {
    const name = err instanceof Error ? err.name : ''
    if (name === 'TimeoutError' || name === 'AbortError') {
      return { ok: false, message: `请求超时（${REQUEST_TIMEOUT_MS / 1000} 秒）` }
    }
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

function buildJobMessage(payload: JobNotifyPayload): { title: string; text: string } {
  const kind = jobKindLabel(payload.kind)
  const skipped = payload.status === 'success' && payload.skipped === true
  const statusLabel = skipped
    ? '⏭️ 已跳过'
    : payload.status === 'success'
      ? '✅ 成功'
      : payload.status === 'canceled'
        ? '⚠️ 已取消'
        : '❌ 失败'
  const statusWord = skipped
    ? '已跳过'
    : payload.status === 'success'
      ? '成功'
      : payload.status === 'canceled'
        ? '已取消'
        : '失败'
  const title = `Deploye ${kind}${statusWord}：${payload.projectName}`

  // 正文带上「Deploye」，兼容机器人安全设置为「自定义关键词」的情况
  const lines: string[] = [`### Deploye ${statusLabel}｜${kind}`, `> 项目：**${payload.projectName}**`]
  if (payload.environmentNames.length > 0) {
    lines.push(`> 环境：${payload.environmentNames.join('、')}`)
  }
  if (payload.gitRef) {
    const ref = [payload.gitRef.branch, payload.gitRef.commit?.slice(0, 8)]
      .filter(Boolean)
      .join(' @ ')
    if (ref) lines.push(`> 分支：${ref}${payload.gitRef.dirty ? '（含未提交改动）' : ''}`)
    if (payload.gitRef.subject) lines.push(`> 提交：${truncate(payload.gitRef.subject, 120)}`)
  }
  lines.push(
    `> 触发：${payload.trigger === 'auto' ? 'Git 自动' : payload.trigger === 'queue' ? '队列' : '手动'}`
  )
  lines.push(`> 耗时：${formatDuration(payload.startedAt, payload.finishedAt)}`)
  lines.push(`> 时间：${formatLocalTime(payload.finishedAt)}`)

  if (skipped) {
    lines.push('> 说明：目标环境已在该提交上，本次未执行构建与发布')
  }
  const detail = truncate(payload.message)
  if (detail) lines.push('', `**详情**：${detail}`)

  return { title, text: lines.join('\n') }
}

/**
 * 任务结束后按全局配置推送钉钉通知。
 * 内部吞掉所有异常（仅打印错误日志），绝不影响发布结果。
 */
export function notifyJobFinished(payload: JobNotifyPayload): void {
  const config = configStore.getNotifyConfig()
  if (!config.enabled) return
  if (!config.webhook) return

  const { title, text } = buildJobMessage(payload)
  void sendDingTalkMessage(config, title, text).then((result) => {
    if (!result.ok) {
      console.error(`[notify] 钉钉通知发送失败（${payload.projectName}）：${result.message}`)
    }
  })
}
