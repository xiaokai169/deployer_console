<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { GitBranchOption } from '@shared/types'
import { useProjectStore } from '../stores/project'
import { useQueueStore } from '../stores/queue'

const store = useProjectStore()
const queueStore = useQueueStore()

const project = computed(() => store.current)
const environments = computed(() => project.value?.environments ?? [])

const branches = ref<GitBranchOption[]>([])
const branch = ref('')
const branchLoading = ref(false)
const branchError = ref('')
const selectedEnvIds = ref<string[]>([])
const note = ref('')
const sendMode = ref<'local' | 'remote'>('remote')
const assigneeType = ref<'public' | 'specific'>('public')
const assigneeAgentId = ref('')
const submitting = ref(false)
const notice = ref('')
const noticeOk = ref(false)

const agents = computed(() => queueStore.agents)

const onlineAgents = computed(() => {
  const now = Date.now()
  return agents.value.filter((agent) => {
    const last = Date.parse(agent.lastSeenAt || '')
    if (!Number.isFinite(last)) return false
    const ttl = Math.max(60_000, (agent.pollIntervalSec || 15) * 3000)
    return now - last <= ttl
  })
})

const canSubmit = computed(() => {
  if (!project.value) return false
  if (selectedEnvIds.value.length === 0) return false
  if (!branch.value.trim()) return false
  if (sendMode.value === 'remote' && assigneeType.value === 'specific' && !assigneeAgentId.value) {
    return false
  }
  return !submitting.value
})

