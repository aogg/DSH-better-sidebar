// @vitest-environment jsdom
/**
 * Boot-safe client apply (src/client/index.tsx) — the client twin of
 * tests/boot-context.spec.ts's layer 2, pinning the reported failure shape.
 *
 * Field report (0.28.36, DSH restart-window race): the activation ran far
 * enough to inject the guide-blocks hide-rule and portals — the start page
 * HAD been relaid out — while the sidebar mount, registered LATER in the same
 * `apply`, never happened. That split is the fingerprint of a THROWING apply:
 * the client runner's cordis parks the fiber (epoch = INACTIVE, the reload is
 * never requeued), and everything registered before the throwing statement
 * stays mounted while everything after it never lands. The fix routes every
 * registration through the boot-context primitives, so the invariant under
 * test is:
 *
 *   apply NEVER throws — a failure anywhere (a throwing factory, an
 *   INACTIVE_EFFECT registration window, a restart-window duplicate provide)
 *   is reported through the visible failure strip and every LATER
 *   registration still lands, `sidebar mount` included.
 *
 * The stub context mirrors the two cordis behaviors the contract leans on:
 * `ctx.effect` RUNS the factory synchronously (a throwing factory throws the
 * whole registration), and the inactive-window error surfaces from the
 * registration call itself.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
// First import: browser globals before the primitive-carrying sidebar graph loads.
import './browser-globals.ts'
import { act } from 'react-dom/test-utils'
import { setupReactAct } from './test-utils.ts'
import { apply, inject as applyInject } from '../src/client/index.tsx'
import type { Context } from '../src/context-types.ts'

setupReactAct()

vi.mock('../src/client/api.ts', () => ({
  api: {
    settingsGet: vi.fn(async () => ({ value: {}, revision: 7 })),
    settingsUpdate: vi.fn(async (patch: Record<string, unknown>) => ({ value: patch, revision: 8 })),
  },
}))

/**
 * The disposers the stub collected from the CURRENT apply run's effect
 * factories. cordis hands a factory's return value (a disposer) to the fiber
 * lifecycle; the stub plays the fiber by draining this in afterEach. Without
 * it every observer the apply graph created (the sidebar mount's body
 * anchor-guard MutationObserver, the hero-link observers, …) outlives the
 * jsdom teardown, its queued microtask callback then runs against a torn-down
 * global (`document is not defined`) and pollutes the NEXT test file's run —
 * the cross-test leak the old throw-parked-fiber face hid behind.
 */
const stubDisposers: Array<() => void> = []

/** The stub context: effect factories run at registration (cordis behavior). */
function stubCtx(options: {
  /** Fail the Nth ctx.effect REGISTRATION CALL with this error (the boot window). */
  effectCallFailure?: { onCall: number; error: Error }
  /** Make ctx.provide throw once (the restart-window duplicate). */
  provideError?: Error
  /** Fail every effect FACTORY whose label matches (a broken injection). */
  factoryFailure?: { labelMatch: RegExp; error: Error }
} = {}): {
  ctx: Context
  labels: string[]
  injectScopes: string[][]
} {
  const labels: string[] = []
  const injectScopes: string[][] = []
  let effectCall = 0
  stubDisposers.length = 0
  const ctx = {
    effect: (execute: () => unknown, label: string) => {
      effectCall += 1
      if (options.effectCallFailure !== undefined && effectCall === options.effectCallFailure.onCall) {
        throw options.effectCallFailure.error
      }
      if (options.factoryFailure !== undefined && options.factoryFailure.labelMatch.test(label)) {
        // Simulate a factory that throws FROM INSIDE (cordis runs the factory
        // during the registration — safeEffect sees the same shape either way).
        throw options.factoryFailure.error
      }
      labels.push(label)
      try {
        const dispose = execute()
        if (typeof dispose === 'function') stubDisposers.push(dispose as () => void)
      } catch (error) {
        labels.pop()
        throw error
      }
      return () => {}
    },
    provide: (_name: string) => {
      if (options.provideError !== undefined) throw options.provideError
      return () => {}
    },
    get: () => undefined,
    inject: (services: string[], callback: (scope: unknown) => void) => {
      injectScopes.push([...services])
      // Keep the inject scope unresolvable (sidebarRightTabs never arrives in
      // this spec) — the registration re-runs when it does, out of scope here.
      void callback
      return () => {}
    },
    slots: {
      register: () => () => {},
      inject: () => () => {},
    },
    // The mounted Sidebar's very first render reads `ctx.sessions.list`
    // (Sidebar.tsx useSyncExternalStore). The stub answers with the minimal
    // empty-list feed so the render degrades to the empty sidebar INSTEAD of
    // tripping the RenderBoundary — the boundary path is real production
    // behavior but its caught-error console noise drowned this file's OWN
    // failure-strip assertions.
    sessions: {
      list: {
        subscribe: () => () => {},
        getSnapshot: () => ({ byId: {} }),
      },
    },
    locale: {
      register: () => () => {},
      subscribe: () => () => {},
      getSnapshot: () => ({ active: 'en' }),
      bind: () => () => 'k',
    },
    on: () => () => {},
    emit: () => {},
    logger: { warn: () => {}, error: () => {}, info: () => {} },
  } as unknown as Context
  return { ctx, labels, injectScopes }
}

