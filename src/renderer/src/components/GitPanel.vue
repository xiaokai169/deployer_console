<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { GitCommitItem } from '@shared/types'
import { useProjectStore } from '../stores/project'
import { useGitStore } from '../stores/git'
import { useJobStore } from '../stores/job'
import { formatRelativeTime } from '../utils/branch'
import MergeDialog from './MergeDialog.vue'

const store = useProjectStore()
const gitStore = useGitStore()
const jobStore = useJobStore()

const collapsed = ref(false)
const mergeOpen = ref(false)
const copiedSha = ref('')
const pickedShas = ref<string[]>([])
const picking = ref(false)

const project = computed(() => store.current)
const environment = computed(() => store.activeEnvironment)
const status = computed(() => gitStore.status)
const commits = computed(() => status.value?.commits ?? [])
const busy = computed(() => jobStore.running || gitStore.pulling || picking.value)
const canMerge = computed(() => Boolean(project.value) && Boolean(status.value?.ok) && !busy.value)

/** 远程有、本地没有的提交：可勾选后单独拣选 */
const unpulledCommits = computed(() => commits.value.filter((commit) => commit.inLocal === false))
const unpulledCount = computed(() => unpulledCommits.value.length)
const canPick = computed(
  () =>
    Boolean(
      status.value?.ok &&
        status.value?.localSha &&
        status.value?.checkedOut &&
        !status.value?.dirty
    ) && !busy.value
)

const environmentLabel = computed(() => environment.value?.name ?? '未选择环境')

const refLabel = computed(() => {
  const current = status.value
  if (!current?.ok) return ''
  if (current.localSha && current.remoteSha) return '本地 + 远程'
  if (current.localSha) return '仅本地'
  if (current.remoteSha) return `仅远程 ${current.displayRef}`
  return ''
})

const refTagClass = computed(() => {
  const current = status.value
  if (!current?.ok) return 'local'
  if (current.localSha && current.remoteSha) return 'mixed'
  return current.localSha ? 'local' : 'remote'
})

const key = computed(() =>
  store.currentId && store.activeEnvironmentId
    ? `${store.currentId}::${store.activeEnvironmentId}`
    : ''
)

async function refresh(): Promise<void> {
  const current = project.value
  const env = environment.value
  if (!current || !env) {
    gitStore.reset()
    pickedShas.value = []
    return
  }
  await gitStore.load(current.id, env.id)
  // 只保留仍然可拣选的提交
  pickedShas.value = pickedShas.value.filter((sha) =>
    (gitStore.status?.commits ?? []).some(
      (commit) => commit.sha === sha && commit.inLocal === false
    )
  )
}

watch(
  key,
  () => {
    pickedShas.value = []
    void refresh()
  },
  { immediate: true }
)

// 发布结束后刷新历史：合并 / 发布可能带来新的提交
watch(
  () => jobStore.state.status,
  (now, before) => {
    if (before === 'running' && now !== 'running') void refresh()
  }
)

async function pull(all: boolean): Promise<void> {
  const current = project.value
  const env = environment.value
  if (!current || !env || busy.value) return
  const result = await gitStore.pull(current.id, env.id, all)
  jobStore.pushLocal(result.ok ? 'OK' : 'WARN', result.message)
  pickedShas.value = []
  await refresh()
}

function isSelectable(commit: GitCommitItem): boolean {
  return canPick.value && commit.inLocal === false
}

function toggleSelect(sha: string): void {
  if (!canPick.value) return
  pickedShas.value = pickedShas.value.includes(sha)
    ? pickedShas.value.filter((item) => item !== sha)
    : [...pickedShas.value, sha]
}

function selectAllUnpulled(): void {
  if (!canPick.value) return
  pickedShas.value = unpulledCommits.value.map((commit) => commit.sha)
}

function clearSelection(): void {
  pickedShas.value = []
}

async function cherryPick(): Promise<void> {
  const current = project.value
  const env = environment.value
  const branch = status.value?.branch
  if (!current || !env || !branch || !canPick.value || pickedShas.value.length === 0) {
    return
  }
  const selected = commits.value.filter((commit) => pickedShas.value.includes(commit.sha))
  const preview = selected
    .slice(0, 10)
    .map((commit) => `${commit.shortSha} ${commit.subject}`)
    .join('\n')
  const more = selected.length > 10 ? `\n… 共 ${selected.length} 个提交` : ''
  const confirmed = window.confirm(
    `将以下 ${selected.length} 个提交拣选到本地分支「${branch}」？\n\n${preview}${more}\n\n` +
      '只会在本地生成新提交，不会推送；要求已检出该分支且工作区干净。'
  )
  if (!confirmed) return

  picking.value = true
  try {
    const result = await window.api.cherryPickCommits(
      current.id,
      env.id,
      pickedShas.value.slice()
    )
    jobStore.pushLocal(result.ok ? 'OK' : 'ERROR', result.message)
    if (result.ok) pickedShas.value = []
  } catch (err) {
    jobStore.pushLocal('ERROR', err instanceof Error ? err.message : String(err))
  } finally {
    picking.value = false
    await refresh()
  }
}

function openMerge(): void {
  if (!canMerge.value) return
  mergeOpen.value = true
}

async function copySha(commit: GitCommitItem): Promise<void> {
  try {
    await navigator.clipboard.writeText(commit.sha)
    copiedSha.value = commit.sha
    setTimeout(() => {
      if (copiedSha.value === commit.sha) copiedSha.value = ''
    }, 1200)
  } catch {
    // 剪贴板不可用时保持静默
  }
}

function branchHintTitle(): string {
  const current = status.value
  if (!current?.ok) return ''
  return current.branchConfigured === false
    ? '环境未配置分支，当前显示检出分支 / 项目全局分支。可在环境设置中固定。'
    : '环境分支用于提交历史、拉取、合并与自动发布'
}

