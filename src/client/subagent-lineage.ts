/**
 * The shared subagent-lineage walks over the sessions list feed (structural
 * mirror world — no runtime imports). Every public walk here answers a
 * topology question by following the DURABLE subagent-origin chain upward
 * (child → parent → …); one private generator ({@link subagentOriginChain})
 * is the single implementation of that walk, seen-set guarded so cycles fail
 * soft (the walk just stops; nothing throws).
 *
 * `sessionTreeOf` folds that same walk into the nested session tree the
 * changes tab's scope popup renders — still pure over the feed snapshot.
 *
 * subagent-detect.ts and subagent-jobs.ts re-export these for their
 * established import sites — the auto-activation triggers and the Subagent
 * page both consume them through the original module paths.
 */
import type { SidebarSessionList, SidebarSessionSummary } from '../context-types.ts'
import { SIDE_LABEL_PREFIX } from '../sidechat-core.ts'

/**
 * Side Chat threads ride the subagent origin (main-list hiding + the RPC
 * ownership fence) but they are NOT subagent topology: they carry the
 * durable 'Side: ' label and live as sidebar tabs. Excluding them here
 * keeps the auto-open trigger and the Subagent page counts clean.
 */
export function isSideThreadSummary(summary: SidebarSessionSummary): boolean {
  return summary.origin === 'subagent' && summary.displayTitle.startsWith(SIDE_LABEL_PREFIX)
}

/**
 * Yield `start`'s uninterrupted subagent-origin chain upward: each summary
 * while it is a subagent with a known parent, then its parent row, and so
 * on. A revisited id ends the walk (cycles fail soft); the row that BREAKS
 * the chain — the first non-subagent ancestor, or a parent id with no row —
 * is deliberately NOT yielded: callers observe it through where the walk
 * stopped (the row after the last yielded one is `byId[last.parentId]`).
 */
function* subagentOriginChain(
  byId: SidebarSessionList['byId'],
  start: SidebarSessionSummary,
): Generator<SidebarSessionSummary> {
  const seen = new Set<string>()
  let current: SidebarSessionSummary | undefined = start
  while (current?.origin === 'subagent' && current.parentId !== undefined && !seen.has(current.id)) {
    seen.add(current.id)
    yield current
    current = byId[current.parentId]
  }
}

/**
 * The main agent of the current session's tree: walk the durable parent
 * chain upward until the first non-subagent session. The Subagent page shows
 * THIS root's full topology regardless of how deep the current selection is
 * (a session whose row is still hydrating, or a broken chain, degrades to
 * the session itself).
 */
export function rootAncestor(
  byId: SidebarSessionList['byId'],
  sessionId: string | undefined,
): string | undefined {
  if (sessionId === undefined) return undefined
  const start = byId[sessionId]
  // A hydrating (or unknown) row degrades to the session itself.
  if (start === undefined) return sessionId
  let last: SidebarSessionSummary | undefined
  for (const node of subagentOriginChain(byId, start)) last = node
  if (last === undefined) return start.id
  // The walk stopped one row past the last chain node: that parent row is
  // the root (still missing from the feed → the session itself). Every
  // yielded node carries a parent id (the generator's walk condition).
  return byId[last.parentId!]?.id ?? sessionId
}

/** Descendant totals of one session through an uninterrupted subagent-origin chain. */
export interface SubagentDescendantTotals {
  count: number
  runningCount: number
}

/**
 * Index every subagent descendant under each ancestor it reaches through an
 * uninterrupted subagent-origin chain (same semantics as the official
 * `indexSubagentDescendants`; cycles fail soft).
 */
export function countSubagentDescendants(
  byId: SidebarSessionList['byId'],
  sessionId: string,
): SubagentDescendantTotals {
  const totals: SubagentDescendantTotals = { count: 0, runningCount: 0 }
  for (const descendant of Object.values(byId)) {
    if (descendant.origin !== 'subagent' || isSideThreadSummary(descendant)) continue
    for (const node of subagentOriginChain(byId, descendant)) {
      if (node.parentId === sessionId) {
        totals.count += 1
        if (descendant.running === true) totals.runningCount += 1
        break
      }
    }
  }
  return totals
}

/**
 * Every session id of the topology tree rooted at `rootId` (the root plus
 * each session whose uninterrupted subagent-origin chain reaches it — same
 * lineage semantics as {@link countSubagentDescendants}; cycles fail soft).
 * Sessions outside the tree (orphans, other trees) are excluded, so the
 * jobs section never shows foreign work.
 */
