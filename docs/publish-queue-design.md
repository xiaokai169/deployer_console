# 发布任务方案（桌面端分布式发布 / 回滚）

> 状态：已实施（M1–M3），待联调验收
> 日期：2026-12-23
> 修订：2026-12-24 — 改为服务器单文件任务清单；新增客户端领取登记、公开发 / 指定客户端、本地 / 远程发送、领取冲突提示
> 适用范围：Deploye 桌面端 + 团队配置仓库（SSH 服务器）

## 1. 背景

当前架构：

- 每个桌面端本地保存项目配置（`userData/deploye.json`），包含本地目录、构建命令、环境、服务器连接与**本机保存的凭据**。
- 「团队配置仓库」把项目配置加密后放到配置服务器 `~/.deploye-config/<项目名>.json`（`src/main/services/team-repo.ts`，算法见 `src/main/services/transfer-crypto.ts`），`meta` 明文、其余 AES-256-GCM 密文，**不包含任何密码/密钥**。
- 发布由桌面端本地执行：本地构建 → 快照 → 打包 → SFTP 上传 → 远端解压 → `ln -sfn` 切 `current` → 钩子（`src/main/services/deploy-engine.ts`、`src/main/services/remote-deployer.ts`）。
- 回滚是纯远端操作：`ln -sfn <旧版本> current` + 回滚钩子（`remote-deployer.ts:635-675`）。

已评估并放弃的备选方案：在配置服务器上另起网页控制台。放弃原因：服务端没有源码/构建工具链、共享配置不含凭据、需要额外部署进程。

**本方案**：全部保持桌面端应用，借助已有的团队配置仓库 SSH 目录作为轻量分布式任务清单：

1. 任意客户端创建「发布任务」（谁发布、什么项目、什么分支、到什么环境、备注），可选择**发送方式**（本地发送 / 远程发送，表示领取方如何构建发布）与**接收范围**（公开发 / 指定客户端）。两种发送方式都写入配置服务器上的**唯一任务清单文件** `queue/tasks.json`，由开启了任务领取的客户端认领执行。
2. 客户端有「开启任务领取」开关。开启后在该服务器登记自己为可领取任务的执行端（`queue/agents.json`），并按配置间隔（秒）拉取其所配置项目的服务器任务清单。
3. 领取到状态为「发布」的任务且匹配自己（公开发，或指定了本客户端）后，**先把清单中的任务状态原子改为「执行中」**；若改状态时发现已是「执行中」，说明有人先一步接取，**提示并停止执行**（谁先改到谁执行）。
4. 执行成功或失败后更新清单状态为「完成」/「失败」，失败必须记录原因。
5. 发布方可在本机看到自己发布的任务：谁发布、状态、成功还是失败及原因。

## 2. 设计目标 / 非目标

目标：

- 服务端零安装、零进程：只依赖配置仓库所在 SSH 服务器的文件系统 + 原子操作。
- 复用现有能力：团队仓库 SSH 连接、`.deploye.lock` 锁模型、独立工作区（worktree）构建、跨机器去重、钉钉通知、发布历史。
- 服务器上一份**任务清单文件**统一存放所有任务记录与状态（发布 / 执行中 / 完成 / 失败）。
- 记录了「谁发布」「在哪个服务器发送 / 任务存到哪个服务器」「被谁领取」「成功/失败及原因」。
- 同一任务只执行一次：先改状态者先执行；冲突方收到提示并停止。
- 幂等：重复领取 / 重复执行不会重复上线。

非目标（第一版不做）：

- 服务端构建；网页控制台。
- 修改共享项目配置、删除版本等队列之外的操作。
- 远程取消正在执行中的任务。
- 指定客户端之间的自动改派（指定客户端离线时任务保持「发布」，由发布方重新发布）。

## 3. 总体流程

