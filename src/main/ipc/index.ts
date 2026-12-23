import { registerDeployIpc } from './deploy'
import { registerDialogIpc } from './dialog'
import { registerGitIpc } from './git'
import { registerNotifyIpc } from './notify'
import { registerProjectIpc } from './project'
import { registerServerIpc } from './server'
import { registerTeamRepoIpc } from './team-repo'
import { registerUpdateIpc } from './update'

export function registerIpc(): void {
  registerProjectIpc()
  registerServerIpc()
  registerDeployIpc()
  registerGitIpc()
  registerTeamRepoIpc()
  registerDialogIpc()
  registerUpdateIpc()
  registerNotifyIpc()
}
