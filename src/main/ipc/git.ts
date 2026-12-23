import { app, ipcMain } from 'electron'
import type { CleanWorkspaceResult, GitMergePayload } from '@shared/types'
import { configStore } from '../services/config-store'
import { getWorkspaceStatus, removeWorkspace, workspaceDir } from '../services/git-workspace'
import { gitWatcher } from '../services/git-watcher'
import {
  cherryPickCommits,
  getEnvironmentGitStatus,
  listGitBranches,
  listRemoteBranches,
  mergeGitBranch,
  previewGitMerge,
  pullEnvironment
} from '../services/git-repo'

export function registerGitIpc(): void {
  ipcMain.handle('git:status', (_event, projectId: string) => gitWatcher.getStatus(projectId))
  ipcMain.handle('git:check', (_event, projectId: string) => gitWatcher.checkNow(projectId))
  ipcMain.handle('git:probe', (_event, projectId: string) => gitWatcher.probeProject(projectId))

  ipcMain.handle(
    'git:envStatus',
    (_event, projectId: string, environmentId: string, limit?: number) =>
      getEnvironmentGitStatus(projectId, environmentId, limit)
  )
  ipcMain.handle(
    'git:pull',
    (_event, projectId: string, environmentId: string, all: boolean) =>
      pullEnvironment(projectId, environmentId, Boolean(all))
  )
  ipcMain.handle('git:branches', (_event, projectId: string) => listGitBranches(projectId))
  ipcMain.handle('git:remoteBranches', (_event, projectId: string) =>
    listRemoteBranches(projectId)
  )
  ipcMain.handle(
    'git:mergePreview',
    (_event, projectId: string, source: string, target: string, preferRemote?: boolean) =>
      previewGitMerge(projectId, source, target, preferRemote !== false)
  )
  ipcMain.handle('git:merge', (event, payload: GitMergePayload) =>
    mergeGitBranch(payload, event.sender)
  )
  ipcMain.handle(
    'git:cherryPick',
    (_event, projectId: string, environmentId: string, shas: string[]) =>
      cherryPickCommits(projectId, environmentId, shas)
  )

  ipcMain.handle('git:workspace', async (_event, projectId: string) => {
    const project = configStore.getProjectRaw(projectId)
    if (!project) return { path: '', exists: false }
    return getWorkspaceStatus(project.localPath, workspaceDir(app.getPath('userData'), project.id))
  })

  ipcMain.handle(
    'git:cleanWorkspace',
    async (_event, projectId: string): Promise<CleanWorkspaceResult> => {
      const project = configStore.getProjectRaw(projectId)
      if (!project) return { ok: false, message: '项目不存在' }
      try {
        await removeWorkspace(
          project.localPath,
          workspaceDir(app.getPath('userData'), project.id)
        )
        return { ok: true, message: '部署工作区已清理' }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    }
  )
}
