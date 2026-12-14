/**
 * The client adapter over DSH's open-in-app capability: which host facility
 * each gesture uses, the availability gate, and the degradation path when the
 * deployment has no desktop or no Remote namespace.
 *
 * Since the DSH 0.3.0-rc.1 adaptation the adapter resolves TWO generations of
 * the Remote namespace by full name and dispatches them onto one internal
 * face — `remote.desktopFiles` (0.3: canOpen/applications/open) first,
 * `remote.session` (0.2.x: canOpenWorkspacePath/workspacePathApplications/
 * openWorkspacePath) as the fallback — so this spec drives every behaviour
 * over BOTH generations and pins the selection order.
 *
 * The host's own behaviour is NOT re-tested here — only the adapter's
 * routing (Remote vs catalog route), its caching, and its fail-closed
 * answers.
 */
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createOpenInApp, type OpenInAppEntry } from '../src/client/open-in-app.ts'

/** Which generation(s) the fake ctx serves. */
type Generation = 'desktopFiles' | 'session' | 'both'
  // `stale-session`: a 0.3 host's `remote.session` service — still provided,
  // but the moved methods are gone, and no desktopFiles namespace exists.
  | 'stale-session'

interface RemoteCalls {
  canOpen: number
  applications: { path: string }[]
  open: { path: string; action?: 'reveal'; application?: string }[]
}

interface FakeOptions {
  canOpen?: boolean
  apps?: readonly { id: string; name: string; default: boolean; icon: string | null }[]
  openResult?: boolean
  revealResult?: boolean
  /** Which generation namespace(s) ctx.get() answers (default: 0.2.x session). */
  generation?: Generation | 'stale-session'
  noRemote?: boolean
}

/**
 * A fake ctx answering `remote.desktopFiles` / `remote.session` by FULL NAME
 * (the reads the adapter really makes — a nested `ctx.get('remote').session`
 * shape would bypass the code under test), recording every call either
 * generation made.
 */
function fakeCtx(options: FakeOptions = {}): { ctx: { get(name: string): unknown }; calls: RemoteCalls } {
  const calls: RemoteCalls = { canOpen: 0, applications: [], open: [] }
  const generation = options.generation ?? 'session'
  const desktopFiles = {
    canOpen: async () => {
      calls.canOpen += 1
      return { ok: true, value: options.canOpen ?? true }
    },
    applications: async (request: { path: string }) => {
      calls.applications.push(request)
      if (options.apps === undefined) return { ok: false }
      return { ok: true, value: options.apps }
    },
    open: async (request: { path: string; action?: 'reveal'; application?: string }) => {
      calls.open.push(request)
      if (request.action === 'reveal') return { ok: options.revealResult ?? true }
      return { ok: options.openResult ?? true }
    },
  }
  // The 0.2.x face: same wire results, generation method names.
  const session = {
    canOpenWorkspacePath: desktopFiles.canOpen,
    workspacePathApplications: desktopFiles.applications,
    openWorkspacePath: desktopFiles.open,
  }
  // A 0.3 host keeps the session namespace SERVICE but the moved methods are
  // deleted — the structural probe must reject it.
  const staleSession = {}
  const table: Record<string, unknown> = {}
  if (options.noRemote !== true && (generation === 'desktopFiles' || generation === 'both')) table['remote.desktopFiles'] = desktopFiles
  if (options.noRemote !== true && (generation === 'session' || generation === 'both')) table['remote.session'] = session
  if (options.noRemote !== true && generation === 'stale-session') table['remote.session'] = staleSession
  return { ctx: { get: (name: string) => table[name] }, calls }
}

/** Install a fetch stub answering the host's catalog/launch routes. */
function stubFetch(options: { apps?: readonly string[]; appsStatus?: number; openStatus?: number } = {}) {
  const calls: { url: string; body?: unknown }[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) })
    if (String(url).includes('/open-in-app/apps')) {
      const status = options.appsStatus ?? 200
      return new Response(JSON.stringify({ apps: options.apps ?? [] }), { status })
    }
    return new Response('{}', { status: options.openStatus ?? 200 })
  })
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
})

