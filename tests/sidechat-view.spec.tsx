/**
 * Side Chat view render tests: tool rows with structured cards render the
 * host's ui-primitives Blocks (terminal surface from a bash call/result
 * pair), the turn-tail usage/duration line renders from the mapped
 * turnSummary row, and the connection banner follows `ctx.connection.state`
 * (shown + reconnect-click while disconnected, hidden once connected, with
 * an immediate transcript pull on recovery).
 *
 * The queue surface (2026-10-12): the unclaimed inbox renders as pending
 * bubbles with a working dequeue, a just-sent message echoes locally before
 * any durable event exists, the thinking spinner appears immediately, and the
 * composer bar's model picker lists the host catalog and pins a route. Every
 * thread function (model / threads / save / archive) must render in that
 * composer bar — below the input — never in a top header.
 *
 * The user-row surface (2026-10-16): all three user rows (durable history,
 * queued inbox, local echo) render VERBATIM plain text — a bare text node
 * under pre-wrap, never MarkdownText — so ASCII box art survives intact.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { act } from 'react-dom/test-utils'
import { renderRoot, setupReactAct } from './test-utils.ts'
import { SideChatView, consumeSidechatSeed } from '../src/client/SideChatView.tsx'
import { threadsChannelResetForTests } from '../src/client/use-sidechat-push.ts'
import { markSidechatThreadRead, sidechatReadAt } from '../src/client/sidechat-unread.ts'
import { sidechatWindows } from '../src/client/sidechat-windows.ts'
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives/client'
import { attachLocale } from '../src/client/locales.ts'
import css from '../src/client/SideChatView.module.css'
import type { Context, SidebarSessionList, SidebarSessionSummary } from '../src/context-types.ts'
import type { SidebarTab } from '../src/client/state.ts'

setupReactAct()

/** Minimal structural fake of the DSH LocaleService face the sidebar uses. */
class FakeLocale {
  active: string = 'zh'
  getSnapshot(): { active: string } {
    return { active: this.active }
  }
  subscribe(_fn: () => void): () => void {
    return () => {}
  }
  register(_ns: string, _locale: string, _dict: Record<string, string>): () => void {
    return () => {}
  }
}

/** The thread's own (seed-cut) event log the sidechat.events stub serves. */
const EVENTS = [
  { type: 'session/end-seed', seq: 0, time: 0, data: {} },
  { type: 'user/message', seq: 1, time: 1_000, data: { content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }, surfaceOp: 'append' },
  { type: 'turn/start', seq: 2, time: 2_000, data: { turn: 1 } },
  { type: 'tool/call', seq: 3, time: 3_000, data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"command":"echo sidechat-ok-42"}' } },
  {
    type: 'tool/result',
    seq: 4,
    time: 4_000,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: {
        source: { kind: 'tool', callId: 'c1' },
        content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'sidechat-ok-42\n[exit code: 0]' }] }],
      },
    },
  },
  {
    type: 'assistant/message',
    seq: 5,
    time: 5_000,
    surfaceOp: 'append',
    data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'done' }] }, usage: { inputTokens: 1_200, outputTokens: 345 } },
  },
  { type: 'turn/end', seq: 6, time: 6_000, data: { turn: 1, reason: 'completed' } },
]

/** A subscribable sessions-list snapshot (mirror of the runtime list feed). */
function makeStore(initial: SidebarSessionList) {
  const snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: (): SidebarSessionList => snapshot,
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
  }
}

/**
 * The smallest WebSocket the view's push hook talks to. The view spec never
 * exercises the socket itself (tests/use-sidechat-push.spec.ts does), it only
 * has to keep the hook from opening a REAL connection: jsdom's WebSocket
 * would fail asynchronously and the hook's backoff would leave timers behind.
 */
class FakeSocket {
  static instances: FakeSocket[] = []
  static readonly OPEN = 1
  static readonly CONNECTING = 0
  readonly url: string
  readyState = FakeSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  sent: string[] = []
  constructor(url: string) {
    this.url = url
    FakeSocket.instances.push(this)
  }
  send(frame: string): void { this.sent.push(frame) }
  close(): void { this.readyState = 3 }
  /** The host's connection acknowledgement (fires the hook's open path). */
  open(): void { this.readyState = FakeSocket.OPEN; this.onopen?.() }
  /** One host frame (a `{threadId}` or `{scope:'threads'}` notice). */
  frame(payload: unknown): void { this.onmessage?.({ data: JSON.stringify(payload) }) }
  /** A drop WITHOUT a clean close (the hook's retry path). */
  drop(): void { this.onclose?.() }
  /** The frames the hook sent, as parsed objects (control frames, loosely
   *  typed — the specific shapes are asserted where they matter). */
  frames(): Array<Record<string, unknown>> {
    return this.sent.map(raw => JSON.parse(raw) as Record<string, unknown>)
  }
}

/** A settable connection-state snapshot (the alpha.2 ConnectionHandle face). */
function makeConnection(initial: 'connected' | 'disconnected' | 'connecting') {
  let snapshot: 'connected' | 'disconnected' | 'connecting' = initial
  const listeners = new Set<() => void>()
  return {
    state: {
      getSnapshot: () => snapshot,
      subscribe: (fn: () => void) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
    },
    reconnect: vi.fn(),
    set(next: 'connected' | 'disconnected' | 'connecting'): void {
      snapshot = next
      for (const fn of [...listeners]) fn()
    },
  }
}

type Connection = ReturnType<typeof makeConnection>

/** The client context face SideChatView touches (everything inert but list). */
function makeCtx(store: ReturnType<typeof makeStore>, connection?: Connection): Context {
  return {
    sessions: { list: store },
    ...(connection !== undefined ? { connection } : {}),
    get: (key: string) => (key === 'betterSidebar' ? { updateTab: vi.fn(), openTab: vi.fn() } : undefined),
  } as unknown as Context
}

/** The archive set feed + the archiving service — the two host faces the
 *  header's archive button reaches for, neither of them on the plugin's own
 *  context type (`workspaces` is the session list, `uiWorkspace` the session
 *  surface), so both ride the same `get` probe the view uses. */
interface ArchiveHost {
  archivedIds: string[]
  archiveSession: ReturnType<typeof vi.fn>
  betterSidebar: { updateTab: ReturnType<typeof vi.fn>; openTab: ReturnType<typeof vi.fn> }
}

function makeArchiveHost(archivedIds: string[] = []): ArchiveHost {
  return {
    archivedIds,
    archiveSession: vi.fn(async () => {}),
    betterSidebar: { updateTab: vi.fn(), openTab: vi.fn() },
  }
}

/** makeCtx plus the archive host faces (the archive cases' whole subject). */
function makeArchiveCtx(store: ReturnType<typeof makeStore>, host: ArchiveHost): Context {
  return {
    sessions: { list: store },
    get: (key: string) => {
      if (key === 'betterSidebar') return host.betterSidebar
      if (key === 'workspaces') {
        return { list: { getSnapshot: () => ({ archivedSessionIds: host.archivedIds }), subscribe: vi.fn(() => () => {}) } }
      }
      if (key === 'uiWorkspace') return { archiveSession: host.archiveSession }
      return undefined
    },
  } as unknown as Context
}

/** The composer-bar archive button (its aria-label is the only such name). */
function archiveButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>('button[aria-label="归档这条侧边对话（在会话列表的「显示已归档」里可找回）"]')
  if (button === null) throw new Error('the composer-bar archive button is absent')
  return button
}

/** Flush the click's promise chain (the archive request and the rebind). */
async function clickArchive(button: HTMLButtonElement): Promise<void> {
  await act(async () => {
    button.click()
    await Promise.resolve()
    await Promise.resolve()
  })
}

function jsonResponse(value: unknown): Response {
  return { ok: true, status: 200, json: async () => value } as unknown as Response
}

/** The thread's own log BEFORE any model output: a message was sent, nothing
 *  has streamed yet (the immediate thinking-spinner case). */
const EARLY_EVENTS = EVENTS.slice(0, 5)

let eventsPulls = 0
/** The wire values the fetch stub serves; each test overrides what it reads. */
let eventsValue: unknown[] = EVENTS
let pendingValue: unknown[] = []
let infoValue: Record<string, unknown> = { live: false, provider: 'deepseek', preset: 'side' }
let catalogValue: Record<string, unknown> = { available: false, groups: [], failures: [] }
let modelCalls: Record<string, unknown>[] = []
let dequeueCalls: Record<string, unknown>[] = []
/** The ws threads channel's census answer + its pull log (overlay cases). */
let threadsValue: { rows: unknown[]; degraded: boolean } = { rows: [], degraded: false }
let threadsPulls = 0
let threadsPayloads: Record<string, unknown>[] = []
/** How many `sidechat.start` requests the current test issued. */
let startCalls = 0
/** Non-null while a test wants `sidechat.prompt` to stay in flight. */
let promptHold: Promise<void> | null = null
/** Non-null to make `sidechat.prompt` answer a failed envelope. */
let promptError: string | null = null