```
发起方客户端                         配置仓库服务器（SSH）                    执行方客户端
   │ 1. 新建发布任务                       │                                     │
   │    选项目/分支/环境/备注               │                                     │
   │    选发送方式：本地 / 远程              │                                     │
   │    选接收范围：公开 / 指定客户端         │                                     │
   │   （远程发送）2. 加锁写入 tasks.json ──▶│ tasks.json: status=发布             │
   │                                         │◀─ 3. 开启「任务领取」，登记 agents ─│
   │                                         │◀─ 4. 每 N 秒拉取任务清单 ───────────│
   │                                         │      5. 匹配（公开发 / 指定自己）     │
   │                                         │◀─ 6. 加锁：发布→执行中（原子）       │
   │                                         │     6'. 失败：已是执行中 → 提示停止  │
   │                                         │      7. deploy-engine worktree 构建发布│
   │                                         │◀─ 8. 加锁：执行中→完成/失败+原因 ────│
   │◀──── 9. 本机看到自己发布的任务状态 ──────│                                     │
```

## 4. 服务器存储布局

在团队配置仓库目录（默认 `~/.deploye-config`）下新增 `queue/`。`listTeamProjects()` 只扫描顶层 `*.json`（`team-repo.ts:161-182`），子目录不影响现有功能。

```
~/.deploye-config/
├─ <项目>.json                     # 既有：加密的项目配置（不变）
└─ queue/
   ├─ tasks.json                   # 唯一任务清单：所有任务记录与状态
   ├─ agents.json                  # 已开启「任务领取」的客户端登记（谁可领取）
   └─ .lock/                       # 写锁目录（mkdir 原子创建），保护两个文件的读改写
```

- `tasks.json`：`{ version, updatedAt, tasks: PublishTask[] }`，记录全部任务与状态；建议按 `requestedAt` 保留最近 N 条（见 §14）。
- `agents.json`：`{ version, updatedAt, agents: QueueAgent[] }`，登记开启领取的客户端，供发布时选择「指定客户端」和面板展示在线执行端。
- `.lock/`：写锁。任何对 `tasks.json` / `agents.json` 的读改写都必须在持锁期间完成；只读（拉取列表）无需加锁（写入用 tmp + `mv` 原子替换，读到的永远是完整文件）。
- 每个客户端「配置的项目的服务器」可能不同：同一台客户端会按项目所属配置服务器分组拉取／登记（按服务器连接去重）。

## 5. 数据模型

### 5.1 任务与状态

```ts
/** 用户可见状态：发布 → 执行中 → 完成 / 失败 */
export type TaskStatus = 'published' | 'running' | 'success' | 'failed'
// 中文显示：published=已发布（待领取） running=执行中 success=完成 failed=失败

export interface PublishTaskTarget {
  environmentName: string
  /** resolveDeployRoot 后的部署根目录绝对路径（见 src/shared/paths.ts） */
  rootDir: string
  serverHost?: string
  serverUser?: string
}

/** 任务由谁、以何种方式发送 */
export interface PublishTaskSender {
  operator: string
  hostname: string
  /** 客户端稳定标识（machineId，便于绑定指定领取方） */
  machineId?: string
  /** local = 本地发送（领取方本机工作区本地构建发布）；remote = 远程发送（领取方独立工作区远程构建发布） */
  sendMode: 'local' | 'remote'
}

/** 接收范围：公开发，或指定某个已登记的客户端 */
export interface PublishTaskAssignee {
  type: 'public' | 'specific'
  /** specific 时必填：对应 agents.json 中的 agentId */
  agentId?: string
  operator?: string
  hostname?: string
}

export interface PublishTask {
  version: 1
  id: string
  /** 稳定标识：共享配置文件名的 slug（见 §8.1 稳定标识） */
  projectKey: string
  projectName: string
  branch: string
  /** 发起方解析到的提交 SHA；为空时由执行方 fetch 后解析分支最新提交 */
  commit?: string
  targets: PublishTaskTarget[]
  status: TaskStatus
  /** 谁发布的、怎么发送的 */
  sender: PublishTaskSender
  /** 任务存到了哪个服务器（配置仓库所在服务器 + 目录） */
  storedOn: {
    configServer: string   // 服务器显示名或 user@host:port
    host: string
    repoDir: string        // 如 ~/.deploye-config
  }
  assignee: PublishTaskAssignee
  requestedAt: string
  updatedAt: string
  note?: string

  /** 领取 / 执行信息（进入执行中后写入） */
  runner?: {
    agentId?: string
    operator: string
    hostname: string
    claimedAt: string
    /** 执行中定时刷新（心跳），用于失联判断 */
    lastHeartbeatAt?: string
  }
  finishedAt?: string
  /** 结果：完成 / 失败都写；失败必须写 message 记录原因 */
  result?: {
    releaseName?: string
    commit?: string
    message?: string
    skipped?: string[]
  }
}
```

