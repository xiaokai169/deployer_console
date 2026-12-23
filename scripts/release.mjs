import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 发布 Windows 安装包到 GitHub Releases。
 *
 * 不使用 electron-builder 内置的 GitHub publisher：它会并发创建 Release，
 * 后到的请求会因 tag 已存在返回 422，导致上传中断。
 * 这里改为：本地打包 → gh 创建/复用 Release → 逐个上传资产。
 */

function fail(message) {
  console.error(`\n✗ ${message}`)
  process.exit(1)
}

function run(label, command, args, options = {}) {
  console.log(`\n> ${label}`)
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    shell: true,
    env: process.env,
    ...options
  })
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

function capture(command, args) {
  // 不使用 shell：避免带空格的参数（如 --notes "Deploye 0.1.6"）被拆开
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    shell: false
  })
  if (result.status !== 0) throw new Error(`${command} 执行失败`)
  return (result.stdout ?? '').trim()
}

function resolveToken() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN
  try {
    return capture('gh', ['auth', 'token'])
  } catch {
    return ''
  }
}

const token = resolveToken()
if (!token) {
  fail(
    [
      '未找到 GitHub Token，无法发布 Release。',
      '',
      '任选一种方式：',
      '  1. 已登录 GitHub CLI：直接运行 npm run release:win（脚本会自动读取）',
      '  2. 手动指定：',
      '     Git Bash:    GH_TOKEN=ghp_xxx npm run release:win',
      '     PowerShell:  $env:GH_TOKEN="ghp_xxx"; npm run release:win',
      '',
      '如果只需要本地打包、不发版，请用：npm run dist:win'
    ].join('\n')
  )
}
process.env.GH_TOKEN = token

let repo
try {
  const remote = capture('git', ['remote', 'get-url', 'origin'])
  const match = remote.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/)
  if (!match) throw new Error(remote)
  repo = `${match[1]}/${match[2]}`
} catch {
  fail('无法从 git remote 解析 GitHub 仓库，请确认已关联 origin')
}

const version = JSON.parse(readFileSync('package.json', 'utf8')).version
const tag = `v${version}`

if (process.argv.includes('--dry-run')) {
  console.log(
    `Token 已获取（长度 ${token.length}），仓库 ${repo}，版本 ${tag}，--dry-run 跳过构建与发布`
  )
  process.exit(0)
}

run('构建渲染进程与主进程', 'npx', ['electron-vite', 'build'])
run('打包 Windows 安装包（不发布）', 'npx', [
  'electron-builder',
  '--win',
  'nsis',
  '--publish',
  'never'
])

// 统一成 latest.yml 期望的连字符文件名，避免 GitHub 把空格转成点号
const sourceExe = join('dist', `Deploye Setup ${version}.exe`)
const sourceBlock = `${sourceExe}.blockmap`
const exe = join('dist', `Deploye-Setup-${version}.exe`)
const block = `${exe}.blockmap`
const latest = join('dist', 'latest.yml')

if (!existsSync(sourceExe)) fail(`未找到安装包：${sourceExe}`)
if (!existsSync(latest)) fail('未生成 latest.yml，请确认 electron-builder.yml 中有 publish 配置')

for (const target of [exe, block]) {
  if (existsSync(target)) rmSync(target, { force: true })
}
renameSync(sourceExe, exe)
if (existsSync(sourceBlock)) renameSync(sourceBlock, block)

const releaseExists =
  spawnSync('gh', ['release', 'view', tag, '--repo', repo], {
    stdio: 'ignore',
    shell: false,
    env: process.env
  }).status === 0

if (!releaseExists) {
  // gh 是真实的可执行文件，不需要 shell；走 shell 会把 --notes 里的空格参数拆开
  run(
    '创建 GitHub Release',
    'gh',
    [
      'release',
      'create',
      tag,
      '--repo',
      repo,
      '--title',
      version,
      '--notes',
      `Deploye ${version}`,
      '--latest'
    ],
    { shell: false }
  )
} else {
  console.log(`\n> Release ${tag} 已存在，将覆盖上传资产`)
}

const assets = [exe, latest]
if (existsSync(block)) assets.push(block)

run(
  '上传安装包与更新元数据',
  'gh',
  ['release', 'upload', tag, '--repo', repo, '--clobber', ...assets],
  { shell: false }
)

console.log(`\n✓ 已发布 ${tag}：https://github.com/${repo}/releases/tag/${tag}`)
