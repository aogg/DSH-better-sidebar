/**
 * 「用户执行日志」的客户端数据面：页内共享存储 + commands.execLog 路由的
 * 上报/拉取封装。写入方是终端 chunk 里的 CmdRunView（生命周期上报），读取方
 * 是 core bundle 里的 CommandHistoryView（执行历史 tab 的用户执行分区）——
 * 两个模块副本必须看到同一份状态，所以存储挂页内共享通道
 * （shared-state.ts 的 sharedSlot，op-counts/terminal-cwd-seed 同款先例）。
 *
 * 刷新模型（绝无轮询）：
 * - 同一页面内：CmdRunView 每次上报立即写本 store 并通知订阅者——执行历史
 *   tab 的行即时落格（「执行中」→ 终态的实时刷新走这里）；
 * - 跨页面/跨窗口：挂载首拉 `commands.execLog list`（服务端 settings blob 是
 *   权威），叠加既有 useSessionOps 帧驱动的重拉（CommandHistoryView 原有的
 *   WS 桥，不新增任何计时器）。
 *
 * 上报失败静默降级（计划书明确）：日志是旁路，绝不让它打断执行主流程——
 * 路由失败只留在 console（可诊断），本地 store 的乐观更新照常生效。
 */
import { sharedSlot } from './shared-state.ts'
import { api } from './api.ts'
import type { ExecLogRow, ExecLogUpdateInput } from '../exec-log.ts'

export type { ExecLogRow } from '../exec-log.ts'

/** update 补丁（id 由参数单带，不进补丁对象——spread 时不得覆盖定位键）。 */
type ExecLogPatch = Omit<ExecLogUpdateInput, 'id'>

/** 页内共享的存储形状（sharedSlot 复位函数每次 apply 都建新实例）。 */
interface ExecLogSharedState {
  /** id → 行（跨会话；视图按 sessionId 过滤）。 */
  rows: Map<string, ExecLogRow>
  /** 版本号：useSyncExternalStore 的快照值。 */
  version: number
  listeners: Set<() => void>
}

const state = sharedSlot<ExecLogSharedState>('exec-log-store', () => ({
  rows: new Map<string, ExecLogRow>(),
  version: 0,
  listeners: new Set<() => void>(),
}))

/** 行的时间轴值（列表排序用）：终态行用结束时间，执行中用开始时间。 */
export function execLogRowTimeOf(row: ExecLogRow): number {
  return row.finishedAt ?? row.startedAt
}

function notify(): void {
  state.version += 1
  for (const listener of [...state.listeners]) listener()
}

/** store 版本（useSyncExternalStore 的 getSnapshot）。 */
export function execLogVersionOf(): number {
  return state.version
}

/** 订阅 store 变化（返回 disposer）。 */
export function subscribeExecLog(listener: () => void): () => void {
  state.listeners.add(listener)
  return () => { state.listeners.delete(listener) }
}

/** 某会话的用户执行行（新→旧，与库写入序一致）。 */
export function execLogRowsOf(sessionId: string): ExecLogRow[] {
  return [...state.rows.values()].filter(row => row.sessionId === sessionId)
}

/** 全量替换某会话的行（list 首拉/重拉时用；其他会话的行不动）。 */
export function resetExecLogRows(sessionId: string, rows: readonly ExecLogRow[]): void {
  for (const [id, row] of [...state.rows]) {
    if (row.sessionId === sessionId) state.rows.delete(id)
  }
  for (const row of rows) state.rows.set(row.id, row)
  notify()
}

/** 插入/替换一行（append 响应回填）。 */
export function upsertExecLogRow(row: ExecLogRow): void {
  state.rows.set(row.id, row)
  notify()
}

/** 归并一行的一个终态补丁（乐观更新 + 响应回填共用）。 */
export function patchExecLogRow(id: string, patch: Partial<ExecLogRow>): void {
  const current = state.rows.get(id)
  if (current === undefined) return
  state.rows.set(id, { ...current, ...patch })
  notify()
}

/** 清掉某会话的全部用户行（clear 的乐观更新；服务端仍以路由结果为准）。 */
export function dropSessionExecLogRows(sessionId: string): void {
  let changed = false
  for (const [id, row] of [...state.rows]) {
    if (row.sessionId === sessionId) {
      state.rows.delete(id)
      changed = true
    }
  }
  if (changed) notify()
}

/* ── 路由封装（上报 / 拉取；失败静默降级） ───────────────────────────── */

/** 拉某会话的用户执行行入库（挂载首拉与显式刷新走这里）。 */
export async function pullExecLogRows(sessionId: string): Promise<void> {
  const value = await api.commandsExecLog({ op: 'list', sessionId })
  // append 的响应是整行、list 的响应是列表；list 调用按形状收窄（脏数据按空处理）。
  const view = isExecLogRow(value) ? { rows: [], capped: false } : value
  resetExecLogRows(sessionId, view.rows)
}

/** append 响应的收窄：append 回整行、其余 op 回列表形状（按有没有 id 判）。 */
function isExecLogRow(value: ExecLogRow | { rows: ExecLogRow[]; capped: boolean }): value is ExecLogRow {
  return typeof (value as ExecLogRow).id === 'string'
}

/**
 * append 一条 `running` 行：服务端铸 id，回整行入库。返回行 id（拿不到时
 * undefined——后续终态没有定位键，本次执行不落终态，可容忍）。
 */
export function reportExecLogAppend(input: {
  sessionId: string
  source: ExecLogRow['source']
  name: string
  commandline: string
  workdir?: string
}): Promise<string | undefined> {
  return api.commandsExecLog({ op: 'append', ...input })
    .then((value) => {
      if (!isExecLogRow(value)) return undefined
      upsertExecLogRow(value)
      return value.id
    })
    .catch((error: unknown) => {
      // 上报失败静默降级：日志是旁路（计划书），不阻塞执行主流程。
      console.error('[dsh-better-sidebar] exec-log append failed:', error)
      return undefined
    })
}

/** 归并一个终态补丁：先乐观更新本地 store（行即时落格），再把补丁发给服务端。 */
export function reportExecLogUpdate(id: string, patch: ExecLogPatch): void {
  // 本地补丁只取 store 形状认识的字段（null 语义 = 清除，不在本地展开）。
  const local: Partial<ExecLogRow> = {}
  if (patch.status !== undefined) local.status = patch.status
  if (typeof patch.exitCode === 'number') local.exitCode = patch.exitCode
  if (typeof patch.finishedAt === 'number') local.finishedAt = patch.finishedAt
  if (typeof patch.outputTail === 'string') {
    local.outputTail = patch.outputTail
    local.truncated = patch.truncated === true
  }
  patchExecLogRow(id, local)
  void api.commandsExecLog({ op: 'update', id, ...patch }).catch((error: unknown) => {
    console.error('[dsh-better-sidebar] exec-log update failed:', error)
  })
}

/** 清空某会话的用户执行行（乐观 + 服务端）。 */
export function reportExecLogClear(sessionId: string): void {
  dropSessionExecLogRows(sessionId)
  void api.commandsExecLog({ op: 'clear', sessionId }).catch((error: unknown) => {
    console.error('[dsh-better-sidebar] exec-log clear failed:', error)
  })
}