### 5.2 客户端领取登记（agents）

```ts
export interface QueueAgent {
  agentId: string            // 客户端稳定标识（machineId 的 slug 化）
  operator: string
  hostname: string
  machineId?: string
  pollIntervalSec: number    // 该客户端的拉取间隔
  /** 每次拉取/心跳刷新；超过 3 个轮询周期视为离线 */
  lastSeenAt: string
  version?: string
  /** 声明可参与发布的项目（projectKey），便于面板展示与筛选 */
  projectKeys?: string[]
}

export interface TaskListFile {
  version: 1
  updatedAt: string
  tasks: PublishTask[]
}

export interface AgentsFile {
  version: 1
  updatedAt: string
  agents: QueueAgent[]
}
```

### 5.3 发送方式（领取方的构建方式）

`sendMode` 是任务里的「发送方式」，指示领取任务的客户端如何执行（两种都是队列任务，都写入服务器任务清单，都需要选择接收范围）：

- `local`（本地发送）：领取方用本机工作区（当前代码）本地构建并发布（`deploy-engine` 不传 `source`，按本机工作区构建）；
- `remote`（远程发送）：领取方拉取远程分支提交，在独立工作区（worktree）远程构建并发布（`source.mode = 'worktree'`）。

旧版本残留的本机任务记录（`localTasks`）仅用于面板展示，不再产生新记录。

## 6. 原子操作协议

所有远端命令复用 `src/main/utils/shell.ts` 的 `shq` / `pjoin` 转义规则；SSH 连接复用团队仓库配置（`configStore.getTeamRepo()` + `resolveRepoConnection`，见 `team-repo.ts:45-85`）。

### 6.0 写锁（保护 tasks.json / agents.json）

单文件清单的并发安全靠**锁目录 + 原子替换**：

1. 加锁：`mkdir queue/.lock`（`mkdir` 是原子操作，已存在则失败）。
   - 失败则短暂等待（如 100–200ms 随机抖动）后重试，最多重试约 5 秒。
   - 锁目录 mtime 超过 30 秒视为异常残留（持锁方崩溃），可 `rmdir` 后重试。
2. 持锁期间：读取最新 `tasks.json`（或 `agents.json`）→ 在内存中判断 / 修改 → 写 `<file>.tmp` → `mv <file>.tmp <file>`（同文件系统 rename 原子）→ 释放锁 `rmdir queue/.lock`。
3. 必须保证异常路径也释放锁（shell trap 或 finally）。
4. 只读拉取可不加锁，文件通过 rename 替换不会读半截。

### 6.1 登记与心跳（领取执行方）

- 客户端配置：全局「开启任务领取」开关 + 拉取间隔（默认 15 秒，建议范围 5–120 秒）。
- 开关开启时（以及每次拉取时）登记到其配置项目所在的服务器：
  - 加锁 → 在 `agents.json` 中按 `agentId` 新增/更新 `{ operator, hostname, pollIntervalSec, lastSeenAt, projectKeys }` → 写回 → 解锁。
- 开关关闭时停止拉取与心跳，从登记中移除（或等待超时判离线，第一版建议直接移除）。
- 只有开启领取的客户端才会登记与拉取；未开启的客户端只作为发布方使用。

### 6.2 创建发布任务（发起方）

1. 选择项目 → 目标环境（可多个）→ 备注；发布分支按项目配置推导（所选环境 `gitBranch` → 项目 `gitWatch.branches` 第一项 → 本机当前分支），无需手选；commit 自动取本地跟踪分支。
2. 选择**发送方式**：本地发送 / 远程发送（指示领取方本地构建 / 远程构建）。
3. 选择**接收范围**：公开发 / 指定客户端（下拉来自对应服务器 `agents.json` 中在线的登记项）。
4. 记录 `sender`（operator、hostname、machineId、sendMode）与 `storedOn`（配置服务器信息 + repoDir）。
5. 远程发送：加锁 → 读 `tasks.json` → 追加新任务（`status: 'published'`，`id` = UUID）→ 写回 → 解锁。同一目标不要求入队互斥（由领取时目标互斥保证，见 §8.2）；也可在入队时提示已有同目标任务。
6. 两种发送方式都写入服务器 `tasks.json`；本地发送只是让领取方以本机工作区构建发布。
7. 本机面板展示「我发布的任务」：谁发布、项目/分支/环境、状态、结果/失败原因。

