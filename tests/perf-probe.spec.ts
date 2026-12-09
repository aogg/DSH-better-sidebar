/**
 * The perf probe's own contract (both halves): the switch, the ring, the slow
 * threshold's immediate line, the 10 s window aggregation, and the client's
 * long-task observer degrading silently. The probe is diagnostics only, so
 * these assertions pin the OUTPUT shape — never a business behavior.
 */
import { describe, expect, it } from 'vitest'
import { createPerfProbe as createHostProbe, formatPerfRecord } from '../src/perf-probe.ts'
import { createPerfProbe as createClientProbe, observeLongTasks } from '../src/client/perf-probe.ts'

/** One probe with a captured writer and no timer (deterministic in tests). */
function probe(options: Parameters<typeof createHostProbe>[0] = {}) {
  const lines: string[] = []
  const created = createHostProbe({ slowMs: 50, schedule: false, capacity: 500, write: line => { lines.push(line) }, ...options })
  return { probe: created, lines }
}

describe('perf-probe (host)', () => {
  it('is off when disabled: every call is a silent no-op', () => {
    const { probe: p, lines } = probe({ enabled: false })
    expect(p.enabled).toBe(false)
    p.span('x', 10_000)
    p.mark('x')
    p.count('x')
    p.gauge('x', 1)
    p.report('x', { a: 1 })
    p.flush()
    expect(p.snapshot()).toEqual([])
    expect(lines).toEqual([])
  })

  it('records spans as objects and writes a slow one immediately', () => {
    const { probe: p, lines } = probe()
    p.span('fast', 3, { a: 1 })
    expect(lines).toEqual([])
    p.span('slow', 120, { sessionId: 's1' })
    expect(lines).toHaveLength(1)
    const parsed = JSON.parse(lines[0]!.slice(lines[0]!.indexOf('{'))) as Record<string, unknown>
    expect(parsed).toMatchObject({ kind: 'span', name: 'slow' })
    expect(parsed.ms).toBe(120)
    expect(parsed.meta).toMatchObject({ sessionId: 's1' })
    expect(typeof parsed.t).toBe('number')
    expect(p.snapshot().map(record => record.name)).toEqual(['fast', 'slow'])
  })

  it('folds counters and gauges into ONE aggregated window line', () => {
    const { probe: p, lines } = probe()
    p.count('n', 2)
    p.count('n', 3)
    p.gauge('g', 7)
    p.flush()
    expect(lines).toHaveLength(1)
    const parsed = JSON.parse(lines[0]!.slice(lines[0]!.indexOf('{'))) as Record<string, unknown>
    expect(parsed).toMatchObject({ kind: 'mark', name: 'perf.window' })
    expect(parsed.meta).toMatchObject({ counts: { n: 5 }, gauges: { g: 7 } })
    // An idle window writes nothing.
    p.flush()
    expect(lines).toHaveLength(1)
    // The latest gauge value is readable from a snapshot without another line.
    expect(p.snapshot().at(-1)).toMatchObject({ kind: 'gauge', name: 'g', v: 7 })
  })

  it('keeps a bounded ring of the NEWEST records', () => {
    const { probe: p } = probe({ capacity: 3 })
    for (const name of ['a', 'b', 'c', 'd']) p.mark(name)
    expect(p.snapshot().map(record => record.name)).toEqual(['b', 'c', 'd'])
  })

  it('formats the single output line with the documented prefix', () => {
    const line = formatPerfRecord({ t: 1, kind: 'mark', name: 'n' })
    expect(line.startsWith('[dsh-better-sidebar:perf] {')).toBe(true)
    expect(JSON.parse(line.slice(line.indexOf('{')))).toEqual({ t: 1, kind: 'mark', name: 'n' })
  })
})

describe('perf-probe (client)', () => {
  it('uses the browser prefix and the 16 ms default threshold', () => {
    const lines: string[] = []
    const p = createClientProbe({ schedule: false, write: line => { lines.push(line) } })
    expect(p.thresholdMs).toBe(16)
    p.span('frame', 17)
    expect(lines).toHaveLength(1)
    expect(lines[0]!.startsWith('[dsh-better-sidebar:perf:client] ')).toBe(true)
  })

  it('degrades silently when PerformanceObserver is unavailable', () => {
    const p = createClientProbe({ schedule: false, write: () => {} })
    const dispose = observeLongTasks(p)
    expect(typeof dispose).toBe('function')
    expect(() => dispose()).not.toThrow()
  })
})
