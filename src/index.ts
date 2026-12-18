/**
 * dsh-better-sidebar host half: the /sidebar JSON API (explorer listing, file
 * read/write, git), the /sidebar/file media route (images), the /sidebar/html
 * preview route, the /sidebar/bundle lazy-chunk route (client code splits),
 * and the two WebSocket upgrades (sidebar_open pushes). Every route passes the same
 * browser-trust fence as the /api gateway — Host-header loopback or the
 * web runtime's `trustedHosts` (LAN IP literals sampled at boot plus
 * `--trusted-host` authorities), read per request from the live service
 * value so the fence tracks the same trust source the /api gateway derives
 * its list from.
 *
 * All operations are conversation-scoped: requests carry a sessionId and the
 * session's authoritative cwd comes from the session store.
 */
import { open, readFile, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, sep } from 'node:path'
import type { Stats } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { parse as parseYaml } from 'yaml'
import type { Context, SidebarHttpRequest, SidebarSessionEvent, SidebarSettingsService, SidebarWebRuntime } from './context-types.ts'
import {
  Config,
  resolveSidebarConfig,
  SIDEBAR_PREFS_DEFAULTS,
  SIDEBAR_PREFS_NS,
  type ResolvedSidebarConfig,
  type SidebarConfig,
  type SidebarPrefs,
} from './config.ts'
import { createProbeGate, listDirectory, messageOf, parentOf, requireAbsolute, rootLabel, type SidebarFsEntry } from './fs-tree.ts'
import { resolveSessionPath } from './session-path.ts'
import { createWorkspaceFile, mkdirWorkspaceEntry, renameWorkspaceEntry, removeWorkspaceEntry, writeWorkspaceText, writeWorkspaceUpload } from './fs-operations.ts'
import { startWorkspaceTransfer, onTransferUpdate, transferCancel, transferStatus, type TransferConflict, type TransferMode } from './fs-transfer.ts'
// `ensureWorkspacePath` stays for the WRITE destinations (archive selection,
// the write routes), which must keep their lexical meaning;
// the READ routes resolve through `resolveTargetCompat` below.
import { ensureWorkspacePath, pathExists, resolveTargetCompat } from './path-security.ts'
import { workspaceDirPrefixRemainder } from './workspace-prefix.ts'
import { searchFiles } from './fs-search.ts'
import { contentSearch } from './fs-content-search.ts'
import { resolveGitScope } from './git-scope.ts'
import { compileExcludePatterns, EXCLUDE_PATTERN_LIMIT, EXCLUDE_PATTERN_MAX_LENGTH } from './exclude-patterns.ts'
import { decodeHtmlUrl } from './html-route.ts'
import { isTrustedApiRequest } from './trust-fence.ts'
import { registerBundleRoute } from './bundle-route.ts'
import { createGitWatchHub } from './git-push.ts'
import { createFsJobsPushHub } from './fs-jobs-push.ts'
import { createSidechatPushHub, type SidechatPushHub } from './sidechat-push.ts'
import { createSessionPushHub } from './session-push.ts'
import { attachFeedSocket, type FeedChannelHandler } from './ws-feed.ts'
import { createFeedChannelHandlers } from './feed-channels.ts'
import { launchExternal } from './open-external.ts'
import { createArchiveTasks, respondArchiveDownload, type ArchiveTasks } from './archive-route.ts'
import * as git from './git.ts'
// The changes tab's git reads go through this process-local cache (HEAD-guarded
// answers, TTL + stale-while-revalidate for the worktree-content routes, LRU
// bound, in-flight dedupe). Wire protocol unchanged — same routes, payloads,
// response shapes. Mutating routes invalidate through the same module.
import { cachedGitRead, gitCacheKey, gitCacheRootOf, invalidateGitCacheFor } from './git-cache.ts'
// The cheap read-only git metadata reads (HEAD, current branch, discovery, the
// branch list) come from here: in-process `.git` reads with a CLI fallback. Its
// mode is installed below from the resolved config; the optional pure-JS
// provider seam stays dormant until a deployment installs one.
import { configureGitData } from './git-data.ts'
import { SettingsConflictError } from '@deepseek-ai/dsh-settings'
import { AgentOpenRegistry, registerOpenTool, type AgentOpenRequest } from './agent-opens.ts'
import { buildSubagentLiveApi, type SidebarSubagentLiveRoutes } from './subagent-live-route.ts'
import { buildTeamsApi, type SidebarTeamsRoutes } from './team-routes.ts'
import { buildWorkflowsApi, type SidebarWorkflowRoutes } from './workflow-routes.ts'
import { buildSidechatApi, sidechatThreadsCensus } from './sidechat-routes.ts'
import { buildPromptHistoryApi, type HistoryRoutes } from './prompt-history-routes.ts'
import { createExecLogApi } from './exec-log.ts'
import { PromptHistoryStore } from './prompt-history-persist.ts'
import { createPromptHistoryLive } from './prompt-history-live.ts'
import { createAssistantLiveBuffer, type AssistantLiveBuffer } from './assistant-live.ts'
import { readJsonBody, readTextBody, requireString, SidebarError, writeError, writeJson, writeOk } from './wire.ts'
import { streamFileToResponse } from './file-stream.ts'
import { readPersistedSession } from './session-store.ts'
import { listSessionHeadersCached, readPersistedSessionCached } from './session-cache.ts'
import { throttleChangesOps } from './changes-throttle.ts'
import { configureGitQueue } from './git-queue.ts'
import { collectSubtreeIds, mergeSubtreeEvents, type SubtreeEventPart } from './changes-subtree.ts'
import { BlockAssembler, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  buildCommitPrompt,
  cleanSuggestion,
  collectModelRoutes,
  defaultRouteOf,
  lowestReasoningEffortOf,
  modelEntryOf,
  normalizeLanguage,
  parseModelRoute,
  providerEntryOf,
  truncateDiff,
  type CommitModelRoute,
} from './commit-message.ts'
// Shared with the client's batch splitter: the two halves must agree on the
// row bound, so it lives in a dependency-free module both can import.
import { FS_TREES_MAX_PATHS } from './fs-batch.ts'
import { activeWorktreeRootOf } from './active-worktree.ts'
import { perf } from './perf-probe.ts'
import { decodeTextAs, decodeTextBytes, isWideEncoding, lastLineBreakEnd, type TextEncoding } from './text-encoding.ts'
import { MAX_EDITABLE_BYTES, PAGE_BYTES, WRITE_BODY_GUARD_BYTES } from './editor-limits.ts'
import { homedir as osHomedir, hostname as osHostname, tmpdir as osTmpdir, userInfo as osUserInfo } from 'node:os'
import { scanScriptsByRules } from './commands-scan.ts'
// 「执行历史」的纯折叠逻辑（框架自由；测试环境直接导入同一实现）。
import { extractExecCommandRows } from './command-history-extract.ts'
// Boot-window-safe effect / route-registration primitives（机制定论见
// boot-context.ts 头注：apply 在任何窗口都不得抛错——cordis _reload 捕获
// apply 抛错后强置 epoch=INACTIVE 且不回队 reload，fiber 永久停车，路由随
// 卸载注销成 404）。
import { safeAttach, safeEffect, safeInject, serviceReadyRegister, withTolerantEvents } from './boot-context.ts'
// 高频偏好独立存储挂接行（方案一）的处理器来源（rightbarOpenRatio/tocPinned
// 落 ~/.dsh/storages 独立 JSON，不再经 settings 缝——每次保存都会重写
// cordis.patch.yml 并触发插件加载器全量重载）。此文件含他人未提交改动，
// 除本 import 与下方 handler 表两行外勿动周边。
import { highfreqGet, highfreqUpdate } from './highfreq-store.ts'

export { Config }
export type { SidebarConfig, ResolvedSidebarConfig }
// Re-export the Context augmentation (`declare module '@deepseek-ai/cordis'`)
// so consumers `import type {} from 'dsh-better-sidebar'` and gain
// `ctx.betterSidebar`; the Context re-export below is the vendored cordis
// Context intersected with the structural service faces.
// Also re-export the service descriptor types so consumers can type their
// registerTab / registerFileViewer arguments without reaching into /client.
export type { Context } from './context-types.ts'
export type {
  BetterSidebarService,
  SidebarFileSavedEvent,
  TabDescriptor,
  TabComponentProps,
  FileViewerDescriptor,
  FileViewerProps,
  FileFetchStrategy,
} from './client/service.ts'
// The archive disposition helper is exercised directly by the archive specs:
// the RFC 5987 header shape is its own contract, testable without a mount.
export { contentDispositionOf } from './archive-route.ts'
/** Plugin identity for cordis.yml rows. */
export const name = 'dsh-better-sidebar'

/** Row bound of one `fs.trees` batch request (a mount/refresh sends what it
 *  shows, split into cap-sized batches by the client — see `fs-batch.ts`). */
export { FS_TREES_MAX_PATHS }

/** One level of an `fs.trees` batch: either a listing or that level's failure. */
export interface SidebarFsLevel {
  path: string
  entries: SidebarFsEntry[]
  truncated: boolean
  /** Present only when THIS level failed (the batch itself still succeeded). */
  error?: string
}

/* ── 「命令」开始页的 route 辅助（commands.envInfo / gitInfo / scanScripts） ── */

/** `commands.envInfo` 的缓存 TTL（~60s）。 */
const COMMANDS_ENV_TTL_MS = 60_000

/** envInfo 的缓存行（node:os 的四个取值在进程生命周期里实际不变）。 */
let commandsEnvCache: { at: number; value: { username: string; hostname: string; homedir: string; tmpdir: string } } | undefined

/** `commands.gitInfo` 的缓存 TTL（~30s）。 */
const COMMANDS_GIT_TTL_MS = 30_000

/** gitInfo 的按 cwd 缓存（LRU，上限 64 个工作区）。 */
const commandsGitCache = new Map<string, { at: number; value: { branch: string; sha: string } }>()

/** `commands.scanScripts` 单批的规则数上限。 */
const COMMANDS_SCAN_MAX_RULES = 32

/** 当前用户名（os.userInfo 在无 uid 的环境会 throw——降级 env）。 */
function commandsUsername(): string {
  try {
    return osUserInfo().username
  } catch {
    return process.env.USER ?? process.env.USERNAME ?? ''
  }
}

/**
 * Services required before mounting: the webserver routes, the session store,
 * and the tool registry. `webRuntime` / `webStartup` deliberately NOT listed:
 * DSH 0.2.1-alpha.1 replaced the `webRuntime` service with `webStartup`
 * (docs/upgrade-guide/v0.2.1-alpha.1/web-listener-trust-config), so a static
 * inject of either name parks this plugin forever on the deployment that
 * lacks it — the trust list is probed lazily per request instead
 * ({@link trustedHostsOf}).
 */
export const inject = ['webServer', 'sessions', 'tools']

/**
 * The deployment's bind-derived trust list (boot-sampled LAN literals plus
 * `--trusted-host` authorities), read lazily so both DSH generations work:
 * 0.2.1-alpha.1+ provides `webStartup`; 0.2.0-rc.x provided `webRuntime`.
 * Neither is in the static inject (see {@link inject}) — plain `ctx.get`
 * returns undefined for an unmounted optional service without parking the
 * fiber. No provider at all yields an empty list, which fails the fence
 * closed for non-loopback hosts (loopback keeps working — the local case).
 * Read per request: a replaced list takes effect without a plugin restart.
 * @param ctx - host plugin context.
 * @returns the live trust list, or [] when the deployment carries neither service.
 */
function trustedHostsOf(ctx: Context): readonly string[] {
  const startup = ctx.get('webStartup') as SidebarWebRuntime | undefined
  if (startup !== undefined && Array.isArray(startup.trustedHosts)) return startup.trustedHosts
  const runtime = ctx.get('webRuntime') as SidebarWebRuntime | undefined
  if (runtime !== undefined && Array.isArray(runtime.trustedHosts)) return runtime.trustedHosts
  return []
}

/** Content types for the media route, by extension. */
const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.pdf': 'application/pdf',
  '.html': 'text/html',
  '.htm': 'text/html',
}

/** Content type served by /sidebar/file (binary-safe fallback for unknowns). */
export function mediaTypeForPath(path: string): string {
  return MEDIA_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * Validate one git-domain cwd / repository root the way {@link requireAbsolute}
 * validates a local one — plus the `ssh://<alias>/<path>` spelling a remote
 * workspace session carries (a dsh-ssh-workspace mount; node's own notion of
 * absolute cannot see it). Local paths keep requireAbsolute's exact shape
 * (resolve + the same error); a remote spelling passes through lexically
 * trimmed, never `resolve()`d — that would fold the scheme onto the host's
 * own filesystem. Narrowly scoped to the git routes' session cwd and selected
 * repository: the fs tree keeps requiring locally-absolute paths.
 */
function requireGitPath(path: string): string {
  if (git.isRemoteWorkspaceCwd(path)) return path.replace(/\/+$/, '')
  return requireAbsolute(path)
}

/**
 * Resolve a session's authoritative working directory. The attached session
 * header wins; while the session is still hydrating from persistence (the
 * web client attaches the current conversation a moment after page load, so
 * the very first sidebar requests can arrive detached) the caller's own
 * list-summary cwd is used; the session-persistence index is queried as a
 * last resort for cold (not-yet-attached) sessions so a detached first
 * request still resolves the correct project instead of the host process
 * cwd (which on Windows is the DSH source root after `dsh.cmd`'s `pushd`,
 * causing every user-project path to be misclassified as "outside
 * workspace"). The host process cwd is the FINAL fallback for deployments
 * without persistence (tests / stripped-down hosts); production always
 * provides persistence, so the bug-fix path (header → client → persistence)
 * always resolves the real session cwd before reaching it.
 */
async function sessionCwdOf(ctx: Context, sessionId: string, clientCwd?: string): Promise<string> {
  const session = ctx.sessions.get(sessionId)
  const headerCwd = session?.header.cwd
  if (headerCwd !== undefined && headerCwd !== '') return headerCwd
  if (clientCwd !== undefined && clientCwd !== '') {
    try {
      return requireGitPath(clientCwd)
    } catch {
      throw new SidebarError('bad-request', `invalid working directory "${clientCwd}"`)
    }
  }
  const persistence = ctx.get('sessionPersistence')
  if (persistence !== undefined) {
    const persisted = await readPersistedSession(persistence, sessionId)
    const metaCwd = persisted.header.cwd
    if (metaCwd !== undefined && metaCwd !== '') {
      try {
        return requireGitPath(metaCwd)
      } catch {
        throw new SidebarError('bad-request', `invalid working directory "${metaCwd}"`)
      }
    }
  }
  return process.cwd()
}

/** Optional repository selected by the Git panel when cwd is a container. */
function selectedRepoOf(payload: unknown): string | undefined {
  const record = payload as { repoRoot?: unknown }
  if (record.repoRoot === undefined) return undefined
  return requireGitPath(requireString(payload, 'repoRoot'))
}

/**
 * One content-search wire list (`include` / `exclude`): strings only, each
 * trimmed, capped like the pattern compiler the host classifies them with —
 * past {@link EXCLUDE_PATTERN_LIMIT} entries the rest is dropped, an entry
 * longer than {@link EXCLUDE_PATTERN_MAX_LENGTH} (or empty) is dropped.
 * Silent degradation, not a 400: a malformed entry must never break the
 * search, exactly like a malformed exclude pattern never breaks the tree.
 */
function sidebarEntryListOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (out.length >= EXCLUDE_PATTERN_LIMIT) break
    if (typeof item !== 'string') continue
    const entry = item.trim()
    if (entry === '' || entry.length > EXCLUDE_PATTERN_MAX_LENGTH) continue
    out.push(entry)
  }
  return out
}

/** One required 1-based line number of a `git blame -L` request. */
function requireLineNumber(payload: unknown, key: string): number {
  const value = (payload as Record<string, unknown> | null)?.[key]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new SidebarError('bad-request', `"${key}" must be a positive integer line number`)
  }
  return value
}

/**
 * Resolve a relative path an EDITOR surface carried (the file tree, the
 * editor buffer, and `fs.read`, which the untracked-diff fallback reads
 * through): the session-relative interpretation wins when it names an
 * existing path, with the repository root as the fallback. Git's
 * status/diff ROWS deliberately do NOT come through here — they are
 * repository-root-relative by construction, see {@link resolveStatusPath}.
 *
 * Between the two sits the workspace-dir-prefix compatibility (chat links
 * spell `my-ai/dsh/…` under a cwd whose last segment is `my-ai`): an
 * EXISTENCE-GATED probe of the stripped spelling, tried only after the
 * literal session-relative reading missed. The probe lives here — the one
 * layer that can stat — never in a purely lexical one.
 */
