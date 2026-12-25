export type ProjectType = 'vue' | 'static'
export type TransferMethod = 'sftp' | 'rsync'
export type FailPolicy = 'stop' | 'continue' | 'rollback'
export type AuthType = 'key' | 'password'

/**
 * 构建方式：
 * - source：执行构建命令，再发布产物目录
 * - artifact：不执行任何构建命令，直接把已有成品目录作为发布内容
 */
export type BuildMode = 'source' | 'artifact'

export type LogLevel = 'INFO' | 'OK' | 'WARN' | 'ERROR' | 'CMD'

export interface LogEntry {
  id: number
  ts: string
  level: LogLevel
  msg: string
  targetId?: string
  /** 产生该日志的项目：多项目并行时用于分流到各自的面板 */
  projectId?: string
}

export interface TargetHooks {
  pre: string
  post: string
  rollback: string
}

export interface TargetBuildConfig {
  /** 留空继承项目构建命令 */
  buildCommand: string
  /** 留空继承项目产物目录 */
  distDir: string
  /** 构建期环境变量，每行 KEY=VALUE */
  envVars: string
}

/** 服务器连接配置（项目下共享的服务器池） */
export interface ServerConfig {
  id: string
  name: string
  host: string
  port: number
  username: string
  authType: AuthType
  privateKeyPath?: string
  /** 仅提交时写入，落盘前加密，读取时永远不下发 */
  password?: string
  passphrase?: string
  hasPassword?: boolean
  hasPassphrase?: boolean
}

/** 环境部署配置（测试环境 / 生产环境） */
export interface EnvironmentConfig {
  id: string
  name: string
  /** 引用 ServerConfig.id */
  serverId: string
  rootDir: string
  uploadDir: string
  releasesDir: string
  currentLink: string
  keepVersions: number
  hooks: TargetHooks
  /** 环境级构建覆盖（留空继承项目） */
  build: TargetBuildConfig
  /** 自动发布监听分支；留空时使用项目全局分支 */
  gitBranch: string
  /** 是否参与 Git 自动发布 */
  autoDeploy: boolean
  /** 根目录不存在时，发布前自动创建（要求上级目录可写） */
  autoCreateRoot: boolean
  /** 在根目录下使用子目录（根目录作为公共父目录使用） */
  projectSubDir: boolean
  /** 子目录名；留空时回退为项目名 */
  projectSubDirName: string
}

/** 运行时合并后的部署目标（服务器连接 + 环境部署配置） */
export interface Target extends ServerConfig {
  rootDir: string
  uploadDir: string
  releasesDir: string
  currentLink: string
  keepVersions: number
  hooks: TargetHooks
  build: TargetBuildConfig
  gitBranch: string
  autoDeploy: boolean
  autoCreateRoot: boolean
}

export interface ValidationConfig {
  enabled: boolean
  entryFile: string
  minMB: number
  maxMB: number
}

export interface BuildConfig {
  mode: BuildMode
  buildCommand: string
  distDir: string
  package: boolean
  archiveName: string
  transfer: TransferMethod
  stagingDir: string
  /** 构建前把项目 package.json 的 version 按 patch +1（改动保留，不自动提交） */
  autoVersion: boolean
}

export interface StrategyConfig {
  failPolicy: FailPolicy
  concurrency: number
  timeoutSec: number
  retries: number
}

export type GitTriggerMode = 'own' | 'any'

export interface GitWatchConfig {
  enabled: boolean
  /** 触发来源：own = 只响应本机推送；any = 任意人推送（依赖定时 fetch） */
  triggerMode: GitTriggerMode
  /** 以逗号/空格分隔的分支名，默认 main, master */
  branches: string
  /** 远程名，默认 origin */
  remote: string
  /** 检查间隔（秒） */
  intervalSec: number
  /** 是否定期 git fetch 以感知他人推送 */
  fetchRemote: boolean
  /** fetch 间隔（秒） */
  fetchIntervalSec: number
  /** 使用独立 worktree 构建，不影响当前分支与工作区 */
  isolatedWorkspace: boolean
  /** 锁文件变化时自动安装依赖 */
  installDeps: boolean
  /** 保留部署工作区以复用依赖 */
  keepWorkspace: boolean
  /** 构建前从主工作区复制的路径（逗号/换行分隔，如 .env） */
  copyPaths: string
}

