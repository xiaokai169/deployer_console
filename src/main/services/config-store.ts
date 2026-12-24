import { app } from 'electron'
import { promises as fs } from 'fs'
import { join } from 'path'
import type {
  EnvironmentConfig,
  FlowRecord,
  Manifest,
  NotifyConfig,
  Project,
  PublishTask,
  QueueListenerConfig,
  ReleaseRecord,
  ServerConfig,
  TeamRepoConfig
} from '@shared/types'
import {
  normalizeEnvironment,
  normalizeNotifyConfig,
  normalizeProject,
  normalizeQueueListenerConfig,
  normalizeServer,
  nowIso,
  uid
} from '@shared/defaults'
import { decryptSecret, encryptSecret } from './secrets'

export interface TargetSecret {
  password?: string
  passphrase?: string
}

interface PersistedData {
  version: number
  /** 全局服务器库：所有项目/环境共用同一份连接配置 */
  servers: ServerConfig[]
  projects: Project[]
  secrets: Record<string, TargetSecret>
  manifests: Record<string, Manifest>
  history: Record<string, ReleaseRecord[]>
  /** projectId -> 构建/发布流水记录 */
  flows: Record<string, FlowRecord[]>
  /** projectId -> branch -> 最近一次已处理的提交 SHA */
  gitStates: Record<string, Record<string, string>>
  /** projectId -> 触发来源，用于切换模式时重置基线 */
  gitTriggerModes: Record<string, string>
  /** 团队配置仓库连接（本机专用，不含密码明文） */
  teamRepo?: TeamRepoConfig
  teamRepoSecret?: TargetSecret
  /** 钉钉群机器人通知（本机专用） */
  notify?: NotifyConfig
  /** 本机稳定标识：发布任务里用于区分发送方 / 领取方 */
  machineId?: string
  /** 发布任务领取（监听）配置 */
  queueListener?: QueueListenerConfig
  /** 本机任务记录（本地发送的发布任务） */
  localTasks?: PublishTask[]
}

const EMPTY_DATA: PersistedData = {
  version: 2,
  servers: [],
  projects: [],
  secrets: {},
  manifests: {},
  history: {},
  flows: {},
  gitStates: {},
  gitTriggerModes: {}
}

