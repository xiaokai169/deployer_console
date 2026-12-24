<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useProjectStore } from '../stores/project'
import { useJobStore } from '../stores/job'
import { useQueueStore } from '../stores/queue'
import { useUpdateStore } from '../stores/update'

const projectStore = useProjectStore()
const jobStore = useJobStore()
const queueStore = useQueueStore()
const updateStore = useUpdateStore()

const operator = computed(() => projectStore.operator || '—')

/** 保存状态：「保存中… / 已保存 HH:mm:ss / 保存失败」，让用户能确认配置确实落盘 */
const saveText = computed(() => {
  if (projectStore.saveStatus === 'saving') return '保存中…'
  if (projectStore.saveStatus === 'error') return '保存失败'
  if (!projectStore.lastSavedAt) return ''
  const time = new Date(projectStore.lastSavedAt).toLocaleTimeString('zh-CN', { hour12: false })
  return `已保存 ${time}`
})

const saveTitle = computed(() =>
  projectStore.saveStatus === 'error'
    ? `保存失败：${projectStore.saveError}`
    : '配置修改后会自动保存到本机'
)

const themes = [
  { value: 'forest', label: '森林绿' },
  { value: 'ocean', label: '深海蓝' },
  { value: 'aurora', label: '极光紫' },
  { value: 'amber', label: '琥珀夜' },
  { value: 'light', label: '明亮白' },
  { value: 'indigo', label: '现代靛蓝' },
  { value: 'mono', label: '极简黑白' },
  { value: 'github', label: 'GitHub 深灰' },
  { value: 'nord', label: '北欧极地' },
  { value: 'slate', label: '现代浅灰' }
]

const theme = ref(localStorage.getItem('deploye-theme') || 'forest')

watch(
  theme,
  (value) => {
    document.documentElement.dataset.theme = value
    localStorage.setItem('deploye-theme', value)
  },
  { immediate: true }
)
</script>

<template>
  <div class="topbar">
    <div class="logo">Deploy<span>Console</span></div>
    <div class="spacer"></div>
    <button
      class="queue-chip"
      :class="{ active: queueStore.activeCount > 0 }"
      title="发布任务面板：任务清单、在线执行端与任务领取设置"
      @click="projectStore.openQueueDialog()"
    >
      <span class="queue-chip-dot"></span>
      <span>发布任务</span>
      <b v-if="queueStore.activeCount">{{ queueStore.activeCount }}</b>
    </button>
    <button
      class="update-chip"
      :class="updateStore.tone"
      :title="updateStore.state?.message || '检查更新'"
      @click="updateStore.open = true"
    >
      <span class="update-chip-dot"></span>
      <span>v{{ updateStore.version || '—' }}</span>
      <b v-if="updateStore.badge">{{ updateStore.badge }}</b>
    </button>
    <div class="meta theme-picker">
      主题：
      <select v-model="theme" class="theme-select">
        <option v-for="item in themes" :key="item.value" :value="item.value">
          {{ item.label }}
        </option>
      </select>
    </div>
    <div
      v-if="saveText"
      class="meta save-state"
      :class="projectStore.saveStatus"
      :title="saveTitle"
    >
      {{ saveText }}
    </div>
    <div class="meta">
      状态：<b class="job-status" :class="jobStore.state.status">{{ jobStore.statusText }}</b>
    </div>
    <div class="meta">操作员：<b>{{ operator }}</b></div>
  </div>
</template>

<style scoped>
.queue-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 10px;
  border-radius: 13px;
  border: 1px solid var(--border);
  background: var(--bg-subtle);
  color: var(--text-dim);
  font-size: 11.5px;
  font-family: inherit;
  cursor: pointer;
}
.queue-chip:hover {
  border-color: var(--border-strong);
  color: var(--text);
}
.queue-chip b {
  font-weight: 600;
  color: var(--accent);
}
.queue-chip.active b {
  color: var(--warn);
}
.queue-chip-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-faint);
  flex-shrink: 0;
}
.queue-chip.active .queue-chip-dot {
  background: var(--warn);
}
</style>
