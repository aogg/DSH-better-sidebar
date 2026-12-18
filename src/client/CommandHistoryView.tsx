/**
 * 「命令」页的「执行历史」tab（CommandsPageView 的第二个 tab）：两个来源的
 * 执行记录并成一个列表——
 *
 * - **Agent 调用**：本会话（当前 sessionId 的会话日志）里执行过的命令类工具
 *   调用（bash/pwsh/exec_command/write_stdin 与 terminal_* 前缀，识别在服务
 *   端的 command-history-extract.ts）；
 * - **用户执行**：命令页手动触发的 cmd-run 执行（commands.execLog 路由 +
 *   src/client/exec-log-store.ts 页内共享存储；CmdRunView 生命周期上报，
 *   running/ok/fail/stopped 终态实时落格）。
 *
 * 数据面（WS 驱动，绝无 setInterval 轮询）：
 * - 挂载时拉一次 `commands.execHistory`（agent 行）与 `commands.execLog`
 *   （用户行，服务端 settings blob 是权威）；之后订阅 useSessionOps 的共享
 *   `ops` 帧（当前 sessionId），每帧只触发一次重拉（in-flight 期间到达的
 *   帧合并为一次尾随重拉），socket 断线重连后的 onReconnect 同样接上——
 *   与 changes tab 的 session lens 同一套 invalidation 形制。同一页面内的
 *   实时刷新不走网络：exec-log store 的订阅（CmdRunView 的上报直写）。
 * - 服务失败静默降级：保留旧列表，从未加载成功时给一条行内提示。
 *
 * 交互：关键字本地筛选（command+description 不分大小写子串）；来源筛选
 * （全部 / Agent 调用 / 用户执行）；行点击展开/收起详情（完整命令可复制、
 * workdir、env/输出——仅当调用参数带 env 或采集到输出尾才有，没有即明示）；
 * 「▶ 再次运行」走 CommandsPageView 同一套 mint 语义（parkCmdRun 紧贴
 * openTab 的 cmd-run 执行 tab），无命令文本或运行能力缺席的行禁用——缺席
 * 原因（终端服务缺席 / 执行页被停用）在按钮 title 与页内提示行可见，不再
 * 静默。用户分区支持一键清空（两段式确认，只清当前会话）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { CMD_RUN_TAB_TYPE } from '../commands-config.ts'
import type { ExecCommandRow } from '../command-history-extract.ts'
import type { ExecLogRow } from '../exec-log.ts'
import type { Context } from '../context-types.ts'
import type { SessionScope } from './api.ts'
import { api } from './api.ts'
import type { SidebarStore } from './state.ts'
import { t } from './locales.ts'
import { formatDurationMs } from './sidechat-transcript.ts'
import { useSessionOps } from './ops-push.ts'
import {
  commandsRunGateOf,
  commandsRunGateTextKey,
} from './commands-run-gate.ts'
import {
  execLogRowsOf,
  execLogVersionOf,
  pullExecLogRows,
  reportExecLogClear,
  subscribeExecLog,
} from './exec-log-store.ts'
import { buildCommandCommandline, parkCmdRun } from './commands-open.ts'
import css from './commands.module.css'

/** openTab 服务里本页真正用到的最小面（与 CommandsPageView 同款，fake 友好）。 */
interface HistoryOpenService {
  isTabEnabled(id: string): boolean
  openTab(seed: { type: string; title?: string }): void
}

/** 探测 ctx 上的服务（minimal mock / 服务缺席 → undefined，运行动作静默跳过）。 */
function serviceOf(ctx: Context): HistoryOpenService | undefined {
  try {
    const service = ctx.get('betterSidebar') as HistoryOpenService | undefined
    return typeof service?.openTab === 'function' && typeof service?.isTabEnabled === 'function' ? service : undefined
  } catch {
    return undefined
  }
}

/** 来源筛选的三档（segmented；本地态，不持久化）。 */
type SourceFilter = 'all' | 'agent' | 'user'

/** 目录的展示路径：cwd 之下显示相对（短），否则原样（CommandsPageView 同款）。 */
function displayPath(path: string, cwd: string | undefined): string {
  if (cwd === undefined || cwd === '') return path
  const base = cwd.replace(/[\\/]+$/, '')
  const normalized = path.replace(/[\\/]+$/, '')
  if (normalized === base) return '.'
  return normalized.startsWith(`${base}/`) ? normalized.slice(base.length + 1) : path
}

