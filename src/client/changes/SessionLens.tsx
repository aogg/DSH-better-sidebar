/**
 * The session lens of the changes tab: agent truth — every file the model
 * read, wrote, or edited in the session TREE, folded into a DIRECTORY tree
 * (the Git lens's shape, see {@link buildSessionTree}: single-child chains
 * compressed, directories before files), with two orthogonal filters:
 *
 * - the SCOPE (this file's selector above the kind chips): the merged
 *   subtree window stamps every op with its source session (`FileOp.src` —
 *   absent = the tab's own session), and the scope keeps a subset of those
 *   sources — the whole tree ('all', the default and today's behavior), the
 *   session itself ('root'), its descendants ('descendants'), one pinned
 *   session (`sid:${id}`, chosen from the session-tree popup), or the
 *   synthetic feed-outside bucket ('unknown', never persisted). The kind
 *   chips count and filter the ALREADY scoped ops.
 * - the per-kind chips ('all', the merged WRITE+EDIT 'mutate' bucket, or one
 *   concrete kind), exactly as before.
 *
 * The scope button (`范围：<当前范围名> · <该范围操作数>`) opens one popup:
 * three preset rows with their op counts, then the session tree the tab
 * derives from the sessions-list feed — EVERY session (root and each
 * descendant) on its own row carrying the node info strip (title with hover
 * tooltip, running dot, per-kind op distribution, latest-activity relative
 * time), the root row badged 「主会话」, a trailing 「其他未入列会话 · N」
 * aggregate row when ops name sources the feed does not list, and rows
 * highlighting to mirror whichever preset currently covers them. Picking a
 * row or preset closes the popup; Esc and outside clicks close it too; the
 * auto-collapse of deep levels (trees above 30 nodes) never persists — a
 * reopened popup starts from the default expansion again.
 *
 * When a wide scope (all / descendants / unknown) leaves one file touched by
 * MORE THAN ONE session, the file's folded header and each op row carry a
 * short source badge (the session title, truncated); single-session scopes
 * stay badge-free. A directory row (chevron + folder artwork + label + file
 * count) discloses its subtree and starts EXPANDED: folding is tracked as
 * the set of COLLAPSED directories, so a directory that first appears in a
 * later poll is born open. Each file's op history is FOLDED by default: the
 * header discloses it (chevron + `aria-expanded`; the file's own name on the
 * row, the full path in the title), and the folded header carries the
 * summary — one kind badge per kind the group contains (deduplicated in the
 * fixed edit→write→read order), how many ops the file has and how fresh the
 * newest one is. A preview selection inside a folded group auto-expands the
 * group AND every directory above it, so an op clicked elsewhere (or
 * restored from the pane) is always visible. Clicking an op previews it in
 * the tab's shared bottom pane (see {@link DiffPane}): writes and edits as
 * line diffs, reads as a line-numbered content view, failures as their real
 * error text. The ops arrive pre-folded from the tab (which owns the event
 * poll); this component is purely presentational.
 */
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from 'react'
import { IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { relativeTime, t } from '../locales.ts'
import { builtinFileIcon, builtinFolderIcon } from '../file-icons.tsx'
import { formatBytes } from '../diff/rows.ts'
import { Chip, Notice, StatusBadge } from '../ui/index.ts'
import { groupByFile, type FileOp, type FileOpKind } from './ops.ts'
import { ancestorDirs, buildSessionTree, dirPathsOf, foldedKindsOf, type SessionDir, type SessionFile } from './session-tree.ts'
import type { SessionTreeNode } from '../subagent-lineage.ts'
import type { LensControl } from './lens-control.ts'
import css from './changes.module.css'

/** The op-kind filter chips: 'all', the merged 'mutate' bucket (write+edit in
 *  one pass — one chip counting and admitting both), or one concrete kind. */
type OpFilter = 'all' | 'mutate' | FileOpKind

const KIND_LABEL = { read: 'changesRead', write: 'changesWrite', edit: 'changesEdit' } as const

/**
 * The scope values the scope selector PERSISTS (the tab meta's contract):
 * the whole tree ('all'), the tab's own session ('root'), everything below
 * it ('descendants'), or one pinned session (`sid:${id}`).
 */
export type SessionScope = 'root' | 'descendants' | 'all' | `sid:${string}`

/**
 * The lens' live scope: the persisted union plus the synthetic 'unknown'
 * bucket (ops whose `src` names a session the feed does not list). The
 * synthetic value never persists — the tab stores it as 'descendants', its
 * nearest preset (unknown sources ARE part of the descendants scope).
 */
type LensScope = SessionScope | 'unknown'

/** The pseudo id of the 「其他未入列会话」 aggregate row (a real session id
 *  can never contain a NUL byte, so this key cannot collide). */
const UNKNOWN_ROW_ID = '\u0000unknown'

/** Session-tree nodes above this total auto-collapse their second level and
 *  below when the popup opens (the fold itself never persists). */
const SCOPE_AUTO_COLLAPSE = 30

/** The persisted session-title cap of a source badge / pinned-scope button
 *  label (the full title rides the hover tooltip). */
const SHORT_TITLE_MAX = 10

/**
 * Normalize an unvalidated scope value (a persisted meta field or any
 * external input) into the union: anything that is not a preset or a
 * non-empty `sid:` value rides 'all' — today's behavior.
 */
export function scopeOf(value: unknown): SessionScope {
  if (value === 'root' || value === 'descendants' || value === 'all') return value
  if (typeof value === 'string' && value.startsWith('sid:') && value.length > 'sid:'.length) return value as SessionScope
  return 'all'
}

/** Truncate a session title for the tight badge / button label slots. */
function shortTitle(title: string): string {
  return title.length > SHORT_TITLE_MAX ? `${title.slice(0, SHORT_TITLE_MAX)}…` : title
}

/** Depth-first total node count of one session tree (0 without a tree). */
function countTreeNodes(node: SessionTreeNode | null): number {
  if (node === null) return 0
  return 1 + node.children.reduce((sum, child) => sum + countTreeNodes(child), 0)
}

/** Every tree id that carries children — the ids a fully expanded popup
 *  holds open. */
function expandedIdsOf(node: SessionTreeNode | null, into: Set<string>): void {
  if (node === null) return
  if (node.children.length > 0) into.add(node.id)
  for (const child of node.children) expandedIdsOf(child, into)
}

/** The tree node with `id` (the root included), or null. */
function findTreeNode(node: SessionTreeNode | null, id: string): SessionTreeNode | null {
  if (node === null) return null
  if (node.id === id) return node
  for (const child of node.children) {
    const hit = findTreeNode(child, id)
    if (hit !== null) return hit
  }
  return null
}

/**
 * Whether one op (its source stamp + the tab's session id + the feed-listed
 * tree ids) passes the scope: an absent stamp IS the tab's own session, so
 * the single-log path and old hosts answer exactly the 'root' preset.
 */
function scopePasses(scope: LensScope, src: string | undefined, sessionId: string, knownIds: ReadonlySet<string>): boolean {
  const effective = src ?? sessionId
  if (scope === 'all') return true
  if (scope === 'root') return effective === sessionId
  if (scope === 'descendants') return effective !== sessionId
  if (scope === 'unknown') return src !== undefined && src !== sessionId && !knownIds.has(src)
  return effective === scope.slice('sid:'.length)
}

/** Per-source op stats behind the popup's node info strips and preset counts. */
interface ScopeSrcStats {
  total: number
  counts: Record<FileOpKind, number>
  /** The newest op's epoch ms under this source (0 = none). */
  lastTime: number
}

export interface SessionLensProps {
  /** The folded file operations, newest first (the tab's poll owns them). */
  ops: readonly FileOp[]
  /** Every poll failed and nothing loaded: an inline notice, not an empty
   *  state that would read as "no operations". */
  loadError: boolean
  /** Preview one op in the shared bottom pane. */
  onPreview: (path: string, op: FileOp) => void
  /** The op currently previewed (row highlight); null when the pane is closed. */
  selectedCallId: string | null
  /** The tab's own session id — the subtree root the ops window folds and
   *  the scope's 'root' preset. Ops without a source stamp belong to it. */
  sessionId?: string
  /** The session tree (feed-derived) the scope popup renders; null when the
   *  feed has no row for the session yet (the popup then shows presets and
   *  the unknown aggregate only). */
  sessionTree?: SessionTreeNode | null
  /** The persisted scope the tab restored (raw meta value — unvalidated
   *  input normalized through {@link scopeOf}; absent = 'all'). */
  initialScope?: unknown
  /** Persist a scope change (the tab's patchMeta). The synthetic 'unknown'
   *  scope arrives here as 'descendants' — its nearest persisted preset. */
  onScopeChange?: (scope: SessionScope) => void
}

/**
 * The session lens: presentational, plus the fold handle the tab header's
 * 「全部展开」/「全部收起」 drives — expand clears the collapsed set (every
 * directory row opens, exactly the born state), collapse fills it with every
 * directory row the tree carries AND folds every disclosed file history, so
 * nothing stays open (a compression chain contributes its own row path via
 * {@link dirPathsOf}, never the swallowed intermediates that have no row).
 */
export const SessionLens = forwardRef<LensControl, SessionLensProps>(function SessionLens(
  { ops, loadError, onPreview, selectedCallId, sessionId = '', sessionTree = null, initialScope, onScopeChange },
  ref,
) {
  const [filter, setFilter] = useState<OpFilter>('all')
  /** The live scope (see {@link LensScope}); defaults to the persisted one. */
  const [scope, setScope] = useState<LensScope>(() => scopeOf(initialScope))
  const [scopeOpen, setScopeOpen] = useState(false)
  /** The files whose op history is EXPANDED (default: none — every group
   *  folds to its header summary). */
  const [expandedFiles, setExpandedFiles] = useState<ReadonlySet<string>>(() => new Set())
  /** The directories the user FOLDED (default: none — the tree starts fully
   *  expanded). An absence-set rather than an open-set on purpose: a
   *  directory that first appears in a later poll tick is not in it, so new
   *  work arrives expanded without anyone seeding the state. */
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set())
  /** The scope button + popup wrapper: outside-pointerdown closers measure
   *  against this box (a press on the button itself must not close). */
  const scopeBoxRef = useRef<HTMLDivElement | null>(null)

  // ── 范围过滤：先按 src 剪 ops，类型 chips 再叠加 ── 校验参数→准备数据→核心逻辑 ──
  // The feed-listed tree ids (an op source outside them is the 'unknown'
  // aggregate; the session itself counts as known even without a feed row).
  const knownIds = useMemo(() => {
    const ids = new Set<string>(sessionId === '' ? [] : [sessionId])
    const walk = (node: SessionTreeNode | null): void => {
      if (node === null) return
      ids.add(node.id)
      for (const child of node.children) walk(child)
    }
    walk(sessionTree)
    return ids
  }, [sessionTree, sessionId])
  const unknownSrcs = useMemo(() => {
    const ids = new Set<string>()
    for (const op of ops) {
      if (op.src !== undefined && !knownIds.has(op.src)) ids.add(op.src)
    }
    return ids
  }, [ops, knownIds])
  const scopedOps = useMemo(
    () => ops.filter(op => scopePasses(scope, op.src, sessionId, knownIds)),
    [ops, scope, sessionId, knownIds],
  )
  // Per-source stats over the WHOLE window (the popup's node strips and the
  // preset counts must not move with the scope they define).
  const statsBySrc = useMemo(() => {
    const map = new Map<string, ScopeSrcStats>()
    for (const op of ops) {
      const key = op.src ?? sessionId
      const entry = map.get(key) ?? { total: 0, counts: { read: 0, write: 0, edit: 0 }, lastTime: 0 }
      entry.total += 1
      entry.counts[op.kind] += 1
      if (op.time > entry.lastTime) entry.lastTime = op.time
      map.set(key, entry)
    }
    return map
  }, [ops, sessionId])
  const unknownStats = useMemo(() => {
    const totals: ScopeSrcStats = { total: 0, counts: { read: 0, write: 0, edit: 0 }, lastTime: 0 }
    for (const id of unknownSrcs) {
      const entry = statsBySrc.get(id)
      if (entry === undefined) continue
      totals.total += entry.total
      totals.counts.read += entry.counts.read
      totals.counts.write += entry.counts.write
      totals.counts.edit += entry.counts.edit
      if (entry.lastTime > totals.lastTime) totals.lastTime = entry.lastTime
    }
    return totals
  }, [unknownSrcs, statsBySrc])
  const allCount = ops.length
  const rootCount = statsBySrc.get(sessionId)?.total ?? 0
  const descendantsCount = allCount - rootCount

  // ── 核心逻辑：应用范围（选预设/树行；合成 unknown 以 descendants 落盘）──
  const chooseScope = (next: LensScope): void => {
    setScope(next)
    onScopeChange?.(next === 'unknown' ? 'descendants' : next)
    setScopeOpen(false)
  }

  // The popup's tree expansion set. Full expansion by default; a tree above
  // {@link SCOPE_AUTO_COLLAPSE} nodes opens its second level collapsed — and
  // since the popup mounts only while open, every reopen restarts here (the
  // fold never persists).
  const [scopeExpanded, setScopeExpanded] = useState<ReadonlySet<string>>(() => {
    const ids = new Set<string>()
    if (sessionTree !== null && countTreeNodes(sessionTree) > SCOPE_AUTO_COLLAPSE) {
      ids.add(sessionTree.id)
    } else {
      expandedIdsOf(sessionTree, ids)
    }
    return ids
  })
  const toggleTreeExpanded = (id: string): void => {
    setScopeExpanded((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // Esc 与弹层外按下关闭（打开期间挂监听，关闭即拆）。
  useEffect(() => {
    if (!scopeOpen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setScopeOpen(false)
    }
    const onPointerDown = (event: PointerEvent): void => {
      const box = scopeBoxRef.current
      if (box !== null && event.target instanceof Node && !box.contains(event.target)) setScopeOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [scopeOpen])

  /** The scope button's current-range name (short words when collapsed). */
  const scopeName = useMemo(() => {
    if (scope === 'all') return t('changesScopeAll')
    if (scope === 'root') return t('changesScopeRoot')
    if (scope === 'descendants') return t('changesScopeDescendants')
    if (scope === 'unknown') return t('changesScopeUnknown')
    const node = findTreeNode(sessionTree, scope.slice('sid:'.length))
    return shortTitle(node?.title ?? t('changesScopeOnlyOne'))
    // t() answers per the live locale; the tree title follows the feed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, sessionTree, relativeTime])

  const filteredOps = useMemo(
    () => (filter === 'all'
      ? scopedOps
      : filter === 'mutate'
        ? scopedOps.filter(op => op.kind === 'write' || op.kind === 'edit')
        : scopedOps.filter(op => op.kind === filter)),
    [scopedOps, filter],
  )
  const groups = useMemo(() => groupByFile(filteredOps), [filteredOps])
  // One fold per filter change: the tree only ever contains directories that
  // still hold a file, so a narrowed filter removes emptied branches whole.
  const tree = useMemo(() => buildSessionTree(groups), [groups])
  const counts = useMemo(() => {
    const map = new Map<FileOpKind, number>([['read', 0], ['write', 0], ['edit', 0]])
    for (const op of scopedOps) map.set(op.kind, (map.get(op.kind) ?? 0) + 1)
    return map
  }, [scopedOps])

  // ── 来源徽标：宽范围 + 该文件来源多于一个会话时显示 ──
  const mixedSrcsVisible = scope === 'all' || scope === 'descendants' || scope === 'unknown'
  /** The label of one source's badge: the tree title, the main-session copy
   *  when the feed has no row yet, the unknown copy for feed-outside ids. */
  const labelOfSrc = (src: string): string => {
    if (src === sessionId) {
      return sessionTree !== null && sessionTree.id === sessionId ? sessionTree.title : t('changesScopeRoot')
    }
    return findTreeNode(sessionTree, src)?.title ?? t('changesScopeUnknown')
  }
  /** One short source badge (hover title carries the full label). The key
   *  rides the element itself: the folded header maps one badge per source. */
  const renderSrcBadge = (src: string): ReactNode => {
    const label = labelOfSrc(src)
    return (
      <span key={src} className={css.scopeSrcBadge} title={label} data-src-badge={src}>
        {shortTitle(label)}
      </span>
    )
  }
  /** A file group's distinct sources in newest-first order. */
  const srcsOf = (fileOps: readonly FileOp[]): string[] => {
    const seen: string[] = []
    for (const op of fileOps) {
      const src = op.src ?? sessionId
      if (!seen.includes(src)) seen.push(src)
    }
    return seen
  }

  // Sizing a row's content constructs a Blob (a UTF-8 encode of the whole
  // edit) — that was per row PER RENDER, re-encoding every field on every
  // poll tick. ops keeps its identity between unchanged polls (see the
  // tab's opsRef), so one pass per changed fold covers every render.
  const opSizes = useMemo(() => {
    const sizes = new Map<string, string>()
    for (const op of ops) {
      if (op.kind !== 'read' && !op.isError) {
        sizes.set(op.callId, formatBytes(new Blob([op.edit?.newString ?? op.content ?? '']).size))
      }
    }
    return sizes
  }, [ops])

  // A preview selection must never hide behind a fold: expand the group
  // holding it AND every directory above it (once — the guard keeps this
  // effect loop-free: a pass that has nothing to open sets nothing).
  useEffect(() => {
    if (selectedCallId === null) return
    for (const [path, fileOps] of groups) {
      if (!fileOps.some(op => op.callId === selectedCallId)) continue
      if (!expandedFiles.has(path)) setExpandedFiles(current => new Set(current).add(path))
      const shut = ancestorDirs(path).filter(dir => collapsedDirs.has(dir))
      if (shut.length > 0) {
        setCollapsedDirs((current) => {
          const next = new Set(current)
          for (const dir of shut) next.delete(dir)
          return next
        })
      }
      return
    }
  }, [selectedCallId, groups, expandedFiles, collapsedDirs])

  const toggleFile = (path: string): void => {
    setExpandedFiles((current) => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  /** Fold or unfold one directory row (keyed by the tree's own dir path). */
  const toggleDir = (dirPath: string): void => {
    setCollapsedDirs((current) => {
      const next = new Set(current)
      if (next.has(dirPath)) next.delete(dirPath)
      else next.add(dirPath)
      return next
    })
  }

  // The tab header's 全部展开/全部收起: recreated per render, so the handle
  // always closes over the CURRENT tree (collapse-all needs its directory
  // rows, real row paths included).
  useImperativeHandle(ref, (): LensControl => ({
    expandAll: (): void => {
      setCollapsedDirs(new Set())
    },
    collapseAll: (): void => {
      setCollapsedDirs(new Set(dirPathsOf(tree)))
      setExpandedFiles(new Set())
    },
  }))

  /** One file row: the disclosure chevron + the file's artwork + its own NAME
   *  (the full path rides the title) + — only while folded — the summary rung
   *  (one kind badge per kind the group actually contains, deduplicated in the
   *  fixed edit→write→read order — the newest op alone once hid edits behind a
   *  later read's 读取 badge — plus, on a mixed-source file under a wide
   *  scope, one short source badge per involved session, the newest op's
   *  relative time and the op count). Disclosing reveals the op history rows
   *  below, each carrying its own source badge on such a file. */
  const renderFile = (node: SessionFile): ReactNode => {
    const open = expandedFiles.has(node.path)
    const newest = node.ops[0]
    const fileSrcs = mixedSrcsVisible ? srcsOf(node.ops) : []
    const mixedSource = fileSrcs.length > 1
    const opsId = `changes-file-ops-${encodeURIComponent(node.path)}`
    return (
      <div key={node.path} className={css.fileGroup} data-file-group={node.path}>
        <button
          type="button"
          className={css.filePathButton}
          data-file-head={node.path}
          aria-expanded={open}
          aria-controls={opsId}
          title={node.path}
          onClick={() => { toggleFile(node.path) }}
        >
          <span className={css.chevron} data-open={open ? 'true' : undefined} aria-hidden="true">
            <IconChevronRightOutlineRegular size={12} />
          </span>
          <span className={css.rowIcon} aria-hidden="true">{builtinFileIcon(node.path, 14)}</span>
          <span className={css.filePathText}>{node.name}</span>
          {!open && newest !== undefined && (
            <span className={css.fileHeadSummary}>
              {mixedSource && fileSrcs.map(src => renderSrcBadge(src))}
              {foldedKindsOf(node.ops).map(kind => (
                <StatusBadge key={kind} tone={kind}>{t(KIND_LABEL[kind])}</StatusBadge>
              ))}
              <span className={css.opTime}>{relativeTime(new Date(newest.time).toISOString())}</span>
              <span className={css.countPill} data-op-count={node.ops.length}>{node.ops.length}</span>
            </span>
          )}
        </button>
        {open && (
          <div className={css.fileOps} id={opsId} data-file-ops={node.path}>
            {node.ops.map(op => (
              <button
                type="button"
                key={op.callId}
                className={css.opRow}
                data-op-kind={op.kind}
                data-op-error={op.isError ? 'true' : undefined}
                data-selected={selectedCallId === op.callId ? 'true' : undefined}
                onClick={() => { onPreview(node.path, op) }}
              >
                <StatusBadge tone={op.kind}>{t(KIND_LABEL[op.kind])}</StatusBadge>
                {mixedSource && renderSrcBadge(op.src ?? sessionId)}
                {op.running && <span className={css.opFlag}>{t('changesRunning')}</span>}
                {op.isError && <span className={css.opFlagError}>{t('changesError')}</span>}
                <span className={css.opMeta}>
                  {opSizes.get(op.callId) !== undefined && (
                    <span className={css.opSize}>
                      {opSizes.get(op.callId)}
                    </span>
                  )}
                  <span className={css.opTime}>{relativeTime(new Date(op.time).toISOString())}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    )
  }

  /** One directory row plus its subtree: the chevron + folder artwork + the
   *  label (a compressed chain reads as one 'src/client' line) + how many
   *  files changed beneath, then the children in the shared indented gutter
   *  (the Git lens tree's own classes, so the two lists read alike). */
  const renderDir = (node: SessionDir): ReactNode => {
    const open = !collapsedDirs.has(node.path)
    return (
      <div key={`dir:${node.path}`}>
        <div className={css.row}>
          <button
            type="button"
            className={css.dirRow}
            data-dir-group={node.path}
            aria-expanded={open}
            title={node.path}
            onClick={() => { toggleDir(node.path) }}
          >
            <span className={css.chevron} data-open={open ? 'true' : undefined} aria-hidden="true">
              <IconChevronRightOutlineRegular size={12} />
            </span>
            <span className={css.rowIcon} aria-hidden="true">{builtinFolderIcon(open, 14)}</span>
            <span className={css.dirName}>{node.name}</span>
            <span className={css.countPill} data-count={node.files}>{node.files}</span>
          </button>
        </div>
        {open && (
          <div className={css.treeChildren}>
            {node.children.map(child => (child.kind === 'dir' ? renderDir(child) : renderFile(child)))}
          </div>
        )}
      </div>
    )
  }

  // ── 范围弹层（条件渲染的内部组件：展开集合随关闭一并丢弃，重开回默认态）──

  /** The per-kind distribution spans of one source (zero kinds omitted). */
  const renderStats = (stats: ScopeSrcStats | undefined): ReactNode => {
    if (stats === undefined) return <span>{'—'}</span>
    const parts = (['edit', 'write', 'read'] as const).filter(kind => stats.counts[kind] > 0)
    if (parts.length === 0) return <span data-stat-zero="true">0</span>
    return (
      <>
        {parts.map(kind => (
          <span key={kind} data-stat-kind={kind} title={`${t(KIND_LABEL[kind])} ${stats.counts[kind]}`}>
            {t(KIND_LABEL[kind])} {stats.counts[kind]}
          </span>
        ))}
      </>
    )
  }

  /** The relative time of one source's newest op ('—' without any). */
  const timeOf = (stats: ScopeSrcStats | undefined): string => stats !== undefined && stats.lastTime > 0
    ? relativeTime(new Date(stats.lastTime).toISOString())
    : '—'

  /** Whether the popup's row of `id` mirrors the current selection. */
  const rowChecked = (id: string): boolean => {
    if (scope === 'all') return true
    if (scope === 'root') return id === sessionId
    if (scope === 'descendants') return id !== sessionId
    if (scope === 'unknown') return id === UNKNOWN_ROW_ID
    return id === scope.slice('sid:'.length)
  }

  /** One preset row (a radio over the three scope presets + its op count). */
  const renderPreset = (key: 'all' | 'root' | 'descendants', label: string, count: number): ReactNode => (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={scope === key}
      data-checked={scope === key ? 'true' : undefined}
      data-scope-preset={key}
      className={css.scopePreset}
      onClick={() => { chooseScope(key) }}
    >
      <span className={css.scopePresetLabel}>{label}</span>
      <span className={css.scopePresetCount}>{count}</span>
    </button>
  )

  /** One session row of the popup's tree: the fold toggle (only with
   *  children), the running dot, the title (hover shows the full name), the
   *  root's 「主会话」 badge, the per-kind op distribution and the latest
   *  activity. The row itself pins that one session (`sid:` scope). */
  const renderTreeNode = (node: SessionTreeNode): ReactNode => {
    const stats = statsBySrc.get(node.id)
    const checked = rowChecked(node.id)
    const hasChildren = node.children.length > 0
    const choose = (): void => { chooseScope(`sid:${node.id}` as SessionScope) }
    return (
      <div key={node.id}>
        <div
          role="menuitemradio"
          aria-checked={checked}
          data-checked={checked ? 'true' : undefined}
          data-scope-node={node.id}
          tabIndex={0}
          className={css.scopeNodeRow}
          title={node.title}
          onClick={choose}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose() }
          }}
        >
          {hasChildren && (
            <button
              type="button"
              className={css.scopeFold}
              aria-expanded={scopeExpanded.has(node.id)}
              aria-label={node.title}
              title={node.title}
              onClick={(event) => { event.stopPropagation(); toggleTreeExpanded(node.id) }}
            >
              <span className={css.chevron} data-open={scopeExpanded.has(node.id) ? 'true' : undefined} aria-hidden="true">
                <IconChevronRightOutlineRegular size={12} />
              </span>
            </button>
          )}
          <span className={css.scopeDot} data-running={node.running ? 'true' : undefined} aria-hidden="true" />
          <span className={css.scopeTitle}>{node.title}</span>
          {sessionTree !== null && node.id === sessionTree.id && (
            <span className={css.scopeMainBadge}>{t('changesScopeMainBadge')}</span>
          )}
          <span className={css.scopeStats}>{renderStats(stats)}</span>
          <span className={css.scopeTime} data-scope-time="true">{timeOf(stats)}</span>
        </div>
        {hasChildren && scopeExpanded.has(node.id) && (
          <div className={css.scopeTreeChildren} role="group">
            {node.children.map(child => renderTreeNode(child))}
          </div>
        )}
      </div>
    )
  }

  /** The popup itself: presets, the pinned-session caption, the tree and the
   *  unknown aggregate — one `menu` with radio items. */
  const scopePopup = scopeOpen && (
    <div className={css.scopePopup} role="menu" aria-label={t('changesScopeLabel')} data-scope-popup="true">
      {renderPreset('all', t('changesScopeAllLong'), allCount)}
      {renderPreset('root', t('changesScopeRoot'), rootCount)}
      {renderPreset('descendants', t('changesScopeDescendants'), descendantsCount)}
      {typeof scope === 'string' && scope.startsWith('sid:') && (
        <div className={css.scopeCurrent}>
          {t('changesScopeOnlyOne')}
          ：{shortTitle(findTreeNode(sessionTree, scope.slice('sid:'.length))?.title ?? scope.slice('sid:'.length))}
        </div>
      )}
      <div className={css.scopeDivider} role="separator" />
      <div className={css.scopeTree} role="group" aria-label={t('changesScopeLabel')}>
        {sessionTree !== null && renderTreeNode(sessionTree)}
        {unknownSrcs.size > 0 && (
          <div
            role="menuitemradio"
            aria-checked={rowChecked(UNKNOWN_ROW_ID)}
            data-checked={rowChecked(UNKNOWN_ROW_ID) ? 'true' : undefined}
            data-scope-node={UNKNOWN_ROW_ID}
            data-scope-unknown="true"
            tabIndex={0}
            className={css.scopeNodeRow}
            title={t('changesScopeUnknown')}
            onClick={() => { chooseScope('unknown') }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); chooseScope('unknown') }
            }}
          >
            <span className={css.scopeTitle}>{t('changesScopeUnknown')}</span>
            <span className={css.scopeStats}>{renderStats(unknownStats)}</span>
            <span className={css.scopePresetCount}>{unknownSrcs.size}</span>
            <span className={css.scopeTime} data-scope-time="true">{timeOf(unknownStats)}</span>
          </div>
        )}
      </div>
    </div>
  )

  return (
    <div className={css.session}>
      <div className={css.scopeRow} ref={scopeBoxRef}>
        <button
          type="button"
          className={css.scopeButton}
          aria-haspopup="menu"
          aria-expanded={scopeOpen}
          data-scope-button="true"
          data-scope-current={scope}
          onClick={() => { setScopeOpen(open => !open) }}
        >
          <span className={css.scopeButtonLabel}>{t('changesScopeLabel')}：{scopeName}</span>
          <span className={css.scopeButtonCount}>· {scopedOps.length}</span>
        </button>
        {scopePopup}
      </div>
      <div className={css.filterRow} role="group" aria-label={t('changesSessionLens')}>
        <Chip active={filter === 'all'} count={scopedOps.length} onClick={() => { setFilter('all') }}>
          {t('changesFilterAll')}
        </Chip>
        <Chip
          active={filter === 'mutate'}
          count={(counts.get('write') ?? 0) + (counts.get('edit') ?? 0)}
          onClick={() => { setFilter('mutate') }}
        >
          {t('changesFilterMutate')}
        </Chip>
        {(['write', 'edit', 'read'] as const).map(kind => (
          <Chip
            key={kind}
            active={filter === kind}
            count={counts.get(kind) ?? 0}
            onClick={() => { setFilter(kind) }}
          >
            {t(KIND_LABEL[kind])}
          </Chip>
        ))}
      </div>
      <div className={css.sessionList}>
        {loadError && <Notice kind="error" role="alert">{t('changesLoadError')}</Notice>}
        {!loadError && scope === 'descendants' && scopedOps.length === 0 && (
          <Notice kind="empty" tone="page">{t('changesScopeDescendantsEmpty')}</Notice>
        )}
        {!loadError && ops.length === 0 && scope !== 'descendants' && (
          <Notice kind="empty" tone="page">{t('changesSessionEmpty')}</Notice>
        )}
        {ops.length > 0 && filteredOps.length === 0 && !(scope === 'descendants' && scopedOps.length === 0) && (
          <Notice kind="empty" tone="page">{t('changesFilterEmpty')}</Notice>
        )}
        {tree.map(node => (node.kind === 'dir' ? renderDir(node) : renderFile(node)))}
      </div>
    </div>
  )
})
