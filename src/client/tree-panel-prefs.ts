/**
 * The file window's (TreePanel) per-session preferences: the row SORT and the
 * file-name SEARCH QUERY, persisted to localStorage under
 * `dsh-sidebar:tree-panel:v1` (the repo's `dsh-sidebar:*` key family) keyed by
 * session id, so a reopened tab (and a reload) comes back with the row order
 * the reader chose and the query they were narrowing.
 *
 * The sort is a stable preference (the header's sort menu is a deliberate,
 * rarely-touched choice); the query rides the same bucket because it is what
 * the panel was showing when the reader left — restoring it re-runs the
 * debounced search, which is the same thing typing it again would do.
 *
 * Shape mirrors sidechat-unread.ts: memory is the source of truth, storage is
 * hydrated once on the first access and written through on every change.
 * Storage failures (privacy mode, quota) and corrupt payloads degrade
 * silently to the in-memory copy — never a throw into a render path. The
 * per-session entries are capped ({@link TREE_PANEL_PREFS_MAX}) so abandoned
 * workspaces cannot grow the bucket forever.
 */

import { DEFAULT_FILE_TREE_SORT, type FileTreeSort } from './file-tree-sort.ts'

const STORAGE_KEY = 'dsh-sidebar:tree-panel:v1'

/** Stored per-session entries kept: the insertion-order tail is dropped. */
export const TREE_PANEL_PREFS_MAX = 40

/** One session's stored preference pair (both fields optional). */
export interface TreePanelPrefs {
  query?: string
  sort?: FileTreeSort
}

/** The empty snapshot: a stable reference so equality checks never loop. */
const EMPTY: Readonly<Record<string, TreePanelPrefs>> = {}

/** Shape-check one parsed sort value (anything else reads as "default"). */
function sortOf(value: unknown): FileTreeSort | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as { key?: unknown; dirsFirst?: unknown }
  if (candidate.key !== 'name' && candidate.key !== 'type') return undefined
  if (typeof candidate.dirsFirst !== 'boolean') return undefined
  return { key: candidate.key, dirsFirst: candidate.dirsFirst }
}

/** Parse one stored payload; malformed rows are dropped, not trusted. */
function parsePrefs(raw: string | null): Readonly<Record<string, TreePanelPrefs>> {
  if (raw === null) return EMPTY
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return EMPTY
    const next: Record<string, TreePanelPrefs> = {}
    for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
      const candidate = value as { query?: unknown; sort?: unknown }
      const entry: TreePanelPrefs = {}
      if (typeof candidate.query === 'string' && candidate.query !== '') entry.query = candidate.query
      const sort = sortOf(candidate.sort)
      if (sort !== undefined) entry.sort = sort
      if (entry.query !== undefined || entry.sort !== undefined) next[sessionId] = entry
    }
    return Object.keys(next).length === 0 ? EMPTY : next
  } catch {
    // A hand-edit / truncated write must never surface as an exception.
    return EMPTY
  }
}

class TreePanelPrefsStore {
  private prefs: Readonly<Record<string, TreePanelPrefs>> = EMPTY
  /** Storage is read exactly once (first access, i.e. page load): afterwards
   *  memory is authoritative and every change writes through. */
  private hydrated = false

  private hydrate(): void {
    if (this.hydrated) return
    this.hydrated = true
    try {
      this.prefs = parsePrefs(localStorage.getItem(STORAGE_KEY))
    } catch {
      // Storage unavailable (privacy mode / hardened embeds): start empty.
      this.prefs = EMPTY
    }
  }

  /** One session's stored entry (fields absent when never set). */
  read(sessionId: string): TreePanelPrefs {
    this.hydrate()
    return this.prefs[sessionId] ?? {}
  }

  /** Merge one patch into a session's entry and persist. Re-inserting the
   *  key moves it to the END of the insertion order, so the cap below always
   *  drops the LEAST recently touched session. */
  patch(sessionId: string, patch: TreePanelPrefs): void {
    this.hydrate()
    const current = this.prefs[sessionId] ?? {}
    const next: Record<string, TreePanelPrefs> = {}
    for (const [id, value] of Object.entries(this.prefs)) {
      if (id !== sessionId) next[id] = value
    }
    const merged: TreePanelPrefs = {}
    // Query '' (the reader cleared the box) stores the field's ABSENCE, like
    // every other cleared draft in this plugin.
    if (('query' in patch ? patch.query : current.query) !== undefined) {
      const query = 'query' in patch ? patch.query : current.query
      if (query !== '') merged.query = query
    }
    const sort = 'sort' in patch ? patch.sort : current.sort
    if (sort !== undefined) merged.sort = sort
    if (merged.query !== undefined || merged.sort !== undefined) next[sessionId] = merged
    const keys = Object.keys(next)
    if (keys.length > TREE_PANEL_PREFS_MAX) {
      for (const id of keys.slice(0, keys.length - TREE_PANEL_PREFS_MAX)) delete next[id]
    }
    this.prefs = Object.keys(next).length === 0 ? EMPTY : next
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.prefs))
    } catch {
      // Quota / privacy mode: this page's copy still holds; only the
      // cross-reload persistence is lost.
    }
  }
}

/** The page-level store (module singleton: every file window shares it). */
export const treePanelPrefsStore = new TreePanelPrefsStore()

/** The stored row sort of one session (undefined = the default order). */
export function readTreePanelSort(sessionId: string): FileTreeSort | undefined {
  return treePanelPrefsStore.read(sessionId).sort
}

/** The default row sort (the host's own order) — re-exported so callers do
 *  not need the file-tree-sort import just for the fallback. */
export const TREE_PANEL_DEFAULT_SORT = DEFAULT_FILE_TREE_SORT

/** The stored search query of one session ('' = none). */
export function readTreePanelQuery(sessionId: string): string {
  return treePanelPrefsStore.read(sessionId).query ?? ''
}

/** Store one session's row sort. */
export function writeTreePanelSort(sessionId: string, sort: FileTreeSort): void {
  treePanelPrefsStore.patch(sessionId, { sort })
}

/** Store one session's search query ('' clears the entry's query). */
export function writeTreePanelQuery(sessionId: string, query: string): void {
  treePanelPrefsStore.patch(sessionId, { query })
}