### 6.3 拉取、匹配与领取（执行方）

每次拉取（一个 SSH 会话内批量完成）：

1. 刷新 `agents.json` 心跳（`lastSeenAt`）。
2. 读取 `tasks.json`。
3. 筛选候选：`status === 'published'` 且 `assignee` 匹配本机（`public` 或 `agentId === 本机 agentId`）。
4. 逐条做本地准入匹配（§8），不匹配则跳过（不认领、不改状态）。
5. 认领（临界区）：
   - 加锁 → **重新读取** `tasks.json` 找到该任务：
     - 若状态已是「执行中」或「完成/失败」→ 说明**有人先一步接取了任务**，提示并停止本次执行（若其它客户端已领取执行中，界面/系统通知提示「任务已被 xx 接取，本机停止执行」）；
     - 若本机无准入条件 → 跳过；
     - 若同目标（`rootDir` + projectKey）存在其它 `running` 任务 → 跳过，等待下次拉取；
     - 否则：`status = 'running'`，写 `runner { agentId, operator, hostname, claimedAt, lastHeartbeatAt }`，`updatedAt` → 写回 → 解锁。
   - 退出码/结果成功才算抢到；只有抢到者执行。
6. 启动执行心跳：每 30 秒刷新该任务的 `runner.lastHeartbeatAt`（加锁写回）。
7. 调用 `deploy-engine` 执行发布（§9）。
8. 完成后（临界区）：加锁 → 更新任务 `status = 'success' | 'failed'`、`finishedAt`、`result`（失败必须写 `message`）、`commit`、`releaseName` → 写回 → 解锁。
   - 写回失败时重试；重跑由执行前去重兜底（§9、§10）。

一次拉取只认领一条，串行执行；执行期间不再领取新任务（全局串行，见 §14 待确认）。

### 6.4 冲突处理（谁先谁做）

- 领取通过锁内「读最新 → 检查状态 → 发布→执行中」完成：两个客户端同时领取同一任务时，只有一个能把状态从 `published` 改为 `running`。
- 后者在锁内看到状态已为 `running` → **提示「有人先一步接取了任务，本机停止执行」**，不再执行，也不修改任务。
- 同一目标的多条任务：领取时检查同目标是否有其它 `running` 任务，避免并发部署同一目标；无则执行（先领取者先做）。

### 6.5 执行中失联（可选健壮性）

- 客户端执行期间每 30 秒刷新 `runner.lastHeartbeatAt`。
- 若某个 `running` 任务的 `lastHeartbeatAt`（缺失时用 `claimedAt`）超过租约（建议 10 分钟）且无更新，任何拉取到该任务的客户端可在锁内将其标记为 `failed`，`result.message` 记录「执行方失联」，并更新 `finishedAt`，便于发布方看到并重新发布。第一版不自动重试。

## 7. 状态机

```
published（发布）──领取（发布→执行中，原子）──▶ running（执行中）
                                                    │
                                    ┌───────────────┴───────────────┐
                                    ▼                               ▼
                             success（完成）                  failed（失败，记录原因）
```

- 只有这四个状态；失败记录 `result.message`，保留在清单中。
- 领取冲突：尝试把「发布」改为「执行中」时发现已是「执行中」（或终态）→ 提示「有人先一步接取了任务，本机停止执行」，不执行、不改记录。
- 队列面板展示任务列表（状态、谁发布、谁领取、结果 / 失败原因）；状态变更通过 IPC 事件 `queue:changed` 推送到渲染层（可选轮询兜底）。

## 8. 执行方匹配与准入规则（关键）

### 8.1 稳定标识问题（必须先解决）

已知：`buildImportedProject()` 导入共享配置时会**重新生成项目 ID、环境 ID、服务器 ID**（`src/main/services/project-import.ts:47-97`），重名还会改项目名（`xxx（导入）`）。所以任务**不能用本地 id 匹配**。

方案：

