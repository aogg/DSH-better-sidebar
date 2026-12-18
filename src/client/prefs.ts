/**
 * Client-side read of the user-facing "Side card" preferences. The host owns
 * the namespace through the settings seam (in-process); the DSH settings RPC
 * domain only serves allowlisted namespaces to configuration clients, so the
 * client reads and writes THIS namespace through the plugin's own fenced
 * /sidebar routes instead (api.settingsGet/settingsUpdate). Any failure
 * (route rejected, namespace absent, a field of the wrong type, a value out
 * of the contract range) falls back to the schema defaults — the side card
 * must keep working exactly as composed when the settings surface is missing.
 */
import type { api } from './api.ts'
import {
  EXPLORER_EXCLUDE_DEFAULTS,
  SIDEBAR_PREFS_DEFAULTS,
  clampRightbarRatio,
  type SidebarPrefs,
} from '../prefs-shared.ts'
import { highfreqGet, overlayHighfreqValues } from './highfreq-api.ts'

export {
  EXPLORER_EXCLUDE_DEFAULTS,
  SIDEBAR_PREFS_DEFAULTS,
}
export type { SidebarPrefs }

/** The settings wire face the preferences need (a subset of the plugin api). */
export type SidebarSettingsClient = Pick<typeof api, 'settingsGet' | 'settingsUpdate'>

/** Validate one raw resolved value into {@link SidebarPrefs}. Used for the
 * settings.get payload AND the settings.update response (both carry the
 * layered resolved value); any malformed field falls back to its default.
 * @param value - the raw resolved section from the settings wire.
 * @returns validated prefs (always well-formed).
 */
export function parsePrefs(value: unknown): SidebarPrefs {
  if (value === null || typeof value !== 'object') return { ...SIDEBAR_PREFS_DEFAULTS }
  const record = value as Record<string, unknown>
  // The result is built from DECLARED fields only, so a key this release no
  // longer has — the retired title-bar compatibility set (`titleBarScheme` /
  // `titleBarPresetId` / `titleBarCompat` / `titleBarStripPx`), a legacy
  // `workspaceFence` — is dropped here instead of reaching the UI. The host
  // schema passes unknown keys through untouched (config.ts); this is the
  // typed face that makes them inert.
  return {
    autoOpenSubagent: typeof record.autoOpenSubagent === 'boolean'
      ? record.autoOpenSubagent
      : SIDEBAR_PREFS_DEFAULTS.autoOpenSubagent,
    autoOpenJobs: typeof record.autoOpenJobs === 'boolean'
      ? record.autoOpenJobs
      : SIDEBAR_PREFS_DEFAULTS.autoOpenJobs,
    tasksViewMode: record.tasksViewMode === 'tree' || record.tasksViewMode === 'graph'
      ? record.tasksViewMode
      : SIDEBAR_PREFS_DEFAULTS.tasksViewMode,
    mobileNoAutoOpen: typeof record.mobileNoAutoOpen === 'boolean'
      ? record.mobileNoAutoOpen
      : SIDEBAR_PREFS_DEFAULTS.mobileNoAutoOpen,
    mobileDefaultTree: typeof record.mobileDefaultTree === 'boolean'
      ? record.mobileDefaultTree
      : SIDEBAR_PREFS_DEFAULTS.mobileDefaultTree,
    agentOpenTools: typeof record.agentOpenTools === 'boolean'
      ? record.agentOpenTools
      : SIDEBAR_PREFS_DEFAULTS.agentOpenTools,
    editorExplorer: typeof record.editorExplorer === 'boolean'
      ? record.editorExplorer
      : SIDEBAR_PREFS_DEFAULTS.editorExplorer,
    editorGitGutter: typeof record.editorGitGutter === 'boolean'
      ? record.editorGitGutter
      : SIDEBAR_PREFS_DEFAULTS.editorGitGutter,
    editorMinimap: typeof record.editorMinimap === 'boolean'
      ? record.editorMinimap
      : SIDEBAR_PREFS_DEFAULTS.editorMinimap,
    explorerGitBadges: typeof record.explorerGitBadges === 'boolean'
      ? record.explorerGitBadges
      : SIDEBAR_PREFS_DEFAULTS.explorerGitBadges,
    explorerExclude: stringArrayOf(record.explorerExclude),
    customCss: typeof record.customCss === 'string'
      ? record.customCss
      : SIDEBAR_PREFS_DEFAULTS.customCss,
    historyStoragePath: typeof record.historyStoragePath === 'string'
      ? record.historyStoragePath
      : SIDEBAR_PREFS_DEFAULTS.historyStoragePath,
    htmlViewerNoSandbox: typeof record.htmlViewerNoSandbox === 'boolean'
      ? record.htmlViewerNoSandbox
      : SIDEBAR_PREFS_DEFAULTS.htmlViewerNoSandbox,
    htmlViewerDefaultUnsafe: typeof record.htmlViewerDefaultUnsafe === 'boolean'
      ? record.htmlViewerDefaultUnsafe
      : SIDEBAR_PREFS_DEFAULTS.htmlViewerDefaultUnsafe,
    tocPinned: typeof record.tocPinned === 'boolean'
      ? record.tocPinned
      : SIDEBAR_PREFS_DEFAULTS.tocPinned,
    rightbarOpenOnNewSession: typeof record.rightbarOpenOnNewSession === 'boolean'
      ? record.rightbarOpenOnNewSession
      : SIDEBAR_PREFS_DEFAULTS.rightbarOpenOnNewSession,
    rightbarOpenRatio: clampRightbarRatio(
      typeof record.rightbarOpenRatio === 'number' ? record.rightbarOpenRatio : Number.NaN,
    ),
    tabsEnabled: booleanMapOf(record.tabsEnabled),
    viewersEnabled: booleanMapOf(record.viewersEnabled),
    pluginSettings: pluginSettingsMapOf(record.pluginSettings),
  }
}

