/**
 * EditorHost (the files window): in merged (in-place) mode a path-less tab
 * renders the empty-state hint with the tree dock open, and the header's
 * tree toggle persists its flag through ctx.betterSidebar.updateTab
 * (meta.treeOpen rides the tab's persisted layout). The editorExplorer pref
 * controls FILE-OPEN behavior — in-place rewrites the current tab via
 * updateTab, split opens a per-path dedupe tab via openSidebarFile — and in
 * split mode a PATH-LESS window becomes the standalone explorer (tree panel
 * only, no editor chrome); file tabs keep the full chrome in both modes.
 */
// @vitest-environment jsdom
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, useEffect, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import type { Context } from '../src/context-types.ts'
import { EditorHost } from '../src/client/EditorHost.tsx'
import { api } from '../src/client/api.ts'
import { createBetterSidebarService, type FileViewerProps } from '../src/client/service.ts'
import { allLeaves, createSidebarStore, type SidebarTab } from '../src/client/state.ts'
import { consumeSearchSeed } from '../src/client/search-seed.ts'
import { clearTabLoading, tabLoadingOf } from '../src/client/tab-loading.ts'

/**
 * Diagnostics bag for the render wait below: how many `fs.trees` answers the
 * seam has delivered, and when. Kept on `globalThis` because a `vi.mock`
 * factory is hoisted above this module's own bindings.
 */
const treeAnswers = (): { calls: number; landedAt: number[] } =>
  ((globalThis as unknown as { __treeAnswers?: { calls: number; landedAt: number[] } }).__treeAnswers ??= { calls: 0, landedAt: [] })

/**
 * Test script for the tree seam, used by the dropped-answer case below:
 * `slow` lists the 1-based call numbers that answer only after a beat (so a
 * refresh tick can land while they are in flight) and `hang` those that never
 * answer at all. `entries` overrides the listed rows for ONE scenario (the
 * add-to-search redirect's folder-window and out-of-root chips need rows the
 * default /tmp listing cannot carry). On `globalThis` for the same hoisting
 * reason as `treeAnswers`.
 */
const treeScript = (): { slow: number[]; hang: number[]; entries?: { name: string; path: string; isDir: boolean }[] } =>
  ((globalThis as unknown as { __treeScript?: { slow: number[]; hang: number[]; entries?: { name: string; path: string; isDir: boolean }[] } }).__treeScript ??= { slow: [], hang: [] })

// The tree mounts inside EditorHost in these scenarios, so the api seam must
// answer without a host (the sibling FileTree specs mock it the same way).
vi.mock('../src/client/api.ts', () => ({
  api: {
    // The tree lists its visible set in ONE batched call.
    fsTrees: async (_scope: unknown, paths: readonly string[]) => {
      const answers = treeAnswers()
      answers.calls += 1
      // The call index must be read BEFORE any await: `calls` keeps moving.
      const index = answers.calls
      const script = treeScript()
      if (script.slow.includes(index)) await new Promise(resolve => { setTimeout(resolve, 300) })
      if (script.hang.includes(index)) await new Promise<never>(() => {})
      const answer = {
        levels: paths.map(path => ({
          path,
          entries: treeScript().entries ?? [
            { name: 'sub', path: '/tmp/sub', isDir: true },
            { name: 'a.ts', path: '/tmp/a.ts', isDir: false },
          ],
          truncated: false,
        })),
      }
      answers.landedAt.push(Date.now())
      return answer
    },
    // The shared git-status store polls this; a non-repo answer keeps rows plain.
    gitStatus: async () => ({ isRepo: false, entries: [] }),
    // The editor's file-op stream pulls this once per WS invalidation (and
    // once on leader election); an empty delta keeps the stream quiet here.
    changesOps: async () => ({ events: [], lastSeq: 0 }),
    archiveBuild: async () => ({ id: 'ar-1', entries: 1 }),
    archiveStatus: async () => ({ state: 'ready', bytes: 1 }),
    // The host's fs.read route (a viewer with `fetchStrategy: 'fsRead'`). No
    // built-in viewer is registered in these scenarios — `setup()` registers
    // the editor tab type only — so only the case that drives it below reads.
    fsRead: (...args: unknown[]) => fsRead(...args),
    // A `vi.fn` so the external-open cases can drive a refusal: the host route
    // reports a real failure since #412 instead of a silent `{ started: true }`.
    openExternal: vi.fn(async () => ({ started: true })),
  },
  archiveDownloadUrl: () => '/sidebar/archive?id=ar-1',
  downloadUrl: () => '/sidebar/file',
  mediaUrl: () => '/sidebar/file',
  archiveUrl: () => '/sidebar/archive',
  isOutsideWorkspaceMessage: () => false,
}))

// The editor's session-turn auto refresh rides a REAL push socket; these
// scenarios are about editor chrome, not turn delivery, so the subscription
// is inert here — a live WebSocket per mounted tab (and its reconnect
// backoff) would only churn the scheduler the render waits below race
// against. Turn delivery itself is tests/editor-turn-refresh.spec.tsx.
vi.mock('../src/client/turn-push.ts', () => ({
  subscribeSessionTurns: (): (() => void) => () => {},
}))

/** The `fs.read` answers of the load-path cases (queued per test). */
const fsRead = vi.fn()

// jsdom implements no scrollTo; the tree's reveal-scroll effect calls the
// body's scrollTo as soon as a revealed row renders — the panel-open gesture
// below hits exactly that path, so the prototype gets a counting stub (and
// the gesture test asserts the centering scroll was actually attempted).
const scrollTo = vi.fn()
beforeEach(() => {
  // The sidebar store hydrates its session state from localStorage
  // (`dsh-sidebar:v1:<id>`, see state.ts), and EVERY case in this file mounts
  // the same session id — without this sweep a previous case's tabs leak into
  // the next mount through the hydration path: openTab then DEDUPES onto the
  // stale same-path tab and keeps its old meta (meta.treeOpen lost → the tree
  // panel never renders; a stale tab no viewer claims → the whole container
  // collapses to the "cannot be previewed" binary pane), and the tree-row
  // condition wait burns its whole 20s budget on a chrome-less pane. The
  // failure class looked like load flake for a day (it fires only when the
  // right sibling cases ran before, so single describes and most whole-file
  // runs passed); the pollution bisect pinned it: the same -t selection is
  // green at 0319bc8, fails from d7b2528 on, heals at 7432a39, breaks again
  // from 712e989's turn refresh on. Sweeping the keys is the product-safe
  // isolation: persistence itself is correct product behavior.
  for (let i = localStorage.length - 1; i >= 0; i -= 1) {
    const key = localStorage.key(i)
    if (key?.startsWith('dsh-sidebar:')) localStorage.removeItem(key)
  }
})
beforeAll(() => {
  ;(Element.prototype as unknown as { scrollTo: () => void }).scrollTo = scrollTo
})

// The act() environment flag (React 18.2 reads it before flushing effects).
import { setupReactAct } from './test-utils.ts'
setupReactAct()

/**
 * How long a rendered CONDITION may take to appear on a loaded runner.
 *
 * `vi.waitFor` defaults to 1000ms, which is INDEPENDENT of this suite's
 * `testTimeout` (15s — raised for the Windows lane, where real child processes
 * are slow to start). On a saturated 2-core ubuntu runner this file runs in
 * parallel with 184 others and the tree's async level load can miss that first
 * second: the lane failed here at ~1026ms, i.e. exactly the waitFor budget,
 * with the tree still on its loading row.
 *
 * This is still a CONDITION wait, not the "bigger fixed slice of time" the
 * note below warns against: it returns the moment the row renders, and a tree
 * that can never list it still fails the case — just after the budget instead
 * of after 1s.
 *
 * Two raises so far, both the same cause: the ubuntu `ci` lane runs the whole
 * suite in parallel, and a worker can be starved for many seconds while the
 * wall clock keeps moving.
 *  - 1s → 10s: 2026-10-08, the lane failed at 1026ms with the tree still on
 *    its loading row (the macrotask boundary below came out of that one).
 *  - 10s → 20s: 2026-10-12, three separate runs burned the WHOLE 10s — the
 *    assertion read `expected false to be true` at 10008/10025ms while this
 *    file takes ~1s locally. Same class that day: `tests/fs-watch.spec.ts`
 *    hit the SUITE clock (15s, a real `fs.watch` + 150ms debounce) in a local
 *    run under heap pressure — i.e. the worker, not the wait, ran out of
 *    runway. The suite's own clock is now 30s (`vitest.config.ts`).
 * The affected `describe` raises its clock to 35s, so a genuinely missing row
 * still fails on the ASSERTION, never on the test clock.
 */