/** The adapter built over a ctx that cannot reach the Remote at all. */
function withoutRemote() {
  return createOpenInApp({ get: () => undefined })
}

describe('createOpenInApp (DSH 0.2.x, remote.session)', () => {
  it('probes availability once and shares the answer', async () => {
    const { ctx, calls } = fakeCtx({ generation: 'session', canOpen: true })
    const adapter = createOpenInApp(ctx)
    expect(await adapter.probe()).toBe(true)
    expect(await adapter.probe()).toBe(true)
    expect(adapter.available()).toBe(true)
    expect(calls.canOpen).toBe(1)
  })

  it('maps the OS handlers of one file, default included', async () => {
    const { ctx, calls } = fakeCtx({
      generation: 'session',
      apps: [{ id: '/Applications/VSCode.app', name: 'Visual Studio Code', default: true, icon: 'data:image/png;base64,AA' }],
    })
    const adapter = createOpenInApp(ctx)
    const apps = await adapter.fileApps('/tmp/a.ts')
    expect(apps).toEqual([{ id: '/Applications/VSCode.app', name: 'Visual Studio Code', icon: 'data:image/png;base64,AA', isDefault: true }])
    expect(calls.applications).toEqual([{ path: '/tmp/a.ts' }])
  })

  it('answers null for a failed handler query, never an empty list', async () => {
    const { ctx } = fakeCtx({ generation: 'session', apps: undefined })
    expect(await createOpenInApp(ctx).fileApps('/tmp/a.ts')).toBeNull()
  })

  it('opens a path through the Remote, default or explicit application', async () => {
    const { ctx, calls } = fakeCtx({ generation: 'session' })
    const adapter = createOpenInApp(ctx)
    expect(await adapter.open('/tmp/a.ts')).toBe(true)
    expect(await adapter.open('/tmp/a.ts', '/Applications/VSCode.app')).toBe(true)
    expect(calls.open).toEqual([
      { path: '/tmp/a.ts' },
      { path: '/tmp/a.ts', application: '/Applications/VSCode.app' },
    ])
  })

  it('falls back to the host catalog route when a catalog id is not a file handler', async () => {
    const fetchCalls = stubFetch()
    // The Remote refuses the catalog id (it is not registered for this path).
    const { ctx, calls } = fakeCtx({ generation: 'session', openResult: false })
    const adapter = createOpenInApp(ctx)
    expect(await adapter.open('/tmp/ws', 'vscode')).toBe(true)
    expect(calls.open).toEqual([{ path: '/tmp/ws', application: 'vscode' }])
    expect(fetchCalls).toEqual([{ url: '/open-in-app/open', body: { app: 'vscode', path: '/tmp/ws' } }])
  })

  it('reports a launch failure instead of pretending success', async () => {
    stubFetch({ openStatus: 400 })
    const { ctx } = fakeCtx({ generation: 'session', openResult: false })
    expect(await createOpenInApp(ctx).open('/tmp/ws', 'vscode')).toBe(false)
  })

  it('reveals through the Remote action', async () => {
    const { ctx, calls } = fakeCtx({ generation: 'session' })
    expect(await createOpenInApp(ctx).reveal('/tmp/a.ts')).toBe(true)
    expect(calls.open).toEqual([{ path: '/tmp/a.ts', action: 'reveal' }])
  })

  it('lists the directory catalog from the host route, with icon URLs', async () => {
    const fetchCalls = stubFetch({ apps: ['vscode', 'finder'] })
    const { ctx } = fakeCtx({ generation: 'session' })
    const apps: readonly OpenInAppEntry[] = await createOpenInApp(ctx).directoryApps()
    expect(apps.map(app => app.id)).toEqual(['vscode', 'finder'])
    expect(apps[0]?.icon).toBe('/open-in-app/icon/vscode')
    // Without the host locale namespace the label falls back to the id itself.
    expect(apps[0]?.name).toBe('Vscode')
    expect(fetchCalls[0]?.url).toBe('/open-in-app/apps')
  })

  it('answers an empty catalog when the host route fails or the desktop is gone', async () => {
    stubFetch({ appsStatus: 500 })
    const { ctx } = fakeCtx({ generation: 'session' })
    expect(await createOpenInApp(ctx).directoryApps()).toEqual([])
    const offline = fakeCtx({ generation: 'session', canOpen: false })
    expect(await createOpenInApp(offline.ctx).directoryApps()).toEqual([])
  })
})

