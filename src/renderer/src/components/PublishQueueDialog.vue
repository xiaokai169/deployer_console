<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import type { PublishTask, PublishTaskStatus, QueueAgent } from '@shared/types'
import { useProjectStore } from '../stores/project'
import { useQueueStore } from '../stores/queue'
import ToggleSwitch from './ToggleSwitch.vue'

const store = useProjectStore()
const queueStore = useQueueStore()

const tab = ref<'all' | 'mine'>('all')
const listenerEnabled = ref(false)
const intervalSec = ref(15)
const saving = ref(false)
const notice = ref('')
const noticeOk = ref(false)

const snapshot = computed(() => queueStore.snapshot)
const local = computed(() => queueStore.local)
const agents = computed(() => queueStore.agents)
const tasks = computed(() =>
  tab.value === 'mine' ? queueStore.myTasks : queueStore.allTasks
)

const onlineAgents = computed(() => {
  const now = Date.now()
  return agents.value
    .map((agent) => ({ ...agent, online: isOnline(agent, now) }))
    .sort((a, b) => Number(b.online) - Number(a.online))
})

function isOnline(agent: QueueAgent, now = Date.now()): boolean {
  const last = Date.parse(agent.lastSeenAt || '')
  if (!Number.isFinite(last)) return false
  const ttl = Math.max(60_000, (agent.pollIntervalSec || 15) * 3000)
  return now - last <= ttl
}

// 同步服务器上的监听配置到表单
watch(
  () => queueStore.listener,
  (listener) => {
    listenerEnabled.value = listener.enabled
    intervalSec.value = listener.intervalSec
  },
  { immediate: true, deep: true }
)

watch(
  () => store.queueDialogOpen,
  (open) => {
    if (!open) return
    notice.value = ''
    queueStore.clearPreview()
    void queueStore.refresh()
  }
)

// 面板打开期间定期刷新，保持在线执行端与任务状态及时更新
let refreshTimer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  void queueStore.refresh()
  refreshTimer = setInterval(() => {
    void queueStore.refresh()
  }, 15000)
})
onUnmounted(() => {
  if (refreshTimer) clearInterval(refreshTimer)
})

function close(): void {
  store.closeQueueDialog()
}

function setNotice(text: string, ok: boolean): void {
  notice.value = text
  noticeOk.value = ok
}

async function saveListener(): Promise<void> {
  const interval = Math.round(Number(intervalSec.value))
  if (!Number.isFinite(interval) || interval < 3 || interval > 300) {
    setNotice('拉取间隔需在 3–300 秒之间', false)
    return
  }
  saving.value = true
  try {
    await queueStore.saveListener({
      enabled: listenerEnabled.value,
      intervalSec: interval
    })
    setNotice(
      listenerEnabled.value ? '已开启任务领取，本机将按间隔拉取任务清单' : '已关闭任务领取',
      true
    )
  } catch (err) {
    setNotice(`保存失败：${err instanceof Error ? err.message : String(err)}`, false)
  } finally {
    saving.value = false
  }
}

function statusLabel(status: PublishTaskStatus): string {
  switch (status) {
    case 'published':
      return '发布'
    case 'running':
      return '执行中'
    case 'success':
      return '完成'
    case 'failed':
      return '失败'
  }
}

function statusClass(status: PublishTaskStatus): string {
  return status
}