export interface JobSource {
  mode: 'local' | 'worktree'
  /**
   * worktree 模式：目标提交。
   * 自动发布时传入触发提交；手动远程构建可省略，由主进程按 branch 解析远程分支最新提交。
   */
  commit?: string
  /** worktree 模式：目标远程分支名 */
  branch?: string
}

export interface Project {
  id: string
  name: string
  type: ProjectType
  localPath: string
  validation: ValidationConfig
  build: BuildConfig
  strategy: StrategyConfig
  gitWatch: GitWatchConfig
  /**
   * 环境（测试 / 生产），每个环境通过 serverId 引用全局服务器库中的连接；
   * 服务器本身不再保存在项目内，配置一次即可被多个项目复用。
   */
  environments: EnvironmentConfig[]
  /** 团队配置仓库中的稳定标识（共享文件名 slug），用于跨机器匹配发布任务 */
  teamKey?: string
  createdAt: string
  updatedAt: string
}

export type JobKind = 'preflight' | 'build' | 'deploy' | 'deploy-only' | 'rollback'
export type JobStatus = 'idle' | 'running' | 'success' | 'failed' | 'canceled'
/** 任务触发方式：界面手动发起、Git 自动发布触发，或发布任务队列领取触发 */
export type JobTrigger = 'manual' | 'auto' | 'queue'

/** 用于溯源的 Git 信息：本次发布构建的是哪条分支、哪个提交 */
export interface GitRefInfo {
  branch?: string
  /** 完整 commit SHA */
  commit?: string
  /** 提交信息第一行 */
  subject?: string
  author?: string
  /** 构建时工作区是否包含未提交改动 */
  dirty?: boolean
}

/** 单个目标（环境 / 服务器）在本次任务中的独立进度 */
export type TargetProgressStatus = 'waiting' | 'running' | 'success' | 'failed' | 'canceled'

export interface TargetProgress {
  /** 0-100 */
  percent: number
  text: string
  status: TargetProgressStatus
}

export interface TargetProgressPayload extends TargetProgress {
  /** 环境 ID */
  targetId: string
  projectId?: string
  jobId?: string
}

export interface JobState {
  kind: JobKind | null
  status: JobStatus
  stage: string
  percent: number
  text: string
  /** 各目标（环境）的独立进度，key 为环境 ID */
  targets?: Record<string, TargetProgress>
  /** 任务所属项目：不同项目的任务相互独立，可并行执行 */
  projectId?: string
  jobId?: string
  /** 触发方式（手动 / 自动） */
  trigger?: JobTrigger
  /** 本次构建对应的分支 / 提交，用于溯源 */
  gitRef?: GitRefInfo
}

export interface JobStartPayload {
  kind: JobKind
  projectId: string
  /** 参与本次任务的环境 ID */
  environmentIds: string[]
  releaseName?: string
  /** 触发方式：省略视为手动 */
  trigger?: JobTrigger
  /** 已知的分支 / 提交（自动发布传入）；省略时由主进程读取本地工作区 */
  gitRef?: GitRefInfo
  /** 构建来源：默认使用用户本地工作区；worktree 表示从独立部署工作区构建 */
  source?: JobSource
  /** 仅发布模式必须指定：要发布的产物快照 */
  snapshotId?: string
}

export interface ManifestEntry {
  size: number
  hash: string
}

export type Manifest = Record<string, ManifestEntry>

export interface FileChange {
  path: string
  status: 'added' | 'modified' | 'deleted'
  size?: number
}

export interface DiffResult {
  added: number
  modified: number
  deleted: number
  files: FileChange[]
}

export interface DiffPayload {
  targetId?: string
  diff: DiffResult
  projectId?: string
}

export interface ReleaseInfo {
  name: string
  current: boolean
  mtime?: string
  operator?: string
  rollbackable: boolean
}