async function resolveGitPath(cwd: string, raw: string, selected?: string): Promise<string> {
  // A remote workspace resolves LEXICALLY: node cannot stat the remote paths
  // (no existence-gated probes, no local `join` — it would fold the `ssh://`
  // scheme into a meaningless host path), so a session-relative raw joins the
  // session cwd's own spelling and an absolute/remote one passes through. The
  // workspace-dir-prefix compatibility is a local chat-link shape and does
  // not apply; git.ts lowers the `ssh://` result to the remote-native
  // pathspec at the spawn boundary.
  if (git.isRemoteWorkspaceCwd(cwd)) {
    if (git.isRemoteWorkspaceCwd(raw) || isAbsolute(raw)) return requireGitPath(raw)
    return requireGitPath(`${cwd.replace(/\/+$/, '')}/${raw}`)
  }
  if (isAbsolute(raw)) {
    // Absolute: verbatim, unless the target is a client-prejoined
    // `<cwd>/basename(cwd)/…` spelling that misses while the stripped one
    // exists (same compatibility, one join deeper).
    const direct = requireAbsolute(resolveSessionPath(cwd, raw))
    const remainder = workspaceDirPrefixRemainder(cwd, raw)
    if (remainder === undefined || await pathExists(direct)) return direct
    const alternate = requireAbsolute(join(cwd, remainder))
    return (await pathExists(alternate)) ? alternate : direct
  }
  // Prefer the session-relative interpretation when it names an existing
  // path. Git status reports repository-root-relative names, but the sidebar
  // security boundary is the session workspace; this preference keeps files
  // inside a nested session readable without reopening the repository root.
  const sessionPath = requireAbsolute(join(cwd, raw))
  if (await pathExists(sessionPath)) return sessionPath
  // The prefixed spelling probes only after the literal reading missed, so a
  // real same-named subdirectory keeps winning (see workspace-prefix.ts).
  const remainder = workspaceDirPrefixRemainder(cwd, raw)
  if (remainder !== undefined) {
    const strippedPath = requireAbsolute(join(cwd, remainder))
    if (await pathExists(strippedPath)) return strippedPath
  }
  const root = await git.repoRoot(cwd, selected).catch(() => cwd)
  return requireAbsolute(join(root, raw))
}

/** Max providers / per-provider models the `git.models` catalog answers with.
 *  The catalog only feeds the Git card's pinned-model dropdown, so a huge
 *  deployment still resolves to a bounded, fast reply. */
const MODEL_CATALOG_PROVIDER_LIMIT = 20
const MODEL_CATALOG_MODEL_LIMIT = 50

/** The Git card's plugin-owned settings key holding the pinned
 *  `provider/model` route ('' or absent = follow the conversation). */
const COMMIT_MODEL_SETTING_KEY = 'commitModel'

/**
 * The provider/model route the user PINNED for commit-message generation
 * (the Git card's settings write `pluginSettings.git.commitModel`). Absent,
 * empty or malformed means "follow the conversation" — a bad value must
 * never lock the feature out, it falls back.
 */
function pinnedCommitRouteOf(getSettings: () => SidebarSettingsFace | undefined): CommitModelRoute | undefined {
  const value = getSettings()?.get().value
  if (value === null || typeof value !== 'object') return undefined
  const pluginSettings = (value as { pluginSettings?: unknown }).pluginSettings
  if (pluginSettings === null || typeof pluginSettings !== 'object') return undefined
  const blob = (pluginSettings as Record<string, unknown>).git
  if (blob === null || typeof blob !== 'object') return undefined
  return parseModelRoute((blob as Record<string, unknown>)[COMMIT_MODEL_SETTING_KEY])
}

/** The git queue's global concurrency, user-configured through the Git tab's
 *  settings panel (`pluginSettings.git.maxConcurrent`, 1-4; absent/invalid =
 *  undefined = keep the queue default of 1). One number covers EVERY
 *  workspace and session on purpose: the queue exists because git batches
 *  starve the host's single event loop, and that budget is process-wide, not
 *  per-checkout — a per-workspace setting would just re-create the storm by
 *  addition. */
function gitQueueMaxConcurrentOf(getSettings: () => SidebarSettingsFace | undefined): number | undefined {
  const value = getSettings()?.get().value
  if (value === null || typeof value !== 'object') return undefined
  const pluginSettings = (value as { pluginSettings?: unknown }).pluginSettings
  if (pluginSettings === null || typeof pluginSettings !== 'object') return undefined
  const blob = (pluginSettings as Record<string, unknown>).git
  if (blob === null || typeof blob !== 'object') return undefined
  const raw = (blob as Record<string, unknown>).maxConcurrent
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
}

/** The logger subset the git queue needs: `ctx.logger`'s `info`/`warn`. */
type GitQueueLogger = {
  info?(message: string, ...args: unknown[]): void
  warn?(message: string, ...args: unknown[]): void
}

/** Call one logger method WITH its receiver still attached. cordis's
 *  `LoggerService` implements `info`/`warn`/`error`/`debug` as
 *  `function (...args) { return this()[type](...args) }`, so a method torn off
 *  the object (`logger?.warn`) throws `TypeError: this is not a function` the
 *  moment it runs. That throw used to land inside the git queue's completion
 *  callback (git-queue startSlot → its `.then`), where it rejected the queue's
 *  own settle chain and took the WHOLE host process down, so this stays a
 *  one-way side channel: a missing logger, a missing method and a throwing
 *  method are all swallowed here (reported on stderr — never through the
 *  logger that just failed) and can never decide whether a git job settles. */
function logThroughReceiver(
  logger: GitQueueLogger | undefined,
  level: 'info' | 'warn',
  message: string,
  ...args: unknown[]
): void {
  if (logger === undefined) return
  const method = level === 'warn' ? logger.warn : logger.info
  if (typeof method !== 'function') return
  try {
    method.call(logger, message, ...args)
  } catch (error) {
    // 不能借用刚刚失败的 logger 记录：直接走 stderr，带上模块标签/日志等级/原因。
    console.error('[dsh-better-sidebar] git queue log line dropped (logger.%s threw):', level, error)
  }
}

/** Push the user's configured concurrency into the queue (clamped inside).
 *  Called at settings-face mount and again after every `settings.update`, so
 *  a change lands WITHOUT a host restart or a page reload. A missing logger
 *  keeps the queue's slow/timeout lines silent, never breaks the queue. */
export function applyGitQueueConfig(
  getSettings: () => SidebarSettingsFace | undefined,
  logger?: GitQueueLogger,
): void {
  const raw = gitQueueMaxConcurrentOf(getSettings)
  const applied = configureGitQueue({
    ...(raw !== undefined ? { maxConcurrent: raw } : {}),
    emit: (level, message) => { logThroughReceiver(logger, level, '%s', message) },
  })
  if (raw !== undefined) logThroughReceiver(logger, 'info', 'dsh-better-sidebar: git queue concurrency = %d', applied)
}

/**
 * The provider/model route the CURRENT conversation runs on, read without
 * spawning anything: the live agent's own options are authoritative, and a
 * session that has not attached yet still carries its newest `request/header`
 * event (the record the agent loop writes). Undefined while neither is
 * available — a cold conversation with no request yet has no route to follow.
 */
function conversationModelRoute(ctx: Context, sessionId: string): CommitModelRoute | undefined {
  const agents = ctx.get('agents') as { get(id: string): { options?: { provider?: unknown; model?: unknown } } | undefined } | undefined
  const options = agents?.get(sessionId)?.options
  if (options !== undefined
    && typeof options.provider === 'string' && options.provider !== ''
    && typeof options.model === 'string' && options.model !== '') {
    return { provider: options.provider, model: options.model }
  }
  const events = ctx.sessions.get(sessionId)?.snapshotEvents()
  // The newest route, through the same `request/header` reader the picker's
  // candidate list uses — the shape is parsed in exactly one place.
  return events === undefined ? undefined : collectModelRoutes(events, 1)[0]
}

/**
 * The harness's DEFAULT model route (settings namespace `agent-default-model`):
 * the route a brand-new conversation would use, so the suggestion still works
 * on a session that has not sent its first message (no `request/header` yet)
 * and in a deployment whose LLM adapters advertise no catalog.
 */
function defaultModelRoute(ctx: Context): CommitModelRoute | undefined {
  const service = ctx.get('agentDefaultModel') as { currentSelection(): unknown } | undefined
  return defaultRouteOf(service?.currentSelection())
}

/** Output budget of one suggestion: enough for a subject plus a short body,
 *  and (with reasoning pinned to the lowest level) no more. */
const SUGGEST_MAX_TOKENS = 512

/** Hard deadline of one suggestion (the panel shows the model as busy while
 *  it runs, so a stalled provider must not leave it spinning forever). */
const SUGGEST_TIMEOUT_MS = 30_000

/**
 * The reasoning effort to request for one route: the LOWEST the model
 * advertises, or undefined when it advertises none. A one-line commit message
 * needs no deliberation, while a high default (the DeepSeek adapter defaults
 * to `high` unless the connection says otherwise) both delays the answer and
 * can consume the whole output budget, yielding an empty message.
 */
async function commitReasoningEffort(
  llm: LlmServiceFace,
  route: CommitModelRoute,
): Promise<string | undefined> {
  if (llm.resolveModelInfo === undefined) return undefined
  const info = await Promise.resolve(llm.resolveModelInfo(route.provider, route.model))
    .catch(() => undefined)
  return lowestReasoningEffortOf((info as { reasoning?: { efforts?: unknown } } | undefined)?.reasoning?.efforts)
}

/** The LLM service surface this route uses (all optional: the service is a
 *  harness surface the plugin deliberately does not depend on). */
interface LlmServiceFace {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
  resolveModelInfo?(provider: string, model: string): Promise<unknown>
}

/**
 * One generation stream through the harness LLM service. The service is not
 * injected (the plugin must not require it), so it is read through `ctx.get`
 * and checked: a deployment without the LLM surface gets a clean 503 instead
 * of a TypeError. Chunks are assembled with the harness's own BlockAssembler
 * — the same chunk-to-message algorithm the agent loop uses.
 */
async function streamCommitMessage(
  ctx: Context,
  route: CommitModelRoute,
  system: string,
  user: string,
): Promise<string> {
  const llm = ctx.get('llm') as LlmServiceFace | undefined
  if (llm === undefined) {
    throw new SidebarError('git-suggest-error', 'the harness LLM service is unavailable', 503)
  }
  // Reasoning capability is read from the model itself: requesting an effort
  // a non-reasoning model does not support is rejected by the harness
  // (UNSUPPORTED_REASONING_EFFORT), so the field is omitted in that case.
  const effort = await commitReasoningEffort(llm, route)
  const assembler = new BlockAssembler()
  try {
    for await (const chunk of llm.stream({
      provider: route.provider,
      model: route.model,
      messages: [createUserMessage({
        content: [{ type: 'text', text: user }],
        // The plugin's producer-owned source kind (0.1.7 removed the shared
        // `plugin` catch-all): see SIDE_INJECTION_SOURCE_KIND.
        source: { kind: 'plugin:dsh-better-sidebar' },
      })],
      system,
      maxTokens: SUGGEST_MAX_TOKENS,
      signal: AbortSignal.timeout(SUGGEST_TIMEOUT_MS),
      ...(effort === undefined ? {} : { reasoningEffort: effort as GenerateOptions['reasoningEffort'] }),
    })) {
      assembler.push(chunk)
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new SidebarError(
        'git-suggest-error',
        `the model did not answer within ${Math.round(SUGGEST_TIMEOUT_MS / 1000)}s`,
        504,
      )
    }
    throw error
  }
  const message = cleanSuggestion(assembler.blocks()
    .map(block => (block.type === 'text' ? block.text : ''))
    .join(''))
  if (message === '') {
    // The finish reason separates "the model stopped without text" (often a
    // reasoning model that spent its budget thinking) from a transport
    // failure, so the panel's error line stays actionable.
    const finish = (assembler.finish as { kind?: unknown } | undefined)?.kind
    throw new SidebarError(
      'git-suggest-error',
      `the model returned an empty message (finish=${typeof finish === 'string' ? finish : 'unknown'})`,
      500,
    )
  }
  return message
}

/**
 * Resolve a path a git status/diff ROW carried: the changes tree's rows and
 * every action they offer (the inline diff preview, and the destructive
 * discard). Git prints those paths RELATIVE TO THE REPO TOP LEVEL, which may
 * sit above the session cwd, and the client forwards them verbatim — so a
 * relative name ALWAYS joins the repository root. Joining the session cwd
 * first instead hit a same-named file in the subdirectory the session sits
 * in (#765: `git.discard` on the row `README.md` restored the `pkg/README.md`
 * one level down and left the root `README.md` — the file the row names —
 * dirty). Absolute paths pass through; a cwd outside any repository falls
 * back to itself, where the git command fails exactly as it did before.
 */
async function resolveStatusPath(cwd: string, raw: string, selected?: string): Promise<string> {
  // A remote workspace resolves LEXICALLY (the session cwd is an `ssh://`
  // spelling): the relative row joins the repository root's own spelling —
  // git.ts lowers the result to the remote-native pathspec at the spawn
  // boundary — and an already-absolute (native or remote) raw passes through.
  if (git.isRemoteWorkspaceCwd(cwd)) {
    if (git.isRemoteWorkspaceCwd(raw) || isAbsolute(raw)) return requireGitPath(raw)
    const root = await git.repoRoot(cwd, selected).catch(() => cwd)
    return requireGitPath(git.isRemoteWorkspaceCwd(root) ? `${root.replace(/\/+$/, '')}/${raw}` : raw)
  }
  if (isAbsolute(raw)) return requireAbsolute(resolveSessionPath(cwd, raw))
  const root = await git.repoRoot(cwd, selected).catch(() => cwd)
  return requireAbsolute(join(root, raw))
}

/**
 * Resolve a git-domain path that later reaches the FILESYSTEM seam
 * (`ensureWorkspacePath`) or a git pathspec: on a remote workspace the
 * resolver's `ssh://` result is already absolute in its own namespace and
 * lexically clean — the local normalizer would fold the scheme (it joins a
 * non-absolute-looking spelling onto the host fs) — so it passes through
 * untouched; local results keep the exact resolution they always had.
 */
function resolveGitTarget(cwd: string, resolved: string): Promise<string> {
  return git.isRemoteWorkspaceCwd(resolved) ? Promise.resolve(resolved) : ensureWorkspacePath(cwd, resolved)
}

/** How many leading bytes a binary read returns for client-side detect sniffing. */
const READ_HEAD_LIMIT = 4096

/**
 * `stat` one path for a raw byte route, turning an unreadable path into the
 * route's own error shape.
 *
 * A bare `stat` rejection escaped as a 500 "internal", which reads as a plugin
 * fault; a file the user asked for that does not exist (or cannot be read) is
 * a 400 with a usable message. The streaming helper opens the file BEFORE
 * committing the response for the same reason — the error has to stay
 * deliverable.
 */
async function statFileForRoute(path: string): Promise<Stats> {
  return await stat(path).catch((error: unknown) => {
    throw new SidebarError(
      'fs-error',
      `cannot read "${path}": ${error instanceof Error ? error.message : String(error)}`,
      400,
    )
  })
}

/** One file read, in the shape the client's viewer dispatch consumes. */
export type SidebarReadResult =
  | { kind: 'text'; content: string; size: number; mtimeMs: number }
  | { kind: 'binary'; size: number; mtimeMs: number; head: string }
  | { kind: 'too-large'; size: number; mtimeMs: number; head: string }

/**
 * Read one file for the editor host.
 *
 * Three outcomes, and the size policy is deliberately about EDITING rather
 * than about transfer:
 *
 * - at or below {@link MAX_EDITABLE_BYTES}: the whole document (or the binary
 *   verdict + a 4 KiB sniff head);
 * - above it: `too-large`, carrying only the 4 KiB head. The client answers it
 *   with the read-only paged preview, and the head still lets a `detect`-based
 *   third-party viewer claim the file — which is also what keeps the binary
 *   path (images, office documents) intact for a file of any size.
 *
 * There is no truncation outcome any more. The old capped read handed the
 * editor a partial document it could neither trust nor save (issue #732);
 * "too big to edit" is now its own state instead of a quietly damaged one.
 *
 * Text encoding is detected before the NUL-based binary verdict, so UTF-16 /
 * UTF-32 / GBK text stays text.
 */
async function readText(path: string): Promise<SidebarReadResult> {
  const info = await stat(path).catch((error: unknown) => {
    throw new SidebarError('fs-error', `cannot read "${path}": ${error instanceof Error ? error.message : String(error)}`, 400)
  })
  if (info.isDirectory()) {
    throw new SidebarError('fs-error', `"${path}" is a directory`, 400)
  }
  const size = info.size
  const oversized = size > MAX_EDITABLE_BYTES
  const handle = await open(path, 'r').catch((error: unknown) => {
    throw new SidebarError('fs-error', `cannot read "${path}": ${error instanceof Error ? error.message : String(error)}`, 400)
  })
  try {
    // An over-limit file still yields its first bytes: that is what decides
    // text-vs-binary and what feeds the client's content sniffer.
    const window = oversized ? READ_HEAD_LIMIT : size
    const buffer = Buffer.alloc(window)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const slice = buffer.subarray(0, bytesRead)
    const decoded = decodeTextBytes(slice, oversized)
    if (decoded === null) {
      return {
        kind: 'binary',
        size,
        mtimeMs: info.mtimeMs,
        head: slice.subarray(0, Math.min(slice.length, READ_HEAD_LIMIT)).toString('base64'),
      }
    }
    if (oversized) {
      return {
        kind: 'too-large',
        size,
        mtimeMs: info.mtimeMs,
        head: slice.toString('base64'),
      }
    }
    return { kind: 'text', content: decoded.content, size, mtimeMs: info.mtimeMs }
  } finally {
    await handle.close()
  }
}

