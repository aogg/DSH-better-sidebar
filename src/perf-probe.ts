/**
 * Read-only performance probe for the HOST half of the sidebar plugin.
 *
 * The suspected cost chain (one multiplexed `/sidebar/ws/feed` socket, no
 * heartbeat, per-session subscriptions carrying args, a `fresh` worktree scan
 * per tool/call burst, a full `snapshotEvents()` scan per phase resolve, an
 * unbounded `history` frame, a fan-out loop that walks every subscription)
 * cannot be judged from outside: the interesting numbers are per-call
 * durations and per-window rates. This module records exactly those — and
 * nothing else. It never mutates a business value, never changes a frame,
 * never introduces a protocol field and never schedules work beyond one
 * aggregated flush timer.
 *
 * Contract (mirrored by the client twin, `src/client/perf-probe.ts`):
 *
 * - {@link PerfProbe.span} — one measured duration (`ms`).
 * - {@link PerfProbe.mark} — one point in time.
 * - {@link PerfProbe.count} — a counter (aggregated per flush window).
 * - {@link PerfProbe.gauge} — an instantaneous value (last write wins).
 * - {@link PerfProbe.report} — a record that is ALSO written immediately
 *   (a disconnect summary — a line you must see even if the ring is full).
 * - {@link PerfProbe.snapshot} — the ring buffer's content (capacity 500),
 *   read by the debug route `GET /sidebar/perf`.
 *
 * Discipline that keeps the probe from becoming the load it measures:
 *
 * - The ring holds OBJECTS only. No string concatenation happens on the hot
 *   path; formatting exists solely at output time ({@link formatPerfRecord}).
 * - One single line per emitted record, JSON after a fixed prefix:
 *   `[dsh-better-sidebar:perf] {"t":…,"kind":…,"name":…,"ms":…,"meta":…}`
 * - A span slower than the threshold (host default 50 ms) is written
 *   immediately; everything else only enters the ring.
 * - `count`/`gauge` are aggregated and folded into the ring at most once per
 *   10 s, so a per-frame counter can never turn into per-frame logging.
 * - `DSH_SIDEBAR_PERF=0` disables the whole probe; then every method returns
 *   on its first line and nothing is allocated.
 * - The only global side effect is that single flush timer, and it is
 *   `unref()`d so it can never keep the host process alive.
 */

/** What one recorded point is. */
export type PerfRecordKind = 'span' | 'mark' | 'count' | 'gauge'

/** One structured record: the ring's unit, and the emitted line's payload. */
export interface PerfRecord {
  /** Wall-clock epoch milliseconds (`Date.now()`), for correlating with logs. */
  t: number
  kind: PerfRecordKind
  name: string
  /** `span` only. */
  ms?: number
  /** Free-form labels. Callers keep these small and never put file CONTENT in. */
  meta?: PerfMeta
  /** `count` (window total) / `gauge` (last value). */
  v?: number
}

/** Structured labels of one record. */
export type PerfMeta = Record<string, unknown>

/** Construction options (all optional; the exported singleton uses the defaults). */
export interface PerfProbeOptions {
  /** Explicit switch; absent = read `DSH_SIDEBAR_PERF` (disabled only on `'0'`). */
  enabled?: boolean
  /** Spans at or above this many milliseconds are written immediately. */
  slowMs?: number
  /** Ring capacity in records. */
  capacity?: number
  /** Line prefix of immediate writes. */
  label?: string
  /** Immediate writer (tests inject one; production uses the console). */
  write?: (line: string) => void
  /** Whether the 10 s aggregation timer runs (tests turn it off). */
  schedule?: boolean
}

/** The probe's read side, as the debug route and the specs use it. */
export interface PerfProbe {
  /** False when `DSH_SIDEBAR_PERF=0`: callers skip building `meta` objects. */
  readonly enabled: boolean
  readonly thresholdMs: number
  readonly capacity: number
  /** One measured duration (records even when slower than the threshold). */
  span(name: string, ms: number, meta?: PerfMeta): void
  /** One point in time. */
  mark(name: string, meta?: PerfMeta): void
  /** Add to this flush window's counter. */
  count(name: string, n?: number): void
  /** Set this name's instantaneous value (last write wins). */
  gauge(name: string, value: number): void
  /** Record AND write immediately (close/disconnect summaries). */
  report(name: string, meta?: PerfMeta): void
  /** Read the ring (folds pending counters first; gauges appended live). */
  snapshot(): PerfRecord[]
  /** Fold pending counters/gauges into the ring now (the timer's body). */
  flush(): void
  /** Test seam: clear ring, counters and gauges. */
  resetForTests(): void
}

/** Records the ring holds before the oldest are dropped. */
export const PERF_RING_CAPACITY = 500
/** Host-side default: a span this slow is worth an immediate line. */
export const PERF_SLOW_MS = 50
/** Aggregation window of `count`/`gauge` (also the loop-lag sample period). */
export const PERF_FLUSH_MS = 10_000
/** The environment switch: only the literal `'0'` disables the probe. */
export const PERF_ENV = 'DSH_SIDEBAR_PERF'
/** Prefix every immediate host line carries. */
export const PERF_LABEL = '[dsh-better-sidebar:perf]'

/** Whether the environment switch leaves the probe on (default: on). */
export function perfEnvEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[PERF_ENV] !== '0'
}

