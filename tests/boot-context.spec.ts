/**
 * Boot-window contract for `apply` and the boot-context primitives.
 *
 * The field failure this file pins down: DSH boots are not quiet — HMR
 * re-processes patch files and the loader re-creates entries while services
 * are still activating, and a plugin apply that runs inside such an
 * unload/restart window sees `ctx.effect` throw
 * `CordisError: cannot create effect on inactive context`
 * (cordis `effect()` rejects `state === 5`, not just a disposed uid). Worse,
 * a throwing apply is terminal: cordis `_reload` catches the error, forces
 * `_runner.epoch = INACTIVE` and parks the fiber — the routes the previous
 * generation registered were disposed by the unload, the new ones never
 * land, and nothing ever retries. Hence the invariant under test:
 *
 *   apply NEVER throws, whatever the window, and webServer routes still
 *   reach the host — synchronously when the service is resolvable, else
 *   through `ctx.inject(['webServer'], …)` once it activates (the healthy
 *   bundles-plugin mount form), never duplicated.
 *
 * Layer 1 pins the primitives (src/boot-context.ts) against throwing stubs.
 * Layer 2 runs the whole `apply` against boot-early stub contexts. Layer 3
 * mounts the real plugin on the REAL cordis runtime (the same package the
 * host ships) through the three service-activation orders, plus a restart
 * convergence case — the offline stand-in for a front-door boot.
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as sidebar from '../src/index.ts'
import { registerBundleRoute } from '../src/bundle-route.ts'
import {
  safeAttach,
  safeEffect,
  safeInject,
  serviceReadyRegister,
  withTolerantEvents,
} from '../src/boot-context.ts'
import type { Context as SidebarContext, SidebarWebRoute, SidebarWebServer, SidebarWebUpgradeRoute } from '../src/context-types.ts'

/** The cordis error a boot-window fiber throws (uid null or state 5). */
function inactiveEffectError(): Error {
  return new Error('cannot create effect on inactive context')
}

/** Every route/upgrade path a healthy mount must have served to the host. */
const EXPECTED_ROUTES = [
  '/sidebar/api',
  '/sidebar/upload',
  '/sidebar/write',
  '/sidebar/bundle',
  '/sidebar/archive',
  '/sidebar/file',
  '/sidebar/html',
  '/sidebar/perf',
] as const
const EXPECTED_UPGRADES = [
  '/sidebar/ws/agent-opens',
  '/sidebar/ws/git',
  '/sidebar/ws/fs-jobs',
  '/sidebar/ws/sidechat',
  '/sidebar/ws/session',
  '/sidebar/ws/feed',
] as const

/** A webServer face that records registrations and REFUSES duplicate paths. */
function recordingWebServer() {
  const routes: SidebarWebRoute[] = []
  const upgrades: SidebarWebUpgradeRoute[] = []
  const webServer = {
    register: (route: SidebarWebRoute) => {
      if (routes.some(r => r.path === route.path)) throw new Error(`duplicate prefix route: ${route.path}`)
      routes.push(route)
      return () => {}
    },
    registerUpgrade: (route: SidebarWebUpgradeRoute) => {
      if (upgrades.some(r => r.path === route.path)) throw new Error(`duplicate upgrade route: ${route.path}`)
      upgrades.push(route)
      return () => {}
    },
  }
  return { webServer: webServer as unknown as SidebarWebServer, routes, upgrades }
}

interface InjectRecord {
  services: string[]
  callback: (scope: Record<string, unknown>) => void
}

/** Minimal stub-context parts shared by the boot-window simulations. */
function stubCtxParts(overrides: Record<string, unknown> = {}) {
  const { webServer, routes, upgrades } = recordingWebServer()
  const injects: InjectRecord[] = []
  const warns: unknown[][] = []
  const base: Record<string, unknown> = {
    webRuntime: { trustedHosts: [] },
    webServer,
    sessions: { get: () => undefined },
    tools: { register: () => () => {} },
    slots: { register: () => () => {}, inject: () => () => {} },
    logger: { warn: (...args: unknown[]) => { warns.push(args) }, info: () => {}, error: () => {} },
    on: () => () => {},
    emit: () => {},
    get: () => undefined,
    // Overridden per scenario below. The default mirrors real cordis: the
    // effect body executes synchronously inside effect().
    effect: (execute: () => unknown) => { execute() },
    inject: (services: string[], callback: (scope: Record<string, unknown>) => void) => {
      injects.push({ services: [...services], callback })
      return {}
    },
    ...overrides,
  }
  return { base, routes, upgrades, injects, warns }
}