/** EVENTS with the durable user message carrying an identity (dedupe cases). */
function eventsWithUserId(id: string, text?: string): unknown[] {
  return EVENTS.map(event => (event.type === 'user/message'
    ? {
      ...event,
      data: {
        ...event.data,
        id,
        ...(text !== undefined ? { content: [{ type: 'text', text }] } : {}),
      },
    }
    : event))
}

/** Type into the composer the way a user does (React's value tracker must be
 *  bypassed, hence the prototype setter). */
function typeComposer(container: HTMLElement, text: string): void {
  const field = container.querySelector('textarea')
  if (field === null) throw new Error('the composer is missing')
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  setter?.call(field, text)
  field.dispatchEvent(new Event('input', { bubbles: true }))
}

beforeEach(() => {
  attachLocale(new FakeLocale())
  FakeSocket.instances = []
  vi.stubGlobal('WebSocket', FakeSocket)
  // The global threads channel is module state (shared subscription +
  // alignment cache): never let one test's census leak into the next.
  threadsChannelResetForTests()
  // A parked reopen seed is module state: never let it leak between tests.
  consumeSidechatSeed()
  eventsPulls = 0
  eventsValue = EVENTS
  pendingValue = []
  infoValue = { live: false, provider: 'deepseek', preset: 'side' }
  catalogValue = { available: false, groups: [], failures: [] }
  modelCalls = []
  dequeueCalls = []
  startCalls = 0
  threadsValue = { rows: [], degraded: false }
  threadsPulls = 0
  threadsPayloads = []
  promptHold = null
  promptError = null
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    const method = String(url).split('/').pop()
    const payload: Record<string, unknown> = init?.body === undefined
      ? {}
      : JSON.parse(String(init.body)) as Record<string, unknown>
    if (method === 'sidechat.events') {
      eventsPulls += 1
      return jsonResponse({ ok: true, value: { events: eventsValue, live: [], pending: pendingValue } })
    }
    if (method === 'sidechat.threads') {
      threadsPulls += 1
      threadsPayloads.push(payload)
      return jsonResponse({ ok: true, value: threadsValue })
    }
    if (method === 'sidechat.info') return jsonResponse({ ok: true, value: infoValue })
    if (method === 'sidechat.models') return jsonResponse({ ok: true, value: catalogValue })
    if (method === 'sidechat.start') {
      startCalls += 1
      return jsonResponse({ ok: true, value: { childId: 'session-new' } })
    }
    if (method === 'sidechat.model') {
      modelCalls.push(payload)
      return jsonResponse({ ok: true, value: { accepted: true, selection: payload } })
    }
    if (method === 'sidechat.dequeue') {
      dequeueCalls.push(payload)
      // The host really takes the message out; the follow-up pull must agree.
      pendingValue = pendingValue.filter(item => (item as { id?: unknown }).id !== payload.messageId)
      return jsonResponse({ ok: true, value: { accepted: true, removed: 1 } })
    }
    if (method === 'sidechat.prompt') {
      if (promptError !== null) {
        return {
          ok: false,
          status: 500,
          json: async () => ({ ok: false, error: { code: 'prompt', message: promptError } }),
        } as unknown as Response
      }
      if (promptHold !== null) await promptHold
      return jsonResponse({ ok: true, value: { accepted: true } })
    }
    return jsonResponse({ ok: true, value: {} })
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  attachLocale(undefined)
  // A floating window is module state (page-level by design): never let a
  // test's pop-out leak into the next one's exclusion checks.
  for (const record of [...sidechatWindows.getSnapshot()]) sidechatWindows.close(record.threadId)
})

/** The bound-thread view props (tab meta pins threadId 't1'). */
function viewProps(ctx: Context) {
  const tab: SidebarTab = { id: 'tab1', type: 'sidechat', title: '线程一', meta: { threadId: 't1' } }
  return { ctx, scope: { sessionId: 'root', cwd: '/p' }, tab, visible: true }
}

/** The sessions-list snapshot with one idle side thread bound to 'root'. */
function threadStore(): ReturnType<typeof makeStore> {
  return makeStore({
    byId: {
      root: { id: 'root', displayTitle: '主会话', running: false },
      t1: { id: 't1', displayTitle: 'Side: 线程一', origin: 'subagent', parentId: 'root', running: false },
    },
    // The side thread's parent catalog (DSH 0.1.7 projection shape); the view
    // below reads the summary row, not the catalog, but the fixture is the
    // real snapshot shape so a future reader cannot copy a phantom field.
    projectionsBySession: {
      root: {
        values: {
          subagentCatalog: [{ id: 't1', createdAt: 1_000, mode: 'continuable', label: 'Side: 线程一' }],
        },
        state: 'ready',
        error: null,
      },
    },
  })
}

describe('SideChatView rendering', () => {
  it('renders the bash pair as a TerminalBlock and the turn tail with usage + duration', async () => {
    const props = viewProps(makeCtx(threadStore()))
    const { container, unmount } = renderRoot(createElement(SideChatView, props))
    await act(async () => {})  // flush the initial transcript pull
    const text = container.textContent ?? ''
    // Terminal surface: the command line and the marker-stripped output body.
    expect(text).toContain('echo sidechat-ok-42')
    expect(text).toContain('sidechat-ok-42')
    // Turn tail: 1.2K/345 compaction + 4s envelope-time duration.
    expect(text).toContain('输入 1.2K tok · 输出 345 tok · 4s')
    unmount()
  })

  it('shows the disconnect banner, reconnects on click, and pulls immediately on recovery', async () => {
    const connection = makeConnection('disconnected')
    const props = viewProps(makeCtx(threadStore(), connection))
    const { container, unmount } = renderRoot(createElement(SideChatView, props))
    await act(async () => {})  // flush the initial transcript pull
    expect(container.textContent ?? '').toContain('连接已断开')

    const button = container.querySelector<HTMLButtonElement>('button[aria-label="立即重连"]')
    expect(button).not.toBeNull()
    act(() => { button?.click() })
    expect(connection.reconnect).toHaveBeenCalledTimes(1)

    // Recovery hides the banner and triggers an immediate transcript pull.
    const pullsBefore = eventsPulls
    act(() => { connection.set('connected') })
    expect(container.textContent ?? '').not.toContain('连接已断开')
    expect(eventsPulls).toBeGreaterThan(pullsBefore)
    unmount()
  })

  it('renders no banner without a connection service or while connected', async () => {
    const absent = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    expect(absent.container.textContent ?? '').not.toContain('连接已断开')
    absent.unmount()

    const connection = makeConnection('connected')
    const connected = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore(), connection))))
    expect(connected.container.textContent ?? '').not.toContain('连接已断开')
    connected.unmount()
  })
})

