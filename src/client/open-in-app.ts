/**
 * The client half of "open with an application" — a thin adapter over DSH's
 * OWN open-in-app capability, replacing the plugin's former home-grown
 * vocabulary (URL templates, SSH hosts, custom editors, a spawn route).
 *
 * Two host facilities back this, and the adapter simply picks the right one:
 *
 * - The Host Remote, in the spelling of the running DSH line. The verified
 *   desktop handoffs moved namespaces in 0.3.0-rc.1, and the adapter keeps
 *   BOTH generations alive (this build supports 0.2.2-rc.5 AND 0.3.0-rc.1):
 *   - DSH 0.3.0-rc.1 exposes them under `ctx.get('remote.desktopFiles')` —
 *     `canOpen()` reports whether this deployment can hand a path to a
 *     native desktop, `applications({path})` lists the OS handlers REGISTERED
 *     for one file, and `open({path, action?, application?})` opens a path or
 *     reveals it in the file manager.
 *   - DSH 0.2.2-rc.5 shipped the same three operations under
 *     `ctx.get('remote.session')` as `canOpenWorkspacePath()` /
 *     `workspacePathApplications({path})` / `openWorkspacePath({path,
 *     action?, application?})` (the 0.3 `remote.session` service still
 *     exists but no longer carries them, so the shape probe tells the two
 *     generations apart).
 *   `remoteOf()` below resolves whichever namespace the running host
 *   provides and funnels it into one internal dispatch, so the gestures stay
 *   generation-blind. The host validates the path and the application id
 *   before spawning anything.
 * - The host's webServer routes: `GET /open-in-app/apps` is the probed
 *   application CATALOG (menu order) and `POST /open-in-app/open` launches
 *   one catalog app on a DIRECTORY — the "open this workspace in VS Code"
 *   gesture. Catalog ids are not file-handler ids, so `open()` tries the
 *   Remote first and falls back to the catalog route.
 *
 * Everything degrades to "no control" when the host says the desktop is
 * unavailable (or provides neither Remote namespace): the caller hides the
 * section instead of offering dead rows.
 */
import { hostT } from './locales.ts'

/** The host route paths (see `@deepseek-ai/dsh-host-open-in-app/shared`). */
const APPS_PATH = '/open-in-app/apps'
const ICON_PATH = '/open-in-app/icon'
const OPEN_PATH = '/open-in-app/open'

/** One application that can open the path. */
export interface OpenInAppEntry {
  /** Host-side id: an OS handler id for files, a catalog id for directories. */
  id: string
  /** Display name (the OS reports handlers; the catalog id is localized). */
  name: string
  /** PNG/SVG data URL for a handler, an icon route for a catalog app, else null. */
  icon: string | null
  /** Whether the OS reports it as the default handler (files only). */
  isDefault: boolean
}

/** The adapter the pages consume. */
export interface OpenInApp {
  /** Whether the host can open paths on a desktop; null until probed. */
  available(): boolean | null
  /** Probe availability once (shared across callers). */
  probe(): Promise<boolean>
  /** The installed-application catalog, in host menu order (directories). */
  directoryApps(): Promise<readonly OpenInAppEntry[]>
  /** The OS handlers registered for one file, or null when the query failed. */
  fileApps(path: string): Promise<readonly OpenInAppEntry[] | null>
  /** Open a path with its default handler, or with one explicit application. */
  open(path: string, application?: string): Promise<boolean>
  /** Reveal a path in the OS file manager. */
  reveal(path: string): Promise<boolean>
}

/**
 * The internal dispatch both host generations funnel into — the 0.3
 * `remote.desktopFiles` method names, which the gestures below call
 * exclusively. Each `remoteOf()` branch adapts one generation's face onto
 * this shape, so no call site branches on the DSH version.
 */
interface RemoteHandle {
  canOpen(): Promise<{ ok: boolean; value?: boolean }>
  applications(request: { path: string }): Promise<{ ok: boolean; value?: readonly RawFileApplication[] }>
  open(request: { path: string; action?: 'reveal'; application?: string }): Promise<{ ok: boolean }>
}

