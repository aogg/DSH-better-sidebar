/**
 * The unified changes tab shell: the 36px header's lens switcher swaps the
 * Git lens for the session lens, a Git-lens file row opens the shared preview
 * pane (loaded through the mocked git API, rendered by the shared DiffFiles
 * stack), and the session ops ride the mocked `changes.ops` fetch — driven by
 * WS `ops` invalidation frames now, never a timer: the event pull, the op
 * fold and the badge cache all live in the tab.
 *
 * The copy assertions below pin the zh strings (the test environment's
 * navigator may be a real Node one with an en locale), so a bare substring
 * check cannot accidentally pass on a different message.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { ChangesTab, opCountOf } from '../src/client/changes/ChangesTab.tsx'
import { createSidebarStore } from '../src/client/state.ts'
import { api, type GitStatusEntry, type GitStatusResult, type GitWorktree } from '../src/client/api.ts'
import { clearTabLoading, tabLoadingOf } from '../src/client/tab-loading.ts'
import { t } from '../src/client/locales.ts'
import type { Context } from '../src/context-types.ts'
import type { SidebarTab } from '../src/client/state.ts'

import { setupReactAct } from './test-utils.ts'
setupReactAct()

const MAIN = 'C:/repo/main'

/** One session-event row of the mocked `changesOps` answer (src optional:
 *  the merged subtree window stamps it, the single-log path does not). */
interface ScopeEvent {
  type: string
  seq: number
  time: number
  data: Record<string, unknown>
  src?: string
}

/** One synthetic tool/call + tool/result pair (write of one file). */
function writeEvents(seq: number, path: string): ScopeEvent[] {
  return [
    { type: 'tool/call', seq, time: seq, data: { name: 'write', callId: `w${seq}`, arguments: JSON.stringify({ file_path: path, content: 'body' }) } },
    { type: 'tool/result', seq: seq + 1, time: seq + 1, data: { message: { source: { kind: 'tool', callId: `w${seq}` }, content: [{ type: 'tool-result', content: [{ type: 'text', text: 'ok' }] }] } } },
  ]
}

/** One synthetic file-touching op of ANY kind (read/write/edit) with an
 *  optional source stamp — the session-scope specs' fixture builder. */
function fileEvents(seq: number, kind: 'read' | 'write' | 'edit', path: string, src?: string): ScopeEvent[] {
  const callId = `${kind[0]}${seq}`
  const args = kind === 'read'
    ? { file_path: path }
    : kind === 'write'
      ? { file_path: path, content: 'body' }
      : { file_path: path, old_string: 'old', new_string: 'new' }
  const text = kind === 'read' ? 'file body' : 'ok'
  const stamp = src === undefined ? {} : { src }
  return [
    { type: 'tool/call', seq, time: seq, ...stamp, data: { name: kind, callId, arguments: JSON.stringify(args) } },
    { type: 'tool/result', seq: seq + 1, time: seq + 1, ...stamp, data: { message: { source: { kind: 'tool', callId }, content: [{ type: 'tool-result', content: [{ type: 'text', text }] }] } } },
  ]
}

/**
 * One STABLE session-list snapshot per `byId` object: the tab resolves its
 * ops watch set (the session tree) from the list through
 * useSyncExternalStore, and a fresh object per getSnapshot call would loop
 * React's snapshot check into an update-depth crash. The WeakMap keys the
 * snapshot by the fixture object itself, so one fixture = one snapshot
 * identity for its whole test.
 */
const snapshotCache = new WeakMap<object, { byId: Record<string, unknown> }>()

/** The optional betterSidebar face patchMeta writes through (spy it to
 *  observe the persisted meta patches). */
interface BetterSidebarFake {
  updateTab: (...args: unknown[]) => void
}

function fakeContext(byId: Record<string, unknown> = {}, betterSidebar?: BetterSidebarFake): Context {
  let snapshot = snapshotCache.get(byId)
  if (snapshot === undefined) {
    snapshot = { byId }
    snapshotCache.set(byId, snapshot)
  }
  return {
    get: (key: string) => (key === 'betterSidebar' && betterSidebar !== undefined ? betterSidebar : undefined),
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => snapshot } },
  } as unknown as Context
}

function mount(
  root: Root,
  tab: SidebarTab = { id: 'git', type: 'git', title: 'Changes' },
  byId: Record<string, unknown> = {},
  betterSidebar?: BetterSidebarFake,
): void {
  act(() => {
    root.render(createElement(ChangesTab, {
      ctx: fakeContext(byId, betterSidebar),
      store: createSidebarStore(),
      scope: { sessionId: 'session', cwd: MAIN },
      tab,
      visible: true,
      onOpenFile: () => {},
      onOpenDiff: () => {},
    }))
  })
}

function mockGit(entries: GitStatusEntry[]): void {
  vi.spyOn(api, 'gitWorktrees').mockResolvedValue([
    { path: MAIN, branch: 'main', current: true, changes: entries.length },
  ] as GitWorktree[])
  vi.spyOn(api, 'gitStatus').mockResolvedValue({
    isRepo: true, branch: 'main', entries,
  } as GitStatusResult)
  vi.spyOn(api, 'gitBranch').mockResolvedValue({ current: 'main', names: ['main'] })
  vi.spyOn(api, 'gitLog').mockResolvedValue([])
}

/** One lens tab of the header's segmented control. */
function lensTab(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(tab => tab.textContent === label)
}

async function flushEffects(): Promise<void> {
  await act(async () => { await Promise.resolve() })
  await act(async () => { await Promise.resolve() })
}

/** A controllable WebSocket double: every push connector the tab mounts
 *  (the shared session-ops socket, the git lenses' git socket) builds its
 *  socket through the global, so the double records the instances and lets a
 *  test deliver host frames the way the host would. */
class PushSocket {
  static readonly OPEN = 1
  readyState = 0
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  constructor(readonly url: string) { pushSockets.push(this) }
  send(): void {}
  close(): void { this.closed = true }
}

/** Every socket double of the current test. */
const pushSockets: PushSocket[] = []

/** Deliver one `ops` invalidation frame of `sessionId` on the session
 *  channel of the multiplexed feed socket. */
async function deliverOps(sessionId: string): Promise<void> {
  await act(async () => {
    for (const socket of pushSockets) {
      if (socket.closed || !socket.url.includes('/sidebar/ws/feed')) continue
      if (socket.readyState !== PushSocket.OPEN) { socket.readyState = 1; socket.onopen?.() }
      socket.onmessage?.({ data: JSON.stringify({ channel: 'session', sessionId, data: { kind: 'ops', sessionId, seq: 1 } }) })
    }
    await Promise.resolve()
  })
}

/** The session lens folds every file history by default: disclose one group
 *  (whose header carries the path) before its op rows exist in the DOM. */
async function expandFileGroup(container: HTMLElement, pathPart: string): Promise<void> {
  const head = [...container.querySelectorAll<HTMLButtonElement>('button[data-file-head]')]
    .find(button => button.getAttribute('data-file-head')?.includes(pathPart))
  expect(head, `a folded file header containing ${pathPart}`).toBeDefined()
  await act(async () => { head!.click() })
  await act(async () => { await Promise.resolve() })
}

