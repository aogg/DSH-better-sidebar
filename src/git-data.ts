/**
 * In-process direct reads of the cheap, read-only git metadata the side card
 * polls: `HEAD` → oid, the current branch name, work-tree discovery and the
 * local branch list.
 *
 * ## Why this module exists
 *
 * Every one of those reads used to cost a `git` child process (measured on
 * this machine: `rev-parse HEAD` 17.9 ms p50, `--show-toplevel` 18 ms), and
 * the HEAD probe alone runs on EVERY cached route read (see `headOf` in
 * ./git-cache.ts — the changes tab's refresh loop pays it several times a
 * second). The answers themselves are a handful of bytes out of `.git/HEAD`,
 * one ref file and `packed-refs`: 2–4 `readFile`s, ~30–60 µs. A probe run for
 * the sibling plugin (`dsh-git-idea/.dsh/tmp/isogit-probe/report.md`) measured
 * 25–100× on exactly this class of read ("references / HEAD"), while it also
 * showed everything else — `status`, `diff`, `show`, `log`, `blame`,
 * `worktree`, `submodule`, network — must STAY on the git binary (object
 * database walks, index scans and semantics this layer deliberately does not
 * own). So: this layer replaces the ref/HEAD reads only; every other command
 * keeps the exact subprocess path it had.
 *
 * ## The one rule: it may only ever answer EXACTLY what git would answer
 *
 * Any doubt — an unfamiliar `.git` shape, a reftable repo, a ref whose content
 * is not an oid, a repository owned by another user (git's "dubious
 * ownership" refusal), a permission denial, any thrown error — answers `null`
 * from the public functions below, and the caller runs the CLI it always ran.
 * That is why every function is shaped `<T> | null` where `null` means "not my
 * answer, ask git"; the callers in ./git.ts and ./git-cache.ts were already
 * spelled that way (they had a `catch`/`try` there), so wiring them up changed
 * no observable behavior, only the number of spawned processes.
 *
 * ## Three layers, each replaceable
 *
 * 1. an OPTIONAL provider package (the seam in {@link installGitDataProvider});
 *    nothing is installed today and the layer is dormant, but a pure-JS
 *    implementation (isomorphic-git and friends) can be dropped in with one
 *    line in index.ts — every caller stays untouched;
 * 2. the pure `node:fs` implementation in this file (the default: no
 *    dependency, no native module, no napi addon);
 * 3. the existing git CLI inside ./git.ts / ./git-cache.ts, untouched.
 *
 * ## Switch and circuit breaker
 *
 * `gitDataMode` (config.ts + the `DSH_SIDEBAR_GIT_DATA` env override):
 * `auto` (default) = direct read first, CLI when this layer declines; `js` =
 * the same thing, pinned for tests/benchmarks; `cli` = the layer is switched
 * off entirely and the plugin behaves exactly as before it existed.
 * A thrown error trips a per-repository breaker: five minutes of CLI-only
 * reads plus one `[gitdata][fell-back]` line naming the feature, repository,
 * reason and expiry. An exception is never handed to a caller.
 *
 * ## What this module never does
 *
 * It only ever `stat`s and `readFile`s: no `.git` write, no lock file, no
 * index touch, no `git` invocation. It also cannot see a remote workspace —
 * an `ssh://` cwd has no local `.git` to read, so those fall back to the
 * remote-CLI channel in ./git.ts exactly as before.
 * @module dsh-better-sidebar/git-data
 */

import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import type { Dirent, Stats } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/**
 * One direct-read answer. The public functions return `null` INSTEAD of this
 * shape when the layer cannot answer, and callers must then run the CLI path:
 * `{ value }` is an answer, `null` is "ask git".
 */
export interface GitDataReply<T> {
  value: T
}

/** `gitDataMode`: `auto`/`js` = direct read first, `cli` = switched off. */
export type GitDataMode = 'auto' | 'js' | 'cli'

/** Environment override, handy when a deployment needs to bisect a git read
 *  without editing its profile: `DSH_SIDEBAR_GIT_DATA=cli|js|auto`. Wrong
 *  values are ignored (the configured mode stands) — a typo must not silently
 *  switch a layer on or off. */
export const GIT_DATA_MODE_ENV = 'DSH_SIDEBAR_GIT_DATA'

/** Breaker window: after one direct-read exception, this repository answers
 *  from the CLI for five minutes. */
const BREAKER_MS = 5 * 60 * 1000

/** A complete object name (sha1 or sha256). */
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
/** A symbolic ref (`HEAD` is normally one of these). */
const SYMREF_RE = /^ref: (.+)$/
/** `.git` may be a FILE holding one `gitdir: <path>` line (worktree, submodule). */
const GITDIR_LINK_RE = /^gitdir: (.+)$/
/** Prefix of a normal local branch; `HEAD`'s symref target in every checkout. */
const HEADS_PREFIX = 'refs/heads/'

/**
 * Environment variables that change how git itself DISCOVERS the repository
 * (`GIT_DIR`, `GIT_WORK_TREE`, ceilings, cross-filesystem discovery). This
 * layer walks directories itself and would silently disagree with git, so any
 * of them being set sends every read back to the CLI — a wrong answer is
 * infinitely worse than a spawned process.
 */