function parseBranchList(raw: string): string[] {
  return (raw || '')
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

async function loadBranches(): Promise<void> {
  const current = project.value
  const projectId = store.currentId
  if (!current || !projectId) return
  branchLoading.value = true
  branchError.value = ''
  branches.value = []
  try {
    const remotes = await window.api.listRemoteBranches(projectId)
    branches.value = remotes
    if (remotes.length === 0) {
      branchError.value = '未找到远程分支，请先在 Git 面板刷新远程'
    }
    const configured = [
      ...current.environments
        .filter((env) => selectedEnvIds.value.includes(env.id))
        .map((env) => (env.gitBranch || '').trim()),
      ...current.environments.map((env) => (env.gitBranch || '').trim()),
      ...parseBranchList(current.gitWatch.branches)
    ].filter(Boolean)
    const preferred =
      configured.find((name) => remotes.some((item) => item.name === name)) ||
      remotes[0]?.name ||
      configured[0] ||
      ''
    if (!branch.value) branch.value = preferred
  } catch (err) {
    branchError.value = err instanceof Error ? err.message : String(err)
  } finally {
    branchLoading.value = false
  }
}

function defaultEnvironmentIds(): string[] {
  if (store.publishEnvironmentIds.length > 0) return [...store.publishEnvironmentIds]
  if (store.activeEnvironmentId) return [store.activeEnvironmentId]
  return []
}

watch(
  () => store.publishTaskDialogOpen,
  (open) => {
    if (!open) return
    note.value = ''
    notice.value = ''
    noticeOk.value = false
    sendMode.value = 'remote'
    assigneeType.value = 'public'
    assigneeAgentId.value = ''
    branch.value = ''
    selectedEnvIds.value = defaultEnvironmentIds()
    void loadBranches()
    void queueStore.refresh()
  }
)

function toggleEnv(id: string): void {
  if (selectedEnvIds.value.includes(id)) {
    selectedEnvIds.value = selectedEnvIds.value.filter((item) => item !== id)
  } else {
    selectedEnvIds.value = [...selectedEnvIds.value, id]
  }
}

function close(): void {
  store.closePublishTaskDialog()
}

function setNotice(text: string, ok: boolean): void {
  notice.value = text
  noticeOk.value = ok
}

async function submit(): Promise<void> {
  const current = project.value
  if (!current) return
  if (selectedEnvIds.value.length === 0) {
    setNotice('请至少选择一个目标环境', false)
    return
  }
  if (!branch.value.trim()) {
    setNotice('请填写要发布的分支', false)
    return
  }
  if (sendMode.value === 'remote' && assigneeType.value === 'specific' && !assigneeAgentId.value) {
    setNotice('请选择要指定的客户端', false)
    return
  }
  submitting.value = true
  try {
    const result = await queueStore.enqueue({
      projectId: current.id,
      environmentIds: selectedEnvIds.value,
      branch: branch.value.trim(),
      note: note.value.trim() || undefined,
      sendMode: sendMode.value,
      assigneeType: sendMode.value === 'remote' ? assigneeType.value : 'public',
      assigneeAgentId:
        sendMode.value === 'remote' && assigneeType.value === 'specific'
          ? assigneeAgentId.value
          : undefined
    })
    if (!result.ok) {
      setNotice(result.message, false)
      return
    }
    close()
    store.openQueueDialog()
  } catch (err) {
    setNotice(err instanceof Error ? err.message : String(err), false)
  } finally {
    submitting.value = false
  }
}

function agentLabel(agent: { operator: string; hostname: string; agentId: string }): string {
  return `${agent.operator || '未知'} @ ${agent.hostname || agent.agentId.slice(0, 8)}`
}
</script>

<template>
  <div class="overlay" @click.self="close">
    <div class="modal" style="width: 640px">
      <div class="modal-head">
        新建发布任务
        <span class="x" @click="close">×</span>
      </div>

      <div class="modal-body">
        <div v-if="!project" class="empty">暂无项目</div>
        <template v-else>
          <div class="hint" style="margin-bottom: 12px">
            发布任务会写入配置服务器的任务清单。开启了「任务领取」、且本机具备该项目配置、本地仓库与
            目标服务器凭据的客户端，会自动认领并执行；同一任务只有先领取的客户端执行。
          </div>

          <div class="field-row">
            <div class="field">
              <label>项目</label>
              <div class="pt-value">{{ project.name }}</div>
            </div>
          </div>

          <div class="field-row">
            <div class="field">
              <label>目标环境（可多选）</label>
              <div v-if="environments.length === 0" class="hint">项目还没有环境</div>
              <div v-else class="pt-env-list">
                <label
                  v-for="env in environments"
                  :key="env.id"
                  class="pt-env-item"
                  :class="{ on: selectedEnvIds.includes(env.id) }"
                >
                  <input
                    type="checkbox"
                    :checked="selectedEnvIds.includes(env.id)"
                    @change="toggleEnv(env.id)"
                  />
                  <span>{{ env.name }}</span>
                </label>
              </div>
            </div>
          </div>

          <div class="field-row">
            <div class="field">
              <label>发布分支</label>
              <input
                v-model="branch"
                list="pt-branch-options"
                class="mono"
                type="text"
                :placeholder="branchLoading ? '正在读取远程分支…' : '例如 main'"
              />
              <datalist id="pt-branch-options">
                <option v-for="item in branches" :key="item.name" :value="item.name" />
              </datalist>
              <div v-if="branchError" class="hint">{{ branchError }}</div>
            </div>
          </div>

          <div class="field-row">
            <div class="field">
              <label>发送方式</label>
              <div class="pt-radio-row">
                <label class="pt-radio" :class="{ on: sendMode === 'remote' }">
                  <input v-model="sendMode" type="radio" value="remote" />
                  <span>
                    <b>远程发送</b>
                    <em>写入配置服务器任务清单，等待在线客户端领取执行</em>
                  </span>
                </label>
                <label class="pt-radio" :class="{ on: sendMode === 'local' }">
                  <input v-model="sendMode" type="radio" value="local" />
                  <span>
                    <b>本地发送</b>
                    <em>本机直接执行，记录在本机任务列表，不写入服务器清单</em>
                  </span>
                </label>
              </div>
            </div>
          </div>

          <template v-if="sendMode === 'remote'">
            <div class="field-row">
              <div class="field">
                <label>接收范围</label>
                <div class="pt-radio-row">
                  <label class="pt-radio" :class="{ on: assigneeType === 'public' }">
                    <input v-model="assigneeType" type="radio" value="public" />
                    <span>
                      <b>公开发</b>
                      <em>任何开启了任务领取且具备条件的客户端都可领取</em>
                    </span>
                  </label>
                  <label class="pt-radio" :class="{ on: assigneeType === 'specific' }">
                    <input v-model="assigneeType" type="radio" value="specific" />
                    <span>
                      <b>指定客户端</b>
                      <em>只有选中的已登记客户端可以领取</em>
                    </span>
                  </label>
                </div>
              </div>
            </div>

            <div v-if="assigneeType === 'specific'" class="field-row">
              <div class="field">
                <label>指定客户端</label>
                <select v-model="assigneeAgentId">
                  <option value="">请选择已登记的客户端</option>
                  <option v-for="agent in agents" :key="agent.agentId" :value="agent.agentId">
                    {{ agentLabel(agent) }}{{
                      onlineAgents.some((item) => item.agentId === agent.agentId)
                        ? '（在线）'
                        : '（离线）'
                    }}
                  </option>
                </select>
                <div v-if="agents.length === 0" class="hint">
                  服务器上还没有已登记的客户端，请先在其它客户端开启「任务领取」
                </div>
              </div>
            </div>
          </template>

          <div class="field-row">
            <div class="field">
              <label>备注（可选）</label>
              <input v-model="note" type="text" placeholder="例如：修复首页样式" />
            </div>
          </div>

          <div
            v-if="notice"
            class="hint"
            :style="{ color: noticeOk ? 'var(--success)' : 'var(--danger)', marginTop: '10px' }"
          >
            {{ notice }}
          </div>
        </template>
      </div>

      <div class="modal-foot">
        <span class="spacer"></span>
        <button class="btn" :disabled="submitting" @click="close">取消</button>
        <button class="btn primary" :disabled="!canSubmit" @click="submit">
          {{ submitting ? '提交中...' : '提交发布任务' }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pt-value {
  font-size: 12.5px;
  color: var(--text);
  padding: 4px 0;
}
.pt-env-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.pt-env-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  cursor: pointer;
  font-size: 12.5px;
  background: var(--bg-subtle);
}
.pt-env-item.on {
  border-color: var(--accent, var(--primary));
}
.pt-radio-row {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.pt-radio {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  cursor: pointer;
  background: var(--bg-subtle);
}
.pt-radio.on {
  border-color: var(--accent, var(--primary));
}
.pt-radio b {
  display: block;
  font-weight: 500;
  font-size: 12.5px;
}
.pt-radio em {
  display: block;
  font-style: normal;
  font-size: 11px;
  color: var(--text-dim);
  margin-top: 2px;
}
</style>
