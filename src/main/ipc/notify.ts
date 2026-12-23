import { ipcMain } from 'electron'
import type { NotifyConfig } from '@shared/types'
import { normalizeNotifyConfig } from '@shared/defaults'
import { configStore } from '../services/config-store'
import { sendDingTalkMessage } from '../services/notify'

/** 钉钉群机器人通知：全局配置 + 测试发送 */
export function registerNotifyIpc(): void {
  ipcMain.handle('notify:get', () => configStore.getNotifyConfig())
  ipcMain.handle('notify:save', (_event, config: NotifyConfig) => configStore.saveNotifyConfig(config))
  ipcMain.handle('notify:test', (_event, config?: NotifyConfig) => {
    // 允许用尚未保存的表单配置测试，方便先测后存
    const target = config ? normalizeNotifyConfig(config) : configStore.getNotifyConfig()
    const now = new Date().toLocaleString('zh-CN', { hour12: false })
    return sendDingTalkMessage(
      target,
      'Deploye 钉钉通知测试',
      ['### 通知测试', '> 收到这条消息说明钉钉群机器人配置正常。', `> 时间：${now}`].join('\n')
    )
  })
}
