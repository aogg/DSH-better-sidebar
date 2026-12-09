/**
 * Read-only performance probe for the CLIENT half of the sidebar plugin.
 *
 * The host has its twin (`src/perf-probe.ts`); this file exists separately
 * because the client bundle must stay free of `node:*` imports (see
 * `tests/api-surface.spec.ts`) and because the two sides want different
 * defaults: the host judges a span slow at 50 ms, the browser at one frame
 * (16 ms), since anything above that is a dropped frame.
 *
 * The same contract as the host probe: {@link PerfProbe.span},
 * {@link PerfProbe.mark}, {@link PerfProbe.count}, {@link PerfProbe.gauge},
 * {@link PerfProbe.report} (immediate line, used for the disconnect summary)
 * and {@link PerfProbe.snapshot} (ring of 500 object records). Records are
 * objects; formatting happens only when a line is actually written:
 *
 *   `[dsh-better-sidebar:perf:client] {"t":…,"kind":…,"name":…,"ms":…}`
 *
 * Long tasks (the browser's own main-thread stall signal) ride the same probe
 * through {@link observeLongTasks}: `PerformanceObserver` with
 * `entryTypes: ['longtask']` — every entry past 50 ms is recorded; a browser
 * without the API (or with it disabled) degrades to "no long-task records",
 * never to an error.
 *
 * Switch: the probe is ON by default. `DSH_SIDEBAR_PERF=0` in the host
 * environment disables it where `process` exists (dev/SSR builds), and
 * `globalThis.__DSH_SIDEBAR_PERF__ = 0` disables it in a plain browser — set
 * it BEFORE the plugin bundle loads (the flag is read once at module load,
 * exactly like the host's environment flag). Every method returns on its
 * first line while disabled; the ring is not even allocated.
 *
 * The only global side effects are the 10 s aggregation timer (with
 * `unref?.()` so a non-browser test runner can exit) and — only when the
 * browser provides it — the long-task observer.
 */

/** What one recorded point is. */
export type PerfRecordKind = 'span' | 'mark' | 'count' | 'gauge'

/** Structured labels of one record. */
export type PerfMeta = Record<string, unknown>

/** One structured record: the ring's unit, and the emitted line's payload. */
export interface PerfRecord {
  /** Wall-clock epoch milliseconds (`Date.now()`). */
  t: number
  kind: PerfRecordKind
  name: string
  /** `span` only. */
  ms?: number
  meta?: PerfMeta
  /** `count` (window total) / `gauge` (last value). */
  v?: number
}

/** Construction options (all optional; the exported singleton uses defaults). */
export interface PerfProbeOptions {
  enabled?: boolean
  /** Spans at or above this many milliseconds are written immediately. */
  slowMs?: number
  capacity?: number
  label?: string
  write?: (line: string) => void
  /** Whether the 10 s aggregation timer runs (tests turn it off). */
  schedule?: boolean
}

/** The probe's read side, as the specs (and any future panel) use it. */
export interface PerfProbe {
  readonly enabled: boolean
  readonly thresholdMs: number
  readonly capacity: number
  span(name: string, ms: number, meta?: PerfMeta): void
  mark(name: string, meta?: PerfMeta): void
  count(name: string, n?: number): void
  gauge(name: string, value: number): void
  /** Record AND write immediately (the feed socket's disconnect summary). */
  report(name: string, meta?: PerfMeta): void
  snapshot(): PerfRecord[]
  flush(): void
  resetForTests(): void
}

/** Records the ring holds before the oldest are dropped. */
export const PERF_RING_CAPACITY = 500
/** Browser default: one dropped frame. */
export const PERF_SLOW_MS = 16
/** Aggregation window of `count`/`gauge` (also the loop-lag sample period). */
export const PERF_FLUSH_MS = 10_000
/** The environment switch: only the literal `'0'` disables the probe. */
export const PERF_ENV = 'DSH_SIDEBAR_PERF'
/** Prefix every immediate client line carries. */
export const PERF_LABEL = '[dsh-better-sidebar:perf:client]'