export interface ReleaseRecord {
  name: string
  operator: string
  createdAt: string
  /** 本次发布使用的产物快照 */
  snapshotId?: string
  commit?: string
}

/** 产物快照的元信息：记录这份产物由什么配置、为哪些环境构建 */
export interface SnapshotMeta {
  id: string
  projectId: string
  projectName: string
  createdAt: string
  branch?: string
  commit?: string
  buildCommand: string
  distDir: string
  /** 构建配置签名（命令 + 产物目录 + 环境变量） */
  profileKey: string
  /** profileKey 的短指纹，用于和目标环境当前配置比对 */
  profileFingerprint: string
  environmentIds: string[]
  environmentNames: string[]
  fileCount: number
  totalBytes: number
  /** 文件清单根哈希，用于追溯与校验 */
  manifestHash: string
  source: 'local' | 'worktree'
}

export interface ArtifactSnapshot extends SnapshotMeta {
  /** 快照文件是否还在磁盘上 */
  available: boolean
}

/** 一次构建 / 发布 / 回滚的流水记录 */
export interface FlowRecord {
  id: string
  projectId: string
  kind: JobKind
  status: JobStatus
  startedAt: string
  finishedAt?: string
  message?: string
  environmentIds: string[]
  snapshotId?: string
  /** 本次任务产生的日志条数，详情请查看当日志 */
  logCount: number
  /** 触发方式：旧记录没有该字段，界面按未知处理 */
  trigger?: JobTrigger
  /** 本次发布构建的分支 / 提交，用于溯源；旧记录没有该字段 */
  gitRef?: GitRefInfo
}

export interface EncryptedPayload {
  alg: string
  kdf: string
  salt: string
  iv: string
  tag: string
  data: string
}

export interface ProjectExportOptions {
  includeSecrets: boolean
  passphrase?: string
}

export interface ExportProjectResult {
  saved: boolean
  canceled?: boolean
  path?: string
  message?: string
  includedSecrets?: boolean
}

export interface SelectImportResult {
  canceled: boolean
  fileName?: string
  needsPassphrase?: boolean
  projectName?: string
  error?: string
}

export interface ImportProjectResult {
  ok: boolean
  project?: Project
  warnings?: string[]
  needsPassphrase?: boolean
  message?: string
}

export interface ProjectExportFile {
  format: 'deploye-project'
  version: number
  exportedAt: string
  project: Project
  /** 项目环境引用到的全局服务器（不含凭据），导入时重新生成本机 ID */
  servers?: ServerConfig[]
  secrets?: EncryptedPayload
}

export interface TeamRepoConfig {
  /** 复用某个已配置目标服务器的连接（推荐），设置后忽略下面的自定义连接字段 */
  linkTargetId?: string
  host: string
  port: number
  username: string
  authType: AuthType
  privateKeyPath?: string
  /** 仓库目录，相对于服务器用户主目录或绝对路径，默认 ~/.deploye-config */
  baseDir: string
  /** 以下字段只在本机使用，保存时加密，永远不会随项目配置共享 */
  password?: string
  passphrase?: string
  hasPassword?: boolean
  hasPassphrase?: boolean
}

export interface TeamProjectInfo {
  fileName: string
  name: string
  publisher?: string
  publishedAt?: string
  targets?: number
}

export interface TeamRepoTestResult {
  ok: boolean
  message: string
}

export interface TeamRepoListResult {
  ok: boolean
  message?: string
  projects: TeamProjectInfo[]
  /** 实际解析到的仓库目录，便于排查“看不到项目” */
  dir?: string
}

export interface TeamOperationResult {
  ok: boolean
  message?: string
  project?: Project
  warnings?: string[]
}

/** 批量同步（发布 / 获取）中单个项目的处理结果 */
export interface TeamBatchItemResult {
  /** 发布时为 projectId，获取时为 fileName */
  key: string
  name: string
  ok: boolean
  message: string
  project?: Project
  warnings?: string[]
}

export interface TeamBatchResult {
  ok: boolean
  message: string
  items: TeamBatchItemResult[]
}