describe('SideChatView archive', () => {
  it('archives the bound thread with stopActivity and rebinds the tab to the newest remaining thread', async () => {
    const host = makeArchiveHost()
    const store = makeStore({
      byId: {
        root: { id: 'root', displayTitle: '主会话', running: false },
        t1: { id: 't1', displayTitle: 'Side: 线程一', origin: 'subagent', parentId: 'root', running: false },
        t2: { id: 't2', displayTitle: 'Side: 线程二', origin: 'subagent', parentId: 'root', running: false },
      },
      // The host's own catalog carries the creation order the fallback ranks by.
      projectionsBySession: {
        root: {
          values: {
            subagentCatalog: [
              { id: 't1', createdAt: 1_000, mode: 'continuable', label: 'Side: 线程一' },
              { id: 't2', createdAt: 2_000, mode: 'continuable', label: 'Side: 线程二' },
            ],
          },
          state: 'ready',
          error: null,
        },
      },
    })
    const props = viewProps(makeArchiveCtx(store, host))
    const { container, unmount } = renderRoot(createElement(SideChatView, props))
    await act(async () => {})  // flush the initial transcript pull

    await clickArchive(archiveButton(container))

    // The host's own archive capability, once, with a running agent settled.
    expect(host.archiveSession).toHaveBeenCalledTimes(1)
    expect(host.archiveSession).toHaveBeenCalledWith('t1', { stopActivity: true })
    // The tab moves to the newest remaining thread (t2 outranks t1 in the catalog).
    expect(host.betterSidebar.updateTab).toHaveBeenCalledTimes(1)
    expect(host.betterSidebar.updateTab).toHaveBeenCalledWith('tab1', { meta: { threadId: 't2' } })
    unmount()
  })

  it('disables the archive button while the thread runs and archives nothing on click', async () => {
    const host = makeArchiveHost()
    const store = makeStore({
      byId: {
        root: { id: 'root', displayTitle: '主会话', running: false },
        t1: { id: 't1', displayTitle: 'Side: 线程一', origin: 'subagent', parentId: 'root', running: true },
      },
    })
    const props = viewProps(makeArchiveCtx(store, host))
    const { container, unmount } = renderRoot(createElement(SideChatView, props))
    await act(async () => {})  // flush the initial transcript pull

    const button = archiveButton(container)
    expect(button.disabled).toBe(true)
    // A disabled button swallows the click: no request, no rebind.
    await clickArchive(button)
    expect(host.archiveSession).not.toHaveBeenCalled()
    expect(host.betterSidebar.updateTab).not.toHaveBeenCalled()
    unmount()
  })

  it('unbinds the tab to the empty state once no thread is left to switch to', async () => {
    const host = makeArchiveHost()
    const store = threadStore()  // the bound thread t1 is the only one under 'root'
    const props = viewProps(makeArchiveCtx(store, host))
    const { container, unmount } = renderRoot(createElement(SideChatView, props))
    await act(async () => {})  // flush the initial transcript pull

    await clickArchive(archiveButton(container))

    expect(host.archiveSession).toHaveBeenCalledWith('t1', { stopActivity: true })
    // `{}` rather than a dangling threadId: the panel unbinds instead of
    // staying bound to the session the host just archived.
    expect(host.betterSidebar.updateTab).toHaveBeenCalledTimes(1)
    expect(host.betterSidebar.updateTab).toHaveBeenCalledWith('tab1', { meta: {} })
    unmount()
  })
})

describe('SideChatView answer copy', () => {
  it('renders the settled answer with the main pane\'s copy action (raw markdown, check flash)', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    try {
      const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
      await act(async () => {})  // flush the initial transcript pull

      // The settled answer carries exactly one copy action — the answer
      // chrome the main conversation hangs under every answer.
      const copies = container.querySelectorAll<HTMLButtonElement>('button[aria-label="复制"]')
      expect(copies).toHaveLength(1)

      await act(async () => { copies[0]?.click() })

      // The raw markdown is what lands on the clipboard (the main pane's
      // contract), and the button flashes its copied state for the window.
      expect(writeText).toHaveBeenCalledTimes(1)
      expect(writeText).toHaveBeenCalledWith('done')
      expect(container.querySelector('button[aria-label="已复制"]')).not.toBeNull()
      unmount()
    } finally {
      delete (navigator as { clipboard?: unknown }).clipboard
    }
  })

  it('offers no copy action before any answer exists', async () => {
    eventsValue = EARLY_EVENTS
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull

    expect(container.querySelector('button[aria-label="复制"]')).toBeNull()
    unmount()
  })
})

describe('SideChatView composer copy-id', () => {
  /** The composer-bar copy-id button (its aria-label is the zh copy-id label
   *  — the answer copy actions use the bare 复制, so this never collides). */
  function copyIdButton(container: HTMLElement): HTMLButtonElement {
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="复制这条侧边对话的会话id（按住 Ctrl 点击改为复制引用文本）"]')
    if (button === null) throw new Error('the composer-bar copy-id button is absent')
    return button
  }

  it('a plain click writes the bound thread\'s session id to the clipboard', async () => {
    const writeId = vi.spyOn(primitives, 'writeClipboard').mockResolvedValue(true)
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull

    await act(async () => {
      copyIdButton(container).click()
      await Promise.resolve()
      await Promise.resolve()
    })

    // The tab's bound thread id — viewProps pins meta.threadId 't1' — is the
    // whole payload of a plain click.
    expect(writeId).toHaveBeenCalledTimes(1)
    expect(writeId).toHaveBeenCalledWith('t1')
    unmount()
    vi.restoreAllMocks()
  })

  it('Ctrl+click writes the reference sentence around the id instead', async () => {
    const writeId = vi.spyOn(primitives, 'writeClipboard').mockResolvedValue(true)
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull

    // The click carries the ctrl modifier the way fireEvent.click would.
    await act(async () => {
      copyIdButton(container).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))
      await Promise.resolve()
      await Promise.resolve()
    })

    // The sideChatCopyIdText locale sentence with the id interpolated in.
    expect(writeId).toHaveBeenCalledTimes(1)
    expect(writeId).toHaveBeenCalledWith('需要看历史dsh侧边对话会话 t1')
    unmount()
    vi.restoreAllMocks()
  })

  it('a successful copy flashes 已复制 for the flash window and restores the full label', async () => {
    vi.useFakeTimers()
    try {
      vi.spyOn(primitives, 'writeClipboard').mockResolvedValue(true)
      const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
      await act(async () => {})  // flush the initial transcript pull

      const button = copyIdButton(container)
      await act(async () => {
        button.click()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(button.getAttribute('aria-label')).toBe('已复制')

      // COPY_ID_FLASH_MS (1500) after the write the flash window closes and
      // the full copy-id label returns on the SAME button node.
      act(() => { vi.advanceTimersByTime(1600) })
      expect(button.getAttribute('aria-label')).toBe('复制这条侧边对话的会话id（按住 Ctrl 点击改为复制引用文本）')
      unmount()
    } finally {
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
  })

  it('a FAILED clipboard write keeps the full label (never claims a copy that did not happen)', async () => {
    const writeId = vi.spyOn(primitives, 'writeClipboard').mockResolvedValue(false)
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull

    await act(async () => {
      copyIdButton(container).click()
      await Promise.resolve()
      await Promise.resolve()
    })

    // The write was attempted with the id, the flash never lights up, and
    // nothing on the page claims 已复制.
    expect(writeId).toHaveBeenCalledWith('t1')
    expect(copyIdButton(container).getAttribute('aria-label')).toBe('复制这条侧边对话的会话id（按住 Ctrl 点击改为复制引用文本）')
    expect(container.textContent ?? '').not.toContain('已复制')
    unmount()
    vi.restoreAllMocks()
  })
})

describe('SideChatView user rows render verbatim (no markdown)', () => {
  /** The user text the three cases share: an ASCII box drawing whose shape
   *  depends on the newlines between the lines and the runs of interior
   *  alignment spaces inside them. The middle line ends in two trailing
   *  spaces — under markdown those read as a hard line break, so the spaces
   *  vanish from the render while a verbatim text node keeps every one. */
  const BOX_ART = ['┌──────┐', '│ 关闭   │\u0020\u0020', '└──────┘'].join('\n')

  /** The one user-row assertion pair: the bubble is a BARE text node (markdown
   *  always wraps prose in block elements — `<p>` at the very least — so a
   *  non-empty element child list means the row went back through
   *  MarkdownText) and its text matches the source character-for-character. */
  function verbatimBubble(container: HTMLElement, className: string | undefined): HTMLElement {
    if (className === undefined) throw new Error('the css module class map lacks the bubble class')
    const bubble = container.querySelector<HTMLElement>(`.${className}`)
    if (bubble === null) throw new Error(`the ${className} bubble is absent`)
    expect(bubble.children, 'the bubble must be a bare text node, no markdown blocks').toHaveLength(0)
    return bubble
  }

  it('renders a durable history user row char-for-char (newlines and alignment spaces survive)', async () => {
    eventsValue = eventsWithUserId('msg-box', BOX_ART)
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull

    expect(verbatimBubble(container, css.sidechatUser).textContent).toBe(BOX_ART)
    unmount()
  })

  it('renders the queued (pending) row char-for-char too', async () => {
    pendingValue = [{ id: 'm-queue', target: 'next-step', text: BOX_ART }]
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull

    expect(verbatimBubble(container, css.sidechatPendingText).textContent).toBe(BOX_ART)
    unmount()
  })

  it('renders the local echo char-for-char, newlines included', async () => {
    eventsValue = EARLY_EVENTS  // nothing durable yet: the echo is the only bubble
    promptHold = new Promise<void>(() => {})  // keep the send in flight
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull

    act(() => { typeComposer(container, BOX_ART) })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')?.click()
    })

    // handleSend trims the string ENDS only — the box art has none, so the
    // echo must carry the typed text through untouched.
    expect(verbatimBubble(container, css.sidechatPendingText).textContent).toBe(BOX_ART)
    unmount()
  })
})