/**
 * Validate the plugin-owned settings map (v0.12.0+): `{ descriptorId: { key:
 * value } }`, nested open maps. Any non-object value (or a malformed whole)
 * falls back to the empty map — the schema defaults already guard the wire
 * shape, this is the client's second line.
 */
function pluginSettingsMapOf(value: unknown): Record<string, Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, Record<string, unknown>> = {}
  for (const [id, blob] of Object.entries(value as Record<string, unknown>)) {
    if (blob !== null && typeof blob === 'object' && !Array.isArray(blob)) {
      out[id] = blob as Record<string, unknown>
    }
  }
  return out
}

/**
 * Validate the exclude-pattern list: a JSON array whose string entries
 * survive (trimmed; blanks dropped). Anything else falls back to the stock
 * list — the schema defaults already guard the wire shape, this is the
 * client's second line.
 */
function stringArrayOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [...EXPLORER_EXCLUDE_DEFAULTS]
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed !== '') out.push(trimmed)
  }
  return out
}

/**
 * Validate one enable-switch map (per-tab / per-viewer). Only boolean values
 * survive; a non-object or a non-boolean entry falls back to the empty map /
 * drops the entry — an absent key means the feature stays enabled.
 */
function booleanMapOf(value: unknown): Record<string, boolean> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, boolean> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === 'boolean') out[key] = item
  }
  return out
}

/**
 * Read the resolved side card preferences through the plugin's settings route.
 * The two migrated high-frequency fields (`rightbarOpenRatio` / `tocPinned`,
 * see src/highfreq-store.ts) no longer live in the settings document after the
 * one-time migration, so their CURRENT values ride the high-frequency storage:
 * the read runs in parallel and overlays the parsed settings value (a failed
 * high-frequency read simply skips the overlay — the settings/defaults answer
 * stands, exactly the pre-migration posture).
 * @param settings - the settings wire face (the plugin api by default).
 * @returns validated prefs, or the schema defaults when the route rejects,
 * the namespace is absent, or a stored value violates the contract.
 */
export async function loadPrefs(settings: SidebarSettingsClient): Promise<SidebarPrefs> {
  try {
    const [view, highfreq] = await Promise.all([
      settings.settingsGet(),
      // 高频通道失败不阻塞偏好装载：回落 settings 值/默认值（与外层 catch 同一
      // 姿态——侧卡必须在设置面缺失时照常工作）。
      highfreqGet().catch(() => undefined),
    ])
    return overlayHighfreqValues(parsePrefs(view.value), highfreq?.value)
  } catch {
    // Transport/fence rejection or a malformed response: keep the defaults.
    return { ...SIDEBAR_PREFS_DEFAULTS }
  }
}