const DISCOVERY_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
] as const

// ── Mode ────────────────────────────────────────────────────────────────────

let configuredMode: GitDataMode = 'auto'

/** Install the mode from the resolved plugin config (index.ts). */
export function configureGitData(mode: string | undefined): void {
  configuredMode = mode === 'cli' || mode === 'js' ? mode : 'auto'
}

/** The mode in force right now: the environment override wins, then the
 *  configured value, then `auto`. */
export function gitDataMode(): GitDataMode {
  const override = process.env[GIT_DATA_MODE_ENV]
  if (override === 'cli' || override === 'js' || override === 'auto') return override
  return configuredMode
}

// ── The optional provider package (layer 1) ─────────────────────────────────

/**
 * The seam a future pure-JS git package plugs into (isomorphic-git and the
 * like). Every method is optional and every method answers `undefined` for
 * "not mine" — the `node:fs` layer then answers, and the CLI after it. This
 * layer is tried FIRST because a package that can answer is by definition more
 * general than the file shapes encoded below.
 *
 * Nothing is installed today: {@link installGitDataProvider} has no caller in
 * the plugin body, so the resolver is absent and this whole branch stays cold.
 */
export interface GitDataProvider {
  /** Work-tree top level containing `dir`, or `null` when there is none. */
  workTreeRoot?(dir: string): Promise<string | null | undefined>
  /** Current branch short name (`'HEAD'` when detached). */
  currentBranch?(repo: string): Promise<string | undefined>
  /** `HEAD`'s object name, `null` when unborn. */
  headOid?(repo: string): Promise<string | null | undefined>
  /** Local branch short names, in `for-each-ref` order. */
  branchNames?(repo: string): Promise<string[] | undefined>
}

/** Lazily-resolved provider (a resolver keeps the package's import out of this
 *  module's load path — and out of the plugin's load path entirely while no
 *  deployment installs one). */
let providerResolver: (() => unknown) | undefined
/** `undefined` = not resolved yet, `null` = no provider. */
let resolvedProvider: GitDataProvider | null | undefined

/**
 * Install (or, with `undefined`, remove) the optional provider. Switching to a
 * package later is literally one line in `apply()`:
 *
 * ```ts
 * installGitDataProvider(() => createIsomorphicGitAdapter())
 * ```
 */
export function installGitDataProvider(resolver: (() => unknown) | undefined): void {
  providerResolver = resolver
  resolvedProvider = undefined
}

/** The provider of the moment, or `null` when none is installed/usable. */
function providerOf(): GitDataProvider | null {
  if (resolvedProvider !== undefined) return resolvedProvider
  if (providerResolver === undefined) {
    resolvedProvider = null
    return null
  }
  let candidate: unknown
  try {
    candidate = providerResolver()
  } catch (error) {
    // A package that fails to load is "no provider", never a broken read: the
    // fs layer and the CLI are both still there, so log once and carry on.
    noteOnce('provider-threw', `[gitdata][provider-unavailable] reason=${describeError(error)} (加载失败) —— 回退 fs 直读与 CLI`)
    resolvedProvider = null
    return null
  }
  if (candidate === null || typeof candidate !== 'object') {
    resolvedProvider = null
    return null
  }
  resolvedProvider = candidate as GitDataProvider
  return resolvedProvider
}

/**
 * Ask the provider, tolerating `undefined` (no answer) and swallowing a throw
 * into `undefined` — a package failure must degrade to the fs layer, never to
 * an exception in a route.
 */
async function providerAnswer<T>(
  feature: string,
  repo: string,
  ask: (provider: GitDataProvider) => Promise<T | null | undefined> | undefined,
): Promise<T | null | undefined> {
  const provider = providerOf()
  if (provider === null) return undefined
  try {
    const call = ask(provider)
    return call === undefined ? undefined : await call
  } catch (error) {
    noteOnce(`provider-${feature}-${repo}`, `[gitdata][provider-failed] feature=${feature} (功能) repo=${repo} (仓库) reason=${describeError(error)} (异常) —— 该读回退 fs 直读`)
    return undefined
  }
}

// ── Fallback bookkeeping: breaker + one-shot notes ──────────────────────────

/** repo key → breaker expiry (ms since epoch). */
const breakers = new Map<string, number>()
/** One logged line per key (bounded), so a permanent shape mismatch cannot
 *  flood the host log on every poll. */
const noted = new Map<string, number>()

/** Whether this repository is in its five-minute CLI-only window. */
function breakerOpen(repo: string): boolean {
  const until = breakers.get(breakerKey(repo))
  if (until === undefined) return false
  if (until > Date.now()) return true
  breakers.delete(breakerKey(repo))
  return false
}

/**
 * Record one direct-read exception: log it (with labeled fields, so an operator
 * can grep a feature/repo/reason triple) and stop trying this repository for
 * {@link BREAKER_MS}. The exception itself never travels further.
 */