/** The slice of DSH 0.3.0-rc.1's `ctx.remote.desktopFiles` this module calls (structurally typed). */
interface DesktopFilesRemote {
  canOpen(): Promise<{ ok: boolean; value?: boolean }>
  applications(request: { path: string }): Promise<{ ok: boolean; value?: readonly RawFileApplication[] }>
  open(request: { path: string; action?: 'reveal'; application?: string }): Promise<{ ok: boolean }>
}

/** The slice of DSH 0.2.x's `ctx.remote.session` this module calls (structurally typed). */
interface SessionRemote {
  canOpenWorkspacePath(): Promise<{ ok: boolean; value?: boolean }>
  workspacePathApplications(request: { path: string }): Promise<{ ok: boolean; value?: readonly RawFileApplication[] }>
  openWorkspacePath(request: { path: string; action?: 'reveal'; application?: string }): Promise<{ ok: boolean }>
}

/** The host's `NativeFileApplication` shape. */
interface RawFileApplication {
  id: string
  name: string
  default: boolean
  icon: string | null
}

/** A ctx that can resolve client services (the cordis client root). */
interface CtxLike {
  get(name: string): unknown
}

/** The host's `open-in-app` locale namespace, read through the plugin's bridge. */
function appLabel(id: string): string {
  const text = hostT('open-in-app', `app.${id}`)
  if (text !== undefined) return text
  // The namespace may be absent (host older than the capability): fall back to
  // a readable form of the id itself.
  return id.charAt(0).toUpperCase() + id.slice(1)
}

/**
 * The remote namespace of the running host generation, or undefined when the
 * client assembly provides neither.
 *
 * Every Remote namespace is its OWN Cordis service (`remote.desktopFiles` on
 * 0.3.0-rc.1, `remote.session` on 0.2.x), so each is read by its FULL name:
 * a full-name `ctx.get()` resolves the service through cordis' provision
 * lookup, while a nested read (`ctx.get('remote').desktopFiles`) is validated
 * against the bundle's `inject` list and throws
 * `cannot get property "..." without inject` — an error a render path would
 * otherwise swallow into a bogus "no control" verdict even on hosts that DO
 * provide the capability. Each read is also structurally probed (typeof
 * checks) before it is trusted: 0.3 still serves a `remote.session` service,
 * just without the moved methods, and a composition that mounts the sidebar
 * without the Host Remote assembly may throw on the read outright.
 *
 * The degradation to "no control" (both generations absent) is the EXPECTED
 * plain-web shape, not an error — hence the silent, commented guards instead
 * of log spam on every render of a desktop-less deployment.
 *
 * Timing note for the one-shot resolve: createOpenInApp runs remoteOf() once
 * and caches the handle for the adapter's lifetime (the memoized `remote`
 * below). That is safe on both lines: on 0.2.2-rc.5 the bundle's `sessions`
 * inject guarantees the Host Remote assembly transitively — the session
 * namespace cannot be missing while sessions are; on 0.3's standard assembly
 * order the workspace-files plugin (which provides `remote.desktopFiles`)
 * mounts before the sidebar client does, so first render already sees it.
 */