- 在共享文件 `meta` 增加 `key`（= `slugify(project.name)`，与文件名一致）。
- 导入时把 `meta.key` 存到本地 `Project` 新增可选字段 `teamKey`（创建/发布时也写入）。
- 任务里带 `projectKey`（来自 `teamKey`，旧数据回退 `slugify(project.name)`）。
- 匹配优先级：
  1. 本地项目 `teamKey === task.projectKey`；
  2. 回退 `slugify(localProject.name) === task.projectKey` 或 `localProject.name === task.projectName`；
  3. 环境匹配要求：环境名一致 **且** 本地按 `resolveDeployRoot` 解析出的根目录与 `target.rootDir` 完全一致（字符串 trim 尾斜杠后比较）；`serverHost`/`serverUser` 若任务中有值也需一致。
- 多候选仍无法唯一确定 → 跳过并记录原因，不认领。

### 8.2 准入条件（全部满足才认领）

1. **接收范围匹配**：`assignee.type === 'public'`，或 `assignee.agentId === 本机 agentId`。
2. **本地有项目配置**（§8.1 匹配成功）。
3. **环境存在且目标匹配**（`resolveDeployRoot` 根目录 = 任务 rootDir）。
4. **本机有仓库**：`project.localPath` 是存在的目录且为 git 仓库（可复用 `gitTopLevel`/`readLocalGitInfo`，`src/main/utils/git.ts`）。
5. **本机具备目标服务器凭据**：
   - 环境 `serverId` 对应的本机服务器存在；
   - `authType === 'key'`：`privateKeyPath` 展开 `~` 后文件存在（`expandHome`，`ssh-client.ts:12-17`）；
   - `authType === 'password'`：`configStore.getSecret(server.id).password` 存在。
   - 共享配置不含凭据（既有安全设计），没有凭据的客户端直接跳过，留给其他在线客户端。
6. **commit 可解析**：
   - 任务带 `commit`：本机已有该对象，或认领后先 `git fetch <remote> <branch>`（`GIT_TERMINAL_PROMPT=0`，超时如 60s）后存在（`git cat-file -e <sha>^{commit}`）；仍不存在 → 记失败（消息写明 fetch 失败/提交不存在）。
   - 任务无 `commit`：用 `resolveRemoteBranchCommit`（`git-workspace.ts`，已用于自动发布）解析远程分支最新提交。
7. **目标未在执行中**：同目标（projectKey + rootDir）没有其它 `running` 任务（锁内检查）。
8. **本机没有正在执行的任务**：`deployEngine.isRunning(projectId)` 为 false；建议第一版整个客户端同一时刻只执行一条队列任务（认领一条并等待完成后再拉取下一条），避免多个重构建同时压机器。

### 8.3 跳过不认领的情况

- 不在接收范围（指定了别人）/ 本地没有该项目 / 环境不匹配 / 无本地仓库 / 无凭据 → 不认领，不改状态（其他客户端可能可以）。
- 可在任务面板用一个「本地可执行性」提示帮助排查（对当前客户端计算匹配结果，不落盘）。
- 若任务一直无人认领，会保持「发布」状态；面板应展示在线执行端（agents）与任务状态。

## 9. 执行发布（复用 deploy-engine）

认领成功后直接调用现有引擎（`deployEngine.start(payload, sender)`，`deploy-engine.ts:1491`）：

```ts
await deployEngine.start(
  {
    kind: 'deploy',
    projectId: localProject.id,
    environmentIds: matchedEnvironmentIds,
    trigger: 'queue', // 新增触发类型
    gitRef: { branch: task.branch, commit: resolvedCommit },
    source: { mode: 'worktree', commit: resolvedCommit, branch: task.branch }
  },
  sender ?? null
)
```

要点：

- `source.mode === 'worktree'` 且带合法 commit 时，引擎直接使用该 commit 在独立工作区构建（`deploy-engine.ts:206-236`），不改动本机分支与工作区，正好满足"别人发起的发布"场景；构建前复制 `.env` 等、锁文件变化自动安装依赖等既有逻辑（`git-workspace.ts`）自动生效。
- 远程发送任务强制 worktree（独立工作区按提交构建），不要求执行方工作区 HEAD 在目标提交上；本地发送任务按执行方本机工作区构建发布（不传 source）。
- **需要给引擎补完成回调**：目前 `DeployEngineRegistry.start` 只有内部 `onFinished`（`deploy-engine.ts:1490-1525`），队列执行器需要知道任务结束与结果（成功/失败、消息、`releaseName`、commit）：
  - 方案 A（推荐）：`start` 增加可选 `onComplete?: (state: JobState, info: { releaseName?: string }) => void` 或返回一个在任务结束时 resolve 的 Promise（只对队列调用方使用，不影响渲染层逻辑）；
  - 引擎结果文本 `发布完成：N 个目标，版本 <releaseName>` 已含版本名，可在引擎内部保存 `lastReleaseName` 供读取。
