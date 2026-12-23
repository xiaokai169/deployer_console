import { ipcMain } from 'electron'
import type { JobStartPayload } from '@shared/types'
import { deployEngine } from '../services/deploy-engine'
import { deleteSnapshot, listSnapshots } from '../services/artifact-store'
import { configStore } from '../services/config-store'
import { listEnvironmentReleases } from '../services/inspect'

export function registerDeployIpc(): void {
  ipcMain.handle('job:start', (event, payload: JobStartPayload) => deployEngine.start(payload, event.sender))
  // 取消 / 查询按项目隔离：一个项目的任务不会影响另一个项目
  ipcMain.handle('job:cancel', (_event, projectId?: string) => deployEngine.cancel(projectId))
  ipcMain.handle('job:state', (_event, projectId?: string) => deployEngine.getState(projectId))
  ipcMain.handle('job:runningProjects', () => deployEngine.getRunningProjectIds())

  ipcMain.handle('environment:releases', (_event, projectId: string, environmentId: string) =>
    listEnvironmentReleases(projectId, environmentId)
  )

  ipcMain.handle('snapshot:list', (_event, projectId: string) => listSnapshots(projectId))
  ipcMain.handle('snapshot:delete', (_event, projectId: string, snapshotId: string) =>
    deleteSnapshot(projectId, snapshotId)
  )
  ipcMain.handle('flow:list', (_event, projectId: string) => configStore.listFlows(projectId))
  ipcMain.handle('flow:clear', (_event, projectId: string) => configStore.clearFlows(projectId))
}