/**
 * The WIDE encoding a file was found to use, per (path, size, mtime) triple.
 *
 * Only wide encodings (UTF-16/UTF-32) are memoized, and that is the whole
 * point: a page window that happens to contain no NUL bytes cannot tell wide
 * text from byte-oriented text, so a later window of a UTF-16 document must
 * not be allowed to re-decide. Byte-oriented encodings (UTF-8 / GBK / GB18030)
 * are deliberately NOT memoized — a long ASCII prefix sniffs as UTF-8 while a
 * later GBK window sniffs as GBK, and decoding each window on its own terms is
 * what recovers the right text for both. (That is safe because pages are
 * line-aligned: 0x0A can be neither a UTF-8 continuation byte nor a GBK trail
 * byte, so a window boundary never splits a character.)
 *
 * The size+mtime in the key drops the entry the moment the file changes.
 */
const wideEncodingCache = new Map<string, TextEncoding>()
/** Bound on {@link wideEncodingCache} (a paged read is a handful of entries). */
const PAGE_ENCODING_CACHE_MAX = 64

/** One page of a large text file: whole lines, plus where to continue. */
interface ReadPageResult {
  kind: 'text'
  text: string
  offset: number
  nextOffset: number
  eof: boolean
  size: number
  mtimeMs: number
  encoding: TextEncoding
}

/**
 * Read one byte window of a text file, trimmed back to the last newline so a
 * page is a whole number of lines — and, for a JSONL file, a whole number of
 * records.
 *
 * A window with no newline at all (one line longer than {@link PAGE_BYTES}) is
 * returned untrimmed: the client stitches consecutive pages back together and
 * gives up on a single record past its own bound.
 *
 * @param path - absolute, already resolved path.
 * @param offset - byte offset to start at (`0` for the first page).
 * @throws {SidebarError} fs-error for an unreadable path or a bad offset.
 */
async function readPage(path: string, offset: number): Promise<ReadPageResult> {
  const info = await stat(path).catch((error: unknown) => {
    throw new SidebarError('fs-error', `cannot read "${path}": ${error instanceof Error ? error.message : String(error)}`, 400)
  })
  if (info.isDirectory()) {
    throw new SidebarError('fs-error', `"${path}" is a directory`, 400)
  }
  const size = info.size
  if (offset >= size) {
    return {
      kind: 'text',
      text: '',
      offset,
      nextOffset: size,
      eof: true,
      size,
      mtimeMs: info.mtimeMs,
      encoding: 'utf8',
    }
  }
  const handle = await open(path, 'r').catch((error: unknown) => {
    throw new SidebarError('fs-error', `cannot read "${path}": ${error instanceof Error ? error.message : String(error)}`, 400)
  })
  try {
    const length = Math.min(PAGE_BYTES, size - offset)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, offset)
    let slice = buffer.subarray(0, bytesRead)
    let nextOffset = offset + bytesRead
    const cacheKey = `${path}\u0000${size}\u0000${info.mtimeMs}`
    const locked = wideEncodingCache.get(cacheKey)
    if (nextOffset < size) {
      // Trim back to a line break so a page is a whole number of lines — and,
      // for JSONL, a whole number of records. Judged in the encoding's own
      // character width, because a naive byte search for 0x0A cuts UTF-16
      // characters in half (see lastLineBreakEnd). A window with no break at
      // all is returned untrimmed and stitched by the client.
      const lastBreak = lastLineBreakEnd(slice, locked ?? 'utf8')
      if (lastBreak >= 0) {
        slice = slice.subarray(0, lastBreak)
        nextOffset = offset + lastBreak
      }
    }
    const decoded = decodeTextBytes(slice, true)
    let encoding: TextEncoding
    let text: string
    if (locked !== undefined) {
      // A wide encoding the file already proved. Only offset 0 can carry a
      // BOM, and decodeTextBytes is the one that strips it, so page 0 keeps its
      // result while every later page decodes BOM-less under the locked verdict.
      encoding = locked
      text = offset === 0 && decoded !== null ? decoded.content : decodeTextAs(slice, locked)
    } else {
      encoding = decoded?.encoding ?? 'utf8'
      text = decoded?.content ?? decodeTextAs(slice, 'utf8')
      if (decoded !== null && isWideEncoding(decoded.encoding)) {
        if (wideEncodingCache.size >= PAGE_ENCODING_CACHE_MAX) {
          const oldest = wideEncodingCache.keys().next()
          if (!oldest.done) wideEncodingCache.delete(oldest.value)
        }
        wideEncodingCache.set(cacheKey, decoded.encoding)
      }
    }
    return {
      kind: 'text',
      text,
      offset,
      nextOffset,
      eof: nextOffset >= size,
      size,
      mtimeMs: info.mtimeMs,
      encoding,
    }
  } finally {
    await handle.close()
  }
}

/** One API method dispatch table entry. */
type ApiMethod = (payload: unknown) => Promise<unknown> | unknown

/**
 * The live face of the side card settings namespace, bound to the settings
 * service when it is mounted. The DSH settings RPC domain only serves
 * allowlisted namespaces (api-proxy exposedNamespaces), so the client reads
 * and writes THIS namespace through the plugin's own fenced /sidebar routes,
 * which call the seam in-process — no configuration-client gate involved.
 */
export interface SidebarSettingsFace {
  /** The current resolved value + revision (undefined while the settings service is absent). */
  get(): { value?: unknown; revision?: number }
  /**
   * Whether the dsh-web-ui family's aionui-panel has been selected as the
   * right-panel provider (the `aionui-panel` settings namespace resolves
   * `rightPanel: 'aionui-panel'`). While true the sidebar must not mount —
   * the two right panels are mutually exclusive. False when the namespace is
   * absent (no aionui installed) or the provider is anything else.
   */
  externalDisable(): boolean
  /** Merge a patch (revision-guarded) and return the fresh resolved view. */
  update(patch: Record<string, unknown>, expectedRevision?: number): Promise<{ value?: unknown; revision?: number }>
}

