import type {
  EnvironmentConfig,
  NotifyConfig,
  Project,
  QueueListenerConfig,
  ServerConfig
} from './types'

export function uid(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0
    const v = ch === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function createDefaultServer(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    id: uid(),
    name: '新服务器',
    host: '',
    port: 22,
    username: 'root',
    authType: 'key',
    privateKeyPath: '~/.ssh/id_rsa',
    ...overrides
  }
}

export function createDefaultEnvironment(
  name = '新环境',
  overrides: Partial<EnvironmentConfig> = {}
): EnvironmentConfig {
  return {
    id: uid(),
    name,
    serverId: '',
    rootDir: '/var/www/app',
    uploadDir: 'uploads',
    releasesDir: 'releases',
    currentLink: 'current',
    keepVersions: 5,
    hooks: { pre: '', post: '', rollback: '' },
    build: { buildCommand: '', distDir: '', envVars: '' },
    gitBranch: '',
    autoDeploy: true,
    autoCreateRoot: false,
    projectSubDir: false,
    projectSubDirName: '',
    ...overrides
  }
}

export function createDefaultProject(name = '新项目', overrides: Partial<Project> = {}): Project {
  const now = nowIso()
  return {
    id: uid(),
    name,
    type: 'vue',
    localPath: '',
    validation: {
      enabled: true,
      entryFile: 'index.html',
      minMB: 0,
      maxMB: 500
    },
    build: {
      mode: 'source',
      buildCommand: 'npm run build',
      distDir: 'dist',
      package: true,
      archiveName: '{name}-{timestamp}.tar.gz',
      transfer: 'sftp',
      stagingDir: 'tmp/deploy-staging',
      autoVersion: true
    },
    strategy: {
      failPolicy: 'stop',
      concurrency: 2,
      timeoutSec: 300,
      retries: 1
    },
    gitWatch: {
      enabled: false,
      triggerMode: 'own',
      branches: 'main, master',
      remote: 'origin',
      intervalSec: 15,
      fetchRemote: true,
      fetchIntervalSec: 300,
      isolatedWorkspace: true,
      installDeps: true,
      keepWorkspace: true,
      copyPaths: ''
    },
    environments: [createDefaultEnvironment('测试环境'), createDefaultEnvironment('生产环境')],
    createdAt: now,
    updatedAt: now,
    ...overrides
  }
}

export function createDefaultNotifyConfig(): NotifyConfig {
  return { enabled: false, webhook: '', secret: '' }
}

export function normalizeNotifyConfig(input: Partial<NotifyConfig> = {}): NotifyConfig {
  const base = createDefaultNotifyConfig()
  return {
    enabled: input.enabled === true,
    webhook: typeof input.webhook === 'string' ? input.webhook.trim() : base.webhook,
    secret: typeof input.secret === 'string' ? input.secret.trim() : base.secret
  }
}

export function createDefaultQueueListenerConfig(): QueueListenerConfig {
  return { enabled: false, intervalSec: 15 }
}

export function normalizeQueueListenerConfig(
  input: Partial<QueueListenerConfig> = {}
): QueueListenerConfig {
  const base = createDefaultQueueListenerConfig()
  const interval = Number(input.intervalSec)
  return {
    enabled: input.enabled === true,
    intervalSec: Number.isFinite(interval)
      ? Math.min(300, Math.max(3, Math.round(interval)))
      : base.intervalSec
  }
}

type LegacyTarget = Partial<ServerConfig> &
  Partial<EnvironmentConfig> & {
    backupDir?: string
  }

export function normalizeServer(input: Partial<ServerConfig>): ServerConfig {
  const base = createDefaultServer()
  // 旧结构中服务器对象还带有部署字段，保存时丢弃，避免残留
  const {
    rootDir: _rootDir,
    uploadDir: _uploadDir,
    releasesDir: _releasesDir,
    currentLink: _currentLink,
    keepVersions: _keepVersions,
    protectPaths: _protectPaths,
    hooks: _hooks,
    build: _build,
    gitBranch: _gitBranch,
    autoDeploy: _autoDeploy,
    backupDir: _backupDir,
    ...rest
  } = input as Partial<ServerConfig> & Record<string, unknown>
  return {
    ...base,
    ...(rest as Partial<ServerConfig>),
    id: input.id || base.id,
    name: input.name || base.name,
    host: input.host || '',
    port: Number(input.port) || 22,
    username: input.username || base.username,
    authType: input.authType === 'password' ? 'password' : 'key',
    privateKeyPath: input.privateKeyPath,
    password: undefined,
    passphrase: undefined,
    hasPassword: undefined,
    hasPassphrase: undefined
  }
}