describe('SideChatView queue, echo and model picker', () => {
  /** The catalogue the picker cases serve (the host's own shape). */
  const CATALOG = {
    available: true,
    groups: [{
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        { id: 'chat', name: 'Chat', reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } },
        { id: 'reasoner', name: 'Reasoner' },
      ],
    }],
    failures: [],
  }

  /** Open the portalled model menu and return its rows. */
  async function openModelMenu(container: HTMLElement): Promise<HTMLButtonElement[]> {
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="模型"]')
    if (trigger === null) throw new Error('the model picker trigger is absent')
    await act(async () => { trigger.click() })
    return [...document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')]
  }

  it('creates a fresh thread from the leftmost + button', async () => {
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull

    const plus = container.querySelector<HTMLButtonElement>('button[aria-label="新建对话"]')
    if (plus === null) throw new Error('the new-thread button must render')
    await act(async () => { plus.click() })
    await act(async () => { await Promise.resolve() })

    // Same route as the thread menu's "new" row: one sidechat.start, no prompt.
    expect(startCalls).toBe(1)
    unmount()
  })

  it('mirrors the main composer bar: icons left, model selector right', async () => {
    // A thread with no completed turn: save is disabled and its hint shows,
    // so the hint must land in the same band as the controls it explains.
    eventsValue = EARLY_EVENTS
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull

    const input = container.querySelector('textarea')
    expect(input).not.toBeNull()
    // The composer box is the input's own container; every thread action must
    // be INSIDE it. They used to live in a header above the transcript, where
    // the reader never noticed them.
    const composer = input!.parentElement
    expect(composer).not.toBeNull()
    const byLabel = (label: string): HTMLElement => {
      const control = container.querySelector<HTMLElement>(`button[aria-label="${label}"]`)
      expect(control, `${label} must render`).not.toBeNull()
      expect(composer!.contains(control), `${label} must live in the composer box`).toBe(true)
      return control!
    }
    const newThread = byLabel('新建对话')
    const threads = byLabel('切换线程 / 新建')
    const save = byLabel('保存为新会话')
    const archive = byLabel('归档这条侧边对话（在会话列表的「显示已归档」里可找回）')
    const copyId = byLabel('复制这条侧边对话的会话id（按住 Ctrl 点击改为复制引用文本）')
    const model = byLabel('模型')
    const send = byLabel('发送')

    /** Whether `later` follows `earlier` in document order. */
    const follows = (later: HTMLElement, earlier: HTMLElement): boolean =>
      (earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    // Five icon actions on the left — NEW THREAD FIRST, then threads · save ·
    // archive · copy-id — and the model selector on the right, right before
    // send (the main conversation's own bottom-bar arrangement).
    expect(follows(threads, newThread)).toBe(true)
    expect(follows(save, threads)).toBe(true)
    expect(follows(archive, save)).toBe(true)
    expect(follows(copyId, archive)).toBe(true)
    expect(follows(model, copyId)).toBe(true)
    expect(follows(send, model)).toBe(true)

    // Every control anchors a hover bubble on an ENABLED span inside the bar
    // (a disabled button fires no pointer events, so save/archive could not
    // explain themselves otherwise), and the native `title` bubble is gone:
    // the styled popup replaced it.
    for (const control of [newThread, threads, save, archive, copyId, model, send]) {
      expect(control.getAttribute('title'), 'no native title bubble').toBeNull()
      const anchor = control.parentElement
      expect(anchor?.tagName, 'each control sits in a hover anchor').toBe('SPAN')
      expect(composer!.contains(anchor), 'the anchor must be inside the composer box').toBe(true)
    }

    // No agent badge ("standard · deepseek-flash"): the selector names the
    // route, the preset only lives in its hover bubble.
    expect(composer!.textContent ?? '').not.toMatch(/side · deepseek/)

    // The save hint sits in the same band, immediately above the composer.
    const hint = [...container.querySelectorAll('div')]
      .find(node => node.textContent === '至少完成一轮对话后才能保存')
    expect(hint, 'the disabled-save hint must render').toBeDefined()
    expect(composer!.parentElement!.contains(hint!)).toBe(true)
    expect(hint!.compareDocumentPosition(input!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    unmount()
  })

  it('renders the unclaimed inbox as a pending bubble and drops it on the ✕', async () => {
    pendingValue = [{ id: 'm1', target: 'next-step', text: '排在队里的问题' }]
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull

    expect(container.textContent ?? '').toContain('排在队里的问题')
    expect(container.textContent ?? '').toContain('排队中')

    const button = container.querySelector<HTMLButtonElement>('button[aria-label="从队列移除"]')
    expect(button).not.toBeNull()
    await act(async () => { button?.click() })
    await act(async () => { await Promise.resolve() })

    // The wire call names the child and the message; the row left the view.
    expect(dequeueCalls).toEqual([{ childId: 't1', messageId: 'm1' }])
    expect(container.textContent ?? '').not.toContain('排在队里的问题')
    unmount()
  })

  it('never renders a claimed message twice (pending id already on a durable row)', async () => {
    eventsValue = eventsWithUserId('msg-7', 'claimed-once')
    pendingValue = [{ id: 'msg-7', target: 'next-step', text: 'claimed-once' }]
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull

    expect(container.textContent ?? '').toContain('claimed-once')
    // One bubble, not two: the durable user row is authoritative.
    expect((container.textContent ?? '').match(/claimed-once/g)).toHaveLength(1)
    // …and no dequeue affordance for a message the host already claimed.
    expect(container.querySelector('button[aria-label="从队列移除"]')).toBeNull()
    unmount()
  })

  it('echoes a sent message immediately, with the busy send button and the thinking spinner', async () => {
    // Nothing has been produced yet: the spinner must appear on its own.
    eventsValue = EARLY_EVENTS
    promptHold = new Promise<void>(() => {})  // the send stays in flight
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull

    act(() => { typeComposer(container, 'echo me') })
    const send = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')
    expect(send).not.toBeNull()
    await act(async () => { send?.click() })

    // The bubble is on screen before ANY durable event or pending row exists.
    expect(pendingValue).toEqual([])
    expect(container.textContent ?? '').toContain('echo me')
    expect(container.textContent ?? '').toContain('发送中…')
    // The spinner is immediate, not gated on the host's running flag…
    expect(container.textContent ?? '').toContain('正在深入…')
    // …and the send button is busy (the composer is NOT empty yet — only the
    // in-flight state can be what disables it).
    expect(send?.disabled).toBe(true)
    unmount()
  })

  it('retires the echo once the host reports the message pending', async () => {
    pendingValue = [{ id: 'm9', target: 'next-step', text: 'echo me' }]
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull

    act(() => { typeComposer(container, 'echo me') })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')?.click()
    })
    await act(async () => { await Promise.resolve() })

    // The pending bubble took over the echo: exactly one bubble, now queued.
    expect(container.textContent ?? '').toContain('排队中')
    expect(container.textContent ?? '').not.toContain('发送中…')
    expect((container.textContent ?? '').match(/echo me/g)).toHaveLength(1)
    unmount()
  })

  it('drops the echo and reports the failure when the send is rejected', async () => {
    promptError = 'provider rejected the message'
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull

    act(() => { typeComposer(container, 'doomed message') })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')?.click()
    })
    await act(async () => { await Promise.resolve() })

    expect(container.textContent ?? '').toContain('provider rejected the message')
    // The echo is gone (its bubble always carries a state word); the composer
    // keeps the text so the reader can retry.
    expect(container.textContent ?? '').not.toContain('发送中…')
    expect(container.textContent ?? '').not.toContain('排队中')
    expect(container.querySelector('textarea')?.value).toBe('doomed message')
    unmount()
  })

  it('shows the current model and pins the chosen route from the host catalog', async () => {
    infoValue = { live: false, provider: 'deepseek', model: 'chat', preset: 'side' }
    catalogValue = CATALOG
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull
    await act(async () => { await Promise.resolve() })  // flush the catalog read

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="模型"]')
    expect(trigger?.textContent).toContain('chat')

    const items = await openModelMenu(container)
    // The portalled menu renders outside the container: provider heading,
    // every model, and the reasoning submenu for the model in use.
    const menuText = document.body.textContent ?? ''
    expect(menuText).toContain('DeepSeek')
    expect(menuText).toContain('Reasoner')
    expect(menuText).toContain('推理强度')

    const reasoner = items.find(item => item.textContent?.includes('Reasoner'))
    expect(reasoner).toBeDefined()
    await act(async () => { reasoner?.click() })
    await act(async () => { await Promise.resolve() })

    // A plain route carries no reasoning effort (this model declares none).
    expect(modelCalls).toEqual([{ childId: 't1', provider: 'deepseek', model: 'reasoner' }])
    unmount()
  })

  it('pins one reasoning effort of the model in use', async () => {
    infoValue = { live: false, provider: 'deepseek', model: 'chat', reasoningEffort: 'low', preset: 'side' }
    catalogValue = CATALOG
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull
    await act(async () => { await Promise.resolve() })

    const items = await openModelMenu(container)
    // The efforts are flat rows of the same menu, NOT a nested submenu: the
    // host's submenu card opens to the RIGHT, off-screen from a picker pinned
    // to the sidebar's right edge (and it would freeze the panel's scrolling).
    expect(document.body.querySelector('[role="menu"] [aria-haspopup="menu"]')).toBeNull()
    expect(items.some(item => item.textContent?.includes('推理强度'))).toBe(false)
    expect(document.body.textContent ?? '').toContain('推理强度')

    const effort = items.find(item => item.textContent?.includes('High'))
    expect(effort).toBeDefined()
    await act(async () => { effort?.click() })
    await act(async () => { await Promise.resolve() })

    expect(modelCalls).toEqual([{ childId: 't1', provider: 'deepseek', model: 'chat', reasoningEffort: 'high' }])
    unmount()
  })

  it('offers only the inherited conversation when the host has no catalog', async () => {
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(threadStore()))))
    await act(async () => {})  // flush the initial transcript pull
    await act(async () => { await Promise.resolve() })

    const items = await openModelMenu(container)
    expect(items).toHaveLength(1)
    expect(items[0]?.disabled).toBe(true)
    expect(items[0]?.textContent).toContain('继承主对话')
    unmount()
  })
})

