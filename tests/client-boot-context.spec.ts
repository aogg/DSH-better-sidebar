/**
 * Client boot-context primitives (src/client/boot-context.ts) — the client
 * twin of tests/boot-context.spec.ts's layer 1.
 *
 * The mechanism under test: the client runner feeds the plugin through the
 * SAME cordis the server uses, so an apply that throws is parked FOREVER
 * (epoch = INACTIVE, the reload is never requeued) — and effects registered
 * BEFORE the throwing statement stay mounted, which is the exact
 * "start-page blocks live, sidebar never mounts" split the user reported.
 * The primitives turn every registration failure into a reported degrade:
 *
 * - `safeEffect`: the FACTORY may throw (a host-DOM contract break inside one
 *   injection) and the `ctx.effect` CALL may throw (`INACTIVE_EFFECT` in an
 *   unload/restart window) — neither may propagate.
 * - `safeAttach`: the just-created disposer runs IMMEDIATELY when the effect
 *   registration fails (an unload we cannot join must not leak the resource).
 * - `safeProvide`: a restart-window duplicate (`service "X" has been
 *   registered at <…>` — the previous generation's async unload still holds
 *   the name) degrades to a skipped publish, never a parked fiber.
 * - `safeCall`: bare statements (module-system wiring, locale attach) cannot
 *   kill the activation either.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  safeAttach,
  safeCall,
  safeEffect,
  safeProvide,
  type FailureReport,
} from '../src/client/boot-context.ts'
import type { Context } from '../src/context-types.ts'

/** The cordis error a boot-window fiber throws (uid null or state 5). */
function inactiveEffectError(): Error {
  return new Error('cannot create effect on inactive context')
}

/** A record-and-stub context face with just the members the primitives touch. */
function stubCtx(options: { effectThrows?: Error } = {}): { ctx: Context; effects: string[] } {
  const effects: string[] = []
  const ctx = {
    effect: (execute: () => unknown, label: string) => {
      if (options.effectThrows !== undefined) throw options.effectThrows
      effects.push(label)
      try {
        execute()
      } catch (error) {
        // Mirror cordis: the factory runs inside the registration and a
        // throwing factory throws the whole call.
        effects.pop()
        throw error
      }
      return () => {}
    },
  } as unknown as Context
  return { ctx, effects }
}

/** A report sink. */
function reporter(): { report: FailureReport; failures: Array<{ phase: string; error: unknown }> } {
  const failures: Array<{ phase: string; error: unknown }> = []
  return { report: (phase, error) => { failures.push({ phase, error }) }, failures }
}

describe('client safeEffect', () => {
  it('registers normally and returns true', () => {
    const { ctx, effects } = stubCtx()
    const { report, failures } = reporter()
    const dispose = vi.fn()
    const registered = safeEffect(ctx, 'label a', () => dispose, report)
    expect(registered).toBe(true)
    expect(effects).toEqual(['label a'])
    expect(failures).toEqual([])
  })

  it('a throwing factory is reported, not propagated', () => {
    const { ctx, effects } = stubCtx()
    const { report, failures } = reporter()
    const boom = new Error('guide blocks contract break')
    const registered = safeEffect(ctx, 'label b', () => { throw boom }, report)
    expect(registered).toBe(false)
    expect(effects).toEqual([])
    expect(failures).toEqual([{ phase: 'label b', error: boom }])
  })

  it('an INACTIVE_EFFECT registration window is reported, not propagated', () => {
    const { ctx } = stubCtx({ effectThrows: inactiveEffectError() })
    const { report, failures } = reporter()
    const dispose = vi.fn()
    const registered = safeEffect(ctx, 'label c', () => dispose, report)
    expect(registered).toBe(false)
    expect(failures).toEqual([{ phase: 'label c', error: inactiveEffectError() }])
    // The disposer was NOT created (the factory never ran) — nothing leaks.
    expect(dispose).not.toHaveBeenCalled()
  })
})

describe('client safeAttach', () => {
  it('attaches and hands the disposer to the fiber', () => {
    const { ctx, effects } = stubCtx()
    const { report, failures } = reporter()
    const dispose = vi.fn()
    const owned = safeAttach(ctx, 'label d', () => dispose, report)
    expect(owned).toBe(true)
    expect(effects).toEqual(['label d'])
    expect(dispose).not.toHaveBeenCalled()
    expect(failures).toEqual([])
  })

  it('a failed attach is reported and returns false', () => {
    const { ctx, effects } = stubCtx()
    const { report, failures } = reporter()
    const boom = new Error('observer construction refused')
    const owned = safeAttach(ctx, 'label e', () => { throw boom }, report)
    expect(owned).toBe(false)
    expect(effects).toEqual([])
    expect(failures).toEqual([{ phase: 'label e', error: boom }])
  })

  it('a failed REGISTRATION releases the just-created resource immediately', () => {
    const { ctx } = stubCtx({ effectThrows: inactiveEffectError() })
    const { report, failures } = reporter()
    const dispose = vi.fn()
    const owned = safeAttach(ctx, 'label f', () => dispose, report)
    expect(owned).toBe(false)
    // The unload we cannot join must not leak the resource: the disposer ran
    // synchronously instead of being dropped with the fiber. (The fallback
    // release only reports when the release itself ALSO throws.)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(failures.map(f => f.phase)).toEqual(['label f'])
  })

  it('a failed registration whose release ALSO fails reports both, never throws', () => {
    const { ctx } = stubCtx({ effectThrows: inactiveEffectError() })
    const { report, failures } = reporter()
    const owned = safeAttach(ctx, 'label g', () => () => { throw new Error('release refused') }, report)
    expect(owned).toBe(false)
    expect(failures.map(f => f.phase)).toEqual(['label g', 'label g fallback release'])
  })
})

describe('client safeProvide', () => {
  it('publishes normally and returns true', () => {
    const { ctx } = stubCtx()
    const { report, failures } = reporter()
    const provide = vi.fn()
    const published = safeProvide(ctx, 'betterSidebar service publish', provide, report)
    expect(published).toBe(true)
    expect(provide).toHaveBeenCalledTimes(1)
    expect(failures).toEqual([])
  })

  it('a restart-window duplicate degrades to a skipped publish', () => {
    const { ctx } = stubCtx()
    const { report, failures } = reporter()
    const boom = new Error('service "betterSidebar" has been registered at <dsh-better-sidebar>')
    const published = safeProvide(ctx, 'betterSidebar service publish', () => { throw boom }, report)
    expect(published).toBe(false)
    expect(failures).toEqual([{ phase: 'betterSidebar service publish', error: boom }])
  })
})

describe('client safeCall', () => {
  it('answers with fn when it succeeds', () => {
    const { report, failures } = reporter()
    expect(safeCall('wiring', () => 42, report, () => 0)).toBe(42)
    expect(failures).toEqual([])
  })

  it('answers with the fallback and reports when fn throws', () => {
    const { report, failures } = reporter()
    const boom = new Error('ctx.modules accessor refused')
    expect(safeCall('wiring', () => { throw boom }, report, () => 'degraded')).toBe('degraded')
    expect(failures).toEqual([{ phase: 'wiring', error: boom }])
  })
})