export function normalizeEnvironment(input: Partial<EnvironmentConfig>): EnvironmentConfig {
  const base = createDefaultEnvironment(input.name || '新环境')
  // 兼容旧配置：保护路径功能已移除，读取时丢弃，避免被原样写回
  const { protectPaths: _legacyProtectPaths, ...rest } = input as Partial<EnvironmentConfig> &
    Record<string, unknown>
  const source = rest as Partial<EnvironmentConfig>
  return {
    ...base,
    ...source,
    id: input.id || base.id,
    name: input.name || base.name,
    serverId: input.serverId || '',
    rootDir: input.rootDir || base.rootDir,
    uploadDir: input.uploadDir || base.uploadDir,
    releasesDir: input.releasesDir || base.releasesDir,
    currentLink: input.currentLink || base.currentLink,
    keepVersions: Number(input.keepVersions) || base.keepVersions,
    hooks: { ...base.hooks, ...(input.hooks || {}) },
    build: { ...base.build, ...(input.build || {}) },
    gitBranch: input.gitBranch || '',
    autoDeploy: input.autoDeploy !== false,
    autoCreateRoot: input.autoCreateRoot === true,
    projectSubDir: input.projectSubDir === true,
    projectSubDirName: input.projectSubDirName || ''
  }
}

/**
 * 归一化项目配置。
 * @param serverSink 传入数组时，旧数据中内嵌的服务器（project.targets / 旧 target）会被收集到这里，
 *                   供调用方合并进全局服务器库。
 */
export function normalizeProject(
  input: Partial<Project>,
  serverSink?: ServerConfig[]
): Project {
  const base = createDefaultProject(input.name || '未命名项目')
  // 兼容旧配置：上传包有效期已移除，压缩包改为解压后立即删除
  const buildInput = { ...(input.build || {}) } as Partial<Project['build']> & {
    retentionHours?: number
  }
  delete buildInput.retentionHours
  // 构建方式：仅接受已知值，旧配置默认按源码构建处理
  if (buildInput.mode !== 'artifact' && buildInput.mode !== 'source') {
    buildInput.mode = 'source'
  }
  // 兼容旧配置：操作员不再手工配置，改为运行时读取 git user.name
  const strategyInput = { ...(input.strategy || {}) } as Partial<Project['strategy']> & {
    operator?: string
  }
  delete strategyInput.operator
  // 兼容旧配置：已移除 PHP 类型，统一迁移为静态站点
  const rawType = (input as { type?: string }).type
  let type: Project['type'] = base.type
  if (rawType === 'vue' || rawType === 'static') type = rawType
  else if (rawType === 'php') type = 'static'

  const raw = input as Partial<Project> & { environments?: unknown; targets?: unknown }
  const hasNewSchema = Array.isArray(raw.environments)
  const embeddedServers: ServerConfig[] = []
  let environments: EnvironmentConfig[]

  if (hasNewSchema) {
    // 兼容旧版：服务器曾内嵌在 project.targets 中，收集后交由全局服务器库统一管理
    for (const server of Array.isArray(raw.targets) ? raw.targets : []) {
      embeddedServers.push(normalizeServer(server as Partial<ServerConfig>))
    }
    environments = (raw.environments as Partial<EnvironmentConfig>[]).map((env, index) =>
      normalizeEnvironment({ name: `环境 ${index + 1}`, ...env })
    )
  } else {
    // 旧结构：target = 服务器 + 部署配置，拆分为服务器连接 + 环境
    const legacyTargets = (Array.isArray(raw.targets) ? raw.targets : []) as LegacyTarget[]
    if (legacyTargets.length === 0) {
      environments = base.environments
    } else {
      environments = []
      for (const legacy of legacyTargets) {
        const server = normalizeServer({ ...legacy, id: uid() })
        embeddedServers.push(server)
        environments.push(
          normalizeEnvironment({
            id: legacy.id || uid(),
            name: legacy.name || '环境',
            serverId: server.id,
            rootDir: legacy.rootDir,
            uploadDir: legacy.uploadDir,
            releasesDir: legacy.releasesDir,
            currentLink: legacy.currentLink,
            keepVersions: legacy.keepVersions,
            hooks: legacy.hooks,
            build: legacy.build,
            gitBranch: legacy.gitBranch,
            autoDeploy: legacy.autoDeploy
          })
        )
      }
    }
  }

  if (serverSink && embeddedServers.length > 0) serverSink.push(...embeddedServers)

  // 丢弃旧结构里的 targets，避免被原样写回配置文件
  const { targets: _legacyTargets, ...rest } = input as Partial<Project> & {
    targets?: unknown
  }

  return {
    ...base,
    ...rest,
    type,
    validation: { ...base.validation, ...(input.validation || {}) },
    build: { ...base.build, ...buildInput },
    strategy: { ...base.strategy, ...strategyInput },
    gitWatch: { ...base.gitWatch, ...(input.gitWatch || {}) },
    environments
  }
}
