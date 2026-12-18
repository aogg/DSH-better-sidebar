/**
 * 「用户执行日志」的数据面 spec：服务端纯逻辑（src/exec-log.ts 的形状收窄/
 * 归并/上限淘汰 + 路由工厂的串行写队列）、客户端 store（exec-log-store.ts 的
 * 乐观更新与静默降级）、命令行运行目录解析（commands-open.ts 的
 * workdirFromCommandline）、终端 hold 释放失败的形状识别
 * （terminal-hold-recovery.ts 的 isHoldReleaseFailure）。
 *
 * 全部走内存 fake（settings 面是字面量对象、api 是 spy），无 I/O、无计时器。
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyExecLogOp,
  createExecLogApi,
  emptyExecLogStore,
  EXEC_LOG_MAX_ROWS,
  EXEC_LOG_SETTINGS_KEY,
  EXEC_LOG_TAIL_MAX_CHARS,
  execLogListOf,
  normalizeExecLog,
  type ExecLogOp,
  type ExecLogRow,
  type ExecLogStore,
} from '../src/exec-log.ts'
import {
  execLogRowsOf,
  pullExecLogRows,
  reportExecLogAppend,
  reportExecLogClear,
  reportExecLogUpdate,
  resetExecLogRows,
} from '../src/client/exec-log-store.ts'
import { workdirFromCommandline } from '../src/client/commands-open.ts'
import { isHoldReleaseFailure } from '../src/client/terminal-hold-recovery.ts'
import { api } from '../src/client/api.ts'
import type { HostTerminalViewState } from '../src/client/terminal-client.ts'

const SID = 's1'

/** 造一行（缺省 running、startedAt 由 id 里的数字派生，保证可判定顺序）。 */
function rowOf(id: string, overrides: Partial<ExecLogRow> = {}): ExecLogRow {
  return {
    id,
    sessionId: SID,
    source: 'command',
    name: `cmd ${id}`,
    commandline: `echo ${id}`,
    startedAt: 1_700_000_000_000 + (Number.parseInt(id.replace(/\D/g, ''), 10) || 0),
    status: 'running',
    ...overrides,
  }
}

/** settings 面的内存 fake（get/update 都走同一个文档对象）。 */
function fakeSettingsFace(initial: Record<string, unknown> = {}): {
  face: { get(): { value: Record<string, unknown>; revision: number }; update(patch: Record<string, unknown>): Promise<{ value: Record<string, unknown>; revision: number }> }
  updates: Record<string, unknown>[]
} {
  const document: Record<string, unknown> = { ...initial }
  const updates: Record<string, unknown>[] = []
  return {
    face: {
      get: () => ({ value: document, revision: 1 }),
      update: async (patch) => {
        updates.push(patch)
        Object.assign(document, patch)
        return { value: document, revision: 2 }
      },
    },
    updates,
  }
}