</script>

<template>
  <div class="git-panel">
    <div class="git-panel-head">
      <span class="title">Git 提交</span>

      <template v-if="status?.ok && status.branch">
        <span class="git-branch-chip" :title="branchHintTitle()">⎇ {{ status.branch }}</span>
        <span
          class="git-ref-tag"
          :class="refTagClass"
          title="历史为本地分支与远程跟踪分支的并集；每条提交标注是否已在本地"
        >
          {{ refLabel }}
        </span>
        <span v-if="status.checkedOut" class="git-ref-tag on">当前分支</span>
        <span v-if="status.ahead" class="git-ab ahead" title="本地领先远程的提交数">
          ↑{{ status.ahead }}
        </span>
        <span v-if="status.behind" class="git-ab behind" title="本地落后远程的提交数">
          ↓{{ status.behind }}
        </span>
        <span v-if="status.dirty" class="git-ab dirty" title="工作区存在未提交改动">
          未提交改动
        </span>
        <span v-if="status.branchConfigured === false" class="git-ab hint-tag">
          未配置环境分支
        </span>
      </template>

      <span class="git-env-name">{{ environmentLabel }}</span>
      <span class="spacer"></span>

      <span
        class="tool"
        :class="{ disabled: busy || !project }"
        title="重新读取提交历史"
        @click="refresh"
      >
        刷新
      </span>
      <span
        class="tool"
        :class="{ disabled: busy || !status?.ok || gitStore.pulling }"
        title="整分支快进：把远程该分支的全部提交更新到本地（只想测部分提交请用拣选）"
        @click="pull(false)"
      >
        更新当前分支
      </span>
      <span
        class="tool"
        :class="{ disabled: busy || gitStore.pulling || !project }"
        title="fetch 全部远程分支：只更新远程跟踪引用，不修改本地分支"
        @click="pull(true)"
      >
        刷新远程
      </span>
      <span
        class="tool"
        :class="{ disabled: !canMerge }"
        title="把当前分支合并到另一个分支（如测试 → 生产）"
        @click="openMerge"
      >
        合并分支…
      </span>
      <span class="tool" @click="collapsed = !collapsed">
        {{ collapsed ? '展开' : '收起' }}
      </span>
    </div>

    <div
      v-if="!collapsed && status?.ok && (unpulledCount > 0 || (status.remoteSha && !status.localSha) || (status.localSha && !status.checkedOut))"
      class="git-pick-bar"
    >
      <span v-if="!status.localSha" class="hint">
        本地还没有该分支，请先「更新当前分支」后再拣选
      </span>
      <span v-else-if="!status.checkedOut" class="hint">
        分支 {{ status.branch }} 未在当前工作区检出，请先切换后再拣选
      </span>
      <span v-else-if="status.dirty" class="hint">
        工作区有未提交改动，请先提交或暂存后再拣选
      </span>
      <span v-else class="hint">
        有 {{ unpulledCount }} 个提交未拉取，可勾选后只拣选需要的提交到本地
      </span>
      <span class="spacer"></span>
      <template v-if="status.localSha && status.checkedOut">
        <span class="tool" @click="selectAllUnpulled">全选未拉取</span>
        <span v-if="pickedShas.length" class="tool" @click="clearSelection">清空</span>
        <button
          class="btn sm"
          :disabled="!canPick || pickedShas.length === 0"
          :title="pickedShas.length ? '' : '请先勾选要拣选的提交'"
          @click="cherryPick"
        >
          {{ picking ? '拣选中…' : pickedShas.length ? `拣选选中（${pickedShas.length}）` : '拣选选中' }}
        </button>
      </template>
    </div>

    <div v-if="!collapsed" class="git-commits">
      <div v-if="gitStore.loading" class="git-empty">正在读取提交记录…</div>
      <div v-else-if="gitStore.error" class="git-empty error">{{ gitStore.error }}</div>
      <div v-else-if="!environment" class="git-empty">请先在左侧选择一个环境</div>
      <div v-else-if="status && !status.ok" class="git-empty">
        {{ status.message }}
      </div>
      <div v-else-if="commits.length === 0" class="git-empty">暂无提交记录</div>
      <template v-else>
        <div
          v-for="commit in commits"
          :key="commit.sha"
          class="git-commit"
          :class="{ selectable: isSelectable(commit) }"
          :title="`${commit.sha}\n点击复制完整 SHA`"
          @click="copySha(commit)"
        >
          <span class="gc-check">
            <input
              v-if="isSelectable(commit)"
              type="checkbox"
              :checked="pickedShas.includes(commit.sha)"
              :disabled="picking"
              title="勾选后可单独拣选到本地"
              @click.stop
              @change="toggleSelect(commit.sha)"
            />
          </span>
          <span class="gc-sha mono">{{ commit.shortSha }}</span>
          <span class="gc-subject">{{ commit.subject }}</span>
          <span class="spacer"></span>
          <span
            v-if="commit.inLocal === false"
            class="gc-tag pull"
            title="远程有、本地还没有，需要拉取"
          >
            未拉取
          </span>
          <span
            v-else-if="commit.inRemote === false"
            class="gc-tag push"
            title="本地有、远程还没有，尚未推送"
          >
            未推送
          </span>
          <span v-else-if="commit.inLocal" class="gc-tag local" title="已在本地分支中">
            本地
          </span>
          <span class="gc-author">{{ commit.author }}</span>
          <span class="gc-time">
            {{ copiedSha === commit.sha ? '已复制' : formatRelativeTime(commit.date) }}
          </span>
        </div>
      </template>
    </div>

    <MergeDialog v-if="mergeOpen" @close="mergeOpen = false" />
  </div>
</template>