const RENDER_WAIT_MS = 20_000

/**
 * Wait until the tree has rendered the row for `name` — the precondition of
 * every tree interaction below.
 *
 * The level cache is filled by an async `fs.trees` answer, so the mount
 * helpers' microtask drains only hand back an interactive tree when that
 * answer happens to land inside them. On a loaded runner the scheduler can
 * defer React's flush past those microtasks, and the tree is then still
 * showing its loading row: the CI failure read `names=` (nothing rendered)
 * or `names=tmp` (the root row only). Wait for the rendered CONDITION, never
 * for a bigger fixed slice of time — a tree that never lists `name` is a real
 * product failure and still fails the case.
 */
async function waitForTreeRow(container: HTMLElement, name: string): Promise<void> {
  // Give the scheduler a MACROTASK boundary first: the mount helpers drain
  // microtasks only, and under load React can defer the tree's level flush
  // past them entirely (the 2026-10-08 failure spent the whole budget waiting
  // for a flush that had not been scheduled yet — it failed at 5044ms with a
  // 5s budget, and passed on the very next run). The condition wait below is
  // unchanged; this just stops the budget from ticking before the deferred
  // work has had any chance to run.
  await act(async () => { await new Promise(resolve => { setTimeout(resolve, 0) }) })
  const names = (): string[] => [...container.querySelectorAll('[class*="explorerName"]')]
    .map(el => el.textContent ?? '')
  const startedAt = Date.now()
  try {
    await vi.waitFor(() => {
      const found = [...container.querySelectorAll('[class*="explorerName"]')]
        .some(el => el.textContent === name)
      expect(found).toBe(true)
    }, { timeout: RENDER_WAIT_MS })
  } catch (error) {
    // This failure cost several CI runs to understand once; leave the evidence
    // behind so the next occurrence needs no probe branch.
    const answers = treeAnswers()
    const panel = container.querySelector('[class*="explorer"]')
    console.log(`[editor-host] "${name}" did not render within ${RENDER_WAIT_MS}ms`
      + ` | names=${JSON.stringify(names())}`
      + ` | fsTrees calls=${answers.calls} landedAtMs=${JSON.stringify(answers.landedAt.map(at => at - startedAt))}`
      + ` | text=${JSON.stringify((container.textContent ?? '').slice(0, 200))}`
      + ` | panel=${panel === null ? 'ABSENT' : panel.outerHTML.slice(0, 900)}`)
    // Separate "the worker was starved and the flush landed late" from "the row
    // never renders at all" — the two need different fixes.
    for (let i = 0; i < 5; i += 1) {
      await act(async () => { await new Promise(resolve => { setTimeout(resolve, 1000) }) })
      if (names().includes(name)) {
        console.log(`[editor-host] …but it DID render ${(i + 1) * 1000}ms after the budget: the wait was starved, not broken`)
        break
      }
      if (i === 4) console.log('[editor-host] …and it never rendered, +5s after the budget')
    }
    throw error
  }
}

/** A store with the seeded editor-home tab (default prefs: separate mode;
 *  merged-mode scenarios re-enable editorExplorer explicitly). */
function setup(): {
  store: ReturnType<typeof createSidebarStore>
  ctx: Context
  homeTab: () => SidebarTab
} {
  const store = createSidebarStore()
  const service = createBetterSidebarService(store)
  // The openTab path needs a registered editor descriptor (dedupe by path).
  service.registerTab({ id: 'editor', title: 'Editor', dedupeKey: (tab) => tab.path, component: () => null })
  store.setSession('editor-home-session')
  // The workbench seeds EMPTY (the right panel that used to carry the default
  // files window is DSH's native Sidebar now), so these editor-host scenarios
  // open the path-less files window explicitly — exactly what the shell does
  // when the files page is opened.
  service.openTab({ type: 'editor', title: 'Files', meta: { treeOpen: true } })
  const homeTab = (): SidebarTab =>
    allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
      .find(tab => tab.type === 'editor' && tab.path === undefined)!
  // openSidebarFile reads the session cwd from ctx.sessions.
  const sessionsSnapshot = { byId: { 'editor-home-session': { cwd: '/tmp' } }, current: 'editor-home-session' }
  const ctx = {
    betterSidebar: service,
    get: (name: string) => name === 'betterSidebar' ? service : undefined,
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => sessionsSnapshot } },
  } as unknown as Context
  return { store, ctx, homeTab }
}

/** Mount the host for one tab; returns the container and an unmount helper. */
function mountHost(ctx: Context, store: ReturnType<typeof createSidebarStore>, tab: () => SidebarTab): {
  container: HTMLDivElement
  rerender: () => void
  unmount: () => void
} {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const render = (): void => {
    root.render(createElement(EditorHost, {
      ctx,
      store,
      scope: { sessionId: 'editor-home-session' },
      tab: tab(),
      expanded: [],
      revealed: [],
      onToggleDir: () => {},
      onReferenceFile: () => {},
    }))
  }
  act(render)
  return {
    container,
    // The real app re-renders the host with the fresh tab on every store
    // change (Sidebar subscribes); mirror that after mutating the store.
    rerender: () => { act(render) },
    unmount: () => {
      act(() => { root.unmount() })
      container.remove()
    },
  }
}

/**
 * Mount the host AND let the docked tree finish its async level load (the
 * context-menu scenarios need the file row in the DOM). The scope carries the
 * session cwd — without a root the docked tree has nothing to list.
 */
async function mountHostWithTreeWithCwd(ctx: Context, store: ReturnType<typeof createSidebarStore>, tab: () => SidebarTab): Promise<{
  container: HTMLDivElement
  unmount: () => void
}> {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(createElement(EditorHost, {
      ctx,
      store,
      scope: { sessionId: 'editor-home-session', cwd: '/tmp' },
      tab: tab(),
      expanded: [],
      revealed: [],
      onToggleDir: () => {},
      onReferenceFile: () => {},
    }))
    await Promise.resolve()
    await Promise.resolve()
  })
  return {
    container,
    unmount: () => {
      act(() => { root.unmount() })
      container.remove()
    },
  }
}