- **去重条件扩展**：`doDeploy` 的自动去重目前仅在 `this.state.trigger === 'auto'` 时启用（`deploy-engine.ts:588`）。扩展为 `trigger === 'auto' || trigger === 'queue'`，这样重复/重抢的任务在目标已在同 commit 时跳过并视为成功。
- **类型扩展**：
  - `JobTrigger = 'manual' | 'auto' | 'queue'`（`src/shared/types.ts:180`）；
  - `FlowRecord.trigger` 同步（旧记录缺省按手动处理，界面展示"队列触发"）；
  - 钉钉通知 `buildJobMessage` 中「触发：…」区分「队列」。
- 执行失败/异常 → 更新任务状态为 `failed`，`result.message` 记录失败原因，保留记录；不自动重试。
- 引擎本身的 `notifyJobFinished`、`FlowRecord`、发布历史、快照、目标 `.deploye.lock` 全部照常工作，无需重做。

## 10. 回滚

- 不经过任务队列。保持现有 `RollbackDialog` → `rollbackRemote` 流程（`src/main/services/deploy-engine.ts` kind=`rollback`、`remote-deployer.ts:635-675`）：选环境、选版本、确认、切 `current`、执行回滚钩子。
- 任何本地有项目配置与目标服务器凭据的客户端都可以直接回滚。
- 与队列发布互斥：回滚同样需要目标根目录 `.deploye.lock`（`doRollback` 已有），发布执行中的目标会被锁挡住；反之亦然。
- 可选增强（后续）：回滚结果也写一条任务/审计记录。

## 11. 代码接入点与改动清单

### 11.1 主进程（新增）

| 文件 | 内容 |
| --- | --- |
| `src/main/services/task-queue.ts` | 队列存储与协议：`updateTasks`（加锁读改写 tasks.json）、`readTasks`、`readAgents`、`registerAgent`（加锁更新 agents.json）、`enqueueTask`、`listTasks`、`claimTask`（加锁：发布→执行中，冲突返回原因）、`heartbeatTask`、`completeTask`（加锁：执行中→完成/失败）、`markStaleFailed`、`matchLocalProject`；内部复用团队仓库连接解析（可把 `team-repo.ts` 的 `resolveRepoConnection`/`resolveBaseDir` 导出来复用） |
| `src/main/services/task-listener.ts` | 全局监听器：领取开关、拉取间隔定时器、登记/心跳、按项目所属服务器分组拉取、匹配与认领、冲突提示、单条串行执行、调用 `deployEngine.start` 并等待完成、更新任务状态、异常退避；参照 `git-watcher.ts` 的生命周期模式（`start/stop/reload`、`activeWebContents()` 广播日志） |
| `src/main/ipc/queue.ts` | IPC：`queue:enqueue`、`queue:list`（含我发布的任务）、`queue:getListener`、`queue:saveListener`（开关+间隔）、`queue:listAgents`、`queue:previewLocal`（本地匹配预览） |

### 11.2 主进程（修改）

