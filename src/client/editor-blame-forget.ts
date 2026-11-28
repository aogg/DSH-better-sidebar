/**
 * The editor's hover-blame memo (one promise per session + path + line) and
 * the two sweeps that drop it.
 *
 * Why this lives OUTSIDE editor-git-gutter.ts (which owns the CodeMirror
 * gutter and the tooltip that READ the memo): the 工作区切换释放 controller
 * (workspace-release.ts, reachable from the client boot path through
 * native/tab-adapter.tsx) has to forget a released session's blame lines, and
 * importing that one function from the gutter module used to drag
 * `@codemirror/state` + `@codemirror/view` into the CORE bundle — ~578KB
 * (21% of lib/client.js) executed on every page load for a cache sweep that
 * needs no editor at all. This module therefore imports NOTHING from
 * `@codemirror/*`, and both sides depend on it:
 *
 * - the editor chunk (TextEditor -> editor-git-gutter) fetches/forgets per
 *   file and per line;
 * - the core bundle (workspace-release) forgets a whole session on a
 *   workspace switch.
 *
 * The memo is page-level by design (one map per page, like every other cache
 * the workspace release evicts): a bundle that inlines its own copy of this
 * module would get a memo the release could not reach, so the map lives on the
 * page-global channel (src/client/shared-state.ts) — the core bundle's sweep
 * and the editor chunk's memo are then the same object.
 */
import { api, type GitBlameLine, type SessionScope } from './api.ts'
import { sharedSlot } from './shared-state.ts'

/** Upper bound on memoized blame lines; the whole memo is dropped past it. */
const BLAME_CACHE_LIMIT = 500

/** Keyed `${sessionId}\0${path}\0${line}` — the session first so one prefix sweeps it. */
const blameCache = sharedSlot<Map<string, Promise<GitBlameLine | null>>>('editor-blame', () => new Map())

const blameKey = (sessionId: string, path: string, line: number): string =>
  `${sessionId}\u0000${path}\u0000${String(line)}`

/** Drop the memo of one file (its change set was recomputed or cleared). */
export function forgetBlame(sessionId: string, path: string): void {
  const prefix = `${sessionId}\u0000${path}\u0000`
  for (const key of [...blameCache.keys()]) {
    if (key.startsWith(prefix)) blameCache.delete(key)
  }
}

/** Drop the memo of one session's WHOLE blame cache (the 工作区切换释放 path —
 *  see workspace-release.ts): every line memo is keyed by the session first,
 *  so one prefix sweep clears it. */
export function forgetSessionBlame(sessionId: string): void {
  const prefix = `${sessionId}\u0000`
  for (const key of [...blameCache.keys()]) {
    if (key.startsWith(prefix)) blameCache.delete(key)
  }
}

/** Blame one line, or null when git has no answer (untracked file, no
 *  repository, command failure) — the tooltip then simply never shows. */
export function loadBlameLine(scope: SessionScope, path: string, line: number): Promise<GitBlameLine | null> {
  const key = blameKey(scope.sessionId, path, line)
  const memo = blameCache.get(key)
  if (memo !== undefined) return memo
  if (blameCache.size >= BLAME_CACHE_LIMIT) blameCache.clear()
  const pending = api.gitBlame(scope, path, line, line).then(
    result => result.lines.find(entry => entry.line === line) ?? null,
    () => null,
  )
  blameCache.set(key, pending)
  return pending
}