function tripBreaker(feature: string, repo: string, error: unknown): void {
  const until = Date.now() + BREAKER_MS
  breakers.set(breakerKey(repo), until)
  console.error(
    `[gitdata][fell-back] feature=${feature} (功能)`
    + ` repo=${repo} (仓库)`
    + ` reason=${describeError(error)} (异常)`
    + ` until=${new Date(until).toISOString()} (熔断到期)`
    + ' —— 本进程内 5 分钟改走 CLI',
  )
}

/** Log one line per key at most (bounded map). */
function noteOnce(key: string, message: string): void {
  if (noted.has(key)) return
  if (noted.size >= 64) noted.delete(noted.keys().next().value as string)
  noted.set(key, Date.now())
  console.warn(message)
}

/** The breaker/notes map key of one repository path. */
function breakerKey(repo: string): string {
  const absolute = isAbsolute(repo) ? repo : resolve(repo)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/** Reset the breaker and one-shot log tables (tests/benchmarks only). */
export function resetGitDataState(): void {
  breakers.clear()
  noted.clear()
}

/** Whether this repository is currently inside a breaker window — the same
 *  predicate {@link gate} uses, exposed so an operator (or a spec) can see WHY
 *  a repository suddenly reads through the CLI, without waiting for the log
 *  line to scroll by. */
export function gitDataBreakerOpen(repo: string): boolean {
  return breakerOpen(repo)
}

/** One error's message for a log line. */
function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

// ── fs primitives ───────────────────────────────────────────────────────────
//
// "The file is not there" and "I may not read it" are ANSWERS this layer needs
// (respectively: an unborn ref, and "let the CLI report the failure"), not
// programming errors — so they are mapped to outcomes here. Everything else
// (EIO, EMFILE, a broken mount…) propagates to the caller, which trips the
// breaker and logs it: those are the failures a human must see, and they must
// not be silently folded into "not a repository".

/** One fs read outcome: the value, "absent", or "denied" (unreadable). */
type FsOutcome<T> = { kind: 'value'; value: T } | { kind: 'absent' } | { kind: 'denied' }

/** Map a filesystem error to an outcome, or `null` when it is a real error. */
function mapFsError(error: unknown): FsOutcome<never> | null {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return { kind: 'absent' }
  if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') return { kind: 'denied' }
  return null
}

/** `readFile(file, 'utf8')` with absent/denied as outcomes. */
async function readTextOf(file: string): Promise<FsOutcome<string>> {
  try {
    return { kind: 'value', value: await readFile(file, 'utf8') }
  } catch (error) {
    const mapped = mapFsError(error)
    if (mapped !== null) return mapped
    throw error
  }
}

/** `stat(file)` with absent/denied as outcomes. */
async function statOf(file: string): Promise<FsOutcome<Stats>> {
  try {
    return { kind: 'value', value: await stat(file) }
  } catch (error) {
    const mapped = mapFsError(error)
    if (mapped !== null) return mapped
    throw error
  }
}

/** `readdir(dir)` with absent/denied as outcomes. */
async function readdirOf(dir: string): Promise<FsOutcome<Dirent[]>> {
  try {
    return { kind: 'value', value: await readdir(dir, { withFileTypes: true }) }
  } catch (error) {
    const mapped = mapFsError(error)
    if (mapped !== null) return mapped
    throw error
  }
}

/** The first line of a ref/HEAD file, trimmed (git trims trailing CR/space). */
function firstLine(text: string): string {
  const cut = text.indexOf('\n')
  return (cut === -1 ? text : text.slice(0, cut)).trim()
}

/** The path spelling git itself prints for a work-tree top level: forward
 *  slashes on Windows (`git rev-parse --show-toplevel` prints `C:/x/y`), the
 *  native form elsewhere. */
function gitPathSpelling(path: string): string {
  return process.platform === 'win32' ? path.replaceAll('\\', '/') : path
}

/**
 * Whether a refname is one git could have created. Deliberately conservative
 * (`git check-ref-format` refuses exactly these shapes); a name this layer
 * considers illegal makes it DECLINE rather than disagree, so an unusual but
 * legal name costs one CLI spawn instead of a wrong list.
 */
function refNameOk(name: string): boolean {
  if (name.length === 0) return false
  if (name.includes('..') || name.includes('@{')) return false
  const last = name[name.length - 1]
  if (last === '.' || last === '/') return false
  // eslint-disable-next-line no-control-regex -- control characters are exactly what git refuses in a refname
  if (/[\u0000-\u0020\u007f~^:?*[\\]/.test(name)) return false
  for (const part of name.split('/')) {
    if (part === '' || part.startsWith('.')) return false
  }
  return true
}

/** Ref order is git's: byte order of the full refname (`strcmp` on the bytes),
 *  NOT JavaScript's UTF-16 code-unit order — the two disagree the moment a name
 *  carries an astral-plane character (verified against `for-each-ref`). */
function compareRefName(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

// ── Locating the git directory ──────────────────────────────────────────────

/**
 * What one directory turned out to be:
 * - `worktree` — a real checkout (`.git` dir or gitdir link), `root` is the
 *   directory holding it, `gitdir` its administrative dir, `common` the shared
 *   one (a linked worktree's refs/objects live there);
 * - `gitdir` — the path IS a git directory (a bare repository, or a subdirectory
 *   of one): git says "not inside a work tree" there, which every caller reads
 *   as "no repository root", and `HEAD` reads are still possible;
 * - `none` — no `.git` anywhere up the tree;
 * - `unsupported` — something IS there but this layer will not speak for it.
 */
type Located =
  | { kind: 'worktree'; root: string; gitdir: string; common: string }
  | { kind: 'gitdir' }
  | { kind: 'none' }
  | { kind: 'unsupported'; why: string }

/**
 * Whether `dir` is itself a git directory (bare repo, or the `.git` dir seen
 * from inside). `git` checks this at EVERY level while climbing, so
 * `git -C repo/.git/objects rev-parse HEAD` works; matching that is what keeps
 * a cwd inside `.git` from being reported as "inside the work tree".
 *
 * The three probes are issued TOGETHER: each `fs.promises` call is a threadpool
 * round-trip (~20–30 µs on this machine), not a syscall, so a sequential trio
 * would cost three round-trips where one suffices. The layer's whole budget is
 * ten-ish of these calls; the CLI it replaces costs ~18 000 µs.
 */
async function isGitDirectory(dir: string): Promise<'yes' | 'no' | 'denied'> {
  const [head, objects, refs] = await Promise.all([
    statOf(join(dir, 'HEAD')),
    statOf(join(dir, 'objects')),
    statOf(join(dir, 'refs')),
  ])
  if (head.kind === 'denied' || objects.kind === 'denied' || refs.kind === 'denied') return 'denied'
  const yes = head.kind === 'value'
    && objects.kind === 'value' && objects.value.isDirectory()
    && refs.kind === 'value' && refs.value.isDirectory()
  return yes ? 'yes' : 'no'
}

/**
 * Open one administrative git dir: validate it is a complete repository
 * (HEAD + objects + refs, following `commondir` for a linked worktree),
 * refuse the shapes this layer does not parse (reftable), and refuse a
 * repository whose owner is not this process (git's "dubious ownership"
 * refusal — the CLI must be the one to say so).
 *
 * `worktreeRoot` is `null` when the caller only knows the git dir itself (a
 * bare repository / a cwd inside `.git`), which can never be a work tree root.
 */
async function openGitDir(gitdir: string, worktreeRoot: string | null): Promise<Located> {
  // HEAD and `commondir` are independent reads: one round-trip, not two.
  const [head, commonFile] = await Promise.all([
    readTextOf(join(gitdir, 'HEAD')),
    readTextOf(join(gitdir, 'commondir')),
  ])
  if (head.kind !== 'value') return { kind: 'unsupported', why: 'head-missing' }
  let common = gitdir
  if (commonFile.kind === 'denied') return { kind: 'unsupported', why: 'commondir-denied' }
  if (commonFile.kind === 'value') {
    const line = firstLine(commonFile.value)
    if (line === '') return { kind: 'unsupported', why: 'commondir-empty' }
    // `commondir` is written relative to the git dir (`../..` for a linked
    // worktree); `resolve` folds it without touching the filesystem.
    common = resolve(gitdir, line)
  }
  const uid = ownUid()
  // Every remaining probe is path-only: one batch, one round-trip. The reftable
  // probe covers git 2.45+ `--ref-format=reftable`, where neither `refs/` nor
  // `packed-refs` is the truth and this layer has no parser — it declines.
  const [objects, refs, reftable, reftableCommon, rootStats, gitdirStats] = await Promise.all([
    statOf(join(common, 'objects')),
    statOf(join(common, 'refs')),
    statOf(join(gitdir, 'reftable')),
    common === gitdir ? Promise.resolve({ kind: 'absent' as const }) : statOf(join(common, 'reftable')),
    worktreeRoot === null ? Promise.resolve({ kind: 'absent' as const }) : statOf(worktreeRoot),
    worktreeRoot === null ? Promise.resolve({ kind: 'absent' as const }) : statOf(gitdir),
  ])
  if (objects.kind !== 'value' || !objects.value.isDirectory()) return { kind: 'unsupported', why: 'objects-missing' }
  if (refs.kind !== 'value' || !refs.value.isDirectory()) return { kind: 'unsupported', why: 'refs-missing' }
  if (reftable.kind === 'value' || reftableCommon.kind === 'value') return { kind: 'unsupported', why: 'reftable' }
  if (worktreeRoot === null) return { kind: 'gitdir' }
  // git refuses a repository owned by someone else ("detected dubious ownership
  // in repository at …"), so this layer must refuse it too — otherwise it would
  // hand out the strings git itself declines to read. An unreadable owner is not
  // a safe owner either: let the CLI decide, it has the same information plus
  // its own message. Non-POSIX hosts have no uid to compare.
  if (uid !== null) {
    for (const stats of [rootStats, gitdirStats]) {
      if (stats.kind !== 'value') return { kind: 'unsupported', why: 'dubious-ownership' }
      if (typeof stats.value.uid === 'number' && stats.value.uid !== uid) {
        return { kind: 'unsupported', why: 'dubious-ownership' }
      }
    }
  }
  return { kind: 'worktree', root: worktreeRoot, gitdir, common }
}

/** This process's uid, or `null` where ownership cannot be compared (Windows). */
function ownUid(): number | null {
  if (typeof process.getuid !== 'function') return null
  const uid = process.getuid()
  return typeof uid === 'number' && Number.isFinite(uid) && uid >= 0 ? uid : null
}

/**
 * What one directory level is, WITHOUT climbing: itself a git dir, holding a
 * `.git` (directory, or the `gitdir:` FILE a linked worktree/submodule has),
 * or nothing.
 */
async function locateAt(dir: string): Promise<Located> {
  // Both probes are independent; git's precedence (the directory itself before
  // its `.git`) is preserved by branching on `self` first.
  const dotGit = join(dir, '.git')
  const [self, stats] = await Promise.all([isGitDirectory(dir), statOf(dotGit)])
  if (self === 'denied') return { kind: 'unsupported', why: 'denied' }
  if (self === 'yes') return await openGitDir(dir, null)
  if (stats.kind === 'denied') return { kind: 'unsupported', why: 'dotgit-denied' }
  if (stats.kind === 'absent') return { kind: 'none' }
  if (stats.value.isDirectory()) return await openGitDir(dotGit, dir)
  if (!stats.value.isFile()) return { kind: 'unsupported', why: 'dotgit-kind' }
  const link = await readTextOf(dotGit)
  if (link.kind !== 'value') return { kind: 'unsupported', why: 'dotgit-unreadable' }
  const match = GITDIR_LINK_RE.exec(firstLine(link.value))
  if (match === null) return { kind: 'unsupported', why: 'dotgit-link' }
  // The link value is relative to the directory holding `.git` (a worktree
  // writes an absolute path, a submodule a `../.git/modules/<name>`).
  return await openGitDir(resolve(dir, match[1]!.trim()), dir)
}

/**
 * Walk up from `start` exactly like git's repository discovery: at each level
 * first ask whether the directory IS a git dir, then whether it holds `.git`,
 * then ascend. Two git rules are reproduced on purpose — climbing stops at a
 * filesystem boundary (`GIT_DISCOVERY_ACROSS_FILESYSTEM` unset, checked in
 * {@link gate}) and a directory holding an UNREADABLE `.git` is an error, not
 * something to look past.
 */
async function locateGitDir(start: string): Promise<Located> {
  const first = await statOf(start)
  if (first.kind === 'denied') return { kind: 'unsupported', why: 'cwd-denied' }
  // A cwd that does not exist (or is a file) is "not a repository", exactly
  // like a failed `git -C <missing> rev-parse`.
  if (first.kind !== 'value' || !first.value.isDirectory()) return { kind: 'none' }
  let dir = resolve(start)
  let dev = first.value.dev
  for (;;) {
    const here = await locateAt(dir)
    if (here.kind !== 'none') return here
    const parent = dirname(dir)
    if (parent === dir) return { kind: 'none' }
    const parentStats = await statOf(parent)
    if (parentStats.kind === 'denied') return { kind: 'unsupported', why: 'parent-denied' }
    if (parentStats.kind !== 'value') return { kind: 'none' }
    if (parentStats.value.dev !== dev) return { kind: 'none' }
    dev = parentStats.value.dev
    dir = parent
  }
}

// ── Ref store: loose files, then packed-refs ────────────────────────────────

/** One repository's ref view, reused across the lookups of a single answer. */
interface RefStore {
  /** Directory holding `refs/` and `packed-refs` (the shared one for a
   *  linked worktree). */
  common: string
  /** Parsed `packed-refs` (name → oid); `null` until read. */
  packed: Map<string, string> | null
  /** `packed-refs` exists but cannot be trusted — remember that, do not retry. */
  packedBroken: boolean
  /** The in-flight `packed-refs` read, so concurrent lookups share it. */
  packedPending?: Promise<Map<string, string> | null>
}

/** One ref's content. */
type RefLookup =
  | { kind: 'oid'; oid: string }
  | { kind: 'symref'; target: string }
  | { kind: 'absent' }
  | { kind: 'unsupported' }

/** The `packed-refs` of one repository, or `null` when it must not be trusted. */
async function packedRefsOf(store: RefStore): Promise<Map<string, string> | null> {
  if (store.packed !== null) return store.packed
  if (store.packedBroken) return null
  // Concurrent lookups (the ambiguity probes) must share ONE file read.
  store.packedPending ??= readPackedRefs(store)
  return await store.packedPending
}

/** Read + parse `packed-refs` once for one {@link RefStore}. */
async function readPackedRefs(store: RefStore): Promise<Map<string, string> | null> {
  const read = await readTextOf(join(store.common, 'packed-refs'))
  if (read.kind === 'denied') {
    store.packedBroken = true
    return null
  }
  const map = new Map<string, string>()
  if (read.kind === 'value') {
    for (const raw of read.value.split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      // Blank, the `# pack-refs with: …` header, and the `^<oid>` peel line of
      // an annotated tag (never the ref's own object name).
      if (line === '' || line.startsWith('#') || line.startsWith('^')) continue
      const cut = line.indexOf(' ')
      if (cut <= 0) { store.packedBroken = true; return null }
      const oid = line.slice(0, cut)
      const name = line.slice(cut + 1).trim()
      if (!OID_RE.test(oid) || !refNameOk(name)) { store.packedBroken = true; return null }
      map.set(name, oid)
    }
  }
  store.packed = map
  return map
}

/**
 * One ref's content: the loose file first, `packed-refs` second — git's own
 * precedence, so a packed ref that has since been updated loose reads fresh.
 * Both are read in ONE round-trip and the loose answer wins when it exists (an
 * unreadable `packed-refs` therefore only matters when the loose file is not
 * there, exactly as git behaves).
 */
async function lookupRef(store: RefStore, name: string): Promise<RefLookup> {
  if (!refNameOk(name)) return { kind: 'unsupported' }
  const [loose, packed] = await Promise.all([
    readTextOf(join(store.common, ...name.split('/'))),
    packedRefsOf(store),
  ])
  if (loose.kind === 'denied') return { kind: 'unsupported' }
  if (loose.kind === 'value') {
    const line = firstLine(loose.value)
    if (OID_RE.test(line)) return { kind: 'oid', oid: line }
    const symref = SYMREF_RE.exec(line)
    if (symref === null) return { kind: 'unsupported' }
    return { kind: 'symref', target: symref[1]!.trim() }
  }
  if (packed === null) return { kind: 'unsupported' }
  const oid = packed.get(name)
  return oid === undefined ? { kind: 'absent' } : { kind: 'oid', oid }
}

/**
 * Resolve one ref name to an object name, following symbolic refs (git allows
 * chains; the depth guard turns a cycle into "unsupported" instead of a hang).
 */
async function resolveRefOid(
  store: RefStore,
  name: string,
  depth = 0,
): Promise<{ kind: 'oid'; oid: string } | { kind: 'absent' } | { kind: 'unsupported' }> {
  if (depth > 8) return { kind: 'unsupported' }
  const found = await lookupRef(store, name)
  if (found.kind === 'oid' || found.kind === 'absent') return found
  if (found.kind === 'unsupported') return found
  return await resolveRefOid(store, found.target, depth + 1)
}

/** Whether a ref name exists at all (a symbolic ref counts as existing —
 *  `%(refname:short)` disambiguates on NAMES, not on resolvability). */
async function refExists(store: RefStore, name: string): Promise<boolean | null> {
  const found = await lookupRef(store, name)
  if (found.kind === 'oid' || found.kind === 'symref') return true
  if (found.kind === 'absent') return false
  return null
}

/**
 * `%(refname:short)` / `rev-parse --abbrev-ref` disambiguate a name only when
 * it is unique across the ref categories: a `master` TAG beside the `master`
 * branch makes both print `heads/master`. This layer does not reimplement
 * git's shortening rules — the four other spellings of the same short name are
 * checked and ANY hit sends the read to the CLI (which then prints whatever it
 * prints, byte for byte).
 *
 * @returns `true` = ambiguous (decline), `false` = unique, `null` = unknown.
 */
async function shortNameAmbiguous(store: RefStore, name: string): Promise<boolean | null> {
  // All four probes go out together: each one is a threadpool round-trip, and
  // they are independent (the shared `packed-refs` read is deduped above).
  const candidates = [`refs/${name}`, `refs/tags/${name}`, `refs/remotes/${name}`, `refs/remotes/${name}/HEAD`]
  const found = await Promise.all(candidates.map(async candidate => await refExists(store, candidate)))
  if (found.some(exists => exists === null)) return null
  return found.some(exists => exists === true)
}

// ── Branch listing ──────────────────────────────────────────────────────────

/** Every ref name in the repository plus the loose `refs/heads/*` contents. */
interface RefSnapshot {
  /** All ref names (loose `refs/**` and `packed-refs`), for ambiguity checks. */
  names: Set<string>
  /** `refs/heads/*` → object name (loose overrides packed). */
  heads: Map<string, string>
}

/**
 * Walk `refs/` recursively and merge `packed-refs` — the two places a ref can
 * live. `*.lock` is skipped (git's ref iteration does not see those), and a
 * branch file whose content is neither an object name nor a symbolic ref makes
 * the whole snapshot decline: a half-written ref is the CLI's business.
 */
async function collectRefs(common: string, rel: string, into: RefSnapshot): Promise<boolean> {
  const dir = rel === '' ? join(common, 'refs') : join(common, 'refs', ...rel.split('/'))
  const entries = await readdirOf(dir)
  // No `refs/heads` at all is a legitimate state (a fresh `git init` — unborn
  // HEAD — and every ref only in packed-refs).
  if (entries.kind === 'absent') return true
  if (entries.kind === 'denied') return false
  for (const entry of entries.value) {
    if (entry.name.endsWith('.lock')) continue
    const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
    if (entry.isDirectory()) {
      if (!await collectRefs(common, childRel, into)) return false
      continue
    }
    // A symlinked ref file is read through the link (the reference plugin does
    // the same); anything that is neither file nor symlink is not a ref.
    if (!entry.isFile() && !entry.isSymbolicLink()) return false
    const full = `refs/${childRel}`
    if (!refNameOk(full)) return false
    into.names.add(full)
    if (!full.startsWith(HEADS_PREFIX)) continue
    const read = await readTextOf(join(dir, entry.name))
    if (read.kind !== 'value') return false
    const line = firstLine(read.value)
    if (!OID_RE.test(line) && SYMREF_RE.exec(line) === null) return false
    into.heads.set(full, line)
  }
  return true
}

/** One repository's full ref snapshot, or `null` when it cannot be trusted. */
async function refSnapshot(store: RefStore): Promise<RefSnapshot | null> {
  const snapshot: RefSnapshot = { names: new Set<string>(), heads: new Map<string, string>() }
  const packed = await packedRefsOf(store)
  if (packed === null) return null
  for (const [name, oid] of packed) {
    snapshot.names.add(name)
    if (name.startsWith(HEADS_PREFIX)) snapshot.heads.set(name, oid)
  }
  // Loose refs are read AFTER packed, so a loose ref that was updated since the
  // last `pack-refs` wins — git's own precedence.
  if (!await collectRefs(store.common, '', snapshot)) return null
  return snapshot
}

// ── The gate every public read passes ───────────────────────────────────────

/**
 * Whether this path may be read directly at all. Every reason to decline is
 * checked BEFORE any filesystem work:
 * - the mode is `cli`, or the path is not a local absolute path (`ssh://` remote
 *   workspaces have no local `.git`; relative paths never reach this layer),
 * - the process environment would make git discover a different repository
 *   than a plain directory walk does ({@link DISCOVERY_ENV}),
 * - this repository is inside its five-minute breaker window.
 */
function gate(path: string): boolean {
  if (gitDataMode() === 'cli') return false
  if (typeof path !== 'string' || path === '' || !isAbsolute(path)) return false
  // The `ssh://` spelling is `isRemoteWorkspaceCwd` in ./git.ts; repeated here as
  // a prefix test on purpose — importing it would make git.ts <-> git-data.ts a
  // runtime cycle for a one-line check.
  if (path.startsWith('ssh://')) return false
  for (const name of DISCOVERY_ENV) {
    if (process.env[name] !== undefined && process.env[name] !== '') return false
  }
  return !breakerOpen(path)
}

/**
 * Run one direct read: gate, then the provider, then the fs body, converting
 * every exception into "declined" + a breaker trip. This is the ONLY place an
 * exception from this module is absorbed, and it is absorbed into a CLI
 * fallback — never into a caller.
 */
async function direct<T>(
  feature: string,
  path: string,
  run: () => Promise<GitDataReply<T> | null>,
): Promise<GitDataReply<T> | null> {
  if (!gate(path)) return null
  try {
    return await run()
  } catch (error) {
    tripBreaker(feature, path, error)
    return null
  }
}

// ── Public reads ────────────────────────────────────────────────────────────

/**
 * `HEAD`'s object name — the replacement for `git rev-parse HEAD`.
 *
 * An UNBORN head (a fresh `git init`, no commit yet) answers `{ value: null }`,
 * which is exactly what `rev-parse HEAD` reports through a failed exit and what
 * ./git-cache.ts's HEAD guard compares against. A bare repository / a cwd
 * inside `.git` declines (git's answer there is unusual — `rev-parse HEAD`
 * literally prints `HEAD` in a bare repo — and the CLI already says it right).
 */
export async function readHeadOid(root: string): Promise<GitDataReply<string | null> | null> {
  return await direct('head-oid', root, async () => {
    const provided = await providerAnswer('head-oid', root, provider => provider.headOid?.(root))
    if (provided !== undefined) return { value: provided }
    const located = await locateGitDir(root)
    if (located.kind === 'none') return { value: null }
    if (located.kind !== 'worktree') return null
    const head = await readTextOf(join(located.gitdir, 'HEAD'))
    if (head.kind !== 'value') return null
    const line = firstLine(head.value)
    if (OID_RE.test(line)) return { value: line }
    const symref = SYMREF_RE.exec(line)
    if (symref === null) return null
    const store: RefStore = { common: located.common, packed: null, packedBroken: false }
    const resolved = await resolveRefOid(store, symref[1]!.trim())
    if (resolved.kind === 'unsupported') return null
    return { value: resolved.kind === 'oid' ? resolved.oid : null }
  })
}

/**
 * The current branch name — the replacement for
 * `git rev-parse --abbrev-ref HEAD`: the short branch name (multi-level names
 * keep their slashes), `'HEAD'` when detached.
 *
 * An unborn head DECLINES: on this git (2.39.5, verified) `--abbrev-ref HEAD`
 * exits 128 for an unborn branch, so the branch name requirement is really "let
 * the CLI raise that error" — the callers already `.catch()` it into `'HEAD'`.
 * Any ambiguous short name declines too (see {@link shortNameAmbiguous}).
 */
export async function readCurrentBranch(cwd: string): Promise<GitDataReply<string> | null> {
  return await direct('current-branch', cwd, async () => {
    const provided = await providerAnswer('current-branch', cwd, provider => provider.currentBranch?.(cwd))
    // A branch name has no `null` meaning here (unlike the HEAD oid), so a
    // provider answering `null` means "no answer" and the fs layer takes over.
    if (provided !== undefined && provided !== null) return { value: provided }
    const located = await locateGitDir(cwd)
    if (located.kind !== 'worktree') return null
    const head = await readTextOf(join(located.gitdir, 'HEAD'))
    if (head.kind !== 'value') return null
    const line = firstLine(head.value)
    if (OID_RE.test(line)) return { value: 'HEAD' }
    const symref = SYMREF_RE.exec(line)
    if (symref === null) return null
    const target = symref[1]!.trim()
    if (!target.startsWith(HEADS_PREFIX)) return null
    const name = target.slice(HEADS_PREFIX.length)
    if (!refNameOk(name)) return null
    const store: RefStore = { common: located.common, packed: null, packedBroken: false }
    // Both questions are independent and go out together: does HEAD's branch
    // exist at all (unborn → the CLI raises, so decline), and is its short name
    // unique across the ref categories (ambiguous → the CLI prints `heads/x`).
    const [exists, ambiguous] = await Promise.all([
      refExists(store, target),
      shortNameAmbiguous(store, name),
    ])
    if (exists !== true) return null
    if (ambiguous !== false) return null
    return { value: name }
  })
}

/**
 * The work-tree top level containing `cwd` — the replacement for
 * `git rev-parse --show-toplevel` (and, with `null`, for
 * `--is-inside-work-tree` = false).
 *
 * `{ value: null }` is a real answer: no repository here, or the path is inside
 * a git directory / a bare repository (both of which git reports as "not a work
 * tree"). The root is spelled the way git spells it — symlinks resolved, forward
 * slashes on Windows.
 */
export async function readWorkTreeRoot(cwd: string): Promise<GitDataReply<string | null> | null> {
  return await direct('discover', cwd, async () => {
    const provided = await providerAnswer('discover', cwd, provider => provider.workTreeRoot?.(cwd))
    if (provided !== undefined) return { value: provided }
    const located = await locateGitDir(cwd)
    if (located.kind === 'unsupported') return null
    if (located.kind !== 'worktree') return { value: null }
    // `--show-toplevel` prints the path the kernel reports after `chdir` — i.e.
    // symlinks and (Windows) short names resolved. A realpath failure declines.
    return { value: gitPathSpelling(await realpath(located.root)) }
  })
}

/**
 * The work-tree top level of ONE directory, without climbing — the container
 * scan in `repoRoots` asks about direct children of a workspace root, and a
 * child can only be a repository root through its own `.git`: every ancestor of
 * the child above the scanned directory is also an ancestor of the scanned
 * directory, whose own discovery already answered "no repository" (otherwise
 * the scan would not be running).
 */
export async function readChildWorkTreeRoot(child: string): Promise<GitDataReply<string | null> | null> {
  return await direct('discover-child', child, async () => {
    const located = await locateAt(child)
    if (located.kind === 'unsupported') return null
    if (located.kind !== 'worktree') return { value: null }
    return { value: gitPathSpelling(await realpath(located.root)) }
  })
}

/**
 * Local branch short names — the replacement for
 * `for-each-ref --format=%(refname:short) refs/heads`.
 *
 * Order is `for-each-ref`'s (byte order of the full refname, see
 * {@link compareRefName}) and the names are the same shortened spellings: an
 * ambiguous short name (a tag of the same name) declines the whole read rather
 * than printing a list git would have printed differently.
 */
export async function readBranchNames(root: string): Promise<GitDataReply<string[]> | null> {
  return await direct('branches', root, async () => {
    const provided = await providerAnswer('branches', root, provider => provider.branchNames?.(root))
    // As for the branch name: `null` is not a meaningful answer to "which
    // branches exist", so it means "no answer" and the fs layer takes over.
    if (provided !== undefined && provided !== null) return { value: provided }
    const located = await locateGitDir(root)
    if (located.kind !== 'worktree') return null
    const store: RefStore = { common: located.common, packed: null, packedBroken: false }
    const snapshot = await refSnapshot(store)
    if (snapshot === null) return null
    const full = [...snapshot.heads.keys()].sort(compareRefName)
    const names: string[] = []
    for (const refname of full) {
      const short = refname.slice(HEADS_PREFIX.length)
      if (shortNameInSet(snapshot.names, short)) return null
      names.push(short)
    }
    return { value: names }
  })
}

/** {@link shortNameAmbiguous} against an already-collected name set. */
function shortNameInSet(names: Set<string>, name: string): boolean {
  for (const candidate of [`refs/${name}`, `refs/tags/${name}`, `refs/remotes/${name}`, `refs/remotes/${name}/HEAD`]) {
    if (names.has(candidate)) return true
  }
  return false
}
