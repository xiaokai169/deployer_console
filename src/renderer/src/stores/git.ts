import { defineStore } from 'pinia'
import type { EnvironmentGitStatus, GitCommitItem, GitPullResult } from '@shared/types'

/**
 * 当前激活环境的 Git 状态：按「项目::环境」记录 key，
 * 切换环境时旧请求返回不会覆盖新环境的数据。
 */
export const useGitStore = defineStore('git', {
  state: () => ({
    statusKey: '',
    status: null as EnvironmentGitStatus | null,
    loading: false,
    pulling: false,
    error: ''
  }),
  getters: {
    commits(state): GitCommitItem[] {
      return state.status?.commits ?? []
    }
  },
  actions: {
    async load(projectId: string, environmentId: string) {
      const key = `${projectId}::${environmentId}`
      // 切换环境时先清空，避免短暂显示上一个环境的提交
      if (this.statusKey !== key) this.status = null
      this.statusKey = key
      this.loading = true
      this.error = ''
      try {
        const status = await window.api.getEnvironmentGitStatus(projectId, environmentId)
        if (this.statusKey === key) this.status = status
      } catch (err) {
        if (this.statusKey === key) {
          this.error = err instanceof Error ? err.message : String(err)
        }
      } finally {
        if (this.statusKey === key) this.loading = false
      }
    },
    async pull(projectId: string, environmentId: string, all: boolean): Promise<GitPullResult> {
      this.pulling = true
      try {
        return await window.api.pullEnvironment(projectId, environmentId, all)
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      } finally {
        this.pulling = false
      }
    },
    reset() {
      this.statusKey = ''
      this.status = null
      this.loading = false
      this.error = ''
    }
  }
})