export interface GitBranchStatus {
  branch: string
  sha?: string
  checkedAt?: string
}

export interface GitWatchStatus {
  projectId: string
  enabled: boolean
  lastChecked?: string
  branches: GitBranchStatus[]
  error?: string
}

/** Git 仓库检测的单项结果 */
export interface GitProbeItem {
  label: string
  ok: boolean
  /** 正常时的补充信息，或失败时的具体原因 */
  detail?: string
}

/** Git 仓库检测结果：自动发布依赖的本地环境是否就绪 */
export interface GitProbeResult {
  ok: boolean
  summary: string
  items: GitProbeItem[]
  checkedAt: string
}

/** 提交信息展示所用的来源：本地分支 / 远程跟踪分支 */
export type GitRefSource = 'local' | 'remote'

/** 单条 Git 提交（环境提交历史、合并预览共用） */
export interface GitCommitItem {
  sha: string
  shortSha: string
  author: string
  /** 提交时间（ISO） */
  date: string
  subject: string
  /** 是否已在本地环境分支中（仅环境历史在本地/远程都存在时填充） */
  inLocal?: boolean
  /** 是否已在远程跟踪分支中（仅环境历史在本地/远程都存在时填充） */
  inRemote?: boolean
}

/** 某个环境对应分支的仓库状态 */
export interface EnvironmentGitStatus {
  ok: boolean
  projectId: string
  environmentId: string
  /** 未就绪 / 出错时的原因（ok=false 时展示） */
  message?: string
  /** 环境分支名 */
  branch?: string
  /** 分支是否来自环境配置；false 表示回退到当前分支 / 项目全局分支 */
  branchConfigured?: boolean
  /** 展示所用的 ref（本地分支名或 origin/xxx） */
  displayRef?: string
  source?: GitRefSource
  /** 该分支是否正在用户工作区检出 */
  checkedOut?: boolean
  /** 本地分支相对远程的领先 / 落后提交数 */
  ahead?: number
  behind?: number
  /** 当前工作区是否有未提交改动（仅 checkedOut 时读取） */
  dirty?: boolean
  localSha?: string
  remoteSha?: string
  commits: GitCommitItem[]
  checkedAt: string
}

export interface GitPullResult {
  ok: boolean
  message: string
  status?: EnvironmentGitStatus
}

/** 合并弹窗里的分支选项 */
export interface GitBranchOption {
  name: string
  source: GitRefSource
  sha: string
  /** 是否为当前工作区检出的分支 */
  current?: boolean
}

/** 合并预览：目标分支尚未包含的源分支提交 */
export interface GitMergePreview {
  ok: boolean
  message?: string
  source: string
  target: string
  sourceRef?: string
  targetRef?: string
  sourceSha?: string
  targetSha?: string
  /** 目标分支已包含源分支全部提交，无需合并 */
  upToDate: boolean
  commits: GitCommitItem[]
}

export interface GitMergePayload {
  projectId: string
  /** 用于合并后刷新面板的环境 */
  environmentId?: string
  source: string
  target: string
  /** 合并后推送到远程目标分支 */
  push: boolean
  /** 合并后自动发布到该环境（使用合并提交构建） */
  deployEnvironmentId?: string
}

export interface GitMergeResult {
  ok: boolean
  message: string
  /** 目标已包含源分支全部提交，未执行合并 */
  upToDate?: boolean
  mergeCommit?: string
  /** 合并冲突的文件列表（有值时 ok=false） */
  conflicts?: string[]
  pushed?: boolean
  /** 合并后触发的发布任务是否成功启动 */
  deployStarted?: boolean
  preview?: GitMergePreview
}

/** 拣选指定提交到本地环境分支（cherry-pick），不整分支拉取 */
export interface GitCherryPickResult {
  ok: boolean
  message: string
  /** 实际生成的新提交 SHA */
  applied?: string[]
  /** 冲突文件（有值时 ok=false，已自动中止） */
  conflicts?: string[]
}

export interface WorkspaceStatus {
  path: string
  exists: boolean
  head?: string
}

export interface CleanWorkspaceResult {
  ok: boolean
  message: string
}

