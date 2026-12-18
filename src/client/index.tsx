/**
 * Client half of dsh-better-sidebar: resolves the user's "Side card"
 * preferences through the plugin's own fenced settings route, mounts the
 * right sidebar portal (inside an error boundary so a rendering failure
 * shows an error strip instead of a blank panel), and renders the Side card
 * settings page INSIDE the hero start page (the「设置」pill in the quick-entry
 * row; the DSH Settings shell carries no section of ours any more). Requires
 * the runtime's slots and sessions services; the bundle itself is a
 * module-table consumer only (react + ui-primitives, all provided or
 * inlined — the editor and mermaid libraries arrive as lazy chunks).
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Context } from '../context-types.ts'
import { createSidebarStore } from './state.ts'
import { createBetterSidebarService, matchUrlTarget } from './service.ts'
import { revalidateChunksOnReactivate, setChunkModuleSystem } from './chunk-loader.ts'
import { registerBuiltins } from './builtins/index.ts'
import { Sidebar } from './Sidebar.tsx'
import { RenderBoundary } from './RenderBoundary.tsx'
import { createNativeTabRecords } from './native/tab-adapter.tsx'
import { registerNativeSurface } from './native/index.ts'
import { registerStripCompression } from './native/strip-compression.ts'
import { registerStripAddButton } from './native/strip-add-button.ts'
import { registerStripWheel } from './native/strip-wheel.ts'
import { registerGuideBlocks } from './native/guide-blocks.tsx'
import { registerBottomToggle } from './sidebar/bottom-toggle.tsx'
import { registerStartLinks } from './sidebar/start-links.tsx'
import { registerSshWorkspaceSupport } from './ssh-workspace/index.ts'
import { createNativeSurface } from './native/surface.ts'
import { isTargetAvailable, openInterceptedLink, registerLinkInterception, shouldTakeOverLink } from './link-intercept.ts'
import { registerImeGuard } from './ime-guard.ts'
import { loadBootDecision } from './prefs.ts'
import { createHighfreqWriter } from './highfreq-api.ts'
import { createRightbarWidthSync } from './sidebar/rightbar-width.ts'
import { registerTransferToast } from './TransferToast.tsx'
import { attachFeedRelease } from './feed-release.ts'
import { registerWorkspaceLinkMenu } from './workspace-link-menu.ts'
import { registerWorkspaceFocus } from './workspace-focus-dom.ts'
import { api } from './api.ts'
import { safeCall, safeEffect, safeProvide } from './boot-context.ts'
import { clientPerf, observeLongTasks } from './perf-probe.ts'
import { LOCALE_NS, attachLocale, attachBetterLocale, zh, en } from './locales.ts'
import { loadChunk } from './chunk-loader.ts'
import css from './sidebar.module.css'
import './layout.css'

/** Services required before mounting (provided by the client runtime; the
 *  locale service backs the sidebar's copy — see locales.ts). `modules`
 *  (rc.8+) is the client module system the chunk loader resolves its
 *  externals through; `connection` (0.1.2-alpha.2+) is the Remote transport's
 *  recovery lifecycle the side chat's disconnect banner reads — Cordis guards
 *  service access without inject.
 *
 *  `remote` (0.1.7) is the Host Remote transport the "open in app" adapter
 *  reaches through. The adapter resolves the generation namespace BY FULL
 *  NAME (`ctx.get('remote.desktopFiles')` on DSH 0.3.0-rc.1 /
 *  `ctx.get('remote.session')` on 0.2.x — see open-in-app.ts), so this entry
 *  alone is declared: each namespace is its own Cordis service and a
 *  full-name read resolves it through the provision lookup, while declaring
 *  the nested generation name here would gate the whole panel on one
 *  OPTIONAL capability existing on every host line. */
export const inject = ['slots', 'sessions', 'locale', 'modules', 'connection', 'remote']

/**
 * Error boundary over the sidebar tree (root scope): a render error in the
 * sidebar SHELL itself must never blank the page silently — the shared
 * RenderBoundary shows a dismissible error strip and logs the stack. The
 * per-tab scope (Sidebar.tsx) catches viewer/editor crashes first; this root
 * boundary stays as the last resort for Workbench/shell errors.
 */
/**
 * Client plugin body.
 * @param ctx - the client cordis context (slots, sessions).
 */
