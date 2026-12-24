<script setup lang="ts">
import { computed } from 'vue'
import type { EnvironmentConfig } from '@shared/types'
import { useProjectStore } from '../stores/project'
import { useJobStore } from '../stores/job'
import { profileKeyOf } from '../utils/profile'
import ProgressBar from './ProgressBar.vue'

const store = useProjectStore()
const jobStore = useJobStore()

const project = computed(() => store.current)
const busy = computed(() => jobStore.running)

const targets = computed<EnvironmentConfig[]>(() => {
  const current = project.value
  if (!current) return []
  return current.environments.filter((env) => store.publishEnvironmentIds.includes(env.id))
})

/** 目标环境的构建配置签名，相同签名会共用一份产物 */
const profileGroups = computed(() => {
  const current = project.value
  if (!current) return [] as string[][]
  const map = new Map<string, string[]>()
  for (const env of targets.value) {
    const key = profileKeyOf(current, env)
    map.set(key, [...(map.get(key) ?? []), env.name])
  }
  return Array.from(map.values())
})

const sharedCount = computed(
  () => profileGroups.value.filter((group) => group.length > 1).length
)

function runPreflight(): void {
  void jobStore.start('preflight', store.publishEnvironmentIds)
}

function runBuild(): void {
  const ids =
    store.publishEnvironmentIds.length > 0
      ? store.publishEnvironmentIds
      : store.activeEnvironmentId
        ? [store.activeEnvironmentId]
        : []
  void jobStore.start('build', ids)
}

function runSnapshot(): void {
  store.openSnapshotDialog()
}

function runPublish(): void {
  store.openPublishDialog('deploy', 'local')
}

function runRemotePublish(): void {
  store.openPublishDialog('deploy', 'remote')
}

function runRetry(): void {
  void jobStore.retry()
}

function runRollback(): void {
  if (!store.activeEnvironmentId) {
    jobStore.pushLocal('WARN', '请先在左侧选择一个环境')
    return
  }
  store.openRollbackDialog()
}

function runPublishTask(): void {
  store.openPublishTaskDialog()
}
</script>

<template>
  <div class="publish-bar">
    <div class="publish-targets">
      <span class="pb-label">本次发布</span>
      <template v-if="targets.length > 0">
        <span
          v-for="environment in targets"
          :key="environment.id"
          class="target-chip"
          :title="`${environment.name} · ${environment.rootDir || '未配置目录'}`"
          @click="store.selectEnvironment(environment.id)"
        >
          {{ environment.name }}
        </span>
      </template>
      <span v-else class="hint">未勾选环境，请在左侧勾选要发布的目标</span>
      <span class="spacer"></span>
      <span v-if="sharedCount > 0" class="pb-warn" title="这些环境构建配置相同，会共用一份产物">
        {{ sharedCount }} 组环境共用产物
      </span>
    </div>

    <div class="publish-actions">
      <button class="btn sm" :disabled="busy || !project" @click="runPreflight">预检</button>
      <button class="btn sm" :disabled="busy || !project" @click="runBuild">仅构建</button>
      <button
        class="btn sm"
        :disabled="busy || !project"
        title="从历史产物快照发布，不会读取本地 dist"
        @click="runSnapshot"
      >
        选快照发布
      </button>
      <button
        class="btn sm warn"
        :disabled="busy || !store.activeEnvironmentId"
        title="选择远端历史版本回滚，默认上一个版本"
        @click="runRollback"
      >
        回滚
      </button>
      <button
        class="btn sm"
        :disabled="!project"
        title="创建发布任务，由具备该项目配置、仓库与凭据的在线客户端领取执行"
        @click="runPublishTask"
      >
        发布任务
      </button>
      <span class="spacer"></span>
      <button
        v-if="busy"
        class="btn sm danger"
        :disabled="jobStore.canceling"
        @click="jobStore.cancel()"
      >
        {{ jobStore.canceling ? '取消中...' : '取消' }}
      </button>
      <button
        v-else-if="jobStore.canRetry"
        class="btn sm"
        :disabled="!project"
        title="按上一次的任务参数重新执行"
        @click="runRetry"
      >
        重试
      </button>
      <button
        class="btn primary"
        :disabled="busy || !project"
        title="使用当前本地工作区代码构建并发布（包含未提交改动）"
        @click="runPublish"
      >
        本地构建并发布
      </button>
      <button
        class="btn primary"
        :disabled="busy || !project"
        title="拉取远程分支最新提交，在独立工作区构建并发布，不影响本地分支与未提交改动"
        @click="runRemotePublish"
      >
        远程构建并发布
      </button>
    </div>

    <ProgressBar />
  </div>
</template>