export interface TargetTestResult {
  ok: boolean
  message: string
}

export interface StartJobResult {
  started: boolean
  message?: string
}

export interface ExportLogsResult {
  saved: boolean
  path?: string
}

/** 钉钉群机器人通知配置（本机全局，不随项目同步） */
export interface NotifyConfig {
  /** 是否在任务成功 / 失败后发送通知 */
  enabled: boolean
  /** 钉钉自定义机器人 Webhook 地址 */
  webhook: string
  /** 加签密钥（SEC 开头）；留空表示机器人未启用加签 */
  secret: string
}

export interface NotifyTestResult {
  ok: boolean
  message: string
}

export type UpdateStatus =
  | 'idle'
  | 'unavailable'
  | 'checking'
  | 'up-to-date'
  | 'downloading'
  | 'downloaded'
  | 'error'

export interface UpdateState {
  status: UpdateStatus
  currentVersion: string
  /** 新版本号（发现更新后才有） */
  version?: string
  /** 下载进度 0-100 */
  percent?: number
  message?: string
  /** 是否支持自动更新（打包安装后为 true，开发模式为 false） */
  enabled: boolean
}

export interface ProgressPayload {
  percent: number
  text: string
  projectId?: string
}

export interface StagePayload {
  stage: string
  label: string
  projectId?: string
}

export interface JobDonePayload {
  status: JobStatus
  message?: string
  projectId?: string
}

/* -------------------------------------------------------------------------- */
/* 发布任务（分布式任务清单）                                                   */
/* -------------------------------------------------------------------------- */

/** 任务状态：发布（待领取）→ 执行中 → 完成 / 失败 */
export type PublishTaskStatus = 'published' | 'running' | 'success' | 'failed'

export interface PublishTaskTarget {
  environmentName: string
  /** resolveDeployRoot 后的部署根目录绝对路径 */
  rootDir: string
  serverHost?: string
  serverUser?: string
}

/** 任务由谁、以何种方式发送 */
export interface PublishTaskSender {
  operator: string
  hostname: string
  machineId?: string
  /**
   * 发送方式（指示领取任务的客户端如何构建发布）：
   * local = 本地发送（领取方在本机工作区本地构建并发布）；
   * remote = 远程发送（领取方在独立工作区按远程分支提交远程构建并发布）
   */
  sendMode: 'local' | 'remote'
}

/** 接收范围：公开发，或指定某个已登记的客户端 */
export interface PublishTaskAssignee {
  type: 'public' | 'specific'
  agentId?: string
  operator?: string
  hostname?: string
}

export interface PublishTaskRunner {
  agentId?: string
  operator: string
  hostname: string
  claimedAt: string
  /** 执行期间定时刷新，用于失联判断 */
  lastHeartbeatAt?: string
}

export interface PublishTaskResult {
  releaseName?: string
  commit?: string
  message?: string
  skipped?: string[]
}

/** 手动调整任务状态的记录（防止卡死任务无法结束） */
export interface PublishTaskManualAdjust {
  by: string
  at: string
  from: PublishTaskStatus
}

export interface PublishTask {
  version: 1
  id: string
  projectKey: string
  projectName: string
  branch: string
  commit?: string
  targets: PublishTaskTarget[]
  status: PublishTaskStatus
  sender: PublishTaskSender
  /** 任务保存在哪个服务器（配置仓库所在服务器 + 目录） */
  storedOn: {
    configServer: string
    host: string
    repoDir: string
  }
  assignee: PublishTaskAssignee
  requestedAt: string
  updatedAt: string
  note?: string
  runner?: PublishTaskRunner
  finishedAt?: string
  result?: PublishTaskResult
  /** 最近一次手动调整状态的记录 */
  manualAdjust?: PublishTaskManualAdjust
}

/** 手动调整任务状态的结果 */
export interface PublishTaskStatusUpdateResult {
  ok: boolean
  message: string
}

/** 已开启「任务领取」的客户端登记 */
export interface QueueAgent {
  agentId: string
  operator: string
  hostname: string
  machineId?: string
  pollIntervalSec: number
  lastSeenAt: string
  version?: string
  projectKeys?: string[]
}