/** The browser-side override key read once at module load. */
const PERF_GLOBAL_KEY = '__DSH_SIDEBAR_PERF__'

/** localStorage key (the drawer-side switch): `'0'` disables the client probe. */
export const PERF_STORAGE_KEY = 'dsh-sidebar:perf'

/** Whether any switch (storage, browser global, or host environment) disables it. */
export function perfEnvEnabled(): boolean {
  // A persistent, page-surviving switch: `localStorage.setItem('dsh-sidebar:perf','0')`
  // then reload. Reading a missing key is the normal, enabled path.
  try {
    if (globalThis.localStorage?.getItem(PERF_STORAGE_KEY) === '0') return false
  } catch {
    // Storage blocked (private mode / opaque origin): the probe stays on.
  }
  const globalFlag = (globalThis as Record<string, unknown>)[PERF_GLOBAL_KEY]
  if (globalFlag === 0 || globalFlag === '0' || globalFlag === false) return false
  // `process` exists in dev/SSR builds and in vitest (jsdom); guarded because
  // the shipped bundle also runs where it does not exist at all.
  if (typeof process !== 'undefined' && process.env?.[PERF_ENV] === '0') return false
  return true
}

/** Two-decimal rounding. */
function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100
}

/** Render one record as the probe's single output line. Output path only. */
export function formatPerfRecord(record: PerfRecord, label: string = PERF_LABEL): string {
  return `${label} ${JSON.stringify(record)}`
}

/**
 * Create one probe. The module's exported `clientPerf` is the client-wide
 * instance; specs create their own with a captured clock.
 * @param options - switch, threshold, ring size and output seams.
 * @returns the probe handle.
 */
export function createPerfProbe(options: PerfProbeOptions = {}): PerfProbe {
  const enabled = options.enabled ?? perfEnvEnabled()
  const thresholdMs = options.slowMs ?? PERF_SLOW_MS
  const capacity = Math.max(1, Math.floor(options.capacity ?? PERF_RING_CAPACITY))
  const label = options.label ?? PERF_LABEL
  const write = options.write ?? ((line: string): void => { console.warn(line) })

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
   * ONE aggregated line for the window — the probe's only rate limit.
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
    let lastTick = Date.now()
    const timer = setInterval(() => {
      const at = Date.now()
      // Main-thread stall visible without a second timer: how late this tick
      // ran relative to its nominal period (recorded only into an ACTIVE
      // window, so an idle page logs nothing at all).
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
      const record: PerfRecord = { t: Date.now(), kind: 'mark', name, ...(meta !== undefined ? { meta } : {}) }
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

/** The client-wide probe (one per page, like the feed hub singleton). */
export const clientPerf: PerfProbe = createPerfProbe()

/**
 * Record the browser's long tasks (>50 ms) through this probe.
 *
 * `PerformanceObserver` is a browser API; when it is missing, when the entry
 * type is unsupported, or when the constructor/observe call throws, this
 * function simply returns without a record and without an exception — the
 * long-task signal is diagnostics, never a requirement.
 * @param probe - the probe to record into (defaults to the client singleton).
 * @returns a disposer (idempotent); a no-op when the API is unavailable.
 */
export function observeLongTasks(probe: PerfProbe = clientPerf): () => void {
  if (!probe.enabled) return () => {}
  const Observer = (globalThis as { PerformanceObserver?: typeof PerformanceObserver }).PerformanceObserver
  if (typeof Observer !== 'function') return () => {}
  let observer: PerformanceObserver | undefined
  try {
    observer = new Observer((list) => {
      for (const entry of list.getEntries()) {
        // The browser already filters by the observed entry type; the guard
        // keeps a foreign polyfill from injecting non-longtask rows.
        if (entry.entryType !== 'longtask' || entry.duration < 50) continue
        probe.span('longtask', entry.duration, { name: entry.name })
        probe.count('longtask.count')
      }
    })
    observer.observe({ entryTypes: ['longtask'] })
  } catch {
    // Unsupported entry type / constructor refuses: diagnostics are optional.
    return () => {}
  }
  return () => {
    try {
      observer?.disconnect()
    } catch {
      // Already disconnected.
    }
  }
}
