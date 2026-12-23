<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { EnvironmentConfig, GitBranchOption } from '@shared/types'
import { resolveDeployRoot } from '@shared/paths'
import { useProjectStore } from '../stores/project'
import { useJobStore } from '../stores/job'
import { profileKeyOf } from '../utils/profile'

const store = useProjectStore()
const jobStore = useJobStore()

const confirmed = ref(false)
const busy = ref(false)
const remoteBranches = ref<GitBranchOption[]>([])
const remoteBranch = ref('')
const branchLoading = ref(false)
const branchError = ref('')

const kind = computed(() => store.publishDialog.kind)
const isSnapshotMode = computed(() => kind.value === 'deploy-only')
const isRemoteBuild = computed(
  () => !isSnapshotMode.value && store.publishDialog.buildMode === 'remote'
)
const project = computed(() => store.current)
const snapshot = computed(
  () => store.snapshots.find((item) => item.id === store.activeSnapshotId) ?? null
)

const allEnvironments = computed<EnvironmentConfig[]>(() => project.value?.environments ?? [])

const targets = computed<EnvironmentConfig[]>(() => {
  const current = project.value
  if (!current) return []
  return current.environments.filter((env) => store.publishEnvironmentIds.includes(env.id))
})

function isSelected(environment: EnvironmentConfig): boolean {
  return store.selectedEnvironmentIds.includes(environment.id)
}

function toggle(environment: EnvironmentConfig): void {
  store.toggleEnvironmentSelected(environment.id)
}

const needsProductionConfirm = computed(() =>
  targets.value.some((env) => /生产|prod|production/i.test(env.name))
)

/** 构建配置相同的环境会共用同一份产物，必须明确提示 */
const sharedProfiles = computed(() => {
  const current = project.value
  if (!current) return [] as string[][]
  const map = new Map<string, string[]>()
  for (const env of targets.value) {
    const key = profileKeyOf(current, env)
    const list = map.get(key) ?? []
    list.push(env.name)
    map.set(key, list)
  }
  return Array.from(map.values()).filter((names) => names.length > 1)
})

const canPublish = computed(() => {
  if (!project.value) return false
  if (targets.value.length === 0) return false
  if (isSnapshotMode.value && !snapshot.value) return false
  if (isRemoteBuild.value && !remoteBranch.value) return false
  if (needsProductionConfirm.value && !confirmed.value) return false
  return !busy.value
})

