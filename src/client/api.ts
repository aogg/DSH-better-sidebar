/**
 * Typed fetch wrapper over the /sidebar JSON API. Every call posts through
 * {@link hostRouteUrl} to `/sidebar/api/<method>` with the sessionId and —
 * when known — the session's cwd from the client's own list summary (the
 * route keeps a reverse-proxy prefix; see host-route-url.ts). The host prefers
 * its attached session header and uses the summary cwd only while the session
 * is still hydrating at page load (a detached session would otherwise fail the
 * request). Failures surface as {@link SidebarApiError} with the wire code.
 */
import { encodeHtmlUrl } from '../html-route.ts'
import { hostRouteUrl } from './host-route-url.ts'
import { resolveSidebarPath } from './paths.ts'
import type {
  SidechatGlobalThreadRow,
  SidechatLiveEvent,
  SidechatLogEvent,
  SidechatModelCatalog,
  SidechatModelSelection,
  SidechatPendingInput,
  SidechatThreadInfo,
} from '../sidechat-core.ts'
import type {
  SidebarCreateTeamTaskRequest,
  SidebarChildLiveView,
  SidebarSessionEvent,
  SidebarTeamTaskView,
  SidebarUpdateTeamTaskRequest,
} from '../context-types.ts'
import type { WorkflowRunView } from '../workflow-runs.ts'
import type { HistorySendRecord } from '../prompt-history-extract.ts'
import type { ExecCommandRow } from '../command-history-extract.ts'
import type { ExecLogRow } from '../exec-log.ts'
import type { HistoryAnnotationOpInput, HistoryAnnotations } from '../prompt-history-store.ts'
import type {
  ContentSearchMatchOptions,
  ContentSearchResult,
} from '../content-search-types.ts'

// Re-exported for the views that read the v2 wire shapes through this module
// (SearchView's `import type { ContentSearchResult } from './api.ts'`).
export type { ContentSearchMatchOptions, ContentSearchResult }

/**
 * The `history.list` response: ONE FLAT PAGE of the current project's
 * user-prompt records. The page is a composite new→old sequence across
 * sessions (the chat-style tab re-groups it client-side); `nextCursor` is
 * opaque — pass it straight back as `historyList({ cursor })` for the next
 * page. While the host is still indexing (`seeding: true`) the first page
 * keeps growing — the tab learns the flip through the session-push socket's
 * `history-seed` frame (v0.28.15+) and refetches the first page ONCE; it
 * never polls.
 */
export interface HistoryListResult {
  available: true
  /** This page's records, new→old across sessions (composite order). */
  records: HistorySendRecord[]
  /** Opaque cursor for the next page; absent/undefined when exhausted. */
  nextCursor?: string
  /** Whether another page exists behind `nextCursor`. */
  hasMore: boolean
  /** The host's index is still being seeded; the flip arrives as a
   *  `history-seed` frame on the session-push socket (`seeding: false`). */
  seeding: boolean
  /** The project scope the listing is bound to (its workspace root). */
  project?: { cwd: string }
  /** The listing degraded to the current session only (the host could not
   *  enumerate the project's other sessions). */
  degraded?: boolean
}

/** One wire failure. */
export class SidebarApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** Explorer row (host fs-tree shape). */
export interface FsEntry {
  name: string
  path: string
  isDir: boolean
  hidden: boolean
  /** Whether the row is a symlink; `isDir` then describes the link's target. */
  isSymlink: boolean
  /** For symlinks: the target is missing or unreadable (stat failed). */
  broken: boolean
  /** Directory rows only: the contents are exactly one non-symlink child
   *  — the explorer folds such chains into one breadcrumb row. */
  compact?: boolean
}

/** One level of a `fs.trees` batch: a listing, or that level's failure. */
export interface FsLevel {
  path: string
  entries: FsEntry[]
  truncated: boolean
  /** Present only when THIS level failed (the batch itself succeeded). */
  error?: string
}

/** One changed path's line-count summary (host git shape, mirroring
 *  `GitLineCounts` in `src/git.ts`). A binary change is its own variant: git
 *  reports `-`/`-` for it, so there are no counts to show. */
export type GitLineCounts = { additions: number; deletions: number } | { binary: true }

/** Git status entry (host git shape). */
export interface GitStatusEntry {
  path: string
  xy: string
  /** Lines gained/lost, index and worktree sides summed. ABSENT when git has
   *  no numstat row for the path — untracked files never have one — so the row
   *  must not read that absence as `0`. */
  counts?: GitLineCounts
}

/** Git status snapshot. */
export interface GitStatusResult {
  isRepo: boolean
  branch?: string
  entries: GitStatusEntry[]
  /** True when the host capped `entries` (huge untracked set); the panel
   *  shows a truncation notice instead of freezing (#369). */
  truncated?: boolean
  /**
   * The paths git IGNORES (repo-root-relative; an ignored directory arrives
   * collapsed as `dir/`). Feeds the file tree's gray ⊘ ignored overlay —
   * these paths are outside the repository's management, so they may wear
   * neither a change badge nor the green ✓. Empty when nothing is ignored
   * (or the ignore read failed; the status answer never fails because of it).
   */
  ignored?: string[]
  /** True when the host capped `ignored`: paths beyond the cap may still be
   *  ignored, so the green ✓ (which answers from completeness) must not be
   *  painted while this flag stands. */
  ignoredTruncated?: boolean
  root?: string
  repositories?: string[]
}

/**
 * The PER-PATH status answer (`git.statusPaths`): the same row vocabulary as
 * {@link GitStatusResult}, but only for the paths the request named — never
 * the whole repository. `entries`/`ignored` cover exactly the requested
 * paths' subtrees; a path that went clean answers by ABSENCE. `truncated`
 * means the answer was capped (`GIT_STATUS_LIMIT` rows): a caller that came
 * to patch must fall back to a full read instead of trusting a partial one.
 */
export interface GitStatusPathsResult {
  isRepo: boolean
  /** The repository root the paths resolved against (absent when not a repo). */
  root?: string
  /** The current branch (absent when not a repo; `HEAD` when detached). */
  branch?: string
  entries: GitStatusEntry[]
  ignored: string[]
  truncated?: boolean
}

/** One linked Git checkout. */
export interface GitWorktree {
  path: string
  branch: string
  current: boolean
  changes: number
}

