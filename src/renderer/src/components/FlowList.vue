<script setup lang="ts">
import { computed, ref } from 'vue'
import type { EnvironmentConfig, JobKind, JobStatus, JobTrigger } from '@shared/types'
import { useProjectStore } from '../stores/project'
import { useJobStore } from '../stores/job'

const store = useProjectStore()
const jobStore = useJobStore()
const expanded = ref<string | null>(null)
const copiedId = ref<string | null>(null)

type TriggerFilter = 'all' | JobTrigger
const triggerFilter = ref<TriggerFilter>('all')
const triggerFilters: { key: TriggerFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'manual', label: '手动发布' },
  { key: 'auto', label: '自动发布' }
]

const filteredFlows = computed(() =>
  triggerFilter.value === 'all'
    ? store.flows
    : store.flows.filter((flow) => flow.trigger === triggerFilter.value)
)

/** 运行中的任务同样遵守筛选：选中「自动发布」时不显示手动任务 */
const runningVisible = computed(
  () =>
    jobStore.running &&
    (triggerFilter.value === 'all' || jobStore.state.trigger === triggerFilter.value)
)

const kindLabels: Record<JobKind, string> = {
  preflight: '预检',
  build: '构建',
  deploy: '构建并发布',
  'deploy-only': '快照发布',
  rollback: '回滚'
}

const statusLabels: Record<JobStatus, string> = {
  idle: '空闲',
  running: '进行中',
  success: '成功',
  failed: '失败',
  canceled: '已取消'
}

const triggerLabels: Record<JobTrigger, string> = {
  manual: '手动',
  auto: '自动',
  queue: '队列'
}

interface EnvChip {
  id: string
  name: string
  prod: boolean
}

const environmentMap = computed(() => {
  const map = new Map<string, EnvironmentConfig>()
  for (const env of store.current?.environments ?? []) map.set(env.id, env)
  return map
})

/** 与发布确认弹窗保持一致：环境名包含「生产 / prod / production」视为生产环境 */
function isProduction(name: string): boolean {
  return /生产|prod|production/i.test(name)
}

function envChips(ids: string[]): EnvChip[] {
  if (ids.length === 0) return [{ id: 'default', name: '项目默认', prod: false }]
  return ids.map((id) => {
    const name = environmentMap.value.get(id)?.name ?? id
    return { id, name, prod: isProduction(name) }
  })
}