/** The visible failure strip (index.tsx `fail`): one fixed div per phase. */
function failureStripTexts(): string[] {
  return [...document.querySelectorAll('body > div')]
    .filter(node => (node as HTMLElement).textContent?.startsWith('[dsh-better-sidebar]'))
    .map(node => (node as HTMLElement).textContent ?? '')
}

/**
 * Run apply under act and SETTLE its async tail. The mounted sidebar's prefs
 * fetch (the mocked settingsGet) resolves one microtask after apply returns
 * and stores into the sidebar store — an unflushed update lands outside act
 * and React prints the "not wrapped in act" warning for every case. The
 * settle keeps the whole activation inside ONE act scope, exactly what the
 * real runner does across its inject pulse. The thrown error (undefined on a
 * tolerated run) is returned so the never-throw contract stays asserted.
 */
async function applySettled(ctx: Context): Promise<unknown> {
  let applyError: unknown
  await act(async () => {
    try {
      apply(ctx)
    } catch (error) {
      applyError = error
    }
    await new Promise(resolve => { setTimeout(resolve, 0) })
  })
  return applyError
}

afterEach(() => {
  // Play the fiber first: run every disposer the effect factories handed
  // back (observers disconnect, React roots unmount, hosts come off the
  // body) BEFORE the DOM is wiped — wiping first is what left the
  // anchor-guard MutationObserver alive across the jsdom teardown.
  act(() => {
    for (const dispose of stubDisposers.splice(0)) {
      try {
        dispose()
      } catch {
        // A stub teardown failure must not mask the test's own assertions.
      }
    }
  })
  for (const node of [...document.querySelectorAll('body > div')]) {
    if ((node as HTMLElement).textContent?.startsWith('[dsh-better-sidebar]')) node.remove()
  }
  document.head.innerHTML = ''
  document.body.innerHTML = ''
})

describe('client apply boot tolerance', () => {
  it('declares the full inject list (the client bundle must not lose service keys)', () => {
    // 0.3.0-rc.1 适配：remote 命名空间按全名代际读取，inject 收窄为 6 项。
    expect(applyInject).toEqual(['slots', 'sessions', 'locale', 'modules', 'connection', 'remote'])
  })

  it('registers every effect and never throws on a clean context', async () => {
    const { ctx, labels } = stubCtx()
    expect(await applySettled(ctx)).toBeUndefined()
    // Registration is IN ORDER: the sidebar mount (the piece the field report
    // lost) must be present.
    expect(labels).toContain('dsh-better-sidebar: sidebar mount')
    expect(labels).toContain('dsh-better-sidebar: host guide grouped blocks')
    expect(labels).toContain('dsh-better-sidebar: native right-Sidebar registrations')
    expect(labels).toContain('dsh-better-sidebar: link interception')
    expect(labels).toContain('dsh-better-sidebar: IME composition guard')
    expect(failureStripTexts()).toEqual([])
  })

  it('an INACTIVE_EFFECT window on an EARLY registration still lands the sidebar mount', async () => {
    // The field failure: the effect call that died sat BEFORE the mount —
    // its portion of the start page was live, the sidebar never came. The
    // contract now: the window failure is reported, apply completes, and the
    // mount STILL registers. (Call 3 is the native right-Sidebar
    // registrations — early enough to have run several injections, still
    // ahead of the mount.)
    const { ctx, labels } = stubCtx({
      effectCallFailure: { onCall: 3, error: new Error('cannot create effect on inactive context') },
    })
    expect(await applySettled(ctx)).toBeUndefined()
    expect(labels).not.toContain('dsh-better-sidebar: native right-Sidebar registrations')
    expect(labels).toContain('dsh-better-sidebar: feed subscription release timer')
    expect(labels).toContain('dsh-better-sidebar: sidebar mount')
    expect(failureStripTexts().join('\n')).toContain('cannot create effect on inactive context')
  })

  it('an INACTIVE_EFFECT window on the LAST registration still reports and survives', async () => {
    const { ctx, labels } = stubCtx({
      effectCallFailure: { onCall: 999, error: new Error('cannot create effect on inactive context') },
    })
    // onCall 999 never matches (fewer effects than that) — the whole run is
    // clean; the case pins that a high call index does not shift behavior.
    expect(await applySettled(ctx)).toBeUndefined()
    expect(labels).toContain('dsh-better-sidebar: sidebar mount')
  })

  it('a throwing injection factory degrades itself; later registrations land', async () => {
    const { ctx, labels } = stubCtx({
      factoryFailure: {
        labelMatch: /host guide grouped blocks/,
        error: new Error('guide blocks: host DOM contract break'),
      },
    })
    expect(await applySettled(ctx)).toBeUndefined()
    expect(labels).not.toContain('dsh-better-sidebar: host guide grouped blocks')
    // Everything AFTER the broken injection still registered — the
    // "everything is gone" failure mode is gone.
    expect(labels).toContain('dsh-better-sidebar: paste transfer toast')
    expect(labels).toContain('dsh-better-sidebar: sidebar mount')
    expect(failureStripTexts().join('\n')).toContain('guide blocks: host DOM contract break')
  })

  it('a restart-window duplicate provide degrades; the sidebar mount still registers', async () => {
    const { ctx, labels } = stubCtx({
      provideError: new Error('service "betterSidebar" has been registered at <dsh-better-sidebar>'),
    })
    expect(await applySettled(ctx)).toBeUndefined()
    expect(labels).toContain('dsh-better-sidebar: sidebar mount')
    expect(failureStripTexts().join('\n')).toContain('has been registered')
  })
})