export function apply(ctx: Context): void {
  // Performance probe (read-only diagnostics): the long-task observer is the
  // only place the client probe needs wiring — every other record comes from
  // the module that owns the operation. Unavailable API → a silent no-op.
  observeLongTasks()
  clientPerf.mark('client.apply')
  // A failure anywhere in the client lifecycle must never take the app down
  // silently: log with the plugin prefix and pin a visible diagnostic strip
  // to the page so a blank panel is never the only symptom. This strip is
  // the last-resort reporter (no CSS module is reachable from here), so its
  // colors go through skin token chains with the previous hexes as the
  // chain tails — worst case (no skin tokens on the page) it renders
  // byte-identical to the old hardcoded bar, and any `--dsw-alias-*` skin
  // re-themes it (guide §12: no hardcoded colors).
  // One strip per phase: while a strip for this phase is still on screen, a
  // repeat report (the `ctx.inject` retry pulse re-firing the same failing
  // registration) rewrites its text instead of stacking another strip.
  // Defined FIRST: every boot-safe registration below reports through it.
  const failureBars = new Map<string, HTMLDivElement>()
  const fail = (phase: string, error: unknown): void => {
    console.error(`[dsh-better-sidebar] ${phase} error:`, error)
    try {
      const known = failureBars.get(phase)
      const bar = known !== undefined && known.isConnected ? known : document.createElement('div')
      bar.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:2147483000;max-width:70vw;padding:8px 12px;'
        + 'font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;'
        + 'color:var(--dsw-alias-state-error-primary,#f2a1a1);'
        + 'background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-base,#1b1b22));'
        + 'border:1px solid var(--dsw-alias-state-error-primary,#f2a1a1);border-radius:8px;white-space:pre-wrap'
      bar.textContent = `[dsh-better-sidebar] ${phase} error: ${error instanceof Error ? error.message : String(error)}`
      if (bar !== known) {
        document.body.appendChild(bar)
        failureBars.set(phase, bar)
      }
    } catch {
      // Nothing left to report with.
    }
  }
  // BOOT-SAFE APPLY CONTRACT (the client twin of the server's 3663344 fix):
  // cordis parks a fiber whose apply threw (epoch = INACTIVE, the reload is
  // never requeued), and effects registered BEFORE the throwing statement
  // stay mounted — the exact "start page blocks live, sidebar never mounts"
  // split the restart-window race produced. So EVERY registration below goes
  // through the boot-context primitives (boot-context.ts): a failure degrades
  // THAT feature through `fail` and the activation completes, letting a
  // converged restart re-attempt everything.
  // The sidebar follows the DSH i18n system: attach the locale service so
  // the module-level t()/isZh() resolve the Host-backed language preference
  // (and switch live — the Sidebar root subscribes to it), and register the
  // plugin's dictionaries into the shared locale registry. The disposers
  // run on fiber disposal, so re-activation (HMR) re-registers cleanly.
  safeCall('locale attach', () => attachLocale(ctx.locale), fail, () => {})
  safeEffect(ctx, 'dsh-better-sidebar: dictionaries', () => {
    const offZh = ctx.locale.register(LOCALE_NS, 'zh', zh)
    const offEn = ctx.locale.register(LOCALE_NS, 'en', en)
    return () => { offZh(); offEn() }
  }, fail)

  // Opt-in third-language support through @huanlin/dsh-plugin-better-locale.
  // When that plugin is installed, it publishes `ctx.betterLocale` (the
  // override store) and patches LocaleRuntime.prototype.lookup to consult
  // it. We mirror the same override awareness into the sidebar's own `t()`:
  // attachBetterLocale() makes t() consult the store's getOverride first,
  // so the sidebar's chrome (which bypasses ctx.locale and calls t()
  // directly) also switches to the override language. We also register
  // the ja dict with the better-locale store so external callers of
  // ctx.locale.lookup('betterSidebar', key) get the override text too.
  //
  // Activation-order-safe: ctx.get('betterLocale') is a non-reactive read
  // (cordis only re-evaluates declared `inject` deps). If better-locale
  // activates after better-sidebar, the initial read returns undefined.
  // We subscribe to the locale revision — better-locale bumps it on
  // activation (when a persisted override exists) and on every override
  // switch — and re-check ctx.get on each bump, attaching + registering
  // the ja dict once the store becomes available.
  safeEffect(ctx, 'dsh-better-sidebar: better-locale lazy integration', () => {
    let dispose: (() => void) | undefined
    // Guards the async chunk registration below: a sync() re-run (or fiber
    // disposal) that lands while the chunk is still in flight must render
    // that registration moot.
    let generation = 0
    const sync = (): void => {
      generation += 1
      dispose?.()
      dispose = undefined
      const store = ctx.get('betterLocale') as
        | {
            readonly active: string | undefined
            getOverride(dshActive: string, ns: string, key: string): string | undefined
            isOverrideActive(dshActive: string): boolean
            register(ns: string, dicts: Record<string, Record<string, string>>): () => void
            subscribe(listener: () => void): () => void
          }
        | undefined
      attachBetterLocale(store)
      if (store !== undefined) {
        // The 19 override dictionaries ride the lazy `locale` chunk: until
        // it lands, the store has no betterSidebar entries and t() keeps
        // the zh/en chain; the store's own revision bump on register
        // re-renders the chrome once the dicts arrive.
        const myGeneration = generation
        void loadChunk('locale')
          .then(mod => {
            if (myGeneration !== generation) return
            dispose = store.register(LOCALE_NS, mod.localeDicts as Record<string, Record<string, string>>)
          })
          .catch(() => { /* the dicts stay unregistered; the zh/en chain runs */ })
      }
    }
    // Initial check (picks up the store if better-locale activated first).
    sync()
    // Re-check on every locale revision bump (better-locale bumps when it
    // activates with a persisted override, and when the user switches).
    const unsubscribe = ctx.locale.subscribe(sync)
    return () => {
      generation += 1
      unsubscribe()
      dispose?.()
      attachBetterLocale(undefined)
    }
  }, fail)
  // One store instance per activation: production code creates it only here,
  // then hands it to the mounted panel and closes over it in the slot
  // registrations (the official createXXXStore() factory rule — no
  // module-level singleton).
  const sidebarStore = createSidebarStore()
  // The sidebar registry service: external plugins register tab types and
  // file previewers through `ctx.betterSidebar.registerTab/registerFileViewer`.
  // Published before the panel mounts so consumers injecting 'betterSidebar'
  // are ready by the time the sidebar renders.
  const service = createBetterSidebarService(sidebarStore)
  // Restart-window race: the PREVIOUS generation's async unload can still
  // hold the service name while this apply runs — cordis throws `service
  // "betterSidebar" has been registered at <…>` and a bare throw would park
  // the fiber with everything unregistered. safeProvide skips only the
  // publish; the stale registration dies with its own fiber and the converged
  // restart re-publishes.
  safeProvide(ctx, 'betterSidebar service publish', () => ctx.provide('betterSidebar', service), fail)
  // The native right-Sidebar surface: the plugin's content is registered as
  // DSH tab types (one per descriptor) and every open routes there, so the
  // right column belongs to the host and only the bottom workbench stays
  // plugin-owned. Both halves live for this fiber's lifetime.
  const nativeRecords = createNativeTabRecords()
  const nativeSurface = safeCall('native surface construction', () => createNativeSurface(ctx, nativeRecords), fail, () => {
    // A controller-less surface (controllerOf finds no host service on an
    // empty ctx) queues every open as pending and answers the rest with
    // "not native" — degraded, not dead.
    return createNativeSurface({} as Context, nativeRecords)
  })
  service.setSurface(nativeSurface)
  safeEffect(ctx, 'dsh-better-sidebar: native right-Sidebar registrations',
    () => registerNativeSurface({
      ctx, store: sidebarStore, service, records: nativeRecords,
      reportFailure: (phase, error) => { fail(`native ${phase}`, error) },
    }),
    fail,
  )
  // The HOST tab strip's chips compressed: dockkit's chips overflow the column
  // and its scroll-the-active-chip-into-view effect then hides the other tabs
  // whenever a right-side chip (the changes page) activates. Shrinking the
  // chips lets the row fit without scrolling; the patch is static CSS scoped
  // to the host's own data-dockkit-* attributes (see strip-compression.ts).
  safeEffect(ctx, 'dsh-better-sidebar: native strip compression',
    () => registerStripCompression(ctx),
    fail,
  )
  // The HOST strip's「+」stand-in: while the hero start page (the host's guide
  // kind) occupies a pane, the host's canAddTab keeps the + OUT of the DOM —
  // CSS cannot restore an unrendered element, so a MutationObserver injects a
  // look-alike stand-in whenever the pane holds ≥1 tab and no host +, and
  // clicks through the same host face the native button uses (see
  // strip-add-button.ts).
  safeEffect(ctx, 'dsh-better-sidebar: native strip add button stand-in',
    () => registerStripAddButton(ctx),
    fail,
  )
  // The HOST strip's plain-wheel → horizontal scroll: the tab row ships
  // `overflow-x: auto` with its scrollbar hidden, so once the adaptive-width
  // patch above lets chips take their full width an overflowing row could
  // only be scrolled by shift+wheel or a trackpad. The strip is dockkit DOM
  // with no ref to hold, so ONE delegated non-passive wheel listener on
  // document translates plain wheel deltas into scrollLeft — guarded to
  // `[data-dockkit-strip-tabs]` rows that actually overflow, modifier keys
  // untouched (see strip-wheel.ts).
  safeEffect(ctx, 'dsh-better-sidebar: native strip wheel scroll',
    () => registerStripWheel(ctx),
    fail,
  )
  // The bottom workbench's expand/collapse button in DSH's session header
  // (the header's corner seat belongs to the native sidebar's own control).
  safeEffect(ctx, 'dsh-better-sidebar: bottom-workbench toggle',
    () => registerBottomToggle(ctx, sidebarStore),
    fail,
  )
  // The hero (start page) quick-entry row + its built-in settings page: a
  // MutationObserver over the host's conversation slot phase marker portals
  // one row of capsule links into the hero root while the phase is 'hero';
  // the「设置」pill opens the IN-PAGE settings panel (the Side card section
  // itself, sharing this store). The DSH Settings shell no longer carries a
  // "Side card" section — the start page's settings page IS the surface (the
  // user asked for the shell's card to go). Observer + portal cleaned up by
  // the effect disposer.
  safeEffect(ctx, 'dsh-better-sidebar: hero start links',
    () => registerStartLinks(ctx, service, sidebarStore),
    fail,
  )
  // The HOST guide start page as grouped blocks: CSS cannot re-group the
  // host's flat entry list, so the plugin renders its OWN structure instead —
  // a MutationObserver portals one「块 → tile」component (workspace /
  // session & tasks / plugins & settings, bigger entries with breathing room)
  // to the END of every `[data-sidebar-right-guide]` root while one injected
  // rule hides the host's own entry cells (the compass hero stays). Tiles
  // enumerate the SAME registry source and filters the native registrations
  // use, so the blocks mirror the stock guide's membership in step. Only the
  // host's published data-* hooks are consumed: a host rename makes the
  // hide-rule stop matching and the stock list return — the mismatch degrades
  // harmlessly (duplicates at worst, never a broken page). Observer, portals
  // and the style tag are cleaned up by the effect disposer (see
  // guide-blocks.tsx).
  safeEffect(ctx, 'dsh-better-sidebar: host guide grouped blocks',
    () => registerGuideBlocks(ctx, service),
    fail,
  )
  // The paste-progress card (文件树黏贴): one top-right body-level portal for
  // the whole page, driven by the transfer-client store — the tree only
  // STARTS jobs (transfer-client), the card's rendering lives here so exactly
  // ONE card exists no matter how many trees are mounted.
  safeEffect(ctx, 'dsh-better-sidebar: paste transfer toast',
    () => registerTransferToast(),
    fail,
  )
  // 会话切走延时释放: after the active session changes, a timer (default 30s,
  // 0 = off, project-overridable) suspends the OLD session's push
  // subscriptions on the shared feed socket; switching back inside the
  // window cancels it, switching back after re-subscribes (seed snapshots
  // restore the data). One controller per activation, over the one store.
  safeEffect(ctx, 'dsh-better-sidebar: feed subscription release timer',
    () => attachFeedRelease(sidebarStore),
    fail,
  )
  // 工作区行「更多」菜单的「独立工作区」一级项 + 自绘子菜单：核心的工作区
  // 菜单是硬编码数组（rename/delete），没有工作区级菜单 slot，故走 DOM 注入
  // 先例——注入落点取菜单的 `_viewport`（与 ao-local 同查询）+ 注入后视口
  // 夹取；子菜单收「复制链接 / 新窗口打开 / 加入到组 / 所属组动作 / 管理
  // 独立工作区组」（组数据走侧边栏 prefs 的 pluginSettings.workspaceGroups，
  // 见 workspace-groups.ts）。核心改模板/行键时静默降级为原菜单（见
  // workspace-link-menu.ts）。
  safeEffect(ctx, 'dsh-better-sidebar: standalone workspace menu',
    () => registerWorkspaceLinkMenu(ctx, sidebarStore),
    fail,
  )
  // 单工作区/组专注模式（URL 带 ?ws=<id> 或 ?ws=g:<groupId> 时）：把左侧
  // 工作区树过滤成只剩专注范围（工作区头/会话行/展开按钮三层），树上方注入
  // 专注横幅（组 scope 显示组名与数量；清参数就地恢复）。未带参数零启动零
  // 影响（见 workspace-focus-dom.ts）。
  safeEffect(ctx, 'dsh-better-sidebar: workspace focus mode',
    () => registerWorkspaceFocus(ctx),
    fail,
  )
  // The right sidebar's open-width ratio: applies the configured width once per
  // host expansion (a hidden → tracked transition) and writes the dragged width
  // back (debounced) through the HIGH-FREQUENCY writer (src/highfreq-store.ts):
  // this is the highest-frequency write of the whole sidebar and must not touch
  // the settings seam (a settings save rewrites the profile patch and reloads
  // every plugin). Successful writes merge the fresh values into the store so
  // the settings page and the width sync stay in lockstep. Every probe failure
  // is a silent degrade (see rightbar-width.ts).
  safeEffect(ctx, 'dsh-better-sidebar: rightbar open width sync',
    () => {
      const writer = createHighfreqWriter(values => {
        sidebarStore.setPrefs({ ...sidebarStore.getPrefs(), ...values })
      })
      const sync = createRightbarWidthSync({
        ctx,
        getRatio: () => sidebarStore.getPrefs().rightbarOpenRatio,
        writeRatio: (ratio) => { void writer({ rightbarOpenRatio: ratio }) },
      })
      return () => {
        sync.dispose()
        writer.dispose()
      }
    },
    fail,
  )
  safeEffect(ctx, 'dsh-better-sidebar: native right-Sidebar surface',
    () => () => { nativeSurface.dispose(); service.setSurface(undefined) },
    fail,
  )
  // Register the plugin's own built-in tabs and viewers through the same
  // service (eating our own dogfood). The disposer unregisters them on
  // fiber disposal (HMR-safe).
  safeEffect(ctx, 'dsh-better-sidebar: register built-in tabs and viewers',
    () => registerBuiltins(ctx, service),
    fail,
  )
  // dsh-ssh-workspace（远程 SSH 工作区插件，**不一定安装**）的集成：网关
  // 探测其 status 路由（404/网络错 = 优雅降级，零痕迹），available 后才
  // 注册「远程工作区」状态页 tab（开始页胶囊由 start-links 引的组件自管
  // 显隐）。disposer 反注册 + 销毁网关（HMR 安全）。全部逻辑封装在
  // ssh-workspace/ 文件夹内（工厂 + Null-object；见 ssh-workspace/index.ts）。
  safeEffect(ctx, 'dsh-better-sidebar: ssh-workspace integration',
    () => registerSshWorkspaceSupport(ctx, service),
    fail,
  )
  try {
    // rc.8+ exposes the client module system as the `ctx.modules` service;
    // the chunk loader needs it to resolve its externals, so inject it
    // before anything can load a lazy chunk. A failed wiring degrades to
    // the chunk-bundle global fallback (chunk-loader's own lookup chain) —
    // the panel still mounts.
    safeCall('chunk module system', () => setChunkModuleSystem(ctx.modules), fail, () => {})
    // Fresh chunk state for this activation: drop per-test fixtures and
    // revalidate loaded chunk scripts against the bundle route's ETags —
    // unchanged chunks keep their resolved exports (no re-inject /
    // re-execute on HMR), changed ones are dropped for a clean re-fetch.
    safeCall('chunk revalidation', () => revalidateChunksOnReactivate(), fail, () => Promise.resolve())
    safeEffect(ctx, 'dsh-better-sidebar: sidebar mount', () => {
      let disposed = false
      let root: Root | undefined
      let host: HTMLDivElement | undefined
      let mounted = false
      let bodyObserver: MutationObserver | undefined
      let hostCheckFrame: number | null = null
      const unmount = (): void => {
        if (!mounted) return
        mounted = false
        bodyObserver?.disconnect()
        bodyObserver = undefined
        if (hostCheckFrame !== null) {
          cancelAnimationFrame(hostCheckFrame)
          hostCheckFrame = null
        }
        root?.unmount()
        root = undefined
        host?.remove()
        host = undefined
      }
      /** Re-attach the host if the page (a desktop shell wrapper, SPA
       *  navigation, …) ever removes it from <body>. Cheap: childList only,
       *  no subtree, no attribute filtering. */
      const guardAnchor = (): void => {
        if (bodyObserver !== undefined) return
        bodyObserver = new MutationObserver(() => {
          if (host !== undefined && !document.body.contains(host)) {
            document.body.appendChild(host)
          }
        })
        bodyObserver.observe(document.body, { childList: true })
      }
      /** One-shot geometry self-check: if the host page transforms
       *  <html>/<body> itself (exotic shells), a fixed panel host would
       *  track the transformed box instead of the viewport. Flip the
       *  degraded mode and pin the host to the viewport every frame until
       *  the ancestor transform is actually gone. The normal path (no
       *  page-level transform) never runs the sync loop. */
      const scheduleHostCheck = (): void => {
        hostCheckFrame ??= requestAnimationFrame(() => {
          hostCheckFrame = null
          const layer = host?.querySelector<HTMLElement>('[data-dsh-panel-host]')
          if (layer === null || layer === undefined) return
          const rect = layer.getBoundingClientRect()
          const mismatched = Math.abs(rect.left) > 8 || Math.abs(rect.top) > 8
            || Math.abs(rect.width - window.innerWidth) > 8 || Math.abs(rect.height - window.innerHeight) > 8
          if (!mismatched) {
            layer.removeAttribute('data-dsh-panel-host-degraded')
            layer.style.transform = ''
            return
          }
          layer.setAttribute('data-dsh-panel-host-degraded', '')
          console.warn('[dsh-better-sidebar] panel host geometry mismatch — a page-level transform was detected; using degraded viewport sync')
          // Track our own compensating translation so the loop judges the
          // UNCORRECTED geometry: clearing degraded mode must wait for the
          // ancestor transform to actually disappear — the frame right after
          // our correction applies would otherwise look "fixed" and the
          // offset would return immediately (CR #232 P1).
          let applied = { x: 0, y: 0 }
          const sync = (): void => {
            const r = layer.getBoundingClientRect()
            const rawLeft = r.left - applied.x
            const rawTop = r.top - applied.y
            if (Math.abs(rawLeft) <= 1 && Math.abs(rawTop) <= 1
              && Math.abs(r.width - window.innerWidth) <= 1 && Math.abs(r.height - window.innerHeight) <= 1) {
              layer.removeAttribute('data-dsh-panel-host-degraded')
              layer.style.transform = ''
              return
            }
            const next = { x: -rawLeft, y: -rawTop }
            if (next.x !== applied.x || next.y !== applied.y) {
              applied = next
              layer.style.transform = `translate(${applied.x}px, ${applied.y}px)`
            }
            hostCheckFrame = requestAnimationFrame(sync)
          }
          hostCheckFrame = requestAnimationFrame(sync)
        })
      }
      const mount = (): void => {
        if (mounted || disposed) return
        try {
          host = document.createElement('div')
          host.setAttribute('data-dsh-better-sidebar', '')
          document.body.appendChild(host)
          root = createRoot(host)
          root.render(createElement(RenderBoundary, { className: css.boundaryError }, createElement(Sidebar, { ctx, store: sidebarStore })))
          mounted = true
          guardAnchor()
          scheduleHostCheck()
        } catch (error) {
          fail('mount', error)
        }
      }
      const sync = async (): Promise<void> => {
        if (disposed) return
        // Resolve the user's side card prefs and the external-disable flag
        // from ONE settings fetch BEFORE the first session seeds, so a
        // brand-new conversation opens (or stays closed) at the chosen width
        // from first paint. A settings route failure falls back to the schema
        // defaults; the sidebar still mounts (a stalled wire gives up after
        // the timeout and mounts on the defaults — the external-disable check
        // rides the same fetch, so one round trip covers both decisions).
        const decision = await Promise.race([
          loadBootDecision(api),
          new Promise<null>(resolve => { window.setTimeout(() => resolve(null), 2000) }),
        ])
        if (disposed) return
        if (decision !== null) {
          sidebarStore.setPrefs(decision.prefs)
          // Mutual exclusion with the dsh-web-ui family right panel: while the
          // aionui-panel provider is selected, the sidebar must not mount at
          // all. Re-evaluated on every settings-document update (live switch).
          sidebarStore.setSuspended(decision.suspended)
        }
        if (decision?.suspended) unmount()
        else mount()
      }
      // setPrefs and mount() run inside sync(); a rejection there would leave
      // the sidebar unmounted with a dead toggle as its only symptom.
      void sync().catch((error) => { fail('sync', error) })
      // Live re-evaluation: the runtime broadcasts settings-document updates
      // (the aionui card saves through the same document). Best effort —
      // deployments without the 'remote' service fall back to boot-time
      // evaluation only.
      const remote = ctx.get('remote') as { $on?: (event: string, listener: () => void) => () => void } | undefined
      const offRemote = remote?.$on?.('settings/document-updated', () => { void sync().catch((error) => { fail('sync', error) }) })
      return () => {
        disposed = true
        offRemote?.()
        unmount()
      }
    }, fail)

    safeEffect(ctx, 'dsh-better-sidebar: link interception',
      () => {
        try {
          // External links are taken over ONLY when a registered tab type
          // claims the URL through `urlTarget` (and this sidebar is not
          // suspended); Ctrl/Cmd+click and non-http(s) / same-origin links
          // always bypass. Everything else is left to the host: since DSH
          // 0.1.7 the destination of a chat link is decided by the user's
          // `linkOpening` setting plus the host's own browser tab — a kind
          // the Web profile leaves disabled — so `preventDefault`ing an
          // unclaimed link would swallow it (the host's `MarkdownAnchor`
          // does not re-check `defaultPrevented`, and plugin-drawn markdown
          // — sidechat transcripts, editor previews, HTML previews, diff
          // panes — would lose the click entirely). Host-rendered chat prose
          // therefore goes back to the host's `openExternalLink`, and
          // plugin-drawn markdown to the anchor's own `window.open`.
          const urlTargetOf = (url: URL): string | undefined => {
            const prefs = sidebarStore.getPrefs()
            const enabled = service.getTabs().filter(tab => prefs.tabsEnabled[tab.id] !== false)
            return matchUrlTarget(enabled, url)?.id
          }
          return registerLinkInterception({
            takeoverEnabled: (url) => shouldTakeOverLink(url, {
              suspended: sidebarStore.getSuspended(),
              resolveTarget: urlTargetOf,
            }),
            openInSidebar: (url) => {
              openInterceptedLink(url, {
                resolveTarget: urlTargetOf,
                // Re-checked at open time: the claim above and this open are
                // separate turns, so the type may be gone (plugin unloaded,
                // switched off) by now.
                isAvailable: (type) => isTargetAvailable(
                  type,
                  service.getTabs(),
                  sidebarStore.getPrefs().tabsEnabled,
                ),
                sidebar: ctx.get('betterSidebar'),
              })
            },
            selfOrigin: window.location.origin,
          })
        } catch (error) {
          fail('interception', error)
          return () => {}
        }
      },
      fail,
    )

    // The IME guard: composition keys (candidate arrows, confirm, cancel)
    // belong to the input method, never to page JS. Inlined third-party UI
    // (formerly Univer's office controls, #562 regression) has shipped
    // unguarded keydown handlers that hijack ArrowUp/ArrowDown and break
    // Chinese input; the document-capture guard neutralizes the whole class
    // before React or any native listener sees the event. Registered as
    // early as possible so no other capture-phase listener can win the
    // ordering race.
    safeEffect(ctx, 'dsh-better-sidebar: IME composition guard',
      () => {
        try {
          return registerImeGuard()
        } catch (error) {
          fail('ime guard', error)
          return () => {}
        }
      },
      fail,
    )
  } catch (error) {
    fail('load', error)
  }
}