function formatTime(iso?: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes()
  )}:${pad(date.getSeconds())}`
}

function toggle(id: string): void {
  expanded.value = expanded.value === id ? null : id
}

async function clear(): Promise<void> {
  if (!window.confirm('确定清空发布流记录？服务器上的版本历史不受影响。')) return
  await store.clearFlows()
}

function statusLabel(status: JobStatus): string {
  return statusLabels[status] ?? status
}

function shortSha(sha?: string): string {
  return sha ? sha.slice(0, 8) : ''
}

async function copySha(flowId: string, sha?: string): Promise<void> {
  if (!sha) return
  try {
    await navigator.clipboard.writeText(sha)
    copiedId.value = flowId
    setTimeout(() => {
      if (copiedId.value === flowId) copiedId.value = null
    }, 1200)
  } catch {
    // 剪贴板不可用时保持静默，用户仍可手动选中复制
  }
}
</script>

<template>
  <div class="flow-wrap">
    <div class="flow-head">
      <span class="title">发布流</span>
      <span class="hint">
        {{
          triggerFilter === 'all'
            ? `${store.flows.length} 条记录`
            : `${filteredFlows.length} / ${store.flows.length} 条`
        }}
      </span>
      <div class="flow-filter">
        <span
          v-for="item in triggerFilters"
          :key="item.key"
          :class="{ on: triggerFilter === item.key }"
          @click="triggerFilter = item.key"
        >
          {{ item.label }}
        </span>
      </div>
      <span class="spacer"></span>
      <span class="tool" @click="store.loadFlows()">刷新</span>
      <span class="tool" @click="clear">清空</span>
    </div>

    <div class="flow-body">
      <div v-if="runningVisible" class="flow-item running">
        <div class="fi-line">
          <span class="flow-dot running"></span>
          <b>{{ kindLabels[jobStore.state.kind ?? 'deploy'] }}</b>
          <span
            v-if="jobStore.state.trigger"
            class="fi-trigger"
            :class="jobStore.state.trigger"
          >
            {{ triggerLabels[jobStore.state.trigger] }}
          </span>
          <span class="fi-msg-inline">{{ jobStore.state.text }}</span>
          <span class="spacer"></span>
          <span class="fi-percent">{{ jobStore.state.percent }}%</span>
        </div>
        <div v-if="jobStore.state.gitRef" class="fi-git">
          <span class="git-branch">⎇ {{ jobStore.state.gitRef.branch || '未识别分支' }}</span>
          <span v-if="jobStore.state.gitRef.commit" class="mono git-sha">
            {{ shortSha(jobStore.state.gitRef.commit) }}
          </span>
          <span v-if="jobStore.state.gitRef.subject" class="git-subject">
            {{ jobStore.state.gitRef.subject }}
          </span>
        </div>
        <div class="flow-progress">
          <div class="flow-progress-fill" :style="{ width: `${jobStore.state.percent}%` }"></div>
        </div>
      </div>

      <div
        v-for="flow in filteredFlows"
        :key="flow.id"
        class="flow-item"
        :class="flow.status"
        @click="toggle(flow.id)"
      >
        <div class="fi-line">
          <span class="flow-dot" :class="flow.status"></span>
          <span class="fi-kind">{{ kindLabels[flow.kind] }}</span>
          <span v-if="flow.trigger" class="fi-trigger" :class="flow.trigger">
            {{ triggerLabels[flow.trigger] }}
          </span>
          <span class="fi-envs">
            <span
              v-for="chip in envChips(flow.environmentIds)"
              :key="chip.id"
              class="env-chip"
              :class="{ prod: chip.prod, muted: chip.id === 'default' }"
            >
              {{ chip.name }}
            </span>
          </span>
          <span class="spacer"></span>
          <span class="fi-status" :class="flow.status">{{ statusLabel(flow.status) }}</span>
          <span class="fi-time">{{ formatTime(flow.startedAt) }}</span>
        </div>
        <div v-if="flow.gitRef" class="fi-git">
          <span class="git-branch">⎇ {{ flow.gitRef.branch || '未识别分支' }}</span>
          <span v-if="flow.gitRef.commit" class="mono git-sha">
            {{ shortSha(flow.gitRef.commit) }}
          </span>
          <span v-if="flow.gitRef.subject" class="git-subject" :title="flow.gitRef.subject">
            {{ flow.gitRef.subject }}
          </span>
          <span v-if="flow.gitRef.dirty" class="git-dirty">含未提交改动</span>
        </div>
        <div v-if="flow.message" class="fi-msg">{{ flow.message }}</div>
        <div v-if="expanded === flow.id" class="fi-detail">
          <div v-if="flow.gitRef" class="fi-git-detail">
            <span class="git-branch">⎇ {{ flow.gitRef.branch || '未识别分支' }}</span>
            <template v-if="flow.gitRef.commit">
              <span class="mono git-sha-full" :title="flow.gitRef.commit">
                {{ flow.gitRef.commit }}
              </span>
              <span class="copy-tool" @click.stop="copySha(flow.id, flow.gitRef?.commit)">
                {{ copiedId === flow.id ? '已复制' : '复制 SHA' }}
              </span>
            </template>
            <span v-if="flow.gitRef.author" class="git-author">{{ flow.gitRef.author }}</span>
            <span v-if="flow.gitRef.dirty" class="git-dirty">含未提交改动</span>
          </div>
          <div v-if="flow.gitRef?.subject" class="git-subject-full">
            {{ flow.gitRef.subject }}
          </div>
          <div v-else-if="!flow.gitRef" class="git-na">
            未记录分支信息（旧版本记录或非 Git 项目）
          </div>
          <div>
            <template v-if="flow.trigger">触发方式：{{ triggerLabels[flow.trigger] }} · </template>
            开始：{{ formatTime(flow.startedAt) }} · 结束：{{ formatTime(flow.finishedAt) }}
          </div>
          <div v-if="flow.snapshotId">
            产物快照：<span class="mono">{{ flow.snapshotId }}</span>
          </div>
          <div>本次任务产生 {{ flow.logCount }} 条日志，可在下方日志面板查看。</div>
        </div>
      </div>

      <div v-if="filteredFlows.length === 0 && !runningVisible" class="empty">
        {{ triggerFilter === 'all' ? '暂无发布记录' : '当前筛选条件下暂无记录' }}<br />
        <b>{{
          triggerFilter === 'all' ? '执行一次预检 / 构建 / 发布后显示' : '切换到「全部」查看其他记录'
        }}</b>
      </div>
    </div>
  </div>
</template>