describe('SideChatView fresh open (no reattach)', () => {
  /** An unbound autoCreate tab — what a plain openTab without a parked seed
   *  mints (start-page capsule, service.openTab, …). */
  function autoCreateProps(ctx: Context) {
    const tab: SidebarTab = { id: 'tab-fresh', type: 'sidechat', title: '新对话', meta: { autoCreate: true } }
    return { ctx, scope: { sessionId: 'root', cwd: '/p' }, tab, visible: true }
  }

  it('a fresh open starts a NEW thread even when older threads exist', async () => {
    const host = makeArchiveHost()
    const { unmount } = renderRoot(createElement(SideChatView, autoCreateProps(makeArchiveCtx(threadStore(), host))))
    await act(async () => {})  // flush the start request

    // One sidechat.start — the old thread must NOT be reabsorbed into this
    // tab (the deleted reattach path used to bind the remembered/newest one).
    expect(startCalls).toBe(1)
    expect(host.betterSidebar.updateTab).toHaveBeenCalledTimes(1)
    expect(host.betterSidebar.updateTab).toHaveBeenCalledWith('tab-fresh', { meta: { threadId: 'session-new' } }, 'root')
    unmount()
  })

  it('a fresh open in a session without threads starts one too', async () => {
    const host = makeArchiveHost()
    const store = makeStore({ byId: { root: { id: 'root', displayTitle: '主会话', running: false } } })
    const { container, unmount } = renderRoot(createElement(SideChatView, autoCreateProps(makeArchiveCtx(store, host))))
    await act(async () => {})

    expect(startCalls).toBe(1)
    // The creating hero shows while the seat is being named.
    expect(container.textContent ?? '').toContain('正在创建侧边对话…')
    unmount()
  })

  it('a bound tab never re-creates: the start effect is the autoCreate path only', async () => {
    const host = makeArchiveHost()
    const { unmount } = renderRoot(createElement(SideChatView, viewProps(makeArchiveCtx(threadStore(), host))))
    await act(async () => {})  // flush the initial transcript pull

    expect(startCalls).toBe(0)
    expect(host.betterSidebar.updateTab).not.toHaveBeenCalled()
    unmount()
  })
})

