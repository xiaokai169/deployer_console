<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type {
  GitBranchOption,
  GitMergePreview,
  GitMergeResult
} from '@shared/types'
import { useProjectStore } from '../stores/project'
import { useGitStore } from '../stores/git'
import { useJobStore } from '../stores/job'
import { environmentBranch, formatRelativeTime, isProductionName } from '../utils/branch'

const emit = defineEmits<{ close: [] }>()

const store = useProjectStore()
const gitStore = useGitStore()
const jobStore = useJobStore()

const branches = ref<GitBranchOption[]>([])
const loadingBranches = ref(true)
const loadError = ref('')
const source = ref('')
const target = ref('')
const preview = ref<GitMergePreview | null>(null)
const previewLoading = ref(false)
const merging = ref(false)
const result = ref<GitMergeResult | null>(null)
const pushRemote = ref(true)
const deployAfter = ref(false)

let ready = false
let previewSeq = 0

const project = computed(() => store.current)
const environment = computed(() => store.activeEnvironment)

const deployEnv = computed(() => {
  const current = project.value
  if (!current || !target.value) return null
  return (
    current.environments.find(
      (env) => (env.gitBranch || '').trim() === target.value
    ) ?? null
  )
})

const sourceTitle = computed(() =>
  isProductionName(
    project.value?.environments.find(
      (env) => (env.gitBranch || '').trim() === source.value
    )?.name ?? ''
  )
    ? '源分支疑似生产分支'
    : ''
)

const targetIsProduction = computed(() =>
  isProductionName(deployEnv.value?.name || target.value)
)

const canConfirm = computed(() => {
  const value = preview.value
  return (
    Boolean(project.value) &&
    Boolean(source.value) &&
    Boolean(target.value) &&
    source.value !== target.value &&
    !merging.value &&
    !previewLoading.value &&
    Boolean(value?.ok) &&
    !value?.upToDate
  )
})

function branchLabel(branch: GitBranchOption): string {
  const parts = [branch.name]
  if (branch.source === 'remote') parts.push('（远程）')
  if (branch.current) parts.push(' · 当前')
  return parts.join('')
}

async function loadPreview(): Promise<void> {
  const current = project.value
  if (!current || !source.value || !target.value) {
    preview.value = null
    return
  }
  if (source.value === target.value) {
    preview.value = {
      ok: false,
      source: source.value,
      target: target.value,
      message: '源分支与目标分支不能相同',
      upToDate: false,
      commits: []
    }
    return
  }
  const seq = ++previewSeq
  previewLoading.value = true
  try {
    const value = await window.api.previewGitMerge(
      current.id,
      source.value,
      target.value,
      pushRemote.value
    )
    if (seq === previewSeq) preview.value = value
  } catch (err) {
    if (seq === previewSeq) {
      preview.value = {
        ok: false,
        source: source.value,
        target: target.value,
        message: err instanceof Error ? err.message : String(err),
        upToDate: false,
        commits: []
      }
    }
  } finally {
    if (seq === previewSeq) previewLoading.value = false
  }
}

onMounted(async () => {
  const current = project.value
  if (!current) {
    ready = true
    loadingBranches.value = false
    return
  }

  try {
    branches.value = await window.api.listGitBranches(current.id)
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : String(err)
  } finally {
    loadingBranches.value = false
  }

  const activeEnv = environment.value
  const others = current.environments.filter((env) => env.id !== activeEnv?.id)
  const activeIsProduction = activeEnv ? isProductionName(activeEnv.name) : false
  const productionEnv = others.find((env) => isProductionName(env.name))

  // 默认方向：测试 → 生产；无论当前选中的是哪一侧
  const sourceEnv = activeIsProduction
    ? others.find((env) => !isProductionName(env.name)) ?? others[0] ?? activeEnv
    : activeEnv
  const targetEnv = activeIsProduction ? activeEnv : productionEnv ?? others[0] ?? activeEnv

  const statusBranch =
    gitStore.status?.ok && gitStore.status.branch ? gitStore.status.branch : ''
  // 环境显式配置的分支优先；当前环境未配置时用面板识别到的分支
  const explicitBranch = (env: typeof activeEnv): string => (env?.gitBranch || '').trim()
  const resolveDefault = (env: typeof activeEnv): string =>
    explicitBranch(env) ||
    (env && env.id === activeEnv?.id ? statusBranch : '') ||
    environmentBranch(current, env ?? null)

  let sourceName = resolveDefault(sourceEnv)
  let targetName = resolveDefault(targetEnv)

  if (!sourceName) sourceName = branches.value[0]?.name ?? ''
  if (!targetName || targetName === sourceName) {
    targetName = branches.value.find((branch) => branch.name !== sourceName)?.name ?? ''
  }

  source.value = sourceName
  target.value = targetName
  ready = true
  if (sourceName && targetName) await loadPreview()
})

watch([source, target], () => {
  result.value = null
  deployAfter.value = false
  if (ready) void loadPreview()
})

// 是否推送会影响合并基准（远程 / 本地），需要重新分析
watch(pushRemote, () => {
  result.value = null
  if (ready) void loadPreview()
})

