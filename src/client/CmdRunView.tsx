/**
 * 「命令」执行 tab 的正文（type: 'cmd-run'，hidden createTab 每次铸新 tab）。
 *
 * 本模块是 LAZY CHUNK 的载荷（挂在 terminal chunk，src/client/chunks/terminal.tsx
 * 一并导出）：xterm 数百 KB，绝不能从 core bundle 触达。宿主终端接线与
 * TerminalBottomView（TerminalView.tsx）同一套 frame 协议：
 *
 * - `view(sessionId, key, contentId)` 的 contentId = `dsh-better-sidebar:cmd-run:
 *   <instance>#<run>`（commands-open.ts）；「重新运行」先 close 旧 contentId，
 *   再 bump meta 的世代（nextCmdRunMeta）——新 identity 铸新进程。
 * - 命令行注入是「写一次即弃」：首次 writable 时 write(commandline + '\r')，
 *   然后把 meta 的 `cmdRunInjected` 置 true（持久——reload 重挂到同一进程的
 *   已运行终端不重发命令行）；「重新运行」重置该标记。
 * - 静态交互点 chips（.sh 源随 seed 带来）+ 状态徽标（HostTerminalInfo.state）
 *   + 底部快捷输入行（发送 / y / n）。运行中且 ≥1.5s 无新输出且屏幕尾部命中
 *   detectWaitInput 时亮「等待输入」徽标并 focus 输入框；有新输出即清除。
 *
 * 关 tab 即关进程：descriptor 的 onClose 走 closeCmdRunTerminal（本模块导出），
 * 与 terminal-bottom 的 closeBottomTerminal 同一形态。
 */
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import '@xterm/xterm/css/xterm.css'
import type { Context } from '../context-types.ts'
import type { SessionScope } from './api.ts'
import type { SidebarTab } from './state.ts'
import { t } from './locales.ts'
import { isDarkScheme, subscribeColorScheme } from './theme.ts'
import {
  CMD_RUN_INJECTED_FIELD,
  CMD_RUN_SOURCE_KEY_FIELD,
  CMD_RUN_TITLE_FIELD,
  cmdRunCommandlineOf,
  cmdRunContentId,
  cmdRunInjectedOf,
  cmdRunInstanceOf,
  cmdRunInteractionOf,
  cmdRunRunOf,
  nextCmdRunMeta,
  workdirFromCommandline,
} from './commands-open.ts'
import { detectWaitInput } from '../command-interaction.ts'
import { webTerminals, type HostTerminalEnvironment, type HostTerminalView, type HostTerminalViewState } from './terminal-client.ts'
import { useTerminalHoldRecovery } from './terminal-hold-recovery.ts'
import { reportExecLogAppend, reportExecLogUpdate } from './exec-log-store.ts'
import type { ExecLogRow } from '../exec-log.ts'
import { attachPasteTakeover, bindSurfaceTheme } from './terminal-surface.ts'
import { TerminalCommandRecorder } from './terminal-history.ts'
import terminalCss from './terminal.module.css'
import css from './commands.module.css'

/** The props the cmd-run view consumes from its tab descriptor. */
export interface CmdRunProps {
  ctx: Context
  scope: SessionScope
  tab: SidebarTab
  visible: boolean
}

/** tab.meta 里 sourceKey → 执行日志的来源标注（commands-open.ts 的命名空间约定）。 */
function execLogSourceOf(tab: { meta?: unknown }): ExecLogRow['source'] {
  const value = (tab.meta as Record<string, unknown> | null)?.[CMD_RUN_SOURCE_KEY_FIELD]
  const sourceKey = typeof value === 'string' ? value : ''
  if (sourceKey.startsWith('script:')) return 'script'
  if (sourceKey.startsWith('history:')) return 'rerun'
  return 'command'
}