function remoteOf(ctx: CtxLike): RemoteHandle | undefined {
  // DSH 0.3.0-rc.1 first: the desktopFiles namespace carries the moved
  // operations under their new names. A full-name ctx.get() is a direct
  // store-key lookup — when the namespace is not provided it returns
  // undefined (no throw); the structural probe below then falls through.
  try {
    const files = ctx.get('remote.desktopFiles') as DesktopFilesRemote | undefined | null
    if (
      files !== undefined && files !== null
      && typeof files.canOpen === 'function'
      && typeof files.applications === 'function'
      && typeof files.open === 'function'
    ) {
      return {
        canOpen: () => files.canOpen(),
        applications: request => files.applications(request),
        open: request => files.open(request),
      }
    }
  } catch {
    // Reached only when the read itself fails — the property-PATH spelling
    // (ctx.remote.desktopFiles) or a host assembly fault throws here, a
    // full-name store lookup does not. Either way: fall through to the
    // 0.2.x probe instead of failing the gesture.
  }
  // DSH 0.2.x fallback: same three operations under the session namespace's
  // older method names, adapted onto the 0.3-shaped dispatch. Same read
  // semantics as above — undefined (no throw) when the namespace is absent.
  try {
    const session = ctx.get('remote.session') as SessionRemote | undefined | null
    if (
      session !== undefined && session !== null
      && typeof session.canOpenWorkspacePath === 'function'
      && typeof session.workspacePathApplications === 'function'
      && typeof session.openWorkspacePath === 'function'
    ) {
      return {
        canOpen: () => session.canOpenWorkspacePath(),
        applications: request => session.workspacePathApplications(request),
        open: request => session.openWorkspacePath(request),
      }
    }
  } catch {
    // Same throw classes as the 0.3 guard above (property-path reads or an
    // assembly fault — never the plain full-name lookup). Neither generation
    // is reachable (plain web, or a composition without the Host Remote
    // assembly): the caller hides the section. Expected degradation — see
    // the doc comment above; no log on the hot path.
  }
  return undefined
}

/** Build the adapter for one client ctx. */
export function createOpenInApp(ctx: CtxLike): OpenInApp {
  const remote = remoteOf(ctx)
  /** Tri-state availability; one shared probe per page. */
  let availability: boolean | null = null
  let probing: Promise<boolean> | null = null

  const probe = async (): Promise<boolean> => {
    if (availability !== null) return availability
    if (remote === undefined) {
      availability = false
      return false
    }
    probing ??= remote.canOpen()
      .then(result => {
        availability = result.ok && result.value === true
        return availability
      })
      .catch(() => {
        availability = false
        return false
      })
      .finally(() => { probing = null })
    return probing
  }

  const directoryApps = async (): Promise<readonly OpenInAppEntry[]> => {
    if (!await probe()) return []
    try {
      const response = await fetch(APPS_PATH)
      if (!response.ok) return []
      const payload = await response.json() as { apps?: unknown }
      const ids = Array.isArray(payload.apps) ? payload.apps.filter((id): id is string => typeof id === 'string') : []
      return ids.map(id => ({
        id,
        name: appLabel(id),
        icon: `${ICON_PATH}/${encodeURIComponent(id)}`,
        isDefault: false,
      }))
    } catch {
      return []
    }
  }

  const fileApps = async (path: string): Promise<readonly OpenInAppEntry[] | null> => {
    if (remote === undefined || !await probe()) return null
    try {
      // Generation-blind: remoteOf() already adapted 0.2.x's
      // workspacePathApplications onto this call.
      const result = await remote.applications({ path })
      if (!result.ok || result.value === undefined) return null
      return result.value.map(app => ({
        id: app.id,
        name: app.name,
        icon: app.icon,
        isDefault: app.default,
      }))
    } catch {
      return null
    }
  }

  const openViaRemote = async (path: string, application: string | undefined): Promise<boolean> => {
    if (remote === undefined) return false
    try {
      // Generation-blind: remoteOf() already adapted 0.2.x's
      // openWorkspacePath onto this call.
      const result = await remote.open({
        path,
        ...(application !== undefined ? { application } : {}),
      })
      return result.ok
    } catch {
      return false
    }
  }

  const open = async (path: string, application?: string): Promise<boolean> => {
    if (await openViaRemote(path, application)) return true
    // A catalog id is not a file-handler id: the host's directory route is the
    // one that launches "VS Code on this folder".
    if (application === undefined) return false
    try {
      const response = await fetch(OPEN_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app: application, path }),
      })
      return response.ok
    } catch {
      return false
    }
  }

  const reveal = async (path: string): Promise<boolean> => {
    if (remote === undefined) return false
    try {
      // Generation-blind reveal: 0.3 `open({action:'reveal'})` /
      // 0.2.x `openWorkspacePath({action:'reveal'})` — same wire shape.
      const result = await remote.open({ path, action: 'reveal' })
      return result.ok
    } catch {
      return false
    }
  }

  return {
    available: () => availability,
    probe,
    directoryApps,
    fileApps,
    open,
    reveal,
  }
}