describe('SideChatView top-right history list', () => {
  /** Two threads with catalog creation times: t2 is newer and RUNNING, t1 is
   *  the tab's bound (idle) thread. */
  function historyStore(): ReturnType<typeof makeStore> {
    return makeStore({
      byId: {
        root: { id: 'root', displayTitle: '主会话', running: false },
        t1: { id: 't1', displayTitle: 'Side: 线程一', origin: 'subagent', parentId: 'root', running: false },
        t2: { id: 't2', displayTitle: 'Side: 线程二', origin: 'subagent', parentId: 'root', running: true },
      },
      projectionsBySession: {
        root: {
          values: {
            subagentCatalog: [
              { id: 't1', createdAt: Date.now() - 300_000, mode: 'continuable', label: 'Side: 线程一' },
              { id: 't2', createdAt: Date.now() - 30_000, mode: 'continuable', label: 'Side: 线程二' },
            ],
          },
          state: 'ready',
          error: null,
        },
      },
    })
  }

  /** Open the history popover and return its card (portaled to body). */
  async function openHistory(container: HTMLElement): Promise<HTMLElement> {
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="历史对话"]')
    if (trigger === null) throw new Error('the top-right history button is absent')
    await act(async () => { trigger.click() })
    const card = document.body.querySelector<HTMLElement>('[role="dialog"]')
    if (card === null) throw new Error('the history popover must open')
    return card
  }

  /** Watermarks beyond every catalog date: the 全局未读 group stays empty so
   *  these cases keep testing the 本会话 list alone (the group has its own
   *  describe below). */
  function markHistoryThreadsRead(): void {
    markSidechatThreadRead('t1', Date.now() + 60_000)
    markSidechatThreadRead('t2', Date.now() + 60_000)
  }

  it('renders the corner button on the bound page and lists threads newest first', async () => {
    markHistoryThreadsRead()
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(historyStore()))))
    await act(async () => {})  // flush the initial transcript pull

    const card = await openHistory(container)
    const text = card.textContent ?? ''
    expect(text).toContain('历史对话')
    // Newest first: t2 (30s old → 刚刚) before t1 (5min old → 5 分钟前). t2
    // also RUNS, so it leads the RUNNING group too — its global row is the
    // card's first button, the 本会话 twin follows under this session's
    // header (the group split has its own cases below).
    const first = card.querySelector('button')?.textContent ?? ''
    expect(first).toContain('线程二')
    expect(text).toContain('刚刚')
    expect(text).toContain('5 分钟前')
    // The running thread carries the state word in its 本会话 row (运行中 =
    // sideChatBlockRunning, untouched by the group rename), the idle one the
    // idle word — and the GLOBAL group header is now 全局运行中.
    expect(text).toContain('全局运行中')
    expect(text).toContain('运行中')
    expect(text).toContain('空闲')
    unmount()
  })

  it('reopens a closed thread from a row through park + openTab (dedupe path)', async () => {
    markHistoryThreadsRead()
    const host = makeArchiveHost()
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeArchiveCtx(historyStore(), host))))
    await act(async () => {})

    const card = await openHistory(container)
    // t2 runs and lives in THIS session, so it ALSO rides the RUNNING group
    // (covered by its own cases below) — pick the 本会话 twin, the one
    // WITHOUT the global row class.
    const row = [...card.querySelectorAll<HTMLButtonElement>('button')]
      .filter(candidate => !candidate.className.includes(requiredClass(css.sidechatHistoryRowGlobal)))
      .find(candidate => candidate.textContent?.includes('线程二'))
    expect(row).toBeDefined()
    await act(async () => { row?.click() })

    // The popover closed, the seed is parked for createTab (a second consume
    // reads undefined — exactly one park per click), and the plain sidechat
    // openTab was issued: the descriptor turns it into `sidechat:t2`.
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(consumeSidechatSeed()).toBe('t2')
    expect(consumeSidechatSeed()).toBeUndefined()
    expect(host.betterSidebar.openTab).toHaveBeenCalledTimes(1)
    expect(host.betterSidebar.openTab).toHaveBeenCalledWith({ type: 'sidechat' }, { sessionId: 'root', cwd: '/p' })
    unmount()
  })

  it('re-clicking the CURRENT thread\'s row opens nothing', async () => {
    markHistoryThreadsRead()
    const host = makeArchiveHost()
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeArchiveCtx(historyStore(), host))))
    await act(async () => {})

    const card = await openHistory(container)
    const row = [...card.querySelectorAll<HTMLButtonElement>('button')]
      .find(candidate => candidate.textContent?.includes('线程一'))
    expect(row).toBeDefined()
    await act(async () => { row?.click() })

    expect(host.betterSidebar.openTab).not.toHaveBeenCalled()
    expect(consumeSidechatSeed()).toBeUndefined()
    unmount()
  })

  it('shows the empty state when the session has no side threads yet', async () => {
    const store = makeStore({ byId: { root: { id: 'root', displayTitle: '主会话', running: false } } })
    const tab: SidebarTab = { id: 'tab-fresh', type: 'sidechat', title: '新对话', meta: { autoCreate: true } }
    const { container, unmount } = renderRoot(createElement(SideChatView, {
      ctx: makeCtx(store), scope: { sessionId: 'root', cwd: '/p' }, tab, visible: true,
    }))
    await act(async () => {})

    const card = await openHistory(container)
    expect(card.textContent ?? '').toContain('暂无侧边对话')
    unmount()
  })

  // ---- The RUNNING group: the popover's TOP group ----------------------
  // rr: a FOREIGN-workspace thread that runs and is deliberately READ
  // (watermark beyond its stamp) — it must still surface, because "who is
  // executing" has nothing to do with read state. ru: foreign, idle,
  // unread — it feeds only 全局未读, proving the running filter is a real
  // filter and not "every global row". t1 stays the tab's bound thread.
  function runningStore(): ReturnType<typeof makeStore> {
    return makeStore({
      byId: {
        root: { id: 'root', displayTitle: '主会话', cwd: '/p', running: false },
        t1: { id: 't1', displayTitle: 'Side: 线程一', origin: 'subagent', parentId: 'root', running: false },
        ws2: { id: 'ws2', displayTitle: '另一工作区', cwd: '/other/proj', running: false },
        rr: { id: 'rr', displayTitle: 'Side: 外区跑着', origin: 'subagent', parentId: 'ws2', updatedAt: Date.now() - 30_000, running: true },
        ru: { id: 'ru', displayTitle: 'Side: 外区未读', origin: 'subagent', parentId: 'ws2', updatedAt: Date.now() - 60_000, running: false },
      },
    })
  }

  /** The popover's card element (the dialog may wrap it, so resolve the
   *  list container before walking its direct children). */
  function historyCard(dialog: HTMLElement): HTMLElement {
    return dialog.querySelector<HTMLElement>(`.${requiredClass(css.sidechatHistoryCard)}`) ?? dialog
  }

  it('lists a READ running thread in its own group ABOVE 全局未读, idle rows out', async () => {
    markSidechatThreadRead('rr', Date.now() + 60_000)  // read — must NOT evict it
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(runningStore()))))
    await act(async () => {})

    const card = historyCard(await openHistory(container))
    // Walk the card's direct children: [head, 全局运行中 header + count, rr
    // row, 全局未读 header + count, ru row, 本会话 header, t1 row…]. The
    // running header must sit ABOVE the unread header, its one row between
    // them.
    const labels = [...card.children].map(child => child.textContent ?? '')
    const runningHead = labels.indexOf('全局运行中1')
    const unreadHead = labels.indexOf('全局未读1')
    expect(runningHead).toBeGreaterThanOrEqual(0)
    expect(unreadHead).toBeGreaterThan(runningHead)
    const runningRow = card.children[runningHead + 1] as HTMLButtonElement
    expect(runningRow.textContent).toContain('外区跑着')
    expect(runningRow.textContent).toContain('proj · 另一工作区')
    // Running ≠ unread: the running row carries NO unread dot (its group
    // says "working right now"), the unread row keeps its dot.
    expect(runningRow.querySelector(`.${requiredClass(css.sidechatUnreadDot)}`)).toBeNull()
    const unreadRow = card.children[unreadHead + 1] as HTMLButtonElement
    expect(unreadRow.textContent).toContain('外区未读')
    expect(unreadRow.querySelector(`.${requiredClass(css.sidechatUnreadDot)}`)).not.toBeNull()
    // The corner badge stays UNREAD-only: one unread thread (ru), not two.
    expect(container.querySelector(`.${css.sidechatHistoryBadge}`)?.textContent).toBe('1')
    unmount()
  })

  it('reopens a RUNNING row of THIS session through park + openTab', async () => {
    markHistoryThreadsRead()
    const host = makeArchiveHost()
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeArchiveCtx(historyStore(), host))))
    await act(async () => {})

    const card = await openHistory(container)
    // historyStore's t2 runs inside THIS session: pick its RUNNING-group
    // row (the global class), not the 本会话 twin under the last header.
    const row = [...card.querySelectorAll<HTMLButtonElement>('button')]
      .filter(candidate => candidate.className.includes(requiredClass(css.sidechatHistoryRowGlobal)))
      .find(candidate => candidate.textContent?.includes('线程二'))
    expect(row).toBeDefined()
    await act(async () => { row?.click() })

    // Same contract as a 本会话 row: popover closed, seed parked exactly
    // once for the createTab, plain sidechat openTab in this scope.
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(consumeSidechatSeed()).toBe('t2')
    expect(consumeSidechatSeed()).toBeUndefined()
    expect(host.betterSidebar.openTab).toHaveBeenCalledTimes(1)
    expect(host.betterSidebar.openTab).toHaveBeenCalledWith({ type: 'sidechat' }, { sessionId: 'root', cwd: '/p' })
    unmount()
  })

  it('jumps from a RUNNING row across workspaces: mark read, parent-scope tab, main-view switch', async () => {
    const openSession = vi.fn()
    const betterSidebar = { openTab: vi.fn(), updateTab: vi.fn() }
    const ctx = {
      sessions: { list: runningStore() },
      get: (key: string) => {
        if (key === 'betterSidebar') return betterSidebar
        if (key === 'uiWorkspace') return { openSession }
        return undefined
      },
    } as unknown as Context
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(ctx)))
    await act(async () => {})

    const card = await openHistory(container)
    const row = [...card.querySelectorAll<HTMLButtonElement>('button')]
      .find(candidate => candidate.textContent?.includes('外区跑着'))
    expect(row).toBeDefined()
    await act(async () => { row?.click() })

    // The RUNNING group rides the SAME jump contract as the unread rows —
    // only the grouping differs (one shared handler in the view).
    expect(sidechatReadAt('rr')).toBeGreaterThan(0)
    expect(betterSidebar.openTab).toHaveBeenCalledTimes(1)
    expect(betterSidebar.openTab).toHaveBeenCalledWith({ type: 'sidechat' }, { sessionId: 'ws2', cwd: '/other/proj' })
    expect(consumeSidechatSeed()).toBe('rr')
    expect(openSession).toHaveBeenCalledTimes(1)
    expect(openSession).toHaveBeenCalledWith('ws2')
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    unmount()
  })

  it('keeps the bound thread and floating windows OUT of the RUNNING group', async () => {
    // t2 is historyStore's only runner. Bind the tab to it AND float it:
    // both surfaces hold the thread on screen, so no global group may list
    // it — a reader already watching a thread needs no "come back" row.
    markHistoryThreadsRead()
    const tab: SidebarTab = { id: 'tab-run', type: 'sidechat', title: '线程二', meta: { threadId: 't2' } }
    sidechatWindows.open({ threadId: 't2', sessionId: 'root', cwd: '/p', title: '线程二' })
    const { container, unmount } = renderRoot(createElement(SideChatView, {
      ctx: makeCtx(historyStore()), scope: { sessionId: 'root', cwd: '/p' }, tab, visible: true,
    }))
    await act(async () => {})

    const card = await openHistory(container)
    const globalRows = [...card.querySelectorAll<HTMLButtonElement>('button')]
      .filter(candidate => candidate.className.includes(requiredClass(css.sidechatHistoryRowGlobal)))
    expect(globalRows).toHaveLength(0)
    // Nothing unread either (both threads read or excluded) → no badge.
    expect(container.querySelector(`.${css.sidechatHistoryBadge}`)).toBeNull()
    unmount()
  })

  it('keeps the empty state hidden when ONLY the RUNNING group has rows', async () => {
    // No side thread of THIS session and nothing unread anywhere — before
    // the running group this card would read 暂无侧边对话; the lone runner
    // must suppress it (the empty text needs ALL THREE groups empty).
    markSidechatThreadRead('rr', Date.now() + 60_000)
    const store = makeStore({
      byId: {
        root: { id: 'root', displayTitle: '主会话', running: false },
        ws2: { id: 'ws2', displayTitle: '另一工作区', cwd: '/other/proj', running: false },
        rr: { id: 'rr', displayTitle: 'Side: 外区跑着', origin: 'subagent', parentId: 'ws2', updatedAt: Date.now() - 30_000, running: true },
      },
    })
    const tab: SidebarTab = { id: 'tab-lone', type: 'sidechat', title: '新对话', meta: { autoCreate: true } }
    const { container, unmount } = renderRoot(createElement(SideChatView, {
      ctx: makeCtx(store), scope: { sessionId: 'root', cwd: '/p' }, tab, visible: true,
    }))
    await act(async () => {})

    const card = await openHistory(container)
    const text = card.textContent ?? ''
    expect(text).toContain('全局运行中')
    expect(text).toContain('外区跑着')
    expect(text).not.toContain('暂无侧边对话')
    unmount()
  })
})