function parseBranchList(raw: string): string[] {
  return (raw || '')
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

/** 读取远程分支列表，并默认选中项目监听分支（或当前分支） */
async function loadRemoteBranches(): Promise<void> {
  const current = project.value
  const projectId = store.currentId
  if (!current || !projectId) return
  branchLoading.value = true
  branchError.value = ''
  remoteBranches.value = []
  remoteBranch.value = ''
  try {
    const remotes = await window.api.listRemoteBranches(projectId)
    remoteBranches.value = remotes
    if (remotes.length === 0) {
      branchError.value = '未找到远程分支，请先执行一次 git fetch 或点击 Git 面板「刷新远程」'
      return
    }
    const options = await window.api.listGitBranches(projectId)
    const configured = [
      ...current.environments.map((env) => (env.gitBranch || '').trim()),
      ...parseBranchList(current.gitWatch.branches)
    ].filter(Boolean)
    const currentBranch = options.find(
      (branch) => branch.source === 'local' && branch.current
    )?.name
    const preferred =
      configured.find((name) => remotes.some((branch) => branch.name === name)) ||
      (currentBranch && remotes.some((branch) => branch.name === currentBranch)
        ? currentBranch
        : '') ||
      remotes[0].name
    remoteBranch.value = preferred
  } catch (err) {
    branchError.value = err instanceof Error ? err.message : String(err)
  } finally {
    branchLoading.value = false
  }
}

watch(
  () => store.publishDialog.open,
  (open) => {
    if (!open) return
    confirmed.value = false
    void store.loadSnapshots()
    if (isRemoteBuild.value) void loadRemoteBranches()
  }
)

function serverOf(env: EnvironmentConfig): string {
  const server = store.servers.find((item) => item.id === env.serverId)
  if (!server) return '未选择服务器'
  return `${server.username}@${server.host || '未配置主机'}:${server.port}`
}

function deployRoot(env: EnvironmentConfig): string {
  const current = project.value
  if (!current) return env.rootDir || '未配置根目录'
  return resolveDeployRoot(current.name, current.id, env) || '未配置根目录'
}

function envMatch(env: EnvironmentConfig): 'ok' | 'warn' | 'idle' {
  if (!isSnapshotMode.value) return 'idle'
  if (!snapshot.value) return 'warn'
  return profileKeyOf(project.value!, env) === snapshot.value.profileKey ? 'ok' : 'warn'
}

function diffText(envId: string): string {
  const diff = jobStore.diffByTarget[envId]
  if (!diff) return '—'
  return `+${diff.added} / ~${diff.modified} / -${diff.deleted}`
}

async function confirm(): Promise<void> {
  if (!project.value || !canPublish.value) return
  busy.value = true
  try {
    const source = isRemoteBuild.value
      ? ({ mode: 'worktree', branch: remoteBranch.value } as const)
      : undefined
    const result = await jobStore.start(
      kind.value,
      store.publishEnvironmentIds,
      undefined,
      isSnapshotMode.value ? snapshot.value?.id : undefined,
      source
    )
    if (result.started) store.closePublishDialog()
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="store.publishDialog.open" class="overlay">
    <div class="modal" style="width: 840px">
      <div class="modal-head">
        {{
          isSnapshotMode
            ? '确认发布产物快照'
            : isRemoteBuild
              ? '确认远程构建并发布'
              : '确认本地构建并发布'
        }}
        <span class="x" @click="store.closePublishDialog()">×</span>
      </div>

      <div class="modal-body">
        <div v-if="!project" class="empty">暂无项目</div>
        <template v-else>
          <div v-if="isSnapshotMode && !snapshot" class="warn-box">
            尚未选择产物快照，请先「选择快照」再发布。
          </div>

          <div v-if="isSnapshotMode && snapshot" class="snap-summary">
            <div class="mono snap-title">{{ snapshot.id }}</div>
            <div class="hint">
              {{ snapshot.buildCommand || '（不执行构建）' }} · {{ snapshot.distDir }} ·
              {{ snapshot.fileCount }} 个文件 · 为
              {{ snapshot.environmentNames.join('、') || '项目默认' }} 构建
            </div>
          </div>

          <template v-if="isRemoteBuild">
            <div class="warn-box">
              远程构建：先拉取所选远程分支的最新提交，在独立部署工作区检出并安装依赖后构建发布，
              不影响本地分支与未提交改动。
            </div>
            <div class="field-row">
              <div class="field">
                <label>远程分支（构建其最新提交）</label>
                <select v-model="remoteBranch" :disabled="branchLoading || busy">
                  <option v-if="remoteBranches.length === 0" value="">
                    {{ branchLoading ? '正在读取远程分支…' : branchError || '暂无可用远程分支' }}
                  </option>
                  <option v-for="branch in remoteBranches" :key="branch.name" :value="branch.name">
                    {{ branch.name }}
                  </option>
                </select>
              </div>
            </div>
          </template>

          <div class="hint" style="margin-bottom: 8px">
            勾选本次要发布的环境（默认不勾选）；未勾选的环境不会被部署。
          </div>

          <div v-if="allEnvironments.length === 0" class="empty">
            项目还没有环境<br /><b>请先在左侧添加测试 / 生产环境</b>
          </div>

          <table v-else class="confirm-table">
            <thead>
              <tr>
                <th class="check-cell"></th>
                <th>环境</th>
                <th>服务器</th>
                <th>部署目录</th>
                <th>快照 / 配置</th>
                <th>变更</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="env in allEnvironments"
                :key="env.id"
                :class="{ unselected: !isSelected(env) }"
              >
                <td class="check-cell">
                  <input
                    type="checkbox"
                    :checked="isSelected(env)"
                    :aria-label="`选择 ${env.name}`"
                    @change="toggle(env)"
                  />
                </td>
                <td>
                  <b>{{ env.name }}</b>
                </td>
                <td class="mono">{{ serverOf(env) }}</td>
                <td class="mono">{{ deployRoot(env) }}</td>
                <td>
                  <template v-if="isSnapshotMode && isSelected(env)">
                    <span class="snap-badge" :class="envMatch(env) === 'ok' ? 'ok' : 'warn'">
                      {{ envMatch(env) === 'ok' ? '配置匹配' : '配置不一致' }}
                    </span>
                  </template>
                  <span v-else-if="!isSnapshotMode && isSelected(env)" class="snap-badge idle">
                    {{ isRemoteBuild ? '远程构建' : '本地构建' }}
                  </span>
                  <span v-else class="hint">不参与</span>
                </td>
                <td class="mono">{{ isSelected(env) ? diffText(env.id) : '—' }}</td>
              </tr>
            </tbody>
          </table>

          <div v-if="targets.length === 0" class="warn-box">
            尚未勾选任何环境，勾选后才能发布。
          </div>

          <div v-if="sharedProfiles.length > 0" class="warn-box">
            {{ sharedProfiles.map((names) => names.join('、')).join('；') }}
            的构建配置完全相同，将共用同一份产物。如果测试/生产需要使用不同的 env，请在环境设置里区分构建命令或环境变量。
          </div>

          <div v-if="needsProductionConfirm" class="prod-confirm">
            <label>
              <input v-model="confirmed" type="checkbox" />
              我确认将发布到以下生产环境：{{
                targets
                  .filter((env) => /生产|prod|production/i.test(env.name))
                  .map((env) => env.name)
                  .join('、')
              }}
            </label>
          </div>
        </template>
      </div>

      <div class="modal-foot">
        <template v-if="isSnapshotMode && !snapshot">
          <button class="btn" @click="store.closePublishDialog()">取消</button>
          <button class="btn primary" @click="store.closePublishDialog(); store.openSnapshotDialog()">
            去选择快照
          </button>
        </template>
        <template v-else>
          <button class="btn" @click="store.closePublishDialog()">取消</button>
          <button class="btn primary" :disabled="!canPublish" @click="confirm">
            {{
              busy
                ? '启动中...'
                : isSnapshotMode
                  ? '确认发布'
                  : isRemoteBuild
                    ? '远程构建并发布'
                    : '本地构建并发布'
            }}
          </button>
        </template>
      </div>
    </div>
  </div>
</template>
