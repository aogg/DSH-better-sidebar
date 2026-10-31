/**
 * The `changes.ops` route's repeat-pull throttle. The route is the changes
 * tab's session-event window, and `/sidebar/ws/session` pushes it an ops
 * frame for EVERY durable log row (250 ms coalesced per socket) — while an
 * agent works that is ~4 pulls/second per open changes tab, all asking the
 * same question ("what is after cursor N") and all re-reading live logs plus
 * the persisted ones. Unlike the git routes there is NO protocol change and
 * NO caching of session reads here — this is a pure REQUEST throttle on the
 * route's ANSWER:
 *
 * - Same (session, afterSeq) asked again within {@link CHANGES_OPS_THROTTLE_MS}
 *   → the LAST SUCCESSFUL answer goes out verbatim. The cursor is part of the
 *   key on purpose: a poll that ADVANCED its cursor is a different question
 *   and must never be answered from the previous window's memo, so advancing
 *   polls always compute fresh. Only the literal repeat — the storm case — is
 *   throttled.
 * - Same key still executing → share the in-flight Promise (the burst's
 *   overlapping frames collapse into one computation).
 * - Failures are never remembered: a failed computation rejects every joiner
 *   and the next poll retries for real.
 *
 * The 1 s window is deliberately SHORTER than the client's 2.5 s idle poll:
 * it cannot swallow a legitimate refresh cadence, it only flattens the
 * sub-second event-driven burst. Answers are shared objects and must be
 * treated as immutable (the wire layer serializes them read-only).
 * @module dsh-better-sidebar/changes-throttle
 */

/** How long one (session, cursor) answer may be re-served verbatim. */
const CHANGES_OPS_THROTTLE_MS = 1_000

/** Sessions whose last answer is remembered. Bounded like every cache in
 *  this plugin: one entry ≈ one polled session's last window, and the LRU
 *  refresh-then-evict keeps the map from growing with a long-lived host. */
const MAX_TRACKED_SESSIONS = 128

/** One remembered answer: the cursor it was computed for, when, and the
 *  route's own response shape (opaque here). */
interface RememberedAnswer {
  afterSeq: number
  at: number
  result: unknown
}

/** Session id → its most recent remembered answer (LRU-ordered). */
const lastAnswers = new Map<string, RememberedAnswer>()
/** (session, cursor) → the computation currently running for that key. */
const inflight = new Map<string, Promise<unknown>>()

/** Stats for manual observation — what the throttle actually did. */
export interface ChangesThrottleStats {
  /** Requests answered verbatim from a remembered answer. */
  throttled: number
  /** Requests that shared an in-flight same-key computation. */
  deduped: number
  /** Requests that computed fresh. */
  computed: number
}

const stats: ChangesThrottleStats = { throttled: 0, deduped: 0, computed: 0 }

/** A snapshot of the counters above (for tests and manual observation). */
export function changesThrottleStats(): ChangesThrottleStats {
  return { ...stats }
}

/** Forget every remembered answer and in-flight join (manual observation
 *  only; nothing here is persisted). */
export function clearChangesThrottle(): void {
  lastAnswers.clear()
  inflight.clear()
}

/**
 * Run one `changes.ops` computation under the repeat-pull throttle. `compute`
 * must produce the route's full answer for (sessionId, afterSeq).
 */
export function throttleChangesOps<T>(
  sessionId: string,
  afterSeq: number,
  compute: () => Promise<T>,
): Promise<T> {
  const key = `${sessionId}\u0000${afterSeq}`
  const pending = inflight.get(key)
  if (pending !== undefined) {
    stats.deduped += 1
    return pending as Promise<T>
  }
  const remembered = lastAnswers.get(sessionId)
  if (remembered !== undefined
    && remembered.afterSeq === afterSeq
    && Date.now() - remembered.at < CHANGES_OPS_THROTTLE_MS) {
    // LRU touch: the polled session is the one worth keeping.
    lastAnswers.delete(sessionId)
    lastAnswers.set(sessionId, remembered)
    stats.throttled += 1
    return Promise.resolve(remembered.result as T)
  }
  const promise = compute().then((result) => {
    lastAnswers.delete(sessionId)
    if (lastAnswers.size >= MAX_TRACKED_SESSIONS) {
      const oldest = lastAnswers.keys().next()
      if (!oldest.done) lastAnswers.delete(oldest.value)
    }
    lastAnswers.set(sessionId, { afterSeq, at: Date.now(), result })
    return result
  })
  inflight.set(key, promise)
  stats.computed += 1
  // `.finally` on a COPY keeps the map's promise and the returned promise
  // distinct — the entry must not hold the caller's continuation chain.
  return promise.finally(() => { inflight.delete(key) })
}