export interface TaskListFile {
  version: 1
  updatedAt: string
  tasks: PublishTask[]
}

export interface AgentsFile {
  version: 1
  updatedAt: string
  agents: QueueAgent[]
}

export interface QueueListenerConfig {
  enabled: boolean
  /** 拉取间隔（秒） */
  intervalSec: number
}

export interface PublishTaskEnqueuePayload {
  projectId: string
  environmentIds: string[]
  /** 留空时按项目配置推导（所选环境 gitBranch → 项目 gitWatch.branches → 本机当前分支） */
  branch?: string
  commit?: string
  note?: string
  sendMode: 'local' | 'remote'
  assigneeType: 'public' | 'specific'
  /** 指定客户端时必填：agents.json 中的 agentId */
  assigneeAgentId?: string
}

export interface PublishTaskEnqueueResult {
  ok: boolean
  message: string
  task?: PublishTask
}

/** 本机对某条任务的执行匹配结果 */
export interface LocalTaskMatch {
  ok: boolean
  reason?: string
  projectId?: string
  projectName?: string
  environmentIds?: string[]
  details: Array<{ environmentName: string; ok: boolean; reason?: string }>
}

export interface PublishQueueSnapshot {
  ok: boolean
  message?: string
  /** 服务器任务清单（远程发送） */
  tasks: PublishTask[]
  /** 服务器已登记的领取客户端 */
  agents: QueueAgent[]
  /** 本机信息 */
  local: {
    machineId: string
    agentId: string
    operator: string
    hostname: string
    listener: QueueListenerConfig
  }
  /** 本机任务记录（本地发送） */
  localTasks: PublishTask[]
}

