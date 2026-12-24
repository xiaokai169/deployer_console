<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import TopBar from './components/TopBar.vue'
import ProjectList from './components/ProjectList.vue'
import EnvironmentList from './components/EnvironmentList.vue'
import GitPanel from './components/GitPanel.vue'
import PublishBar from './components/PublishBar.vue'
import FlowList from './components/FlowList.vue'
import LogPanel from './components/LogPanel.vue'
import ProjectSettingsDialog from './components/ProjectSettingsDialog.vue'
import EnvironmentSettingsDialog from './components/EnvironmentSettingsDialog.vue'
import SnapshotDialog from './components/SnapshotDialog.vue'
import PublishConfirmDialog from './components/PublishConfirmDialog.vue'
import RollbackDialog from './components/RollbackDialog.vue'
import UpdateDialog from './components/UpdateDialog.vue'
import TeamRepoDialog from './components/TeamRepoDialog.vue'
import NotifyDialog from './components/NotifyDialog.vue'
import PublishTaskDialog from './components/PublishTaskDialog.vue'
import PublishQueueDialog from './components/PublishQueueDialog.vue'
import { useProjectStore } from './stores/project'
import { useJobStore } from './stores/job'
import { useQueueStore } from './stores/queue'
import { useUpdateStore } from './stores/update'

const projectStore = useProjectStore()
const jobStore = useJobStore()
const queueStore = useQueueStore()
const updateStore = useUpdateStore()
const teamOpen = ref(false)
const notifyOpen = ref(false)
const logsOpen = ref(true)

// 日志面板高度：可拖拽调节，记忆在本机
const LOG_HEIGHT_KEY = 'deploye:logHeight'
const LOG_DEFAULT_HEIGHT = 180
const LOG_MIN_HEIGHT = 120

function clampLogHeight(value: number): number {
  const max = Math.max(LOG_MIN_HEIGHT, Math.round(window.innerHeight * 0.7))
  return Math.min(max, Math.max(LOG_MIN_HEIGHT, Math.round(value)))
}

function readLogHeight(): number {
  const stored = Number(localStorage.getItem(LOG_HEIGHT_KEY))
  return Number.isFinite(stored) && stored > 0 ? clampLogHeight(stored) : LOG_DEFAULT_HEIGHT
}

const logHeight = ref(readLogHeight())
let resizingLog = false
let resizeStartY = 0
let resizeStartHeight = 0

function onLogResizeMove(event: MouseEvent): void {
  if (!resizingLog) return
  // 向上拖动（clientY 变小）时增高
  logHeight.value = clampLogHeight(resizeStartHeight + (resizeStartY - event.clientY))
}

function stopLogResize(): void {
  if (!resizingLog) return
  resizingLog = false
  window.removeEventListener('mousemove', onLogResizeMove)
  window.removeEventListener('mouseup', stopLogResize)
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
  localStorage.setItem(LOG_HEIGHT_KEY, String(logHeight.value))
}

function startLogResize(event: MouseEvent): void {
  resizingLog = true
  resizeStartY = event.clientY
  resizeStartHeight = logHeight.value
  document.body.style.cursor = 'row-resize'
  document.body.style.userSelect = 'none'
  window.addEventListener('mousemove', onLogResizeMove)
  window.addEventListener('mouseup', stopLogResize)
}

function resetLogHeight(): void {
  logHeight.value = LOG_DEFAULT_HEIGHT
  localStorage.setItem(LOG_HEIGHT_KEY, String(LOG_DEFAULT_HEIGHT))
}

// 窗口变小时同步收敛高度，避免日志面板占满可用空间
function onWindowResize(): void {
  logHeight.value = clampLogHeight(logHeight.value)
}

let saveTimer: ReturnType<typeof setTimeout> | undefined

watch(
  () => projectStore.current,
  () => {
    if (!projectStore.loaded) return
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      void projectStore.save()
    }, 600)
  },
  { deep: true }
)

// 关闭设置弹窗时立即落盘，不等 600ms 防抖，避免「填完就关」导致配置丢失
watch(
  () => [projectStore.projectSettingsOpen, projectStore.environmentSettingsOpen],
  (now, before) => {
    const closed = now.some((open, index) => before?.[index] === true && open === false)
    if (!closed) return
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = undefined
    }
    void projectStore.save()
  }
)

// 切换项目时加载该项目自己的任务状态：其他项目的任务在后台继续运行，互不影响
watch(
  () => projectStore.currentId,
  (id) => {
    if (id) void jobStore.refreshState(id)
  }
)

onMounted(async () => {
  jobStore.bind()
  queueStore.bind()
  void updateStore.bind()
  window.addEventListener('resize', onWindowResize)
  window.addEventListener('blur', stopLogResize)
  await projectStore.load()
})

onUnmounted(() => {
  jobStore.unbind()
  queueStore.unbind()
  updateStore.unbind()
  window.removeEventListener('resize', onWindowResize)
  window.removeEventListener('blur', stopLogResize)
  stopLogResize()
  if (saveTimer) clearTimeout(saveTimer)
})
</script>

<template>
  <div class="shell">
    <TopBar />

    <div class="main2">
      <aside class="sidebar">
        <ProjectList />
        <EnvironmentList />
        <div class="sidebar-foot">
          <button class="btn sm" @click="projectStore.openProjectSettings()">项目设置</button>
          <button class="btn sm" @click="teamOpen = true">团队配置</button>
          <button class="btn sm" @click="notifyOpen = true">通知设置</button>
        </div>
      </aside>

      <section class="workspace">
        <GitPanel />
        <PublishBar />
        <FlowList />
        <div
          class="log-dock"
          :class="{ collapsed: !logsOpen }"
          :style="logsOpen ? { height: `${logHeight}px` } : undefined"
        >
          <div v-if="!logsOpen" class="log-toggle" @click="logsOpen = true">
            展开发布日志（{{ jobStore.logs.length }}）
          </div>
          <template v-else>
            <div
              class="log-resizer"
              title="拖动调节日志高度，双击恢复默认"
              @mousedown.prevent="startLogResize"
              @dblclick="resetLogHeight"
            ></div>
            <LogPanel @collapse="logsOpen = false" />
          </template>
        </div>
      </section>
    </div>

    <ProjectSettingsDialog />
    <EnvironmentSettingsDialog />
    <SnapshotDialog v-if="projectStore.snapshotDialogOpen" />
    <RollbackDialog v-if="projectStore.rollbackDialogOpen" />
    <PublishConfirmDialog />
    <UpdateDialog />
    <TeamRepoDialog v-model:open="teamOpen" />
    <NotifyDialog v-model:open="notifyOpen" />
    <PublishTaskDialog v-if="projectStore.publishTaskDialogOpen" />
    <PublishQueueDialog v-if="projectStore.queueDialogOpen" />
  </div>
</template>
