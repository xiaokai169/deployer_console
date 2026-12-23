<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ReleaseInfo } from '@shared/types'
import { useProjectStore } from '../stores/project'
import { useJobStore } from '../stores/job'

const store = useProjectStore()
const jobStore = useJobStore()

const selected = ref<string | null>(null)

const releases = computed(() => store.releases)
const environmentName = computed(() => store.activeEnvironment?.name ?? '未选择环境')
const rollbackable = computed(() => releases.value.filter((release) => !release.current))
const canConfirm = computed(() => Boolean(selected.value) && !jobStore.running)

function formatTime(iso?: string): string {
  if (!iso) return '时间未知'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '时间未知'
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
}

watch(
  () => store.releases,
  (list) => {
    // 默认选中最近的、可回滚的版本，也就是“上一个版本”
    if (selected.value && list.some((release) => release.name === selected.value && !release.current)) {
      return
    }
    selected.value = list.find((release) => !release.current)?.name ?? null
  },
  { immediate: true }
)

function pick(release: ReleaseInfo): void {
  if (release.current) return
  selected.value = release.name
}

function close(): void {
  store.closeRollbackDialog()
}

async function confirm(): Promise<void> {
  const environmentId = store.activeEnvironmentId
  if (!environmentId || !selected.value) return
  const result = await jobStore.start('rollback', [environmentId], selected.value)
  if (result.started) close()
}
</script>

<template>
  <div class="overlay">
    <div class="modal" style="width: 640px">
      <div class="modal-head">
        回滚版本 · {{ environmentName }}
        <span class="x" @click="close">×</span>
      </div>

      <div class="modal-body">
        <div class="hint" style="margin-bottom: 12px">
          选择要回滚到的远端版本，默认选中上一个版本。回滚只切换服务器上的 current 软链，不会重新构建。
        </div>

        <div v-if="store.releasesLoading" class="empty">正在读取远端版本...</div>
        <div v-else-if="store.releasesError" class="empty">{{ store.releasesError }}</div>
        <div v-else-if="releases.length === 0" class="empty">
          暂无发布历史<br /><b>该环境至少发布过一次后才有版本可回滚</b>
        </div>

        <template v-else>
          <div
            v-for="release in releases"
            :key="release.name"
            class="release-item"
            :class="{
              current: release.current,
              picked: selected === release.name,
              selectable: !release.current
            }"
            @click="pick(release)"
          >
            <span class="radio" :class="{ on: selected === release.name }"></span>
            <div class="ver">
              <b class="mono">{{ release.name }}</b>
              <span>
                {{ formatTime(release.mtime)
                }}<template v-if="release.operator"> · {{ release.operator }}</template>
              </span>
            </div>
            <span v-if="release.current" class="cur-tag">当前版本</span>
            <span v-else-if="selected === release.name" class="cur-tag">将回滚到此版本</span>
          </div>

          <div v-if="rollbackable.length === 0" class="warn-box">
            当前没有可回滚的历史版本（只剩当前版本）。可调大环境设置里的「保留版本数」后再发布。
          </div>
        </template>
      </div>

      <div class="modal-foot">
        <span class="hint">保留版本数可在「环境设置」中调整</span>
        <span class="spacer"></span>
        <button class="btn" @click="close">取消</button>
        <button class="btn warn" :disabled="!canConfirm" @click="confirm">
          {{ jobStore.running ? '任务执行中' : '回滚到此版本' }}
        </button>
      </div>
    </div>
  </div>
</template>