/** Type into the controlled path input (native setter) and press Enter. */
function typeAndCommit(input: HTMLInputElement, value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  act(() => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
}

describe('EditorHost (files window)', () => {
  it('a path-less tab renders the empty-state hint with the tree panel open', () => {
    const { store, ctx, homeTab } = setup()
    store.setPrefs({ ...store.getPrefs(), editorExplorer: true })
    const { container, unmount } = mountHost(ctx, store, homeTab)
    try {
      const html = container.innerHTML
      // The empty-state hint renders instead of the viewer loading flow.
      expect(html).toContain('Pick a file from the tree panel')
      expect(html).not.toContain('Loading…')
      // The header carries the path input and the pressed tree toggle; the
      // docked panel (search box) is open by default for path-less tabs.
      expect(container.querySelector('input')).not.toBeNull()
      const toggle = container.querySelector('button[aria-pressed]')
      expect(toggle?.getAttribute('aria-pressed')).toBe('true')
      // No cwd: the embedded tree renders its no-session placeholder
      // instead of touching the network.
      expect(html).toContain('Select a conversation')
    } finally {
      unmount()
    }
  })

  it('the tree toggle persists meta.treeOpen through updateTab', () => {
    const { store, ctx, homeTab } = setup()
    store.setPrefs({ ...store.getPrefs(), editorExplorer: true })
    expect(homeTab().meta).toEqual({ treeOpen: true })
    const { container, rerender, unmount } = mountHost(ctx, store, homeTab)
    try {
      act(() => {
        container.querySelector('button[aria-pressed]')!
          .dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      expect(homeTab().meta).toEqual({ treeOpen: false })
      // The store change re-renders the host with the fresh tab (Sidebar's
      // subscription in the real app); the second click flips it back.
      rerender()
      expect(container.querySelector('button[aria-pressed]')?.getAttribute('aria-pressed')).toBe('false')
      act(() => {
        container.querySelector('button[aria-pressed]')!
          .dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      expect(homeTab().meta).toEqual({ treeOpen: true })
    } finally {
      unmount()
    }
  })

  it('in-place mode: the path input Enter switches the CURRENT tab (stable id, meta kept)', () => {
    const { store, ctx, homeTab } = setup()
    store.setPrefs({ ...store.getPrefs(), editorExplorer: true })
    const { container, unmount } = mountHost(ctx, store, homeTab)
    try {
      const before = homeTab()
      typeAndCommit(container.querySelector('input')!, '/tmp/a.ts')
      // The same tab id now carries the file (homeTab's path-less finder no
      // longer matches — look the tab up by id).
      const after = allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.id === before.id)!
      expect(after.id).toBe(before.id)
      expect(after.path).toBe('/tmp/a.ts')
      expect(after.title).toBe('a.ts')
      expect(after.meta).toEqual({ treeOpen: true })
      // No new tab landed.
      expect(allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)).toHaveLength(1)
    } finally {
      unmount()
    }
  })

  it('in-place mode: a file another native type claims opens THAT type\'s tab, not the editor (#695)', () => {
    const { store, ctx } = setup()
    const service = ctx.betterSidebar
    // A host whose tab registry ranks a third-party `.drawio` canvas above
    // this plugin's editor (a longer pattern in the same `extension` band
    // wins), and whose native surface records the hand-off.
    const resources: string[] = []
    const claimedCtx = {
      betterSidebar: service,
      get: (name: string) => {
        if (name === 'betterSidebar') return service
        if (name === 'sidebarRightTabs') {
          return { candidates: (address: string) => address.endsWith('.drawio') ? [{ kind: 'drawio' }] : [{ kind: 'editor' }] }
        }
        if (name === 'sidebarRight') {
          return { openResource: (address: string) => { resources.push(address) } }
        }
        return undefined
      },
      sessions: ctx.sessions,
    } as unknown as Context
    store.setPrefs({ ...store.getPrefs(), editorExplorer: true })
    service.openTab({ type: 'editor', title: 'a.ts', path: '/tmp/a.ts', id: 'editor:/tmp/a.ts', meta: { treeOpen: false } })
    const fileTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/tmp/a.ts')!
    const { container, unmount } = mountHost(claimedCtx, store, fileTab)
    try {
      typeAndCommit(container.querySelector('input[placeholder^="File path"]')!, '/tmp/board.drawio')
      // The claiming type received the file's session-scoped address…
      expect(resources).toHaveLength(1)
      expect(resources[0]).toContain('editor-home-session')
      expect(resources[0]).toContain('board.drawio')
      // …and the editor tab was NOT switched in place (its file is unchanged).
      expect(fileTab().path).toBe('/tmp/a.ts')
      expect(fileTab().title).toBe('a.ts')
    } finally {
      unmount()
    }
  })

  it('split mode: a file tab\'s path input Enter opens a NEW per-path tab; the source tab keeps its path', () => {
    const { store, ctx } = setup()
    store.setPrefs({ ...store.getPrefs(), editorExplorer: false })
    ctx.betterSidebar.openTab({ type: 'editor', title: 'a.ts', path: '/tmp/a.ts', id: 'editor:/tmp/a.ts' })
    const fileTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/tmp/a.ts')!
    const { container, unmount } = mountHost(ctx, store, fileTab)
    try {
      typeAndCommit(container.querySelector('input[placeholder^="File path"]')!, '/tmp/b.ts')
      const tabs = allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
      // home + a.ts + b.ts
      expect(tabs).toHaveLength(3)
      expect(fileTab().path).toBe('/tmp/a.ts')
      const opened = tabs.find(tab => tab.path === '/tmp/b.ts')!
      expect(opened.type).toBe('editor')
      expect(opened.title).toBe('b.ts')
      expect(opened.id).toBe('editor:/tmp/b.ts')
    } finally {
      unmount()
    }
  })

  it('split mode: the path-less window is the standalone explorer (tree only, no chrome)', () => {
    const { store, ctx, homeTab } = setup()
    store.setPrefs({ ...store.getPrefs(), editorExplorer: false })
    const { container, unmount } = mountHost(ctx, store, homeTab)
    try {
      // No editor chrome: no path input, no tree toggle, no resize handle.
      expect(container.querySelector('input[placeholder^="File path"]')).toBeNull()
      expect(container.querySelector('button[aria-pressed]')).toBeNull()
      expect(container.querySelector('[role="separator"]')).toBeNull()
      // The tree panel fills the whole window — its search box is the only
      // input, and (no cwd) the tree shows its no-session placeholder.
      expect(container.querySelector('input[placeholder^="Search files"]')).not.toBeNull()
      expect(container.innerHTML).toContain('Select a conversation')
    } finally {
      unmount()
    }
  })

  it('split mode: a file tab keeps the full chrome (path input + tree toggle + dock)', () => {
    const { store, ctx } = setup()
    store.setPrefs({ ...store.getPrefs(), editorExplorer: false })
    ctx.betterSidebar.openTab({
      type: 'editor', title: 'a.ts', path: '/tmp/a.ts', id: 'editor:/tmp/a.ts', meta: { treeOpen: true },
    })
    const fileTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/tmp/a.ts')!
    const { container, unmount } = mountHost(ctx, store, fileTab)
    try {
      expect(container.querySelector('input[placeholder^="File path"]')).not.toBeNull()
      expect(container.querySelector('button[aria-pressed]')?.getAttribute('aria-pressed')).toBe('true')
      expect(container.querySelector('[role="separator"]')).not.toBeNull()
    } finally {
      unmount()
    }
  })

  it('dragging the panel edge resizes the dock and persists meta.treeWidth on release', async () => {
    const { store, ctx, homeTab } = setup()
    store.setPrefs({ ...store.getPrefs(), editorExplorer: true })
    const { container, unmount } = mountHost(ctx, store, homeTab)
    try {
      const handle = container.querySelector('[role="separator"]')!
      expect(handle).not.toBeNull()
      // The dock starts at the default width.
      const dock = handle.parentElement!
      expect(dock.style.width).toBe('240px')
      // Drag the left edge LEFT by 100px → the right-docked panel widens.
      // Pointer capture keeps move/up on the handle (jsdom: MouseEvent with
      // pointer* type names; setPointerCapture is absent and skipped).
      // Moves are batched to one application per frame (#315), so flush the
      // pending frame before asserting the width.
      act(() => {
        handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 300 }))
        handle.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 200 }))
      })
      await act(async () => {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      })
      expect(dock.style.width).toBe('340px')
      // Release: the drag state clears and the width persists on the tab.
      act(() => { handle.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 200 })) })
      expect(homeTab().meta).toEqual({ treeOpen: true, treeWidth: 340 })
    } finally {
      unmount()
    }
  })

  it('the header hosts the viewer toolbar (mode toggle / dirty dot / save)', () => {
    const { store, ctx } = setup()
    const service = ctx.betterSidebar
    const calls: string[] = []
    // A viewer with a hoisted toolbar (the TextEditor contract): register
    // commands and report the state once on mount. Capitalized so the hooks
    // rules recognize it as a component.
    const FakeViewer = (viewerProps: FileViewerProps): ReactNode => {
      useEffect(() => {
        viewerProps.onToolbarControls?.({
          setMode: (next) => { calls.push(`mode:${next}`) },
          save: () => { calls.push('save') },
        })
        viewerProps.onToolbarState?.({ modes: true, mode: 'preview', dirty: true, editable: true, saveState: 'idle' })
        return () => { viewerProps.onToolbarControls?.(null) }
        // Mount-only: re-running would re-fire the toolbar registration.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])
      return null
    }
    service.registerFileViewer({
      id: 'test:fake',
      exts: ['fake'],
      fetchStrategy: 'none',
      component: FakeViewer,
    })
    service.openTab({ type: 'editor', title: 'x.fake', path: '/tmp/x.fake', id: 'editor:/tmp/x.fake' })
    const fileTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/tmp/x.fake')!
    const { container, unmount } = mountHost(ctx, store, fileTab)
    try {
      // Mode toggle + dirty dot + save button sit in the header row.
      const header = container.querySelector('input')!.parentElement!
      const buttons = [...header.querySelectorAll('button')]
      expect(buttons.map(b => b.textContent)).toContain('Preview')
      expect(buttons.map(b => b.textContent)).toContain('Edit')
      expect(header.querySelector('button[aria-label="Save"]')).not.toBeNull()
      expect(header.querySelector('[title="Unsaved"]')).not.toBeNull()
      // The header commands reach the viewer's registered controls.
      act(() => { buttons.find(b => b.textContent === 'Edit')!.click() })
      act(() => { header.querySelector<HTMLButtonElement>('button[aria-label="Save"]')!.click() })
      expect(calls).toEqual(['mode:edit', 'save'])
    } finally {
      unmount()
    }
  })

  it('the header hides the save button for a file above the editable threshold (#732)', () => {
    const { store, ctx } = setup()
    const service = ctx.betterSidebar
    // The TextEditor contract reports `largeFile` alongside `editable`; the
    // host's merged header must not offer save while there is no document to
    // save — the viewer is the read-only paged preview and fs.write would
    // replace the file with a page.
    let report: ((largeFile: boolean) => void) | undefined
    const FakeViewer = (viewerProps: FileViewerProps): ReactNode => {
      useEffect(() => {
        viewerProps.onToolbarControls?.({ setMode: () => {}, save: () => {} })
        viewerProps.onToolbarState?.({ modes: true, mode: 'preview', dirty: false, editable: true, largeFile: true, saveState: 'idle' })
        report = (largeFile) => {
          viewerProps.onToolbarState?.({ modes: true, mode: 'preview', dirty: false, editable: true, largeFile, saveState: 'idle' })
        }
        return () => { viewerProps.onToolbarControls?.(null) }
        // Mount-only: re-running would re-fire the toolbar registration.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])
      return null
    }
    service.registerFileViewer({
      id: 'test:fake',
      exts: ['fake'],
      fetchStrategy: 'none',
      component: FakeViewer,
    })
    service.openTab({ type: 'editor', title: 'big.fake', path: '/tmp/big.fake', id: 'editor:/tmp/big.fake' })
    const fileTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/tmp/big.fake')!
    const { container, unmount } = mountHost(ctx, store, fileTab)
    try {
      const header = container.querySelector('input')!.parentElement!
      expect(header.querySelector('button[aria-label="Save"]')).toBeNull()
      // A read that hands the document over re-enables saving.
      act(() => { report!(false) })
      expect(header.querySelector('button[aria-label="Save"]')).not.toBeNull()
    } finally {
      unmount()
    }
  })

  it('a too-large read reaches the viewer as largeFile, with no document', async () => {
    const { store, ctx } = setup()
    const service = ctx.betterSidebar
    // End to end through the host's load path: the host's fs.read answer is
    // `too-large`, so the matched fsRead viewer is rendered with the size and
    // `largeFile` — never with content (see editor-load.ts; the viewer side is
    // pinned in editor-large-file.spec.tsx).
    const size = 6 * 1024 * 1024
    let seen: FileViewerProps | undefined
    const FakeViewer = (viewerProps: FileViewerProps): ReactNode => {
      seen = viewerProps
      return createElement('div', null, 'paged-preview')
    }
    service.registerFileViewer({ id: 'test:big', exts: ['big'], fetchStrategy: 'fsRead', component: FakeViewer })
    fsRead.mockResolvedValueOnce({ kind: 'too-large', size, head: 'e30=' })
    service.openTab({ type: 'editor', title: 'big.big', path: '/tmp/big.big', id: 'editor:/tmp/big.big' })
    const fileTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/tmp/big.big')!
    const { container, unmount } = mountHost(ctx, store, fileTab)
    try {
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(container.textContent).toContain('paged-preview')
      expect(fsRead).toHaveBeenCalledWith(expect.anything(), '/tmp/big.big')
      expect(seen?.largeFile).toEqual({ size })
      expect(seen?.size).toBe(size)
      expect(seen?.content, 'the document is not handed over').toBeUndefined()
    } finally {
      unmount()
    }
  })

  it('a folder tab (meta.dir) renders the tree rooted at the folder, no editor chrome', () => {
    const { store, ctx } = setup()
    ctx.betterSidebar!.openTab({
      type: 'editor',
      title: 'src',
      path: '/work/src',
      id: 'editor:/work/src',
      meta: { dir: true },
    }, { sessionId: 'editor-home-session' })
    const dirTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/work/src')!
    const { container, unmount } = mountHost(ctx, store, dirTab)
    try {
      const html = container.innerHTML
      // The folder window is the full tree surface: the folder basename is
      // the tree root row and the search box is present; the editor empty
      // hint and the file path input are NOT.
      expect(html).toContain('src')
      expect(html).toContain('Search files by name…')
      expect(html).not.toContain('Pick a file from the tree panel')
      expect(html).not.toContain('File path (relative')
    } finally {
      unmount()
    }
  })
})

/**
 * The panel-OPEN gesture of the header's tree toggle: on a file tab whose
 * path lives inside the session cwd, opening the dock lands a reveal FIRST —
 * `revealPaths` expands every ancestor and marks the file in the store's
 * `revealed` set, so the freshly mounted tree shows the row highlighted (with
 * the one-shot flash) and its reveal-scroll effect centers it. Path-less
 * tabs, directory tabs and out-of-tree paths skip silently; closing and
 * reopening replays the reveal (the reducer hands out a FRESH `revealed`
 * array even for an unchanged set — that fresh identity is what restarts the
 * row's flash animation).
 */
describe('EditorHost tree-open reveal', () => {
  /** A live harness: tab, expanded and revealed re-read from the store on
   *  every render (the real Sidebar re-renders the seat from the snapshot). */
  function mountLiveHost(ctx: Context, store: ReturnType<typeof createSidebarStore>, findTab: () => SidebarTab): {
    container: HTMLDivElement
    rerender: () => void
    unmount: () => void
  } {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const render = (): void => {
      const state = store.getSnapshot().state!
      root.render(createElement(EditorHost, {
        ctx,
        store,
        // The seat hands the session cwd in scope (the reveal's root).
        scope: { sessionId: 'editor-home-session', cwd: '/tmp' },
        tab: findTab(),
        expanded: state.expanded,
        revealed: state.revealed,
        onToggleDir: () => {},
        onReferenceFile: () => {},
      }))
    }
    act(render)
    return {
      container,
      rerender: () => { act(render) },
      unmount: () => {
        act(() => { root.unmount() })
        container.remove()
      },
    }
  }

  /** Click the header's tree toggle (the only aria-pressed <button>). */
  function clickToggle(container: HTMLDivElement): void {
    act(() => {
      container.querySelector('button[aria-pressed]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
  }

  it('opening the panel on a file tab expands every ancestor and marks the file revealed', () => {
    const { store, ctx } = setup()
    store.setPrefs({ ...store.getPrefs(), editorExplorer: false })
    ctx.betterSidebar.openTab({
      type: 'editor', title: 'deep.ts', path: '/tmp/sub/deep.ts', id: 'editor:/tmp/sub/deep.ts',
    })
    const fileTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/tmp/sub/deep.ts')!
    const { container, unmount } = mountLiveHost(ctx, store, fileTab)
    try {
      // Closed by default (a file tab without meta.treeOpen).
      expect(container.querySelector('button[aria-pressed]')?.getAttribute('aria-pressed')).toBe('false')
      expect(store.getSnapshot().state!.revealed).toEqual([])
      clickToggle(container)
      // The whole ancestor chain between cwd (/tmp) and the file expanded,
      // and the file itself is marked for highlight + scroll.
      expect(store.getSnapshot().state!.expanded).toEqual(['/tmp/sub'])
      expect(store.getSnapshot().state!.revealed).toEqual(['/tmp/sub/deep.ts'])
      expect(fileTab().meta).toEqual({ treeOpen: true })
    } finally {
      unmount()
    }
  })

  it('the freshly opened panel renders the revealed row with the flash class', async () => {
    const { store, ctx } = setup()
    store.setPrefs({ ...store.getPrefs(), editorExplorer: false })
    ctx.betterSidebar.openTab({
      type: 'editor', title: 'a.ts', path: '/tmp/a.ts', id: 'editor:/tmp/a.ts',
    })
    const fileTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/tmp/a.ts')!
    const { container, rerender, unmount } = mountLiveHost(ctx, store, fileTab)
    try {
      clickToggle(container)
      rerender()
      await waitForTreeRow(container, 'a.ts')
      // A root-level file has NO ancestors: nothing was expanded…
      expect(store.getSnapshot().state!.expanded).toEqual([])
      // …but the row is revealed and carries the flash (first round = A),
      // and the reveal-scroll effect actually tried to center it.
      const row = container.querySelector('[data-dsh-revealed]')
      expect(row).not.toBeNull()
      expect(row!.className).toContain('explorerRowFlashA')
      expect(scrollTo).toHaveBeenCalled()
    } finally {
      unmount()
    }
  })

  it('a path-less tab never reveals (no file to locate)', () => {
    const { store, ctx, homeTab } = setup()
    store.setPrefs({ ...store.getPrefs(), editorExplorer: true })
    const { container, unmount } = mountLiveHost(ctx, store, homeTab)
    try {
      // The home defaults OPEN; the click closes it and must not reveal.
      clickToggle(container)
      expect(store.getSnapshot().state!.revealed).toEqual([])
      expect(homeTab().meta).toEqual({ treeOpen: false })
    } finally {
      unmount()
    }
  })

  it('a directory tab renders no tree toggle (structurally nothing to reveal)', () => {
    const { store, ctx } = setup()
    ctx.betterSidebar!.openTab({
      type: 'editor', title: 'src', path: '/work/src', id: 'editor:/work/src', meta: { dir: true },
    }, { sessionId: 'editor-home-session' })
    const dirTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/work/src')!
    const { container, unmount } = mountLiveHost(ctx, store, dirTab)
    try {
      // The folder window IS the tree surface: the toggle button (and with it
      // the reveal gesture) does not exist there.
      expect(container.querySelector('button[aria-pressed]')).toBeNull()
      expect(store.getSnapshot().state!.revealed).toEqual([])
    } finally {
      unmount()
    }
  })

  it('an out-of-tree path reveals nothing and expands no phantom ancestors', () => {
    const { store, ctx } = setup()
    store.setPrefs({ ...store.getPrefs(), editorExplorer: false })
    // cwd is /tmp; this file lives OUTSIDE it. `ancestorDirs` anchors at the
    // root's depth, so an unguarded reveal would expand /elsewhere/x — a
    // directory the tree can never render.
    ctx.betterSidebar.openTab({
      type: 'editor', title: 'a.ts', path: '/elsewhere/x/a.ts', id: 'editor:/elsewhere/x/a.ts',
    })
    const fileTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/elsewhere/x/a.ts')!
    const { container, unmount } = mountLiveHost(ctx, store, fileTab)
    try {
      clickToggle(container)
      expect(store.getSnapshot().state!.revealed).toEqual([])
      expect(store.getSnapshot().state!.expanded).toEqual([])
      // The PANEL itself still opens — only the reveal is skipped.
      expect(fileTab().meta).toEqual({ treeOpen: true })
    } finally {
      unmount()
    }
  })

  it('closing and reopening replays the reveal with a FRESH revealed reference', () => {
    const { store, ctx } = setup()
    store.setPrefs({ ...store.getPrefs(), editorExplorer: false })
    ctx.betterSidebar.openTab({
      type: 'editor', title: 'a.ts', path: '/tmp/a.ts', id: 'editor:/tmp/a.ts',
    })
    const fileTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/tmp/a.ts')!
    const { container, rerender, unmount } = mountLiveHost(ctx, store, fileTab)
    try {
      clickToggle(container)
      rerender()
      const first = store.getSnapshot().state!.revealed
      expect(first).toEqual(['/tmp/a.ts'])
      // Close (the dock unmounts), then open AGAIN.
      clickToggle(container)
      rerender()
      expect(fileTab().meta).toEqual({ treeOpen: false })
      clickToggle(container)
      rerender()
      const second = store.getSnapshot().state!.revealed
      // Same contents, NEW array: the fresh identity is what replays the
      // flash on an already-revealed file (revealPaths allocates on every
      // call — this pins that contract, the replay depends on it).
      expect(second).toEqual(first)
      expect(second).not.toBe(first)
      expect(fileTab().meta).toEqual({ treeOpen: true })
    } finally {
      unmount()
    }
  })
})

/**
 * Context-menu actions of a NATIVE tab's tree panel.
 *
 * "Open to the Side" must reach the host's own split, not the plugin's bottom
 * workbench: a native right-Sidebar tab is absent from `bottomSplits`, so the
 * old code fell through to `firstLeaf` — a pane the user had not expanded,
 * i.e. "the menu item does nothing".
 *
 * "Open with" rows hand the launch to the host route; since #412 that route
 * reports a real failure instead of a silent `{ started: true }`, so a refused
 * launch must reach the tree's error strip (console-only feedback was the
 * reported "no reaction").
 */
// 35s clock: the tree wait above budgets 20s (and reports for 5s more when it
// expires), so the ASSERTION stays the thing that fails, not the test clock.
describe('EditorHost native-tab context-menu actions', { timeout: 35_000 }, () => {
  /** A service whose openTab calls are recorded (surface undefined = native). */
  function spyService(store: ReturnType<typeof createSidebarStore>): {
    service: ReturnType<typeof createBetterSidebarService>
    opens: Array<{ type: string; path?: string; target?: string }>
  } {
    const service = createBetterSidebarService(store)
    const opens: Array<{ type: string; path?: string; target?: string }> = []
    const real = service.openTab.bind(service)
    service.openTab = ((seed, scope) => {
      opens.push({ type: seed.type, ...(seed.path === undefined ? {} : { path: seed.path }), ...(seed.target === undefined ? {} : { target: seed.target }) })
      real(seed, scope)
    }) as typeof service.openTab
    return { service, opens }
  }

  /** The fake client ctx (service + session feed); cwd matches api.fsTree. */
  function fakeCtx(service: ReturnType<typeof createBetterSidebarService>): Context {
    const sessionsSnapshot = { byId: { 'editor-home-session': { cwd: '/tmp' } }, current: 'editor-home-session' }
    return {
      betterSidebar: service,
      get: (name: string) => name === 'betterSidebar' ? service : undefined,
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => sessionsSnapshot } },
    } as unknown as Context
  }

  /** Mount a native-hosting editor window whose tab is NOT in bottomSplits. */
  async function mountNative(ctx: Context, store: ReturnType<typeof createSidebarStore>, service: ReturnType<typeof createBetterSidebarService>): Promise<{
    container: HTMLDivElement
    unmount: () => void
  }> {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    // The tab record the native seat hands the component: an editor window for
    // /tmp/a.ts whose id never enters the plugin's own layout.
    const nativeTab: SidebarTab = {
      id: 'native-editor-1',
      type: 'editor',
      title: 'a.ts',
      path: '/tmp/a.ts',
      meta: { treeOpen: true },
    }
    await act(async () => {
      root.render(createElement(EditorHost, {
        ctx,
        store,
        // The tree needs a root: the real seat hands the session cwd in scope.
        scope: { sessionId: 'editor-home-session', cwd: '/tmp' },
        visible: true,
        tab: nativeTab,
        expanded: [],
        revealed: [],
        onToggleDir: () => {},
        onReferenceFile: () => {},
      }))
      await Promise.resolve()
      await Promise.resolve()
    })
    void service
    return {
      container,
      unmount: () => {
        act(() => { root.unmount() })
        container.remove()
      },
    }
  }

  function clickOpenToSide(container: HTMLDivElement): void {
    const row = [...container.querySelectorAll<HTMLElement>('[role="button"]')]
      .find(el => el.querySelector('[class*="explorerName"]')?.textContent === 'a.ts')
    if (row === undefined) {
      throw new Error(`file row not found; names=${[...container.querySelectorAll('[class*="explorerName"]')].map(el => el.textContent).join('|')}; html=${container.innerHTML.slice(0, 400)}`)
    }
    act(() => {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
    })
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find(el => el.textContent?.trim() === 'Open to the Side')
    if (item === undefined) throw new Error('side-open menu item not found')
    act(() => { item.click() })
  }

  function tabCount(store: ReturnType<typeof createSidebarStore>): number {
    return allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs).length
  }

  it('asks the service for a side open and leaves the bottom workbench untouched', async () => {
    const store = createSidebarStore()
    const { service, opens } = spyService(store)
    service.registerTab({ id: 'editor', title: 'Editor', dedupeKey: (tab) => tab.path, component: () => null })
    store.setSession('editor-home-session')
    // A native surface is what makes the service native-hosted at all: the
    // fake records what the service asks of the host (the real one forwards to
    // `ctx.sidebarRight`).
    const placed: Array<{ address: string; preferNewPane?: boolean; revealIfOpened?: boolean }> = []
    service.setSurface({
      openTab: () => {},
      openResource: (input) => { placed.push({ address: input.address, ...(input.preferNewPane === undefined ? {} : { preferNewPane: input.preferNewPane }), revealIfOpened: input.revealIfOpened }) },
      fileAddress: (sessionId, cwd, path) => `dsh-resource://file/${sessionId}${path}`,
      close: () => undefined,
      update: () => false,
      activate: () => false,
      has: () => false,
    })
    const ctx = fakeCtx(service)
    const { container, unmount } = await mountNative(ctx, store, service)
    try {
      const before = tabCount(store)
      await waitForTreeRow(container, 'a.ts')
      clickOpenToSide(container)
      // 1) EditorHost routed the gesture to the service with the side target…
      expect(opens).toContainEqual({ type: 'editor', path: '/tmp/a.ts', target: 'side' })
      // 2) …and the service asked the HOST for a second pane, permitting a
      //    duplicate resource so a split really happens.
      expect(placed).toHaveLength(1)
      expect(placed[0]).toMatchObject({ address: expect.stringContaining('/tmp/a.ts'), preferNewPane: true, revealIfOpened: false })
      // 3) The bottom workbench is untouched: the open went to the host.
      expect(tabCount(store)).toBe(before)
    } finally {
      unmount()
    }
  })

  it('a listing dropped by a refresh tick does not strand the level on "Loading…"', async () => {
    // The tick arrives while the first listing is in flight, so that answer is
    // stale and must be dropped — and the forced re-list the tick triggers is
    // made to hang, so NOTHING else can settle the level. Before the fix the
    // dropped answer left its `{}` placeholder behind and the level was never
    // retried: the tree stayed on its loading row forever (this is the shape
    // the ubuntu lane reported: answers delivered, `names=[]`, no row at all).
    const script = treeScript()
    script.slow = [1]
    script.hang = [2]
    const store = createSidebarStore()
    const { service } = spyService(store)
    service.registerTab({ id: 'editor', title: 'Editor', dedupeKey: (tab) => tab.path, component: () => null })
    store.setSession('editor-home-session')
    store.setPrefs({ ...store.getPrefs(), editorExplorer: false })
    service.openTab({ type: 'editor', title: 'a.ts', path: '/tmp/a.ts', id: 'editor:/tmp/a.ts', meta: { treeOpen: true } })
    const fileTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/tmp/a.ts')!
    const { container, unmount } = await mountHostWithTreeWithCwd(fakeCtx(service) as unknown as Context, store, fileTab)
    try {
      // The real trigger: TreePanel bumps its refresh tick on a window focus.
      await act(async () => { window.dispatchEvent(new Event('focus')) })
      await waitForTreeRow(container, 'a.ts')
    } finally {
      script.slow = []
      script.hang = []
      unmount()
    }
  })

  it('keeps the bottom-workbench split for a tab that lives there', async () => {
    const store = createSidebarStore()
    const { service } = spyService(store)
    service.registerTab({ id: 'editor', title: 'Editor', dedupeKey: (tab) => tab.path, component: () => null })
    store.setSession('editor-home-session')
    const ctx = fakeCtx(service)
    const opens: Array<{ target?: string }> = []
    const real = service.openTab.bind(service)
    service.openTab = ((seed, scope) => { opens.push({ ...(seed.target === undefined ? {} : { target: seed.target }) }); real(seed, scope) }) as typeof service.openTab
    store.setPrefs({ ...store.getPrefs(), editorExplorer: false })
    service.openTab({
      type: 'editor', title: 'a.ts', path: '/tmp/a.ts', id: 'editor:/tmp/a.ts', meta: { treeOpen: true },
    })
    const fileTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/tmp/a.ts')!
    // The tree needs a root: the real seat hands the session cwd in scope.
    const treeCtx = ctx as unknown as { betterSidebar: unknown }
    const { container, unmount } = await mountHostWithTreeWithCwd(treeCtx as unknown as Context, store, fileTab)
    try {
      const before = tabCount(store)
      await waitForTreeRow(container, 'a.ts')
      clickOpenToSide(container)
      // A bottom-workbench tab keeps the plugin's own split: a NEW tab in the
      // same pane family, and no side open was requested.
      expect(opens.every(open => open.target === undefined)).toBe(true)
      expect(tabCount(store)).toBe(before + 1)
    } finally {
      unmount()
    }
  })

  it('reports a refused external open in the tree strip, not only in the console (#412)', async () => {
    const store = createSidebarStore()
    const { service } = spyService(store)
    service.registerTab({ id: 'editor', title: 'Editor', dedupeKey: (tab) => tab.path, component: () => null })
    store.setSession('editor-home-session')
    const ctx = fakeCtx(service)
    // The failure the host route now reports when EVERY opener branch dies.
    vi.mocked(api.openExternal).mockRejectedValueOnce(new Error('spawn cmd.exe ENOENT'))
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { container, unmount } = await mountNative(ctx, store, service)
    try {
      await waitForTreeRow(container, 'a.ts')
      const row = [...container.querySelectorAll<HTMLElement>('[role="button"]')]
        .find(el => el.querySelector('[class*="explorerName"]')?.textContent === 'a.ts')
      expect(row).toBeDefined()
      act(() => {
        row!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
      })
      const parent = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find(el => el.getAttribute('aria-haspopup') === 'menu')
      expect(parent).toBeDefined()
      act(() => { parent!.click() })
      // 0.3.0-rc.1：子菜单面板是父 menu 的兄弟节点。
      const parentMenuEl = parent!.closest<HTMLElement>('[role="menu"]')
      const vscodeRow = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .filter(item => item.closest('[role="menu"]') !== parentMenuEl)
        .find(el => el.textContent?.trim() === 'VS Code')
      expect(vscodeRow).toBeDefined()
      await act(async () => {
        vscodeRow!.click()
        await Promise.resolve()
        await Promise.resolve()
      })
      // The launch really happened through the host route…
      expect(api.openExternal).toHaveBeenCalledWith({ action: 'url', url: 'vscode://file//tmp/a.ts' })
      // …its failure is logged for diagnosis AND rendered where the user looks.
      expect(logged).toHaveBeenCalled()
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not open: /tmp/a.ts')
    } finally {
      logged.mockRestore()
      unmount()
    }
  })
})

/**
 * 「添加到搜索中」的重定向（docs/plans/2026-10-21-find-in-files-page.md
 * §3.3）：EditorHost 的 addToSearch 把右键行折算成 chip（cwd 相对；越界路径
 * 绝对值透传；folder 窗口按其树根折算），parkSearchSeed 后
 * `openTab({ type: 'search' })` 铸一个新搜索 tab —— 描述符的 createTab 消费
 * 种子预填 meta.include/meta.exclude。不自动执行搜索；search 类型在设置里
 * 禁用时整个动作不发生（isTabEnabled 门控，与调用方的子菜单隐藏同形）。
 */
describe('EditorHost add-to-search redirect', { timeout: 35_000 }, () => {
  /** One STABLE session-list snapshot: the editor's file-op stream reads the
   *  list through useSyncExternalStore, and a fresh object per getSnapshot
   *  call would loop React's snapshot check into an update-depth crash. */
  const sessionsSnapshot = { byId: { 'editor-home-session': { cwd: '/tmp' } }, current: 'editor-home-session' }

  /** The search descriptor the way the builtins mint it: createTab consumes
   *  the REAL one-shot seed, so the store's minted tab carries the chips. */
  function serviceWithSearchTab(store: ReturnType<typeof createSidebarStore>): {
    service: ReturnType<typeof createBetterSidebarService>
    opens: Array<{ seed: { type: string }; scope?: { sessionId: string; cwd?: string } }>
    searchTab: () => SidebarTab | undefined
  } {
    const service = createBetterSidebarService(store)
    const opens: Array<{ seed: { type: string }; scope?: { sessionId: string; cwd?: string } }> = []
    const real = service.openTab.bind(service)
    service.openTab = ((seed: { type: string }, scope?: { sessionId: string; cwd?: string }) => {
      opens.push({ seed, ...(scope === undefined ? {} : { scope }) })
      real(seed, scope)
    }) as typeof service.openTab
    let seq = 0
    service.registerTab({
      id: 'search',
      title: 'Search',
      createTab: () => {
        const seed = consumeSearchSeed()
        return {
          tab: {
            id: `search:test-${++seq}`,
            type: 'search',
            title: 'Search',
            ...(seed === undefined ? {} : {
              meta: seed.target === 'include' ? { include: [seed.chip] } : { exclude: [seed.chip] },
            }),
          },
        }
      },
      component: () => null,
    })
    return {
      service,
      opens,
      searchTab: () => allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.type === 'search'),
    }
  }

  /** The service's opens, filtered to the redirect's own calls (the SETUP
   *  editor open rides the same spy). */
  function searchOpens(opens: Array<{ seed: { type: string } }>): Array<{ seed: { type: string }; scope?: { sessionId: string; cwd?: string } }> {
    return opens.filter(open => open.seed.type === 'search') as Array<{ seed: { type: string }; scope?: { sessionId: string; cwd?: string } }>
  }

  /** Mount a native tab whose docked tree lists the rows the mock serves. */
  async function mountWithTree(
    ctx: Context,
    store: ReturnType<typeof createSidebarStore>,
    tab: () => SidebarTab,
  ): Promise<{ container: HTMLDivElement; unmount: () => void }> {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(createElement(EditorHost, {
        ctx,
        store,
        scope: { sessionId: 'editor-home-session', cwd: '/tmp' },
        tab: tab(),
        expanded: [],
        revealed: [],
        onToggleDir: () => {},
        onReferenceFile: () => {},
      }))
      await Promise.resolve()
      await Promise.resolve()
    })
    return {
      container,
      unmount: () => {
        act(() => { root.unmount() })
        container.remove()
      },
    }
  }

  /** Right-click the row and pick one Add-to-Search child. */
  function clickAddToSearch(container: HTMLElement, rowName: string, childLabel: 'Add to Include' | 'Add to Exclude'): void {
    const row = [...container.querySelectorAll<HTMLElement>('[role="button"]')]
      .find(el => el.querySelector('[class*="explorerName"]')?.textContent === rowName)
    if (row === undefined) {
      throw new Error(`file row not found; names=${[...container.querySelectorAll('[class*="explorerName"]')].map(el => el.textContent).join('|')}`)
    }
    act(() => {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }))
    })
    const parent = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find(el => el.getAttribute('aria-haspopup') === 'menu' && el.textContent?.trim() === 'Add to Search')
    if (parent === undefined) throw new Error('Add to Search submenu not found')
    act(() => { parent.click() })
    // 0.3.0-rc.1：子菜单面板是父 menu 的兄弟节点。
    const parentMenuEl2 = parent.closest<HTMLElement>('[role="menu"]')
    const child = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .filter(item => item.closest('[role="menu"]') !== parentMenuEl2)
      .find(el => el.textContent?.trim() === childLabel)
    if (child === undefined) throw new Error(`submenu child not found: ${childLabel}`)
    act(() => { child.click() })
  }

  const homeTabOf = (store: ReturnType<typeof createSidebarStore>): (() => SidebarTab) => () =>
    allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
      .find(tab => tab.type === 'editor' && tab.path === undefined)!

  beforeEach(() => {
    treeScript().entries = undefined
    consumeSearchSeed() // drain any seed a failed previous test left parked
  })
  afterEach(() => {
    treeScript().entries = undefined
    treeScript().slow = []
    treeScript().hang = []
  })

  it('menu click parks the seed, opens a NEW search tab, and the minted meta carries the chip', async () => {
    const store = createSidebarStore()
    const { service, opens, searchTab } = serviceWithSearchTab(store)
    service.registerTab({ id: 'editor', title: 'Editor', dedupeKey: (tab) => tab.path, component: () => null })
    store.setSession('editor-home-session')
    store.setPrefs({ ...store.getPrefs(), editorExplorer: true })
    service.openTab({ type: 'editor', title: 'Files', meta: { treeOpen: true } })
    const ctx = {
      betterSidebar: service,
      get: (name: string) => name === 'betterSidebar' ? service : undefined,
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => sessionsSnapshot } },
    } as unknown as Context
    const { container, unmount } = await mountWithTree(ctx, store, homeTabOf(store))
    try {
      await waitForTreeRow(container, 'a.ts')
      clickAddToSearch(container, 'a.ts', 'Add to Include')
      // The redirect opened a NEW search tab with THIS scope…
      expect(searchOpens(opens)).toEqual([{ seed: { type: 'search' }, scope: { sessionId: 'editor-home-session', cwd: '/tmp' } }])
      // …whose createTab consumed the seed into the cwd-RELATIVE chip
      // ('/tmp/a.ts' projected against '/tmp').
      const minted = searchTab()
      expect(minted?.id).toMatch(/^search:/)
      expect(minted?.meta).toEqual({ include: ['a.ts'] })
      // One-shot: nothing stays parked after the mint.
      expect(consumeSearchSeed()).toBeUndefined()
    } finally {
      unmount()
    }
  })

  it('the exclude list lands the same way; a second add mints ANOTHER tab', async () => {
    const store = createSidebarStore()
    const { service, opens, searchTab } = serviceWithSearchTab(store)
    service.registerTab({ id: 'editor', title: 'Editor', dedupeKey: (tab) => tab.path, component: () => null })
    store.setSession('editor-home-session')
    store.setPrefs({ ...store.getPrefs(), editorExplorer: true })
    service.openTab({ type: 'editor', title: 'Files', meta: { treeOpen: true } })
    const ctx = {
      betterSidebar: service,
      get: (name: string) => name === 'betterSidebar' ? service : undefined,
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => sessionsSnapshot } },
    } as unknown as Context
    const { container, unmount } = await mountWithTree(ctx, store, homeTabOf(store))
    try {
      await waitForTreeRow(container, 'sub')
      clickAddToSearch(container, 'sub', 'Add to Exclude')
      expect(searchTab()?.meta).toEqual({ exclude: ['sub'] })
      clickAddToSearch(container, 'sub', 'Add to Exclude')
      // createTab kind: every add mints a FRESH tab (no dedupe), even with
      // one already open — the store now carries both.
      expect(searchOpens(opens)).toHaveLength(2)
      const tabs = allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .filter(tab => tab.type === 'search')
      expect(tabs).toHaveLength(2)
      for (const tab of tabs) expect(tab.meta).toEqual({ exclude: ['sub'] })
    } finally {
      unmount()
    }
  })

  it('a folder window projects the chip against the FOLDER root, not the session cwd', async () => {
    treeScript().entries = [{ name: 'deep.ts', path: '/work/src/deep.ts', isDir: false }]
    const store = createSidebarStore()
    const { service, searchTab } = serviceWithSearchTab(store)
    service.registerTab({ id: 'editor', title: 'Editor', dedupeKey: (tab) => tab.path, component: () => null })
    store.setSession('editor-home-session')
    const ctx = {
      betterSidebar: service,
      get: (name: string) => name === 'betterSidebar' ? service : undefined,
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => sessionsSnapshot } },
    } as unknown as Context
    service.openTab({
      type: 'editor', title: 'src', path: '/work/src', id: 'editor:/work/src', meta: { dir: true },
    }, { sessionId: 'editor-home-session' })
    const dirTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/work/src')!
    const { container, unmount } = await mountWithTree(ctx, store, dirTab)
    try {
      await waitForTreeRow(container, 'deep.ts')
      clickAddToSearch(container, 'deep.ts', 'Add to Include')
      // '/work/src/deep.ts' against the FOLDER root '/work/src' — NOT the
      // session cwd ('/tmp'), which would have produced an absolute chip.
      expect(searchTab()?.meta).toEqual({ include: ['deep.ts'] })
    } finally {
      unmount()
    }
  })

  it('an out-of-root row passes through as an ABSOLUTE chip', async () => {
    treeScript().entries = [{ name: 'notes.log', path: '/var/elsewhere/notes.log', isDir: false }]
    const store = createSidebarStore()
    const { service, searchTab } = serviceWithSearchTab(store)
    service.registerTab({ id: 'editor', title: 'Editor', dedupeKey: (tab) => tab.path, component: () => null })
    store.setSession('editor-home-session')
    store.setPrefs({ ...store.getPrefs(), editorExplorer: true })
    service.openTab({ type: 'editor', title: 'Files', meta: { treeOpen: true } })
    const ctx = {
      betterSidebar: service,
      get: (name: string) => name === 'betterSidebar' ? service : undefined,
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => sessionsSnapshot } },
    } as unknown as Context
    const { container, unmount } = await mountWithTree(ctx, store, homeTabOf(store))
    try {
      await waitForTreeRow(container, 'notes.log')
      clickAddToSearch(container, 'notes.log', 'Add to Exclude')
      // relativeTo leaves the outside path unchanged: the host's resolveTarget
      // accepts absolute entries, so the chip classifies identically.
      expect(searchTab()?.meta).toEqual({ exclude: ['/var/elsewhere/notes.log'] })
    } finally {
      unmount()
    }
  })

  it('the gate: a disabled search type parks nothing and opens nothing', async () => {
    const store = createSidebarStore()
    const { service, opens, searchTab } = serviceWithSearchTab(store)
    service.registerTab({ id: 'editor', title: 'Editor', dedupeKey: (tab) => tab.path, component: () => null })
    store.setSession('editor-home-session')
    store.setPrefs({
      ...store.getPrefs(),
      editorExplorer: true,
      tabsEnabled: { search: false },
    })
    service.openTab({ type: 'editor', title: 'Files', meta: { treeOpen: true } })
    const ctx = {
      betterSidebar: service,
      get: (name: string) => name === 'betterSidebar' ? service : undefined,
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => sessionsSnapshot } },
    } as unknown as Context
    const { container, unmount } = await mountWithTree(ctx, store, homeTabOf(store))
    try {
      await waitForTreeRow(container, 'a.ts')
      clickAddToSearch(container, 'a.ts', 'Add to Include')
      // isTabEnabled('search') false → addToSearch answered false before
      // parking the seed or opening anything (the setup editor open is the
      // only call the spy saw).
      expect(searchOpens(opens)).toEqual([])
      expect(opens.map(open => open.seed.type)).toEqual(['editor'])
      expect(searchTab()).toBeUndefined()
      expect(consumeSearchSeed()).toBeUndefined()
    } finally {
      unmount()
    }
  })
})