/**
 * Read the external-disable flag from the same settings route: the
 * dsh-web-ui family's aionui-panel provider choice. True only when the host
 * resolved `aionui-panel.rightPanel` to 'aionui-panel' — while true the
 * sidebar must not mount (the two right panels are mutually exclusive). Any
 * failure (route rejected, aionui absent, malformed response) reads false,
 * so a missing family never hides the sidebar.
 * @param settings - the settings wire face (the plugin api by default).
 * @returns the external-disable flag (false on any failure).
 */
export async function loadExternalDisable(settings: SidebarSettingsClient): Promise<boolean> {
  try {
    const view = await settings.settingsGet()
    return view.externalDisable === true
  } catch {
    return false
  }
}

/** The boot decision both the prefs and the external-disable flag need:
 *  ONE settings fetch answers both (the boot path used to await
 *  {@link loadPrefs} and {@link loadExternalDisable} serially — two round
 *  trips of the same document before the first paint, and the second had no
 *  timeout, so a stalled wire could keep the sidebar unmounted forever). */
export interface BootDecision {
  prefs: SidebarPrefs
  suspended: boolean
}

export async function loadBootDecision(settings: SidebarSettingsClient): Promise<BootDecision> {
  try {
    // ONE round trip per channel, in parallel: the settings document answers
    // the stable preferences + the external-disable flag, the high-frequency
    // storage answers the two migrated fields (width ratio / toc pin). A
    // high-frequency failure must never stall the boot: its overlay is
    // skipped and the settings/defaults answer stands.
    const [view, highfreq] = await Promise.all([
      settings.settingsGet(),
      highfreqGet().catch(() => undefined),
    ])
    return {
      prefs: overlayHighfreqValues(parsePrefs(view.value), highfreq?.value),
      suspended: view.externalDisable === true,
    }
  } catch {
    return { prefs: { ...SIDEBAR_PREFS_DEFAULTS }, suspended: false }
  }
}

/**
 * A background writer for the side card preferences: the same fenced settings
 * route the settings section uses, wrapped in the bookkeeping a NON-UI writer
 * needs (a serialized queue, a cached revision, and one conflict retry).
 * Module-scoped writers must be created per consumer (the factory rule — no
 * module-level singletons); the returned function never throws: a failed
 * write answers `false` and the next one starts from a fresh revision read.
 *
 * It deliberately does NOT share state with SideCardSection's in-component
 * revision cache: a settings page open at the same moment as a background
 * write can still lose a race, but the route's 409 turns that into a visible
 * settings-section error or a retried background write — never a silent
 * overwrite.
 */
export interface PrefsWriter {
  /** Queue one patch; resolves `true` when the document took it. */
  (patch: Record<string, unknown>): Promise<boolean>
  /** Drop the cached revision (the caller's subscription is going away). */
  dispose(): void
}

export function createPrefsWriter(
  settings: SidebarSettingsClient,
  onPrefs?: (prefs: SidebarPrefs) => void,
): PrefsWriter {
  let revision: number | undefined
  let queue: Promise<unknown> = Promise.resolve()
  let disposed = false
  const write = async (patch: Record<string, unknown>): Promise<boolean> => {
    if (disposed) return false
    try {
      // A first write (or a retry after disposal of the cache) reads the
      // document for its revision — one extra round trip only when needed.
      if (revision === undefined) {
        revision = (await settings.settingsGet()).revision
      }
      const view = await settings.settingsUpdate({ ...patch }, revision)
      revision = view.revision
      const next = parsePrefs(view.value)
      onPrefs?.(next)
      return true
    } catch (error) {
      // A revision mismatch is the one recoverable shape: re-read and retry
      // once so a settings page that saved between our read and write does
      // not silently drop a drag's final width.
      revision = undefined
      if (error instanceof Error && 'code' in error && (error as { code?: unknown }).code === 'settings-conflict') {
        return write(patch)
      }
      return false
    }
  }
  const writer = (patch: Record<string, unknown>): Promise<boolean> => {
    const run = queue.then(() => write(patch))
    // A failed write must not poison the queue for later ones.
    queue = run.then(() => undefined, () => undefined)
    return run
  }
  return Object.assign(writer, {
    dispose: (): void => { disposed = true },
  })
}
