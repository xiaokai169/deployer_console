import type {
  EncryptedPayload,
  Project,
  ServerConfig,
  TeamBatchItemResult,
  TeamBatchResult,
  TeamOperationResult,
  TeamProjectInfo,
  TeamRepoConfig,
  TeamRepoListResult,
  TeamRepoTestResult
} from '@shared/types'
import { normalizeProject } from '@shared/defaults'
import { pjoin, shq } from '../utils/shell'
import { configStore } from './config-store'
import { resolveOperator } from './operator'
import { buildImportedProject, collectImportWarnings } from './project-import'
import { friendlySshError, SshClient, type SshSecret } from './ssh-client'
import { decryptJson, encryptJson } from './transfer-crypto'

const FILE_FORMAT = 'deploye-team-share'
const DEFAULT_DIR = '.deploye-config'

interface ShareMeta {
  name: string
  /** 稳定标识（= slugify(name)，与共享文件名一致），跨机器匹配发布任务用 */
  key?: string
  publisher?: string
  publishedAt?: string
  targets?: number
}

interface ShareFile {
  format: string
  version: number
  meta: ShareMeta
  payload: EncryptedPayload
}

export interface RepoConnection {
  server: ServerConfig
  secret: SshSecret
  label: string
}

/** 解析仓库连接：优先复用已配置的服务器，其次使用自定义连接 */
export function resolveRepoConnection(config: TeamRepoConfig): RepoConnection {
  if (config.linkTargetId) {
    const server = configStore.getServer(config.linkTargetId)
    if (server) {
      return {
        server,
        secret: configStore.getSecret(server.id),
        label: server.name
      }
    }
    throw new Error('关联的服务器已被删除，请重新选择团队配置仓库连接')
  }

  const server: ServerConfig = {
    id: 'team-repo',
    name: '团队配置仓库',
    host: config.host,
    port: config.port || 22,
    username: config.username,
    authType: config.authType,
    privateKeyPath: config.privateKeyPath
  }
  return { server, secret: configStore.getTeamRepoSecret(), label: '自定义连接' }
}

export function requireRepoConfig(): { config: TeamRepoConfig; connection: RepoConnection } {
  const config = configStore.getTeamRepo()
  if (!config?.linkTargetId && !config?.host) {
    throw new Error('请先配置团队配置仓库连接')
  }
  return { config, connection: resolveRepoConnection(config) }
}

export async function resolveBaseDir(ssh: SshClient, baseDir: string): Promise<string> {
  const raw = (baseDir || DEFAULT_DIR).trim()
  if (raw.startsWith('/')) return raw.replace(/\/+$/, '') || '/'
  const home = (await ssh.exec('printf %s "$HOME"')).stdout.trim()
  if (!home) throw new Error('无法解析服务器用户主目录')
  const rel = raw.replace(/^~[\\/]?/, '')
  return pjoin(home, rel)
}