function buildApi(
  ctx: Context,
  resolved: ResolvedSidebarConfig,
  getSettings: () => SidebarSettingsFace | undefined,
  assistantLive: AssistantLiveBuffer,
  archiveTasks: ArchiveTasks,
  historyApi: HistoryRoutes,
  sidechatPush: SidechatPushHub,
): Record<string, ApiMethod> {
  const cwdOf = async (payload: unknown, opts?: { fresh?: boolean }): Promise<{ sessionId: string; cwd: string }> => {
    const sessionId = requireString(payload, 'sessionId')
    const record = payload as { cwd?: unknown } | null
    const clientCwd = typeof record?.cwd === 'string' && record.cwd !== '' ? record.cwd : undefined
    return {
      sessionId,
      cwd: await activeWorktreeRootOf(ctx, sessionId, await sessionCwdOf(ctx, sessionId, clientCwd), opts),
    }
  }
  /** Resolve the optional Git-panel checkout selector against the selected
   * session repository. Unlike `cwd`, `worktree` is never trusted directly. */
  const gitCwdOf = async (payload: unknown): Promise<{ sessionId: string; cwd: string }> => {
    const base = await cwdOf(payload)
    const record = payload as { worktree?: unknown } | null
    const requested = typeof record?.worktree === 'string' && record.worktree !== '' ? record.worktree : undefined
    if (requested === undefined) return base
    // A container workspace is not itself a repository. Validate the checkout
    // against the selected child (or the default discovered repository), just
    // as the inventory does, before accepting the requested worktree path.
    const root = await git.repoRoot(base.cwd, selectedRepoOf(payload))
    return { sessionId: base.sessionId, cwd: await git.resolveWorktree(root, requested) }
  }
  // Subagent live previews: one batch request instead of N per-child
  // `subagents.history` calls. The route degrades to a 503 when the host
  // subagent runtime is absent (the page has no topology to show anyway).
  const subagentLiveApi: SidebarSubagentLiveRoutes = buildSubagentLiveApi(ctx)
  // Workflow runs: no service registry exists in DSH (runs are
  // holder-owned), so the route folds the `tool-workflow/*` session events
  // the tool's recorder appends — the same four types the official panel
  // folds in the browser. A deployment that never runs workflows simply
  // returns an empty list (absence is normal, never an error).
  const workflowsApi: SidebarWorkflowRoutes = buildWorkflowsApi(ctx)
  // Agent Teams (experimental layer): the routes degrade structurally —
  // service absent → `{available:false}` and the client hides the block;
  // the tree root leading no team → `{team:null}`. Mutations ride the
  // service's own CAS result union (conflicts stay distinct).
  const teamsApi: SidebarTeamsRoutes = buildTeamsApi(ctx)
  // Prompt history (历史发送): reads never persist anything — records fold
  // fresh from the session logs per request; only the annotations
  // (comments/tags/related groups) own a JSON file. Degrades per
  // src/prompt-history-routes.ts (no list capability → the current session).
  // 用户执行日志（commands.execLog）：读改写插件 settings 文档的
  // `pluginSettings['__cmdExecLog']` blob，本模块自带串行写队列（见
  // src/exec-log.ts）。
  const execLogApi = createExecLogApi(getSettings)
  return {
    'session.phase': async (payload) => {
      const perfStartedAt = perf.enabled ? performance.now() : 0
      const sessionId = requireString(payload, 'sessionId')
      const session = ctx.sessions.get(sessionId)
      if (session === undefined) {
        if (perf.enabled) perf.span('session.phase', performance.now() - perfStartedAt, { sessionId, events: 0, blank: false, missing: true })
        return { blank: false }
      }
      // 与宿主会话列表投影同一规则：日志里没有 user/assistant message 即 blank ——
      // blank 会话里宿主不渲染会话头，插件挂在 header.utilities 的入口随之不可达，
      // 客户端据该字段把入口补到右上角（issue #698 / #623）。
      const snapshot = session.snapshotEvents()
      const blank = !snapshot
        .some((event) => event.type === 'user/message' || event.type === 'assistant/message')
      // The event count is the cost signal (a full log scan every resolve);
      // it rides THIS span because the snapshot is taken exactly once here.
      if (perf.enabled) perf.span('session.phase', performance.now() - perfStartedAt, { sessionId, events: snapshot.length, blank })
      return { blank }
    },
    'session.cwd': async (payload) => {
      const perfStartedAt = perf.enabled ? performance.now() : 0
      // `fresh: true` rides the push path: the session push hub resolves a cwd
      // frame's answer through THIS route (see the resolver below), and a
      // client answering a bare legacy frame re-asks with fresh — both are the
      // explicit "the root moved" signal, so they skip the 3s TTL cache the
      // dropped-socket fallback poll relies on.
      const record = payload as { fresh?: unknown } | null
      const fresh = record?.fresh === true
      const { sessionId, cwd } = await cwdOf(payload, { fresh })
      if (perf.enabled) {
        perf.span('session.cwd', performance.now() - perfStartedAt, {
          sessionId,
          fresh,
          // `fresh` bypasses the active-worktree TTL cache by construction;
          // whether the GIT PROBE ran is recorded by active-worktree.ts.
          cacheHit: false,
          remote: git.isRemoteWorkspaceCwd(cwd),
        })
      }
      return { sessionId, cwd, root: rootLabel(cwd), parent: parentOf(cwd) ?? null }
    },
    'fs.tree': async (payload) => {
      const { cwd } = await cwdOf(payload)
      const record = payload as { path?: unknown; exclude?: unknown }
      const target = record.path === undefined ? cwd : await resolveTargetCompat(cwd, requireString(payload, 'path'))
      // The client's explorerExclude pref rides the request (compiled here so
      // the listing and the singleton fold probe share one matcher).
      const exclude = compileExcludePatterns(record.exclude, cwd)
      return listDirectory(target, resolved.listLimit, exclude)
    },
    // Batch listing: one request for every level the tree has expanded, so a
    // mount/refresh costs one round trip instead of N. Each path rides the
    // SAME resolution + cache as `fs.tree` (so a level listed here is warm for
    // the single-path route and vice versa), and one failing level is reported
    // in place — the other levels still render.
    'fs.trees': async (payload) => {
      const perfStartedAt = perf.enabled ? performance.now() : 0
      const { cwd } = await cwdOf(payload)
      const record = payload as { paths?: unknown; exclude?: unknown } | null
      const paths = Array.isArray(record?.paths)
        ? record.paths.filter((value): value is string => typeof value === 'string' && value !== '')
        : []
      if (paths.length === 0) throw new SidebarError('bad-request', 'paths must be a non-empty array')
      if (paths.length > FS_TREES_MAX_PATHS) {
        throw new SidebarError('bad-request', `too many paths (max ${FS_TREES_MAX_PATHS})`)
      }
      // The file tree's REAL entry (a mount/expand costs one POST): the
      // explorerExclude pref has to be compiled here too, or the exclude list
      // would simply not reach the only surface the explorer reads.
      const exclude = compileExcludePatterns(record?.exclude, cwd)
      // ONE probe budget for the whole request: every level keeps its own
      // per-level probe bound, but a batch of up to FS_TREES_MAX_PATHS levels
      // shares one gate, so the bounds do not multiply (64 × 32 opendirs on a
      // cold mount of a wide tree). Cache hits never touch the gate.
      const gate = createProbeGate()
      const levels = await Promise.all(paths.map(async (raw): Promise<SidebarFsLevel> => {
        // A session-relative path is accepted here (the tree already carries
        // cwd-relative paths); `fs.tree` itself keeps requiring absolute
        // input. The RAW spelling resolves — `resolveTargetCompat` joins it
        // (a `~` target is home-relative, #713, and reaches the home
        // expansion unjoined) and probes the workspace-dir-prefix reading.
        // The failure report keeps the CLIENT's spelling of the level.
        const homeRelative = raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')
        const requested = isAbsolute(raw) || homeRelative ? raw : `${cwd}${sep}${raw}`
        try {
          return await listDirectory(await resolveTargetCompat(cwd, raw), resolved.listLimit, exclude, gate)
        } catch (error) {
          // Per-level failure: the batch itself stays a success (one unreadable
          // directory must not blank the whole tree).
          return { path: requested, entries: [], truncated: false, error: messageOf(error) }
        }
      }))
      if (perf.enabled) {
        let entries = 0
        let failed = 0
        for (const level of levels) {
          entries += level.entries.length
          if (level.error !== undefined) failed += 1
        }
        perf.span('fs.trees', performance.now() - perfStartedAt, { dirs: levels.length, entries, failed })
      }
      return { levels }
    },
    'fs.search': async (payload) => {
      // The editor side panel's global search. Name queries stay rooted at
      // the session cwd (not caller-targetable — the walk is unbounded by
      // design), budgeted inside searchFiles. A query carrying a path
      // separator can never match a NAME, so searchFiles routes it
      // differently: an absolute query stats its target (the same
      // any-host-path reach fs.read has had since the workspace fence came
      // off) and a relative fragment matches by path.
      const { cwd } = await cwdOf(payload)
      const record = payload as { exclude?: unknown }
      const query = requireString(payload, 'query')
      return searchFiles(cwd, query, { exclude: compileExcludePatterns(record.exclude, cwd) })
    },
    // The tree panel's text-CONTENT search (line-level v2). Same session-cwd
    // rooting and budgets as `fs.search`; the include/exclude entries are raw
    // strings classified host-side (existing dir → subtree scope/drop,
    // existing file → single-file scope/drop, otherwise an exclude-patterns
    // glob). The explorerExclude pref rides `prefExclude` and stacks on top
    // of the user's `exclude` list, so the content search stays in lockstep
    // with the tree listing and the name search. The three match booleans
    // are read LOOSELY (only JSON `true` counts — a stale client's "true"
    // string or 1 must not silently flip the mode) and a regex query is
    // compiled ONCE here so an illegal pattern is a clean bad-request
    // instead of a mid-search throw.
    'fs.contentSearch': async (payload) => {
      const { cwd } = await cwdOf(payload)
      const record = payload as {
        include?: unknown
        exclude?: unknown
        prefExclude?: unknown
        caseSensitive?: unknown
        wholeWord?: unknown
        regex?: unknown
        gitFrom?: unknown
      }
      const query = requireString(payload, 'query')
      if (query.length > EXCLUDE_PATTERN_MAX_LENGTH) {
        throw new SidebarError('bad-request', `"query" must not exceed ${EXCLUDE_PATTERN_MAX_LENGTH} characters`)
      }
      const match = {
        caseSensitive: record.caseSensitive === true,
        wholeWord: record.wholeWord === true,
        regex: record.regex === true,
      }
      if (match.regex) {
        // Compile once here (the contract's single validation point): an
        // illegal pattern must be a clean bad-request, not a mid-search
        // throw. A bare call constructs too (RegExp() === new RegExp()).
        try {
          RegExp(query)
        } catch {
          throw new SidebarError('bad-request', '"query" is not a valid regular expression')
        }
      }
      // 可选「git 起点」：字符串 trim 后非空才生效（其余类型按宽松风格忽
      // 略）。解析失败（非 git 仓库 / 无法识别为提交或日期）是干净的
      // bad-request；解析出的 cwd 相对差异文件集经 gitFiles 叠进两个引擎。
      // 空 query 时 contentSearch 本就不触引擎，git 解析也一并省去。
      const gitFrom = typeof record.gitFrom === 'string' ? record.gitFrom.trim() : ''
      const gitFiles = gitFrom === '' || query.trim() === ''
        ? undefined
        : (await resolveGitScope(cwd, gitFrom)).files
      return contentSearch(cwd, query, {
        include: sidebarEntryListOf(record.include),
        exclude: sidebarEntryListOf(record.exclude),
        prefExclude: compileExcludePatterns(record.prefExclude, cwd),
        gitFiles,
        ...match,
      })
    },
    'fs.read': async (payload) => {
      const { cwd } = await cwdOf(payload)
      // Relative paths are git-derived (status/diff report repo-root-relative
      // names; the untracked diff view reads the file through this route). A
      // child-repo path is relative to the selected repoRoot, not the session
      // cwd; thread it so the path resolves inside the authorized workspace.
      const selected = selectedRepoOf(payload)
      const path = await resolveGitTarget(cwd, await resolveGitPath(cwd, requireString(payload, 'path'), selected))
      return await readText(path)
    },
    // One byte window of a large text file, for the read-only paged preview.
    // The window is line-aligned by the host, so the client can treat each
    // response as whole lines (and, for a `.jsonl`, whole records) without
    // having to re-split anything.
    'fs.readPage': async (payload) => {
      const { cwd } = await cwdOf(payload)
      const selected = selectedRepoOf(payload)
      const path = await resolveGitTarget(cwd, await resolveGitPath(cwd, requireString(payload, 'path'), selected))
      const record = payload as { offset?: unknown } | null
      const offset = typeof record?.offset === 'number' && Number.isFinite(record.offset) && record.offset >= 0
        ? Math.floor(record.offset)
        : 0
      return await readPage(path, offset)
    },
    // The tree row's rename: single-segment name, destination-existence and
    // workspace-root refusals, link-aware (renames the row, not its target).
    // fs-operations.ts owns the containment and shape rules.
    'fs.rename': async (payload) => {
      const { cwd } = await cwdOf(payload)
      return renameWorkspaceEntry({
        cwd,
        path: requireString(payload, 'path'),
        name: requireString(payload, 'name'),
      })
    },
    // The tree's "new folder": one directory inside an existing row, with
    // the same single-segment/existence rules as rename.
    'fs.mkdir': async (payload) => {
      const { cwd } = await cwdOf(payload)
      return mkdirWorkspaceEntry({
        cwd,
        path: requireString(payload, 'path'),
        name: requireString(payload, 'name'),
      })
    },
    // The tree's "new file": one EMPTY file inside an existing row. Same
    // single-segment/existence rules as mkdir, plus the Windows-illegal and
    // reserved-device-name refusals a file name has to survive (fs-operations.ts
    // owns both), and a destination that is never truncated.
    'fs.createFile': async (payload) => {
      const { cwd } = await cwdOf(payload)
      return createWorkspaceFile({
        cwd,
        path: requireString(payload, 'path'),
        name: requireString(payload, 'name'),
      })
    },
    // The tree row's delete (permanent — the host has no trash): recursive
    // for directories, unlinks a symlink row without touching its target.
    'fs.remove': async (payload) => {
      const { cwd } = await cwdOf(payload)
      return removeWorkspaceEntry({
        cwd,
        path: requireString(payload, 'path'),
      })
    },
    // The file tree's 复制/剪切黏贴 (one async HOST job per paste): the route
    // answers after the pre-walk with the progress totals, the job keeps
    // running, and `fs.transferStatus` polls it (`fs.transferCancel` stops it
    // between files). The conflict choice (replace / skip) was collected by
    // the client's dialog BEFORE the call — the host never prompts.
    'fs.transfer': async (payload) => {
      const { cwd } = await cwdOf(payload)
      const record = payload as { items?: unknown } | null
      const items = Array.isArray(record?.items)
        ? record.items.filter((value): value is string => typeof value === 'string' && value !== '')
        : []
      return startWorkspaceTransfer({
        cwd,
        mode: requireString(payload, 'mode') as TransferMode,
        items,
        targetDir: requireString(payload, 'targetDir'),
        conflict: requireString(payload, 'conflict') as TransferConflict,
      })
    },
    // One paste job's progress snapshot (unknown/retired id → undefined, and
    // the client stops polling; the JSON round-trip maps that to `null`).
    'fs.transferStatus': async (payload) => {
      return transferStatus(requireString(payload, 'transferId')) ?? null
    },
    // Ask one paste job to stop after its current file (best effort, Windows
    // cancel semantics: the partial result stays partial).
    'fs.transferCancel': async (payload) => {
      return { canceled: transferCancel(requireString(payload, 'transferId')) }
    },
    'git.worktrees': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const selected = selectedRepoOf(payload)
      // A workspace container (no repo at cwd) has child repos; the worktree
      // list belongs to the SELECTED child, not the container. Thread the
      // validated repoRoot so linked checkouts of a chosen child appear.
      const base = selected !== undefined ? await git.repoRoot(cwd, selected).catch(() => cwd) : cwd
      // Volatile: the inventory's change counts follow every checkout's files,
      // not just HEAD — TTL + stale-while-revalidate, not a plain sha guard.
      // The key resolves the ROOT so a cwd inside the repository shares the
      // entry (and the invalidation finds it).
      const root = await gitCacheRootOf(cwd, selected)
      return cachedGitRead(
        root,
        gitCacheKey('git.worktrees', [root]),
        () => git.worktrees(base),
        true,
      )
    },
    'git.status': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      return git.status(cwd, selectedRepoOf(payload))
    },
    // Per-path status: the incremental read behind `/sidebar/ws/git`'s
    // per-file notices. It answers ONLY the paths it was asked about (never
    // the whole repository — that is `git.status`), so one saved file costs
    // an answer proportional to the change instead of a full snapshot. The
    // list is validated here (the shape rule `fs.trees` uses) and capped at
    // the host's pathspec limit, which the client chunks well below.
    'git.statusPaths': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const record = payload as { paths?: unknown } | null
      const paths = Array.isArray(record?.paths)
        ? record.paths.filter((value): value is string => typeof value === 'string' && value !== '')
        : []
      if (paths.length === 0) throw new SidebarError('bad-request', 'paths must be a non-empty array')
      if (paths.length > git.GIT_STATUS_PATHS_LIMIT) {
        throw new SidebarError('bad-request', `too many paths (max ${git.GIT_STATUS_PATHS_LIMIT})`)
      }
      return git.statusPaths(cwd, paths, selectedRepoOf(payload))
    },
    'git.diff': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const record = payload as { path?: unknown; staged?: unknown }
      const repoRoot = selectedRepoOf(payload)
      const path = record.path === undefined ? undefined : await resolveStatusPath(cwd, requireString(payload, 'path'), repoRoot)
      return { diff: await git.diff(cwd, path, record.staged === true, repoRoot) }
    },
    // The editor's change gutter asks for the WHOLE uncommitted change of one
    // file (worktree against HEAD, staged and unstaged together) — the two
    // existing `git.diff` sides would each report only half of a partly
    // staged file, and the gutter's line numbers are the worktree's.
    'git.diff-head': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const repoRoot = selectedRepoOf(payload)
      const path = await resolveGitTarget(cwd, await resolveGitPath(cwd, requireString(payload, 'path'), repoRoot))
      return { diff: await git.diffHead(cwd, path, repoRoot) }
    },
    'git.stage': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const record = payload as { path?: unknown }
      const path = record.path === undefined ? undefined : requireString(payload, 'path')
      const selected = selectedRepoOf(payload)
      await git.stage(cwd, path, selected)
      // Mutations drop the repository's cached answers (worktree change
      // counts, index state, …) so the next read recomputes — the same hook
      // every mutating git route below runs.
      await invalidateGitCacheFor(cwd, selected)
      return { ok: true }
    },
    'git.unstage': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const record = payload as { path?: unknown }
      const path = record.path === undefined ? undefined : requireString(payload, 'path')
      const selected = selectedRepoOf(payload)
      await git.unstage(cwd, path, selected)
      await invalidateGitCacheFor(cwd, selected)
      return { ok: true }
    },
    'git.commit': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const message = requireString(payload, 'message')
      const selected = selectedRepoOf(payload)
      await git.commit(cwd, message, selected)
      await invalidateGitCacheFor(cwd, selected)
      return { ok: true }
    },
    // Ship a commit without leaving the panel. Both target the selected
    // checkout through gitCwdOf/selectedRepoOf like every other git route, and
    // both report git's own stderr: a missing upstream (push) or a diverged
    // branch (pull is --ff-only) is the user's to resolve in a terminal.
    'git.push': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const selected = selectedRepoOf(payload)
      await git.push(cwd, selected)
      // Push moves the remote-tracking refs the log's `%D` decorations print,
      // so the cached pages are dropped like any other mutation's.
      await invalidateGitCacheFor(cwd, selected)
      return { ok: true }
    },
    'git.pull': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const selected = selectedRepoOf(payload)
      await git.pull(cwd, selected)
      await invalidateGitCacheFor(cwd, selected)
      return { ok: true }
    },
    'git.branch': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const selected = selectedRepoOf(payload)
      // HEAD-guarded: the branch answer moves when HEAD moves (checkout).
      const root = await gitCacheRootOf(cwd, selected)
      return cachedGitRead(root, gitCacheKey('git.branch', [root]), () => git.branches(cwd, selected))
    },
    'git.checkout': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const selected = selectedRepoOf(payload)
      await git.checkout(cwd, requireString(payload, 'branch'), selected)
      await invalidateGitCacheFor(cwd, selected)
      return { ok: true }
    },
    'git.log': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const record = payload as { count?: unknown; skip?: unknown; files?: unknown; path?: unknown }
      const count = typeof record.count === 'number' && Number.isInteger(record.count) && record.count > 0
        ? record.count
        : undefined
      const skip = typeof record.skip === 'number' && Number.isInteger(record.skip) && record.skip >= 0
        ? record.skip
        : undefined
      // `files` opts into `--name-status` (per-entry touched-file rows). A
      // payload without the field takes the exact old path — no flag, no
      // parse change — so older callers see no difference.
      // `path` narrows the log to one file/directory (the tree's 「查看 Git
      // 历史」): optional string, and an EMPTY string is "no pathspec" so the
      // branch log stays the branch log. Resolved through the status-path
      // seam (absolute passthrough, repo-root join for relative) like the
      // git.diff rows — the tree carries absolute paths, and git accepts an
      // absolute pathspec inside its own worktree.
      const rawPath = typeof record.path === 'string' && record.path !== '' ? record.path : undefined
      const path = rawPath === undefined ? undefined : await resolveStatusPath(cwd, rawPath, selectedRepoOf(payload))
      const selected = selectedRepoOf(payload)
      // HEAD-guarded: a page of the log is a pure function of HEAD (plus the
      // decorations `push`/tags move, which the mutation invalidation of those
      // routes covers). The RESOLVED path is part of the key, so the tree's
      // 「查看 Git 历史」 filter can never share an entry with the unfiltered
      // branch log or another spelling of the same path.
      const root = await gitCacheRootOf(cwd, selected)
      return cachedGitRead(
        root,
        gitCacheKey('git.log', [root, count ?? 30, skip ?? 0, record.files === true, path ?? '']),
        () => git.log(cwd, count, skip, selected, {
          ...(record.files === true ? { files: true } : {}),
          ...(path !== undefined ? { path } : {}),
        }),
      )
    },
    'git.commit-diff': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const repoRoot = selectedRepoOf(payload)
      // Optional `path`: trim the patch to what THIS commit did to that one
      // path (the file-history modal's expanded row). Same resolution seam and
      // the same empty-string-is-absent rule as `git.log` above.
      const record = payload as { path?: unknown }
      const rawPath = typeof record.path === 'string' && record.path !== '' ? record.path : undefined
      const path = rawPath === undefined ? undefined : await resolveStatusPath(cwd, rawPath, repoRoot)
      const hash = requireString(payload, 'hash')
      // HEAD-guarded (a commit's patch is immutable; the guard only bounds the
      // entries' lifetime). The resolved path splits the per-file expansion
      // from the whole-commit patch.
      const root = await gitCacheRootOf(cwd, repoRoot)
      return cachedGitRead(
        root,
        gitCacheKey('git.commit-diff', [root, hash, path ?? '']),
        () => git.commitDiff(cwd, hash, repoRoot, path !== undefined ? { path } : undefined),
      ).then(diff => ({ diff }))
    },
    // The round-diff lens' ONE-SHOT patch: the worktree against an arbitrary
    // baseline revision, staged and unstaged together — aiming the rev at the
    // newest commit that predates the round makes one call carry the whole
    // round's changes (round-committed or not, A/M/D/R included). Same target
    // selection as every git route above.
    'git.diff-range': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const selected = selectedRepoOf(payload)
      const rev = requireString(payload, 'rev')
      // VOLATILE, the one route the HEAD guard cannot cover alone: the patch
      // is the worktree AGAINST the rev, so every edit (committed or not)
      // changes it. TTL + stale-while-revalidate: a re-opened lens paints the
      // 10 s-old patch instantly while one background diff refreshes the
      // entry; a panel-side commit clears it outright (the mutation hook).
      const root = await gitCacheRootOf(cwd, selected)
      return cachedGitRead(
        root,
        gitCacheKey('git.diff-range', [root, rev]),
        () => git.diffRange(cwd, rev, selected).then(diff => ({ diff })),
        true,
      )
    },
    'git.discard': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const repoRoot = selectedRepoOf(payload)
      await git.discard(cwd, await resolveStatusPath(cwd, requireString(payload, 'path'), repoRoot), repoRoot)
      // Discard rewrites worktree content: the volatile entries (worktree
      // counts, the round-diff patch) must not survive it either.
      await invalidateGitCacheFor(cwd, repoRoot)
      return { ok: true }
    },
    'git.revert': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const selected = selectedRepoOf(payload)
      await git.revert(cwd, requireString(payload, 'hash'), selected)
      await invalidateGitCacheFor(cwd, selected)
      return { ok: true }
    },
    'git.cherry-pick': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const selected = selectedRepoOf(payload)
      await git.cherryPick(cwd, requireString(payload, 'hash'), selected)
      await invalidateGitCacheFor(cwd, selected)
      return { ok: true }
    },
    'git.show': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const repoRoot = selectedRepoOf(payload)
      // `git show <rev>:<path>` addresses the path inside the revision TREE:
      // repository-relative, exactly the unified diff's own path form (after
      // the a// b/ prefix). The absolute filesystem paths resolveGitPath
      // produces would break the rev:path syntax and fail every read, so the
      // path passes through as-is — it can only address blobs of this repo's
      // own revisions, the same surface git.diff/git.log already expose.
      const path = requireString(payload, 'path')
      const rev = requireString(payload, 'rev')
      return { content: await git.show(cwd, rev, path, repoRoot) }
    },
    // The editor's hover blame: ONE line range per request (the tooltip never
    // prefetches a file) and an empty list for every failure — see git.blame.
    'git.blame': async (payload) => {
      const { cwd } = await gitCwdOf(payload)
      const repoRoot = selectedRepoOf(payload)
      const path = await resolveGitTarget(cwd, await resolveGitPath(cwd, requireString(payload, 'path'), repoRoot))
      const startLine = requireLineNumber(payload, 'startLine')
      const endLine = requireLineNumber(payload, 'endLine')
      if (endLine < startLine) throw new SidebarError('bad-request', '"endLine" must not precede "startLine"')
      return { lines: await git.blame(cwd, path, startLine, endLine, repoRoot) }
    },
    // Commit-message suggestion: build a prompt from the pending changes and
    // stream it through the harness LLM service (`ctx.llm`) — no agent is
    // spawned, no session event is written, and the sidebar never sees a
    // credential. The route is the one the user PINNED in the Git card's
    // settings when set, else the route the conversation itself runs on.
    // Staged changes win because they are exactly what `git commit` records;
    // with nothing staged the unstaged diff is used, and a lone untracked set
    // still yields a file-list-based message.
    'git.suggest-message': async (payload) => {
      const { cwd, sessionId } = await gitCwdOf(payload)
      const repoRoot = selectedRepoOf(payload)
      const language = normalizeLanguage((payload as { language?: unknown }).language)
      // Pinned first, then the conversation's own route, then the harness
      // default: a session that has not sent its first message has no
      // `request/header` yet, but the default selection is still usable.
      const route = pinnedCommitRouteOf(getSettings)
        ?? conversationModelRoute(ctx, sessionId)
        ?? defaultModelRoute(ctx)
      if (route === undefined) {
        throw new SidebarError('git-suggest-error', 'cannot resolve a model route for this conversation', 503)
      }
      const status = await git.status(cwd, repoRoot)
      const staged = status.entries.filter(entry => entry.xy[0] !== ' ' && entry.xy[0] !== '?')
      const untracked = status.entries.filter(entry => entry.xy === '??')
      const unstaged = status.entries.filter(entry => entry.xy !== '??' && entry.xy[1] !== ' ' && entry.xy[1] !== '?')
      if (staged.length === 0 && unstaged.length === 0 && untracked.length === 0) {
        throw new SidebarError('git-suggest-empty', 'no pending changes', 400)
      }
      const focus = staged.length > 0
        ? { diff: await git.diff(cwd, undefined, true, repoRoot), files: staged }
        : unstaged.length > 0
          ? { diff: await git.diff(cwd, undefined, false, repoRoot), files: unstaged }
          : { diff: '', files: untracked }
      const prompt = buildCommitPrompt(language, focus.files.map(entry => entry.path), truncateDiff(focus.diff))
      const message = await streamCommitMessage(ctx, route, prompt.system, prompt.user)
      return { message, provider: route.provider, model: route.model }
    },
    // The route the NEXT suggestion would use (pinned → the conversation's own
    // → the harness default), which the generate button shows in its tooltip.
    // Deliberately separate from `git.models`: this is one settings read plus
    // one header scan, with no adapter catalog discovery.
    'git.commit-model': (payload) => {
      const record = (payload ?? {}) as { sessionId?: unknown }
      const pinned = pinnedCommitRouteOf(getSettings)
      const sessionId = typeof record.sessionId === 'string' ? record.sessionId : ''
      const route = pinned
        ?? (sessionId === '' ? undefined : conversationModelRoute(ctx, sessionId))
        ?? defaultModelRoute(ctx)
      return {
        ...(route === undefined ? {} : { route }),
        /** Whether the route above is a PINNED one (the panel may want to
         *  label it differently from the conversation's own model). */
        pinned: pinned !== undefined,
      }
    },
    // The model catalog behind the Git card's pinned-route dropdown: every
    // registered provider with the models its adapter advertises. Discovery is
    // advisory and best-effort — a provider whose adapter cannot be asked
    // (or that advertises nothing) is reported with an empty model list
    // instead of failing the whole catalog.
    'git.models': async (payload) => {
      const record = (payload ?? {}) as { sessionId?: unknown }
      const llm = ctx.get('llm') as {
        listProviders(): unknown
        listModels(provider: string): Promise<unknown>
      } | undefined
      const providers = llm === undefined ? [] : await Promise.resolve(llm.listProviders())
        .then(listed => (Array.isArray(listed) ? listed.slice(0, MODEL_CATALOG_PROVIDER_LIMIT) : []))
        .then(entries => Promise.all(entries.map(async (entry: unknown) => {
          const parsed = providerEntryOf(entry)
          if (parsed === undefined) return { provider: '', name: '', models: [] }
          const models = await Promise.resolve(llm.listModels(parsed.provider))
            .then(list => (Array.isArray(list) ? list.slice(0, MODEL_CATALOG_MODEL_LIMIT) : []))
            .catch(() => [])
          return {
            provider: parsed.provider,
            name: parsed.label,
            models: models.flatMap((model: unknown) => {
              const item = modelEntryOf(model)
              return item === undefined ? [] : [{ id: item.id, name: item.name }]
            }),
          }
        })))
        .catch(() => [])
      // The conversation-derived history: routes this session actually used
      // (newest first). It is the catalog's stand-in before the harness
      // advertises anything, and it is how a model the user picked in the
      // chat becomes pinnable here.
      const events = typeof record.sessionId === 'string'
        ? ctx.sessions.get(record.sessionId)?.snapshotEvents() ?? []
        : []
      return {
        // Whether the harness exposes an LLM surface at all: an empty
        // catalog is then "no adapters registered", not "the route failed".
        llm: llm !== undefined,
        providers: providers.filter(provider => provider.provider !== ''),
        recent: collectModelRoutes(events as readonly { type?: unknown; data?: unknown }[]),
        default: defaultModelRoute(ctx),
      }
    },
    // The session's file-tool events for the changes tab's session lens
    // (and its badge): the CLIENT runtime's sessions face has no event-log
    // access, so the events cross the wire here — live session log first,
    // the persisted logical log for not-yet-hydrated sessions. Only the
    // two event types the lens folds are sent, narrowed to a cursor delta
    // so polling is a small delta, with the same recent-window cap the
    // client accumulator applies.
    //
    // Delegated sessions write their files in subagent CHILD sessions (log
    // headers carry `parentSession`), so when the host exposes the stored
    // header list the route folds the root's whole parentSession subtree
    // into one time-ordered window (see ./changes-subtree.ts): the renumbered
    // seq doubles as the client's `afterSeq` cursor, which is why a cursor
    // beyond 1e12 marks "time scale" and keeps that mode even after the
    // children disappear. Without the list (or for a childless root on a
    // plain seq cursor) the answer is exactly the single-log path it always
    // was — older hosts and tests see no difference.
    'changes.ops': async (payload) => {
      const sessionId = requireString(payload, 'sessionId')
      const rawAfter = (payload as { afterSeq?: unknown } | null)?.afterSeq
      if (rawAfter !== undefined
        && (typeof rawAfter !== 'number' || !Number.isSafeInteger(rawAfter) || rawAfter < 0)) {
        throw new SidebarError('bad-request', 'afterSeq must be a non-negative integer')
      }
      // An absent cursor means "from the very first event" — a session whose
      // log opens on a tool event (subagent seeds do) carries seq 0, which a
      // literal `> 0` comparison would drop, so the absent case floors at -1.
      const afterSeq = rawAfter ?? -1
      // Repeat-pull throttle (see ./changes-throttle.ts): the session ops
      // frame fires for EVERY durable log row (250 ms coalesced), so while an
      // agent works this route is pulled ~4×/s with the SAME (session,
      // cursor) question. Within 1 s a literal repeat is answered with the
      // last successful answer and overlapping asks share one computation;
      // the cursor is part of the key, so an ADVANCED poll always computes
      // fresh — nothing here can serve a window behind what the client
      // already has. The whole answer is the throttled unit (live snapshots
      // included): 1 s of staleness is exactly the trade this route's 2.5 s
      // poll already makes, just applied to the burst.
      return throttleChangesOps(sessionId, afterSeq, async () => {
        const persistence = ctx.get('sessionPersistence')
        // Stored headers feed the subtree walk; the list is a feature-detected
        // host capability, so its absence (or a failure) degrades to the root
        // session alone rather than failing the poll. Read through a 2 s TTL
        // cache (see listSessionHeadersCached): the list only picks the walk's
        // START SET (which sessions exist), and re-enumerating the host's
        // whole session tree ~4×/s was stalling the shared event loop.
        let headers: readonly { header: Record<string, unknown> }[] | undefined
        if (persistence !== undefined && typeof persistence.list === 'function') {
          try {
            const listed = await listSessionHeadersCached(persistence)
            if (Array.isArray(listed)) headers = listed
          } catch (error) {
            ctx.logger?.warn?.('dsh-better-sidebar: stored session header list failed; changes.ops answers the root session only')
            ctx.logger?.warn?.(error)
          }
        }
        const subtreeIds = collectSubtreeIds(headers, sessionId)
        // Epoch-ms cursors (a merged window's `lastSeq`) sit far above 1e12
        // while a per-log seq counter never gets near it, so the threshold
        // tells "this client is already on the merged time cursor" apart from
        // a plain log position.
        const TIME_SCALE_CURSOR = 1e12
        if (subtreeIds.length === 1 && afterSeq <= TIME_SCALE_CURSOR) {
          let events: readonly SidebarSessionEvent[] | undefined = ctx.sessions.get(sessionId)?.snapshotEvents()
          if (events === undefined && persistence !== undefined) {
            try {
              // Cold read through the session cache: a finished session's
              // persisted log parses once, then every poll is one `stat` (or a
              // TTL hit). A live session never reaches this line — the in-memory
              // snapshot above answers first.
              events = (await readPersistedSessionCached(persistence, sessionId)).events
            } catch {
              // Cold read unavailable (session never persisted): an empty
              // window is the honest answer, not a wire error.
            }
          }
          if (events === undefined) return { events: [], lastSeq: Math.max(afterSeq, 0) }
          const CHANGES_EVENTS_CAP = 4000
          const filtered = events.filter(
            event => (event.type === 'tool/call' || event.type === 'tool/result') && event.seq > afterSeq,
          )
          const window = filtered.length > CHANGES_EVENTS_CAP ? filtered.slice(filtered.length - CHANGES_EVENTS_CAP) : filtered
          return { events: window, lastSeq: window.at(-1)?.seq ?? afterSeq }
        }
        // Subtree mode: every member answers from its live log first, the
        // persisted log second. A CHILD that cannot be read is skipped
        // silently — a corrupt child log must not take the whole lens down,
        // and per-poll warn logging here would repeat every 2.5s tick; the
        // root keeps the single-log failure behaviour (an empty window)
        // because it is the session the client asked about.
        const parts: SubtreeEventPart[] = []
        let rootReadable = true
        for (const id of subtreeIds) {
          const isRoot = id === sessionId
          let events: readonly SidebarSessionEvent[] | undefined = ctx.sessions.get(id)?.snapshotEvents()
          if (events === undefined && persistence !== undefined) {
            try {
              // Same cache as the single-log path: each subtree member's cold
              // read is validated (or TTL'd) independently, so a poll that
              // touches N children pays at most N `stat` calls, never N parses.
              events = (await readPersistedSessionCached(persistence, id)).events
            } catch {
              if (isRoot) rootReadable = false
            }
          }
          if (events === undefined) {
            if (isRoot) rootReadable = false
            continue
          }
          parts.push({ id, isRoot, events })
        }
        if (!rootReadable) return { events: [], lastSeq: Math.max(afterSeq, 0) }
        const merged = mergeSubtreeEvents(parts, afterSeq)
        return { events: merged.events, lastSeq: merged.lastSeq }
      })
    },
    // Subagent live previews: one batch request per refresh; the route folds
    // the newest text/tool activity of every running child in the tree.
    'subagents.live': (payload) => subagentLiveApi.live(payload),
    // Workflow runs of the whole tree (folded from `tool-workflow/*`
    // session events; empty list when the tree never ran one).
    'workflows.list': (payload) => workflowsApi.list(payload),
    // Agent Teams (experimental): the task board's create/CAS-update
    // mutations. Reads ride the Lead Session's `agentTeam` projection, so
    // there is no `teams.view` route (see src/team-routes.ts).
    'teams.taskCreate': (payload) => teamsApi.taskCreate(payload),
    'teams.taskUpdate': (payload) => teamsApi.taskUpdate(payload),
    // Prompt history (the start page's 「历史发送」 tab): records live in the
    // plugin's own persist store (per-project JSONL + watermarks, see
    // src/prompt-history-persist.ts) — the route serves the CURRENT PROJECT
    // from the in-memory index, kicks the first-hit seed scan in the
    // background (`seeding:true`) and pages newest-first by composite cursor;
    // comments/tags/related-groups persist beside the records in the same
    // storage root. The store/recorder are built in apply() (the recorder's
    // sink feeds the session-push hub) and injected here as `historyApi`.
    ...historyApi,
    // The side card preferences. The settings service is optional in the
    // composition; while absent the routes report undefined and the client
    // keeps the schema defaults. Writes are revision-guarded: a stale editor
    // is refused with settings-conflict so a concurrent change is never
    // silently overwritten (mirror of the settings seam's own guard).
    'settings.get': () => {
      const settings = getSettings()
      return settings === undefined
        ? { value: undefined, revision: undefined, externalDisable: false }
        : { ...settings.get(), externalDisable: settings.externalDisable() }
    },
    'settings.update': async (payload) => {
      const settings = getSettings()
      if (settings === undefined) {
        throw new SidebarError('settings-rejected', 'the settings service is not mounted in this deployment', 503)
      }
      const record = payload as { patch?: unknown; expectedRevision?: unknown } | null
      const patch = record?.patch
      if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new SidebarError('bad-request', 'patch must be a plain object')
      }
      const expectedRevision = typeof record?.expectedRevision === 'number' ? record.expectedRevision : undefined
      try {
        const updated = await settings.update(patch as Record<string, unknown>, expectedRevision)
        // A changed git-queue concurrency takes effect on the NEXT queued
        // request — no restart, no reload.
        applyGitQueueConfig(getSettings, ctx.logger)
        return updated
      } catch (error) {
        if (error instanceof SettingsConflictError) {
          throw new SidebarError('settings-conflict', error.message, 409)
        }
        throw new SidebarError('settings-rejected', error instanceof Error ? error.message : String(error), 400)
      }
    },
    // 高频偏好独立存储挂接行（方案一）：rightbarOpenRatio/tocPinned 读写走
    // ~/.dsh/storages 独立 JSON（src/highfreq-store.ts），保存不再触发
    // cordis.patch.yml 重写 + 插件全量重载；此文件含他人未提交改动，勿动周边。
    'highfreq.get': (payload) => highfreqGet(ctx, getSettings, payload),
    'highfreq.update': (payload) => highfreqUpdate(ctx, getSettings, payload),
    // External open for the file tree's "open with" menu: reveal a path in
    // the OS file manager, or hand a custom-scheme URL (vscode://,
    // cursor://, zed://, custom editors) to its registered handler. The
    // client is a browser renderer where raw scheme navigation is
    // unreliable, so the launch always goes through the host — the same
    // fence as every other route, argv-only (no shell interpolation).
    'open.external': (payload) => {
      const record = payload as { action?: unknown } | null
      const action = record?.action
      if (action === 'reveal') return launchExternal('reveal', requireString(payload, 'path'))
      if (action === 'url') return launchExternal('url', requireString(payload, 'url'))
      throw new SidebarError('bad-request', 'action must be "reveal" or "url"')
    },
    // Archive builds: fence the selection and hand the packing to the
    // background task table, which runs the system's zip/tar into a temp file.
    // The tree watches it through `archive.status` and downloads the finished
    // bytes from GET /sidebar/archive?id=.
    //
    // The selection arrives as absolute paths and is passed to the tool as
    // paths relative to the selections' common ancestor — the tool decides the
    // in-archive layout from the real directory structure, so there is no walk
    // and no name disambiguation here any more.
    'archive.build': async (payload) => {
      const { sessionId, cwd } = await cwdOf(payload)
      const record = payload as { paths?: unknown; name?: unknown } | null
      const paths = Array.isArray(record?.paths)
        ? record.paths.filter((value): value is string => typeof value === 'string' && value !== '')
        : []
      if (paths.length === 0) throw new SidebarError('bad-request', 'paths must be a non-empty array')
      const name = typeof record?.name === 'string' ? record.name : ''
      const selected: string[] = []
      for (const raw of paths) selected.push(await ensureWorkspacePath(cwd, raw))
      return await archiveTasks.start({ sessionId, name, paths: selected })
    },
    'archive.status': (payload) =>
      archiveTasks.status(requireString(payload, 'id'), requireString(payload, 'sessionId')),
    // 「命令」开始页：宿主环境信息（变量替换的 host 类内置变量取值）。
    // node:os 读一次缓存 ~60s——用户名/主机名/主目录/临时目录在进程生命周期里
    // 实际不变，缓存只为省每次点击的系统调用。
    'commands.envInfo': () => {
      const now = Date.now()
      if (commandsEnvCache === undefined || now - commandsEnvCache.at > COMMANDS_ENV_TTL_MS) {
        commandsEnvCache = { at: now, value: {
          username: commandsUsername(),
          hostname: osHostname(),
          homedir: osHomedir(),
          tmpdir: osTmpdir(),
        } }
      }
      return commandsEnvCache.value
    },
    // 「命令」开始页：当前工作区的 git 分支与短提交（变量替换的 git 类内置
    // 变量取值）。复用 git.ts 的执行封装；失败 → 空字段（不是仓库/无 HEAD 都
    // 是合法状态）；TTL ~30s——分支/提交在两次点击之间缓慢变化即可接受。
    'commands.gitInfo': async (payload) => {
      const { cwd } = await cwdOf(payload)
      const now = Date.now()
      const hit = commandsGitCache.get(cwd)
      if (hit !== undefined && now - hit.at <= COMMANDS_GIT_TTL_MS) return hit.value
      const [branch, shaFull] = await Promise.all([
        git.currentBranch(cwd).then(out => out.trim()).catch(() => ''),
        git.runGit(cwd, ['rev-parse', 'HEAD']).then(out => out.trim()).catch(() => ''),
      ])
      const value = { branch: branch === 'HEAD' ? '' : branch, sha: shaFull === '' ? '' : shaFull.slice(0, 7) }
      commandsGitCache.set(cwd, { at: now, value })
      if (commandsGitCache.size > 64) {
        const oldest = commandsGitCache.keys().next().value
        if (oldest !== undefined) commandsGitCache.delete(oldest)
      }
      return value
    },
    // 「命令」开始页：脚本规则的深度 glob 扫描。每条规则独立带回
    // matches/error/truncated——一条坏规则（pattern 非法、根不存在）不影响
    // 其余规则（commands-scan.ts 的执行体；预算与排除约定见该模块头）。
    'commands.scanScripts': async (payload) => {
      // cwd 先解析（sessionId 缺席在这里抛 bad-request；cwd 走活动工作树解析）。
      const { cwd } = await cwdOf(payload)
      const record = payload as { rules?: unknown } | null
      const raw = Array.isArray(record?.rules) ? record.rules : []
      if (raw.length > COMMANDS_SCAN_MAX_RULES) {
        throw new SidebarError('bad-request', `too many rules (max ${COMMANDS_SCAN_MAX_RULES})`)
      }
      const rules: { id: string; pattern: string }[] = []
      for (const item of raw) {
        if (item === null || typeof item !== 'object') continue
        const row = item as Record<string, unknown>
        if (typeof row.id !== 'string' || row.id === '') continue
        if (typeof row.pattern !== 'string' || row.pattern.trim() === '') continue
        rules.push({ id: row.id, pattern: row.pattern })
      }
      const scans = await scanScriptsByRules(cwd, rules)
      return { scans }
    },
    // 「执行历史」tab：本次会话（当前 sessionId 的日志）里执行过的命令类
    // 工具调用（bash/pwsh/exec_command/write_stdin/terminal_* 前缀），连同
    // 结果文本 / workdir / env（仅当调用参数带 env——宿主日志不逐条记录
    // env）。折叠逻辑在 command-history-extract.ts（框架自由）。事件源与
    // changes.ops 的单日志路径同款：活会话先 snapshotEvents()，未水化的会话
    // 退 readPersistedSessionCached 冷读；都不可得（会话不存在/从未持久化）
    // 回空列表而不是报错——历史面板的空态必须永远可渲染。
    'commands.execHistory': async (payload) => {
      const sessionId = requireString(payload, 'sessionId')
      let events: readonly SidebarSessionEvent[] | undefined = ctx.sessions.get(sessionId)?.snapshotEvents()
      if (events === undefined) {
        const persistence = ctx.get('sessionPersistence')
        if (persistence !== undefined) {
          try {
            // 冷读走同一份会话缓存：已完成会话的日志解析一次，之后每次都是
            // 一次 stat（或 TTL 命中）。活会话永远到不了这一行。
            events = (await readPersistedSessionCached(persistence, sessionId)).events
          } catch {
            // 冷读不可得（会话从未持久化）：空列表是诚实的答案，不是错误。
          }
        }
      }
      if (events === undefined) return { rows: [], truncated: false }
      return extractExecCommandRows(events)
    },
    // 「用户执行日志」：命令页手动触发的 cmd-run 执行记录（append / update /
    // list / clear，op 分派）。落插件 settings 文档的
    // `pluginSettings['__cmdExecLog']` blob（全局 + 每行 sessionId 标注；200
    // 条上限、新→旧、超出丢最旧；outputTail ≤4000 字符打 truncated）。形状与
    // 归并逻辑在 src/exec-log.ts（纯逻辑，测试直接导入）。
    'commands.execLog': (payload) => execLogApi.execLog(payload),
    // Side Chat: create a side-thread child seeded with the parent's full
    // log up to now, deliver follow-ups (cold-resuming when the thread's
    // agent is gone), abort a running thread, and release a thread's agent.
    // Every operation runs through these routes because subagent-origin
    // identities are fenced from the generic session RPCs (agent-lookup
    // ownership), and the thread is created with a CUSTOM seed the stock
    // fork APIs cannot express. The push hub rides along so the routes can
    // announce thread-set changes on the ws threads channel.
    ...buildSidechatApi(ctx, assistantLive, sidechatPush),
  }
}