describe('createOpenInApp (DSH 0.3.0-rc.1, remote.desktopFiles)', () => {
  it('drives every gesture through the desktopFiles methods (canOpen/applications/open)', async () => {
    const { ctx, calls } = fakeCtx({ generation: 'desktopFiles', canOpen: true })
    const adapter = createOpenInApp(ctx)
    expect(await adapter.probe()).toBe(true)
    // No handler catalog stubbed: the query fails closed, answering null.
    expect(await adapter.fileApps('/tmp/a.ts')).toBeNull()
    expect(await adapter.open('/tmp/a.ts', 'vscode')).toBe(true)
    expect(await adapter.reveal('/tmp/a.ts')).toBe(true)
    expect(calls.canOpen).toBe(1)
    expect(calls.applications).toEqual([{ path: '/tmp/a.ts' }])
    expect(calls.open).toEqual([
      { path: '/tmp/a.ts', application: 'vscode' },
      { path: '/tmp/a.ts', action: 'reveal' },
    ])
  })

  it('prefers desktopFiles when both generations answer (a 0.3 host keeps the session service)', async () => {
    const { ctx, calls } = fakeCtx({ generation: 'both', canOpen: true })
    const adapter = createOpenInApp(ctx)
    expect(await adapter.probe()).toBe(true)
    // One probe — the 0.2.x fallback is never consulted after 0.3 resolved.
    expect(await adapter.open('/tmp/a.ts')).toBe(true)
    expect(calls.canOpen).toBe(1)
    expect(calls.open).toEqual([{ path: '/tmp/a.ts' }])
  })

  it('treats a 0.3 stale session namespace (methods moved away) as no control', async () => {
    const { ctx, calls } = fakeCtx({ generation: 'stale-session' })
    const adapter = createOpenInApp(ctx)
    expect(await adapter.probe()).toBe(false)
    expect(adapter.available()).toBe(false)
    expect(await adapter.fileApps('/tmp/a.ts')).toBeNull()
    expect(await adapter.open('/tmp/a.ts')).toBe(false)
    expect(await adapter.reveal('/tmp/a.ts')).toBe(false)
    expect(calls.canOpen).toBe(0)
  })
})

describe('createOpenInApp (no Remote namespace)', () => {
  it('reports unavailable and degrades every gesture when the Remote is absent', async () => {
    const adapter = withoutRemote()
    expect(adapter.available()).toBeNull()
    expect(await adapter.probe()).toBe(false)
    expect(adapter.available()).toBe(false)
    expect(await adapter.fileApps('/tmp/a.ts')).toBeNull()
    expect(await adapter.open('/tmp/a.ts')).toBe(false)
    expect(await adapter.reveal('/tmp/a.ts')).toBe(false)
  })
})

describe('createOpenInApp (host inject guard)', () => {
  it('treats a ctx that THROWS on service access as unavailable instead of crashing the caller', async () => {
    // Cordis raises `cannot get property "remote.desktopFiles" without inject`
    // when the assembly forgets the entry; a render path must survive BOTH
    // full-name reads throwing (0.3 read first, 0.2.x fallback second).
    const adapter = createOpenInApp({
      get: (name: string) => {
        throw new Error(`cannot get property "${name}" without inject`)
      },
    })
    expect(await adapter.probe()).toBe(false)
    expect(await adapter.fileApps('/tmp/a.ts')).toBeNull()
    expect(await adapter.open('/tmp/a.ts')).toBe(false)
    expect(await adapter.reveal('/tmp/a.ts')).toBe(false)
  })
})