export function treeSessionIds(
  byId: SidebarSessionList['byId'],
  rootId: string | undefined,
): Set<string> {
  const ids = new Set<string>()
  // A root with no row in the feed cannot be reached by walking: only real
  // rows anchor tree membership (a parent pointer naming a hydrating root
  // does not pull the orphaned branch into the tree).
  if (rootId === undefined || byId[rootId] === undefined) return ids
  for (const summary of Object.values(byId)) {
    // The root row itself belongs to its own tree even though it is not a
    // subagent (it is usually the main agent).
    if (summary.id === rootId) {
      ids.add(summary.id)
      continue
    }
    for (const node of subagentOriginChain(byId, summary)) {
      if (node.parentId === rootId) {
        ids.add(summary.id)
        break
      }
    }
  }
  return ids
}

/** One node of the nested session tree (the changes tab's scope popup renders it). */
export interface SessionTreeNode {
  id: string
  /** 会话显示标题（截断交给渲染层）。 */
  title: string
  running: boolean
  children: SessionTreeNode[]
}

/**
 * Whether `summary` belongs to the tree rooted at `rootId`: the root row
 * itself, or — the exact membership test {@link treeSessionIds} applies — a
 * session whose uninterrupted subagent-origin chain reaches a direct child of
 * `rootId`. Side Chat threads are excluded exactly like
 * {@link countSubagentDescendants} excludes them, and the seen-set inside
 * {@link subagentOriginChain} keeps cycles fail soft.
 */
function belongsToSessionTree(
  byId: SidebarSessionList['byId'],
  rootId: string,
  summary: SidebarSessionSummary,
): boolean {
  // The root row belongs to its own tree even though it is usually not a
  // subagent — treeSessionIds' own unconditional-root rule.
  if (summary.id === rootId) return true
  if (summary.origin !== 'subagent' || isSideThreadSummary(summary)) return false
  for (const node of subagentOriginChain(byId, summary)) {
    if (node.parentId === rootId) return true
  }
  return false
}

/**
 * The tree's children-order collation: the PINNED `'en'` base comparison (so
 * case and accent variants tie and the order cannot follow the runtime's
 * locale — the exact collation session-tree.ts pins its file rows with).
 * Collation-equal titles return 0 — the CALLER breaks every tie by session
 * id, which keeps the children order a total order over distinct ids
 * (same-titled siblings included) no matter how the feed listed the rows.
 */
function compareTitles(left: string, right: string): number {
  return left.localeCompare(right, 'en', { sensitivity: 'base' })
}

/**
 * The nested session tree rooted at `rootId`: the root row plus every session
 * whose uninterrupted subagent-origin chain reaches it — the SAME lineage
 * semantics as {@link treeSessionIds} (via the one shared chain walk), folded
 * into parent → children nodes a renderer can walk. Side Chat threads are
 * excluded like {@link countSubagentDescendants} excludes them; cycles fail
 * soft (the walk's seen-set just stops). Children are title-sorted under the
 * pinned collation with an id tiebreak, so the shape never depends on the
 * feed's own `Object.values` order. `undefined` when the root row is missing
 * from the feed — the same defensive contract as {@link treeSessionIds} (a
 * parent pointer naming a hydrating root does not pull the orphaned branch
 * into a tree).
 * @param byId - the sessions list feed snapshot.
 * @param rootId - the tree's root session id.
 * @returns the root node, or `undefined` without a root row.
 */
export function sessionTreeOf(
  byId: SidebarSessionList['byId'],
  rootId: string,
): SessionTreeNode | undefined {
  // 校验参数: only real feed rows anchor tree membership.
  if (byId[rootId] === undefined) return undefined
  // 准备数据: one membership pass over the feed (the chain walk runs inside),
  // then the direct parent → children edges among the members.
  const members = new Set<string>()
  for (const summary of Object.values(byId)) {
    if (belongsToSessionTree(byId, rootId, summary)) members.add(summary.id)
  }
  const childrenOf = new Map<string, string[]>()
  for (const id of members) {
    if (id === rootId) continue
    const parentId = byId[id]?.parentId
    // Unreachable by construction (a member's parent is always a member),
    // kept as a guard so a bad edge can never fabricate a node.
    if (parentId === undefined || !members.has(parentId)) continue
    childrenOf.set(parentId, [...(childrenOf.get(parentId) ?? []), id])
  }
  // 核心逻辑→返回: materialize nodes depth-first; each level's children are
  // title-sorted (id tiebreak) BEFORE the walk descends, so the result is
  // stable whatever order the feed listed the rows in.
  const nodeOf = (id: string): SessionTreeNode => {
    const row = byId[id]!
    const childIds = childrenOf.get(id) ?? []
    childIds.sort((left, right) => {
      const byTitle = compareTitles(byId[left]!.displayTitle, byId[right]!.displayTitle)
      if (byTitle !== 0) return byTitle
      return left < right ? -1 : 1
    })
    return { id, title: row.displayTitle, running: row.running === true, children: childIds.map(nodeOf) }
  }
  return nodeOf(rootId)
}
