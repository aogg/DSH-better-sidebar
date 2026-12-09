// @vitest-environment jsdom
/**
 * The session lens's DIRECTORY tree layer (src/client/changes/SessionLens.tsx),
 * rendered directly with hand-built props. The tab-level smoke — the lens
 * switch and the mere existence of the dir/file rows — lives in
 * changes-tab.spec.tsx; this spec pins the fold mechanics the tree itself
 * adds: directory rows start expanded and fold on click, a single-child chain
 * reads as one `a/b/c` row, the file header names the file only (the full
 * path rides the title), the FOLDED header badges every distinct op kind the
 * group contains (edit→write→read, deduplicated), a preview selection
 * re-opens its own collapsed chain, a kind filter removes emptied branches
 * whole, the merged 写入+编辑 chip filters both mutation kinds in one pass,
 * and the fold handle (the tab header's 全部展开/全部收起) opens every
 * directory row, or folds every row AND every disclosed file history.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement, createRef, type Ref } from 'react'
import { act } from 'react-dom/test-utils'
import { SessionLens, scopeOf } from '../src/client/changes/SessionLens.tsx'
import type { LensControl } from '../src/client/changes/lens-control.ts'
import type { FileOp, FileOpKind } from '../src/client/changes/ops.ts'
import type { SessionTreeNode } from '../src/client/subagent-lineage.ts'
import { t } from '../src/client/locales.ts'
import { renderRoot, setupReactAct, type RenderedRoot } from './test-utils.ts'

setupReactAct()

let seq = 0

/** One settled op with a stable id, as the tab's fold would hand it over. */
function op(kind: FileOpKind, path: string, time = 1_700_000_000_000): FileOp {
  seq += 1
  return { callId: `call-${seq}`, kind, path, time, running: false, isError: false }
}

/** Render the lens over `ops` (newest first) and expose the preview spy. */
function renderLens(ops: readonly FileOp[], selectedCallId: string | null = null, ref?: Ref<LensControl>): RenderedRoot & {
  onPreview: ReturnType<typeof vi.fn>
} {
  const onPreview = vi.fn()
  const view = renderRoot(createElement(SessionLens, {
    ref,
    ops,
    loadError: false,
    onPreview,
    selectedCallId,
  }))
  return { ...view, onPreview }
}

const dirRow = (container: HTMLElement, path: string): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>(`button[data-dir-group="${path}"]`)

const fileHead = (container: HTMLElement, path: string): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>(`button[data-file-head="${path}"]`)