async function confirm(): Promise<void> {
  const current = project.value
  if (!current || !canConfirm.value) return

  const detail = pushRemote.value ? '并推送到远程' : '仅更新本地分支'
  const deployText =
    deployAfter.value && deployEnv.value
      ? `\n合并后自动发布到「${deployEnv.value.name}」`
      : ''
  const warning = targetIsProduction.value
    ? '\n\n注意：目标疑似生产分支，请确认合并内容。'
    : ''
  const message = `将「${source.value}」合并到「${target.value}」，${detail}。${deployText}${warning}`
  if (!window.confirm(message)) return

  merging.value = true
  result.value = null
  try {
    const merged = await window.api.mergeGitBranch({
      projectId: current.id,
      environmentId: environment.value?.id,
      source: source.value,
      target: target.value,
      push: pushRemote.value,
      deployEnvironmentId:
        deployAfter.value && deployEnv.value ? deployEnv.value.id : undefined
    })
    result.value = merged
    jobStore.pushLocal(merged.ok ? 'OK' : 'ERROR', merged.message)
    if (merged.ok) {
      if (environment.value) void gitStore.load(current.id, environment.value.id)
      emit('close')
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    result.value = { ok: false, message }
    jobStore.pushLocal('ERROR', message)
  } finally {
    merging.value = false
  }
}

function close(): void {
  if (merging.value) return
  emit('close')
}
</script>

<template>
  <div class="overlay">
    <div class="modal" style="width: 720px">
      <div class="modal-head">
        合并分支
        <span class="x" @click="close">×</span>
      </div>

      <div class="modal-body">
        <div class="hint" style="margin-bottom: 14px">
          在临时工作区完成合并，不会改动你当前的工作区或分支。合并前会先
          fetch 远程，冲突时自动中止。
        </div>

        <div v-if="loadingBranches" class="empty">正在读取分支…</div>
        <div v-else-if="loadError" class="empty">{{ loadError }}</div>
        <template v-else>
          <div class="field-row">
            <div class="field">
              <label>源分支（如：测试）</label>
              <select v-model="source" :disabled="merging">
                <option v-if="!branches.some((branch) => branch.name === source)" :value="source">
                  {{ source || '— 选择分支 —' }}
                </option>
                <option
                  v-for="branch in branches"
                  :key="`${branch.source}:${branch.name}`"
                  :value="branch.name"
                >
                  {{ branchLabel(branch) }}
                </option>
              </select>
            </div>
            <div class="field">
              <label>目标分支（如：生产）</label>
              <select v-model="target" :disabled="merging">
                <option v-if="!branches.some((branch) => branch.name === target)" :value="target">
                  {{ target || '— 选择分支 —' }}
                </option>
                <option
                  v-for="branch in branches"
                  :key="`${branch.source}:${branch.name}`"
                  :value="branch.name"
                >
                  {{ branchLabel(branch) }}
                </option>
              </select>
            </div>
          </div>

          <div v-if="sourceTitle" class="hint" style="margin: -6px 0 10px">
            {{ sourceTitle }}
          </div>

          <div class="merge-summary">
            <template v-if="previewLoading">正在分析合并内容…</template>
            <template v-else-if="preview?.ok">
              <template v-if="preview.upToDate">
                目标分支已包含源分支的全部提交，无需合并。
              </template>
              <template v-else>
                将把 <b>{{ preview.commits.length }}{{ preview.commits.length >= 50 ? '+' : '' }}</b>
                个提交合并到 <span class="mono">{{ preview.targetRef || target }}</span>
                <span class="mono merge-refs">{{ preview.sourceRef || source }} → {{ preview.targetRef || target }}</span>
              </template>
            </template>
            <template v-else-if="preview">{{ preview.message }}</template>
            <template v-else>请选择源分支与目标分支。</template>
          </div>

          <div v-if="preview?.ok && !preview.upToDate" class="merge-preview">
            <div v-for="commit in preview.commits" :key="commit.sha" class="git-commit">
              <span class="gc-sha mono">{{ commit.shortSha }}</span>
              <span class="gc-subject" :title="commit.subject">{{ commit.subject }}</span>
              <span class="spacer"></span>
              <span class="gc-author">{{ commit.author }}</span>
              <span class="gc-time">{{ formatRelativeTime(commit.date) }}</span>
            </div>
          </div>

          <label class="merge-check">
            <input v-model="pushRemote" type="checkbox" :disabled="merging" />
            <span class="mc-text">
              <b>合并后推送到远程 {{ target || '目标分支' }}</b>
              <span>推送会更新远程目标分支；不勾选则只更新本地分支</span>
            </span>
          </label>

          <label v-if="deployEnv" class="merge-check">
            <input v-model="deployAfter" type="checkbox" :disabled="merging" />
            <span class="mc-text">
              <b>合并后自动发布到「{{ deployEnv.name }}」</b>
              <span>使用本次合并提交构建，走独立工作区，不影响本地工作区</span>
            </span>
          </label>

          <div v-if="targetIsProduction" class="hint" style="margin: -4px 0 12px">
            目标疑似生产分支，合并前请确认清单内容。
          </div>

          <div v-if="result && !result.ok" class="warn-box">
            {{ result.message }}
            <div v-if="result.conflicts?.length" class="merge-conflicts">
              <div v-for="file in result.conflicts" :key="file" class="mono">{{ file }}</div>
            </div>
          </div>
        </template>
      </div>

      <div class="modal-foot">
        <span class="hint">合并操作不会改动你当前检出的分支</span>
        <span class="spacer"></span>
        <button class="btn" :disabled="merging" @click="close">取消</button>
        <button class="btn primary" :disabled="!canConfirm" @click="confirm">
          {{ merging ? '合并中…' : '开始合并' }}
        </button>
      </div>
    </div>
  </div>
</template>
