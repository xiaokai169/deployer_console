import { ipcMain } from 'electron'
import type { ServerConfig } from '@shared/types'
import { configStore } from '../services/config-store'
import { testServerConnection, testServerDraft } from '../services/inspect'

/** 全局服务器库：配置一次，所有项目/环境共用 */
export function registerServerIpc(): void {
  ipcMain.handle('server:list', () => configStore.listServers())
  ipcMain.handle('server:save', (_event, server: ServerConfig) => configStore.saveServer(server))
  ipcMain.handle('server:delete', (_event, serverId: string) => configStore.deleteServer(serverId))
  ipcMain.handle('server:test', (_event, serverId: string) => testServerConnection(serverId))
  ipcMain.handle('server:testDraft', (_event, server: ServerConfig) => testServerDraft(server))
}