/** The npm package name of this plugin, exactly as its Loader row declares it. */
const SIDEBAR_PACKAGE_NAME = 'dsh-better-sidebar'

/**
 * Profile entry id of the sibling `dsh-web-ui` right panel this sidebar yields
 * to when it is the active provider. Kept as a literal: it is that plugin's
 * own mount choice, not a contract this plugin can derive.
 */
const AIONUI_PANEL_ENTRY = 'aionui-panel'

/** The file-backed settings document DSH 0.1.7 retired. */
const LEGACY_SETTINGS_FILE = 'settings.yaml'

/**
 * The Loader entry id of this plugin's own row.
 *
 * DSH 0.1.7 addresses settings forms by profile entry id, and that id is a
 * mount choice rather than a package property: this bundle's patch uses
 * `better-sidebar`, while an aggregate bundle mounts the same package under
 * its own id. The row is therefore identified by the package name plus fiber
 * identity, with an enabled same-name row as the fallback for the moment
 * before the fiber is attached.
 * @param ctx - the plugin's own context.
 * @returns the row's configured id, or undefined when no row can be identified.
 */
function ownEntryId(ctx: Context): string | undefined {
  let fallback: string | undefined
  try {
    for (const entry of ctx.loader.entries()) {
      const id = entry.options.id
      if (entry.options.name !== SIDEBAR_PACKAGE_NAME || typeof id !== 'string' || id === '') continue
      if (entry.fiber === ctx.fiber) return id
      if (entry.disabled !== true && fallback === undefined) fallback = id
    }
  } catch {
    // A loader that does not expose its entries leaves the settings face
    // absent; the client keeps the schema defaults, which is also what a
    // deployment without the settings service does.
    return undefined
  }
  return fallback
}