/** The css-module map is `Record<string, string>` (index access reads
 *  `string | undefined`): an absent key means the class was renamed out from
 *  under the test — fail loudly once, here, instead of at every query. */
function requiredClass(name: string | undefined): string {
  if (name === undefined) throw new Error('the css module class map lacks the class')
  return name
}

describe('SideChatView global unread group', () => {
  /** Open the history popover (portaled to body) — same steps as the 本会话
   *  describe above, kept local so the two suites stay independent. */
  async function openHistory(container: HTMLElement): Promise<HTMLElement> {
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="历史对话"]')
    if (trigger === null) throw new Error('the top-right history button is absent')
    await act(async () => { trigger.click() })
    const card = document.body.querySelector<HTMLElement>('[role="dialog"]')
    if (card === null) throw new Error('the history popover must open')
    return card
  }

  /** The bound thread t1 (never unread — excluded as the tab's own thread),
   *  a same-session unread thread, and a FOREIGN-workspace unread thread
   *  whose parent session sits in another cwd. */
  function unreadStore(): ReturnType<typeof makeStore> {
    return makeStore({
      byId: {
        root: { id: 'root', displayTitle: '主会话', cwd: '/p', running: false },
        t1: { id: 't1', displayTitle: 'Side: 线程一', origin: 'subagent', parentId: 'root', running: false },
        // Idle on purpose: a running thread would ALSO feed the RUNNING
        // group (its own cases live in the top-right describe above) and
        // muddy this suite's two-row expectations.
        local: { id: 'local', displayTitle: 'Side: 本区未读', origin: 'subagent', parentId: 'root', updatedAt: Date.now() - 30_000, running: false },
        ws2: { id: 'ws2', displayTitle: '另一工作区', cwd: '/other/proj', running: false },
        remote: { id: 'remote', displayTitle: 'Side: 外区线程', origin: 'subagent', parentId: 'ws2', updatedAt: Date.now() - 60_000, running: false },
      },
    })
  }

  /** makeCtx plus a readable uiWorkspace.openSession — the host bridge the
   *  cross-workspace jump rides (same face as the history-send jump). */
  function makeJumpCtx(store: ReturnType<typeof makeStore>): { ctx: Context; openSession: ReturnType<typeof vi.fn>; betterSidebar: { openTab: ReturnType<typeof vi.fn> } } {
    const openSession = vi.fn()
    const betterSidebar = { openTab: vi.fn(), updateTab: vi.fn() }
    const ctx = {
      sessions: { list: store },
      get: (key: string) => {
        if (key === 'betterSidebar') return betterSidebar
        if (key === 'uiWorkspace') return { openSession }
        return undefined
      },
    } as unknown as Context
    return { ctx, openSession, betterSidebar }
  }

  it('lists cross-workspace unread threads with workspace · parent and a badge, bound thread excluded', async () => {
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(unreadStore()))))
    await act(async () => {})

    // The badge rides the corner button: two unread threads.
    const badge = container.querySelector(`.${css.sidechatHistoryBadge}`)
    expect(badge?.textContent).toBe('2')

    const card = await openHistory(container)
    const text = card.textContent ?? ''
    // Both groups render, global first, with its count.
    expect(text).toContain('全局未读')
    expect(text).toContain('本会话')
    // Row content: workspace basename · parent session title; the bound
    // thread t1 must NOT leak into the global group.
    expect(text).toContain('proj · 另一工作区')
    expect(text).toContain('外区线程')
    expect(text).toContain('p · 主会话')
    const globalRows = [...card.querySelectorAll<HTMLButtonElement>('button')].filter(row => row.className.includes(requiredClass(css.sidechatHistoryRowGlobal)))
    expect(globalRows.map(row => row.textContent)).toEqual([
      expect.stringContaining('本区未读'),
      expect.stringContaining('外区线程'),
    ])
    unmount()
  })

  it('jumps cross-workspace on click: mark read, park thread, openTab under the parent scope, switch main view', async () => {
    const { ctx, openSession, betterSidebar } = makeJumpCtx(unreadStore())
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(ctx)))
    await act(async () => {})

    const card = await openHistory(container)
    const row = [...card.querySelectorAll<HTMLButtonElement>('button')]
      .find(candidate => candidate.textContent?.includes('外区线程'))
    expect(row).toBeDefined()
    await act(async () => { row?.click() })

    // Read on click (the watermark lands in the shared store)…
    expect(sidechatReadAt('remote')).toBeGreaterThan(0)
    // …the sidechat tab is seated under the PARENT session's scope…
    expect(betterSidebar.openTab).toHaveBeenCalledTimes(1)
    expect(betterSidebar.openTab).toHaveBeenCalledWith({ type: 'sidechat' }, { sessionId: 'ws2', cwd: '/other/proj' })
    // …the thread id parked for that tab's createTab…
    expect(consumeSidechatSeed()).toBe('remote')
    expect(consumeSidechatSeed()).toBeUndefined()
    // …and the main view switched to the parent session via the host bridge.
    expect(openSession).toHaveBeenCalledTimes(1)
    expect(openSession).toHaveBeenCalledWith('ws2')
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    unmount()
  })

  it('renders a thread whose parent session is missing as disabled and inert', async () => {
    const store = makeStore({
      byId: {
        root: { id: 'root', displayTitle: '主会话', running: false },
        t1: { id: 't1', displayTitle: 'Side: 线程一', origin: 'subagent', parentId: 'root', running: false },
        orphan: { id: 'orphan', displayTitle: 'Side: 孤线程', origin: 'subagent', parentId: 'ghost', updatedAt: Date.now() - 1_000, running: false },
      },
    })
    const { ctx, openSession, betterSidebar } = makeJumpCtx(store)
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(ctx)))
    await act(async () => {})

    const card = await openHistory(container)
    const row = [...card.querySelectorAll<HTMLButtonElement>('button')]
      .find(candidate => candidate.textContent?.includes('孤线程'))
    expect(row).toBeDefined()
    expect(row?.disabled).toBe(true)
    await act(async () => { row?.click() })

    // No navigation of any kind, and the popover stays open.
    expect(betterSidebar.openTab).not.toHaveBeenCalled()
    expect(openSession).not.toHaveBeenCalled()
    expect(consumeSidechatSeed()).toBeUndefined()
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()
    unmount()
  })

  it('caps the badge at 9+ when more than nine threads are unread', async () => {
    const byId: Record<string, SidebarSessionSummary> = {
      root: { id: 'root', displayTitle: '主会话', running: false },
      t1: { id: 't1', displayTitle: 'Side: 线程一', origin: 'subagent', parentId: 'root', running: false },
    }
    for (let index = 0; index < 10; index += 1) {
      byId[`bulk${index}`] = {
        id: `bulk${index}`,
        displayTitle: `Side: 批量${index}`,
        origin: 'subagent',
        parentId: 'root',
        updatedAt: Date.now() - (index + 1) * 1_000,
        running: false,
      }
    }
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(makeStore({ byId })))))
    await act(async () => {})

    expect(container.querySelector(`.${css.sidechatHistoryBadge}`)?.textContent).toBe('9+')
    unmount()
  })
})

/**
 * The GLOBAL threads overlay: the history popover's 全局运行中 / 全局未读
 * groups no longer trust the session-list store alone — and since the ws
 * threads channel became a DATA push, the host COMPUTES the census
 * server-side (from the roots the view reports on the same subscription)
 * and ships `{scope:'threads', rows, degraded}` frames that REPLACE the
 * overlay wholesale (store stays the base: fences + parent join). These
 * cases drive the real hook through a FakeSocket: the watch-frame roots
 * report, the zero-HTTP hot path, the degraded contract and the
 * reconnect-as-snapshot catch-up.
 */