export interface DeployeApi {
  listProjects(): Promise<Project[]>
  saveProject(project: Project): Promise<Project>
  deleteProject(id: string): Promise<void>
  /** 全局服务器库：所有项目共用 */
  listServers(): Promise<ServerConfig[]>
  saveServer(server: ServerConfig): Promise<ServerConfig>
  deleteServer(id: string): Promise<void>
  exportProject(projectId: string, options: ProjectExportOptions): Promise<ExportProjectResult>
  selectImportFile(): Promise<SelectImportResult>
  importProject(passphrase?: string): Promise<ImportProjectResult>
  getTeamRepo(): Promise<TeamRepoConfig | null>
  saveTeamRepo(config: TeamRepoConfig): Promise<TeamRepoConfig>
  testTeamRepo(): Promise<TeamRepoTestResult>
  listTeamProjects(): Promise<TeamRepoListResult>
  publishTeamProject(projectId: string, password: string): Promise<TeamOperationResult>
  fetchTeamProject(fileName: string, password: string): Promise<TeamOperationResult>
  /** 批量发布多个项目配置到团队仓库 */
  publishTeamProjects(projectIds: string[], password: string): Promise<TeamBatchResult>
  /** 批量从团队仓库获取并导入多个项目配置 */
  fetchTeamProjects(fileNames: string[], password: string): Promise<TeamBatchResult>
  /** 发布任务（分布式任务清单）：读取任务清单 / 在线执行端 / 本机任务 */
  getQueueState(): Promise<PublishQueueSnapshot>
  /** 保存「开启任务领取」开关与拉取间隔 */
  saveQueueListener(config: QueueListenerConfig): Promise<QueueListenerConfig>
  /** 创建发布任务（本地发送或远程发送） */
  enqueuePublishTask(payload: PublishTaskEnqueuePayload): Promise<PublishTaskEnqueueResult>
  /** 计算当前客户端对某条任务的本地可执行性（不落盘） */
  previewTaskLocal(taskId: string): Promise<LocalTaskMatch>
  /** 手动调整任务状态（发布重新排队 / 完成 / 失败），用于解除卡死任务 */
  updatePublishTaskStatus(
    taskId: string,
    status: PublishTaskStatus
  ): Promise<PublishTaskStatusUpdateResult>
  onQueueChanged(cb: () => void): number
  pickDirectory(): Promise<string | null>
  pickKeyFile(): Promise<string | null>
  testServer(serverId: string): Promise<TargetTestResult>
  /** 测试尚未保存的服务器配置（表单里的「测试连接」） */
  testServerDraft(server: ServerConfig): Promise<TargetTestResult>
  listEnvironmentReleases(projectId: string, environmentId: string): Promise<ReleaseInfo[]>
  listSnapshots(projectId: string): Promise<ArtifactSnapshot[]>
  deleteSnapshot(projectId: string, snapshotId: string): Promise<{ ok: boolean; message?: string }>
  listFlows(projectId: string): Promise<FlowRecord[]>
  clearFlows(projectId: string): Promise<void>
  /** 钉钉群机器人通知：全局配置，发布成功 / 失败时推送 */
  getNotifyConfig(): Promise<NotifyConfig>
  saveNotifyConfig(config: NotifyConfig): Promise<NotifyConfig>
  /** 发送一条测试消息；传入未保存的表单配置便于先测后存 */
  testNotify(config?: NotifyConfig): Promise<NotifyTestResult>
  getUpdateState(): Promise<UpdateState>
  checkForUpdates(): Promise<UpdateState>
  installUpdate(): Promise<void>
  onUpdateState(cb: (state: UpdateState) => void): number
  getOperator(projectId: string): Promise<string>
  getGitStatus(projectId: string): Promise<GitWatchStatus>
  checkGitNow(projectId: string): Promise<GitWatchStatus>
  getWorkspaceStatus(projectId: string): Promise<WorkspaceStatus>
  cleanWorkspace(projectId: string): Promise<CleanWorkspaceResult>
  /** 检测自动发布依赖的本地环境（目录 / git / 仓库 / 远程 / 监听分支 / 推送记录） */
  checkGitRepo(projectId: string): Promise<GitProbeResult>
  /** 读取环境对应分支的状态与最近提交 */
  getEnvironmentGitStatus(
    projectId: string,
    environmentId: string,
    limit?: number
  ): Promise<EnvironmentGitStatus>
  /** 拉取环境分支；all=true 时只 fetch 所有远程分支 */
  pullEnvironment(projectId: string, environmentId: string, all: boolean): Promise<GitPullResult>
  /** 列出可用分支（本地优先，远程补充） */
  listGitBranches(projectId: string): Promise<GitBranchOption[]>
  /** 只列出远程跟踪分支（远程构建选择分支，不按同名本地分支去重） */
  listRemoteBranches(projectId: string): Promise<GitBranchOption[]>
  /** 预览从 source 合并到 target 的提交清单；preferRemote 表示以远程跟踪分支为基准 */
  previewGitMerge(
    projectId: string,
    source: string,
    target: string,
    preferRemote?: boolean
  ): Promise<GitMergePreview>
  /** 执行合并（临时工作区，可选推送 / 合并后自动发布） */
  mergeGitBranch(payload: GitMergePayload): Promise<GitMergeResult>
  /** 只把选中的提交拣选（cherry-pick）到环境本地分支，不整分支拉取 */
  cherryPickCommits(
    projectId: string,
    environmentId: string,
    shas: string[]
  ): Promise<GitCherryPickResult>
  startJob(payload: JobStartPayload): Promise<StartJobResult>
  cancelJob(projectId?: string): Promise<void>
  getJobState(projectId?: string): Promise<JobState>
  /** 当前有任务在运行的项目 ID（用于提示其他项目的并行任务） */
  getRunningProjects(): Promise<string[]>
  exportLogs(content: string): Promise<ExportLogsResult>
  onLog(cb: (entry: LogEntry) => void): number
  onProgress(cb: (payload: ProgressPayload) => void): number
  /** 每个目标（环境）的独立进度 */
  onTargetProgress(cb: (payload: TargetProgressPayload) => void): number
  onStage(cb: (payload: StagePayload) => void): number
  onState(cb: (state: JobState) => void): number
  onDiff(cb: (payload: DiffPayload) => void): number
  onDone(cb: (payload: JobDonePayload) => void): number
  off(subscriptionId: number): void
}