export function manifestKey(projectId: string, targetId: string): string {
  return `${projectId}:${targetId}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * 合并「已持久化的全局服务器」与「从旧项目配置中收集到的服务器」。
 * 同 id 以已持久化的为准；id 保持不变，secrets / environment.serverId 才能继续对上。
 */
function mergeServerList(stored: unknown, collected: ServerConfig[]): ServerConfig[] {
  const map = new Map<string, ServerConfig>()
  if (Array.isArray(stored)) {
    for (const item of stored) {
      if (!isRecord(item) || typeof item.id !== 'string') continue
      map.set(item.id, normalizeServer(item as Partial<ServerConfig>))
    }
  }
  for (const server of collected) {
    if (!map.has(server.id)) map.set(server.id, server)
  }
  return Array.from(map.values())
}

export class ConfigStore {
  private filePath = ''
  private data: PersistedData = { ...EMPTY_DATA }
  private loaded = false
  private writeQueue: Promise<void> = Promise.resolve()

  private resolveFilePath(): string {
    if (!this.filePath) this.filePath = join(app.getPath('userData'), 'deploye.json')
    return this.filePath
  }

  async load(): Promise<void> {
    if (this.loaded) return
    const file = this.resolveFilePath()
    let migrated = false
    try {
      const raw = await fs.readFile(file, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (isRecord(parsed)) {
        const rawProjects = Array.isArray(parsed.projects)
          ? (parsed.projects as Partial<Project>[])
          : []
        // 旧版把服务器内嵌在每个项目里；收集起来提升为全局服务器库（id 保持不变）
        const collectedServers: ServerConfig[] = []
        const projects = rawProjects.map((project) =>
          normalizeProject(project, collectedServers)
        )
        if (!Array.isArray(parsed.servers)) migrated = true
        this.data = {
          version: 2,
          servers: mergeServerList(parsed.servers, collectedServers),
          projects,
          secrets: isRecord(parsed.secrets) ? (parsed.secrets as Record<string, TargetSecret>) : {},
          manifests: isRecord(parsed.manifests) ? (parsed.manifests as Record<string, Manifest>) : {},
          history: isRecord(parsed.history) ? (parsed.history as Record<string, ReleaseRecord[]>) : {},
          flows: isRecord(parsed.flows) ? (parsed.flows as Record<string, FlowRecord[]>) : {},
          gitStates: isRecord(parsed.gitStates)
            ? (parsed.gitStates as Record<string, Record<string, string>>)
            : {},
          gitTriggerModes: isRecord(parsed.gitTriggerModes)
            ? (parsed.gitTriggerModes as Record<string, string>)
            : {},
          teamRepo: isRecord(parsed.teamRepo)
            ? (parsed.teamRepo as unknown as TeamRepoConfig)
            : undefined,
          teamRepoSecret: isRecord(parsed.teamRepoSecret)
            ? (parsed.teamRepoSecret as TargetSecret)
            : undefined,
          notify: isRecord(parsed.notify)
            ? normalizeNotifyConfig(parsed.notify as Partial<NotifyConfig>)
            : undefined,
          machineId:
            typeof parsed.machineId === 'string' && parsed.machineId
              ? parsed.machineId
              : undefined,
          queueListener: isRecord(parsed.queueListener)
            ? normalizeQueueListenerConfig(parsed.queueListener as Partial<QueueListenerConfig>)
            : undefined,
          localTasks: Array.isArray(parsed.localTasks)
            ? (parsed.localTasks as PublishTask[])
            : undefined
        }
        if (!this.data.machineId) migrated = true

        // 旧结构迁移：target 拆分为「服务器 + 环境」，密钥从旧 target id 移到新服务器 id
        for (let index = 0; index < rawProjects.length; index += 1) {
          const rawProject = rawProjects[index] as Record<string, unknown>
          if (Array.isArray(rawProject.environments)) continue
          const legacyTargets = Array.isArray(rawProject.targets)
            ? (rawProject.targets as Record<string, unknown>[])
            : []
          if (legacyTargets.length > 0) migrated = true
          const normalized = projects[index]
          for (const legacy of legacyTargets) {
            const legacyId = typeof legacy.id === 'string' ? legacy.id : ''
            if (!legacyId) continue
            const environment = normalized.environments.find((env) => env.id === legacyId)
            if (!environment) continue
            const stored = this.data.secrets[legacyId]
            if (stored) {
              this.data.secrets[environment.serverId] = stored
              delete this.data.secrets[legacyId]
            }
          }
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        console.error('[config] 配置读取失败，已重置:', err)
        try {
          await fs.rename(file, `${file}.corrupt-${Date.now()}`)
        } catch {
          /* ignore */
        }
      }
      this.data = {
        ...EMPTY_DATA,
        servers: [],
        projects: [],
        secrets: {},
        manifests: {},
        history: {},
        flows: {},
        gitStates: {},
        gitTriggerModes: {}
      }
      migrated = true
    }
    if (!this.data.machineId) this.data.machineId = uid()
    this.loaded = true
    // 旧结构迁移后立即落盘，避免每次启动重新生成服务器 ID
    if (migrated) await this.persist()
  }

  private persist(): Promise<void> {
    if (!this.loaded) return Promise.resolve()
    const payload = JSON.stringify(this.data, null, 2)
    const file = this.resolveFilePath()
    this.writeQueue = this.writeQueue
      .catch(() => undefined)
      .then(async () => {
        const tmp = `${file}.tmp`
        await fs.writeFile(tmp, payload, 'utf8')
        // 覆盖前保留上一版，任何意外覆盖都能找回（失败不影响主写入）
        try {
          await fs.copyFile(file, `${file}.bak`)
        } catch {
          /* 首次写入或备份失败时忽略 */
        }
        await fs.rename(tmp, file)
      })
    return this.writeQueue
  }

  private toClient(project: Project): Project {
    return project
  }

  private toClientServer(server: ServerConfig): ServerConfig {
    return {
      ...server,
      password: undefined,
      passphrase: undefined,
      hasPassword: Boolean(this.data.secrets[server.id]?.password),
      hasPassphrase: Boolean(this.data.secrets[server.id]?.passphrase)
    }
  }

  listProjects(): Project[] {
    return this.data.projects.map((p) => this.toClient(p))
  }

  /** 全局服务器库（脱敏：只回传是否已保存密码/口令） */
  listServers(): ServerConfig[] {
    return this.data.servers.map((server) => this.toClientServer(server))
  }

  getServersRaw(): ServerConfig[] {
    return this.data.servers
  }

  /** 环境引用到的服务器（去重后按服务器库顺序返回） */
  getServersForProject(project: Project): ServerConfig[] {
    const ids = new Set(
      project.environments.map((environment) => environment.serverId).filter(Boolean)
    )
    return this.data.servers.filter((server) => ids.has(server.id))
  }

  async saveServer(input: ServerConfig): Promise<ServerConfig> {
    const index = this.data.servers.findIndex((server) => server.id === input.id)
    const existing = index >= 0 ? this.data.servers[index] : undefined
    this.storeServerSecret(input)
    const server = normalizeServer({ ...(existing || {}), ...input })
    if (index >= 0) this.data.servers[index] = server
    else this.data.servers.push(server)
    await this.persist()
    return this.toClientServer(server)
  }

  /** 批量写入服务器（导入 / 团队配置拉取），密码字段会被加密保存 */
  async addServers(servers: ServerConfig[]): Promise<void> {
    for (const input of servers) {
      this.storeServerSecret(input)
      const index = this.data.servers.findIndex((server) => server.id === input.id)
      const server = normalizeServer(input)
      if (index >= 0) this.data.servers[index] = server
      else this.data.servers.push(server)
    }
    await this.persist()
  }

  /**
   * 删除全局服务器：同时清理所有项目环境对它的引用、团队配置仓库的关联以及本机密钥。
   * 项目本身不受影响，只是引用它的环境会变成「未选择服务器」。
   */
  async deleteServer(serverId: string): Promise<void> {
    this.data.servers = this.data.servers.filter((server) => server.id !== serverId)
    delete this.data.secrets[serverId]
    for (const project of this.data.projects) {
      for (const environment of project.environments) {
        if (environment.serverId === serverId) environment.serverId = ''
      }
    }
    if (this.data.teamRepo?.linkTargetId === serverId) {
      this.data.teamRepo = { ...this.data.teamRepo, linkTargetId: undefined }
    }
    await this.persist()
  }

  private storeServerSecret(server: ServerConfig): void {
    if (!server.password && !server.passphrase) return
    const secret = { ...(this.data.secrets[server.id] || {}) }
    if (server.password) secret.password = encryptSecret(server.password)
    if (server.passphrase) secret.passphrase = encryptSecret(server.passphrase)
    this.data.secrets[server.id] = secret
  }

  getProjectRaw(id: string): Project | undefined {
    return this.data.projects.find((p) => p.id === id)
  }

  getProjectsRaw(): Project[] {
    return this.data.projects
  }

  getGitStates(projectId: string): Record<string, string> {
    return this.data.gitStates[projectId] ?? {}
  }

  async setGitStates(projectId: string, states: Record<string, string>): Promise<void> {
    if (Object.keys(states).length === 0) delete this.data.gitStates[projectId]
    else this.data.gitStates[projectId] = { ...states }
    await this.persist()
  }

  getGitTriggerMode(projectId: string): string | undefined {
    return this.data.gitTriggerModes[projectId]
  }

  async setGitTriggerMode(projectId: string, mode: string): Promise<void> {
    this.data.gitTriggerModes[projectId] = mode
    await this.persist()
  }

  getTeamRepo(): TeamRepoConfig | null {
    if (!this.data.teamRepo) return null
    return {
      ...this.data.teamRepo,
      password: undefined,
      passphrase: undefined,
      hasPassword: Boolean(this.data.teamRepoSecret?.password),
      hasPassphrase: Boolean(this.data.teamRepoSecret?.passphrase)
    }
  }

  getTeamRepoSecret(): TargetSecret {
    const stored = this.data.teamRepoSecret
    if (!stored) return {}
    return {
      password: stored.password ? decryptSecret(stored.password) : undefined,
      passphrase: stored.passphrase ? decryptSecret(stored.passphrase) : undefined
    }
  }

  async saveTeamRepo(input: TeamRepoConfig): Promise<TeamRepoConfig> {
    const secret: TargetSecret = { ...(this.data.teamRepoSecret || {}) }
    if (input.password) secret.password = encryptSecret(input.password)
    if (input.passphrase) secret.passphrase = encryptSecret(input.passphrase)
    this.data.teamRepoSecret = secret
    this.data.teamRepo = {
      linkTargetId: input.linkTargetId,
      host: input.linkTargetId ? '' : input.host,
      port: input.port,
      username: input.username,
      authType: input.authType,
      privateKeyPath: input.linkTargetId ? undefined : input.privateKeyPath,
      baseDir: input.baseDir
    }
    await this.persist()
    return this.getTeamRepo() as TeamRepoConfig
  }

  getNotifyConfig(): NotifyConfig {
    return normalizeNotifyConfig(this.data.notify ?? {})
  }

  async saveNotifyConfig(input: NotifyConfig): Promise<NotifyConfig> {
    this.data.notify = normalizeNotifyConfig(input)
    await this.persist()
    return this.getNotifyConfig()
  }

  /** 本机稳定标识（首次加载时生成并持久化） */
  getMachineId(): string {
    if (!this.data.machineId) this.data.machineId = uid()
    return this.data.machineId
  }

  getQueueListener(): QueueListenerConfig {
    return normalizeQueueListenerConfig(this.data.queueListener ?? {})
  }

  async saveQueueListener(input: QueueListenerConfig): Promise<QueueListenerConfig> {
    this.data.queueListener = normalizeQueueListenerConfig(input)
    await this.persist()
    return this.getQueueListener()
  }

  /** 本机任务记录（本地发送的发布任务），按发起时间倒序 */
  getLocalTasks(): PublishTask[] {
    return [...(this.data.localTasks ?? [])]
  }

  async saveLocalTask(task: PublishTask): Promise<void> {
    const list = (this.data.localTasks ?? []).filter((item) => item.id !== task.id)
    list.unshift(task)
    list.sort((a, b) => (b.requestedAt || '').localeCompare(a.requestedAt || ''))
    this.data.localTasks = list.slice(0, 200)
    await this.persist()
  }

  getServer(serverId: string): ServerConfig | undefined {
    if (!serverId) return undefined
    return this.data.servers.find((server) => server.id === serverId)
  }

  getEnvironment(projectId: string, environmentId: string): EnvironmentConfig | undefined {
    return this.getProjectRaw(projectId)?.environments.find((e) => e.id === environmentId)
  }

  async saveProject(input: Project): Promise<Project> {
    const now = nowIso()
    const index = this.data.projects.findIndex((p) => p.id === input.id)
    const createdAt = index >= 0 ? this.data.projects[index].createdAt : input.createdAt || now

    // 服务器连接独立存储在全局服务器库，项目只保存环境对它的引用（serverId）
    const project: Project = {
      ...normalizeProject(input),
      createdAt,
      updatedAt: now,
      environments: input.environments.map((env) => normalizeEnvironment(env))
    }

    if (index >= 0) this.data.projects[index] = project
    else this.data.projects.push(project)

    await this.persist()
    return this.toClient(project)
  }

  async deleteProject(id: string): Promise<void> {
    this.data.projects = this.data.projects.filter((p) => p.id !== id)
    delete this.data.flows[id]
    for (const key of Object.keys(this.data.manifests)) {
      if (key.startsWith(`${id}:`)) delete this.data.manifests[key]
    }
    for (const key of Object.keys(this.data.history)) {
      if (key.startsWith(`${id}:`)) delete this.data.history[key]
    }
    await this.persist()
  }

  getSecret(targetId: string): TargetSecret {
    const stored = this.data.secrets[targetId]
    if (!stored) return {}
    return {
      password: stored.password ? decryptSecret(stored.password) : undefined,
      passphrase: stored.passphrase ? decryptSecret(stored.passphrase) : undefined
    }
  }

  getManifest(projectId: string, targetId: string): Manifest | null {
    return this.data.manifests[manifestKey(projectId, targetId)] ?? null
  }

  async setManifest(projectId: string, targetId: string, manifest: Manifest): Promise<void> {
    this.data.manifests[manifestKey(projectId, targetId)] = manifest
    await this.persist()
  }

  getHistory(projectId: string, targetId: string): ReleaseRecord[] {
    return this.data.history[manifestKey(projectId, targetId)] ?? []
  }

  async addHistory(projectId: string, targetId: string, record: ReleaseRecord): Promise<void> {
    const key = manifestKey(projectId, targetId)
    const list = (this.data.history[key] || []).filter((r) => r.name !== record.name)
    list.unshift(record)
    this.data.history[key] = list.slice(0, 100)
    await this.persist()
  }

  listFlows(projectId: string): FlowRecord[] {
    return this.data.flows[projectId] ?? []
  }

  async addFlow(projectId: string, record: FlowRecord): Promise<void> {
    const list = this.data.flows[projectId] ?? []
    list.unshift(record)
    this.data.flows[projectId] = list.slice(0, 200)
    await this.persist()
  }

  async clearFlows(projectId: string): Promise<void> {
    delete this.data.flows[projectId]
    await this.persist()
  }
}

export const configStore = new ConfigStore()