/**
 * The tab strip's loading mark (tab-loading.ts): the host publishes its
 * `load` state machine's 'loading' span to the registry, so the tab's chip
 * can swap its icon for a spinner while the read runs. The registry is
 * module-level, so these cases read it directly (the strip side is pinned in
 * tab-bar-loading.spec.tsx).
 */
describe('EditorHost tab-loading report', () => {
  afterEach(() => { clearTabLoading('editor:/tmp/slow.slow') })

  it('arms the mark while the read is in flight and clears it on settle', async () => {
    const { store, ctx } = setup()
    const service = ctx.betterSidebar
    service.registerFileViewer({ id: 'test:slow', exts: ['slow'], fetchStrategy: 'fsRead', component: () => null })
    // A read the test answers by hand, so the in-flight span is observable.
    let resolveRead: (result: { kind: 'text'; content: string; size: number }) => void = () => {}
    fsRead.mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve }))
    service.openTab({ type: 'editor', title: 'slow.slow', path: '/tmp/slow.slow', id: 'editor:/tmp/slow.slow' })
    const fileTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/tmp/slow.slow')!
    const { unmount } = mountHost(ctx, store, fileTab)
    try {
      // The load effect ran ('loading') but the read has not answered yet.
      expect(tabLoadingOf('editor-home-session', fileTab().id)).toBe(true)
      await act(async () => {
        resolveRead({ kind: 'text', content: 'body', size: 4 })
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(tabLoadingOf('editor-home-session', fileTab().id)).toBe(false)
    } finally {
      unmount()
    }
  })

  it('clears on unmount: a tab closed mid-load leaves no spinner behind', () => {
    const { store, ctx } = setup()
    const service = ctx.betterSidebar
    service.registerFileViewer({ id: 'test:slow', exts: ['slow'], fetchStrategy: 'fsRead', component: () => null })
    fsRead.mockImplementationOnce(() => new Promise<never>(() => {}))
    service.openTab({ type: 'editor', title: 'slow.slow', path: '/tmp/slow.slow', id: 'editor:/tmp/slow.slow' })
    const fileTab = (): SidebarTab =>
      allLeaves(store.getSnapshot().state!.bottomSplits).flatMap(leaf => leaf.tabs)
        .find(tab => tab.path === '/tmp/slow.slow')!
    const { unmount } = mountHost(ctx, store, fileTab)
    expect(tabLoadingOf('editor-home-session', fileTab().id)).toBe(true)
    unmount()
    expect(tabLoadingOf('editor-home-session', fileTab().id)).toBe(false)
  })

  it('a path-less home tab never reports (its viewer flow never runs)', () => {
    const { store, ctx, homeTab } = setup()
    const { unmount } = mountHost(ctx, store, homeTab)
    try {
      expect(tabLoadingOf('editor-home-session', homeTab().id)).toBe(false)
    } finally {
      unmount()
      clearTabLoading(homeTab().id)
    }
  })
})
