/**
 * Process-global execution queue for the plugin's git reads — the concurrency
 * valve the status storm needed. This plugin shares the host's single node
 * event loop, so a burst of git subprocesses is not "slow", it is the whole
 * webpage stuttering: every `/sidebar/ws/git` notice makes each mounted panel
 * re-pull `git.status` (≈5 git processes: the `--untracked-files=all` walk,
 * two whole-repository numstats, `ls-files --ignored`, rev-parse), and an
 * agent that writes files fires those notices a few times per second. The
 * user decision for git is explicitly NO result caching (a stale change list
 * is worse than a queued one) — so instead of memoizing answers, this queue
 * bounds HOW MANY git batches run at once and merges the duplicate requests.
 *
 * Three mechanisms, one process-wide singleton shared by every workspace and
 * session (the same module-level discipline as ./git-cache.ts):
 *
 * - FIFO + global concurrency ceiling: requests queue in arrival order and at
 *   most {@link GitQueueConfig.maxConcurrent} (default 1, ceiling 4) occupy a
 *   slot. One slot holds one WHOLE route batch (e.g. `status`'s five git
 *   processes fan out inside its slot) — the queue's unit is the route, not
 *   the single subprocess, so a batch's internal `Promise.all` shape is
 *   untouched.
 * - In-flight dedupe: a request whose key (command kind + normalized cwd +
 *   semantic parameters) matches a QUEUED or RUNNING request does not queue
 *   at all — it shares the first request's Promise and settles with it. The
 *   4/sec notice storm therefore collapses to the one execution actually
 *   needed; different keys still queue normally.
 * - Slot timeout: a job holding a slot longer than
 *   {@link GitQueueConfig.slotTimeoutMs} (default 120 s) releases the slot
 *   and FAILS its request (the error says "timed out"). A wedged git spawn
 *   (a network remote, a locked index) must never pin the global queue
 *   forever; the abandoned batch's subprocesses keep `runGit`'s own 30 s
 *   per-command timeout and die on their own.
 *
 * No queue-machinery failure may change a route's answer semantics: a queued
 * job resolves/rejects exactly with its `run()` outcome (or the timeout
 * error), and deduped sharers get the same settlement as the execution they
 * joined. Observability is one `gitQueueStats()` snapshot plus an injected
 * log sink that fires one line per slow or timed-out execution — healthy
 * fast executions stay silent.
 * @module dsh-better-sidebar/git-queue
 */
import { resolve } from 'node:path'

/** Default global concurrency: git reads run one batch at a time. One batch
 *  still fans out its own internal `Promise.all`, so the host's event loop
 *  sees at most one status storm at any instant. */
const DEFAULT_MAX_CONCURRENT = 1

/** Hard ceiling of the user-facing `gitMaxConcurrent` setting. Beyond ~4 the
 *  git subprocess fan-out re-creates the very storm the queue exists to
 *  remove, so the setting clamps here no matter what a profile says. */
export const GIT_QUEUE_MAX_CONCURRENT_LIMIT = 4

/** Default slot timeout: how long ONE job may hold its slot before the queue
 *  gives up on it. Generous on purpose — a cold pnpm-scale checkout's first
 *  full `status` walk can take tens of seconds; 120 s only catches the
 *  genuinely wedged cases (a hung network remote, a stalled filesystem). */
const DEFAULT_SLOT_TIMEOUT_MS = 120_000

/** Floor of the configurable slot timeout: below a second the queue would
 *  fail healthy reads on a loaded host, which is never the intent. */
const MIN_SLOT_TIMEOUT_MS = 1_000

/** An execution slower than this earns a one-line log (with the queue
 *  snapshot) — long enough to stay quiet on a healthy tree, short enough to
 *  catch the "status takes forever" symptom the queue was built for. */
const SLOW_LOG_MS = 1_000

/** Log sink levels the queue emits: `info` for slow executions, `warn` for
 *  timeouts. The host half injects `ctx.logger` through
 *  {@link configureGitQueue}; absent sink, nothing is logged. */
type GitQueueEmit = (level: 'info' | 'warn', message: string) => void

/** Queue tuning (every field optional; absent fields keep their value). */
export interface GitQueueConfig {
  /** Global concurrency ceiling, clamped to 1-{@link GIT_QUEUE_MAX_CONCURRENT_LIMIT}. */
  maxConcurrent?: number
  /** How long one job may hold a slot, clamped to ≥ {@link MIN_SLOT_TIMEOUT_MS}. */
  slotTimeoutMs?: number
  /** Log sink for slow/timeout lines. */
  emit?: GitQueueEmit
}

