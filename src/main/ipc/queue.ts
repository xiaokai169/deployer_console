import { ipcMain } from 'electron'
import type { PublishTaskEnqueuePayload, QueueListenerConfig } from '@shared/types'
import { configStore } from '../services/config-store'
import { taskListener } from '../services/task-listener'
import { enqueueTask, getQueueSnapshot, previewLocalTask } from '../services/task-queue'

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
    if (result.ok && result.task && result.task.sender.sendMode === 'local') {
      // 本地发送：本机直接执行，不写服务器任务清单
      void taskListener.runLocalTask(result.task)
    }
    taskListener.broadcastChanged()
    return result
  })
  ipcMain.handle('queue:previewLocal', (_event, taskId: string) => previewLocalTask(taskId))
}