export function slugify(name: string): string {
  return (
    (name || 'project')
      .replace(/[\\/:*?"<>|\s]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'project'
  )
}

function stripServerCredentials(servers: ServerConfig[]): ServerConfig[] {
  return servers.map((server) => ({
    ...server,
    password: undefined,
    passphrase: undefined,
    hasPassword: undefined,
    hasPassphrase: undefined
  }))
}

export async function testTeamRepo(): Promise<TeamRepoTestResult> {
  let config: TeamRepoConfig
  let connection: RepoConnection
  try {
    const resolved = requireRepoConfig()
    config = resolved.config
    connection = resolved.connection
  } catch (err) {
    return { ok: false, message: (err as Error).message }
  }
  const ssh = new SshClient(connection.server, connection.secret, 20000)
  try {
    await ssh.connect()
    const dir = await resolveBaseDir(ssh, config.baseDir)
    const check = await ssh.exec(`mkdir -p ${shq(dir)} && test -w ${shq(dir)}`, {
      timeoutMs: 15000
    })
    if (check.code !== 0) return { ok: false, message: `已连接，但无法写入仓库目录：${dir}` }
    return { ok: true, message: `连接成功（${connection.label}），仓库目录：${dir}` }
  } catch (err) {
    return { ok: false, message: friendlySshError(err) }
  } finally {
    ssh.close()
  }
}

export async function listTeamProjects(): Promise<TeamRepoListResult> {
  let config: TeamRepoConfig
  let connection: RepoConnection
  try {
    const resolved = requireRepoConfig()
    config = resolved.config
    connection = resolved.connection
  } catch (err) {
    return { ok: false, message: (err as Error).message, projects: [] }
  }
  const ssh = new SshClient(connection.server, connection.secret, 20000)
  let dir: string | undefined
  try {
    await ssh.connect()
    dir = await resolveBaseDir(ssh, config.baseDir)
    const exists = await ssh.exec(`test -d ${shq(dir)}`)
    if (exists.code !== 0) {
      return {
        ok: true,
        projects: [],
        dir,
        message: `仓库目录尚不存在：${dir}（发布配置时会自动创建）`
      }
    }

    const entries = await ssh.listDir(dir)
    const projects: TeamProjectInfo[] = []
    let jsonCount = 0
    let skipped = 0
    for (const entry of entries) {
      if (!entry.isFile || !entry.name.endsWith('.json')) continue
      jsonCount += 1
      try {
        const content = await ssh.readFile(pjoin(dir, entry.name))
        const parsed = JSON.parse(content.toString('utf8')) as ShareFile
        if (parsed?.format !== FILE_FORMAT || !parsed.meta) {
          skipped += 1
          continue
        }
        projects.push({
          fileName: entry.name,
          name: String(parsed.meta.name || entry.name),
          publisher: parsed.meta.publisher ? String(parsed.meta.publisher) : undefined,
          publishedAt: parsed.meta.publishedAt ? String(parsed.meta.publishedAt) : undefined,
          targets: typeof parsed.meta.targets === 'number' ? parsed.meta.targets : undefined
        })
      } catch {
        /* 跳过损坏或无权限的文件 */
        skipped += 1
      }
    }
    projects.sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''))
    let message: string
    if (projects.length > 0) {
      message = `共 ${projects.length} 个项目（仓库目录：${dir}）`
    } else if (skipped > 0) {
      message = `仓库目录 ${dir} 中有 ${jsonCount} 个文件，但全部无法读取或格式不符，请检查文件权限与格式`
    } else {
      message = `仓库目录 ${dir} 中还没有项目配置，请先在「发布配置」页发布当前项目`
    }
    return { ok: true, projects, dir, message }
  } catch (err) {
    return { ok: false, message: friendlySshError(err), projects: [], dir }
  } finally {
    ssh.close()
  }
}

export async function publishTeamProject(
  projectId: string,
  password: string
): Promise<TeamOperationResult> {
  if (!password || password.length < 6) {
    return { ok: false, message: '团队配置密码至少 6 位' }
  }
  const project = configStore.getProjectRaw(projectId)
  if (!project) return { ok: false, message: '项目不存在' }
  let config: TeamRepoConfig
  let connection: RepoConnection
  try {
    const resolved = requireRepoConfig()
    config = resolved.config
    connection = resolved.connection
  } catch (err) {
    return { ok: false, message: (err as Error).message }
  }

  // 项目只带环境对服务器的引用，共享时把实际用到的服务器连接一并打包（不含凭据）
  const shared = normalizeProject(project)
  const servers = stripServerCredentials(configStore.getServersForProject(project))
  const meta: ShareMeta = {
    name: shared.name,
    key: slugify(shared.name),
    publisher: await resolveOperator(project),
    publishedAt: new Date().toISOString(),
    targets: shared.environments.length
  }
  const payload = encryptJson({ project: shared, servers }, password)
  const file = JSON.stringify({ format: FILE_FORMAT, version: 1, meta, payload }, null, 2)
  const fileName = `${slugify(shared.name)}.json`

  const ssh = new SshClient(connection.server, connection.secret, 20000)
  try {
    await ssh.connect()
    const dir = await resolveBaseDir(ssh, config.baseDir)
    await ssh.exec(`mkdir -p ${shq(dir)}`, { timeoutMs: 15000 })
    const remotePath = pjoin(dir, fileName)
    const tmpPath = `${remotePath}.tmp`
    await ssh.writeFile(tmpPath, file)
    const moved = await ssh.exec(`mv -f ${shq(tmpPath)} ${shq(remotePath)}`, { timeoutMs: 15000 })
    if (moved.code !== 0) {
      throw new Error(`写入仓库失败：${moved.stderr.trim() || moved.code}`)
    }
    return { ok: true, message: `已发布到团队配置仓库：${fileName}` }
  } catch (err) {
    return { ok: false, message: friendlySshError(err) }
  } finally {
    ssh.close()
  }
}