beforeEach(() => {
  Object.defineProperty(globalThis.navigator, 'language', { value: 'zh-CN', configurable: true })
  pushSockets.length = 0
  vi.stubGlobal('WebSocket', PushSocket)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('ChangesTab', () => {
  it('renders the git lens by default and previews a file row in the pane', async () => {
    mockGit([{ path: 'src/a.ts', xy: ' M' }])
    vi.spyOn(api, 'gitDiff').mockResolvedValue({
      diff: [
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1 +1 @@',
        '-old',
        '+new',
      ].join('\n'),
    })

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()

      // Git lens: the change reads as a TREE — the directory row owns the
      // path segment, the file row its own name, its porcelain letter and the
      // host's file artwork.
      const dir = container.querySelector<HTMLButtonElement>('button[data-dir="src"]')
      expect(dir).not.toBeNull()
      expect(dir!.getAttribute('aria-expanded')).toBe('true')
      const row = container.querySelector<HTMLButtonElement>('button[data-path="src/a.ts"]')
      expect(row).not.toBeNull()
      expect(row!.textContent).toContain('a.ts')
      expect(row!.textContent).toContain('M')
      expect(row!.querySelector('svg')).not.toBeNull()

      // Clicking the row previews inline (no diff tab minted): the shared
      // renderer draws the added row.
      await act(async () => { row!.click() })
      await flushEffects()
      expect(container.textContent).toContain('new')

      // The preview survives a lens switch (it is a dock, not lens state).
      const sessionTab = lensTab(container, t('changesSessionLens'))
      expect(sessionTab).toBeDefined()
      await act(async () => { sessionTab!.click() })
      expect(container.textContent).toContain('src/a.ts')
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  /**
   * Issue #131, appearance half: a pure rename is `0 0` in numstat, so its row
   * prints no numbers — and a group whose ONLY changes are renames used to
   * render an empty `+N −M` cluster in its header, because the total counted
   * the (numberless) rename row as a contributor. The contrast case is the
   * other half of the gate: with one row that really has numbers, the cluster
   * is back and carries exactly those numbers.
   */
  it('renders no count cluster for a group whose only changes are pure renames (#131)', async () => {
    mockGit([
      { path: 'renamed.ts', xy: 'R ', counts: { additions: 0, deletions: 0 } },
      { path: 'moved.md', xy: ' R', counts: { additions: 0, deletions: 0 } },
    ])

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()

      const staged = container.querySelector<HTMLElement>('[data-group="staged"]')
      const unstaged = container.querySelector<HTMLElement>('[data-group="unstaged"]')
      // Both groups really rendered their rename row, so the absence asserted
      // below is the counts cluster's, not the whole group's.
      expect(staged!.querySelectorAll('button[data-path]')).toHaveLength(1)
      expect(unstaged!.querySelectorAll('button[data-path]')).toHaveLength(1)
      expect(staged!.querySelector('[data-lines="group"]')).toBeNull()
      expect(unstaged!.querySelector('[data-lines="group"]')).toBeNull()
      // The renames are still listed with their count pill (the FILE count).
      expect(staged!.querySelector('[data-count]')!.textContent).toBe('1')
      expect(unstaged!.querySelector('[data-count]')!.textContent).toBe('1')
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('keeps the group total when a row in the group really has numbers (#131)', async () => {
    mockGit([
      { path: 'mode-only.ts', xy: ' M', counts: { additions: 0, deletions: 0 } },
      { path: 'edited.ts', xy: ' M', counts: { additions: 3, deletions: 1 } },
    ])

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()

      const unstaged = container.querySelector<HTMLElement>('[data-group="unstaged"]')
      const cluster = unstaged!.querySelector<HTMLElement>('[data-lines="group"]')
      expect(cluster).not.toBeNull()
      expect(cluster!.getAttribute('data-added')).toBe('3')
      expect(cluster!.getAttribute('data-deleted')).toBe('1')
      expect(cluster!.textContent).toContain('+3')
      // The cluster is not merely present — it carries text (an EMPTY cluster
      // is exactly the artifact this pair of cases is about).
      expect(cluster!.textContent).not.toBe('')
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('sizes the count cluster from a font token, never from a bare px (#131)', () => {
    // Skin contract (guide §12): visual values ride `--dsw-font-*` / `--ds-*`
    // tokens. The row/band cluster is the one place in this sheet that used a
    // literal `font-size: 10px`, two pixels off the smallest host token.
    const sheet = readFileSync('src/client/changes/changes.module.css', 'utf8')
    const block = sheet.match(/\n\.lineCounts \{([\s\S]*?)\n\}/)?.[1]
    expect(block, 'the .lineCounts rule must exist in changes.module.css').toBeDefined()
    expect(block!).toContain('font: var(--dsw-font-')
    expect(block!).toContain('font-family: var(--ds-font-family-code')
    expect(block!).not.toMatch(/font-size:\s*[\d.]+px/)
  })

  it('folds the session events into session-lens rows and the badge cache', async () => {
    mockGit([])
    const ops = vi.spyOn(api, 'changesOps')
      .mockResolvedValue({ events: [...writeEvents(1, 'src/a.ts'), ...writeEvents(3, 'src/b.ts')], lastSeq: 4 })

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()

      // Opening the tab pulls once and publishes the op count (the tab-strip
      // badge reads this cache).
      expect(ops).toHaveBeenCalled()
      expect(opCountOf('session')).toBe(2)

      const sessionTab = lensTab(container, t('changesSessionLens'))
      await act(async () => { sessionTab!.click() })
      // Two files grouped under the session tree's directory row (file rows
      // carry their own names, the dir row the segment); the write chip
      // carries its count.
      expect(container.querySelector('button[data-dir-group="src"]')).not.toBeNull()
      expect(container.querySelector('button[data-file-head="src/b.ts"]')).not.toBeNull()
      expect(container.querySelector('button[data-file-head="src/a.ts"]')).not.toBeNull()
      expect(container.textContent).toContain('b.ts')
      const chips = [...container.querySelectorAll('button[aria-pressed]')]
      expect(chips.some(chip => /写入\s*2|Write\s*2/.test(chip.textContent ?? ''))).toBe(true)
      // The git lens (its branch picker) is unmounted by the switch.
      expect(container.querySelector('select')).toBeNull()
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('renders a .md read op in reading mode through the shared MarkdownText', async () => {
    mockGit([])
    const md = ['# Title', '', '| A | B |', '| --- | --- |', '| 1 | 2 |', '', '![pic](./img.png)', ''].join('\n')
    const numbered = md.split('\n').map((line, i) => String(i + 1) + ': ' + line).join('\n')
    const envelope = '<content>\n' + numbered + '\n</content>'
    vi.spyOn(api, 'changesOps').mockResolvedValue({
      events: [
        { type: 'tool/call', seq: 1, time: 1, data: { name: 'read', callId: 'r1', arguments: JSON.stringify({ file_path: 'C:/repo/main/notes.md' }) } },
        { type: 'tool/result', seq: 2, time: 2, data: { message: { source: { kind: 'tool', callId: 'r1' }, content: [{ type: 'tool-result', content: [{ type: 'text', text: envelope }] }] } } },
      ],
      lastSeq: 2,
    })

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()

      // Session lens: expand the file group, then open the read op's preview.
      const sessionTab = lensTab(container, t('changesSessionLens'))
      await act(async () => { sessionTab!.click() })
      await expandFileGroup(container, 'notes.md')
      const row = container.querySelector<HTMLButtonElement>('button[data-op-kind="read"]')
      expect(row).toBeDefined()
      expect(container.textContent).toContain('notes.md')
      await act(async () => { row!.click() })
      await flushEffects()

      // Reading toggle: raw first (line-numbered rows), then rendered GFM.
      const toggle = [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find(button => (button.textContent ?? '').match(/阅读|Reading/))
      expect(toggle).toBeDefined()
      expect(container.querySelector('h1')).toBeNull()
      await act(async () => { toggle!.click() })
      await flushEffects()
      expect(container.querySelector('h1')?.textContent).toContain('Title')
      expect(container.querySelector('table')).not.toBeNull()
      // The local image destination was rewritten to the media route.
      const img = container.querySelector('img')
      expect(img?.getAttribute('src')).toContain('/sidebar/file?')
      // Toggling back restores the raw line view.
      const rawToggle = [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find(button => (button.textContent ?? '').match(/原文|Raw/))
      await act(async () => { rawToggle!.click() })
      await flushEffects()
      expect(container.querySelector('h1')).toBeNull()
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('renders exactly one clean empty state, and the history has its own', async () => {
    mockGit([])

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()

      // A clean repository says it ONCE: both sections (unstaged/staged) used
      // to print their own "no changes" line under the same message.
      const empties = [...container.querySelectorAll<HTMLElement>('[data-kind="empty"]')]
        .map(node => node.textContent)
      expect(empties).toEqual([t('changesClean'), t('changesNoHistory')])
      // The two section bands are not rendered at all when nothing changed.
      expect(container.querySelectorAll('[data-path]')).toHaveLength(0)
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('reports a failed stage action in the commit bar and catches it (no unhandled rejection)', async () => {
    mockGit([{ path: 'src/a.ts', xy: ' M' }])
    vi.spyOn(api, 'gitStage').mockRejectedValue(new Error('index.lock exists'))

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()

      const stage = container.querySelector<HTMLButtonElement>(`button[aria-label="${t('stage')}"]`)
      expect(stage).toBeDefined()
      await act(async () => { stage!.click() })
      await flushEffects()

      const alert = [...container.querySelectorAll<HTMLElement>('[role="alert"]')]
        .find(node => (node.textContent ?? '').includes(t('changesStageFailed', { message: 'index.lock exists' })))
      expect(alert).toBeDefined()
      // The ONE status line sits in the commit bar, directly under its input row.
      const input = container.querySelector(`textarea[placeholder="${t('commitPlaceholder')}"]`)
      expect(input).not.toBeNull()
      expect(alert!.previousElementSibling?.contains(input)).toBe(true)
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('re-derives the previewed op from the latest fold when it settles', async () => {
    mockGit([])
    vi.spyOn(api, 'changesOps')
      // The call starts running: no result yet, so the write has no payload.
      // The mount pull AND the session-lens entry catch-up both see this
      // running state (entering an event-backed lens is itself one pull).
      .mockResolvedValueOnce({
        events: [{ type: 'tool/call', seq: 1, time: 1, data: { name: 'write', callId: 'w1', arguments: JSON.stringify({ file_path: 'notes.txt' }) } }],
        lastSeq: 1,
      })
      .mockResolvedValueOnce({
        events: [{ type: 'tool/call', seq: 1, time: 1, data: { name: 'write', callId: 'w1', arguments: JSON.stringify({ file_path: 'notes.txt' }) } }],
        lastSeq: 1,
      })
      // The result lands in a later delta and settles the same callId.
      .mockResolvedValueOnce({
        events: [{ type: 'tool/result', seq: 2, time: 2, data: { message: { source: { kind: 'tool', callId: 'w1' }, content: [{ type: 'tool-result', content: [{ type: 'text', text: 'settled-body' }] }] } } }],
        lastSeq: 2,
      })
      .mockResolvedValue({ events: [], lastSeq: 2 })

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()
      const sessionTab = lensTab(container, t('changesSessionLens'))
      await act(async () => { sessionTab!.click() })
      await expandFileGroup(container, 'notes.txt')

      const row = container.querySelector<HTMLButtonElement>('button[data-op-kind="write"]')
      expect(row).toBeDefined()
      await act(async () => { row!.click() })
      await flushEffects()
      expect(container.textContent).toContain(t('changesPriorUnknown'))
      expect(container.textContent).not.toContain('settled-body')

      // The header's refresh pulls the delta; the SAME preview must pick the
      // settled payload up without the user re-clicking the row.
      const refresh = container.querySelector<HTMLButtonElement>(`button[aria-label="${t('refresh')}"]`)
      expect(refresh).not.toBeNull()
      await act(async () => { refresh!.click() })
      await flushEffects()
      expect(container.textContent).toContain('settled-body')
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('shows a history failure instead of claiming there are no commits', async () => {
    mockGit([])
    vi.spyOn(api, 'gitLog').mockRejectedValue(new Error('bad object'))

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()

      expect(container.textContent).toContain(t('historyLoadError'))
      expect(container.textContent).not.toContain(t('changesNoHistory'))
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('keeps the preview redaction toggle working (a secret file masks by default)', async () => {
    mockGit([])
    localStorage.removeItem('dsh-sidebar:v1:redaction')
    vi.spyOn(api, 'changesOps').mockResolvedValue({
      events: [
        { type: 'tool/call', seq: 1, time: 1, data: { name: 'read', callId: 'r1', arguments: JSON.stringify({ file_path: 'C:/repo/main/.env' }) } },
        { type: 'tool/result', seq: 2, time: 2, data: { message: { source: { kind: 'tool', callId: 'r1' }, content: [{ type: 'tool-result', content: [{ type: 'text', text: '<content>1: OPENAI_API_KEY=sk-abcdefghijklmnop</content>' }] }] } } },
      ],
      lastSeq: 2,
    })

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()
      const sessionTab = lensTab(container, t('changesSessionLens'))
      await act(async () => { sessionTab!.click() })
      await expandFileGroup(container, '.env')
      const row = container.querySelector<HTMLButtonElement>('button[data-op-kind="read"]')
      await act(async () => { row!.click() })
      await flushEffects()

      // Redaction is on by default: the secret never reaches the DOM.
      expect(container.textContent).toContain('[REDACTED]')
      expect(container.textContent).not.toContain('sk-abcdefghijklmnop')

      // The kit toggle (a Chip) turns it off, and only then does the raw value
      // render; toggling back masks it again.
      const byLabel = (label: string): HTMLButtonElement | undefined =>
        [...container.querySelectorAll<HTMLButtonElement>('button')]
          .find(button => (button.textContent ?? '') === label)
      const on = byLabel(t('changesRedactOnLabel'))
      expect(on).toBeDefined()
      await act(async () => { on!.click() })
      await flushEffects()
      expect(container.textContent).toContain('sk-abcdefghijklmnop')
      const off = byLabel(t('changesRedactOffLabel'))
      expect(off).toBeDefined()
      await act(async () => { off!.click() })
      await flushEffects()
      expect(container.textContent).not.toContain('sk-abcdefghijklmnop')
    } finally {
      act(() => { root.unmount() })
      container.remove()
      localStorage.removeItem('dsh-sidebar:v1:redaction')
    }
  })

  it('clamps the restored preview height to the pane bounds', async () => {
    mockGit([{ path: 'src/a.ts', xy: ' M' }])
    vi.spyOn(api, 'gitDiff').mockResolvedValue({
      diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
    })

    /** Open the pane with one persisted height and read back the rendered one. */
    const paneHeightFor = async (previewH: number): Promise<string | undefined> => {
      const container = document.createElement('div')
      document.body.append(container)
      const root: Root = createRoot(container)
      try {
        mount(root, { id: 'git', type: 'git', title: 'Changes', meta: { previewH } })
        await flushEffects()
        const row = container.querySelector<HTMLButtonElement>('button[data-path="src/a.ts"]')
        expect(row).not.toBeNull()
        await act(async () => { row!.click() })
        await flushEffects()
        return container.querySelector<HTMLElement>('[role="separator"]')?.parentElement?.style.height
      } finally {
        act(() => { root.unmount() })
        container.remove()
      }
    }

    // A height saved under a taller window cannot open past the pane's cap...
    expect(await paneHeightFor(5000)).toBe(`${String(Math.round(window.innerHeight * 0.7))}px`)
    // ...and an unusably small one is raised to the content minimum.
    expect(await paneHeightFor(50)).toBe('140px')
  })

  /**
   * Issue #194: the branch band and the commit box must not scroll away with
   * the list. The lens root is therefore a FIXED frame whose only scrollable
   * child is the list body holding the change groups and the history — the two
   * chrome bands are its siblings, not its contents.
   */
  it('keeps the branch band and the commit bar outside the one scroll body (#194)', async () => {
    mockGit([{ path: 'src/a.ts', xy: ' M' }])
    vi.spyOn(api, 'gitLog').mockResolvedValue([{
      hash: 'abcdef0',
      hashFull: 'abcdef0abcdef0abcdef0abcdef0abcdef0abcd',
      subject: 'history row',
      author: 'Test',
      date: '2026-08-20 00:00:00 +0800',
      refs: 'HEAD -> main',
    }])

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()

      const frame = container.querySelector<HTMLElement>('[data-git-root]')
      const scroller = container.querySelector<HTMLElement>('[data-git-scroll]')
      const head = container.querySelector<HTMLElement>('[data-git-head]')
      const bar = container.querySelector<HTMLElement>('[data-commit-bar]')
      expect(frame).not.toBeNull()
      expect(scroller).not.toBeNull()
      expect(head).not.toBeNull()
      expect(bar).not.toBeNull()
      // The frame is NOT the scroller: the root must never carry the scroll body.
      expect(frame!.hasAttribute('data-git-scroll')).toBe(false)

      // The branch band and the commit bar are the frame's own children, so
      // neither can be carried out of the viewport by the list scrolling.
      expect(head!.parentElement).toBe(frame)
      expect(bar!.parentElement).toBe(frame)
      expect(scroller!.contains(head!)).toBe(false)
      expect(scroller!.contains(bar!)).toBe(false)

      // The list body is what actually holds the change list and the history.
      expect(scroller!.querySelector('[data-group="unstaged"] [data-path="src/a.ts"]')).not.toBeNull()
      const historyRow = scroller!.querySelector<HTMLElement>('[role="button"]')
      expect(historyRow).not.toBeNull()
      expect(historyRow!.textContent).toContain('history row')

      // The commit box is inside its bar, and the bar sits BELOW the scroller.
      const input = container.querySelector('textarea')
      expect(input).not.toBeNull()
      expect(scroller!.contains(input!)).toBe(false)
      expect(bar!.contains(input!)).toBe(true)
      expect(scroller!.compareDocumentPosition(bar!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('scrolls the inner body only and no longer pins the commit bar with position: sticky (#194)', () => {
    // jsdom has no layout engine, so the sheet itself is the evidence for the
    // docking mechanic (the same pattern the explorer's batch bar uses).
    const sheet = readFileSync('src/client/changes/changes.module.css', 'utf8')
    const rule = (selector: string): string => {
      const block = sheet.match(new RegExp(`\\n\\${selector} \\{([\\s\\S]*?)\\n\\}`))?.[1]
      expect(block, `the ${selector} rule must exist in changes.module.css`).toBeDefined()
      return block!
    }

    // The lens root is the fixed frame: it owns no scroll axis at all.
    expect(rule('.git')).not.toContain('overflow')
    expect(rule('.git')).toContain('display: flex')
    // The inner body is the ONE vertical scroller (and clips the width).
    expect(rule('.gitScroll')).toContain('overflow-y: auto')
    expect(rule('.gitScroll')).toContain('overflow-x: hidden')
    expect(rule('.gitScroll')).toContain('flex: 1')
    // The commit bar is now a plain flex sibling — no sticky bottom, no
    // stacking order over the (still sticky) group headers.
    expect(rule('.commitBar')).not.toContain('position')
    expect(rule('.commitBar')).not.toContain('sticky')
    expect(rule('.commitBar')).not.toContain('z-index')
    // The group headers still park on the inner body's top edge.
    const groupHeader = rule('.group .groupHeader')
    expect(groupHeader).toContain('position: sticky')
    expect(groupHeader).toContain('top: 0')
  })

  it('drives the mounted lens from the header 全部展开/全部收起 pair', async () => {
    mockGit([
      { path: 'src/a.ts', xy: ' M' },
      { path: 'src/deep/b.ts', xy: ' M' },
    ])
    const ops = vi.spyOn(api, 'changesOps')
      .mockResolvedValue({ events: [...writeEvents(1, 'src/client/a.ts')], lastSeq: 2 })

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()

      // The header pair sits beside the refresh action, labeled for each way.
      const expand = container.querySelector<HTMLButtonElement>(`button[aria-label="${t('changesExpandAll')}"]`)
      const collapse = container.querySelector<HTMLButtonElement>(`button[aria-label="${t('changesCollapseAll')}"]`)
      expect(expand).not.toBeNull()
      expect(collapse).not.toBeNull()
      expect(expand!.getAttribute('title')).toBe(t('changesExpandAll'))

      // Git lens (default): 全部收起 folds every directory row of the tree…
      const dir = container.querySelector<HTMLButtonElement>('button[data-dir="src"]')
      expect(dir).not.toBeNull()
      expect(dir!.getAttribute('aria-expanded')).toBe('true')
      await act(async () => { collapse!.click() })
      await flushEffects()
      expect(container.querySelector<HTMLButtonElement>('button[data-dir="src"]')!.getAttribute('aria-expanded')).toBe('false')
      expect(container.querySelector('button[data-path="src/a.ts"]')).toBeNull()

      // …and 全部展开 opens them back up.
      await act(async () => { expand!.click() })
      await flushEffects()
      expect(container.querySelector<HTMLButtonElement>('button[data-dir="src"]')!.getAttribute('aria-expanded')).toBe('true')
      expect(container.querySelector('button[data-path="src/a.ts"]')).not.toBeNull()

      // The handle re-arms on a lens switch: the session lens gets the next
      // commands. 全部收起 folds its directories AND every disclosed file
      // history; 全部展开 opens the directories back (the op histories stay
      // folded — that axis only ever opens by its own header).
      const sessionTab = lensTab(container, t('changesSessionLens'))
      await act(async () => { sessionTab!.click() })
      await flushEffects()
      expect(ops).toHaveBeenCalled()
      await expandFileGroup(container, 'src/client/a.ts')
      expect(container.querySelector('button[data-op-kind]')).not.toBeNull()

      await act(async () => { collapse!.click() })
      await flushEffects()
      expect(container.querySelector('button[data-dir-group="src/client"]')!.getAttribute('aria-expanded')).toBe('false')
      expect(container.querySelector('button[data-file-head="src/client/a.ts"]')).toBeNull()

      await act(async () => { expand!.click() })
      await flushEffects()
      expect(container.querySelector('button[data-dir-group="src/client"]')!.getAttribute('aria-expanded')).toBe('true')
      expect(container.querySelector('button[data-file-head="src/client/a.ts"]')).not.toBeNull()
      expect(container.querySelector('button[data-op-kind]')).toBeNull()
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('invalidates the session events while an event-backed lens is on screen only', async () => {
    vi.useFakeTimers()
    mockGit([])
    const ops = vi.spyOn(api, 'changesOps').mockResolvedValue({ events: [], lastSeq: 0 })

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()
      // Opening the tab is one catch-up pull (the badge count follows it).
      expect(ops).toHaveBeenCalledTimes(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      // The cadence is gone with the poller: no timer drives a second pull…
      expect(ops).toHaveBeenCalledTimes(1)
      // …and the git lens holds no ops subscription at all, so a host
      // invalidation frame of the session is not even heard.
      await deliverOps('session')
      expect(ops).toHaveBeenCalledTimes(1)

      const commitsTab = lensTab(container, t('changesCommitsLensShort'))
      await act(async () => { commitsTab!.click() })
      await flushEffects()
      // Entering an event-backed lens is itself one catch-up pull (the old
      // poll's first tick used to serve this)…
      expect(ops).toHaveBeenCalledTimes(2)
      // …and the live subscription answers the host's invalidation frame with
      // exactly one more delta pull.
      await deliverOps('session')
      expect(ops).toHaveBeenCalledTimes(3)

      const sessionTab = lensTab(container, t('changesSessionLens'))
      await act(async () => { sessionTab!.click() })
      await flushEffects()
      // On screen: the switch catch-up pulls, and the subscription stays live.
      expect(ops).toHaveBeenCalledTimes(4)
      await deliverOps('session')
      expect(ops).toHaveBeenCalledTimes(5)

      // Back on the git lens the subscription is dropped again: neither the
      // switch nor the frame pulls anything (the git lens folds nothing from
      // the session log).
      const gitTab = lensTab(container, t('changesGitLens'))
      await act(async () => { gitTab!.click() })
      await flushEffects()
      await deliverOps('session')
      expect(ops).toHaveBeenCalledTimes(5)
    } finally {
      act(() => { root.unmount() })
      container.remove()
      vi.useRealTimers()
    }
  })

  it('folds every file history by default and discloses it from the header', async () => {
    mockGit([])
    vi.spyOn(api, 'changesOps').mockResolvedValue({ events: [...writeEvents(1, 'src/a.ts'), ...writeEvents(3, 'src/a.ts'), ...writeEvents(5, 'src/b.ts')], lastSeq: 6 })

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()
      const sessionTab = lensTab(container, t('changesSessionLens'))
      await act(async () => { sessionTab!.click() })

      // Folded by default: the paths show in the headers, no op row exists.
      expect(container.querySelectorAll('button[data-op-kind]')).toHaveLength(0)
      const head = container.querySelector<HTMLButtonElement>('button[data-file-head="src/a.ts"]')
      expect(head).not.toBeNull()
      expect(head!.getAttribute('aria-expanded')).toBe('false')
      expect(head!.getAttribute('aria-controls')).not.toBeNull()
      // The folded summary rung: the op count pill + the newest op's badge.
      expect(head!.querySelector('[data-op-count="2"]')).not.toBeNull()
      expect(head!.textContent).toContain(t('changesWrite'))

      // Disclosing renders every op row of that file (and that file only).
      await act(async () => { head!.click() })
      expect(head!.getAttribute('aria-expanded')).toBe('true')
      expect(container.querySelectorAll('button[data-op-kind]')).toHaveLength(2)
      expect(container.querySelector('[data-file-ops="src/a.ts"]')).not.toBeNull()
      // The b-group stays folded.
      expect(container.querySelector('button[data-file-head="src/b.ts"]')!.getAttribute('aria-expanded')).toBe('false')

      // Folding again hides the rows.
      await act(async () => { head!.click() })
      expect(container.querySelectorAll('button[data-op-kind]')).toHaveLength(0)
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('auto-expands the folded group holding the previewed op', async () => {
    mockGit([])
    vi.spyOn(api, 'changesOps').mockResolvedValue({ events: writeEvents(1, 'src/a.ts'), lastSeq: 2 })

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()
      const sessionTab = lensTab(container, t('changesSessionLens'))
      await act(async () => { sessionTab!.click() })

      // Expand, preview one op, then fold: the selection is still live, so
      // the group must come back on its own (an op is never hidden mid-view).
      await expandFileGroup(container, 'src/a.ts')
      const row = container.querySelector<HTMLButtonElement>('button[data-op-kind="write"]')
      await act(async () => { row!.click() })
      await flushEffects()
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[data-file-head="src/a.ts"]')!.click()
      })
      await act(async () => { await Promise.resolve() })
      expect(container.querySelectorAll('button[data-op-kind]').length).toBeGreaterThan(0)
      expect(container.querySelector('button[data-file-head="src/a.ts"]')!.getAttribute('aria-expanded')).toBe('true')
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('puts the round-commits lens left of Git and verifies round adds against the log', async () => {
    vi.useFakeTimers()
    mockGit([])
    // One bash `git add` in the round window; the log answers one commit that
    // contains a DIFFERENT file (so the staged section has something to show).
    vi.spyOn(api, 'changesOps').mockResolvedValue({
      events: [
        { type: 'tool/call', seq: 1, time: 1, data: { name: 'bash', callId: 'b1', arguments: JSON.stringify({ command: 'git add src/from-add.ts' }) } },
        { type: 'tool/result', seq: 2, time: 2, data: { message: { source: { kind: 'tool', callId: 'b1' }, content: [{ type: 'text', text: 'ok' }] } } },
      ],
      lastSeq: 2,
    })
    const commitEntry = {
      hash: 'abc1234',
      hashFull: 'abc1234abc1234abc1234abc1234abc1234abc1234',
      subject: 'the round commit',
      author: 'Agent',
      date: new Date().toISOString(),
      refs: 'HEAD -> main',
      files: [{ path: 'src/from-add.ts', status: 'M' }, { path: 'src/other.ts', status: 'M' }],
    }
    const log = vi.spyOn(api, 'gitLog').mockResolvedValue([commitEntry])
    vi.spyOn(api, 'gitCommitDiff').mockResolvedValue({ diff: '' })

    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root)
      await flushEffects()

      // Order: the round commits sit LEFT of Git, the session lens next, the
      // round diff last.
      const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].map(tab => tab.textContent)
      expect(tabs).toEqual([t('changesCommitsLensShort'), t('changesGitLens'), t('changesSessionLens'), t('changesRoundDiffLensShort')])

      const commitsTab = lensTab(container, t('changesCommitsLensShort'))
      await act(async () => { commitsTab!.click() })
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })

      // The log fetch asked for the touched files (`files: true`).
      const filesCall = log.mock.calls.find(call => call[5]?.files === true)
      expect(filesCall).toBeDefined()
      expect(filesCall![1]).toBe(50)

      // The commit row carries the collapsed file-count summary; the add that
      // landed in it is marked after the disclosure.
      const commitRow = container.querySelector('[data-commit="abc1234abc1234abc1234abc1234abc1234abc1234"]')
      expect(commitRow).not.toBeNull()
      expect(commitRow!.textContent).toContain('2 个文件')
      expect(commitRow!.querySelector('[data-add-badge]')).toBeNull()
      await act(async () => { chevron(container, 'abc1234abc1234abc1234abc1234abc1234abc1234')!.click() })
      expect(commitRow!.querySelector('[data-commit-file="src/from-add.ts"] [data-add-badge]')).not.toBeNull()
      expect(commitRow!.querySelector('[data-commit-file="src/other.ts"] [data-add-badge]')).toBeNull()

      // The add that landed is NOT in the staged section; nothing else was
      // added, so no staged section renders at all.
      expect(container.querySelector('[data-section="staged"]')).toBeNull()
    } finally {
      act(() => { root.unmount() })
      container.remove()
      vi.useRealTimers()
    }
  })
})

/** The commit row's file-list chevron (the disclosure is a separate action). */
function chevron(container: HTMLElement, hashFull: string): HTMLButtonElement | undefined {
  return container.querySelector<HTMLButtonElement>(`[data-commit="${hashFull}"] [data-commit-toggle]`) ?? undefined
}

/**
 * The tab strip's loading mark (tab-loading.ts): the tab reports itself
 * loading until its FIRST event pull settles — the span in which the page
 * shows nothing but a loading Notice. The steady-state invalidation pulls
 * afterwards are not loads and never report; a session switch re-arms the
 * report for the fresh session's first pull. The registry is module-level,
 * so these cases read it directly (the strip side is pinned in
 * tab-bar-loading.spec.tsx).
 */
describe('ChangesTab tab-loading report', () => {
  afterEach(() => { clearTabLoading('git') })

  /** Render the tab under an explicit session (the switch case retargets). */
  function renderAs(root: Root, sessionId: string, visible = true): void {
    act(() => {
      root.render(createElement(ChangesTab, {
        ctx: fakeContext(),
        store: createSidebarStore(),
        scope: { sessionId, cwd: MAIN },
        tab: { id: 'git', type: 'git', title: 'Changes' },
        visible,
        onOpenFile: () => {},
        onOpenDiff: () => {},
      }))
    })
  }

  it('reports the first event pull and clears the mark when it settles', async () => {
    mockGit([])
    // The pull the test answers by hand, so the in-flight span is observable.
    let resolveOps: (value: { events: never[]; lastSeq: number }) => void = () => {}
    vi.spyOn(api, 'changesOps').mockImplementation(() => new Promise(resolve => { resolveOps = resolve }))
    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      renderAs(root, 'session')
      expect(tabLoadingOf('session', 'git')).toBe(true)
      await act(async () => {
        resolveOps({ events: [], lastSeq: 0 })
        await Promise.resolve()
      })
      expect(tabLoadingOf('session', 'git')).toBe(false)
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('never reports again once the first pull is in (a later invalidation pull is not a load)', async () => {
    mockGit([])
    const pull = vi.spyOn(api, 'changesOps').mockResolvedValue({ events: [], lastSeq: 0 })
    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      renderAs(root, 'session')
      await flushEffects()
      expect(tabLoadingOf('session', 'git')).toBe(false)
      // A later pull (the visibility flip re-catch-up here; a poll tick would
      // behave the same) runs WITHOUT the mark ever coming back: only the
      // FIRST pull of a session is a load.
      renderAs(root, 'session', false)
      renderAs(root, 'session', true)
      await flushEffects()
      expect(pull.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(tabLoadingOf('session', 'git')).toBe(false)
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('a session switch resets the report: the new session\'s first pull reports again', async () => {
    mockGit([])
    // Every pull parks until the test releases it, in call order.
    const pending: Array<(value: { events: never[]; lastSeq: number }) => void> = []
    vi.spyOn(api, 'changesOps').mockImplementation(() => new Promise(resolve => { pending.push(resolve) }))
    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      renderAs(root, 'session')
      expect(tabLoadingOf('session', 'git')).toBe(true)
      await act(async () => {
        pending[0]!({ events: [], lastSeq: 0 })
        await Promise.resolve()
      })
      expect(tabLoadingOf('session', 'git')).toBe(false)
      // The switch: the old session's mark is gone (the report's cleanup
      // names the session) and the fresh first pull reports under the new
      // seat — the reset effect has re-armed the report.
      renderAs(root, 'session-2')
      expect(tabLoadingOf('session', 'git')).toBe(false)
      expect(tabLoadingOf('session-2', 'git')).toBe(true)
      await act(async () => {
        pending[1]!({ events: [], lastSeq: 0 })
        await Promise.resolve()
      })
      expect(tabLoadingOf('session-2', 'git')).toBe(false)
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })
})

/**
 * The session lens' SCOPE selector (plan 2026-12-09 §3 #5-#6): the merged
 * subtree window stamps every op with its source session (`FileOp.src`,
 * absent = the tab's own session), and the lens filters those sources by the
 * persisted `sessionScope` meta — three presets (all / root / descendants),
 * one pinned session (`sid:${id}`) from the popup's session tree, and the
 * feed-outside aggregate row. The fixtures below run ONE tree (root +
 * child s1 + grandchild s2 in the feed, `u1` outside it) over five ops
 * (root: 2 writes, s1: 1 edit, s2: 1 write, u1: 1 read) so every count and
 * filter boundary is exercised by the same fold.
 */
describe('ChangesTab session scope', () => {
  /** The feed rows: the root, a child, a grandchild (running). */
  const SCOPE_TREE = {
    session: { id: 'session', displayTitle: '主会话标题', cwd: MAIN },
    s1: { id: 's1', displayTitle: '子会话壹', origin: 'subagent', parentId: 'session', running: true, updatedAt: 0 },
    s2: { id: 's2', displayTitle: '孙会话贰', origin: 'subagent', parentId: 's1', running: false, updatedAt: 0 },
  }
  /** Five ops: root 2 writes, s1 1 edit, s2 1 write, feed-outside u1 1 read. */
  const SCOPE_EVENTS: ScopeEvent[] = [
    ...fileEvents(1, 'write', 'src/root-a.ts'),
    ...fileEvents(3, 'write', 'src/root-b.ts'),
    ...fileEvents(5, 'edit', 'src/child-c.ts', 's1'),
    ...fileEvents(7, 'write', 'src/grand-d.ts', 's2'),
    ...fileEvents(9, 'read', 'src/unknown-e.ts', 'u1'),
  ]

  interface MountOptions {
    events?: ScopeEvent[]
    byId?: Record<string, unknown>
    tab?: SidebarTab
    betterSidebar?: BetterSidebarFake
  }

  /** Mount the tab over a scope fixture, switch to the session lens, and
   *  hand back the flushed container plus the unmount — the helper OWNS the
   *  container/root pair (created attached here, cleaned up on failure too),
   *  so the cases never juggle a detached render target. */
  async function mountSessionLens(options: MountOptions = {}): Promise<{ container: HTMLElement; unmount: () => void }> {
    mockGit([])
    vi.spyOn(api, 'changesOps').mockResolvedValue({ events: options.events ?? SCOPE_EVENTS, lastSeq: 100 })
    const container = document.createElement('div')
    document.body.append(container)
    const root: Root = createRoot(container)
    try {
      mount(root, options.tab, options.byId, options.betterSidebar)
      await flushEffects()
      const sessionTab = lensTab(container, t('changesSessionLens'))
      expect(sessionTab).toBeDefined()
      await act(async () => { sessionTab!.click() })
      await flushEffects()
      return {
        container,
        unmount: (): void => {
          act(() => { root.unmount() })
          container.remove()
        },
      }
    } catch (error) {
      act(() => { root.unmount() })
      container.remove()
      throw error
    }
  }

  /** Open the scope popup (the collapsed button) and flush. */
  async function openScope(container: HTMLElement): Promise<void> {
    const button = container.querySelector<HTMLButtonElement>('[data-scope-button]')
    expect(button, 'the collapsed scope button').not.toBeNull()
    await act(async () => { button!.click() })
    await flushEffects()
  }

  /** Click one popup control (preset row or tree row) and flush. */
  async function clickIn(container: HTMLElement, selector: string): Promise<void> {
    const row = container.querySelector<HTMLElement>(selector)
    expect(row, selector).not.toBeNull()
    await act(async () => { (row as HTMLElement).click() })
    await flushEffects()
  }

  /** The disclosed file paths, in rendered order. */
  const headsOf = (container: HTMLElement): string[] =>
    [...container.querySelectorAll<HTMLButtonElement>('button[data-file-head]')]
      .map(head => head.getAttribute('data-file-head') ?? '')

  it('filters the ops by the three presets (absent src = the main session)', async () => {
    const view = await mountSessionLens({ byId: SCOPE_TREE })
    const container = view.container
    try {

      // Root preset: the two unstamped writes (the single-log shape rides
      // with the tab's own session) and nothing from any child.
      await openScope(container)
      await clickIn(container, '[data-scope-preset="root"]')
      expect(headsOf(container)).toEqual(['src/root-a.ts', 'src/root-b.ts'])

      // Descendants preset: every other source — the child, the grandchild
      // AND the feed-outside u1 (its ops count toward the descendants scope).
      await openScope(container)
      await clickIn(container, '[data-scope-preset="descendants"]')
      expect(headsOf(container)).toEqual(['src/child-c.ts', 'src/grand-d.ts', 'src/unknown-e.ts'])

      // All preset: the whole tree again.
      await openScope(container)
      await clickIn(container, '[data-scope-preset="all"]')
      expect(headsOf(container)).toEqual(['src/child-c.ts', 'src/grand-d.ts', 'src/root-a.ts', 'src/root-b.ts', 'src/unknown-e.ts'])
    } finally {
      view.unmount()
    }
  })

  it('names the current range and its op count on the collapsed button', async () => {
    const view = await mountSessionLens({ byId: SCOPE_TREE })
    const container = view.container
    try {
      const button = container.querySelector<HTMLButtonElement>('[data-scope-button]')
      expect(button?.getAttribute('data-scope-current')).toBe('all')
      expect(button!.textContent ?? '').toMatch(new RegExp(`${t('changesScopeLabel')}：${t('changesScopeAll')}\\s*·\\s*5`))

      // The name follows the picked preset; the count follows the scope.
      await openScope(container)
      await clickIn(container, '[data-scope-preset="root"]')
      expect(button?.getAttribute('data-scope-current')).toBe('root')
      expect(button!.textContent ?? '').toMatch(new RegExp(`${t('changesScopeRoot')}\\s*·\\s*2`))
    } finally {
      view.unmount()
    }
  })

  it('renders the popup with presets, the tree and every node info strip', async () => {
    const view = await mountSessionLens({ byId: SCOPE_TREE })
    const container = view.container
    try {
      await openScope(container)

      // The three preset rows, each with its op count.
      const presets = [...container.querySelectorAll<HTMLElement>('[data-scope-preset]')]
      expect(presets.map(preset => preset.getAttribute('data-scope-preset'))).toEqual(['all', 'root', 'descendants'])
      expect(presets[0]!.textContent).toContain('5')
      expect(presets[1]!.textContent).toContain('2')
      expect(presets[2]!.textContent).toContain('3')

      // The tree lists EVERY session on its own row, each carrying the info
      // strip: the root row badged 主会话 with its write distribution; the
      // running child with its dot; the settled grandchild without one.
      const rootNode = container.querySelector<HTMLElement>('[data-scope-node="session"]')
      expect(rootNode, 'the root row').not.toBeNull()
      expect(rootNode!.textContent).toContain('主会话标题')
      expect(rootNode!.textContent).toContain(t('changesScopeMainBadge'))
      expect(rootNode!.querySelector('[data-stat-kind="write"]')?.textContent).toContain('2')
      expect(rootNode!.querySelector('[data-stat-kind="edit"]')).toBeNull()
      const childNode = container.querySelector<HTMLElement>('[data-scope-node="s1"]')
      expect(childNode?.textContent).toContain('子会话壹')
      expect(childNode!.querySelector('[data-stat-kind="edit"]')?.textContent).toContain('1')
      expect(childNode!.querySelector('[data-running="true"]')).not.toBeNull()
      const grandNode = container.querySelector<HTMLElement>('[data-scope-node="s2"]')
      expect(grandNode!.querySelector('[data-stat-kind="write"]')?.textContent).toContain('1')
      expect(grandNode!.querySelector('[data-running="true"]')).toBeNull()

      // The feed-outside aggregate row: its own line, naming the count of
      // unlisted sources and their op distribution.
      const unknownRow = container.querySelector<HTMLElement>('[data-scope-unknown]')
      expect(unknownRow, 'the unknown aggregate row').not.toBeNull()
      expect(unknownRow!.textContent).toContain(t('changesScopeUnknown'))
      expect(unknownRow!.textContent).toContain('1')
      expect(unknownRow!.querySelector('[data-stat-kind="read"]')?.textContent).toContain('1')

      // Every info strip carries the relative-time rung (the op-derived
      // latest activity).
      for (const row of container.querySelectorAll('[data-scope-node]')) {
        expect(row.querySelector('[data-scope-time]')).not.toBeNull()
      }
    } finally {
      view.unmount()
    }
  })

  it('pins one session from a tree row (the sid: scope)', async () => {
    const view = await mountSessionLens({ byId: SCOPE_TREE })
    const container = view.container
    try {
      await openScope(container)
      await clickIn(container, '[data-scope-node="s1"]')

      // The popup closes and the lens shows ONLY that session's ops; the
      // button names the pinned session's own title.
      expect(container.querySelector('[data-scope-popup]')).toBeNull()
      expect(headsOf(container)).toEqual(['src/child-c.ts'])
      const button = container.querySelector<HTMLButtonElement>('[data-scope-button]')
      expect(button?.getAttribute('data-scope-current')).toBe('sid:s1')
      expect(button!.textContent).toContain('子会话壹')
      expect(button!.textContent).toMatch(/·\s*1/)
    } finally {
      view.unmount()
    }
  })

  it('highlights the tree rows the chosen preset covers', async () => {
    const view = await mountSessionLens({ byId: SCOPE_TREE })
    const container = view.container
    try {

      // Root: only the root row mirrors the selection.
      await openScope(container)
      await clickIn(container, '[data-scope-preset="root"]')
      await openScope(container)
      expect(container.querySelector('[data-scope-node="session"]')?.getAttribute('data-checked')).toBe('true')
      expect(container.querySelector('[data-scope-node="s1"]')?.getAttribute('data-checked')).toBeNull()
      expect(container.querySelector('[data-scope-node="s2"]')?.getAttribute('data-checked')).toBeNull()
      expect(container.querySelector('[data-scope-unknown]')?.getAttribute('data-checked')).toBeNull()

      // Descendants: every non-root row lights up — the grandchild and the
      // feed-outside aggregate included.
      await clickIn(container, '[data-scope-preset="descendants"]')
      await openScope(container)
      expect(container.querySelector('[data-scope-node="session"]')?.getAttribute('data-checked')).toBeNull()
      expect(container.querySelector('[data-scope-node="s1"]')?.getAttribute('data-checked')).toBe('true')
      expect(container.querySelector('[data-scope-node="s2"]')?.getAttribute('data-checked')).toBe('true')
      expect(container.querySelector('[data-scope-unknown]')?.getAttribute('data-checked')).toBe('true')

      // A pinned session: exactly that row.
      await clickIn(container, '[data-scope-node="s2"]')
      await openScope(container)
      expect(container.querySelector('[data-scope-node="s2"]')?.getAttribute('data-checked')).toBe('true')
      expect(container.querySelector('[data-scope-node="s1"]')?.getAttribute('data-checked')).toBeNull()
    } finally {
      view.unmount()
    }
  })

  it('persists the scope round-trip (patchMeta write + remount restore)', async () => {
    const updateTab = vi.fn()
    // Restore half: a persisted 'root' scope filters from the first render.
    const view = await mountSessionLens({
      byId: SCOPE_TREE,
      betterSidebar: { updateTab },
      tab: { id: 'git', type: 'git', title: 'Changes', meta: { sessionScope: 'root' } },
    })
    const container = view.container
    try {
      expect(headsOf(container)).toEqual(['src/root-a.ts', 'src/root-b.ts'])

      // Write half: picking the descendants preset patches the tab meta.
      await openScope(container)
      await clickIn(container, '[data-scope-preset="descendants"]')
      expect(updateTab).toHaveBeenCalled()
      const lastCall = updateTab.mock.calls[updateTab.mock.calls.length - 1] as unknown[]
      const patch = (lastCall?.[1] ?? {}) as { meta?: { sessionScope?: string } }
      expect(patch.meta?.sessionScope).toBe('descendants')
    } finally {
      view.unmount()
    }
  })

  it('badges mixed-source files under wide scopes only', async () => {
    const events: ScopeEvent[] = [
      ...fileEvents(1, 'write', 'src/shared.ts'),
      ...fileEvents(3, 'edit', 'src/shared.ts', 's1'),
      ...fileEvents(5, 'write', 'src/solo.ts', 's2'),
    ]
    const view = await mountSessionLens({ events, byId: SCOPE_TREE })
    const container = view.container
    try {

      // All scope: shared.ts is touched by TWO sessions — its folded header
      // carries one short badge per source; the single-source file none.
      const sharedHead = container.querySelector<HTMLElement>('button[data-file-head="src/shared.ts"]')
      expect(sharedHead?.querySelectorAll('[data-src-badge]')).toHaveLength(2)
      expect(sharedHead!.textContent).toContain('主会话标题')
      expect(sharedHead!.textContent).toContain('子会话壹')
      const soloHead = container.querySelector<HTMLElement>('button[data-file-head="src/solo.ts"]')
      expect(soloHead?.querySelectorAll('[data-src-badge]')).toHaveLength(0)

      // Disclosing the history: each op row names its own source.
      await expandFileGroup(container, 'src/shared.ts')
      const opRows = [...container.querySelectorAll<HTMLButtonElement>('button[data-op-kind]')]
      expect(opRows).toHaveLength(2)
      for (const row of opRows) expect(row.querySelectorAll('[data-src-badge]')).toHaveLength(1)

      // A single-session scope drops every badge (the pinned session's ops
      // all share one source; the mixed file is not even in scope).
      await openScope(container)
      await clickIn(container, '[data-scope-node="s2"]')
      const s2SoloHead = container.querySelector<HTMLElement>('button[data-file-head="src/solo.ts"]')
      expect(s2SoloHead, 'solo.ts stays in the s2 scope').not.toBeNull()
      expect(s2SoloHead!.querySelectorAll('[data-src-badge]')).toHaveLength(0)
      expect(container.querySelector('button[data-file-head="src/shared.ts"]')).toBeNull()
    } finally {
      view.unmount()
    }
  })

  it('shows the descendants empty state when no sub-session op exists', async () => {
    // The old-host / single-log shape: every op unstamped → the descendants
    // preset has nothing to show and says so, without an error.
    const view = await mountSessionLens({ events: fileEvents(1, 'write', 'src/a.ts'), byId: SCOPE_TREE })
    const container = view.container
    try {
      await openScope(container)
      await clickIn(container, '[data-scope-preset="descendants"]')
      const empties = [...container.querySelectorAll<HTMLElement>('[data-kind="empty"]')].map(node => node.textContent)
      expect(empties).toEqual([t('changesScopeDescendantsEmpty')])
    } finally {
      view.unmount()
    }
  })

  it('defaults to the whole tree (no meta = today\'s behavior)', async () => {
    const updateTab = vi.fn()
    const view = await mountSessionLens({ byId: SCOPE_TREE, betterSidebar: { updateTab } })
    const container = view.container
    try {

      // Every op of the tree is visible and the chips count the full window.
      expect(headsOf(container)).toEqual(['src/child-c.ts', 'src/grand-d.ts', 'src/root-a.ts', 'src/root-b.ts', 'src/unknown-e.ts'])
      const allChip = [...container.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')]
        .find(chip => (chip.textContent ?? '').includes(t('changesFilterAll')))
      expect(allChip!.textContent ?? '').toMatch(/5/)

      // No scope patch rides a default mount (the git lens' own worktree
      // bookkeeping still writes meta — only a sessionScope write is ours).
      const scopePatches = updateTab.mock.calls.filter((call) => {
        const patch = (call[1] ?? {}) as { meta?: { sessionScope?: unknown } }
        return patch.meta !== undefined && 'sessionScope' in patch.meta
      })
      expect(scopePatches).toEqual([])
    } finally {
      view.unmount()
    }
  })

  it('closes the popup on Escape and on a press outside it', async () => {
    const view = await mountSessionLens({ byId: SCOPE_TREE })
    const container = view.container
    try {
      await openScope(container)
      expect(container.querySelector('[data-scope-popup]')).not.toBeNull()

      // Escape closes without changing the scope.
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        await Promise.resolve()
      })
      expect(container.querySelector('[data-scope-popup]')).toBeNull()
      expect(container.querySelector('[data-scope-button]')?.getAttribute('data-scope-current')).toBe('all')

      // An outside pointerdown closes; a press on the scope button itself
      // must not (it toggles through its own click instead).
      await openScope(container)
      await act(async () => {
        document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
        await Promise.resolve()
      })
      expect(container.querySelector('[data-scope-popup]')).toBeNull()
    } finally {
      view.unmount()
    }
  })
})