/** 用户执行日志的上报簿记（按 instance#run 一次执行一份）。 */
interface ExecLogBook {
  /** append 响应铸的行 id（undefined = 上报失败/未回，终态没有定位键）。 */
  rowId: string | undefined
  /** 已上报的终态（stopped / ended 二选一先到先得，后到的不再覆盖）。 */
  reported: 'stopped' | 'ended' | undefined
  /** 输出采集（CmdRunScreen 的帧管道逐帧填充；终态上报时随行带走）。 */
  output: { text: string; totalChars: number }
}

export function CmdRunView({ ctx, scope, tab, visible }: CmdRunProps): ReactNode {
  const sessionId = scope.sessionId
  const service = useMemo(() => webTerminals(ctx), [ctx])
  const instance = cmdRunInstanceOf(tab)
  const run = cmdRunRunOf(tab)
  const contentId = cmdRunContentId(instance, run)
  const commandline = cmdRunCommandlineOf(tab) ?? ''
  const title = typeof (tab.meta as Record<string, unknown> | null)?.[CMD_RUN_TITLE_FIELD] === 'string'
    ? (tab.meta as Record<string, unknown>)[CMD_RUN_TITLE_FIELD] as string
    : tab.title
  const interactionPoints = cmdRunInteractionOf(tab)
  const model = useMemo(
    () => service?.view(sessionId, contentId, contentId),
    [service, sessionId, contentId],
  )
  const state = useSyncExternalStore(
    useMemo(() => (callback: () => void) => model?.state.subscribe(callback) ?? (() => {}), [model]),
    useCallback(() => model?.state.getSnapshot(), [model]),
  )
  const scheme = useSyncExternalStore(subscribeColorScheme, isDarkScheme)
  const [copied, setCopied] = useState(false)
  // 0.3 窗口 hold 释放竞态的自恢复（根因与边界见 terminal-hold-recovery.ts）：
  // 不修这一层，任何一次侧边栏布局提交都可能把刚铸的执行 tab 打成
  // 'failed'——命令行永远注入不进去，即「配置了无法执行」的现场。
  useTerminalHoldRecovery(model, state)

  // DOM 生命周期 only——detach 不关进程；关进程只发生在关 tab（onClose）与
  // 「重新运行」的显式 close。
  useEffect(() => {
    if (model === undefined) return
    return model.mount()
  }, [model])

  const patchMeta = useCallback((meta: Record<string, unknown>) => {
    try {
      ctx.get('betterSidebar')?.updateTab(tab.id, { meta }, sessionId)
    } catch {
      // minimal mock / 服务缺席：不阻塞注入（下次挂载再试）。
    }
  }, [ctx, tab.id, sessionId])

  // ── 用户执行日志（commands.execLog）──本 tab 一次执行的上报簿记。
  const execLog = useRef<ExecLogBook>({ rowId: undefined, reported: undefined, output: { text: '', totalChars: 0 } })
  // 世代（instance#run）变化 = 新的一次执行：簿记**就地**清零（不换对象——
  // output 对象已作为 prop 交给 CmdRunScreen 的帧管道，换对象会让清零后到达
  // 的早期帧写进旧账，直到下一次状态渲染才切回来）。
  useEffect(() => {
    execLog.current.rowId = undefined
    execLog.current.reported = undefined
    execLog.current.output.text = ''
    execLog.current.output.totalChars = 0
  }, [instance, run])
  // state 的镜像：append 的响应（异步）落地时要能读到「当下」的终端状态——
  // echo 这类快命令可能在 append 回来之前就已经退出。
  const latestState = useRef(state)
  latestState.current = state

  /**
   * 终态上报（ended / stopped 先到先得，后到的不再覆盖）。0 或未知退出码=ok、
   * >0=fail，与 agent 执行历史的判定同一约定；输出尾随行带走（采集缺席时
   * 不动该字段，视图给「输出请进执行 tab 查看」占位）。
   */
  const reportFinal = useCallback((mode: 'ended' | 'stopped', info: HostTerminalViewState['info']): void => {
    const book = execLog.current
    if (book.rowId === undefined || book.reported !== undefined) return
    book.reported = mode
    const tail = book.output
    reportExecLogUpdate(book.rowId, {
      ...(mode === 'stopped'
        ? { status: 'stopped' as const }
        : {
          status: (info?.state === 'failed' || (info?.exitCode !== null && info?.exitCode !== undefined && info.exitCode > 0)
            ? 'fail'
            : 'ok') as ExecLogRow['status'],
          ...(info?.state === 'exited' && info.exitCode !== null ? { exitCode: info.exitCode } : {}),
        }),
      finishedAt: Date.now(),
      ...(tail.totalChars > 0 ? { outputTail: tail.text, truncated: tail.totalChars > tail.text.length } : {}),
    })
  }, [])

  // 命令行注入：首次 writable 且 meta 尚未标记已注入。标记持久（写回 meta），
  // reload 重挂同一进程不重发；「重新运行」重置标记后走同一通路。
  useEffect(() => {
    if (model === undefined || commandline === '' || state?.writable !== true) return
    if (cmdRunInjectedOf(tab)) return
    model.write(`${commandline}\r`)
    patchMeta({ ...(tab.meta as Record<string, unknown>), [CMD_RUN_INJECTED_FIELD]: true })
    // 执行日志 append（running）：上报失败静默降级（exec-log-store 负责），
    // 不阻塞、不重试——日志是旁路，注入主流程到此已经完成。响应落地时若
    // 进程已经退出（快命令），立即补终态。
    void reportExecLogAppend({
      sessionId,
      source: execLogSourceOf(tab),
      name: title,
      commandline,
      workdir: workdirFromCommandline(commandline),
    }).then((rowId) => {
      execLog.current.rowId = rowId
      const info = latestState.current?.info
      if (info?.state === 'exited' || info?.state === 'failed') reportFinal('ended', info)
    })
  }, [model, commandline, state?.writable, tab, patchMeta, sessionId, title, reportFinal])

  // 终态上报：宿主报 exited/failed 即落格（append 尚未回时 reportFinal 在
  // rowId 缺席下自守，等 append 的 then 补报）。
  useEffect(() => {
    const info = state?.info
    if (info?.state !== 'exited' && info?.state !== 'failed') return
    reportFinal('ended', info)
  }, [state, reportFinal])

  /** 重新运行：关旧进程 → bump 世代 + 重置注入标记（命令行沿用 meta，不重弹窗）。 */
  const rerun = useCallback(() => {
    // close 是「保存关闭意图后立即释放」的同步调用（WebTerminalsFace 的契约
    // ——进程清理活得比 DOM 卸载久），失败由宿主侧自理，这里无需 catch。
    service?.close(sessionId, contentId, contentId)
    try {
      ctx.get('betterSidebar')?.updateTab(tab.id, { meta: nextCmdRunMeta(tab) }, sessionId)
    } catch {
      // 服务缺席时无 tab 可更新——旧进程已关，界面随状态显示退出。
    }
  }, [service, sessionId, contentId, ctx, tab])

  /** 停止：Ctrl+C（`\x03`）——交互脚本与前台进程都认。 */
  const stop = useCallback(() => {
    model?.write('\x03')
    // 执行日志：用户主动停止先落 stopped；之后宿主的 exited 帧（exit 130 等）
    // 不再覆盖（先到先得）。
    reportFinal('stopped', latestState.current?.info)
  }, [model, reportFinal])

  /** 关闭 tab：走 service.closeTab，descriptor 的 onClose 关宿主终端进程。 */
  const closeTab = useCallback(() => {
    try {
      ctx.get('betterSidebar')?.closeTab(tab.id, { sessionId })
    } catch {
      // minimal mock：无 tab 面可关，静默。
    }
  }, [ctx, tab.id, sessionId])

  const copyCommandline = useCallback(() => {
    void navigator.clipboard?.writeText(commandline).then(() => {
      setCopied(true)
      setTimeout(() => { setCopied(false) }, 1200)
    }).catch(() => {})
  }, [commandline])

  if (service === undefined) {
    return (
      <section className={css.cmdRunRoot} data-dsh-cmd-run="" data-cmd-run-state="unavailable">
        <p className={css.cmdRunNotice} role="alert">{t('terminalUnavailable')}</p>
      </section>
    )
  }
  if (model === undefined || state === undefined) return null

  const info = state.info
  const running = info?.state === 'running' && state.phase === 'connected'

  return (
    <section className={css.cmdRunRoot} data-dsh-cmd-run="" data-cmd-run-state={info?.state ?? state.phase}>
      <div className={css.cmdRunHead}>
        <span className={css.cmdRunTitle}>{title}</span>
        <span className={`${css.badge} ${running ? css.badgeLive : ''}`} data-cmd-run-badge="state">
          {stateBadgeOf(info?.state, info?.exitCode)}
        </span>
        <span className={css.cmdRunHeadActions}>
          <button type="button" className={css.ghostButton} onClick={rerun}>{t('cmdRunRerun')}</button>
          {running && <button type="button" className={css.ghostButton} onClick={stop}>{t('cmdRunStop')}</button>}
          <button type="button" className={css.ghostButton} onClick={closeTab}>{t('close')}</button>
        </span>
      </div>
      <div className={css.cmdRunCommandline}>
        <code className={css.cmdRunCommandlineText}>{commandline}</code>
        <button type="button" className={css.iconButton} aria-label={copied ? t('copied') : t('copy')} title={copied ? t('copied') : t('copy')} onClick={copyCommandline}>
          {copied ? '✓' : '⧉'}
        </button>
      </div>
      {interactionPoints !== undefined && interactionPoints.length > 0 && (
        <div className={css.cmdRunChips} data-cmd-run-chips="">
          {interactionPoints.slice(0, 6).map(point => (
            <span key={point.line} className={css.badge} title={point.hint}>
              {t('cmdRunInteractionChip', { line: point.line })} {point.snippet.slice(0, 60)}
            </span>
          ))}
        </div>
      )}
      {state.info !== undefined && (
        <CmdRunScreen
          model={model}
          state={state}
          visible={visible}
          scheme={scheme}
          label={title}
          sessionId={sessionId}
          output={execLog.current.output}
        />
      )}
      <CmdRunQuickInput model={model} running={running} label={title} />
      {state.error !== undefined && state.issue === undefined && (
        <p className={css.cmdRunNotice} role="alert">{t('terminalError')}: {state.error}</p>
      )}
    </section>
  )
}

