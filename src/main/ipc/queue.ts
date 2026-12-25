import { ipcMain } from 'electron'
import type {
  PublishTaskEnqueuePayload,
  PublishTaskStatus,
  QueueListenerConfig
} from '@shared/types'
import { configStore } from '../services/config-store'
import { taskListener } from '../services/task-listener'
import {
  enqueueTask,
  getQueueSnapshot,
  previewLocalTask,
  updateTaskStatus
} from '../services/task-queue'

/** 发布任务（分布式任务清单）：快照、领取开关、发布任务、本地可执行性预览 */
export function registerQueueIpc(): void {
  ipcMain.handle('queue:getState', () => getQueueSnapshot())
  ipcMain.handle('queue:saveListener', async (_event, config: QueueListenerConfig) => {
    const saved = await configStore.saveQueueListener(config)
    await taskListener.reload()
    return saved
  })
  ipcMain.handle('queue:enqueue', async (_event, payload: PublishTaskEnqueuePayload) => {
    const result = await enqueueTask(payload)
    taskListener.broadcastChanged()
    return result
  })
  ipcMain.handle('queue:previewLocal', (_event, taskId: string) => previewLocalTask(taskId))
  ipcMain.handle('queue:setStatus', async (_event, taskId: string, status: PublishTaskStatus) => {
    const result = await updateTaskStatus(taskId, status)
    if (result.ok) taskListener.broadcastChanged()
    return result
  })
}