/** Two-decimal rounding: enough resolution for a millisecond figure. */
function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100
}

/** Render one record as the probe's single output line. Output path only. */
export function formatPerfRecord(record: PerfRecord, label: string = PERF_LABEL): string {
  return `${label} ${JSON.stringify(record)}`
}

/**
 * Create one probe. The module's exported `perf` is the host-wide instance;
 * tests (and any future second sink) create their own with a captured clock.
 * @param options - switch, threshold, ring size and output seams.
 * @returns the probe handle.
 */
export function createPerfProbe(options: PerfProbeOptions = {}): PerfProbe {
  const enabled = options.enabled ?? perfEnvEnabled()
  const thresholdMs = options.slowMs ?? PERF_SLOW_MS
  const capacity = Math.max(1, Math.floor(options.capacity ?? PERF_RING_CAPACITY))
  const label = options.label ?? PERF_LABEL
  const write = options.write ?? ((line: string): void => { console.warn(line) })

  // Everything below is allocated only while the probe runs: a disabled probe
  // keeps the module's footprint at nil.
  const ring: Array<PerfRecord | undefined> = enabled ? new Array<PerfRecord | undefined>(capacity) : []
  let head = 0
  let size = 0
  const counts = new Map<string, number>()
  const gauges = new Map<string, number>()
  /** Whether anything landed in this window (an idle window stays silent). */
  let dirty = false

  /** Append one record, dropping the oldest past the capacity. */
  const push = (record: PerfRecord): void => {
    ring[head] = record
    head = (head + 1) % capacity
    if (size < capacity) size += 1
  }

  /**
   * Close one aggregation window: fold the pending counters and the current
   * gauges into the ring, then (only when something actually happened) write
   * ONE aggregated line for the window. This is the only rate limit the probe
   * has — a per-frame counter can never become per-frame logging.
   */
  const flush = (): void => {
    if (!enabled || !dirty) return
    const at = Date.now()
    const meta: PerfMeta = {}
    if (counts.size > 0) {
      const windowCounts: Record<string, number> = {}
      for (const [name, total] of counts) {
        windowCounts[name] = total
        push({ t: at, kind: 'count', name, v: total })
      }
      counts.clear()
      meta.counts = windowCounts
    }
    if (gauges.size > 0) {
      const windowGauges: Record<string, number> = {}
      for (const [name, value] of gauges) {
        windowGauges[name] = value
        push({ t: at, kind: 'gauge', name, v: value })
      }
      meta.gauges = windowGauges
    }
    dirty = false
    const record: PerfRecord = { t: at, kind: 'mark', name: 'perf.window', meta }
    push(record)
    write(formatPerfRecord(record, label))
  }

  if (enabled && options.schedule !== false) {
    // The probe's ONE global side effect. `unref` keeps it from holding the
    // host process open (a test run or a CLI exit must not wait 10 s).
    let lastTick = Date.now()
    const timer = setInterval(() => {
      const at = Date.now()
      // Event-loop lag: how much later than the nominal 10 s this tick ran.
      // A saturated loop shows up here without any extra timer. Recorded only
      // into an ACTIVE window, so an idle host logs nothing at all.
      if (dirty) gauges.set('loop.lag', Math.max(0, at - lastTick - PERF_FLUSH_MS))
      lastTick = at
      flush()
    }, PERF_FLUSH_MS)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  }

  return {
    enabled,
    thresholdMs,
    capacity,
    span(name: string, ms: number, meta?: PerfMeta): void {
      if (!enabled) return
      const record: PerfRecord = {
        t: Date.now(),
        kind: 'span',
        name,
        ms: roundMs(ms),
        ...(meta !== undefined ? { meta } : {}),
      }
      push(record)
      if (ms >= thresholdMs) write(formatPerfRecord(record, label))
    },
    mark(name: string, meta?: PerfMeta): void {
      if (!enabled) return
      push({ t: Date.now(), kind: 'mark', name, ...(meta !== undefined ? { meta } : {}) })
    },
    count(name: string, n: number = 1): void {
      if (!enabled) return
      counts.set(name, (counts.get(name) ?? 0) + n)
      dirty = true
    },
    gauge(name: string, value: number): void {
      if (!enabled) return
      gauges.set(name, value)
      dirty = true
    },
    report(name: string, meta?: PerfMeta): void {
      if (!enabled) return
      const record: PerfRecord = {
        t: Date.now(),
        kind: 'mark',
        name,
        ...(meta !== undefined ? { meta } : {}),
      }
      push(record)
      write(formatPerfRecord(record, label))
    },
    snapshot(): PerfRecord[] {
      if (!enabled) return []
      flush()
      const out: PerfRecord[] = []
      for (let index = 0; index < size; index += 1) {
        const record = ring[(head - size + index + capacity) % capacity]
        if (record !== undefined) out.push(record)
      }
      // Gauges are instantaneous, not windowed: append the CURRENT values
      // without persisting them, so repeated reads do not flood the ring.
      const at = Date.now()
      for (const [name, value] of gauges) out.push({ t: at, kind: 'gauge', name, v: value })
      return out
    },
    flush,
    resetForTests(): void {
      if (!enabled) return
      ring.fill(undefined)
      head = 0
      size = 0
      counts.clear()
      gauges.clear()
      dirty = false
    },
  }
}

/** The host-wide probe (one per process, like every other singleton here). */
export const perf: PerfProbe = createPerfProbe()
