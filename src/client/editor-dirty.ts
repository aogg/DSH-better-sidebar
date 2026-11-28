/**
 * Unsaved-edit registry: which editor tabs currently hold a draft that
 * differs from disk. The editor host registers its tab's dirty state here
 * (the toolbar report already carries it), so the flows that would silently
 * drop the draft can ask first:
 *
 * - the sidebar's tab close (the X button, the middle click, the tab context
 *   menu, and the tree's close-on-rename/delete path all land there),
 * - the browser unload (refresh / close tab / navigate away) through a
 *   `beforeunload` guard.
 *
 * Page-global (one registry per page — see shared-state.ts) and keyed by
 * `sessionId::tabId`: a tab id is unique only WITHIN
 * one session — the native right column counts its own `tab1`…, and the bottom
 * workbench reuses `editor:<path>` for the same file in every session. Keyed by
 * the bare tab id, session B's editor mounting over the same id DELETED session
 * A's record (its mount reports `dirty === false`), so A's still-live draft
 * outlived its guard and a refresh dropped it without a word. The native
 * surface accounts the same way (`viewKey`, native/tab-adapter.tsx).
 * An entry is written while a tab is dirty and deleted the moment it goes
 * clean (save) or its host unmounts (tab closed, in-place path switch), so a
 * stale entry can never keep a guard armed.
 */

import { sharedSlot } from './shared-state.ts'

/** One registered draft: the id it was recorded under and the file. */
interface DirtyEntry {
  tabId: string
  path: string
}

/** The registry's page-global state (see shared-state.ts: the editor chunk
 *  and the core sidebar shell each inline a copy of this module, and a split
 *  registry would drop every unsaved-draft warning). */
interface DirtyState {
  tabs: Map<string, DirtyEntry>
  listeners: Set<() => void>
  /** Monotonic change counter: a stable `useSyncExternalStore` snapshot. */
  revision: number
}

const state = sharedSlot<DirtyState>('editor-dirty', () => ({
  tabs: new Map(),
  listeners: new Set(),
  revision: 0,
}))

/** The map key of one tab: ids only identify a tab inside their session. */
function keyOf(sessionId: string, tabId: string): string {
  return `${sessionId}::${tabId}`
}

/** Notify every subscriber (the `beforeunload` guard). */
function notify(): void {
  state.revision += 1
  for (const listener of [...state.listeners]) listener()
}

/**
 * Publish one tab's dirty state: `true` registers the draft (session + path
 * ride along for scoped queries), `false` / `undefined` clears it.
 */
export function setEditorDirty(tabId: string, dirty: boolean, sessionId: string, path: string): void {
  const key = keyOf(sessionId, tabId)
  if (!dirty) {
    if (state.tabs.delete(key)) notify()
    return
  }
  const previous = state.tabs.get(key)
  if (previous !== undefined && previous.path === path) return
  state.tabs.set(key, { tabId, path })
  notify()
}

/**
 * Drop a tab's entry (its editor host unmounted). Idempotent.
 * @param sessionId - the owning session; omitted drops the id in EVERY session
 *  (the shape tests use for cleanup — a caller that knows its session should
 *  always name it, or it would clear a same-numbered tab elsewhere).
 */
export function clearEditorDirty(tabId: string, sessionId?: string): void {
  if (sessionId !== undefined) {
    if (state.tabs.delete(keyOf(sessionId, tabId))) notify()
    return
  }
  let removed = false
  for (const [key, entry] of state.tabs) {
    if (entry.tabId !== tabId) continue
    state.tabs.delete(key)
    removed = true
  }
  if (removed) notify()
}

/**
 * Whether one tab holds an unsaved draft.
 * @param sessionId - the owning session; omitted matches the id in any session
 *  (the conservative read: a caller that cannot name the session should still
 *  warn rather than pass a live draft through).
 */
export function isEditorDirty(tabId: string, sessionId?: string): boolean {
  if (sessionId !== undefined) return state.tabs.has(keyOf(sessionId, tabId))
  for (const entry of state.tabs.values()) {
    if (entry.tabId === tabId) return true
  }
  return false
}

/** How many tabs hold unsaved drafts across every session (the unload guard). */
export function dirtyCount(): number {
  return state.tabs.size
}

/** Subscribe to dirty-set changes; returns the disposer. */
export function subscribeEditorDirty(listener: () => void): () => void {
  state.listeners.add(listener)
  return () => { state.listeners.delete(listener) }
}

/** The change counter (a stable `useSyncExternalStore` snapshot). */
export function editorDirtyRevision(): number {
  return state.revision
}

/**
 * Ask before dropping `tabId`'s unsaved draft. Returns true when the caller
 * may proceed (the tab is clean, the user confirmed, or no `confirm` is
 * available — letting a tab become unclosable would be worse than skipping one
 * prompt). On confirm the entry is cleared immediately, so a follow-up close in
 * the same tick does not double-prompt; the editor host's own cleanup would do
 * it one commit later anyway.
 *
 * Shared by the sidebar's tab close and the file tree's close-on-delete so
 * both paths warn exactly once, with the same copy.
 * @param sessionId - the owning session (see {@link isEditorDirty} for the
 *  omitted case).
 */
export function confirmDiscardDraft(tabId: string, message: string, sessionId?: string): boolean {
  if (!isEditorDirty(tabId, sessionId)) return true
  const confirmed = typeof window.confirm === 'function' ? window.confirm(message) : true
  if (confirmed) clearEditorDirty(tabId, sessionId)
  return confirmed
}