/** Fire every recorded webServer fallback with an inject scope holding the service. */
function activateWebServer(injects: InjectRecord[], webServer: unknown): void {
  for (const record of injects) {
    if (record.services.includes('webServer')) record.callback({ webServer })
  }
}

describe('boot-context primitives', () => {
  it('safeEffect registers through the fiber and reports success', () => {
    const executed: string[] = []
    const ctx = { effect: (execute: () => unknown) => { executed.push('ran'); return execute() }, logger: { warn: () => {} } } as never as SidebarContext
    expect(safeEffect(ctx, 'l', () => () => {})).toBe(true)
    expect(executed).toEqual(['ran'])
  })

  it('safeEffect degrades to false (with a warn) when the fiber is inactive', () => {
    const warn = vi.fn()
    const ctx = { effect: () => { throw inactiveEffectError() }, logger: { warn } } as never as SidebarContext
    expect(() => safeEffect(ctx, 'cleanup only', () => undefined)).not.toThrow()
    expect(safeEffect(ctx, 'cleanup only', () => undefined)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(String(warn.mock.calls[0]?.[0])).toContain('cleanup only')
  })

  it('safeAttach owns the disposer via the fiber when the effect lands', () => {
    let released = 0
    const effects: Array<() => unknown> = []
    const ctx = { effect: (execute: () => unknown) => { effects.push(execute) }, logger: { warn: () => {} } } as never as SidebarContext
    expect(safeAttach(ctx, 'sink', () => () => { released += 1 })).toBe(true)
    // Owned, not released early.
    expect(released).toBe(0)
    for (const effect of effects) (effect() as () => void)()
    expect(released).toBe(1)
  })

  it('safeAttach releases the resource inline when the effect cannot attach', () => {
    let released = 0
    const warn = vi.fn()
    const ctx = { effect: () => { throw inactiveEffectError() }, logger: { warn } } as never as SidebarContext
    expect(safeAttach(ctx, 'git watchers', () => () => { released += 1 })).toBe(false)
    // No fiber-owned disposal possible → no leak: released immediately.
    expect(released).toBe(1)
    expect(warn).toHaveBeenCalledOnce()
  })

  it('safeInject reports failure without throwing on an inactive fiber', () => {
    const warn = vi.fn()
    const ctx = {
      inject: () => { throw inactiveEffectError() },
      logger: { warn },
    } as never as SidebarContext
    const callback = vi.fn()
    expect(safeInject(ctx, ['settings'], callback, 'settings face arm')).toBe(false)
    expect(callback).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledOnce()
  })

  it('serviceReadyRegister registers synchronously and arms NO fallback (mutex)', () => {
    const { base, routes, injects } = stubCtxParts()
    const ctx = base as never as SidebarContext
    const landed = serviceReadyRegister(ctx, (webServer) => webServer.register({ kind: 'exact', path: '/x', handler: () => {} }), 'l')
    expect(landed).toBe(true)
    expect(routes.map(r => r.path)).toEqual(['/x'])
    // The direct registration landed; no deferred double-registration exists.
    expect(injects).toHaveLength(0)
  })

  it('serviceReadyRegister defers to webServer activation when the accessor throws', () => {
    const { base, injects } = stubCtxParts()
    // A context whose webServer accessor itself throws (service not
    // resolvable from this fiber) — the pure bundles-boot shape. Defined
    // after construction: a spread would read the getter eagerly.
    Object.defineProperty(base, 'webServer', {
      get() { throw new Error('cannot get required service "webServer" in inactive context') },
    })
    const ctx = base as never as SidebarContext
    const { webServer, routes } = recordingWebServer()
    expect(serviceReadyRegister(ctx, (server) => server.register({ kind: 'exact', path: '/x', handler: () => {} }), 'l')).toBe(false)
    expect(routes).toHaveLength(0)
    // The fallback is armed for exactly the webServer service.
    expect(injects.map(r => r.services)).toEqual([['webServer']])
    // Service activates → callback fires → route lands through the scope's
    // own face (not the throwing accessor).
    expect(() => activateWebServer(injects, webServer)).not.toThrow()
    expect(routes).toHaveLength(1)
    void webServer
  })

  it('serviceReadyRegister lands the route once the window heals after a deferred arm', () => {
    const windowOpen = { value: true }
    const { base, routes, injects } = stubCtxParts({
      effect: (execute: () => unknown) => {
        if (windowOpen.value) throw inactiveEffectError()
        return execute()
      },
    })
    const ctx = base as never as SidebarContext
    expect(serviceReadyRegister(ctx, (server) => server.register({ kind: 'exact', path: '/x', handler: () => {} }), 'l')).toBe(false)
    expect(routes).toHaveLength(0)
    // The window closes (boot settled) and the service notifies its dependents.
    windowOpen.value = false
    activateWebServer(injects, base.webServer)
    expect(routes.map(r => r.path)).toEqual(['/x'])
  })

  it('serviceReadyRegister never throws even when both paths are rejected', () => {
    const { base, routes } = stubCtxParts({
      effect: () => { throw inactiveEffectError() },
      inject: () => { throw inactiveEffectError() },
    })
    const ctx = base as never as SidebarContext
    expect(() => serviceReadyRegister(ctx, (server) => server.register({ kind: 'exact', path: '/x', handler: () => {} }), 'l')).not.toThrow()
    expect(routes).toHaveLength(0)
  })

  it('withTolerantEvents delegates to a working on and degrades a throwing one', () => {
    const seen: string[] = []
    const off = vi.fn()
    const working = { on: (name: string) => { seen.push(name); return off } } as never as SidebarContext
    expect(withTolerantEvents(working).on('session/event', () => {})).toBe(off)
    expect(seen).toEqual(['session/event'])

    const warn = vi.fn()
    const throwing = { on: () => { throw inactiveEffectError() }, logger: { warn } } as never as SidebarContext
    const tolerant = withTolerantEvents(throwing)
    expect(() => tolerant.on('agent/assistant-stream', () => {})).not.toThrow()
    expect(typeof tolerant.on('agent/assistant-stream', () => {})).toBe('function')
  })
})

describe('apply against a boot-window context (stub host)', () => {
  it('an inactive-window apply does not throw and routes land once the window heals', () => {
    const windowOpen = { value: true }
    const { base, routes, upgrades, injects, warns } = stubCtxParts({
      effect: (execute: () => unknown) => {
        if (windowOpen.value) throw inactiveEffectError()
        return execute()
      },
    })
    const ctx = base as never as SidebarContext
    // The old apply died right here (first bare ctx.effect in the mount path).
    expect(() => sidebar.apply(ctx)).not.toThrow()
    expect(routes).toHaveLength(0)
    // Boot settles: effects work again, the webServer service notifies its
    // dependents, every deferred registration lands.
    windowOpen.value = false
    expect(() => activateWebServer(injects, base.webServer)).not.toThrow()
    expect(routes.map(r => r.path).sort()).toEqual([...EXPECTED_ROUTES].sort())
    expect(upgrades.map(r => r.path).sort()).toEqual([...EXPECTED_UPGRADES].sort())
    // Each path registered exactly once — no duplicate-prefix fatal.
    const allPaths = [...routes.map(r => r.path), ...upgrades.map(r => r.path)]
    expect(new Set(allPaths).size).toBe(allPaths.length)
    // The degradation was visible, not silent.
    expect(warns.length).toBeGreaterThan(0)
  })

  it('a settled apply registers everything synchronously (hot insert shape)', () => {
    const { base, routes, upgrades, injects } = stubCtxParts()
    const ctx = base as never as SidebarContext
    expect(() => sidebar.apply(ctx)).not.toThrow()
    expect(routes.map(r => r.path).sort()).toEqual([...EXPECTED_ROUTES].sort())
    expect(upgrades.map(r => r.path).sort()).toEqual([...EXPECTED_UPGRADES].sort())
    // Direct registration landed for all of them — no deferred fallbacks.
    expect(injects.filter(r => r.services.includes('webServer'))).toHaveLength(0)
  })

  it('a fully hostile window (effect AND inject throwing) still cannot crash apply', () => {
    const { base } = stubCtxParts({
      effect: () => { throw inactiveEffectError() },
      inject: () => { throw inactiveEffectError() },
    })
    const ctx = base as never as SidebarContext
    expect(() => sidebar.apply(ctx)).not.toThrow()
  })

  it('a mid-restart settings callback degrades instead of killing the arm', () => {
    const windowOpen = { value: true }
    const settings = {
      configure: () => {},
      describe: () => [],
      update: async () => ({}),
    }
    const { base, injects } = stubCtxParts({
      effect: (execute: () => unknown) => {
        if (windowOpen.value) throw inactiveEffectError()
        return execute()
      },
      // A loader row this package can identify, so the arm reaches its body.
      loader: { entries: () => [{ options: { id: 'test-row', name: 'dsh-better-sidebar' }, fiber: undefined, disabled: false }] },
    })
    const ctx = base as never as SidebarContext
    sidebar.apply(ctx)
    // The settings service activates while the window is still hostile.
    const settingsArm = injects.find(r => r.services.includes('settings'))
    expect(settingsArm).toBeDefined()
    expect(() => settingsArm?.callback({ settings })).not.toThrow()
    // And after the window heals, a re-fired arm configures the policy.
    windowOpen.value = false
    const configured: unknown[] = []
    settings.configure = (options?: unknown) => { configured.push(options) }
    expect(() => settingsArm?.callback({ settings })).not.toThrow()
    expect(configured).toHaveLength(1)
  })
})

describe('apply on the real cordis runtime (service-activation orders)', () => {
  /** Mount the plugin on a fresh cordis root; returns the recording face. */
  function mountReal(services: ReturnType<typeof recordingWebServer>, provideOrder: Array<'tools' | 'sessions' | 'webRuntime' | 'webServer' | 'settings'>) {
    const root = new Context()
    const registry = root.registry as unknown as { plugin: (plugin: unknown) => { await: () => Promise<unknown>; restart: () => Promise<void> } }
    const fiber = registry.plugin(sidebar)
    const settings = { configure: (_options?: unknown) => {}, describe: () => [], update: async () => ({}) }
    const faces: Record<string, unknown> = {
      webServer: services.webServer,
      sessions: { get: () => undefined },
      webRuntime: { trustedHosts: [] },
      tools: { register: () => () => {} },
      settings,
    }
    for (const name of provideOrder) root.provide(name, faces[name])
    return { root, fiber, settle: async () => { await fiber.await().catch(() => {}); await new Promise(resolve => setTimeout(resolve, 20)) } }
  }

  it('front-door order — services activate after the row mounts', async () => {
    const services = recordingWebServer()
    const { settle } = mountReal(services, ['webServer', 'sessions', 'webRuntime', 'tools', 'settings'])
    await settle()
    expect(services.routes.map(r => r.path).sort()).toEqual([...EXPECTED_ROUTES].sort())
    expect(services.upgrades.map(r => r.path).sort()).toEqual([...EXPECTED_UPGRADES].sort())
  })

  it('hot-insert order — all services already active before the row mounts', async () => {
    const services = recordingWebServer()
    const { settle } = mountReal(services, ['tools', 'sessions', 'webRuntime', 'webServer', 'settings'])
    await settle()
    expect(services.routes.map(r => r.path).sort()).toEqual([...EXPECTED_ROUTES].sort())
    expect(services.upgrades.map(r => r.path).sort()).toEqual([...EXPECTED_UPGRADES].sort())
  })

  it('staggered order — one service at a time, settings last', async () => {
    const services = recordingWebServer()
    const { root, settle } = mountReal(services, ['tools'])
    await new Promise(resolve => setTimeout(resolve, 5))
    const settings = { configure: () => {}, describe: () => [], update: async () => ({}) }
    root.provide('sessions', { get: () => undefined })
    await new Promise(resolve => setTimeout(resolve, 5))
    root.provide('webRuntime', { trustedHosts: [] })
    await new Promise(resolve => setTimeout(resolve, 5))
    root.provide('webServer', services.webServer)
    await new Promise(resolve => setTimeout(resolve, 5))
    root.provide('settings', settings)
    await settle()
    expect(services.routes.map(r => r.path).sort()).toEqual([...EXPECTED_ROUTES].sort())
    expect(services.upgrades.map(r => r.path).sort()).toEqual([...EXPECTED_UPGRADES].sort())
  })

  it('restart convergence — a restart re-registers every route exactly once', async () => {
    const services = recordingWebServer()
    const { settle, fiber } = mountReal(services, ['webServer', 'sessions', 'webRuntime', 'tools', 'settings'])
    await settle()
    expect(services.routes.map(r => r.path).sort()).toEqual([...EXPECTED_ROUTES].sort())
    // The boot churn the field failure rode on: unload (routes disposed) →
    // reload (apply re-runs). A COMPLETING apply converges; a throwing one
    // would park the fiber with everything unregistered.
    await fiber.restart()
    await settle()
    expect(services.routes.map(r => r.path).sort()).toEqual([...EXPECTED_ROUTES].sort())
    expect(services.upgrades.map(r => r.path).sort()).toEqual([...EXPECTED_UPGRADES].sort())
  })
})

describe('registerBundleRoute webServer threading', () => {
  it('registers through the passed face instead of the context accessor', () => {
    const { webServer, routes } = recordingWebServer()
    const ctx = { webServer: undefined } as never as SidebarContext
    const dispose = registerBundleRoute(ctx, () => false, webServer)
    expect(routes.map(r => r.path)).toEqual(['/sidebar/bundle'])
    expect(typeof dispose).toBe('function')
  })
})