/** 状态徽标文案：运行中 / 已退出(exitCode) / 失败；其余相位不显示。 */
function stateBadgeOf(state: 'running' | 'exited' | 'failed' | undefined, exitCode: number | null | undefined): string | null {
  if (state === 'running') return t('jobStatusRunning')
  if (state === 'exited') return t('cmdRunExited', { code: exitCode === null || exitCode === undefined ? '?' : String(exitCode) })
  if (state === 'failed') return t('jobStatusFailed')
  return null
}

interface CmdRunScreenProps {
  model: HostTerminalView
  state: HostTerminalViewState
  visible: boolean
  scheme: boolean
  label: string
  /** 会话 id：命令历史日志按会话共享（与终端 tab 同一份）。 */
  sessionId: string
  /**
   * 输出采集（用户执行日志的 outputTail 来源）：本视图看到的累计字符数与
   * 滚动的屏幕尾部（≤2000 字符）。可变对象由 CmdRunView 持有（一次执行的
   * 簿记），帧管道逐帧就地填充——不触发渲染。
   */
  output: { text: string; totalChars: number }
}

/** xterm 屏幕（frame→xterm→acknowledge、fit），并维护「屏幕尾部」文本给等待输入启发。 */
function CmdRunScreen({ model, state, visible, scheme, label, sessionId, output }: CmdRunScreenProps): ReactNode {
  const element = useRef<HTMLDivElement | null>(null)
  const emulator = useRef<Terminal | undefined>(undefined)
  const fit = useRef<FitAddon | undefined>(undefined)
  const lastRevision = useRef(0)
  const lastOutputAt = useRef(Date.now())
  const [waiting, setWaiting] = useState(false)
  const commandRecorderRef = useRef<TerminalCommandRecorder | undefined>(undefined)
  const current = useRef({ state, visible })
  current.current = { state, visible }

  useLayoutEffect(() => {
    const node = element.current
    if (node === null) return
    const xterm = new Terminal({
      fontFamily: getComputedStyle(node).fontFamily,
      fontSize: 13,
      minimumContrastRatio: 4.5,
      cursorBlink: true,
      scrollback: current.current.state.environment?.scrollback ?? 0,
    })
    const addon = new FitAddon()
    xterm.loadAddon(addon)
    xterm.open(node)
    xterm.textarea?.setAttribute('aria-label', label)
    emulator.current = xterm
    fit.current = addon
    lastRevision.current = 0
    // 粘贴接管（与终端 tab 同一套：ANSI 剥离 + 字面 ^[[200~ 净化 + 括号粘贴）。
    const paste = attachPasteTakeover(node, xterm, (data) => { model.write(data) })
    // 命令历史：与终端 tab 喂进同一份会话日志。快捷输入行走 model.write 直写
    // （不经 onData），有 shell integration（OSC 133 C）时同样会被记录。
    const commandRecorder = new TerminalCommandRecorder({
      sessionId,
      readCursorLine: () => {
        const buffer = xterm.buffer?.active
        const line = buffer?.getLine(buffer.baseY + buffer.cursorY)
        return line?.translateToString(true) ?? ''
      },
    })
    commandRecorderRef.current = commandRecorder
    const osc133 = xterm.parser?.registerOscHandler?.(133, (data) => {
      commandRecorder.handleOsc133(data)
      return false
    })
    const input = xterm.onData((data) => {
      commandRecorder.handleInput(data)
      model.write(data)
    })
    const measure = (): void => {
      const live = current.current
      if (!live.visible || !live.state.writable || node.clientWidth === 0 || node.clientHeight === 0) return
      fitScreen(xterm, addon, live.state.environment, model)
    }
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(node)
    return () => {
      observer?.disconnect()
      input.dispose()
      osc133?.dispose()
      paste.dispose()
      commandRecorder.dispose()
      commandRecorderRef.current = undefined
      xterm.dispose()
      emulator.current = undefined
      fit.current = undefined
    }
  }, [model, label, sessionId])

  // 主题桥（防御版）：颜色未就绪时挂 <head> 样式监听，落地即应用——不再有
  // 「主题 CSS 未到就读到透明底」的白屏窗口（见 bindSurfaceTheme）。
  useLayoutEffect(() => {
    const node = element.current
    const xterm = emulator.current
    if (node === null || xterm === undefined) return
    return bindSurfaceTheme(node, xterm)
  }, [scheme, model, state.phase])

  // frame 协议：snapshot 整屏重放、output 追加，然后 ACK 放行下一帧。
  useLayoutEffect(() => {
    const xterm = emulator.current
    const render = state.render
    if (xterm === undefined || render === undefined || render.revision <= lastRevision.current) return
    lastRevision.current = render.revision
    // 命令历史采集在渲染前喂（运行中记录输出帧；空闲时只做基线捕获）。
    commandRecorderRef.current?.handleFrame(render.frame)
    if (render.frame.type === 'snapshot') {
      xterm.reset()
      xterm.resize(render.frame.info.cols, render.frame.info.rows)
      // 屏幕尾部（等待输入启发 + 用户执行日志的 outputTail 采集）：snapshot
      // 换整屏（本视图看到的总量 = 这屏），output 追加（累计计数）。
      output.text = render.frame.screen.slice(-2000)
      output.totalChars = render.frame.screen.length
    } else {
      output.text = `${output.text}${render.frame.data}`.slice(-2000)
      output.totalChars += render.frame.data.length
    }
    lastOutputAt.current = Date.now()
    setWaiting(false)
    xterm.write(render.frame.type === 'snapshot' ? render.frame.screen : render.frame.data, () => {
      model.acknowledge(render.revision)
    })
  }, [state.render, model, output])

  const { writable, environment, info } = state
  useLayoutEffect(() => {
    const xterm = emulator.current
    if (xterm === undefined) return
    xterm.options.disableStdin = !writable
    if (visible && writable) fitScreen(xterm, fit.current, environment, model)
    else if (info !== undefined && !writable) xterm.resize(info.cols, info.rows)
  }, [visible, writable, environment, info, model])

  // 「等待输入」启发：running 且 ≥1.5s 无新输出且屏幕尾部命中提示符正则。
  // 轮询 1s（帧回调里已即时清旗，轮询只负责点亮）。output 是稳定的簿记
  // 对象（同一引用被帧管道就地改写），进 deps 只为满足 exhaustive-deps。
  useEffect(() => {
    const timer = setInterval(() => {
      const live = current.current
      const still = live.state.info?.state === 'running'
      const quiet = Date.now() - lastOutputAt.current >= 1500
      const hit = still && quiet && detectWaitInput(output.text)
      setWaiting(hit)
    }, 1000)
    return () => { clearInterval(timer) }
  }, [output])

  // 等待输入点亮时把焦点交给 xterm（键入直接进进程）。
  useEffect(() => {
    if (waiting && visible && writable) emulator.current?.focus()
  }, [waiting, visible, writable])

  return (
    <div className={css.cmdRunScreenHost} data-cmd-run-screen="">
      {waiting && (
        <div className={css.cmdRunWaiting} role="status" data-cmd-run-waiting="">{t('cmdRunWaitingInput')}</div>
      )}
      <div className={terminalCss.screen} ref={element} />
    </div>
  )
}