/** One model a provider advertises (the pinned commit-message dropdown). */
export interface GitModelInfo {
  /** Provider-side model id (dispatched verbatim). */
  id: string
  /** Display name; equals `id` when the adapter reports none. */
  name: string
}

/** One provider route with the models its adapter advertises. */
export interface GitModelProvider {
  provider: string
  name: string
  models: GitModelInfo[]
}

/** The model catalog `git.models` answers with. It merges three sources so
 *  the picker is usable even before a conversation has run:
 *  - `providers`: the adapters' own catalog (`llm.listModels`),
 *  - `recent`: routes THIS session already used (newest first),
 *  - `default`: the harness default selection (`agent-default-model`), which
 *    exists without any session at all.
 *  `llm` says whether the harness exposes an LLM surface: an empty catalog is
 *  then "no adapters registered", not "the route failed". */
export interface GitModelCatalog {
  llm: boolean
  providers: GitModelProvider[]
  recent: GitModelRoute[]
  default?: GitModelRoute
}

/** One pinned-model value: the route the host dispatches on. */
export interface GitModelRoute {
  provider: string
  model: string
}

/** One git log row. */
export interface GitLogEntry {
  /** Short hash (7+ chars, display). */
  hash: string
  /** Full 40-char hash (advanced operations). */
  hashFull: string
  subject: string
  author: string
  /** ISO 8601 author date (`%ai`). */
  date: string
  /** Ref decorations (--decorate=short), e.g. `HEAD -> main, origin/main`; '' when none. */
  refs: string
  /** Files the commit touched (`--name-status` rows; M/A/D letters, renames
   *  folded to the new path). Present ONLY when the call asked for `files` —
   *  an older host ignores the flag and leaves this undefined. */
  files?: { path: string; status: string }[]
}

/** One `git blame --porcelain` row (the editor's hover blame). */
export interface GitBlameLine {
  /** 1-based line number in the file as it exists in the worktree. */
  line: number
  /** The blamed commit (40 hex chars; all zeros for an uncommitted line). */
  hash: string
  author: string
  /** ISO 8601 author time carrying the author's own UTC offset. */
  date: string
  /** The commit's subject line. */
  summary: string
}

/** Text read result. `mtimeMs` is the save route's conflict baseline. */
export interface FsTextResult { kind: 'text'; content: string; size: number; mtimeMs?: number }
/** Binary read result (no content; images load through the media route).
 *  `head` carries the first bytes (base64) for viewer detect sniffing. */
export interface FsBinaryResult { kind: 'binary'; size: number; mtimeMs?: number; head: string }
/**
 * The file is above the editable threshold: the host sends no document, only
 * the size and a 4 KiB sniff head. The viewer answers with a read-only paged
 * preview, and the head still lets a `detect`-based viewer claim the file.
 */
export interface FsTooLargeResult { kind: 'too-large'; size: number; mtimeMs?: number; head: string }
/** One `fs.read` outcome. */
export type FsReadResult = FsTextResult | FsBinaryResult | FsTooLargeResult

/** One page of a large text file (see `fs.readPage`). */
export interface FsPageResult {
  kind: 'text'
  /** The page's decoded lines (normally whole lines — the host trims at a break). */
  text: string
  /** The byte offset this page started at (echoed back). */
  offset: number
  /** Where the next page starts; equals `size` once the file is exhausted. */
  nextOffset: number
  eof: boolean
  /** The file's size in bytes. */
  size: number
  mtimeMs?: number
  /** The encoding the first page established (later pages decode identically). */
  encoding: string
}

/** The `subagents.live` response: one row per tree child (and the root). */
export type SubagentLiveResult = { live: Record<string, SidebarChildLiveView> }

/** The `sidechat.threads` response: the host's own census of the GLOBAL side
 *  threads, plus the degraded flag (see {@link api.sidechatThreads}). */
export interface SidechatThreadsResult {
  rows: SidechatGlobalThreadRow[]
  degraded: boolean
}

/** The `workflows.list` response: the tree's folded workflow runs. */
export type WorkflowsListResult = { runs: WorkflowRunView[] }

/** The `teams.taskCreate` request payload (minus the rootSessionId). */
export type TeamsTaskCreateRequest = SidebarCreateTeamTaskRequest

/** The `teams.taskUpdate` request payload (minus the rootSessionId). */
export type TeamsTaskUpdateRequest = SidebarUpdateTeamTaskRequest

/**
 * One team-task write as CALLERS consume it. The board's READ path has no
 * route at all (it rides the Lead Session's `agentTeam` projection, see
 * team-projection.ts), and a rejected write is a RESULT rather than an
 * exception: the route answers 409 `team-conflict` for a stale revision and
 * 400 `team-error` otherwise, {@link writeTask} turns that failed envelope
 * back into `{ok:false, code, message}`, and the task window routes on the
 * code (a stale revision deserves its own wording, not "operation failed").
 */
export type TeamsTaskMutationResult =
  | { ok: true; value: SidebarTeamTaskView }
  | { ok: false; code?: string; message: string }

/**
 * Parse one `/sidebar` JSON response envelope into its value. A non-ok
 * status, an unparseable body, or any shape other than `{ok: true, value}`
 * surfaces as {@link SidebarApiError} carrying the wire code (falling back
 * to the HTTP status). Shared by the JSON api route and the raw upload
 * route, whose envelopes are identical.
 */
async function readEnvelope<T>(response: Response): Promise<T> {
  const parsed: { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } } | null
    = await response.json().catch(() => null)
  if (!response.ok || parsed === null || parsed.ok !== true || parsed.value === undefined) {
    throw new SidebarApiError(
      parsed?.error?.code ?? 'http',
      parsed?.error?.message ?? `HTTP ${response.status}`,
    )
  }
  return parsed.value as T
}