/** 行时间 HH:mm:ss（本地时区；缺时间显示占位）。 */
function timeText(time: number): string {
  if (!(time > 0)) return '--:--:--'
  const date = new Date(time)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** 命令预览的首行（列表行的单行截断由 CSS 负责）。 */
function firstLineOf(command: string): string {
  for (const line of command.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return ''
}

/** agent 行的再次运行 tab 标题：描述优先，退命令首行（超长截断）。 */
function titleOf(row: ExecCommandRow): string {
  const source = row.description !== undefined && row.description !== '' ? row.description : firstLineOf(row.command)
  return source.length > 60 ? `${source.slice(0, 59)}…` : source
}

/** agent 行状态徽标的文案与色类（running=运行中 / ok=✓ / fail=exit N）。css 类映射
 *  在 noUncheckedIndexedAccess 下是 string | undefined（与全仓 css.x 用法一致，
 *  运行时类名恒存在）。 */
function statusViewOf(row: ExecCommandRow): { text: string; className: string | undefined; title?: string } {
  if (row.status === 'running') return { text: t('commandsHistoryStatusRunning'), className: css.historyStatusRunning }
  if (row.status === 'fail') {
    return {
      text: `exit ${row.exitCode ?? '?'}`,
      className: css.historyStatusFail,
      title: t('commandsHistoryStatusFail', { code: row.exitCode ?? '?' }),
    }
  }
  return { text: '✓', className: css.historyStatusOk, title: t('commandsHistoryStatusOk') }
}

/** 用户行状态徽标的同一形状（stopped 有专属文案；ok/fail/running 复用 agent 行
 *  的同一套文案与色类，两分区读起来是一套语言）。 */
function userStatusViewOf(row: ExecLogRow): { text: string; className: string | undefined; title?: string } {
  if (row.status === 'running') return { text: t('commandsHistoryStatusRunning'), className: css.historyStatusRunning }
  if (row.status === 'stopped') return { text: t('commandsExecLogStatusStopped'), className: css.historyStatusFail, title: t('commandsExecLogStatusStopped') }
  if (row.status === 'fail') {
    return {
      text: `exit ${row.exitCode ?? '?'}`,
      className: css.historyStatusFail,
      title: t('commandsHistoryStatusFail', { code: row.exitCode ?? '?' }),
    }
  }
  return { text: '✓', className: css.historyStatusOk, title: t('commandsHistoryStatusOk') }
}

/** 用户行的展示名：记录名优先，退命令行首行。 */
function userNameOf(row: ExecLogRow): string {
  const name = row.name !== '' ? row.name : firstLineOf(row.commandline)
  return name.length > 60 ? `${name.slice(0, 59)}…` : name
}

/** 统一列表的行（两个来源的并集；渲染按 kind 分支）。 */
interface HistoryListItem {
  key: string
  kind: 'agent' | 'user'
  /** 排序与展示共用的时间轴值。 */
  time: number
  agent?: ExecCommandRow
  user?: ExecLogRow
}

/** WS 驱动的失效重拉：当前会话的 `ops` 帧——或共享 socket 断线重连——各
 *  触发一次重拉；没有计时器驱动任何请求（../ops-push.ts）。 */
function useSessionOpsBridge(sessionId: string, pull: () => Promise<void>): void {
  useSessionOps({
    sessionIds: [sessionId],
    onInvalidate: () => { void pull() },
    onReconnect: () => { void pull() },
  })
}

export function CommandHistoryView(props: {
  ctx: Context
  store: SidebarStore
  scope: SessionScope
}): ReactNode {
  const { ctx, scope } = props
  const sessionId = scope.sessionId
  const cwd = scope.cwd

  // ── 数据面：挂载首拉 + ops 帧驱动的重拉（agent 行） ───────────────────
  const [rows, setRows] = useState<ExecCommandRow[] | undefined>(undefined)
  const [truncated, setTruncated] = useState(false)
  const [failed, setFailed] = useState(false)
  const [userFailed, setUserFailed] = useState(false)
  const genRef = useRef(0)
  const pullingRef = useRef(false)
  const pendingRef = useRef(false)

  const pull = useCallback(async (): Promise<void> => {
    if (pullingRef.current) {
      // in-flight 期间到达的通知合并为一次尾随重拉（拉到的是旧答案时补一次）。
      pendingRef.current = true
      return
    }
    pullingRef.current = true
    const generation = genRef.current
    try {
      const view = await api.commandsExecHistory(sessionId)
      if (generation !== genRef.current) return
      setRows(view.rows)
      setTruncated(view.truncated === true)
      setFailed(false)
    } catch {
      // 静默降级：保留旧列表；从未加载成功时由 failed 提示行说明。
      if (generation === genRef.current) setFailed(true)
    } finally {
      pullingRef.current = false
      if (pendingRef.current) {
        pendingRef.current = false
        if (generation === genRef.current) void pull()
      }
    }
  }, [sessionId])

  // 用户执行行的拉取（同一条 ops 桥驱动；失败给行内提示，不影响 agent 行）。
  const pullUser = useCallback(async (): Promise<void> => {
    try {
      await pullExecLogRows(sessionId)
      setUserFailed(false)
    } catch {
      setUserFailed(true)
    }
  }, [sessionId])

  /** 一帧/一次重连触发的完整重拉（agent + 用户两路；互不拖累）。 */
  const pullAll = useCallback(async (): Promise<void> => {
    await Promise.all([pull(), pullUser()])
  }, [pull, pullUser])

  // 会话切换：旧会话的 in-flight 答案作废（generation 守卫），重新加载。
  // 必须先于首拉 effect 声明——切换时先作废再重拉。
  useEffect(() => {
    genRef.current += 1
    setRows(undefined)
    setTruncated(false)
    setFailed(false)
    setUserFailed(false)
  }, [sessionId])

  // 挂载首拉（pull 的身份随 sessionId 变化，切换会话时这里自然重拉）。
  useEffect(() => {
    genRef.current += 1
    void pullAll()
  }, [pullAll])

  useSessionOpsBridge(sessionId, pullAll)

  // 用户执行行的实时刷新：订阅页内共享 store（同页 CmdRunView 的上报直写，
  // 版本号即快照——没有任何计时器参与）。
  const execLogVersion = useSyncExternalStore(subscribeExecLog, execLogVersionOf)
  const userRows = useMemo(() => {
    // execLogVersion 不直接参与计算：它是 store 的失效信号（CmdRunView 上报
    // 直写时版本号翻转），进 deps 让本 memo 在每次上报后重读共享 store。
    void execLogVersion
    return execLogRowsOf(sessionId)
  }, [sessionId, execLogVersion])

  // ── 交互态 ─────────────────────────────────────────────────────────
  const [filter, setFilter] = useState('')
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')
  const [expanded, setExpanded] = useState<string | undefined>(undefined)
  // 用户分区「清空」的两段式确认（与列表页删除同一 armed 形制）。
  const [clearArmed, setClearArmed] = useState(false)

  // 运行能力门控：结论带原因（终端服务缺席 / 执行页被停用），按钮与提示行
  // 共用同一文案——不再静默禁用。
  const gate = useMemo(() => commandsRunGateOf(ctx), [ctx])
  const canRun = gate.ok
  const gateTextKey = gate.ok ? undefined : commandsRunGateTextKey(gate)

  const filtered = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    const matches = (text: string, description: string | undefined): boolean =>
      text.toLowerCase().includes(needle) || (description !== undefined && description.toLowerCase().includes(needle))
    const agentSelected = sourceFilter !== 'user'
      ? (rows ?? []).filter(row => needle === '' || matches(row.command, row.description))
      : []
    const userSelected = sourceFilter !== 'agent'
      ? userRows.filter(row => needle === '' || matches(row.commandline, row.name))
      : []
    const items: HistoryListItem[] = [
      ...agentSelected.map(row => ({ key: `agent:${row.seq}:${row.callId}`, kind: 'agent' as const, time: row.time, agent: row })),
      ...userSelected.map(row => ({ key: `user:${row.id}`, kind: 'user' as const, time: row.finishedAt ?? row.startedAt, user: row })),
    ]
    items.sort((left, right) => right.time - left.time)
    return items
  }, [rows, userRows, filter, sourceFilter])

  /** agent 行的再次运行：与列表页的 mint 同一语义（park 紧贴 openTab；被拒的
   *  open 不留残留）。 */
  const rerunAgent = useCallback((row: ExecCommandRow): void => {
    if (row.command === '' || !canRun) return
    const service = serviceOf(ctx)
    if (service === undefined || !service.isTabEnabled(CMD_RUN_TAB_TYPE)) return
    const title = titleOf(row)
    parkCmdRun({
      title,
      commandline: buildCommandCommandline(row.command, cwd, row.workdir),
      sourceKey: `history:${row.callId}`,
    })
    service.openTab({ type: CMD_RUN_TAB_TYPE, title })
  }, [ctx, cwd, canRun])

  /** 用户行的再次运行：命令行原样沿用（含 cd 前缀），sourceKey 标 rerun。 */
  const rerunUser = useCallback((row: ExecLogRow): void => {
    if (row.commandline === '' || !canRun) return
    const service = serviceOf(ctx)
    if (service === undefined || !service.isTabEnabled(CMD_RUN_TAB_TYPE)) return
    const title = userNameOf(row)
    parkCmdRun({
      title,
      commandline: row.commandline,
      sourceKey: `history:${row.id}`,
    })
    service.openTab({ type: CMD_RUN_TAB_TYPE, title })
  }, [ctx, canRun])

  const copyText = useCallback((text: string): void => {
    void navigator.clipboard?.writeText(text).catch(() => {})
  }, [])

  /** 清空用户日志（两段式）：只清当前会话的行，服务端与本地 store 同步。 */
  const clearUserRows = useCallback((): void => {
    if (!clearArmed) {
      setClearArmed(true)
      return
    }
    setClearArmed(false)
    reportExecLogClear(sessionId)
  }, [clearArmed, sessionId])

  /* ── 渲染 ────────────────────────────────────────────────────────── */

  return (
    <div className={css.historyRoot} data-dsh-commands-history="">
      <div className={css.historyToolbar}>
        <input
          type="text"
          className={`${css.input} ${css.historySearch}`}
          value={filter}
          placeholder={t('commandsHistorySearchPlaceholder')}
          spellCheck={false}
          data-dsh-history-filter=""
          onChange={(event) => { setFilter(event.target.value) }}
        />
        {/* 来源筛选（segmented 同形制；本地态）：agent 调用 / 用户执行 / 全部。 */}
        <div className={css.segmented} role="tablist" aria-label={t('commandsExecLogSourceAll')} data-dsh-history-source="">
          {([
            ['user', t('commandsExecLogSourceUser')],
            ['agent', t('commandsExecLogSourceAgent')],
            ['all', t('commandsExecLogSourceAll')],
          ] as const).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={sourceFilter === value}
              className={[css.segButton, sourceFilter === value ? css.segButtonActive : ''].filter(Boolean).join(' ')}
              onClick={() => { setSourceFilter(value) }}
            >
              {label}
            </button>
          ))}
        </div>
        <span className={css.badge} data-dsh-history-count="">{t('commandsHistoryCount', { count: filtered.length })}</span>
        <button
          type="button"
          className={css.ghostButton}
          disabled={rows === undefined}
          title={t('commandsHistoryRefresh')}
          onClick={() => { void pullAll() }}
        >
          {t('commandsHistoryRefresh')}
        </button>
        {(sourceFilter !== 'agent' && (userRows.length > 0 || clearArmed)) && (
          <button
            type="button"
            className={[css.ghostButton, clearArmed ? css.iconButtonArmed : ''].filter(Boolean).join(' ')}
            title={clearArmed ? t('commandsExecLogClearConfirm') : t('commandsExecLogClear')}
            aria-label={clearArmed ? t('commandsExecLogClearConfirm') : t('commandsExecLogClear')}
            data-dsh-history-toolbar-clear=""
            onClick={clearUserRows}
            onBlur={() => { setClearArmed(false) }}
          >
            {clearArmed ? t('commandsExecLogClearConfirm') : t('commandsExecLogClear')}
          </button>
        )}
      </div>

      {rows === undefined && !failed && <div className={css.hint}>{t('loading')}</div>}
      {failed && (
        <div className={`${css.hint} ${css.hintInvalid}`} role="alert">{t('commandsHistoryLoadFailed')}</div>
      )}
      {userFailed && (
        <div className={`${css.hint} ${css.hintInvalid}`} role="alert">{t('commandsExecLogLoadFailed')}</div>
      )}
      {/* 空态与筛选空态：agent 空与用户空各有自己的文案；两源都有记录而当前
          筛选（关键字/来源）把它们都筛掉时给「无结果」。 */}
      {filtered.length === 0 && sourceFilter === 'user' && <div className={css.empty}>{t('commandsExecLogEmpty')}</div>}
      {filtered.length === 0 && sourceFilter === 'agent' && rows !== undefined && !failed && (
        <div className={css.empty}>{t('commandsHistoryEmpty')}</div>
      )}
      {filtered.length === 0 && sourceFilter === 'all' && rows !== undefined && !failed && (rows.length === 0 && userRows.length === 0
        ? <div className={css.empty}>{t('commandsHistoryEmpty')}</div>
        : filter.trim() !== '' && (rows.length > 0 || userRows.length > 0)
          ? <div className={css.hint}>{t('searchNoResults')}</div>
          : null)}
      {truncated && <div className={css.hint}>{t('commandsHistoryTruncated', { count: rows?.length ?? 0 })}</div>}

      <div className={css.historyList}>
        {filtered.map(item => {
          const open = expanded === item.key
          if (item.kind === 'agent') {
            const row = item.agent!
            const status = statusViewOf(row)
            const described = row.description !== undefined && row.description !== ''
            const preview = described ? row.description! : firstLineOf(row.command)
            return (
              <div key={item.key} className={css.historyItem} data-dsh-history-item={row.callId}>
                <div className={css.historyRow}>
                  <button
                    type="button"
                    className={css.historyRowMain}
                    aria-expanded={open}
                    data-dsh-history-row=""
                    onClick={() => { setExpanded(current => (current === item.key ? undefined : item.key)) }}
                  >
                    <span className={css.historyRowText}>
                      <span className={css.historyNameLine}>
                        <span className={`${css.badge} ${status.className}`} title={status.title}>{status.text}</span>
                        <span className={css.badge}>{t('commandsExecLogSourceAgent')}</span>
                        <span className={css.badge}>{row.tool}</span>
                        {row.background && <span className={css.badge}>run_in_background</span>}
                        <span className={css.historyMeta}>
                          <span>{timeText(row.time)}</span>
                          {row.workdir !== undefined && (
                            <span className={css.historyPath} title={row.workdir}>{displayPath(row.workdir, cwd)}</span>
                          )}
                          {row.durationMs !== undefined && <span>{formatDurationMs(row.durationMs)}</span>}
                        </span>
                      </span>
                      {preview !== ''
                        ? <span className={described ? css.historyDesc : css.historyCmd}>{preview}</span>
                        : <span className={css.historyCmd}>{t('commandsHistoryNoCommand')}</span>}
                      {row.commandTruncated === true && <span className={css.hint}>{t('commandsHistoryCommandTruncated')}</span>}
                    </span>
                  </button>
                  {row.command !== '' && (
                    <button
                      type="button"
                      className={css.iconButton}
                      aria-label={t('commandsHistoryRerun')}
                      title={canRun ? t('commandsHistoryRerun') : t(gateTextKey ?? 'commandsRunUnavailable')}
                      disabled={!canRun}
                      data-dsh-history-rerun=""
                      onClick={() => { rerunAgent(row) }}
                    >
                      ▶
                    </button>
                  )}
                </div>
                {open && (
                  <div className={css.historyDetail} data-dsh-history-detail="">
                    <div className={css.historyDetailHead}>
                      <span className={css.fieldLabel}>{t('commandsFieldCommand')}</span>
                      {row.command !== '' && (
                        <button
                          type="button"
                          className={css.historyCopy}
                          aria-label={t('copy')}
                          title={t('copy')}
                          onClick={() => { copyText(row.command) }}
                        >
                          ⧉
                        </button>
                      )}
                    </div>
                    <pre className={css.historyPre}>{row.command !== '' ? row.command : t('commandsHistoryNoCommand')}</pre>
                    <div className={css.historyDetailHead}>
                      <span className={css.fieldLabel}>{t('commandsFieldRunDir')}</span>
                    </div>
                    <div className={css.historyMeta}>
                      <span className={css.historyPath} title={row.workdir ?? ''}>
                        {row.workdir !== undefined ? displayPath(row.workdir, cwd) : '—'}
                      </span>
                    </div>
                    <div className={css.historyDetailHead}>
                      <span className={css.fieldLabel}>{t('commandsHistoryEnvLabel')}</span>
                      {row.envTruncated === true && <span className={css.hint}>{t('commandsHistoryEnvTruncated')}</span>}
                    </div>
                    {row.env === undefined ? (
                      <div className={css.hint}>{t('commandsHistoryEnvUnrecorded')}</div>
                    ) : (
                      <div className={css.historyEnvRow}>
                        {row.env.map(entry => (
                          <span key={entry.key} className={css.varChipReadOnly} title={`${entry.key}=${entry.value}`}>
                            {entry.key}={entry.value}
                          </span>
                        ))}
                      </div>
                    )}
                    <div className={css.historyDetailHead}>
                      <span className={css.fieldLabel}>{t('commandsHistoryResultLabel')}</span>
                      {row.resultTruncated === true && <span className={css.hint}>{t('commandsHistoryResultTruncated')}</span>}
                    </div>
                    {row.status === 'running' ? (
                      <div className={css.hint}>{t('commandsHistoryStatusRunning')}</div>
                    ) : (
                      <pre className={css.historyPre}>{row.resultText !== '' ? row.resultText : t('commandsHistoryNoOutput')}</pre>
                    )}
                  </div>
                )}
              </div>
            )
          }
          const row = item.user!
          const status = userStatusViewOf(row)
          const duration = row.finishedAt !== undefined && row.finishedAt > row.startedAt
            ? formatDurationMs(row.finishedAt - row.startedAt)
            : undefined
          const hasOutput = typeof row.outputTail === 'string' && row.outputTail !== ''
          return (
            <div key={item.key} className={css.historyItem} data-dsh-execlog-item={row.id}>
              <div className={css.historyRow}>
                <button
                  type="button"
                  className={css.historyRowMain}
                  aria-expanded={open}
                  data-dsh-execlog-row=""
                  onClick={() => { setExpanded(current => (current === item.key ? undefined : item.key)) }}
                >
                  <span className={css.historyRowText}>
                    <span className={css.historyNameLine}>
                      <span className={`${css.badge} ${status.className}`} title={status.title}>{status.text}</span>
                      <span className={css.badge}>{t('commandsExecLogSourceUser')}</span>
                      <span className={css.historyMeta}>
                        <span>{timeText(row.startedAt)}</span>
                        {row.workdir !== undefined && (
                          <span className={css.historyPath} title={row.workdir}>{displayPath(row.workdir, cwd)}</span>
                        )}
                        {duration !== undefined && <span>{duration}</span>}
                      </span>
                    </span>
                    <span className={css.historyCmd}>{userNameOf(row)}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className={css.iconButton}
                  aria-label={t('commandsHistoryRerun')}
                  title={canRun ? t('commandsHistoryRerun') : t(gateTextKey ?? 'commandsRunUnavailable')}
                  disabled={!canRun}
                  data-dsh-execlog-rerun=""
                  onClick={() => { rerunUser(row) }}
                >
                  ▶
                </button>
              </div>
              {open && (
                <div className={css.historyDetail} data-dsh-execlog-detail="">
                  <div className={css.historyDetailHead}>
                    <span className={css.fieldLabel}>{t('commandsFieldCommand')}</span>
                    <button
                      type="button"
                      className={css.historyCopy}
                      aria-label={t('copy')}
                      title={t('copy')}
                      onClick={() => { copyText(row.commandline) }}
                    >
                      ⧉
                    </button>
                  </div>
                  <pre className={css.historyPre}>{row.commandline}</pre>
                  <div className={css.historyDetailHead}>
                    <span className={css.fieldLabel}>{t('commandsFieldRunDir')}</span>
                  </div>
                  <div className={css.historyMeta}>
                    <span className={css.historyPath} title={row.workdir ?? ''}>
                      {row.workdir !== undefined ? displayPath(row.workdir, cwd) : '—'}
                    </span>
                  </div>
                  <div className={css.historyDetailHead}>
                    <span className={css.fieldLabel}>{t('commandsHistoryResultLabel')}</span>
                    {row.truncated === true && <span className={css.hint}>{t('commandsHistoryResultTruncated')}</span>}
                  </div>
                  {hasOutput ? (
                    <pre className={css.historyPre}>{row.outputTail}</pre>
                  ) : (
                    <div className={css.hint}>
                      {row.status === 'running' ? t('commandsHistoryStatusRunning') : t('commandsExecLogOutputPlaceholder')}
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
      {rows !== undefined && (rows.length > 0 || userRows.length > 0) && !canRun && (
        <div className={`${css.hint} ${css.hintInvalid}`} role="alert">{t(gateTextKey ?? 'commandsRunUnavailable')}</div>
      )}
    </div>
  )
}