/** The one filter chip whose label is `label` (all/op-kind chips of the lens). */
function chip(container: HTMLElement, label: string): HTMLButtonElement | null {
  return [...container.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')]
    .find(button => (button.textContent ?? '').includes(label)) ?? null
}

/** One user click, flushed through act() like the other component specs. */
const click = (button: HTMLButtonElement): void => {
  act(() => { button.click() })
}

/** The count pill of one directory row (the button carries no attributes). */
const countPill = (row: HTMLButtonElement): HTMLElement | null => row.querySelector<HTMLElement>('[data-count]')

describe('SessionLens directory tree', () => {
  it('renders every directory row expanded by default and folds/unfolds one on click', () => {
    const ops = [
      op('write', 'src/client/changes/a.ts'),
      op('edit', 'src/client/changes/b.ts'),
      op('read', 'docs/guide.md'),
    ]
    const view = renderLens(ops)
    try {
      const src = dirRow(view.container, 'src/client/changes')
      const docs = dirRow(view.container, 'docs')
      expect(src).not.toBeNull()
      expect(docs).not.toBeNull()
      // Born open (the collapsed set starts empty) and carrying its pill.
      expect(src!.getAttribute('aria-expanded')).toBe('true')
      expect(countPill(src!)!.getAttribute('data-count')).toBe('2')
      expect(countPill(docs!)!.getAttribute('data-count')).toBe('1')
      expect(fileHead(view.container, 'src/client/changes/a.ts')).not.toBeNull()

      // Folding the directory hides its whole subtree — the sibling branch
      // keeps its own state.
      click(src!)
      expect(src!.getAttribute('aria-expanded')).toBe('false')
      expect(fileHead(view.container, 'src/client/changes/a.ts')).toBeNull()
      expect(fileHead(view.container, 'src/client/changes/b.ts')).toBeNull()
      expect(docs!.getAttribute('aria-expanded')).toBe('true')
      expect(fileHead(view.container, 'docs/guide.md')).not.toBeNull()

      // Unfolding brings the rows back.
      click(src!)
      expect(src!.getAttribute('aria-expanded')).toBe('true')
      expect(fileHead(view.container, 'src/client/changes/b.ts')).not.toBeNull()
    } finally {
      view.unmount()
    }
  })

  it('reads a single-child chain as one a/b/c row and titles the file row with the full path', () => {
    const ops = [op('write', 'a/b/c/deep.ts')]
    const view = renderLens(ops)
    try {
      // Exactly one directory row — the compressed chain — standing over the
      // one file.
      const rows = [...view.container.querySelectorAll<HTMLButtonElement>('button[data-dir-group]')]
      expect(rows.map(row => row.getAttribute('data-dir-group'))).toEqual(['a/b/c'])
      // The label IS the chain: one row, not three nested ones.
      expect(rows[0]!.textContent).toContain('a/b/c')
      expect(rows[0]!.querySelector('[data-count="1"]')).not.toBeNull()

      // The file row shows the NAME only; the full path rides the title.
      const head = fileHead(view.container, 'a/b/c/deep.ts')
      expect(head).not.toBeNull()
      expect(head!.getAttribute('title')).toBe('a/b/c/deep.ts')
      expect(head!.textContent).toContain('deep.ts')
      expect(head!.textContent).not.toContain('/')
    } finally {
      view.unmount()
    }
  })

  it('badges every distinct op kind on a folded file header, edit before read', () => {
    // The f1fa85ec regression shape: a subagent edits Backend.php, the main
    // session later READS the same path (newest first below). The folded
    // header used to badge only the newest op's kind — a lone 读取 pill that
    // hid the edits under the 全部 filter. One badge per occurred kind, fixed
    // edit→write→read order, keeps the summary truthful.
    const editOp = op('edit', 'src/app/Backend.php')
    const readOp = op('read', 'src/app/Backend.php')
    const view = renderLens([readOp, editOp])
    try {
      const head = fileHead(view.container, 'src/app/Backend.php')!
      const badges = [...head.querySelectorAll<HTMLElement>('[data-tone]')]
      expect(badges.map(badge => badge.getAttribute('data-tone'))).toEqual(['edit', 'read'])
      expect(badges.map(badge => badge.textContent)).toEqual([t('changesEdit'), t('changesRead')])
    } finally {
      view.unmount()
    }
  })

  it('deduplicates the folded badges when one kind repeats in the group', () => {
    // Two edits + one read: still exactly one 编辑 badge and one 读取 badge.
    const editOp = op('edit', 'src/app/Index.php')
    const secondEdit = op('edit', 'src/app/Index.php', 1_700_000_000_001)
    const readOp = op('read', 'src/app/Index.php', 1_700_000_000_002)
    const view = renderLens([readOp, secondEdit, editOp])
    try {
      const head = fileHead(view.container, 'src/app/Index.php')!
      const kinds = [...head.querySelectorAll<HTMLElement>('[data-tone]')]
        .map(badge => badge.getAttribute('data-tone'))
      expect(kinds).toEqual(['edit', 'read'])
      // The count pill still reports the whole group (3 ops).
      expect(head.querySelector('[data-op-count="3"]')).not.toBeNull()
    } finally {
      view.unmount()
    }
  })

  it('previews the clicked op row with the file’s own path', () => {
    const first = op('edit', 'src/a.ts', 1_700_000_000_000)
    const second = op('write', 'src/a.ts', 1_700_000_000_001)
    const view = renderLens([second, first])
    try {
      const head = fileHead(view.container, 'src/a.ts')!
      click(head)
      const rows = [...view.container.querySelectorAll<HTMLButtonElement>('button[data-op-kind]')]
      expect(rows.map(row => row.getAttribute('data-op-kind'))).toEqual(['write', 'edit'])
      expect(rows[1]!.getAttribute('data-op-error')).toBeNull()

      click(rows[1]!)
      expect(view.onPreview).toHaveBeenCalledTimes(1)
      expect(view.onPreview).toHaveBeenCalledWith('src/a.ts', expect.objectContaining({ callId: first.callId }))
    } finally {
      view.unmount()
    }
  })

  it('re-opens the collapsed chain above a previewed op, and the op’s own folded file', () => {
    const deep = op('edit', 'a/b/c/deep.ts')
    const ops = [op('write', 'a/other.ts'), deep]
    const view = renderLens(ops)
    try {
      // Collapse BOTH ancestor rows of the folded file ('a' keeps its own row
      // because of other.ts; the chain below it is 'a/b/c') — the inner row
      // first, since folding 'a' unmounts it.
      const head = fileHead(view.container, 'a/b/c/deep.ts')!
      const chainRow = dirRow(view.container, 'a/b/c')!
      click(chainRow)
      click(dirRow(view.container, 'a')!)
      expect(head.getAttribute('aria-expanded')).toBe('false')
      expect(dirRow(view.container, 'a')!.getAttribute('aria-expanded')).toBe('false')
      // The chain row itself is unmounted with 'a'; its detached node keeps
      // the folded state this assertion reads back.
      expect(chainRow.getAttribute('aria-expanded')).toBe('false')

      // The selection lands inside the folded file: the group AND every
      // directory above it come back on their own — keyed by the tree's
      // compressed chain path, which ancestorDirs() names verbatim.
      view.rerender(createElement(SessionLens, { ops, loadError: false, onPreview: () => {}, selectedCallId: deep.callId }))
      expect(dirRow(view.container, 'a')!.getAttribute('aria-expanded')).toBe('true')
      expect(dirRow(view.container, 'a/b/c')!.getAttribute('aria-expanded')).toBe('true')
      expect(fileHead(view.container, 'a/b/c/deep.ts')!.getAttribute('aria-expanded')).toBe('true')
      expect(view.container.querySelector('button[data-op-kind="edit"]')).not.toBeNull()
    } finally {
      view.unmount()
    }
  })

  it('removes a branch emptied by a kind filter whole, and restores it on the way back', () => {
    const ops = [op('write', 'src/a.ts'), op('read', 'docs/guide.md')]
    const view = renderLens(ops)
    try {
      expect(dirRow(view.container, 'src')).not.toBeNull()
      expect(dirRow(view.container, 'docs')).not.toBeNull()

      // Reads only: the write-only branch disappears ENTIRELY — no empty
      // directory shell stays behind.
      click(chip(view.container, t('changesRead'))!)
      expect(dirRow(view.container, 'src')).toBeNull()
      expect(fileHead(view.container, 'src/a.ts')).toBeNull()
      expect(dirRow(view.container, 'docs')).not.toBeNull()
      expect(fileHead(view.container, 'docs/guide.md')).not.toBeNull()

      // Writes only: the mirror image.
      click(chip(view.container, t('changesWrite'))!)
      expect(dirRow(view.container, 'docs')).toBeNull()
      expect(dirRow(view.container, 'src')).not.toBeNull()

      // Back to all: both branches return.
      click(chip(view.container, t('changesFilterAll'))!)
      expect(dirRow(view.container, 'src')).not.toBeNull()
      expect(dirRow(view.container, 'docs')).not.toBeNull()
    } finally {
      view.unmount()
    }
  })

  it('admits write AND edit ops under the merged 写入+编辑 chip while reads drop out', () => {
    const ops = [op('write', 'src/a.ts'), op('edit', 'src/b.ts'), op('read', 'docs/guide.md')]
    const view = renderLens(ops)
    try {
      // The merged chip counts write+edit together (1 + 1): reads stay outside.
      const mutate = chip(view.container, t('changesFilterMutate'))!
      expect(/写入\+编辑\s*2|Write\+Edit\s*2/.test(mutate.textContent ?? '')).toBe(true)

      click(mutate)
      // The read-only branch disappears ENTIRELY; both mutation kinds remain.
      expect(dirRow(view.container, 'docs')).toBeNull()
      expect(fileHead(view.container, 'docs/guide.md')).toBeNull()
      expect(dirRow(view.container, 'src')).not.toBeNull()
      expect(fileHead(view.container, 'src/a.ts')).not.toBeNull()
      expect(fileHead(view.container, 'src/b.ts')).not.toBeNull()

      // Disclosing both surviving histories shows write+edit rows, no read.
      click(fileHead(view.container, 'src/a.ts')!)
      click(fileHead(view.container, 'src/b.ts')!)
      const kinds = [...view.container.querySelectorAll<HTMLButtonElement>('button[data-op-kind]')]
        .map(row => row.getAttribute('data-op-kind'))
      expect(kinds).toEqual(['write', 'edit'])

      // Back to all: the read row returns.
      click(chip(view.container, t('changesFilterAll'))!)
      expect(dirRow(view.container, 'docs')).not.toBeNull()
      expect(fileHead(view.container, 'docs/guide.md')).not.toBeNull()
    } finally {
      view.unmount()
    }
  })

  it('folds every directory row AND every disclosed file history from the fold handle, then reopens the rows', () => {
    const lensRef = createRef<LensControl>()
    const view = renderLens(
      [op('write', 'src/a.ts'), op('read', 'docs/guide.md')],
      null,
      lensRef,
    )
    try {
      // Disclose one file history first, so collapse-all has something to
      // fold beyond the directory rows.
      click(fileHead(view.container, 'src/a.ts')!)
      expect(view.container.querySelector('button[data-op-kind]')).not.toBeNull()

      // 全部收起: every directory row folds (the compressed chain
      // contributes its own row path) and every disclosed history folds too.
      act(() => { lensRef.current!.collapseAll() })
      expect(dirRow(view.container, 'src')!.getAttribute('aria-expanded')).toBe('false')
      expect(dirRow(view.container, 'docs')!.getAttribute('aria-expanded')).toBe('false')
      expect(fileHead(view.container, 'src/a.ts')).toBeNull()
      expect(view.container.querySelector('button[data-op-kind]')).toBeNull()

      // 全部展开: every directory row is back; the op histories stay folded
      // (that axis opens by its own header, never by the row sweep).
      act(() => { lensRef.current!.expandAll() })
      expect(dirRow(view.container, 'src')!.getAttribute('aria-expanded')).toBe('true')
      expect(dirRow(view.container, 'docs')!.getAttribute('aria-expanded')).toBe('true')
      expect(fileHead(view.container, 'src/a.ts')!.getAttribute('aria-expanded')).toBe('false')
    } finally {
      view.unmount()
    }
  })
})

/**
 * The scope selector layer (plan 2026-12-09 §2.4), rendered directly: the
 * scope presets filter the ops by their `src` stamp (absent = the lens'
 * own session), an invalid persisted value rides 'all', and the popup's
 * session tree pins one session (`sid:`) or aggregates the feed-outside
 * sources — the synthetic 'unknown' scope persisting as its nearest preset
 * ('descendants'). The tab-level round trip (meta persistence, patchMeta)
 * lives in changes-tab.spec.tsx; this spec pins the lens' own behavior.
 */
describe('SessionLens scope selector', () => {
  /** One settled op with an optional source stamp. */
  function opSrc(kind: FileOpKind, path: string, src?: string): FileOp {
    return src === undefined ? op(kind, path) : { ...op(kind, path), src }
  }

  /** Two-level tree: the root plus two children, the first running. */
  const TREE: SessionTreeNode = {
    id: 'root-session',
    title: '主会话',
    running: false,
    children: [
      { id: 'child-a', title: '子会话A', running: true, children: [] },
      { id: 'child-b', title: '子会话B', running: false, children: [] },
    ],
  }

  /** One op per source: root (unstamped), child-a (stamped), child-b, ghost. */
  const OPS = [
    opSrc('write', 'src/root.ts'),
    opSrc('edit', 'src/a.ts', 'child-a'),
    opSrc('write', 'src/b.ts', 'child-b'),
    opSrc('read', 'src/ghost.ts', 'ghost'),
  ]

  /** Render the lens with the scope fixtures and the change spy. */
  function renderScopeLens(ops: readonly FileOp[], extra: {
    sessionTree?: SessionTreeNode | null
    initialScope?: unknown
  } = {}): RenderedRoot & { onScopeChange: ReturnType<typeof vi.fn> } {
    const onScopeChange = vi.fn()
    const view = renderRoot(createElement(SessionLens, {
      ops,
      loadError: false,
      onPreview: () => {},
      selectedCallId: null,
      sessionId: 'root-session',
      sessionTree: extra.sessionTree ?? null,
      initialScope: extra.initialScope,
      onScopeChange,
    }))
    return { ...view, onScopeChange }
  }

  const openScope = (container: HTMLElement): void => {
    const button = container.querySelector<HTMLElement>('[data-scope-button]')
    expect(button, 'the collapsed scope button').not.toBeNull()
    act(() => { button!.click() })
  }

  it('filters the ops per preset, absent src counting as the lens\' own session', () => {
    // Root: only the unstamped op; the stamped children drop out.
    const rootView = renderScopeLens(OPS, { sessionTree: TREE, initialScope: 'root' })
    try {
      expect(fileHead(rootView.container, 'src/root.ts')).not.toBeNull()
      expect(fileHead(rootView.container, 'src/a.ts')).toBeNull()
      expect(fileHead(rootView.container, 'src/b.ts')).toBeNull()
      expect(fileHead(rootView.container, 'src/ghost.ts')).toBeNull()
      expect(rootView.container.querySelector('[data-scope-button]')?.getAttribute('data-scope-current')).toBe('root')
    } finally {
      rootView.unmount()
    }

    // Descendants: every stamped op — the feed-outside ghost included.
    const descendantsView = renderScopeLens(OPS, { sessionTree: TREE, initialScope: 'descendants' })
    try {
      expect(fileHead(descendantsView.container, 'src/root.ts')).toBeNull()
      expect(fileHead(descendantsView.container, 'src/a.ts')).not.toBeNull()
      expect(fileHead(descendantsView.container, 'src/b.ts')).not.toBeNull()
      expect(fileHead(descendantsView.container, 'src/ghost.ts')).not.toBeNull()
    } finally {
      descendantsView.unmount()
    }
  })

  it('rides \'all\' for an invalid persisted scope (the fallback contract)', () => {
    const view = renderScopeLens(OPS, { sessionTree: TREE, initialScope: 'garbage' })
    try {
      expect(scopeOf('garbage')).toBe('all')
      for (const path of ['src/root.ts', 'src/a.ts', 'src/b.ts', 'src/ghost.ts']) {
        expect(fileHead(view.container, path)).not.toBeNull()
      }
      expect(view.container.querySelector('[data-scope-button]')?.getAttribute('data-scope-current')).toBe('all')
    } finally {
      view.unmount()
    }
  })

  it('pins one session from the popup tree and reports the sid: scope', () => {
    const view = renderScopeLens(OPS, { sessionTree: TREE })
    try {
      openScope(view.container)
      // The tree lists the root and BOTH children as their own rows, the
      // running child with its dot.
      for (const id of ['root-session', 'child-a', 'child-b']) {
        expect(view.container.querySelector(`[data-scope-node="${id}"]`)).not.toBeNull()
      }
      expect(view.container.querySelector('[data-scope-node="child-a"] [data-running="true"]')).not.toBeNull()
      // The root row carries the main badge.
      expect(view.container.querySelector('[data-scope-node="root-session"]')?.textContent)
        .toContain(t('changesScopeMainBadge'))

      // Pinning child-a filters to its op and reports the sid: scope.
      act(() => { view.container.querySelector<HTMLElement>('[data-scope-node="child-a"]')!.click() })
      expect(view.onScopeChange).toHaveBeenCalledWith('sid:child-a')
      expect(view.container.querySelector('[data-scope-popup]')).toBeNull()
      expect(fileHead(view.container, 'src/a.ts')).not.toBeNull()
      expect(fileHead(view.container, 'src/root.ts')).toBeNull()
    } finally {
      view.unmount()
    }
  })

  it('aggregates the feed-outside sources into one row persisting as descendants', () => {
    const view = renderScopeLens(OPS, { sessionTree: TREE })
    try {
      openScope(view.container)
      const unknownRow = view.container.querySelector<HTMLElement>('[data-scope-unknown]')
      expect(unknownRow, 'the unknown aggregate row').not.toBeNull()
      expect(unknownRow!.textContent).toContain(t('changesScopeUnknown'))
      expect(unknownRow!.textContent).toContain('1')

      // The synthetic scope keeps only the ghost's op; it persists as the
      // nearest preset ('descendants' — unknown sources ARE descendants).
      act(() => { unknownRow!.click() })
      expect(view.onScopeChange).toHaveBeenCalledWith('descendants')
      expect(fileHead(view.container, 'src/ghost.ts')).not.toBeNull()
      expect(fileHead(view.container, 'src/root.ts')).toBeNull()
    } finally {
      view.unmount()
    }
  })

  it('counts the kind chips over the already-scoped ops', () => {
    const view = renderScopeLens(OPS, { sessionTree: TREE, initialScope: 'root' })
    try {
      // Root scope holds exactly one op (the unstamped write) — the merged
      // mutate chip counts 1, not the window's whole 2 mutations.
      const mutate = chip(view.container, t('changesFilterMutate'))!
      expect(mutate.textContent).toMatch(/1/)
      expect(view.container.querySelector('[data-scope-button]')?.textContent).toMatch(/1/)
    } finally {
      view.unmount()
    }
  })
})