export async function fetchTeamProject(
  fileName: string,
  password: string
): Promise<TeamOperationResult> {
  if (!password) return { ok: false, message: '请输入团队配置密码' }
  const safeName = (fileName || '').replace(/[\\/]/g, '')
  if (!safeName.endsWith('.json')) return { ok: false, message: '文件名无效' }

  let config: TeamRepoConfig
  let connection: RepoConnection
  try {
    const resolved = requireRepoConfig()
    config = resolved.config
    connection = resolved.connection
  } catch (err) {
    return { ok: false, message: (err as Error).message }
  }

  const ssh = new SshClient(connection.server, connection.secret, 20000)
  try {
    await ssh.connect()
    const dir = await resolveBaseDir(ssh, config.baseDir)
    const content = await ssh.readFile(pjoin(dir, safeName))
    const parsed = JSON.parse(content.toString('utf8')) as ShareFile
    if (parsed?.format !== FILE_FORMAT || !parsed.payload) {
      return { ok: false, message: '文件格式不正确' }
    }
    let data: { project?: Partial<Project>; servers?: ServerConfig[] }
    try {
      data = decryptJson<{ project?: Partial<Project>; servers?: ServerConfig[] }>(
        parsed.payload,
        password
      )
    } catch {
      return { ok: false, message: '密码错误或文件已损坏' }
    }
    if (!data?.project) return { ok: false, message: '配置内容为空' }

    const { project, servers } = buildImportedProject(data.project, undefined, data.servers)
    project.teamKey = parsed.meta.key || safeName.replace(/\.json$/i, '')
    const warnings = await collectImportWarnings(project, servers)
    await configStore.addServers(servers)
    const saved = await configStore.saveProject(project)
    return { ok: true, project: saved, warnings, message: `已导入项目：${saved.name}` }
  } catch (err) {
    return { ok: false, message: friendlySshError(err) }
  } finally {
    ssh.close()
  }
}

/**
 * 批量发布：只建立一次 SSH 连接，逐个项目写入仓库。
 * 单个项目失败不影响其余项目，结果逐项返回。
 */
export async function publishTeamProjects(
  projectIds: string[],
  password: string
): Promise<TeamBatchResult> {
  const items: TeamBatchItemResult[] = []
  if (!password || password.length < 6) {
    return { ok: false, message: '团队配置密码至少 6 位', items }
  }
  const ids = Array.from(new Set((projectIds || []).filter(Boolean)))
  if (ids.length === 0) return { ok: false, message: '请选择要发布的项目', items }

  let config: TeamRepoConfig
  let connection: RepoConnection
  try {
    const resolved = requireRepoConfig()
    config = resolved.config
    connection = resolved.connection
  } catch (err) {
    return { ok: false, message: (err as Error).message, items }
  }

  const ssh = new SshClient(connection.server, connection.secret, 20000)
  try {
    await ssh.connect()
    const dir = await resolveBaseDir(ssh, config.baseDir)
    await ssh.exec(`mkdir -p ${shq(dir)}`, { timeoutMs: 15000 })
    for (const projectId of ids) {
      const project = configStore.getProjectRaw(projectId)
      if (!project) {
        items.push({ key: projectId, name: projectId, ok: false, message: '项目不存在' })
        continue
      }
      try {
        const shared = normalizeProject(project)
        const servers = stripServerCredentials(configStore.getServersForProject(project))
        const meta: ShareMeta = {
          name: shared.name,
          key: slugify(shared.name),
          publisher: await resolveOperator(project),
          publishedAt: new Date().toISOString(),
          targets: shared.environments.length
        }
        const payload = encryptJson({ project: shared, servers }, password)
        const file = JSON.stringify({ format: FILE_FORMAT, version: 1, meta, payload }, null, 2)
        const fileName = `${slugify(shared.name)}.json`
        const remotePath = pjoin(dir, fileName)
        const tmpPath = `${remotePath}.tmp`
        await ssh.writeFile(tmpPath, file)
        const moved = await ssh.exec(`mv -f ${shq(tmpPath)} ${shq(remotePath)}`, {
          timeoutMs: 15000
        })
        if (moved.code !== 0) {
          throw new Error(`写入仓库失败：${moved.stderr.trim() || moved.code}`)
        }
        items.push({
          key: projectId,
          name: shared.name,
          ok: true,
          message: `已发布：${fileName}`
        })
      } catch (err) {
        items.push({
          key: projectId,
          name: project.name,
          ok: false,
          message: friendlySshError(err)
        })
      }
    }
  } catch (err) {
    return { ok: false, message: friendlySshError(err), items }
  } finally {
    ssh.close()
  }

  const failed = items.filter((item) => !item.ok).length
  return {
    ok: failed === 0,
    message: failed === 0 ? `已发布 ${items.length} 个项目` : `${failed}/${items.length} 个项目发布失败`,
    items
  }
}

