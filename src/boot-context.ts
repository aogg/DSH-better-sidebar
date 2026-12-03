/**
 * Context-safe primitives for everything `apply` hangs off the cordis fiber.
 *
 * WHY THIS FILE EXISTS — the boot-window mechanism, pinned against the host's
 * cordis (`@deepseek-ai/cordis` lib/index.js):
 *
 * 1. `ctx.effect()` / `ctx.on()` call `fiber.assertActive()` and throw
 *    `CordisError: cannot create effect on inactive context` when the fiber's
 *    `uid` is null (fully disposed) or — the subtle one — when `state === 5`
 *    (an unload/restart is in flight; line `effect(): if (this.state === 5)
 *    throw`). DSH boots are NOT quiet: HMR re-processes patch files and the
 *    loader re-creates entries while services are still activating, so a
 *    plugin's apply CAN run inside such a window (real-host startup logs show
 *    sibling plugins throwing exactly this error at boot).
 *
 * 2. A throwing apply is not survivable: `Fiber._reload` catches the error,
 *    logs it, forces `_runner.epoch = INACTIVE` and routes the fiber into
 *    `_unload`, whose tail sees the INACTIVE epoch and simply stops. Nothing
 *    ever requeues the reload — there is no further service notify on a
 *    settled boot — so the fiber parks forever: every route the previous
 *    generation registered was disposed by the unload, the new ones never
 *    landed, and the plugin is a silent 404. A COMPLETING apply, by contrast,
 *    keeps the epoch ACTIVE, so every restart converges: the pending unload
 *    requeues the reload and the next apply run registers everything in a
 *    good window.
 *
 * The invariant these helpers enforce: **apply never throws**, whatever the
 * window. Route-class effects additionally must not merely be swallowed (a
 * swallowed route is a missing route), so they use the healthy bundles-plugin
 * mount form (dsh-resume-on-restart / dsh-mnemon): register inside
 * `ctx.inject(['webServer'], …)`, reading the service from the inject scope —
 * never through the `ctx.webServer` accessor, which itself throws while the
 * service is not resolvable.
 *
 * Node-free by policy: this module joins the client-reachable declaration
 * graph via context-types.
 */
import type { Context, SidebarWebServer } from './context-types.ts'

/** The logger subset used here; every read is optional so bare test stubs pass. */
type WarnLog = { warn?: (...args: unknown[]) => void }

function warn(ctx: Context, message: string, error: unknown): void {
  try {
    ;(ctx.logger as unknown as WarnLog | undefined)?.warn?.(`dsh-better-sidebar: ${message}`, error)
  } catch {
    // A broken logger must never turn a degrade into a crash.
  }
}

/**
 * `ctx.effect` that degrades instead of throwing. Use for ownership-only
 * effects whose registration is allowed to fail in a boot window (the
 * resource is either per-mount garbage or released by {@link safeAttach}).
 *
 * @returns whether the effect was registered with the fiber.
 */
export function safeEffect(ctx: Context, label: string, execute: () => unknown): boolean {
  try {
    // The cast widens the structural effect result (a disposer or nothing —
    // cordis's runtime accepts a nullable body via `isNullable`) to cordis's
    // `() => SyncEffect` overload shape; runtime behavior is identical.
    ctx.effect(execute as Parameters<Context['effect']>[0], label)
    return true
  } catch (error) {
    warn(ctx, `${label} skipped (context not ready)`, error)
    return false
  }
}

/**
 * Attach a resource NOW and hand its disposer to the fiber lifecycle.
 *
 * The attach step runs unconditionally (plain code, no cordis involvement —
 * it cannot hit an inactive fiber). The returned disposer is registered as an
 * effect; if THAT fails (unload/restart window), the disposer runs
 * IMMEDIATELY: an unload we cannot join must not leak the resource, and a
 * restart re-runs apply, which re-attaches everything fresh. This is what
 * keeps `apply` exception-free where the old code called `ctx.effect` inline.
 *
 * @returns whether the disposer is now owned by the fiber.
 */
export function safeAttach(ctx: Context, label: string, attach: () => () => void): boolean {
  let dispose: (() => void) | undefined
  try {
    dispose = attach()
  } catch (error) {
    warn(ctx, `${label} not attached (attach failed)`, error)
    return false
  }
  if (safeEffect(ctx, label, () => dispose)) return true
  try {
    dispose?.()
  } catch (releaseError) {
    warn(ctx, `${label} fallback release failed`, releaseError)
  }
  return false
}