describe('SideChatView global threads overlay (ws-pushed census)', () => {
  /** rr: a FOREIGN-workspace thread the STORE says is idle and undated —
   *  exactly the row the store is known to lag on. The ws census is the only
   *  source that can light it up. */
  function overlayStore(): ReturnType<typeof makeStore> {
    return makeStore({
      byId: {
        root: { id: 'root', displayTitle: '主会话', cwd: '/p', running: false },
        t1: { id: 't1', displayTitle: 'Side: 线程一', origin: 'subagent', parentId: 'root', running: false },
        ws2: { id: 'ws2', displayTitle: '另一工作区', cwd: '/other/proj', running: false },
        rr: { id: 'rr', displayTitle: 'Side: 外区跑着', origin: 'subagent', parentId: 'ws2', running: false },
      },
    })
  }

  async function openHistory(container: HTMLElement): Promise<HTMLElement> {
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="历史对话"]')
    if (trigger === null) throw new Error('the top-right history button is absent')
    await act(async () => { trigger.click() })
    const card = document.body.querySelector<HTMLElement>('[role="dialog"]')
    if (card === null) throw new Error('the history popover must open')
    return card
  }

  /** The card element (the dialog may wrap it). */
  function historyCard(dialog: HTMLElement): HTMLElement {
    return dialog.querySelector<HTMLElement>(`.${requiredClass(css.sidechatHistoryCard)}`) ?? dialog
  }

  /** The host's census data frame, in the feed envelope. */
  function censusFrame(rows: unknown, degraded: boolean): { channel: string; data: Record<string, unknown> } {
    return { channel: 'sidechat', data: { scope: 'threads', rows, degraded } }
  }

  it('reports the census roots on the shared subscription and applies the pushed rows with zero HTTP', async () => {
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(overlayStore()))))
    const socket = FakeSocket.instances[0]!
    expect(socket.frames()).toEqual([])  // nothing before the host acks
    act(() => { socket.open() })
    // The bound thread rides its own sub; the GLOBAL channel is ONE shared
    // sub whose `watch` frame carries this view's roots (top-level sessions
    // only — t1/rr are origin:'subagent', the threads hang off roots).
    expect(socket.frames()).toEqual([
      { op: 'sub', channel: 'sidechat', args: { threadId: 't1' } },
      { op: 'sub', channel: 'sidechat', args: { threads: true } },
      { op: 'watch', channel: 'sidechat', args: { threads: true }, input: { roots: ['root', 'ws2'] } },
    ])
    // The push replaced the pull: no `sidechat.threads` call, ever.
    expect(threadsPulls).toBe(0)
    // The host's snapshot replaces the overlay wholesale: an unread
    // census-only row lights the badge without any HTTP round trip ('zz'
    // exists nowhere else — earlier describes read-mark 'rr' in localStorage).
    await act(async () => {
      socket.frame(censusFrame([
        { id: 'zz', title: 'Side: 全新', running: false, parentId: 'root', lastActivityAt: Date.now() - 1_000 },
      ], false))
    })
    expect(threadsPulls).toBe(0)
    expect(container.querySelector(`.${css.sidechatHistoryBadge}`)?.textContent).toBe('1')
    unmount()
  })

  it('lights a store-idle thread into 全局运行中 from the pushed census (store stays the join base)', async () => {
    // Read-marked: the row may ONLY surface through the running group, never
    // as unread — proves the census moved `running`, not the unread filter.
    markSidechatThreadRead('rr', Date.now() + 60_000)
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(overlayStore()))))
    const socket = FakeSocket.instances[0]!
    act(() => { socket.open() })
    await act(async () => {
      socket.frame(censusFrame([
        { id: 'rr', title: 'Side: 外区跑着', running: true, parentId: 'ws2', lastActivityAt: Date.now() - 30_000 },
      ], false))
    })

    const card = historyCard(await openHistory(container))
    const labels = [...card.children].map(child => child.textContent ?? '')
    const runningHead = labels.indexOf('全局运行中1')
    expect(runningHead).toBeGreaterThanOrEqual(0)
    const runningRow = card.children[runningHead + 1] as HTMLButtonElement
    expect(runningRow.textContent).toContain('外区跑着')
    // The parent join (workspace · parent title) still comes from the STORE:
    // the census carries ids, the store renders where the row leads.
    expect(runningRow.textContent).toContain('proj · 另一工作区')
    // Nothing unread → the badge stays absent (running never feeds it).
    expect(container.querySelector(`.${css.sidechatHistoryBadge}`)).toBeNull()
    unmount()
  })

  it('turns a census-only thread into a row through the store parent join', async () => {
    markSidechatThreadRead('rr', Date.now() + 60_000)
    // 'nn' exists nowhere in the client store — a thread created seconds ago
    // in THIS workspace, announced by the pushed census before the store
    // lists it.
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(overlayStore()))))
    const socket = FakeSocket.instances[0]!
    act(() => { socket.open() })
    await act(async () => {
      socket.frame(censusFrame([
        { id: 'nn', title: 'Side: 新线程', running: false, parentId: 'root', lastActivityAt: Date.now() - 5_000 },
      ], false))
    })

    expect(container.querySelector(`.${css.sidechatHistoryBadge}`)?.textContent).toBe('1')
    const card = historyCard(await openHistory(container))
    const row = [...card.querySelectorAll<HTMLButtonElement>('button')]
      .find(candidate => candidate.textContent?.includes('新线程'))
    expect(row).toBeDefined()
    // Parent join from the store row ('p · 主会话'), the global-row shape.
    expect(row?.textContent).toContain('主会话')
    expect(row?.className.includes(requiredClass(css.sidechatHistoryRowGlobal))).toBe(true)
    unmount()
  })

  it('keeps the store-derived groups when the pushed census answers degraded', async () => {
    // A store-side unread row (dated, idle) — the census is degraded, so the
    // groups must fall back to exactly what the store says.
    const store = makeStore({
      byId: {
        root: { id: 'root', displayTitle: '主会话', cwd: '/p', running: false },
        t1: { id: 't1', displayTitle: 'Side: 线程一', origin: 'subagent', parentId: 'root', running: false },
        ru: { id: 'ru', displayTitle: 'Side: 本区未读', origin: 'subagent', parentId: 'root', updatedAt: Date.now() - 60_000, running: false },
      },
    })
    const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(store))))
    const socket = FakeSocket.instances[0]!
    act(() => { socket.open() })
    await act(async () => { socket.frame(censusFrame([], true)) })
    expect(threadsPulls).toBe(0)

    expect(container.querySelector(`.${css.sidechatHistoryBadge}`)?.textContent).toBe('1')
    const card = historyCard(await openHistory(container))
    expect(card.textContent ?? '').toContain('本区未读')
    unmount()
  })

  it('re-arms the fresh subscription after a drop and re-open; the snapshot push is the catch-up (no polling in between)', async () => {
    markSidechatThreadRead('rr', Date.now() + 60_000)
    vi.useFakeTimers()
    try {
      const { container, unmount } = renderRoot(createElement(SideChatView, viewProps(makeCtx(overlayStore()))))
      const first = FakeSocket.instances[0]!
      act(() => { first.open() })
      await act(async () => { await vi.advanceTimersByTimeAsync(150) })
      expect(threadsPulls).toBe(0)

      // The wire drops; the hook retries forever (1s first backoff). No HTTP
      // fires while the socket is down — retries are not polls.
      act(() => { first.drop() })
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(threadsPulls).toBe(0)

      // The re-open replays the sub AND the stored watch input (the consumer
      // never re-reports), and the host's replay-armed snapshot arrives as
      // an ordinary data frame — still zero HTTP.
      const second = FakeSocket.instances[1]!
      expect(second).toBeDefined()
      act(() => { second.open() })
      expect(second.frames()).toEqual([
        { op: 'sub', channel: 'sidechat', args: { threadId: 't1' } },
        { op: 'sub', channel: 'sidechat', args: { threads: true } },
        { op: 'watch', channel: 'sidechat', args: { threads: true }, input: { roots: ['root', 'ws2'] } },
      ])
      await act(async () => {
        second.frame(censusFrame([
          { id: 'rr', title: 'Side: 外区跑着', running: true, parentId: 'ws2', lastActivityAt: Date.now() - 30_000 },
        ], false))
      })
      expect(threadsPulls).toBe(0)
      const card = historyCard(await openHistory(container))
      const labels = [...card.children].map(child => child.textContent ?? '')
      expect(labels).toContain('全局运行中1')
      unmount()
    } finally {
      vi.useRealTimers()
    }
  })
})
