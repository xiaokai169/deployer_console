/** 把项目名转成安全的目录名：保留中文、字母、数字、点、横线、下划线 */
export function projectDirName(name: string, fallback: string): string {
  const cleaned = (name || '')
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^[.\-]+|[.\-]+$/g, '')
    .slice(0, 80)
  return cleaned || fallback
}

function trimTrailingSlash(path: string): string {
  if (path === '/') return path
  return path.replace(/\/+$/, '')
}

/** 清洗用户输入的子目录名，禁止路径分隔符与首尾无意义字符 */
function sanitizeSubDir(raw: string): string {
  return (raw || '')
    .trim()
    .replace(/[\\/]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^[.\-]+|[.\-]+$/g, '')
    .slice(0, 120)
}

/**
 * 计算环境实际使用的部署根目录。
 * 开启 projectSubDir 时，rootDir 作为公共父目录，追加子目录名（留空回退项目名）。
 */
export function resolveDeployRoot(
  projectName: string,
  projectId: string,
  environment: { rootDir: string; projectSubDir?: boolean; projectSubDirName?: string }
): string {
  const base = trimTrailingSlash((environment.rootDir || '').trim()) || '/'
  if (!environment.projectSubDir) return base
  const custom = sanitizeSubDir(environment.projectSubDirName || '')
  const sub = custom || projectDirName(projectName, projectId.slice(0, 8) || 'project')
  return base === '/' ? `/${sub}` : `${base}/${sub}`
}