/** One queued-or-running job: the work plus the shared deferred every
 *  same-key joiner awaits. Typed `unknown` internally; the public entry
 *  re-narrows. The deferred is wired synchronously inside {@link enqueue}'s
 *  Promise constructor — before the job can ever start — so settle paths
 *  never observe an unset callback. */
interface QueueJob {
  key: string
  /** `Date.now()` when the job entered the FIFO (the wait-time log anchor). */
  enqueuedAt: number
  run: () => Promise<unknown>
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
}

let maxConcurrent = DEFAULT_MAX_CONCURRENT
let slotTimeoutMs = DEFAULT_SLOT_TIMEOUT_MS
let emit: GitQueueEmit | undefined

/** Every not-yet-settled job by key — QUEUED and RUNNING alike — so a burst
 *  of same-key requests shares one execution instead of stacking queue
 *  entries. Deleted the moment the job settles (timeout included), so the
 *  next request after a timeout starts a fresh execution. */
const inFlight = new Map<string, Promise<unknown>>()
/** FIFO of jobs waiting for a slot. Same-key arrivals never land here (they
 *  join the map above); only DISTINCT work queues. */
const waiting: QueueJob[] = []
/** Jobs currently holding a slot. */
let active = 0

/** Counters for manual verification — what the queue actually did. */
export interface GitQueueStats {
  /** The configured concurrency ceiling. */
  maxConcurrent: number
  /** Requests waiting for a slot right now. */
  queued: number
  /** Jobs holding a slot right now. */
  active: number
  /** Requests merged into an in-flight same-key execution (never queued). */
  deduped: number
  /** Executions that ran to completion inside their slot. */
  executed: number
  /** Executions that overstayed their slot and were failed. */
  timeouts: number
  /** Duration of the most recent completed execution. */
  lastDurationMs: number
  /** Key of the most recent completed execution. */
  lastKey: string
}

const stats: GitQueueStats = {
  maxConcurrent: DEFAULT_MAX_CONCURRENT,
  queued: 0,
  active: 0,
  deduped: 0,
  executed: 0,
  timeouts: 0,
  lastDurationMs: 0,
  lastKey: '',
}

/** A snapshot of the counters above (for tests and manual observation). */
export function gitQueueStats(): GitQueueStats {
  return { ...stats, maxConcurrent, queued: waiting.length, active }
}

/**
 * Apply one tuning batch. Values are clamped (never trusted), and the
 * APPLIED `maxConcurrent` is returned so the caller can log only real
 * changes. A raised ceiling starts waiting jobs immediately.
 */
export function configureGitQueue(config: GitQueueConfig): number {
  if (config.maxConcurrent !== undefined && Number.isFinite(config.maxConcurrent)) {
    maxConcurrent = Math.min(Math.max(Math.floor(config.maxConcurrent), 1), GIT_QUEUE_MAX_CONCURRENT_LIMIT)
  }
  if (config.slotTimeoutMs !== undefined && Number.isFinite(config.slotTimeoutMs)) {
    slotTimeoutMs = Math.max(Math.floor(config.slotTimeoutMs), MIN_SLOT_TIMEOUT_MS)
  }
  if (config.emit !== undefined) emit = config.emit
  pump()
  return maxConcurrent
}

/**
 * The equivalence key of one git command: the command kind plus every
 * semantic parameter, NUL-joined (a cwd cannot contain NUL). Path-shaped
 * parts are normalized exactly like git-cache's `rootIdentity` — resolved,
 * trailing separators stripped, lowercased on Windows — so two spellings of
 * one checkout share an execution; a non-absolute spelling (the plugin's
 * `ssh://` remote cwds, which `resolve` would corrupt into a local-looking
 * path) passes through verbatim, still stable and injective.
 */
export function gitQueueKey(kind: string, parts: readonly string[]): string {
  return [kind, ...parts.map(pathPartKey)].join('\u0000')
}