/**
 * `ctx.inject([...], cb)` that degrades instead of throwing. Creating the
 * inject child registers an effect on the parent fiber, so the call itself
 * throws in an unload/restart window; the next apply run re-creates it.
 *
 * @returns whether the inject child was created.
 */
export function safeInject(
  ctx: Context,
  services: readonly string[],
  callback: (scope: Context) => void,
  label: string,
): boolean {
  try {
    ctx.inject([...services] as never, callback as never)
    return true
  } catch (error) {
    warn(ctx, `${label} not armed (context not ready)`, error)
    return false
  }
}

/**
 * Register one webServer route (or upgrade route) at the best moment
 * available — the boot-correct form, aligned with the healthy bundles
 * plugins:
 *
 * 1. NOW, when the service is resolvable from this context (hot insert,
 *    tests, and a boot whose static inject already resolved webServer — the
 *    common path). The registration runs inside `ctx.effect`, so the route
 *    stays owned by the fiber and unregisters with it.
 * 2. else via `ctx.inject(['webServer'], …)` — the route lands the moment the
 *    service activates. The callback reads the service from the inject SCOPE
 *    (closure `webServer`), never `ctx.webServer`, so a context where the
 *    accessor still throws cannot break it.
 *
 * Both steps tolerate the inactive-fiber window: nothing here throws, so a
 * restart converging into its next apply run re-attempts everything.
 *
 * @returns whether the route landed synchronously.
 */
export function serviceReadyRegister(
  ctx: Context,
  attempt: (webServer: SidebarWebServer) => (() => void) | void,
  label: string,
): boolean {
  // 1. Direct: the service is already resolvable (or the attempt itself
  //    fails for a real reason, e.g. a duplicate route — both degrade the
  //    same way, with the error in the log).
  try {
    const webServer: SidebarWebServer | undefined = ctx.webServer
    if (webServer !== undefined && webServer !== null) {
      // Same narrowing cast as safeEffect (a disposer-or-nothing body).
      ctx.effect((() => attempt(webServer)) as Parameters<Context['effect']>[0], label)
      return true
    }
  } catch (error) {
    warn(ctx, `${label} deferred to webServer activation`, error)
  }
  // 2. Deferred: register when the webServer service activates. The mutex is
  //    structural — this branch only runs when step 1 did NOT land, so the
  //    two forms can never double-register within one apply run.
  safeInject(
    ctx,
    ['webServer'],
    (scope) => {
      const webServer = (scope as { webServer?: SidebarWebServer } | undefined)?.webServer
      if (webServer === undefined || webServer === null) return
      try {
        ctx.effect((() => attempt(webServer)) as Parameters<Context['effect']>[0], label)
      } catch (error) {
        warn(ctx, `${label} lost (context not ready at webServer activation)`, error)
      }
    },
    label,
  )
  return false
}

/**
 * A context face whose string-event `on` degrades to a no-op disposer when
 * the fiber cannot take listeners (inactive window). Hub constructors
 * (`createAssistantLiveBuffer`, `createPromptHistoryLive`,
 * `createSidechatPushHub`, `createSessionPushHub`) subscribe through it, so a
 * boot-window apply run completes listener-less instead of parking the fiber;
 * the converged restart re-subscribes. Everything else delegates to the real
 * context.
 */
export function withTolerantEvents(ctx: Context): Context {
  const tolerant = Object.create(ctx) as Context
  // 不能写成 `tolerant.on = …`：Cordis 的 `ctx.on` 是访问器，赋值会被转发到共享的
  // events 服务实例（`Reflect.set(service, 'on', …)`），把整个进程的 `events.on`
  // 换成一个「再去调 ctx.on」的包装器；包装器自递归后被 catch 吞掉并返回空
  // disposer —— 此后任何 `ctx.on(...)` 都不再真正注册。会话实时流
  // `session/follow` 正是在启动后注册，会因此只剩 snapshot、没有 event /
  // assistant-stream 帧（表现为思考过程/回复不流式，切会话才看到成品）。
  // 用 defineProperty 在 tolerant 自身上定义数据属性，不触发访问器。
  Object.defineProperty(tolerant, 'on', {
    configurable: true,
    writable: true,
    value: ((name: string, listener: (...args: unknown[]) => void, options?: unknown) => {
      try {
        return (ctx.on as (n: string, l: (...args: unknown[]) => void, o?: unknown) => () => void)(name, listener, options)
      } catch (error) {
        warn(ctx, `listener for ${String(name)} skipped (context not ready)`, error)
        return () => {}
      }
    }) as Context['on'],
  })
  return tolerant
}