async function call<T>(method: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  let response: Response
  try {
    response = await fetch(hostRouteUrl(`sidebar/api/${method}`).href, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (error) {
    throw new SidebarApiError('network', error instanceof Error ? error.message : String(error))
  }
  return readEnvelope<T>(response)
}

/**
 * One team-task write with the rejection turned back into a RESULT. Every
 * other `/sidebar/api` caller lets a failed envelope throw (that is what
 * {@link readEnvelope} is for); here the route's error CODE is data the task
 * window needs — `team-conflict` means "someone changed this task, refresh",
 * which is a different sentence from every other failure.
 * @param method - `teams.taskCreate` or `teams.taskUpdate`.
 * @param payload - the request plus its `rootSessionId`.
 */
async function writeTask(
  method: string,
  payload: Record<string, unknown>,
): Promise<TeamsTaskMutationResult> {
  try {
    return { ok: true, value: await call<SidebarTeamTaskView>(method, payload) }
  } catch (error) {
    if (error instanceof SidebarApiError) {
      return { ok: false, code: error.code, message: error.message }
    }
    throw error
  }
}

/**
 * Upload one file to the sidebar's raw upload route: the File goes straight
 * into the POST body (no JSON/base64 re-encoding — the host streams it into
 * the workspace). Failure surfaces as {@link SidebarApiError} with the wire
 * code, exactly like every `/sidebar/api` call. An aborted `signal` rejects
 * with the DOMException as-is (the caller decides whether that is an error).
 */
async function fetchUpload<T>(
  scope: SessionScope,
  dir: string,
  relativePath: string,
  body: Blob,
  signal?: AbortSignal,
): Promise<T> {
  const params = new URLSearchParams({ sessionId: scope.sessionId, dir, relativePath })
  if (scope.cwd !== undefined && scope.cwd !== '') params.set('cwd', scope.cwd)
  let response: Response
  try {
    response = await fetch(hostRouteUrl(`sidebar/upload?${params.toString()}`).href, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body,
      signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new SidebarApiError('network', error instanceof Error ? error.message : String(error))
  }
  return readEnvelope<T>(response)
}

/**
 * Save one document through the sidebar's raw write route: the text IS the
 * POST body, so the request never grows a JSON escaping layer and nothing caps
 * the size a save can carry.
 *
 * The document is transported with LF line endings (CodeMirror has no other
 * line model); the host restores the file's own encoding and line ending
 * before writing, exactly as the old JSON route did.
 *
 * @param scope - the session scope.
 * @param path - the file to write (absolute or session-relative).
 * @param content - the document, LF line endings.
 * @param expectedMtimeMs - the draft's baseline; a mismatch refuses with
 *  `fs-conflict`. Omitted = no gate.
 * @returns the fresh mtime baseline after the write.
 */
async function fetchWrite(
  scope: SessionScope,
  path: string,
  content: string,
  expectedMtimeMs?: number,
): Promise<{ ok: true; mtimeMs?: number }> {
  const params = new URLSearchParams({ sessionId: scope.sessionId, path })
  if (scope.cwd !== undefined && scope.cwd !== '') params.set('cwd', scope.cwd)
  if (expectedMtimeMs !== undefined) params.set('expectedMtimeMs', String(expectedMtimeMs))
  let response: Response
  try {
    response = await fetch(hostRouteUrl(`sidebar/write?${params.toString()}`).href, {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: content,
    })
  } catch (error) {
    throw new SidebarApiError('network', error instanceof Error ? error.message : String(error))
  }
  return readEnvelope<{ ok: true; mtimeMs?: number }>(response)
}

/** One request's session scope: the conversation id plus its cwd when known. */export interface SessionScope {
  sessionId: string
  /** The session's working directory from the client list summary (optional). */
  cwd?: string
  /** Selected Git repository when cwd is a workspace container. */
  repoRoot?: string
}

/** Fold a scope into a JSON payload ({cwd} only when present). */
function scopePayload(scope: SessionScope, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    sessionId: scope.sessionId,
    ...(scope.cwd !== undefined && scope.cwd !== '' ? { cwd: scope.cwd } : {}),
    ...(scope.repoRoot !== undefined && scope.repoRoot !== '' ? { repoRoot: scope.repoRoot } : {}),
    ...extra,
  }
}

/** Add a linked-worktree selection to a scoped Git request. The host validates
 * membership before using it as a command cwd. */
function gitPayload(scope: SessionScope, worktree: string | undefined, extra: Record<string, unknown>): Record<string, unknown> {
  return scopePayload(scope, { ...(worktree !== undefined && worktree !== '' ? { worktree } : {}), ...extra })
}

/** One external-open request from the file tree. */
type OpenExternalPayload =
  | { action: 'reveal'; path: string }
  | { action: 'url'; url: string }

/** The host route's success shape. */
type OpenExternalResult = { started: boolean }

/**
 * Remote VSCode-family URLs must be consumed on the browser/client machine:
 * the DSH host can be a headless remote server with no editor or DISPLAY.
 * Local editor URLs and reveal actions still belong to the host opener.
 */
function shouldOpenExternalOnClient(payload: OpenExternalPayload): payload is { action: 'url'; url: string } {
  if (payload.action !== 'url') return false
  let parsed: URL
  try {
    parsed = new URL(payload.url)
  } catch {
    return false
  }
  return parsed.protocol !== 'http:'
    && parsed.protocol !== 'https:'
    && parsed.hostname === 'vscode-remote'
    && parsed.pathname.startsWith('/ssh-remote+')
}

/**
 * Dispatch an external-open request to the correct machine. SSH remote-editor
 * URLs stay in the synchronous user-click chain and navigate the client so
 * its registered vscode:// / cursor:// handler can launch. Everything else
 * keeps using the DSH host route.
 */
function openExternal(payload: OpenExternalPayload): Promise<OpenExternalResult> {
  if (!shouldOpenExternalOnClient(payload)) {
    return call<OpenExternalResult>('open.external', payload)
  }
  try {
    window.location.assign(payload.url)
    return Promise.resolve({ started: true })
  } catch (error) {
    return Promise.reject(error)
  }
}

/** One `commands.scanScripts` hit (the wire shape of a scanned script). */
export interface ScriptMatchRow {
  abs: string
  rel: string
  dir: string
  name: string
  mtime: number
  size: number
}

/** The sidebar API surface (session scope threaded through every call). */
export const api = {
  /**
   * The session's live workspace root. `opts.fresh` rides `payload.fresh` to
   * the host: a push notice already said the root moved, so the host must skip
   * its 3s TTL cache instead of answering from it.
   */
  sessionCwd: (scope: SessionScope, opts?: { fresh?: boolean }, signal?: AbortSignal) =>
    call<{ sessionId: string; cwd: string; root: string; parent: string | null }>(
      'session.cwd',
      scopePayload(scope, opts?.fresh === true ? { fresh: true } : {}),
      signal,
    ),
  fsTree: (scope: SessionScope, path: string, exclude?: readonly string[], signal?: AbortSignal) =>
    call<{ path: string; entries: FsEntry[]; truncated: boolean }>('fs.tree', scopePayload(scope, { path, exclude }), signal),
  /**
   * Batch listing: every requested level in ONE request (the tree's mount and
   * refresh send the expanded set instead of N `fsTree` calls). A level that
   * failed carries `error` in place — the batch itself still succeeds.
   * `exclude` carries the explorerExclude pref: matched entries never arrive
   * (the host filters, so no client-side pass is needed).
   */
  fsTrees: (scope: SessionScope, paths: readonly string[], exclude?: readonly string[], signal?: AbortSignal) =>
    call<{ levels: FsLevel[] }>('fs.trees', scopePayload(scope, { paths: [...paths], exclude }), signal),
  /** Global recursive file search rooted at the session cwd (the editor
   *  side panel's search box). A name query matches cwd-relative
   *  '/'-separated paths; a separator-carrying fragment matches by PATH;
   *  a query naming one path (absolute, `~/…`, `./x`, `../x`) is stat'ed
   *  through the same resolution fs.read uses and yields the RESOLVED
   *  absolute target as the single match. `dirs` names the subset that is a
   *  directory (the list navigates the tree for those — `fs.read` refuses a
   *  directory). `exclude` carries the explorerExclude pref: matched entries
   *  never match and are never descended (host-side, in lockstep with the
   *  tree; a pasted direct-open path is explicit intent and skips it). */
  fsSearch: (scope: SessionScope, query: string, exclude?: readonly string[], signal?: AbortSignal) =>
    call<{ matches: string[]; dirs: string[]; truncated: boolean }>('fs.search', scopePayload(scope, { query, exclude }), signal),
  /**
   * Global recursive LINE-LEVEL content search rooted at the session cwd
   * (v2 — the PhpStorm-style search page's foundation). `query` matches the
   * file CONTENTS; `include`/`exclude` are raw entry strings the HOST
   * classifies — an existing directory scopes/drops that subtree, an
   * existing file scopes/drops that one file, anything else is a glob in
   * the exclude-patterns subset grammar. `prefExclude` is the
   * explorerExclude preference, stacked host-side on top of `exclude`
   * exactly like the name search and the tree listing.
   *
   * `match` carries the optional mode booleans (`caseSensitive` /
   * `wholeWord` / `regex`, default false each — the v1 literal
   * case-insensitive search); an illegal regex is rejected by the route as
   * `bad-request`.
   *
   * The result groups hits per file (`matches`, sorted by root-relative
   * '/'-separated path): each hit carries the 1-based `line`, the 0-based
   * `column` + `length` in JS string indices, the full line `text` (no
   * trailing newline) and up to two `before`/`after` context lines.
   * Host-side budgets bound the payload: ≤100 hits kept per file (the
   * file's `count` stays the true total, `truncated` marks the cut), ≤2000
   * hits kept per search, ≤200 files listed — any budget cutting the answer
   * raises the top-level `truncated`.
   *
   * `gitFrom` narrows the candidate set to the files git reports as changed
   * between a baseline and the current worktree (committed + staged +
   * unstaged; untracked files sit in no baseline and stay outside). The
   * value is a commit hash/ref (`abc1234`, `HEAD~5`, `v1.2.0`) or a date
   * (`2026-10-01`, `2026-10-01 12:00`); the host resolves it and answers
   * `bad-request` when it is neither (or the workspace is not a git repo).
   * Empty/undefined sends no wire field — the unscoped search, byte-identical
   * to the pre-gitFrom payload.
   */
  fsContentSearch: (
    scope: SessionScope,
    query: string,
    include: readonly string[],
    exclude: readonly string[],
    prefExclude?: readonly string[],
    match?: ContentSearchMatchOptions,
    gitFrom?: string,
    signal?: AbortSignal,
  ) =>
    call<ContentSearchResult>('fs.contentSearch', scopePayload(scope, {
      query,
      include: [...include],
      exclude: [...exclude],
      ...(prefExclude !== undefined && prefExclude.length > 0 ? { prefExclude: [...prefExclude] } : {}),
      ...(match?.caseSensitive === true ? { caseSensitive: true } : {}),
      ...(match?.wholeWord === true ? { wholeWord: true } : {}),
      ...(match?.regex === true ? { regex: true } : {}),
      ...(gitFrom !== undefined && gitFrom !== '' ? { gitFrom } : {}),
    }), signal),
  fsRead: (scope: SessionScope, path: string, signal?: AbortSignal) =>
    call<FsReadResult>('fs.read', scopePayload(scope, { path }), signal),
  /** One page of a large text file, for the read-only paged preview.
   *  `offset` is the byte position to start at (0 for the first page); the
   *  response carries where to continue. */
  fsReadPage: (scope: SessionScope, path: string, offset: number, signal?: AbortSignal) =>
    call<FsPageResult>('fs.readPage', scopePayload(scope, { path, offset }), signal),
  /** Save a file through the raw `/sidebar/write` route (the document IS the
   *  request body — no JSON escaping, so nothing caps the saved size).
   *  `expectedMtimeMs` is the mtime the draft was based on: a file that
   *  changed on disk since refuses with code `fs-conflict` (the editor then
   *  offers a reload) instead of clobbering those bytes — and so does a file
   *  that is no longer there at all, because a numeric baseline proves it was
   *  read from an existing file. `null` (the file did not exist yet) and
   *  omitted (older callers) both mean no gate. The response carries the
   *  fresh baseline. */
  fsWrite: (scope: SessionScope, path: string, content: string, expectedMtimeMs?: number | null) =>
    fetchWrite(scope, path, content, expectedMtimeMs ?? undefined),
  /** Rename one tree row within its directory (single-segment name; the
   *  server refuses existing destinations, the workspace root, and — while
   *  the fence is armed — anything resolving outside the workspace). */
  fsRename: (scope: SessionScope, path: string, name: string) =>
    call<{ path: string }>('fs.rename', scopePayload(scope, { path, name })),
  /** Permanently delete one tree row (recursive for directories; a symlink
   *  row unlinks the link only). The UI confirms before calling this. */
  fsRemove: (scope: SessionScope, path: string) =>
    call<{ path: string }>('fs.remove', scopePayload(scope, { path })),
  /** Create one directory row inside `path` (single-segment name; the server
   *  refuses existing destinations, the workspace root, and — while the fence
   *  is armed — anything resolving outside the workspace). */
  fsMkdir: (scope: SessionScope, path: string, name: string) =>
    call<{ path: string }>('fs.mkdir', scopePayload(scope, { path, name })),
  /** Create one EMPTY file row inside `path` (single-segment name; the server
   *  refuses existing destinations — without truncating them — plus the
   *  characters and Windows device names a file name may not use). */
  fsCreateFile: (scope: SessionScope, path: string, name: string) =>
    call<{ path: string }>('fs.createFile', scopePayload(scope, { path, name })),
  /**
   * Start one paste job (the file tree's 复制/剪切黏贴落盘): `mode` picks copy
   * vs move, `conflict` is the dialog's replace/skip choice. The answer
   * carries the PRE-WALKED totals; the job keeps running host-side — poll
   * {@link fsTransferStatus} for progress and stop it with
   * {@link fsTransferCancel}.
   */
  fsTransfer: (
    scope: SessionScope,
    mode: 'copy' | 'move',
    items: readonly string[],
    targetDir: string,
    conflict: 'replace' | 'skip',
  ) =>
    call<{ transferId: string; totalFiles: number; totalBytes: number }>('fs.transfer', scopePayload(scope, {
      mode,
      items: [...items],
      targetDir,
      conflict,
    })),
  /** One paste job's progress snapshot; `null` for an unknown/retired id. */
  fsTransferStatus: (transferId: string) =>
    call<{ transferId: string; mode: 'copy' | 'move'; state: 'running' | 'canceling' | 'done' | 'error' | 'canceled'; totalFiles: number; totalBytes: number; filesDone: number; bytesDone: number; itemErrors: string[]; error?: string } | null>('fs.transferStatus', { transferId }),
  /** Ask one paste job to stop after its current file (best effort). */
  fsTransferCancel: (transferId: string) =>
    call<{ canceled: boolean }>('fs.transferCancel', { transferId }),
  /** Upload one file's raw bytes into `dir` (keeps the folder tree via
   *  `relativePath`); the host streams it under the session workspace. */
  uploadFile: (scope: SessionScope, dir: string, relativePath: string, body: Blob, signal?: AbortSignal) =>
    fetchUpload<{ path: string; size: number }>(scope, dir, relativePath, body, signal),
  gitWorktrees: (scope: SessionScope, signal?: AbortSignal) =>
    call<GitWorktree[]>('git.worktrees', scopePayload(scope, {}), signal),
  gitStatus: (scope: SessionScope, worktree?: string, signal?: AbortSignal) =>
    call<GitStatusResult>('git.status', gitPayload(scope, worktree, {}), signal),
  /**
   * Status of SPECIFIC paths only (the incremental read the git push frame's
   * `paths` ride): the host answers only what was asked, never the whole
   * repository. The caller chunks its path list well below the host's
   * `GIT_STATUS_PATHS_LIMIT` cap; a `truncated` answer must be treated as
   * "unknown" and calibrated with a full {@link gitStatus} read.
   */
  gitStatusPaths: (scope: SessionScope, paths: readonly string[], worktree?: string, signal?: AbortSignal) =>
    call<GitStatusPathsResult>('git.statusPaths', gitPayload(scope, worktree, { paths: [...paths] }), signal),
  gitDiff: (scope: SessionScope, path: string | undefined, staged: boolean, worktree?: string, signal?: AbortSignal) =>
    call<{ diff: string }>('git.diff', gitPayload(scope, worktree, { ...(path !== undefined ? { path } : {}), staged }), signal),
  gitStage: (scope: SessionScope, path?: string, worktree?: string) =>
    call<{ ok: true }>('git.stage', gitPayload(scope, worktree, { ...(path !== undefined ? { path } : {}) })),
  gitUnstage: (scope: SessionScope, path?: string, worktree?: string) =>
    call<{ ok: true }>('git.unstage', gitPayload(scope, worktree, { ...(path !== undefined ? { path } : {}) })),
  gitCommit: (scope: SessionScope, message: string, worktree?: string) =>
    call<{ ok: true }>('git.commit', gitPayload(scope, worktree, { message })),
  /** Push the selected checkout's branch to its upstream; git's own failure
   *  message (no upstream, auth, non-fast-forward) crosses the wire as-is. */
  gitPush: (scope: SessionScope, worktree?: string) =>
    call<{ ok: true }>('git.push', gitPayload(scope, worktree, {})),
  /** Pull into the selected checkout (`--ff-only` host-side: a diverged branch
   *  fails loudly rather than opening a merge editor nobody can answer). */
  gitPull: (scope: SessionScope, worktree?: string) =>
    call<{ ok: true }>('git.pull', gitPayload(scope, worktree, {})),
  /** Ask the host to generate a commit message from the pending changes: it
   *  streams the diff through the harness LLM on the pinned route (or the
   *  conversation's own) and answers with the route actually used.
   *  `language` follows the sidebar's active locale ('zh' | 'en'). */
  gitSuggestMessage: (scope: SessionScope, language: 'zh' | 'en', worktree?: string) =>
    call<{ message: string; provider: string; model: string }>('git.suggest-message', gitPayload(scope, worktree, { language })),
  /** The discoverable provider/model catalog for the Git card's pinned-route
   *  setting (advisory; empty when the harness exposes no LLM service). */
  gitModels: (scope: SessionScope, signal?: AbortSignal) =>
    call<GitModelCatalog>('git.models', scopePayload(scope, {}), signal),
  /** The route the NEXT commit-message suggestion would use (pinned → the
   *  conversation's own → the harness default); absent when none resolves.
   *  Cheaper than `gitModels`: no catalog discovery. */
  gitCommitModel: (scope: SessionScope, signal?: AbortSignal) =>
    call<{ route?: GitModelRoute; pinned: boolean }>('git.commit-model', scopePayload(scope, {}), signal),
  gitBranch: (scope: SessionScope, worktree?: string, signal?: AbortSignal) =>
    call<{ current: string; names: string[] }>('git.branch', gitPayload(scope, worktree, {}), signal),
  gitCheckout: (scope: SessionScope, branch: string, worktree?: string) =>
    call<{ ok: true }>('git.checkout', gitPayload(scope, worktree, { branch })),
  /** Recent commit history, lazily pageable (skip/count; defaults 0/30).
   *  `opts.files` asks the host for `--name-status` rows (each entry's
   *  `files`); an old host silently ignores the flag and answers without.
   *  `opts.path` narrows the log to one file/directory (the tree's 「查看 Git
   *  历史」), `opts.follow` keeps a renamed FILE's log continuous across the
   *  rename (`git log --follow`; a directory never follows). An opts-less
   *  call reaches the host as exactly the old payload. */
  gitLog: (scope: SessionScope, count?: number, skip?: number, worktree?: string, signal?: AbortSignal, opts?: { files?: boolean; path?: string; follow?: boolean }) =>
    call<GitLogEntry[]>('git.log', gitPayload(scope, worktree, {
      ...(count !== undefined ? { count } : {}),
      ...(skip !== undefined ? { skip } : {}),
      ...(opts?.files === true ? { files: true } : {}),
      ...(opts?.path !== undefined && opts.path !== '' ? { path: opts.path } : {}),
      ...(opts?.follow === true ? { follow: true } : {}),
    }), signal),
  /** Full patch text of one commit (diff display for the history rows).
   *  `path` trims the patch to what the commit did to that one path — the
   *  file-history modal expands a row onto the path it listed. */
  gitCommitDiff: (scope: SessionScope, hash: string, worktree?: string, signal?: AbortSignal, path?: string) =>
    call<{ diff: string }>('git.commit-diff', gitPayload(scope, worktree, {
      hash,
      ...(path !== undefined && path !== '' ? { path } : {}),
    }), signal),
  /** The worktree's whole patch against an ARBITRARY baseline revision —
   *  staged and unstaged in one answer, so the round-diff lens can aim the
   *  rev at the newest pre-round commit and fetch the entire round's changes
   *  (committed or not) in a single call. Untracked files never appear (no
   *  baseline contains them), matching every other git diff face. */
  gitDiffRange: (scope: SessionScope, rev: string, worktree?: string, signal?: AbortSignal) =>
    call<{ diff: string }>('git.diff-range', gitPayload(scope, worktree, { rev }), signal),
  /** One file's content at a revision (`git show <rev>:<path>`); null when the
   *  revision has no such path. The diff views' on-demand hunk-fold expansion
   *  reads both sides' full contents through this. */
  gitShow: (scope: SessionScope, rev: string, path: string, worktree?: string, signal?: AbortSignal) =>
    call<{ content: string | null }>('git.show', gitPayload(scope, worktree, { rev, path }), signal),
  /** ONE file's whole uncommitted change (worktree against HEAD, staged and
   *  unstaged in one patch). The editor's change gutter maps this onto the
   *  buffer's line numbers; untracked files are marked from the status store
   *  instead, because no diff side ever lists them. */
  gitDiffHead: (scope: SessionScope, path: string, worktree?: string, signal?: AbortSignal) =>
    call<{ diff: string }>('git.diff-head', gitPayload(scope, worktree, { path }), signal),
  /** Blame ONE line range (`git blame --porcelain -L`). Never throws: every
   *  failure (untracked file, not a repository, command failure) answers with
   *  an empty list. Called on hover only — a file is never prefetched. */
  gitBlame: (scope: SessionScope, path: string, startLine: number, endLine: number, worktree?: string, signal?: AbortSignal) =>
    call<{ lines: GitBlameLine[] }>('git.blame', gitPayload(scope, worktree, { path, startLine, endLine }), signal),
  /** The session's file-tool events for the changes tab's session lens: the
   *  `tool/call` + `tool/result` rows past `afterSeq` (0 = whole window),
   *  capped to the recent window host-side. The client runtime exposes no
   *  event-log face, so the lens polls this delta route. */
  changesOps: (scope: SessionScope, afterSeq?: number, signal?: AbortSignal) =>
    call<{ events: SidebarSessionEvent[]; lastSeq: number }>('changes.ops', scopePayload(scope, {
      ...(afterSeq !== undefined && afterSeq > 0 ? { afterSeq } : {}),
    }), signal),
  /** Discard the worktree changes of one file (the index is untouched). */
  gitDiscard: (scope: SessionScope, path: string, worktree?: string) =>
    call<{ ok: true }>('git.discard', gitPayload(scope, worktree, { path })),
  /** Revert one commit onto the current branch. */
  gitRevert: (scope: SessionScope, hash: string, worktree?: string) =>
    call<{ ok: true }>('git.revert', gitPayload(scope, worktree, { hash })),
  /** Cherry-pick one commit onto the current branch. */
  gitCherryPick: (scope: SessionScope, hash: string, worktree?: string) =>
    call<{ ok: true }>('git.cherry-pick', gitPayload(scope, worktree, { hash })),
  /**
   * One batch live-preview fetch for the whole Subagent tree. The payload is
   * the already-resolved topology ROOT (not a session scope); the host
   * enumerates descendants once and folds every child's newest process range
   * into the main agent's merged-activity summary.
   */
  subagentsLive: (rootSessionId: string, signal?: AbortSignal) =>
    call<SubagentLiveResult>('subagents.live', { rootSessionId }, signal),
  /**
   * The workflow runs of the whole tree, folded host-side from the
   * `tool-workflow/*` session events (the same four types the official
   * workflow-run panel folds). Empty when the tree never ran a workflow —
   * absence is the normal case, never an error.
   */
  workflowsList: (rootSessionId: string, signal?: AbortSignal) =>
    call<WorkflowsListResult>('workflows.list', { rootSessionId }, signal),
  /** Create one shared task on the root-led team. */
  teamsTaskCreate: (rootSessionId: string, req: TeamsTaskCreateRequest) =>
    writeTask('teams.taskCreate', { rootSessionId, ...req }),
  /** CAS-mutate one shared task; a stale revision yields `team-conflict`. */
  teamsTaskUpdate: (rootSessionId: string, req: TeamsTaskUpdateRequest) =>
    writeTask('teams.taskUpdate', { rootSessionId, ...req }),
  /** Create a Side Chat thread: a child session seeded with the parent's
   *  full log up to now. Empty question = immediate create (Codex-style):
   *  the thread opens empty, the first prompt carries the boundary. */
  sidechatStart: (sessionId: string, question?: string) =>
    call<{ childId: string }>('sidechat.start', { sessionId, question: question ?? '' }),
  /** Deliver one follow-up message to a Side Chat thread. */
  sidechatPrompt: (childId: string, text: string) =>
    call<{ accepted: true }>('sidechat.prompt', { childId, text }),
  /** Abort a Side Chat thread's running turn (queued work is preserved). */
  sidechatCancel: (childId: string) =>
    call<{ accepted: true }>('sidechat.cancel', { childId }),
  /** Release a Side Chat thread's live agent (history stays persisted). */
  sidechatDispose: (childId: string) =>
    call<{ accepted: true }>('sidechat.dispose', { childId }),
  /** Live state + agent identity (provider/model/preset) of a thread. */
  sidechatInfo: (childId: string) =>
    call<SidechatThreadInfo>('sidechat.info', { childId }),
  /** One transcript pull of a Side Chat thread: the thread's OWN events
   *  (the inherited seed is cut host-side and never crosses the wire).
   *  `afterSeq` narrows the response to the delta beyond it (poll tail).
   *  `live` is the thread's in-flight model deltas (DSH 0.1.5 publishes them
   *  outside the session log) — the CURRENT attempt on every pull, never a
   *  delta, so the caller replaces its live set instead of appending.
   *  `pending` is the thread's live UNCLAIMED inbox in claim order (all
   *  `next-step` entries, then the queued turns): the view renders those as
   *  pending bubbles, deduped by id against the durable `user/message` rows
   *  the claim later writes. */
  sidechatEvents: (childId: string, afterSeq?: number, signal?: AbortSignal) =>
    call<{ events: SidechatLogEvent[]; live: SidechatLiveEvent[]; pending: SidechatPendingInput[] }>('sidechat.events', {
      childId,
      ...(afterSeq !== undefined ? { afterSeq } : {}),
    }, signal),
  /** Drop one pending inbox message (no `messageId` = drop the whole queue).
   *  `removed` is how many the host actually took out; a cold thread answers
   *  `0` rather than failing. */
  sidechatDequeue: (childId: string, messageId?: string) =>
    call<{ accepted: true; removed: number }>('sidechat.dequeue', {
      childId,
      ...(messageId !== undefined ? { messageId } : {}),
    }),
  /** The host's own model catalog for the per-thread picker. `available:
   *  false` means no catalog was readable (headless or older host) — the
   *  picker then offers only "inherit the parent conversation". */
  sidechatModels: () =>
    call<SidechatModelCatalog>('sidechat.models', {}),
  /** Pin one Side Chat thread's model route (the host disables its own picker
   *  for subagent-origin sessions, so this is the only switch a side thread
   *  has). `reasoningEffort` is omitted unless chosen. */
  sidechatModel: (childId: string, provider: string, model: string, reasoningEffort?: string) =>
    call<{ accepted: true; selection: SidechatModelSelection }>('sidechat.model', {
      childId,
      provider,
      model,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    }),
  /**
   * The GLOBAL side-thread census — the HTTP FALLBACK: the hot path is the
   * ws threads channel's data push (the host computes and diffs the census
   * server-side from the reported roots), so the mounted view never calls
   * this; the route stays for degraded/diagnostic use and the specs. The
   * host reads every side-labeled child of these ROOT sessions straight from
   * the subagent tree. `rootIds` are the client list's top-level
   * sessions (`origin !== 'subagent'`, capped at 64 both ends).
   * `degraded: true` (no `subagents` service, or every root failed) means
   * "keep your store-derived groups"; the census failing never blanks the
   * history popover.
   */
  sidechatThreads: (rootIds: readonly string[], signal?: AbortSignal) =>
    call<SidechatThreadsResult>('sidechat.threads', { rootIds: [...rootIds] }, signal),
  /** Read the side card preferences (plugin-global, no session scope). */
  settingsGet: () =>
    call<{ value?: unknown; revision?: number; externalDisable?: boolean }>('settings.get', {}),
  /** Merge a patch into the side card preferences (revision-guarded). */
  settingsUpdate: (patch: Record<string, unknown>, expectedRevision?: number) =>
    call<{ value?: unknown; revision?: number }>('settings.update', {
      patch,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    }),
  /**
   * 「历史发送」：当前项目的跨会话用户发送记录，新→旧平铺分页（`cursor`
   * 翻页透传 {@link HistoryListResult.nextCursor}；`seeding` 翻转由 ws 的
   * `history-seed` 帧告知，客户端只在收尾后一次性补拉首页，不轮询）。宿主
   * 没有 persistence 服务时抛 503 `history-error`（页签内联降级提示）。
   * `scope:'session'` 只回 `sessionId` 那一场会话的记录（顶 tab 的「当前
   * 会话」视图）；缺省 `'project'` 是项目全量视图。`limit` 由客户端显式传
   * （当前会话 50 / 总发送历史 20），服务端默认值不动。
   */
  historyList: (payload: { sessionId?: string; scope?: 'session' | 'project'; cursor?: string; limit?: number } = {}) =>
    call<HistoryListResult>('history.list', payload),
  /** 「历史发送」注解库全量（评论/标签/关联组，记录 key → 注解）。 */
  historyAnnotationsGet: () =>
    call<HistoryAnnotations>('history.annotationsGet', {}),
  /** 归并一个「历史发送」注解写操作，返回写后的全量注解库。`commentAdd` /
   *  `groupCreate` 的 `id`/`time` 由服务端铸造（wire 负载不带）。 */
  historyAnnotationsUpdate: (op: HistoryAnnotationOpInput) =>
    call<HistoryAnnotations>('history.annotationsUpdate', { op }),
  /** External open for the file tree's "open with" menu. Remote SSH editor
   *  URLs are launched on the browser/client machine; reveal and local URLs
   *  keep using the host's platform opener. */
  openExternal,
  /* ── 「命令」开始页（commands.* 三条路由；服务端执行体见 src/commands-scan.ts） ── */

  /** 宿主环境信息（变量替换的 host 类内置变量取值；服务端缓存 ~60s）。 */
  commandsEnvInfo: () =>
    call<{ username: string; hostname: string; homedir: string; tmpdir: string }>('commands.envInfo', {}),
  /** 当前工作区的 git 分支与短提交（非仓库/无 HEAD 的字段为空串；缓存 ~30s）。 */
  commandsGitInfo: (scope: SessionScope, signal?: AbortSignal) =>
    call<{ branch: string; sha: string }>('commands.gitInfo', scopePayload(scope, {}), signal),
  /** 脚本规则的深度 glob 扫描：每条规则独立带回 matches/error/truncated。 */
  commandsScanScripts: (
    scope: SessionScope,
    rules: readonly { id: string; pattern: string }[],
    signal?: AbortSignal,
  ) =>
    call<{ scans: { id: string; matches: ScriptMatchRow[]; error?: string; truncated?: boolean }[] }>(
      'commands.scanScripts',
      scopePayload(scope, { rules: [...rules] }),
      signal,
    ),
  /**
   * 「执行历史」：本会话（当前 sessionId 的日志）里执行过的命令类工具调用
   * （bash/pwsh/exec_command/write_stdin/terminal_* 前缀），新→旧平铺，每行
   * 尽量带回结果文本 / workdir / env（仅当调用参数带 env；没有即「未记录」）。
   * 会话不存在/从未持久化时服务端回空列表（不报错），面板空态永远可渲染。
   */
  commandsExecHistory: (sessionId: string) =>
    call<{ rows: ExecCommandRow[]; truncated: boolean }>('commands.execHistory', { sessionId }),
  /**
   * 「用户执行日志」：命令页手动触发的 cmd-run 执行记录（op 分派：append /
   * update / list / clear）。append 回整行（含服务端铸造的 id，后续 update 的
   * 定位键）；list 回该 sessionId 的行（新→旧）。服务端持久化在插件 settings
   * 文档的 `pluginSettings['__cmdExecLog']` blob（src/exec-log.ts）。调用方
   * （上报路径）自行静默降级——路由失败只影响日志，不影响执行主流程。
   */
  commandsExecLog: (payload:
    | { op: 'append'; sessionId: string; source: ExecLogRow['source']; name: string; commandline: string; workdir?: string; outputTail?: string; truncated?: boolean }
    | { op: 'update'; id: string; status?: ExecLogRow['status']; exitCode?: number | null; finishedAt?: number | null; outputTail?: string | null; truncated?: boolean | null }
    | { op: 'list'; sessionId: string }
    | { op: 'clear'; sessionId: string }) =>
    call<ExecLogRow | { rows: ExecLogRow[]; capped: boolean }>('commands.execLog', payload),
}

/** Absolute URL of the media route for one path (images only). */
export function mediaUrl(scope: SessionScope, path: string): string {
  return fileUrl(scope, path, false)
}

/** Absolute URL of the download route: serves raw bytes (binary-safe) with
 *  `Content-Disposition: attachment`, so the browser saves the file. */
export function downloadUrl(scope: SessionScope, path: string): string {
  return fileUrl(scope, path, true)
}

/**
 * Start one archive build. The host fences the selection and returns an id
 * IMMEDIATELY — the system's `zip` (or `tar`) packs it into a temp file in the
 * background, polled through {@link api.archiveStatus}. `paths` are absolute
 * paths in the session's namespace (the same values `fsTree` / `downloadUrl`
 * take); `name` is a STEM, because the host appends the extension of the tool
 * it actually has and returns the final name with the id.
 */
export function archiveBuild(
  scope: SessionScope,
  paths: readonly string[],
  name: string,
): Promise<{ id: string; name: string; entries: number }> {
  return call<{ id: string; name: string; entries: number }>('archive.build', scopePayload(scope, { paths: [...paths], name }))
}

/** One archive build's state (the shape `archive.status` returns). */
export interface ArchiveBuildStatus {
  state: 'building' | 'ready' | 'error'
  /** Bytes written to the archive so far. */
  bytes: number
  /** Present only when `state === 'error'` (the tool's own stderr tail). */
  error?: string
}

/** Poll one archive build (its id came from {@link archiveBuild}). The session
 *  scope rides along exactly like `archive.build`: the host requires BOTH keys
 *  (`requireString(payload, 'id')` + `requireString(payload, 'sessionId')`), so
 *  a bare `{ id }` payload is refused with a 400 and the status is never read. */
export function archiveStatus(scope: SessionScope, id: string): Promise<ArchiveBuildStatus> {
  return call<ArchiveBuildStatus>('archive.status', scopePayload(scope, { id }))
}

/**
 * Absolute URL of one FINISHED archive's bytes (the `archive.status` result
 * must be `ready` first): GET /sidebar/archive?id=…&sessionId=… The session
 * scope rides along because the host answers only the session that built it.
 */
export function archiveDownloadUrl(scope: SessionScope, id: string): string {
  return hostRouteUrl(`sidebar/archive?${new URLSearchParams({ sessionId: scope.sessionId, id }).toString()}`).href
}

/** Shared URL builder for the /sidebar/file route (media vs download). */
function fileUrl(scope: SessionScope, path: string, download: boolean): string {
  const params = new URLSearchParams({ sessionId: scope.sessionId, path: resolveSidebarPath(scope.cwd, path) })
  if (scope.cwd !== undefined && scope.cwd !== '') params.set('cwd', scope.cwd)
  if (download) params.set('download', '1')
  return hostRouteUrl(`sidebar/file?${params.toString()}`).href
}

/**
 * Absolute URL of the HTML preview route (see html-route.ts): the path is
 * fully encoded so the previewed page's relative assets resolve back into
 * the same route with the session scope intact. The UNC marker is
 * platform-neutral — the host's requireAbsolute resolves the decoded
 * forward-slash `//server/share/...` form on both win32 and POSIX — so no
 * client-side platform signal is needed.
 */
export function htmlUrl(scope: SessionScope, path: string): string {
  return hostRouteUrl(encodeHtmlUrl(scope.sessionId, resolveSidebarPath(scope.cwd, path))).href
}

/** One session-phase read: whether the session is still blank (no messages). */
export interface SessionPhase {
  /** True while the session has neither a user nor an assistant message. */
  blank: boolean
}

/**
 * Read one session's blank phase. Blank sessions do not render the host's
 * session header, so the plugin's header-registered dock entry is unreachable
 * there (issue #698/#623) — the client uses this to render its fallback entry.
 * @param sessionId - the session to read.
 * @param signal - optional abort signal.
 * @returns the phase (`blank: false` when the session does not exist).
 */
export async function sessionPhase(sessionId: string, signal?: AbortSignal): Promise<SessionPhase> {
  return call<SessionPhase>('session.phase', { sessionId }, signal)
}