/**
 * Read this plugin's preference section out of the retired `settings.yaml`.
 *
 * Both names are tried: the settings service renames the document before it
 * imports any section, so on a host that already booted once only the
 * `.imported` copy is left, while a host migrated for the first time may still
 * be mid-import.
 * @param home - the harness home the retired document lives under.
 * @returns the section's own fields, or undefined when no usable section exists.
 */
async function readLegacyPrefs(home: string): Promise<Record<string, unknown> | undefined> {
  const declared = new Set(Object.keys(Config.dict ?? {}))
  for (const name of [`${LEGACY_SETTINGS_FILE}.imported`, LEGACY_SETTINGS_FILE]) {
    let text: string
    try {
      text = await readFile(join(home, name), 'utf8')
    } catch {
      continue
    }
    let document: unknown
    try {
      document = parseYaml(text)
    } catch {
      continue
    }
    if (document === null || typeof document !== 'object' || Array.isArray(document)) continue
    const section = (document as Record<string, unknown>)[SIDEBAR_PREFS_NS]
    if (section === null || typeof section !== 'object' || Array.isArray(section)) continue
    // Drop fields the current row schema no longer declares (the retired
    // terminal and browser keys, `defaultWidthPercent`, …). A form write
    // validates every key against the schema, so one unknown field would
    // reject the whole patch and lose exactly what this import exists to save.
    const filtered = Object.fromEntries(
      Object.entries(section as Record<string, unknown>).filter(([key]) => declared.has(key)),
    )
    if (Object.keys(filtered).length > 0) return filtered
  }
  return undefined
}

/**
 * Why a legacy preference import did or did not happen.
 *
 * Every one of these is a normal outcome on some deployment, but a silent
 * early return is exactly the failure shape this release is full of: an
 * operator upgrading a host cannot tell "there was nothing to migrate" from
 * "the import never ran". The caller therefore logs the outcome.
 */
type LegacyImportOutcome =
  /** The retired section was found and written into the row. */
  | 'imported'
  /** No `profileContext`, so the home (and the document) cannot be located. */
  | 'no-profile-home'
  /** The settings service exposes no form for this row. */
  | 'no-form'
  /** The row already carries user values; the import must never overwrite them. */
  | 'already-configured'
  /** Neither the live nor the migrated document carries a usable section. */
  | 'no-legacy-section'
  /** The write itself failed; the caller's catch reports it. */
  | 'rejected'

/**
 * One-time import of the Side card preferences a pre-0.1.7 release persisted.
 *
 * The 0.1.6 line stored them through the file-backed settings provider, in
 * `$DSH_HOME/settings.yaml` under a `dsh-better-sidebar` section. This release
 * deletes that provider; its migration renames the document to
 * `settings.yaml.imported` and re-imports each section into the entry of the
 * SAME id — and because a section key is the package name while the row id is
 * a mount choice, DSH warns and leaves this section behind. Without this
 * import every existing user would silently lose their preferences.
 *
 * The import runs only while the row's user layer is still empty, so it can
 * never overwrite a value set after the upgrade, and re-running it is a no-op.
 * @param ctx - host plugin context (profile home, logger).
 * @param settings - the settings forms service.
 * @param ns - this plugin row's entry id.
 * @returns which outcome the import reached.
 */
async function importLegacyPrefs(
  ctx: Context,
  settings: SidebarSettingsService,
  ns: string,
): Promise<LegacyImportOutcome> {
  const home = ctx.profileContext?.home
  if (home === undefined) return 'no-profile-home'
  const row = settings.describe().find(candidate => candidate.ns === ns)
  if (row === undefined) return 'no-form'
  const user = row.user
  if (user !== null && typeof user === 'object' && Object.keys(user).length > 0) return 'already-configured'
  const section = await readLegacyPrefs(home)
  if (section === undefined) return 'no-legacy-section'
  await settings.update(ns, section)
  return 'imported'
}

/**
 * Plugin body: mount the fenced routes and the sidebar_open push socket.
 * @param ctx - host plugin context (webServer, sessions; the trust list is probed lazily).
 * @param config - deployment-provided limits; the Loader validates against
 * {@link Config} and fills defaults, direct callers get them from
 * {@link resolveSidebarConfig}.
 */