function formatTime(iso?: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getMonth() + 1}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes()
  )}:${pad(date.getSeconds())}`
}

function targetNames(task: PublishTask): string {
  return task.targets.map((target) => target.environmentName).join('、') || '—'
}

function senderText(task: PublishTask): string {
  return `${task.sender.operator || '未知'} @ ${task.sender.hostname || '未知主机'}`
}

function assigneeText(task: PublishTask): string {
  if (task.assignee.type === 'public') return '公开发'
  const who = [task.assignee.operator, task.assignee.hostname].filter(Boolean).join(' @ ')
  return `指定客户端${who ? `：${who}` : ''}`
}

function runnerText(task: PublishTask): string {
  if (!task.runner) return '—'
  return `${task.runner.operator || '未知'} @ ${task.runner.hostname || '未知主机'}`
}

function sendModeText(task: PublishTask): string {
  return task.sender.sendMode === 'local' ? '本地发送（本地构建）' : '远程发送（远程构建）'
}

function previewTask(task: PublishTask): void {
  void queueStore.previewTask(task.id)
}

function togglePreview(task: PublishTask): void {
  if (queueStore.previewTaskId === task.id) {
    queueStore.clearPreview()
    return
  }
  previewTask(task)
}

const totalCount = computed(() => queueStore.allTasks.length)
const mineCount = computed(() => queueStore.myTasks.length)

/** 手动调整任务状态（仅在「全部任务」提供）：目标状态选择与提交中标记 */
const adjustTarget = reactive<Record<string, PublishTaskStatus | ''>>({})
const adjustBusyId = ref('')

function adjustOptions(task: PublishTask): PublishTaskStatus[] {
  return (['published', 'success', 'failed'] as PublishTaskStatus[]).filter(
    (status) => status !== task.status
  )
}

async function applyStatus(task: PublishTask): Promise<void> {
  const target = adjustTarget[task.id]
  if (!target) {
    setNotice('请先在「调整状态」中选择目标状态', false)
    return
  }
  const label = statusLabel(target)
  const warn =
    target === 'published'
      ? '将重置为「发布」重新进入排队，等待执行方领取（若原执行方仍在执行，可能重复执行）。'
      : `将手动标记为「${label}」，之后的执行结果不再写入。`
  if (!window.confirm(`确认把任务「${task.projectName} ${task.branch}」调整为「${label}」？\n${warn}`)) {
    return
  }
  adjustBusyId.value = task.id
  try {
    const result = await queueStore.updateTaskStatus(task.id, target)
    if (result.ok) {
      setNotice(result.message || '任务状态已更新', true)
      adjustTarget[task.id] = ''
    } else {
      setNotice(result.message || '调整任务状态失败', false)
    }
  } catch (err) {
    setNotice(`调整任务状态失败：${err instanceof Error ? err.message : String(err)}`, false)
  } finally {
    adjustBusyId.value = ''
  }
}
</script>

<template>
  <div class="overlay" @click.self="close">
    <div class="modal" style="width: 920px; max-width: 96vw">
      <div class="modal-head">
        发布任务面板
        <span class="x" @click="close">×</span>
      </div>

      <div class="modal-body pq-body">
        <!-- 领取设置 -->
        <div class="switch-row pq-listener">
          <div class="sw-text">
            <b>开启任务领取</b>
            <span>
              开启后本机会在配置服务器登记为可领取客户端，并按间隔拉取任务清单；本名客户端只作为发布方
            </span>
          </div>
          <div class="pq-interval">
            <span class="hint">拉取间隔</span>
            <input v-model.number="intervalSec" type="number" min="3" max="300" />
            <span class="hint">秒</span>
          </div>
          <ToggleSwitch v-model="listenerEnabled" />
          <button class="btn sm primary" :disabled="saving" @click="saveListener">
            {{ saving ? '保存中...' : '保存' }}
          </button>
        </div>

        <div class="pq-local-line">
          <span class="hint">
            本机：{{ local?.operator || '未知' }} @ {{ local?.hostname || '未知主机' }} ·
            标识 {{ (local?.agentId || '').slice(0, 8) }}
            <template v-if="local?.listener.enabled"> · 任务领取已开启</template>
            <template v-else> · 任务领取未开启</template>
          </span>
          <span class="spacer"></span>
          <button class="btn sm" :disabled="queueStore.loading" @click="queueStore.refresh()">
            {{ queueStore.loading ? '刷新中...' : '刷新' }}
          </button>
        </div>

        <div
          v-if="notice"
          class="hint"
          :style="{ color: noticeOk ? 'var(--success)' : 'var(--danger)', marginTop: '6px' }"
        >
          {{ notice }}
        </div>
        <div v-if="snapshot && !snapshot.ok" class="warn-box" style="margin-top: 8px">
          {{ snapshot.message || '无法读取服务器任务清单' }}
        </div>

        <!-- 在线执行端 -->
        <div class="pq-section-title">
          在线执行端（已开启任务领取的客户端）
          <span class="hint">{{ onlineAgents.length }} / {{ agents.length }} 在线</span>
        </div>
        <div v-if="onlineAgents.length === 0" class="hint pq-empty-line">
          还没有客户端在服务器登记任务领取。请在要执行的客户端打开本面板，开启「任务领取」。
        </div>
        <div v-else class="pq-agents">
          <div
            v-for="agent in onlineAgents"
            :key="agent.agentId"
            class="pq-agent"
            :class="{ online: agent.online }"
          >
            <span class="pq-dot"></span>
            <b>{{ agent.operator || '未知' }} @ {{ agent.hostname || '未知主机' }}</b>
            <span class="hint">
              {{ agent.online ? '在线' : '离线' }} · 间隔 {{ agent.pollIntervalSec }}s · 最近心跳
              {{ formatTime(agent.lastSeenAt) }}
            </span>
          </div>
        </div>

        <!-- 任务列表 -->
        <div class="pq-section-title pq-tasks-title">
          <span>任务列表</span>
          <div class="pq-tabs">
            <button class="btn sm" :class="{ primary: tab === 'all' }" @click="tab = 'all'">
              全部任务（{{ totalCount }}）
            </button>
            <button class="btn sm" :class="{ primary: tab === 'mine' }" @click="tab = 'mine'">
              我发布的（{{ mineCount }}）
            </button>
          </div>
        </div>

        <div v-if="tasks.length === 0" class="empty">
          {{ tab === 'mine' ? '还没有你发布的发布任务' : '任务清单为空' }}
          <br /><b>点击「发布任务」创建第一条任务</b>
        </div>

        <div v-else class="pq-list">
          <div v-for="task in tasks" :key="task.id" class="pq-task">
            <div class="pq-task-head">
              <span class="pq-status" :class="statusClass(task.status)">
                {{ statusLabel(task.status) }}
              </span>
              <b class="pq-project">{{ task.projectName }}</b>
              <span class="mono pq-branch">{{ task.branch }}</span>
              <span v-if="task.commit" class="mono hint">{{ task.commit.slice(0, 8) }}</span>
              <span class="spacer"></span>
              <span class="hint">{{ sendModeText(task) }} · {{ formatTime(task.requestedAt) }}</span>
            </div>

            <div class="pq-meta">
              <span><em>环境</em>{{ targetNames(task) }}</span>
              <span><em>发布人</em>{{ senderText(task) }}</span>
              <span><em>接收</em>{{ assigneeText(task) }}</span>
              <span v-if="task.storedOn.configServer && task.sender.sendMode === 'remote'">
                <em>存放</em>{{ task.storedOn.configServer }}
              </span>
            </div>

            <div v-if="task.note" class="pq-note">备注：{{ task.note }}</div>

            <div v-if="task.status === 'running' && task.runner" class="pq-meta">
              <span><em>执行方</em>{{ runnerText(task) }}</span>
              <span><em>领取时间</em>{{ formatTime(task.runner.claimedAt) }}</span>
            </div>

            <div v-if="task.status === 'success'" class="pq-result ok">
              <span><em>执行方</em>{{ runnerText(task) }}</span>
              <span v-if="task.result?.releaseName"><em>版本</em>{{ task.result.releaseName }}</span>
              <span v-if="task.finishedAt"><em>完成时间</em>{{ formatTime(task.finishedAt) }}</span>
              <span v-if="task.result?.message" class="pq-result-msg">
                {{ task.result.message }}
              </span>
            </div>

            <div v-if="task.status === 'failed'" class="pq-result fail">
              <span><em>执行方</em>{{ runnerText(task) }}</span>
              <span v-if="task.finishedAt"><em>失败时间</em>{{ formatTime(task.finishedAt) }}</span>
              <span class="pq-result-msg">
                {{ task.result?.message || '未记录失败原因' }}
              </span>
            </div>

            <div v-if="task.manualAdjust" class="pq-manual">
              手动调整：{{ statusLabel(task.manualAdjust.from) }} → {{ statusLabel(task.status) }}
              （{{ task.manualAdjust.by }}，{{ formatTime(task.manualAdjust.at) }}）
            </div>

            <div class="pq-task-actions">
              <button class="btn sm" @click="togglePreview(task)">
                {{
                  queueStore.previewTaskId === task.id
                    ? '收起本地可执行性'
                    : '本地可执行性'
                }}
              </button>
              <template v-if="tab === 'all'">
                <span class="spacer"></span>
                <select v-model="adjustTarget[task.id]" class="pq-status-select">
                  <option value="">调整状态…</option>
                  <option v-for="option in adjustOptions(task)" :key="option" :value="option">
                    {{ statusLabel(option) }}
                  </option>
                </select>
                <button
                  class="btn sm"
                  :disabled="adjustBusyId === task.id || !adjustTarget[task.id]"
                  @click="applyStatus(task)"
                >
                  {{ adjustBusyId === task.id ? '调整中...' : '应用' }}
                </button>
              </template>
            </div>

            <div
              v-if="queueStore.previewTaskId === task.id"
              class="pq-preview"
              :class="queueStore.preview?.ok ? 'ok' : 'fail'"
            >
              <template v-if="queueStore.previewLoading">正在计算本地可执行性...</template>
              <template v-else-if="queueStore.preview">
                <b>{{ queueStore.preview.ok ? '本机可以执行' : '本机不能执行' }}</b>
                <span v-if="!queueStore.preview.ok">：{{ queueStore.preview.reason }}</span>
                <div
                  v-for="detail in queueStore.preview.details"
                  :key="detail.environmentName"
                  class="pq-preview-line"
                >
                  {{ detail.environmentName }}：{{ detail.ok ? '可执行' : detail.reason }}
                </div>
              </template>
            </div>
          </div>
        </div>
      </div>

      <div class="modal-foot">
        <span class="hint">
          任务状态：发布（待领取）→ 执行中 → 完成 / 失败；失败会记录原因。「全部任务」可手动调整状态。
        </span>
        <span class="spacer"></span>
        <button class="btn primary" @click="close">关闭</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pq-body {
  max-height: 70vh;
  overflow-y: auto;
}
.pq-listener {
  align-items: center;
  flex-wrap: wrap;
}
.pq-interval {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.pq-interval input {
  width: 64px;
  text-align: center;
}
.pq-local-line {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.pq-section-title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 14px 0 8px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text);
}
.pq-empty-line {
  margin-bottom: 6px;
}
.pq-agents {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pq-agent {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg-subtle);
  font-size: 12px;
}
.pq-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--text-dim, #888);
  flex-shrink: 0;
}
.pq-agent.online .pq-dot {
  background: var(--success, #3fb950);
}
.pq-agent:not(.online) {
  opacity: 0.65;
}
.pq-tasks-title {
  justify-content: space-between;
}
.pq-tabs {
  display: flex;
  gap: 6px;
}
.pq-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.pq-task {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  background: var(--bg-subtle);
}
.pq-task-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.pq-project {
  font-size: 13px;
}
.pq-branch {
  font-size: 12px;
  color: var(--text);
}
.pq-status {
  display: inline-block;
  min-width: 44px;
  text-align: center;
  padding: 2px 8px;
  border-radius: 10px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid transparent;
}
.pq-status.published {
  color: #c9a227;
  border-color: rgba(201, 162, 39, 0.4);
  background: rgba(201, 162, 39, 0.12);
}
.pq-status.running {
  color: #3b8eea;
  border-color: rgba(59, 142, 234, 0.4);
  background: rgba(59, 142, 234, 0.12);
}
.pq-status.success {
  color: var(--success, #3fb950);
  border-color: rgba(63, 185, 80, 0.4);
  background: rgba(63, 185, 80, 0.12);
}
.pq-status.failed {
  color: var(--danger, #f85149);
  border-color: rgba(248, 81, 73, 0.4);
  background: rgba(248, 81, 73, 0.12);
}
.pq-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  margin-top: 6px;
  font-size: 12px;
  color: var(--text-dim);
}
.pq-meta em,
.pq-result em {
  font-style: normal;
  color: var(--text-dim);
  margin-right: 4px;
}
.pq-note {
  margin-top: 6px;
  font-size: 12px;
  color: var(--text-dim);
}
.pq-result {
  margin-top: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 12px;
}
.pq-result.ok {
  background: rgba(63, 185, 80, 0.08);
}
.pq-result.fail {
  background: rgba(248, 81, 73, 0.08);
  color: var(--danger, #f85149);
}
.pq-result-msg {
  flex-basis: 100%;
  word-break: break-word;
  color: var(--text);
}
.pq-result.fail .pq-result-msg {
  color: var(--danger, #f85149);
}
.pq-task-actions {
  margin-top: 8px;
  display: flex;
  align-items: center;
  gap: 6px;
}
.pq-status-select {
  padding: 3px 6px;
  font-size: 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  color: var(--text);
}
.pq-manual {
  margin-top: 6px;
  font-size: 12px;
  color: var(--text-dim);
}
.pq-preview {
  margin-top: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  font-size: 12px;
  background: rgba(128, 128, 128, 0.08);
}
.pq-preview.ok {
  color: var(--success, #3fb950);
}
.pq-preview.fail {
  color: var(--danger, #f85149);
}
.pq-preview-line {
  margin-top: 4px;
  color: var(--text);
}
</style>