/** 底部快捷输入行：文本输入 + 发送 + y / n（直接 write 行 + \r）。 */
function CmdRunQuickInput({ model, running, label }: { model: HostTerminalView; running: boolean; label: string }): ReactNode {
  const [line, setLine] = useState('')
  const send = useCallback(() => {
    if (line === '') return
    model.write(`${line}\r`)
    setLine('')
  }, [line, model])
  const quick = useCallback((text: string) => {
    model.write(`${text}\r`)
  }, [model])
  return (
    <div className={css.cmdRunInputRow} data-cmd-run-input="">
      <input
        className={css.input}
        value={line}
        aria-label={t('cmdRunInputAria')}
        placeholder={running ? t('cmdRunInputPlaceholder') : t('cmdRunInputEnded')}
        spellCheck={false}
        onChange={(event) => { setLine(event.target.value) }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            send()
          }
        }}
      />
      <button type="button" className={css.ghostButton} disabled={!running} onClick={send}>{t('sideChatSend')}</button>
      <button type="button" className={css.ghostButton} disabled={!running} aria-label={`${label} y`} onClick={() => { quick('y') }}>y</button>
      <button type="button" className={css.ghostButton} disabled={!running} aria-label={`${label} n`} onClick={() => { quick('n') }}>n</button>
    </div>
  )
}

/** Fit the emulator to its box and publish the size, clamped to the host's limits. */
function fitScreen(
  xterm: Terminal,
  addon: FitAddon | undefined,
  environment: HostTerminalEnvironment | undefined,
  model: HostTerminalView,
): void {
  const dimensions = addon?.proposeDimensions()
  if (dimensions === undefined || environment === undefined) return
  const cols = Math.min(dimensions.cols, environment.maxCols)
  const rows = Math.min(dimensions.rows, environment.maxRows)
  if (cols < 2 || rows < 1) return
  xterm.resize(cols, rows)
  model.resize(cols, rows)
}