/**
 * 批量获取：只建立一次 SSH 连接，逐个读取并导入。
 * 单个项目失败（文件损坏、密码不符等）不影响其余项目。
 */
export async function fetchTeamProjects(
  fileNames: string[],
  password: string
): Promise<TeamBatchResult> {
  const items: TeamBatchItemResult[] = []
  if (!password) return { ok: false, message: '请输入团队配置密码', items }
  const names = Array.from(new Set((fileNames || []).filter(Boolean)))
  if (names.length === 0) return { ok: false, message: '请选择要获取的项目', items }

  let config: TeamRepoConfig
  let connection: RepoConnection
  try {
    const resolved = requireRepoConfig()
    config = resolved.config
    connection = resolved.connection
  } catch (err) {
    return { ok: false, message: (err as Error).message, items }
  }

  const ssh = new SshClient(connection.server, connection.secret, 20000)
  try {
    await ssh.connect()
    const dir = await resolveBaseDir(ssh, config.baseDir)
    for (const fileName of names) {
      const safeName = (fileName || '').replace(/[\\/]/g, '')
      if (!safeName.endsWith('.json')) {
        items.push({ key: fileName, name: fileName, ok: false, message: '文件名无效' })
        continue
      }
      try {
        const content = await ssh.readFile(pjoin(dir, safeName))
        const parsed = JSON.parse(content.toString('utf8')) as ShareFile
        if (parsed?.format !== FILE_FORMAT || !parsed.payload) {
          items.push({ key: fileName, name: safeName, ok: false, message: '文件格式不正确' })
          continue
        }
        let data: { project?: Partial<Project>; servers?: ServerConfig[] }
        try {
          data = decryptJson<{ project?: Partial<Project>; servers?: ServerConfig[] }>(
            parsed.payload,
            password
          )
        } catch {
          items.push({ key: fileName, name: safeName, ok: false, message: '密码错误或文件已损坏' })
          continue
        }
        if (!data?.project) {
          items.push({ key: fileName, name: safeName, ok: false, message: '配置内容为空' })
          continue
        }
        const { project, servers } = buildImportedProject(data.project, undefined, data.servers)
        project.teamKey = parsed.meta.key || safeName.replace(/\.json$/i, '')
        const warnings = await collectImportWarnings(project, servers)
        await configStore.addServers(servers)
        const saved = await configStore.saveProject(project)
        items.push({
          key: fileName,
          name: saved.name,
          ok: true,
          message: `已导入：${saved.name}`,
          project: saved,
          warnings
        })
      } catch (err) {
        items.push({
          key: fileName,
          name: safeName,
          ok: false,
          message: friendlySshError(err)
        })
      }
    }
  } catch (err) {
    return { ok: false, message: friendlySshError(err), items }
  } finally {
    ssh.close()
  }

  const failed = items.filter((item) => !item.ok).length
  return {
    ok: failed === 0,
    message: failed === 0 ? `已导入 ${items.length} 个项目` : `${failed}/${items.length} 个项目导入失败`,
    items
  }
}
