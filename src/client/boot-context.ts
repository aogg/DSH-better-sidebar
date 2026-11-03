/**
 * Client half of the boot-safe context primitives (the server twin lives in
 * `../boot-context.ts`; the MECHANISM is the same, so read that header for
 * the full cordis citation — this file restates only the client deltas).
 *
 * WHY THE CLIENT NEEDS ITS OWN COPY — the failure shape the user reported
 * ("start page relaid out, but the plugin's sidebar never shows") is exactly
 * a half-applied activation:
 *
 * 1. The client runner feeds the plugin through the SAME cordis
 *    (`@deepseek-ai/cordis`): `apply` runs on a fiber whose epoch is the
 *    inject-joined service uids. A THROWING apply is caught by
 *    `Fiber._reload`, which forces `epoch = INACTIVE` and never requeues the
 *    reload — the fiber parks FOREVER (no further service notify on a settled
 *    client boot; HMR restarts recreate the fiber but a one-shot boot window
 *    error just kills this generation). Effects registered BEFORE the throw
 *    stay registered: the start-page portals live while the sidebar mount
 *    (registered later in `apply`) never does — the exact split symptom.
 *
 * 2. The client adds failure sources the server never sees:
 *    - `ctx.provide('betterSidebar', …)` throws `service "betterSidebar" has
 *      been registered at <…>` when a previous generation's fiber has not
 *      finished its async unload while the reload already re-ran `apply`
 *      (cordis disposers are awaited through `inertia`, so the window is
 *      real); the throw then parks the fiber as in (1).
 *    - the plugin registry's duplicate-id guards (`service.registerTab` /
 *      `registerFileViewer`) threw on the same race — see service.ts, which
 *      now retires the stale registration instead of throwing.
 *    - every DOM-injection factory (guide blocks, start links, strip patches,
 *      menus) runs host DOM that changes between host builds; a throw from
 *      any of them must degrade THAT feature, never the whole activation.
 *
 * The invariant: **client apply never throws**. One degraded feature reports
 * through the caller's `FailureReport` (the visible diagnostic strip in
 * index.tsx) and apply continues; a restart that converges re-runs apply and
 * re-attempts every skipped registration.
 */
import type { Context } from '../context-types.ts'

/** The failure sink every helper reports through (index.tsx's `fail`). */
export type FailureReport = (phase: string, error: unknown) => void

/**
 * `ctx.effect` that degrades instead of throwing. The factory may throw
 * (a host-DOM contract break inside one injection, a registry duplicate);
 * the `ctx.effect` CALL itself may throw (the inactive-fiber boot window —
 * `INACTIVE_EFFECT`). Either way the failure is reported and apply moves on.
 *
 * @returns whether the effect was registered with the fiber.
 */
export function safeEffect(
  ctx: Context,
  label: string,
  execute: () => unknown,
  report: FailureReport,
): boolean {
  try {
    // Same widening cast as the server twin: cordis accepts a nullable body,
    // the structural effect type narrows it.
    ctx.effect(execute as Parameters<Context['effect']>[0], label)
    return true
  } catch (error) {
    report(label, error)
    return false
  }
}

/**
 * Attach a resource NOW and hand its disposer to the fiber lifecycle. The
 * attach step is plain code (it cannot hit an inactive fiber); a failed
 * attach is reported and skipped. When the EFFECT registration fails (the
 * unload/restart window), the just-created disposer runs IMMEDIATELY — an
 * unload we cannot join must not leak the resource, and the converged restart
 * re-attaches everything fresh.
 *
 * @returns whether the disposer is now owned by the fiber.
 */
export function safeAttach(
  ctx: Context,
  label: string,
  attach: () => () => void,
  report: FailureReport,
): boolean {
  let dispose: (() => void) | undefined
  try {
    dispose = attach()
  } catch (error) {
    report(label, error)
    return false
  }
  if (safeEffect(ctx, label, () => dispose, report)) return true
  try {
    dispose?.()
  } catch (releaseError) {
    // The release failure must not mask the registration failure already
    // reported; log it the same way the server twin does.
    report(`${label} fallback release`, releaseError)
  }
  return false
}

/**
 * `ctx.provide` that degrades instead of throwing. Duplicate provides are a
 * REAL restart-window race (previous generation's async unload still holds
 * the service name while this apply runs — cordis throws `service "X" has
 * been registered at <…>`), and a throw here parks the fiber with EVERYTHING
 * unregistered. Degrading skips only the service publish: the stale
 * registration dies with its own fiber, and the converged restart re-runs
 * apply, which publishes fresh.
 *
 * @returns whether the service was published under this fiber.
 */
export function safeProvide(
  ctx: Context,
  label: string,
  provide: () => (() => void) | void,
  report: FailureReport,
): boolean {
  try {
    provide()
    return true
  } catch (error) {
    report(label, error)
    return false
  }
}

/**
 * A bare statement inside `apply` (no cordis involvement — module-system
 * wiring, locale attach, surface construction) that must not be able to kill
 * the activation. Runs `fn`; a throw is reported and `fallback()` answers in
 * its place.
 */
export function safeCall<T>(label: string, fn: () => T, report: FailureReport, fallback: () => T): T {
  try {
    return fn()
  } catch (error) {
    report(label, error)
    return fallback()
  }
}