function pathPartKey(part: string): string {
  const isAbsoluteLocal = part.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(part)
  if (!isAbsoluteLocal) return part
  const normalized = resolve(part).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * Run one git read through the global queue. `key` must carry the command
 * kind and every semantic parameter (see {@link gitQueueKey}):
 *
 * - a same-key job is queued or running → share its Promise (deduped, no new
 *   queue entry), settling exactly as the joined execution settles;
 * - otherwise the job enters the FIFO; when it reaches a slot it runs, and
 *   its outcome (or the slot-timeout error) settles every joiner.
 */
export function runInGitQueue<T>(key: string, run: () => Promise<T>): Promise<T> {
  const shared = inFlight.get(key)
  if (shared !== undefined) {
    stats.deduped += 1
    return shared as Promise<T>
  }
  return enqueue({ key, enqueuedAt: Date.now(), run }) as Promise<T>
}

/** Register one fresh job and start it if a slot is free. */
function enqueue(partial: Omit<QueueJob, 'resolve' | 'reject'>): Promise<unknown> {
  // The deferred lives on the local frame until the constructor's synchronous
  // body wires it, then travels with the job — the shape {@link settleJob} and
  // the slot runner consume.
  let resolveJob!: (value: unknown) => void
  let rejectJob!: (reason: unknown) => void
  const promise = new Promise<unknown>((resolve, reject) => {
    resolveJob = resolve
    rejectJob = reject
  })
  const job: QueueJob = { ...partial, resolve: resolveJob, reject: rejectJob }
  inFlight.set(job.key, promise)
  waiting.push(job)
  pump()
  return promise
}

/** Start waiting jobs while slots are free (FIFO: `shift`, never re-order). */
function pump(): void {
  while (active < maxConcurrent && waiting.length > 0) {
    const job = waiting.shift()!
    startSlot(job)
  }
}

/** Settle one job: forget its key FIRST (a continuation that re-enters the
 *  queue with the same key must not join a job that just settled — the map
 *  is an in-flight set, never a result cache), then settle every joiner. */
function settleJob(job: QueueJob, value?: unknown, error?: unknown): void {
  inFlight.delete(job.key)
  if (error === undefined) job.resolve(value)
  else job.reject(error)
}

/**
 * Occupy one slot for one job: run it under the slot timer. The FIRST of
 * {completion, timeout} wins — a timeout releases the slot and fails every
 * joiner while the abandoned `run()` keeps going (its git subprocesses die
 * on `runGit`'s own per-command timeout); a late completion of an already
 * timed-out job touches nothing.
 */
function startSlot(job: QueueJob): void {
  active += 1
  const startedAt = Date.now()
  let slotOpen = true
  const closeSlot = (): void => {
    if (!slotOpen) return
    slotOpen = false
    active -= 1
    pump()
  }
  const timer = setTimeout(() => {
    if (!slotOpen) return
    stats.timeouts += 1
    emit?.('warn', `git queue: "${describeKey(job.key)}" timed out after ${slotTimeoutMs} ms holding its slot; the slot is released and the request failed (queued=${waiting.length} active=${active - 1} deduped=${stats.deduped} executed=${stats.executed} timeouts=${stats.timeouts})`)
    settleJob(job, undefined, new Error(`git command gave up after ${slotTimeoutMs} ms in the global git queue (${describeKey(job.key)}); the queue slot was released — retry the refresh`))
    closeSlot()
  }, slotTimeoutMs)
  // A wedged job's timer must never hold the host process open.
  timer.unref()
  job.run().then(
    (value) => {
      clearTimeout(timer)
      if (!slotOpen) return // the slot timeout already failed this request
      const durationMs = Date.now() - startedAt
      stats.executed += 1
      stats.lastDurationMs = durationMs
      stats.lastKey = job.key
      // One observability line, only when the queue actually mattered here:
      // the job waited behind others, or ran slow. Healthy idle pulls stay
      // silent — the log is for verifying the queue is doing its job.
      const waitedMs = startedAt - job.enqueuedAt
      if (waitedMs > 0 || durationMs >= SLOW_LOG_MS) {
        emit?.('info', `git queue: ${describeKey(job.key)} finished in ${durationMs} ms (waited ${waitedMs} ms; queued=${waiting.length} active=${active - 1} deduped=${stats.deduped} executed=${stats.executed})`)
      }
      settleJob(job, value)
      closeSlot()
    },
    (error: unknown) => {
      clearTimeout(timer)
      if (!slotOpen) return
      settleJob(job, undefined, error)
      closeSlot()
    },
  )
}

/** Human-safe rendering of one key for log lines (NULs → spaces). */
function describeKey(key: string): string {
  return key.replaceAll('\u0000', ' ')
}