export function apply(ctx: Context, config?: SidebarConfig): void {
  // The remote-git channel: git.ts routes `ssh://`-cwd commands through the
  // host `subprocess` service, which dsh-ssh-workspace patches to run them ON
  // the remote host. The resolver is lazy on purpose — it is CALLED inside
  // every runGit, never at install time — so plugin mount order (this bundle
  // loading before the ssh plugin patches the service) cannot matter, and a
  // host without the plugin just answers git routes with the typed
  // remote-unavailable error.
  git.installSubprocessResolver(() => ctx.get('subprocess'))
  const resolved = resolveSidebarConfig(config)
  // Which layer answers the cheap git metadata reads (HEAD / branch / discovery
  // / branch list): `auto` (default) tries the in-process `.git` read and falls
  // back to the CLI, `cli` keeps the pre-direct-read behavior exactly. The
  // `DSH_SIDEBAR_GIT_DATA` environment variable still overrides this per
  // process, for bisecting a deployment without touching its profile.
  //
  // The optional pure-JS provider (layer 1 of ./git-data.ts) is installed here
  // when a deployment wants one — one line, no caller changes:
  //   installGitDataProvider(() => createIsomorphicGitAdapter())
  configureGitData(resolved.gitDataMode)
  // The bind-derived trust list comes from `trustedHostsOf` (above): the
  // /api gateway fence re-probes the live service value on every request, so
  // a replaced list takes effect without a plugin restart, and both the
  // 0.2.0-rc.x (`webRuntime`) and 0.2.1-alpha.1+ (`webStartup`) providers work.
  const fence = (req: SidebarHttpRequest): boolean => isTrustedApiRequest(req, trustedHostsOf(ctx))
  // The model-facing open-request registry: queues `sidebar_open` requests
  // per session and pushes them to connected sidebar views over the
  // `/sidebar/ws/agent-opens` socket.
  const agentOpenRegistry = new AgentOpenRegistry()

  // DSH 0.1.7 replaced the registrable settings namespace with a forms
  // service over the profile's own entries: a form is addressed by the plugin
  // ROW's Loader entry id, its schema is this module's exported `Config`, and
  // its value is the live fiber config. The client still reaches the
  // preferences through the plugin's own fenced routes below
  // ('settings.get'/'settings.update'), which now call `describe`/`update`.
  // Deployments without a settings service simply never fill the face and the
  // client falls back to the schema defaults.
  let settingsFace: SidebarSettingsFace | undefined
  // The model-facing `sidebar_open` tool is gated on the side-card setting
  // `agentOpenTools` (default off): nothing is injected until the user turns
  // the feature on; turning it off mid-session unregisters the tool.
  let openToolsDisposers: (() => void) | null = null
  // Creating the inject child registers an effect on this plugin's fiber, so
  // the call itself throws in an unload/restart window (cordis `effect()`
  // rejects `state === 5`). A skipped arm degrades to schema-default
  // preferences; the converged restart re-arms it (apply re-runs).
  safeInject(ctx, ['settings'], (sctx) => {
    // The form is the plugin ROW, so the id is whatever mounted this package:
    // this bundle's patch uses `better-sidebar`, an aggregate bundle mounts
    // the same package under its own id. A row the loader cannot identify has
    // no form, so the face stays absent and the client keeps the defaults.
    const ns = ownEntryId(ctx)
    if (ns === undefined) {
      ctx.logger?.warn?.('dsh-better-sidebar: no loader row for this package; Side card preferences stay at defaults')
      return
    }
    // The plugin ships its own Side card settings section, so the native
    // auto-form is opted out — otherwise Settings would render the same ~30
    // preference fields twice. The policy does not affect reads or writes.
    // Boot-early mounts can fire this callback while this plugin's fiber is
    // not ACTIVE yet, where `ctx.effect` throws CordisError ("cannot create
    // effect on inactive context") and would abort the whole `apply`. The
    // policy only suppresses the duplicate native auto-form, so a skip
    // degrades without touching the sidebar's own features — hence
    // safeEffect (degrade + warn), not a bare call.
    safeEffect(
      ctx,
      'settings page policy',
      () => sctx.settings.configure({ auto: false }, ctx.fiber),
    )
    const viewOf = (): { value?: unknown; revision?: number } => {
      const descriptor = sctx.settings.describe({ redactSecrets: true }).find(candidate => candidate.ns === ns)
      return descriptor === undefined
        ? { value: undefined, revision: undefined }
        : { value: descriptor.value, revision: descriptor.revision }
    }
    // Mutual exclusion with the dsh-web-ui family right panel: the aionui
    // panel's provider choice (`aionui-panel.rightPanel`) is the authority.
    // While it resolves to 'aionui-panel', this sidebar must not mount. A form
    // is addressed by its owner's profile entry id, which for that plugin is
    // the string its pre-0.1.7 section already used; absent row (no aionui
    // installed) = not disabled.
    const externalDisable = (): boolean => {
      const descriptor = sctx.settings.describe({ redactSecrets: true })
        .find(candidate => candidate.ns === AIONUI_PANEL_ENTRY)
      const value = descriptor?.value as { rightPanel?: unknown } | undefined
      return value?.rightPanel === 'aionui-panel'
    }
    // The model-facing open tool is gated on `agentOpenTools`
    // (default off): nothing is injected until the user turns the feature
    // on, and turning it off mid-session unregisters the tool and drops the
    // queued (undelivered) open requests. Already-delivered opens keep their
    // tabs — the tools' only lever is the queue, not the rendered state.
    const prefsOf = (): SidebarPrefs => {
      const value = viewOf().value
      return value !== null && typeof value === 'object' ? value as SidebarPrefs : SIDEBAR_PREFS_DEFAULTS
    }
    const syncOpenToolsGate = (): void => {
      if (prefsOf().agentOpenTools === true) {
        if (openToolsDisposers === null) {
          // `registerOpenTool` goes through the host `tools` service, which
          // owns its own effects — the same inactive-window exposure as every
          // other registration. A throw leaves `openToolsDisposers` null so
          // the next `get()` retriggers the gate (self-healing), and this
          // callback must never be the place apply dies.
          try {
            openToolsDisposers = registerOpenTool(
              ctx,
              agentOpenRegistry,
              (sessionId) => sessionCwdOf(ctx, sessionId),
              prefsOf,
            )
          } catch (error) {
            ctx.logger?.warn?.('dsh-better-sidebar: sidebar_open tool registration skipped (context not ready)', error)
          }
        }
      } else if (openToolsDisposers !== null) {
        openToolsDisposers()
        openToolsDisposers = null
        agentOpenRegistry.drainAll()
      }
    }
    settingsFace = {
      // Two triggers cover what the 0.1.6 namespace watch used to: the
      // plugin's own writes flow through `update`, and the client re-reads
      // this face on every `settings/document-updated` push. (The host emits
      // that event on the settings service's own context, which is not an
      // ancestor of this plugin's fiber, so a listener here would never run.)
      get: () => { syncOpenToolsGate(); return viewOf() },
      externalDisable,
      update: async (patch, expectedRevision) => {
        await sctx.settings.update(ns, patch, expectedRevision)
        return viewOf()
      },
    }
    syncOpenToolsGate()
    // The git queue reads its user concurrency from the same face — arm it as
    // soon as settings exist so a mounted-and-then-changed setting still wins.
    applyGitQueueConfig(() => settingsFace, ctx.logger)
    // A pre-0.1.7 release persisted these preferences through the file-backed
    // settings provider, which this release deleted. Import that section once.
    //
    // The loader must settle first: `describe()` only lists an entry whose
    // fiber is ACTIVE, and this callback runs the moment the settings SERVICE
    // appears — while the loader is still mounting rows, so this plugin's own
    // row is not in the form list yet and the import would silently find
    // "no form" and do nothing. Upstream's own settings migration waits the
    // same way (`ctx.root.loader.await().then(...)`).
    void Promise.resolve(ctx.loader?.await?.()).then(
      () => importLegacyPrefs(ctx, sctx.settings, ns),
    ).then((outcome) => {
      if (outcome === 'no-profile-home' || outcome === 'no-form') {
        ctx.logger.warn('dsh-better-sidebar: legacy preference import could not run (%s)', outcome)
        return
      }
      ctx.logger.info('dsh-better-sidebar: legacy preference import: %s', outcome)
    }).catch((error: unknown) => {
      ctx.logger.warn('dsh-better-sidebar: legacy preference import was rejected')
      ctx.logger.warn(error)
    })
  }, 'settings face arm')

  // ── JSON API ────────────────────────────────────────────────────────────
  // The live assistant stream buffer: DSH 0.1.5 publishes in-flight model
  // deltas as process-local `agent/assistant-stream` frames instead of the
  // durable `assistant/chunk` events 0.1.2 logged, so the side-chat
  // transcript and the inherited in-progress snapshot read them here. The
  // effect releases the listener on fiber disposal.
  // The live-buffer/hub constructions subscribe through a tolerant `on` (an
  // inactive-window fiber rejects even `ctx.on`, and a throwing apply parks
  // the fiber permanently — see boot-context.ts). A listener-less mount
  // degrades that one generation; the converged restart re-subscribes.
  const events = withTolerantEvents(ctx)
  const assistantLive = createAssistantLiveBuffer(events)
  safeAttach(ctx, 'live assistant stream buffer', () => () => { assistantLive.dispose() })
  // One archive task table per mount: the `archive.build` / `archive.status`
  // API methods write it, the GET /sidebar/archive route reads it. Teardown
  // kills a build still running and deletes the temp files it was holding —
  // an unmounted plugin must not leave orphan archives in the OS temp dir.
  const archiveTasks = createArchiveTasks()
  safeAttach(ctx, 'archive task table', () => () => { archiveTasks.dispose() })
  // ── 「历史发送」持久仓 + 种子扫描/实时记录 ─────────────────────────────
  // 存储根每次操作前重查：Side 卡偏好 historyStoragePath（settings 服务在场
  // 时读 live 配置，支持 ~ 展开），空/读取失败回落默认根。路径变更（含首次
  // 配置）由持久仓负责旧数据 best-effort 搬迁与内存索引作废。settings 服务
  // 缺席时读不到 prefs —— 回落默认根，与 settings 路由的降级同一口径。
  const historyStorageRootPref = (): string => {
    try {
      const value = settingsFace?.get().value
      const path = value !== null && typeof value === 'object'
        ? (value as SidebarPrefs).historyStoragePath
        : undefined
      return typeof path === 'string' ? path : ''
    } catch {
      return ''
    }
  }
  const historyStore = new PromptHistoryStore({ root: historyStorageRootPref, logger: ctx.logger })
  const historyLive = createPromptHistoryLive(events, historyStore, { logger: ctx.logger })
  safeAttach(ctx, 'prompt-history live recorder', () => () => { historyLive.dispose() })
  const historyApi = buildPromptHistoryApi(ctx, { store: historyStore, live: historyLive })
  // The side-chat push hub is built BEFORE the api table (its ws upgrade
  // route is still registered further below): the sidechat.* routes hold it
  // and poke `notifyThreads()` whenever the thread SET changes (create /
  // first-rename / dispose) — a change no session append may announce, so
  // the routes must be able to reach the hub directly. The census injection
  // arms the threads channel's DATA mode: with rootIds reported, the hub
  // computes the same enumeration the `sidechat.threads` route answers and
  // pushes the diffed rows over the wire instead of a pull-me empty frame.
  const sidechatPush: SidechatPushHub = createSidechatPushHub(events, {
    threadsCensus: (rootIds) => sidechatThreadsCensus(ctx, rootIds),
  })
  safeAttach(ctx, 'side-chat push hub', () => () => { sidechatPush.dispose() })
  // buildApi mounts the workflow event mirror, whose `session/event`
  // subscription rides the tolerant `on` — the api table's per-request ctx
  // reads delegate to the same context, only listener creation degrades.
  const api = buildApi(events, resolved, () => settingsFace, assistantLive, archiveTasks, historyApi, sidechatPush)
  // ── Route registration (boot-correct form) ──────────────────────────────
  // Every route/upgrade below goes through `serviceReadyRegister`: direct
  // `ctx.effect` registration while the service is resolvable (hot insert,
  // tests, and the common boot where the static inject already resolved
  // webServer), else `ctx.inject(['webServer'], …)` — the healthy
  // bundles-plugin mount form — so the route still lands once the service
  // activates. Neither step may throw: a throwing apply parks the fiber with
  // every route of the previous generation already unregistered.
  serviceReadyRegister(ctx, (webServer) => webServer.register({
    kind: 'prefix',
    path: '/sidebar/api',
    handler: async (req, res) => {
      if (!fence(req)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
        return
      }
      const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
      const method = pathname.startsWith('/sidebar/api/') ? pathname.slice('/sidebar/api/'.length) : undefined
      if (method === undefined || method.includes('/')) {
        writeError(res, new SidebarError('not-found', 'unknown sidebar API method', 404))
        return
      }
      try {
        const payload = await readJsonBody(req)
        // Own properties only. The dispatch table is an object literal, so a
        // bare lookup resolved Object.prototype members as "methods":
        // POST /sidebar/api/constructor answered 200 {}, toString answered
        // 200 "[object Undefined]", valueOf/hasOwnProperty answered 500.
        // The typeof guard also rejects a non-function own value.
        const handler = Object.hasOwn(api, method) ? api[method] : undefined
        if (typeof handler !== 'function') {
          throw new SidebarError('not-found', `unknown sidebar API method "${method}"`, 404)
        }
        writeOk(res, await handler(payload))
      } catch (error) {
        writeError(res, error)
      }
    },
  }), 'dsh-better-sidebar: /sidebar/api routes')

  // ── Raw upload route ───────────────────────────────────────────────────
  // One request writes one file without JSON/base64 inflation. Folder uploads
  // send each file with a relativePath, preserving the selected directory
  // tree. Bytes stream to a temp sibling and are renamed into place, so a
  // failed or oversized upload never leaves a partial file (see
  // fs-operations.ts for the containment and shape rules).
  serviceReadyRegister(ctx, (webServer) => webServer.register({
    kind: 'exact',
    path: '/sidebar/upload',
    handler: async (req, res) => {
      if (!fence(req)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
        return
      }
      try {
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        const sessionId = url.searchParams.get('sessionId')
        const dir = url.searchParams.get('dir')
        const relativePath = url.searchParams.get('relativePath')
        if (sessionId === null || dir === null || relativePath === null || relativePath.trim() === '') {
          throw new SidebarError('bad-request', 'sessionId, dir, and relativePath are required')
        }
        const cwd = await activeWorktreeRootOf(ctx, sessionId, await sessionCwdOf(ctx, sessionId, url.searchParams.get('cwd') ?? undefined))
        const { path, size } = await writeWorkspaceUpload({
          cwd,
          dir,
          relativePath,
          chunks: req,
        })
        writeOk(res, { path, size })
      } catch (error) {
        writeError(res, error)
      }
    },
  }), 'dsh-better-sidebar: /sidebar/upload route')

  // ── Editor save route ──────────────────────────────────────────────────
  // The document IS the body: no JSON string-escaping, so the 1 MiB JSON
  // envelope no longer caps what an editor can write back. The encoding and
  // line-ending round-trip lives in writeWorkspaceText, unchanged.
  serviceReadyRegister(ctx, (webServer) => webServer.register({
    kind: 'exact',
    path: '/sidebar/write',
    handler: async (req, res) => {
      if (!fence(req)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
        return
      }
      try {
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        const sessionId = url.searchParams.get('sessionId')
        const path = url.searchParams.get('path')
        if (sessionId === null || path === null || path === '') {
          throw new SidebarError('bad-request', 'sessionId and path are required')
        }
        const cwd = await activeWorktreeRootOf(ctx, sessionId, await sessionCwdOf(ctx, sessionId, url.searchParams.get('cwd') ?? undefined))
        // Optimistic concurrency: the client sends the mtime its draft was
        // based on. Absent = no gate (a brand-new file has no baseline).
        const raw = url.searchParams.get('expectedMtimeMs')
        const parsed = raw === null ? Number.NaN : Number(raw)
        const expectedMtimeMs = Number.isFinite(parsed) ? parsed : undefined
        const content = await readTextBody(req, WRITE_BODY_GUARD_BYTES)
        const result = await writeWorkspaceText({
          cwd,
          path,
          content,
          ...(expectedMtimeMs === undefined ? {} : { expectedMtimeMs }),
        })
        writeOk(res, { ok: true, ...result })
        // ── Cross-plugin save broadcast (v0.27.0) ──────────────────────────
        // Any host plugin can learn about (or hook into) this save with
        // `ctx.on('better-sidebar/file-saved', …)` — the cordis event bus is
        // shared across plugin contexts, so this reaches every consumer.
        // Fired AFTER the response is committed and guarded twice over: a
        // listener that throws must never turn a finished save into an error
        // envelope (cordis `emit` dispatches synchronously and lets listener
        // errors propagate to the caller), and a test double without the
        // event API keeps a working save route (same degrade as the
        // workflow-routes mirror's `ctx.on` probe).
        if (typeof ctx.emit === 'function') {
          try {
            ctx.emit('better-sidebar/file-saved', {
              sessionId,
              cwd,
              path,
              // Both fields come from the write result itself (`size` measured
              // on disk, absent only when the post-write stat failed).
              ...(result.size !== undefined ? { size: result.size } : {}),
              ...(result.mtimeMs !== undefined ? { mtimeMs: result.mtimeMs } : {}),
              at: Date.now(),
            })
          } catch (error) {
            console.error('[dsh-better-sidebar] file-saved listener error:', error)
          }
        }
      } catch (error) {
        writeError(res, error)
      }
    },
  }), 'dsh-better-sidebar: /sidebar/write route')

  // ── Lazy chunk route (client bundle splits) ─────────────────────────────
  // Serves the client half's split bundles (lib/client-<name>.js) so the
  // heavy preview/terminal libraries load on first use, not at page start
  // (see bundle-route.ts / src/client/chunk-loader.ts).
  serviceReadyRegister(ctx, (webServer) => registerBundleRoute(ctx, fence, webServer), 'dsh-better-sidebar: /sidebar/bundle chunk route')

  // ── Archive routes (zip one selection, watch it build, download it) ─────
  // The file tree's "zip and download" action is a three-step flow: POST
  // `archive.build` fences every `path` through the SAME workspace fence as
  // fs.tree / /sidebar/file and returns an id IMMEDIATELY; the system's zip
  // (or tar) packs the selection into a temp file in the background, reported
  // through `archive.status`; and GET /sidebar/archive STREAMS the finished
  // file once, with the RFC 5987 disposition. `archiveTasks` owns the
  // concurrency cap, the TTL, and deleting the temp file.
  serviceReadyRegister(ctx, (webServer) => webServer.register({
    kind: 'exact',
    path: '/sidebar/archive',
    handler: async (req, res) => {
      if (!fence(req)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
        return
      }
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
        return
      }
      try {
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        await respondArchiveDownload(archiveTasks, {
          sessionId: url.searchParams.get('sessionId'),
          id: url.searchParams.get('id'),
        }, res)
      } catch (error) {
        writeError(res, error)
      }
    },
  }), 'dsh-better-sidebar: /sidebar/archive route')

  // ── Media route (images for the editor) ─────────────────────────────────
  serviceReadyRegister(ctx, (webServer) => webServer.register({
    kind: 'prefix',
    path: '/sidebar/file',
    handler: async (req, res) => {
      if (!fence(req)) {
        res.writeHead(403)
        res.end('forbidden')
        return
      }
      if (req.method !== 'GET') {
        res.writeHead(405)
        res.end()
        return
      }
      try {
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        const sessionId = url.searchParams.get('sessionId')
        const raw = url.searchParams.get('path')
        if (sessionId === null || raw === null) throw new SidebarError('bad-request', 'sessionId and path are required')
        const cwd = await activeWorktreeRootOf(ctx, sessionId, await sessionCwdOf(ctx, sessionId, url.searchParams.get('cwd') ?? undefined))
        // Resolution is the shared contract's alone: relative joins the
        // session cwd, absolute stays, `~` expands against the home (#713),
        // remote-mirror namespaces project. Pre-joining here would paste a
        // `~` target after the cwd and hide it from the resolver. The read
        // side probes the workspace-dir-prefix reading of a chat-spelled
        // path (see path-security.resolveTargetCompat).
        const path = await resolveTargetCompat(cwd, raw)
        const info = await statFileForRoute(path)
        if (!info.isFile()) {
          throw new SidebarError('fs-error', 'not a file', 400)
        }
        const type = mediaTypeForPath(path)
        // Raw bytes either way (binary-safe); ?download=1 switches the
        // disposition so the browser saves the file instead of showing it.
        const headers: Record<string, string> = { 'content-type': type, 'cache-control': 'no-cache' }
        // An SVG is a scriptable DOCUMENT, not an inert image: navigating to
        // this URL directly would run its <script> in the GUI's origin, with
        // same-origin access to /sidebar/api/*. The sibling html route already
        // sandboxes for exactly this reason; mirror it here. The CSP applies
        // to the document, so <img src> embedding is unaffected.
        if (type === 'image/svg+xml') {
          headers['content-security-policy'] = "sandbox; object-src 'none'"
          headers['x-content-type-options'] = 'nosniff'
          headers['referrer-policy'] = 'no-referrer'
        }
        if (url.searchParams.get('download') === '1') {
          headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(basename(path))}`
        }
        // Streamed, not buffered: there is no size gate left, and the host's
        // memory stays flat whatever the file weighs (see file-stream.ts).
        await streamFileToResponse(path, info.size, res, headers)
      } catch (error) {
        writeError(res, error)
      }
    },
  }), 'dsh-better-sidebar: /sidebar/file media route')


  // ── HTML preview route (sandboxed HTML + its relative assets) ───────────
  // Serves files under the session cwd for the built-in HTML previewer. The
  // URL is path-encoded (see html-route.ts) so the previewed page's relative
  // assets (./style.css, img/x.png) resolve back into this route with the
  // session scope intact — a query-encoded URL would drop the scope when the
  // browser resolves relatives. Every response carries the CSP `sandbox`
  // directive: inside the editor's iframe the sandbox ATTRIBUTE is the
  // boundary, this header is defense-in-depth so even a top-level load of
  // the URL (e.g. a popup opened by a previewed page) stays in an opaque
  // origin with no same-origin access to the GUI.
  serviceReadyRegister(ctx, (webServer) => webServer.register({
    kind: 'prefix',
    path: '/sidebar/html',
    handler: async (req, res) => {
      if (!fence(req)) {
        res.writeHead(403)
        res.end('forbidden')
        return
      }
      if (req.method !== 'GET') {
        res.writeHead(405)
        res.end()
        return
      }
      try {
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        const decoded = decodeHtmlUrl(url.pathname)
        if (!decoded.ok) {
          writeError(res, new SidebarError('bad-request', decoded.message, decoded.status))
          return
        }
        const { sessionId, path } = decoded.ref
        // The session's authoritative cwd (client cwd cannot ride in the URL
        // — the path encoding has no query; a detached first request falls
        // back to the process cwd and is normally refused by the workspace
        // real-path guard, with the same semantics as the media route's
        // fallback.
        const cwd = await activeWorktreeRootOf(ctx, sessionId, await sessionCwdOf(ctx, sessionId))
        const absolute = await resolveTargetCompat(cwd, path)
        const info = await statFileForRoute(absolute)
        if (!info.isFile()) {
          throw new SidebarError('fs-error', 'not a file', 400)
        }
        const type = mediaTypeForPath(absolute)
        // Streamed for the same reason as the media route: the previewed page
        // and every relative asset it pulls through here are unbounded now.
        await streamFileToResponse(absolute, info.size, res, {
          'content-type': type === 'text/html' ? 'text/html; charset=utf-8' : type,
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          // The sandbox directive (no allow-same-origin → opaque origin) is
          // the previewer's security boundary even for top-level loads;
          // object-src 'none' blocks plugin embeds.
          'content-security-policy': "sandbox allow-scripts allow-popups allow-downloads allow-modals; object-src 'none'",
        })
      } catch (error) {
        writeError(res, error)
      }
    },
  }), 'dsh-better-sidebar: /sidebar/html preview route')

  // ── Performance probe dump (read-only diagnostics) ──────────────────────
  // `GET /sidebar/perf` answers the host probe's ring buffer as JSON — the
  // only way to read it without a console attached. It is read-only by
  // construction: the handler calls `perf.snapshot()` and nothing else, so no
  // file content, no session log and no git output can be reached through it.
  // The same-origin fence is the one every /sidebar route applies (a foreign
  // site cannot read the response), and the response carries durations,
  // counters, channel names, session ids and paths — no file bodies.
  serviceReadyRegister(ctx, (webServer) => webServer.register({
    kind: 'exact',
    path: '/sidebar/perf',
    handler: async (req, res) => {
      if (!fence(req)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
        return
      }
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
        return
      }
      perf.count('http.perf.read')
      writeJson(res, 200, {
        enabled: perf.enabled,
        thresholdMs: perf.thresholdMs,
        capacity: perf.capacity,
        serverTime: Date.now(),
        records: perf.snapshot(),
      })
    },
  }), 'dsh-better-sidebar: /sidebar/perf probe route')

  // ── Agent opens push WebSocket ─────────────────────────────────────────
  // Pushes `sidebar_open` requests for one session to the sidebar view: the
  // host queues each request in the registry (consume-on-send), so a
  // connected view applies it immediately and a disconnected one gets the
  // replay when it attaches. The client mirrors each request into an
  // editor / folder-window / browser tab open.
  const agentOpenWss = new WebSocketServer({ noServer: true })
  serviceReadyRegister(ctx, (webServer) => webServer.registerUpgrade({
    path: '/sidebar/ws/agent-opens',
    handler: (req, socket, head) => {
      if (!fence(req)) {
        socket.destroy()
        return
      }
      agentOpenWss.handleUpgrade(req as unknown as IncomingMessage, socket as unknown as Duplex, head as Buffer, (ws) => {
        void attachAgentOpen(agentOpenRegistry, ws, req)
      })
    },
  }), 'dsh-better-sidebar: agent-opens push WebSocket')

  // ── File-tree directory watch WebSocket ────────────────────────────────
  // RETIRED: the file tree no longer watches directory changes — the tree
  // re-lists through the surfaces that own the writes (mutations invalidate
  // their own caches) plus one catch-up pull per mount. The endpoint and its
  // per-connection watcher module (fs-watch.ts) were removed with the
  // client's calls; `/sidebar/ws/feed` multiplexes every surviving push
  // channel over one socket.

  // ── Git change push WebSocket ─────────────────────────────────────────
  // The git-domain surfaces (the shared status store's ink, the changes
  // tab's worktree inventory / branches / history, the round lenses' log
  // and range diff) used to advance on client-side `usePolling` timers.
  // This socket replaces them with the host-side watch model: the host
  // watches
  // each subscribed worktree's files AND its git metadata (HEAD / index /
  // refs / logs / linked-worktree admin dirs — every branch switch,
  // commit, stage and `git worktree add` lands there) and pushes one
  // debounced, data-free invalidation naming the checkout; the client
  // re-pulls the affected api one-shot. No server timer ever runs git,
  // and the client has no polling fallback — a dropped socket is
  // answered with reconnects and one catch-up pull.
  const gitWss = new WebSocketServer({ noServer: true })
  const gitPush = createGitWatchHub((message, error) => {
    ctx.logger.warn(`dsh-better-sidebar: ${message}`)
    if (error !== undefined) ctx.logger.warn(error)
  })
  // The hub holds real fs watchers, so safeAttach (not a bare effect): a
  // failed ownership registration releases the hub immediately instead of
  // leaking watches; the converged restart re-creates it.
  safeAttach(ctx, 'git push hub', () => () => { gitPush.dispose() })
  serviceReadyRegister(ctx, (webServer) => webServer.registerUpgrade({
    path: '/sidebar/ws/git',
    handler: (req, socket, head) => {
      if (!fence(req)) {
        socket.destroy()
        return
      }
      gitWss.handleUpgrade(req as unknown as IncomingMessage, socket as unknown as Duplex, head as Buffer, (ws) => {
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        const sessionId = url.searchParams.get('sessionId')
        if (sessionId === null) {
          ws.close(1008, 'sessionId is required')
          return
        }
        // The same cwd chain every git route resolves against, so the
        // watched worktrees are the ones the git inventory answers with.
        gitPush.attach(ws, async () => activeWorktreeRootOf(ctx, sessionId, await sessionCwdOf(ctx, sessionId)))
      })
    },
  }), 'dsh-better-sidebar: git push WebSocket')

  // ── File-tree background-job push WebSocket ───────────────────────────
  // The file tree's two background jobs — the zip-and-download build
  // (`archive.status` every 250ms) and the paste/move transfer
  // (`fs.transferStatus` every 400ms) — used to advance on client-side poll
  // timers. This socket replaces both: the client names the job ids it
  // follows (`{op:'watch',jobs:[...]}`, a full replacement), the host pushes
  // a frame per meaningful change (an archive's settle; a transfer's
  // coalesced byte progress, its cancel flag and its terminal state — the
  // coalescing window lives in fs-transfer.ts), and every newly watched id
  // is answered with its CURRENT snapshot so a settle that raced the
  // subscription is still delivered. No timer here ever issues a status
  // read, and the client has no polling fallback — a dropped socket is
  // answered with reconnects and one catch-up fetch. Archive frames are
  // session-fenced exactly like `archive.status`; transfer frames are
  // capability-scoped by the job's uuid, like their status route.
  const fsJobsWss = new WebSocketServer({ noServer: true })
  const fsJobsPush = createFsJobsPushHub({
    warn: (message, error) => {
      ctx.logger.warn(`dsh-better-sidebar: ${message}`)
      if (error !== undefined) ctx.logger.warn(error)
    },
    readTransfer: (id) => transferStatus(id),
    readArchive: (id, sessionId) => archiveTasks.snapshot(id, sessionId),
  })
  // Registry sinks (both registered before any socket can attach, so no
  // settle can slip between the hub and its sources). safeAttach with the
  // attach INSIDE: the disposer exists only after the sink is bound, and a
  // failed ownership registration releases the sink instead of leaking it
  // into the module-level transfer registry.
  safeAttach(ctx, 'transfer push sink', () => onTransferUpdate((status) => { fsJobsPush.pushTransfer(status) }))
  safeAttach(ctx, 'archive push sink', () => archiveTasks.onSettle((event) => { fsJobsPush.pushArchive(event) }))
  safeAttach(ctx, 'fs-jobs push hub', () => () => { fsJobsPush.dispose() })
  serviceReadyRegister(ctx, (webServer) => webServer.registerUpgrade({
    path: '/sidebar/ws/fs-jobs',
    handler: (req, socket, head) => {
      if (!fence(req)) {
        socket.destroy()
        return
      }
      fsJobsWss.handleUpgrade(req as unknown as IncomingMessage, socket as unknown as Duplex, head as Buffer, (ws) => {
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        fsJobsPush.attach(ws, url.searchParams.get('sessionId') ?? undefined)
      })
    },
  }), 'dsh-better-sidebar: fs-jobs push WebSocket')

  // ── Side-chat live push WebSocket ──────────────────────────────────────
  // The side-chat transcript polls `sidechat.events`; this socket tells it
  // WHEN to pull instead, so a streaming answer, a just-claimed message and a
  // finished tool call appear immediately rather than on the next 2s tick.
  // Frames carry only the stale thread id (never event bodies), so the
  // transcript transport, its afterSeq deltas and its tail cap are unchanged.
  // (`sidechatPush` itself is built next to the api table above — the
  // sidechat routes hold it and poke notifyThreads() on thread-set changes.)
  const sidechatWss = new WebSocketServer({ noServer: true })
  serviceReadyRegister(ctx, (webServer) => webServer.registerUpgrade({
    path: '/sidebar/ws/sidechat',
    handler: (req, socket, head) => {
      if (!fence(req)) {
        socket.destroy()
        return
      }
      sidechatWss.handleUpgrade(req as unknown as IncomingMessage, socket as unknown as Duplex, head as Buffer, (ws) => {
        sidechatPush.attach(ws)
      })
    },
  }), 'dsh-better-sidebar: side-chat push WebSocket')

  // ── Session push WebSocket ─────────────────────────────────────────────
  // The client reads `session.phase` and `session.cwd` ONLY through this
  // socket — no HTTP poll, not even a mount-time fetch. A dropped socket is
  // answered with reconnects (the client backs off 1s → 15s, reset on
  // success), never with HTTP asks. A first user/assistant message flips
  // the blank phase; a watch (re)subscription resolves and pushes the
  // CURRENT phase (`{kind:'phase', sessionId, blank}` — `blank:true` means
  // still waiting) through `resolvePhase`, and a watch or a coalesced
  // tool/call burst resolves the live cwd through `resolveCwd` and pushes
  // `{kind:'cwd', sessionId, cwd, root, parent}`. Both resolvers ARE the
  // very HTTP routes (`resolvePhase` calls `session.phase`, `resolveCwd`
  // calls `session.cwd` with `fresh: true`, skipping the 3s TTL cache), so
  // the pushed answers can never disagree with what the routes (kept for
  // one-shot consumers such as the settings page) would return; a failed
  // phase resolution pushes nothing (the client keeps waiting over the
  // reconnect) and a failed cwd resolution degrades to the bare
  // `{kind:'cwd', sessionId}` frame current clients ignore — the next
  // tool/call burst re-resolves and re-pushes over the same socket.
  const sessionWss = new WebSocketServer({ noServer: true })
  // The two live answers, hoisted so the legacy hub AND the feed's session
  // channel resolve through the very same closures (no second implementation):
  // 同源：直接调用 `session.phase` / `session.cwd` 路由实现本身（HTTP 派发同样是
  // handler(payload)）—— 推送答案即路由答案，不存在第二份实现。
  // （类型层收窄掉 noUncheckedIndexedAccess 给 Record 查找附加的 undefined，
  // buildApi 的字面量返回保证这两个方法存在；纯类型断言，无运行时行为。）
  const resolveSessionPhase = async (sessionId: string): Promise<{ blank: boolean }> => {
    const perfStartedAt = perf.enabled ? performance.now() : 0
    try {
      const answer = await (api['session.phase'] as ApiMethod)({ sessionId })
      // The event count of the resolved snapshot rides the `session.phase`
      // span (the route takes the snapshot exactly once); this span measures
      // the resolver's own round trip — what a tool/call burst really costs.
      if (perf.enabled) perf.span('session.resolvePhase', performance.now() - perfStartedAt, { sessionId, blank: (answer as { blank?: unknown }).blank === true })
      return answer as { blank: boolean }
    } catch (error) {
      if (perf.enabled) perf.span('session.resolvePhase', performance.now() - perfStartedAt, { sessionId, failed: true })
      throw error
    }
  }
  const resolveSessionCwd = async (sessionId: string): Promise<{ sessionId: string; cwd: string; root: string; parent: string | null }> => {
    const perfStartedAt = perf.enabled ? performance.now() : 0
    try {
      // `fresh: true` 跳过 3s TTL 缓存。
      const answer = await (api['session.cwd'] as ApiMethod)({ sessionId, fresh: true })
      if (perf.enabled) {
        perf.span('session.resolveCwd', performance.now() - perfStartedAt, {
          sessionId,
          fresh: true,
          // Deterministic, not a guess: fresh bypasses the TTL cache. Whether
          // the underlying git probe ran/cached is on the `worktree.*` spans.
          cacheHit: false,
        })
      }
      return answer as { sessionId: string; cwd: string; root: string; parent: string | null }
    } catch (error) {
      if (perf.enabled) perf.span('session.resolveCwd', performance.now() - perfStartedAt, { sessionId, fresh: true, failed: true })
      throw error
    }
  }
  const sessionPush = createSessionPushHub(events, {
    resolvePhase: resolveSessionPhase,
    resolveCwd: resolveSessionCwd,
  })
  safeAttach(ctx, 'session push hub', () => () => { sessionPush.dispose() })
  // The prompt-history recorder was built BEFORE this hub (the api table needs
  // it), so the "new records" callback is attached here via a sink
  // registration instead of a constructor argument — the same order problem
  // the settings face solves with getSettings. safeAttach with the attach
  // inside: the disposer exists only after the sink is bound; a failed
  // ownership registration releases the sink instead of leaving a detached
  // listener on a hub generation that is about to be rebuilt.
  safeAttach(
    ctx,
    'prompt-history push sink',
    () => historyLive.onRecords((sessionId, records) => { sessionPush.notifyHistory(sessionId, records) }),
  )
  // Same order problem, second sink: the seed scan's START/FINISH broadcast
  // (`history-seed` frames) — the tab's seeding strip and its one-shot
  // completion refetch ride this instead of polling `history.list`.
  safeAttach(
    ctx,
    'prompt-history seed-state sink',
    () => historyLive.onSeed((projectRoot, seeding) => { sessionPush.notifyHistorySeed(projectRoot, seeding) }),
  )
  serviceReadyRegister(ctx, (webServer) => webServer.registerUpgrade({
    path: '/sidebar/ws/session',
    handler: (req, socket, head) => {
      if (!fence(req)) {
        socket.destroy()
        return
      }
      sessionWss.handleUpgrade(req as unknown as IncomingMessage, socket as unknown as Duplex, head as Buffer, (ws) => {
        sessionPush.attach(ws)
      })
    },
  }), 'dsh-better-sidebar: session push WebSocket')

  // ── Multiplexed feed WebSocket ─────────────────────────────────────────
  // One socket for every push channel the five endpoints above used to cost
  // one connection each: the client opens `/sidebar/ws/feed` once per view
  // and speaks `{"op":"sub"|"unsub","channel",...}` control frames; every
  // (channel, sessionId, args) triple is one subscription with its own
  // refcounted server-side resource, and frames ride a
  // `{"channel","sessionId"?,"data"}` envelope. The protocol and the
  // multiplexer live in ws-feed.ts, the per-channel semantics (what a sub
  // means, which args each channel takes) in feed-channels.ts — both built
  // on the SAME hub seams the legacy endpoint shells above attach through,
  // so the two transports cannot drift. The legacy endpoints stay mounted
  // for the not-yet-switched clients (conservative release) and become dead
  // code only once no client opens them; `/sidebar/ws/fs-watch` was removed
  // outright with the feature (no channel here multiplexes it).
  const feedHandlers: Record<string, FeedChannelHandler> = createFeedChannelHandlers({
    sessionRootOf: async (sessionId) => activeWorktreeRootOf(ctx, sessionId, await sessionCwdOf(ctx, sessionId)),
    agentOpenRegistry,
    gitPush,
    fsJobsPush,
    sessionPush,
    sidechatPush,
  })
  const feedWss = new WebSocketServer({ noServer: true })
  serviceReadyRegister(ctx, (webServer) => webServer.registerUpgrade({
    path: '/sidebar/ws/feed',
    handler: (req, socket, head) => {
      if (!fence(req)) {
        socket.destroy()
        return
      }
      feedWss.handleUpgrade(req as unknown as IncomingMessage, socket as unknown as Duplex, head as Buffer, (ws) => {
        attachFeedSocket(feedHandlers, ws)
      })
    },
  }), 'dsh-better-sidebar: multiplexed feed WebSocket')

  // Final teardown, same invariant as every other effect: a failed
  // ownership registration (inactive window) releases everything inline
  // instead of leaking sockets; the converged restart rebuilds them.
  safeAttach(ctx, 'teardown', () => () => {
    openToolsDisposers?.()
    agentOpenRegistry.dispose()
    agentOpenWss.close()
    gitWss.close()
    fsJobsWss.close()
    sidechatWss.close()
    sessionWss.close()
    feedWss.close()
  })
}

/**
 * Open one agent-opens subscription — the shared seam both transports ride:
 * the legacy `/sidebar/ws/agent-opens` endpoint shell (one per socket) and
 * the feed's `agent-opens` channel (one per sub key). Attach replays the
 * queued (undelivered) requests for the session; the returned disposer
 * detaches the view again so later opens queue instead of accumulating on
 * a dead socket.
 * @param registry - the open-request registry.
 * @param sessionId - the session whose sidebar the view serves.
 * @param send - delivers one open request to the view.
 * @returns the disposer.
 */
function openAgentOpensSubscription(
  registry: AgentOpenRegistry,
  sessionId: string,
  send: (request: AgentOpenRequest) => void,
): () => void {
  return registry.attach(sessionId, send)
}

/** Push queued `sidebar_open` requests for one session to a connected view. */
async function attachAgentOpen(
  registry: AgentOpenRegistry,
  ws: WebSocket,
  req: SidebarHttpRequest,
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const sessionId = url.searchParams.get('sessionId')
    if (sessionId === null) {
      ws.close(1008, 'sessionId is required')
      return
    }
    const unsubscribe = openAgentOpensSubscription(registry, sessionId, (request) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(request))
      }
    })
    ws.on('close', () => { unsubscribe() })
    ws.on('error', () => { unsubscribe() })
  } catch (error) {
    ws.close(1011, error instanceof Error ? error.message : String(error))
  }
}