| 文件 | 改动 |
| --- | --- |
| `src/shared/types.ts` | 新增 `PublishTask*`、`TaskStatus`、`QueueAgent`、`TaskListFile`、`AgentsFile`、`QueueListenerConfig`（enabled、intervalSec）、队列列表返回类型；`JobTrigger` 增加 `'queue'`；`Project` 增加可选 `teamKey?: string`；`ShareMeta`/共享格式（`team-repo.ts` 内定义）meta 增加 `key`；`DeployeApi` 增加队列相关方法 |
| `src/main/services/team-repo.ts` | 发布配置时 `meta.key = slugify(name)`；`fetchTeamProject(s)` 将 `meta.key` 写入导入项目的 `teamKey`；导出连接/目录解析辅助函数供 task-queue 复用 |
| `src/main/services/config-store.ts` | `PersistedData` 增加 `queueListener?: QueueListenerConfig`（enabled、intervalSec）与 `machineId`/本机任务记录；读写方法 |
| `src/main/services/deploy-engine.ts` | 完成回调/`lastReleaseName`；去重条件扩展到 queue；FlowRecord trigger 支持 queue（与 notify 文案） |
| `src/main/services/notify.ts` | 触发来源标签增加「队列」；冲突提示（可选系统通知） |
| `src/main/index.ts` | `app.whenReady` 中启动 `taskListener`（类似 `gitWatcher.start()`） |
| `src/main/ipc/index.ts`、`src/preload/index.ts` | 注册队列 IPC 与 preload 方法/事件订阅（`onQueueChanged`） |

### 11.3 渲染层（新增/修改）

| 文件 | 改动 |
| --- | --- |
| `src/renderer/src/components/PublishBar.vue` | 新增「发布任务」按钮（打开发布任务对话框，默认当前项目/已选环境） |
| `src/renderer/src/components/PublishTaskDialog.vue`（新） | 发布任务：选择环境、备注（发布分支按项目配置自动确定）；**发送方式**（本地发送=领取方本地构建 / 远程发送=领取方远程构建）；**接收范围**（公开发 / 指定客户端，下拉来自已登记客户端）；提交调用 `queue:enqueue` |
| `src/renderer/src/components/PublishQueueDialog.vue`（新） | 任务面板：**「开启任务领取」开关与拉取间隔（秒）**、在线执行端（agents）、任务列表（我的任务 / 全部任务）（状态=发布/执行中/完成/失败、谁发布、谁领取、分支、commit、时间、结果/failed 原因）、本地可执行性预览；订阅 `queue:changed` 刷新 |
| `src/renderer/src/components/TopBar.vue` | 入口按钮「发布任务」（可选带任务数量角标） |
| `src/renderer/src/stores/project.ts` 或新 `queue.ts` | 队列状态 store（可选） |

### 11.4 文档

- `README.md`：新增「发布任务（队列）」章节，说明领取开关与登记、任务清单结构、公开发/指定客户端、本地/远程发送、凭据要求、状态与失败记录、冲突行为。

## 12. 边界情况与风险

| 场景 | 处理 |
| --- | --- |
| 两个客户端同时领取同一任务 | 锁目录串行化「发布→执行中」；只有先抢到者成功执行，后者看到「执行中」→ 提示「有人先一步接取了任务」并停止 |
| 任务已是完成/失败，某客户端又尝试领取 | 锁内检查状态不为「发布」→ 跳过，不重复执行 |
| 指定了某个客户端，但该客户端离线/未登记 | 任务保持「发布」；发布方可在面板看到在线执行端与任务状态，重新发布或改选公开发 |
| 多任务同目标（projectKey + rootDir） | 领取时锁内检查无其它 `running` 任务；有则跳过等待（先领取者先做） |
| 执行方构建中途崩溃 | `running` 的 `lastHeartbeatAt` 超租约（建议 10 分钟）→ 其它客户端/本机下次拉取判 `failed` 并记录「执行方失联」；不自动重试，发布方重新发布 |
| 成功后状态写回前崩溃 | 执行前目标 `.deploy.json` commit 去重（扩展到 queue）跳过部署并记成功 |
| 写回 tasks.json 失败 | 重试；下次拉取发现 running 超时 → 走失联逻辑或 commit 去重兜底 |
| 锁目录残留（持锁方崩溃） | 锁 mtime > 30 秒 → `rmdir` 后重试 |
| 客户端缺少项目配置/凭据/本地仓库 | 不认领，不改状态；面板显示在线执行端，必要时提示原因 |
| 执行方 fetch 不到 commit | 记 `failed`，`result.message` 写明 fetch 失败/提交不存在 |
| 执行方本地配置与发起方不一致 | 用 `rootDir` + 环境名 + 服务器信息校验目标；构建用执行方本地配置 |
| 队列发布与手动发布/自动发布/回滚并发 | 目标根目录 `.deploye.lock` 兜底（所有路径都经过它） |
| 共享文件名与本地改名 | 依赖 `teamKey`；旧导入数据无 `teamKey` 时回退 slug/name 匹配并在面板提示 |
| 多人重复发布相同 commit | 目标 `.deploy.json` commit 去重（扩展到 queue）跳过并记成功 |
| 任务记录的「谁发布 / 存在哪个服务器」 | `sender` 与 `storedOn` 写入任务；发布方面板按本机 `machineId`/operator 过滤展示自己发布的任务 |
| 安全 | 能写团队仓库 SSH 的人本来就具备发任务的权限；任务只包含意图（项目/环境/分支/commit），不含可执行脚本；钩子仍来自执行方本地配置 |
| 离线状态 | 领取依赖桌面端运行；应用关闭即不拉取，agents 心跳超时判离线。面板显示在线执行端列表 |
| tasks.json 体积增长 | 保留最近 N 条 / 按时间清理（见 §14） |