beforeEach(() => {
  resetExecLogRows(SID, [])
  resetExecLogRows('s2', [])
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('normalizeExecLog', () => {
  it('垃圾输入收敛成空库（缺席/非对象/rows 非数组）', () => {
    expect(normalizeExecLog(undefined)).toEqual(emptyExecLogStore())
    expect(normalizeExecLog(null)).toEqual(emptyExecLogStore())
    expect(normalizeExecLog(42)).toEqual(emptyExecLogStore())
    expect(normalizeExecLog({ rows: 'nope' })).toEqual(emptyExecLogStore())
    expect(normalizeExecLog({})).toEqual(emptyExecLogStore())
  })

  it('逐行收窄：致命字段（id/sessionId/source/status/startedAt）缺失的行丢弃；可选坏字段归默认', () => {
    const store = normalizeExecLog({ rows: [
      null,
      { id: 'a' }, // 缺 sessionId/status
      { id: 'b', sessionId: SID, source: 'nope', name: 'x', commandline: 'y', startedAt: 1 }, // 坏 source
      { id: 'c', sessionId: SID, source: 'command', name: 'x', commandline: 'y', startedAt: 'NaN' }, // 坏 startedAt
      { id: 'd', sessionId: SID, source: 'script', name: '', commandline: 'y', startedAt: 5, status: 'weird' }, // 坏 status（致命：状态机不认识就丢行）
      { id: 'e', sessionId: SID, source: 'script', name: 42, commandline: 'y', startedAt: 6, status: 'ok',
        finishedAt: 'nope', exitCode: null, outputTail: 7, truncated: 'yes' }, // 可选字段全是垃圾 → 默认
    ] })
    expect(store.rows.map(row => row.id)).toEqual(['e'])
    expect(store.rows[0]).toMatchObject({ name: '', status: 'ok' })
    expect(store.rows[0]!.finishedAt).toBeUndefined()
    expect(store.rows[0]!.exitCode).toBeUndefined()
    expect(store.rows[0]!.outputTail).toBeUndefined()
    expect(store.rows[0]!.truncated).toBeUndefined()
  })

  it('行数上限：按 blob 既有序（新→旧）保留前 MAX 条、丢数组尾（最旧）', () => {
    const rows = Array.from({ length: EXEC_LOG_MAX_ROWS + 30 }, (_, index) =>
      rowOf(`r${index}`, { startedAt: index }))
    const store = normalizeExecLog({ rows })
    expect(store.rows).toHaveLength(EXEC_LOG_MAX_ROWS)
    expect(store.rows[0]!.id).toBe('r0')
    expect(store.rows.at(-1)!.id).toBe(`r${EXEC_LOG_MAX_ROWS - 1}`)
  })

  it('超长 outputTail 截断到 EXEC_LOG_TAIL_MAX_CHARS', () => {
    const tail = 'x'.repeat(EXEC_LOG_TAIL_MAX_CHARS + 500)
    const store = normalizeExecLog({ rows: [rowOf('a', { outputTail: tail, truncated: true })] })
    expect(store.rows[0]!.outputTail).toHaveLength(EXEC_LOG_TAIL_MAX_CHARS)
  })
})

describe('applyExecLogOp', () => {
  it('append：铸 id/startedAt、落 running 行、前插（新→旧）', () => {
    const base = emptyExecLogStore()
    const mint = { id: 'mint-1', now: 123_456 }
    const next = applyExecLogOp(base, {
      op: 'append', sessionId: SID, source: 'command', name: '部署', commandline: "cd '/w' && bash d.sh", workdir: '/w',
    }, mint)
    expect(next.rows).toHaveLength(1)
    expect(next.rows[0]).toMatchObject({
      id: 'mint-1', sessionId: SID, source: 'command', name: '部署',
      commandline: "cd '/w' && bash d.sh", workdir: '/w', startedAt: 123_456, status: 'running',
    })
    // 再 append 一次：新行在前。
    const third = applyExecLogOp(next, { op: 'append', sessionId: SID, source: 'rerun', name: '', commandline: 'x' }, { id: 'mint-2', now: 456 })
    expect(third.rows.map(row => row.id)).toEqual(['mint-2', 'mint-1'])
  })

  it('append 非法载荷（空 sessionId/空命令行/坏 source）原样返回', () => {
    const base = normalizeExecLog({ rows: [rowOf('a')] })
    const mint = { id: 'z', now: 1 }
    expect(applyExecLogOp(base, { op: 'append', sessionId: '', source: 'command', name: '', commandline: 'x' }, mint)).toBe(base)
    expect(applyExecLogOp(base, { op: 'append', sessionId: SID, source: 'command', name: '', commandline: '' }, mint)).toBe(base)
    expect(applyExecLogOp(base, { op: 'append', sessionId: SID, source: 'nope' as never, name: '', commandline: 'x' }, mint)).toBe(base)
  })

  it('append 超上限：丢最旧（数组尾）', () => {
    let store: ExecLogStore = emptyExecLogStore()
    for (let index = 0; index < EXEC_LOG_MAX_ROWS + 1; index += 1) {
      store = applyExecLogOp(store, { op: 'append', sessionId: SID, source: 'command', name: '', commandline: `c${index}` }, { id: `i${index}`, now: index })
    }
    expect(store.rows).toHaveLength(EXEC_LOG_MAX_ROWS)
    expect(store.rows[0]!.id).toBe(`i${EXEC_LOG_MAX_ROWS}`)
    expect(store.rows.at(-1)!.id).toBe('i1') // i0 被淘汰
  })

  it('update：status/exitCode/finishedAt/outputTail 归并；未知 id 原样返回', () => {
    const base = normalizeExecLog({ rows: [rowOf('a', { outputTail: 'old' })] })
    const next = applyExecLogOp(base, {
      op: 'update', id: 'a', status: 'fail', exitCode: 3, finishedAt: 999, outputTail: 'x'.repeat(EXEC_LOG_TAIL_MAX_CHARS + 1), truncated: true,
    }, { id: '', now: 0 })
    expect(next.rows[0]).toMatchObject({ id: 'a', status: 'fail', exitCode: 3, finishedAt: 999, truncated: true })
    expect(next.rows[0]!.outputTail).toHaveLength(EXEC_LOG_TAIL_MAX_CHARS)
    expect(applyExecLogOp(base, { op: 'update', id: 'ghost', status: 'ok' }, { id: '', now: 0 })).toBe(base)
    // 缺席的字段不动（outputTail 还是 old）。
    const untouched = applyExecLogOp(base, { op: 'update', id: 'a', status: 'ok' }, { id: '', now: 0 })
    expect(untouched.rows[0]!.outputTail).toBe('old')
  })

  it('clear：只清该 sessionId 的行；无行可清原样返回', () => {
    const base = normalizeExecLog({ rows: [rowOf('a'), rowOf('b', { sessionId: 's2' })] })
    const next = applyExecLogOp(base, { op: 'clear', sessionId: SID }, { id: '', now: 0 })
    expect(next.rows.map(row => row.id)).toEqual(['b'])
    expect(applyExecLogOp(next, { op: 'clear', sessionId: 'nothing' }, { id: '', now: 0 })).toBe(next)
  })
})

describe('execLogListOf', () => {
  it('按 sessionId 过滤并报告 capped', () => {
    const store = normalizeExecLog({ rows: [rowOf('a'), rowOf('b', { sessionId: 's2' })] })
    expect(execLogListOf(store, SID).rows.map(row => row.id)).toEqual(['a'])
    expect(execLogListOf(store, SID).capped).toBe(false)
    const full = normalizeExecLog({ rows: Array.from({ length: EXEC_LOG_MAX_ROWS }, (_, index) => rowOf(`r${index}`)) })
    expect(execLogListOf(full, SID).capped).toBe(true)
  })
})

describe('createExecLogApi（路由工厂）', () => {
  it('list：读 settings 文档的 __cmdExecLog blob，按 sessionId 过滤', async () => {
    const { face } = fakeSettingsFace({
      pluginSettings: { [EXEC_LOG_SETTINGS_KEY]: { version: 1, rows: [rowOf('a'), rowOf('b', { sessionId: 's2' })] } },
    })
    const apiRoute = createExecLogApi(() => face)
    const view = await apiRoute.execLog({ op: 'list', sessionId: SID }) as { rows: ExecLogRow[]; capped: boolean }
    expect(view.rows.map(row => row.id)).toEqual(['a'])
  })

  it('append：串行写队列把 blob 落回 settings 文档，回整行（带铸造 id）', async () => {
    const { face, updates } = fakeSettingsFace()
    const apiRoute = createExecLogApi(() => face)
    const created = await apiRoute.execLog({ op: 'append', sessionId: SID, source: 'command', name: 'n', commandline: 'c' }) as ExecLogRow
    expect(created.status).toBe('running')
    expect(created.id).toBeTruthy()
    expect(updates).toHaveLength(1)
    const blob = (updates[0]!.pluginSettings as Record<string, unknown>)[EXEC_LOG_SETTINGS_KEY] as ExecLogStore
    expect(blob.rows.map(row => row.id)).toEqual([created.id])
    // 第二次 append：读改写串行，两行都在（前一次写入可见）。
    const second = await apiRoute.execLog({ op: 'append', sessionId: SID, source: 'script', name: '', commandline: 'c2' }) as ExecLogRow
    const after = (face.get().value.pluginSettings as Record<string, unknown>)[EXEC_LOG_SETTINGS_KEY] as ExecLogStore
    expect(after.rows.map(row => row.id)).toEqual([second.id, created.id])
  })

  it('update/clear 走同一写队列；settings 面缺席时 list 空、写拒绝', async () => {
    const { face } = fakeSettingsFace({ pluginSettings: { [EXEC_LOG_SETTINGS_KEY]: { version: 1, rows: [rowOf('a')] } } })
    const apiRoute = createExecLogApi(() => face)
    await apiRoute.execLog({ op: 'update', id: 'a', status: 'ok', finishedAt: 5 })
    const after = (face.get().value.pluginSettings as Record<string, unknown>)[EXEC_LOG_SETTINGS_KEY] as ExecLogStore
    expect(after.rows[0]).toMatchObject({ status: 'ok', finishedAt: 5 })
    await apiRoute.execLog({ op: 'clear', sessionId: SID })
    expect(((face.get().value.pluginSettings as Record<string, unknown>)[EXEC_LOG_SETTINGS_KEY] as ExecLogStore).rows).toEqual([])

    const absent = createExecLogApi(() => undefined)
    await expect(absent.execLog({ op: 'list', sessionId: SID })).resolves.toEqual({ rows: [], capped: false })
    await expect(absent.execLog({ op: 'append', sessionId: SID, source: 'command', name: '', commandline: 'c' })).rejects.toThrow()
  })

  it('坏 op / 坏载荷抛错（wire 校验）', async () => {
    const { face } = fakeSettingsFace()
    const apiRoute = createExecLogApi(() => face)
    await expect(apiRoute.execLog({ op: 'nope' })).rejects.toThrow('op')
    await expect(apiRoute.execLog({ op: 'append', sessionId: SID, source: 'bad', name: '', commandline: 'c' })).rejects.toThrow('source')
    await expect(apiRoute.execLog({ op: 'append', sessionId: SID, source: 'command', name: '', commandline: '' })).rejects.toThrow('commandline')
    await expect(apiRoute.execLog({ op: 'update', id: '' })).rejects.toThrow('id')
  })

  it('并发 append：串行队列保证不互相覆盖（两请求都落库）', async () => {
    const { face } = fakeSettingsFace()
    const apiRoute = createExecLogApi(() => face)
    // 同拍发出两个 append；队列串行化后两行都该在。
    const [first, second] = await Promise.all([
      apiRoute.execLog({ op: 'append', sessionId: SID, source: 'command', name: '', commandline: 'c1' }) as Promise<ExecLogRow>,
      apiRoute.execLog({ op: 'append', sessionId: SID, source: 'command', name: '', commandline: 'c2' }) as Promise<ExecLogRow>,
    ])
    const after = (face.get().value.pluginSettings as Record<string, unknown>)[EXEC_LOG_SETTINGS_KEY] as ExecLogStore
    expect(new Set(after.rows.map(row => row.id))).toEqual(new Set([first.id, second.id]))
  })
})

describe('exec-log-store（客户端）', () => {
  it('pullExecLogRows：list 结果入库且只替换该会话的行', async () => {
    resetExecLogRows('s2', [rowOf('keep-s2', { sessionId: 's2' })])
    vi.spyOn(api, 'commandsExecLog').mockResolvedValue({ rows: [rowOf('fresh')], capped: false })
    await pullExecLogRows(SID)
    expect(execLogRowsOf(SID).map(row => row.id)).toEqual(['fresh'])
    expect(execLogRowsOf('s2').map(row => row.id)).toEqual(['keep-s2'])
  })

  it('reportExecLogAppend：整行入库并回 id；路由失败静默降级（console.error + undefined + 不入库）', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(api, 'commandsExecLog').mockResolvedValueOnce(rowOf('srv-1'))
    const id = await reportExecLogAppend({ sessionId: SID, source: 'command', name: 'n', commandline: 'c' })
    expect(id).toBe('srv-1')
    expect(execLogRowsOf(SID).map(row => row.id)).toEqual(['srv-1'])
    vi.spyOn(api, 'commandsExecLog').mockRejectedValueOnce(new Error('down'))
    await expect(reportExecLogAppend({ sessionId: SID, source: 'command', name: 'n', commandline: 'c' })).resolves.toBeUndefined()
    expect(errorSpy).toHaveBeenCalled()
    expect(execLogRowsOf(SID)).toHaveLength(1)
  })

  it('reportExecLogUpdate：乐观落格 + 路由收到 op:update 补丁', async () => {
    resetExecLogRows(SID, [rowOf('a')])
    const spy = vi.spyOn(api, 'commandsExecLog').mockResolvedValue({ rows: [], capped: false })
    reportExecLogUpdate('a', { status: 'ok', exitCode: 0, finishedAt: 42, outputTail: 'out', truncated: true })
    expect(execLogRowsOf(SID)[0]).toMatchObject({ status: 'ok', exitCode: 0, finishedAt: 42, outputTail: 'out', truncated: true })
    expect(spy).toHaveBeenCalledWith({ op: 'update', id: 'a', status: 'ok', exitCode: 0, finishedAt: 42, outputTail: 'out', truncated: true })
  })

  it('reportExecLogClear：只清当前会话，路由收到 op:clear', async () => {
    resetExecLogRows(SID, [rowOf('a')])
    resetExecLogRows('s2', [rowOf('b', { sessionId: 's2' })])
    const spy = vi.spyOn(api, 'commandsExecLog').mockResolvedValue({ rows: [], capped: false })
    reportExecLogClear(SID)
    expect(execLogRowsOf(SID)).toEqual([])
    expect(execLogRowsOf('s2')).toHaveLength(1)
    expect(spy).toHaveBeenCalledWith({ op: 'clear', sessionId: SID })
  })
})

describe('workdirFromCommandline', () => {
  it('解析 cd 前缀：普通路径 / 含空格 / 含单引号（shellQuote 的 \'\\\'\' 转义）', () => {
    expect(workdirFromCommandline("cd '/w' && bash d.sh")).toBe('/w')
    expect(workdirFromCommandline("cd '/a b/c d' && make")).toBe('/a b/c d')
    expect(workdirFromCommandline(`cd '/a'\\''b' && make`)).toBe("/a'b")
    expect(workdirFromCommandline("cd '/a && b' && echo 'x && y'")).toBe('/a && b')
  })

  it('无 cd 前缀 → undefined', () => {
    expect(workdirFromCommandline('echo hi')).toBeUndefined()
    expect(workdirFromCommandline("bash '/a/b.sh'")).toBeUndefined()
  })
})

describe('isHoldReleaseFailure（0.3 窗口 hold 释放形状）', () => {
  const base: HostTerminalViewState = { writable: false, phase: 'idle' }

  it('phase=failed + 无 issue + 宿主固定文案命中', () => {
    expect(isHoldReleaseFailure({ ...base, phase: 'failed', error: 'Terminal window hold released', issue: undefined })).toBe(true)
  })

  it('其他失败形状不误判：带 issue / 非 failed / 文案不符 / 缺错误', () => {
    expect(isHoldReleaseFailure({ ...base, phase: 'failed', error: 'Terminal window hold released', issue: 'missingTerminal' })).toBe(false)
    expect(isHoldReleaseFailure({ ...base, phase: 'disconnected', error: 'Terminal window hold released', issue: undefined })).toBe(false)
    expect(isHoldReleaseFailure({ ...base, phase: 'failed', error: 'Terminal discovery failed', issue: undefined })).toBe(false)
    expect(isHoldReleaseFailure({ ...base, phase: 'failed', error: undefined, issue: undefined })).toBe(false)
    expect(isHoldReleaseFailure(undefined)).toBe(false)
  })
})

/** 供类型检查：ExecLogOp 的 wire 分派形状在路由工厂里逐字面量收窄。 */
describe('execLog op wire 形状', () => {
  it('四种 op 都能走完工厂分派（类型面冒烟）', async () => {
    const { face } = fakeSettingsFace()
    const apiRoute = createExecLogApi(() => face)
    const ops: ExecLogOp[] = [
      { op: 'append', sessionId: SID, source: 'command', name: '', commandline: 'c' },
      { op: 'update', id: 'x', status: 'ok' },
      { op: 'list', sessionId: SID },
      { op: 'clear', sessionId: SID },
    ]
    for (const op of ops) await apiRoute.execLog(op)
  })
})