## 13. 实施里程碑

**M1 — 任务清单与协议（main 层，无 UI）**
- `shared/types.ts` 新类型；`team-repo.ts` 暴露连接解析 + meta.key；`config-store.ts` 监听配置与 machineId；`task-queue.ts` 锁目录 + 单文件清单读写（enqueue/list/claim/heartbeat/complete/registerAgent）与本地匹配。
- 可用单测/脚本模拟两台机器目录验证锁与状态转换的原子性。

**M2 — 领取执行器**
- `task-listener.ts`：领取开关/轮询、登记与心跳、按服务器分组拉取、匹配、锁内认领、冲突提示、调 `deployEngine`、写回成功/失败与原因。
- `deploy-engine.ts`：完成回调、`lastReleaseName`、去重条件、trigger 类型；`notify.ts` 文案；`main/index.ts` 启动。
- IPC + preload：队列 API 与 `queue:changed` 事件。

**M3 — UI**
- 「发布任务」按钮 + 对话框（分支/环境/发送方式/接收范围）；任务面板（领取开关+间隔、在线执行端、我的任务/全部任务列表、状态与失败原因、本地可执行性）；TopBar 入口。

**M4 — 联调与验收**
验收用例：
1. A 远程发送公开任务 → `tasks.json` 出现「发布」；B 开启领取并登记 → 领取改「执行中」→ 成功改「完成」；A 面板看到自己发布的成功。
2. 两个 B 同时领取同一任务 → 只有一个成功；另一个提示「有人先一步接取了任务」并停止。
3. A 指定客户端 B 发布 → 只有 B 领取，C 跳过。
4. 执行失败 → 状态「失败」且记录失败原因；发布方可见。
5. 未开启领取的客户端不登记、不拉取。
6. 本地发送任务 → 领取方在本机工作区本地构建并发布；仍写入服务器 tasks.json 并进入任务状态流转。
7. 同目标已有「执行中」任务 → 其它任务不认领（等待）。
8. 执行中断网/崩溃 → 超时判失败并记录原因，可重新发布。
9. 队列发布进行中在本机点回滚/手动发布 → 被目标锁拒绝；反之亦然。
10. 钉钉通知、发布历史、快照、独立工作区行为正常；回滚功能照常（不经队列）。

## 14. 待确认问题（实施前拍板）

1. 「指定客户端」的语义：指定一个**已登记的客户端（agentId）**领取（本方案默认），还是指定发送者身份？
2. 「本地发送 / 远程发送」语义已确认：均为队列任务，表示领取方本地构建 / 远程构建，均需选择接收范围。
3. 拉取间隔默认值（建议 15 秒）与范围（5–120 秒）？
4. 「发布」状态是否需要允许取消（要加 canceled 状态）？（当前状态集固定为 发布/执行中/完成/失败）
5. 同目标互斥粒度：领取时按部署根目录 `rootDir` 互斥（本方案默认），还是允许同一目标并发（靠 `.deploye.lock` 兜底）？
6. `tasks.json` 保留策略：最近 200 条 / 成功保留 30 天、失败保留 90 天（建议）？
7. 领取冲突提示的形式：界面 toast + 系统通知，还是仅面板提示？
8. 失败/完成是否发钉钉通知（当前执行结果通知沿用）？
9. 单客户端并发：全局串行（推荐）还是按项目并行？
10. `trigger` 的中文文案：手动 / Git 自动 / 队列。
