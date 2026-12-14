/**
 * Grouped-block replacement for the HOST guide start page (the native right
 * Sidebar's start page under `[data-sidebar-right-guide]`).
 *
 * Why the plugin renders its own structure: the host lays every guide entry
 * out as a flat list of `.entryCell`s (compass hero + one cell per entry) and
 * CSS cannot RE-GROUP the DOM — the user asked for bigger single entries laid
 * out as titled blocks (a block holding several entries, with breathing
 * room), so this module hides the host's own entry list with one injected
 * rule, keeps the compass hero, and portals a `GuideBlocks` component to the
 * END of every guide root (the same portal-replacement pattern as
 * sidebar/start-links.tsx). The tiles are re-grouped from the plugin's OWN
 * registry — the exact same descriptors and filters that
 * native/index.ts `registerNativeSurface` turns into host guide entries — so
 * the blocks always mirror what the stock guide would have listed (an entry
 * disabled in the side-card settings, a `hidden` type, or an external
 * plugin's registration appears/disappears here in step).
 *
 * Block layout (each block is one section with a title row and its own grid),
 * following the phone home screen's grouping semantics — a pinned high-frequency
 * group, themed groups, and an overflow folder catching EVERY entry the plugin
 * does not know (unknown kinds, external plugins' tab types, anything not
 * assigned elsewhere):
 * - `quickstart`「常用」: the files / search doors plus the synthesized
 *   terminal tile;
 * - `workbench`「工坊」: git changes, tasks, commands;
 * - `atlas`「万象」: side chat, history, webview pages, settings;
 * - `overflow`「更多」: every kind outside {@link GUIDE_GROUP_DEFAULTS} —
 *   external plugins' kinds (e.g. `dsh-context`), any builtin the defaults
 *   do not name, the HOST registry's difference set (host-native or
 *   third-party guide entries the plugin registry does not know —
 *   `collectHostGuideTiles`), and the host「更多工具」card as ONE secondary-menu
 *   entry (`collectGuideMoreMenu` — the「更多工具」tile opens a primitives Menu
 *   anchored at the click point whose rows forward to the host's own actions;
 *   the host card itself stays hidden while merged, see guide-more-tools.ts). Known kinds click through `openStartLink` (the hero row's
 *   exact open paths) — EXCEPT `settings`, which is deliberately not mapped
 *   there: this guide's「设置」door means the plugin's OWN settings page, so it
 *   takes the same service branch as unknown/external kinds
 *   (`service.openTab({ type: 'settings' })`).
 *   EVERY group always renders its block, title included — an empty one shows
 *   a muted「暂无入口」line instead of disappearing, so the four-block layout
 *   stays stable and the empty block remains a usable drag target (its
 *   `data-dsh-guide-block` still resolves, its grid simply has no tile rows).
 *
 * Drag-to-reassign (the phone home screen's press-and-drag): pointer events on
 * the whole tile — press-and-hold (or move past a small threshold with the
 * mouse) picks the tile up, moving highlights the group AND the exact insertion
 * gap under the pointer (a line on the tile the drop would land before/after),
 * and releasing lands the tile there — cross-group drops insert at the hovered
 * slot instead of always appending. The block title is the second drag handle:
 * pressing it picks up the whole block and moves it in the container's order.
 * Both landings are persisted through `pluginSettings.guideGroups` (see
 * guide-groups.ts: `assignments` + `blockOrder` + `kindOrders`) so they survive
 * refreshes and restarts. An interrupted drag (pointercancel, release outside
 * every group, or the browser taking the gesture back for scrolling) writes
 * nothing — the DOM never moved optimistically, so the order stays as it was.
 * A drag that has picked up swallows exactly the click that follows its
 * release, so landing a tile never also opens it.
 *
 * Contract boundaries:
 * - only the host's published `data-*` hooks are consumed
 *   (`[data-sidebar-right-guide]` +
 *   `[data-slot='sidebar.right.tab.guide.entry']`); the host's class names
 *   are build-time hashes and are never hardcoded (the same contract as
 *   strip-compression.ts / start-links.tsx). A host rename makes the injected
 *   hide-rule stop matching and the portal render below the stock list —
 *   a harmless degrade, never a broken page.
 * - the injected CSS is ONE tagged `data-dsh-guide-blocks` style in
 *   `document.head` with two rules: the host entry-cell hide rule and the
 *   「更多工具」merge rule (hides the host card by our OWN
 *   `data-dsh-guide-more-merged` attribute — set only while the merge is
 *   active and the card is uniquely identified, removed otherwise/by dispose).
 *   `:has()` is an enhancement: without it the
 *   rule never matches and the stock entry list stays visible under the
 *   blocks — duplicates, but nothing broken.
 * - every guide root gets its own portal root (a Map keyed by the root
 *   element): the host may render several guide panes, and a replaced root
 *   (SPA navigation, HMR) unmounts its stale portal on the next sync. When
 *   the LAST guide disappears, all portals unmount and the style tag is
 *   removed.
 * - the MutationObserver, every portal root and the style tag are cleaned up
 *   by the returned disposer (ctx.effect — HMR / plugin deactivation).
 * - a render-time crash inside the portal content (a registry descriptor
 *   throwing in title/icon, a locale edge) is contained by a LOCAL boundary
 *   that un-mounts to nothing AND removes the hide-rule: the stock entry
 *   list comes back, so the start page can never go BLANK — a blank page
 *   (hidden stock list + crashed portal) is the exact "start page stopped
 *   showing" face the restart-window activation race produced, and this
 *   boundary is the rendering-side twin of the boot-safe apply contract.
 */
import { Component, createElement, useEffect, useRef, useState, useReducer, type ErrorInfo, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Menu, ShortcutKeys } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Context } from '../../context-types.ts'
import { terminalTabIcon } from '../builtins/tab-icons.tsx'
import { t, type CopyKey } from '../locales.ts'
import { api } from '../api.ts'
import {
  GUIDE_GROUP_ORDER,
  GUIDE_GROUPS_DEFAULT,
  GUIDE_GROUPS_SETTING_KEY,
  guideBlockOrder,
  guideGroupMembers,
  guideMoveBlock,
  guideOrderedKinds,
  guidePersistPayload,
  guidePlaceKind,
  parseGuideGroups,
  type GuideGroupId,
  type GuideGroupsState,
} from './guide-groups.ts'
import type { BetterSidebarService, TabDescriptor } from '../service.ts'
import { openStartLink, terminalShortcutKeys } from '../sidebar/start-links.tsx'
import { collectHostGuideTiles, subscribeHostGuide } from './guide-host-entries.ts'
import { collectGuideMoreMenu, guideMoreToolsActive, subscribeGuideMoreTools } from './guide-more-tools.ts'
import { pointerMenuAnchor } from '../menu-anchor.ts'
import { FOLDER_STYLE_LABEL_KEY, FOLDER_STYLE_MENU_IDS, isFolderStyleId, resolveRenderedFolderStyle } from './guide-folder-styles.ts'
import { guideAssignStyle, resolveFolderStyle } from './guide-groups.ts'
import { FolderGrid } from './guide-grid.tsx'
import { FolderOverlay } from './guide-folder-overlay.tsx'
import css from './guide-blocks.module.css'
import gridCss from './guide-grid.module.css'

/** The descriptor whose page identity is the `files`-kind takeover. */
const EDITOR_KIND = 'editor'

/** The takeover kind that carries the editor's guide row (native/index.ts). */
const FILES_KIND = 'files'

/** The host-owned terminal kind: never a plugin descriptor, always synthesized. */
const TERMINAL_KIND = 'terminal'

/**
 * A registry kind's hero-row entry (`start-links.tsx` openStartLink). Keys are
 * the NATIVE kind strings (what native/index.ts registers and what the host
 * guide would list); values are openStartLink's own link kinds — `git` is the
 * changes page and `subagent` the tasks page there.
 *
 * `settings` is deliberately ABSENT: openStartLink's own 'settings' case
 * probes the HOST settings shell (settings-entry.ts), which is NOT what this
 * guide's「设置」tile means — that tile opens the plugin's OWN settings page
 * (the `settings` descriptor / SettingsPage → SideCardSection). Leaving the
 * kind unmapped routes it through the service branch in {@link collectGuideTiles}
 * (`service.openTab({ type: 'settings' })`), so the tile lands on the very page
 * the + menu and the hero pill (when its store is present) show.
 */
const START_LINK_KIND_OF: Readonly<Record<string, Parameters<typeof openStartLink>[0]>> = {
  [FILES_KIND]: 'files',
  search: 'search',
  git: 'changes',
  subagent: 'jobs',
  sidechat: 'sidechat',
  history: 'history',
  webview: 'webview',
  commands: 'commands',
}

/** 二级菜单的一行（tile.menu 描述；icon 已是可渲染 ReactNode）。 */
interface GuideTileMenuItem {
  id: string
  label: string
  icon?: React.ReactNode
  onSelect(): void
}

/** One tile's display + action (`kind` anchors `data-dsh-guide-tile`). */
interface GuideTile {
  kind: string
  label: () => string
  /** Hover text — the descriptor's own guide line (omitted when it has none). */
  description?: () => string
  /** Function icons only, mirroring the native registration's `guideIconOf`. */
  icon?: (size: number) => React.ReactNode
  /** Terminal's shortcut hint (the host catalog's unboxed keycaps). */
  keys?: readonly string[]
  open: () => void
  /**
   * 二级菜单入口（如「更多工具」）：点击不执行 open，而是以点击点为锚弹出的
   * portal 菜单（primitives Menu，两代锚点经由 pointerMenuAnchor）；行选择即
   * 执行并关闭，点外部/Esc 关闭。
   */
  menu?: { items(): GuideTileMenuItem[] }
}

/** The descriptor's title text, evaluated fresh for the current locale. */
function titleTextOf(descriptor: TabDescriptor): string {
  return typeof descriptor.title === 'function' ? descriptor.title() : descriptor.title
}

/** The descriptor's guide description line as a fresh evaluator (or nothing). */
function descriptionOf(descriptor: TabDescriptor): (() => string) | undefined {
  const description = descriptor.description
  return description === undefined ? undefined : () => (typeof description === 'function' ? description() : description)
}

/**
 * The tile glyph: function icons render size-aware (the host guide renders
 * `entry.icon` the same way); ReactNode icons are dropped — exactly the
 * fields `guideIconOf` hands the native registration, so a tile never shows
 * an artwork the stock guide would not.
 */
function iconOf(descriptor: TabDescriptor): ((size: number) => React.ReactNode) | undefined {
  return typeof descriptor.icon === 'function' ? (descriptor.icon as (size: number) => React.ReactNode) : undefined
}

/**
 * Enumerate the guide-VISIBLE descriptors — the plugin registry's current
 * active set under the SAME source and filters that native/index.ts
 * `registerNativeSurface` applies when deciding which descriptors become
 * native tab types with a host guide entry: disabled types are out, a
 * `bottomOnly` type has no native tab at all, a `hidden` type registers
 * without a guide field, and the `editor` descriptor has no guide row of its
 * own (its page identity is the `files`-kind takeover below — same title,
 * description and icon). Sorted by the guide order the host sorts by.
 */
function collectGuideTiles(ctx: Context, service: BetterSidebarService): GuideTile[] {
  const tiles: Array<GuideTile & { order: number }> = []
  for (const descriptor of service.getTabs()) {
    if (!service.isTabEnabled(descriptor.id)) continue
    if (descriptor.bottomOnly === true) continue
    if (descriptor.id === EDITOR_KIND) continue
    if (descriptor.hidden === true) continue
    const kind = descriptor.id
    const description = descriptionOf(descriptor)
    const icon = iconOf(descriptor)
    const startKind = START_LINK_KIND_OF[kind]
    tiles.push({
      kind,
      order: descriptor.order ?? 100,
      label: () => titleTextOf(descriptor),
      ...(description !== undefined ? { description } : {}),
      ...(icon !== undefined ? { icon } : {}),
      open: startKind === undefined
        // No hero-row mapping: external/unknown kinds AND `settings` (whose
        // hero-pill face probes the host settings shell instead of opening the
        // plugin's own page) go straight through the service — the same face
        // an external plugin's own UI uses; a disabled type is refused
        // inside, a missing active session returns silently.
        ? () => { service.openTab({ type: kind }) }
        : () => { openStartLink(startKind, ctx, service) },
    })
  }
  // The `files` takeover follows the editor type's switch (wantsFiles in
  // native/index.ts): with the editor disabled the plugin has no explorer to
  // list, so the tile disappears with it.
  if (service.isTabEnabled(EDITOR_KIND)) {
    const editor = service.getTab(EDITOR_KIND)
    const description = editor === undefined ? undefined : descriptionOf(editor)
    const icon = editor === undefined ? undefined : iconOf(editor)
    tiles.push({
      kind: FILES_KIND,
      order: 10,
      label: () => t('files'),
      ...(description !== undefined ? { description } : {}),
      ...(icon !== undefined ? { icon } : {}),
      open: () => { openStartLink('files', ctx, service) },
    })
  }
  tiles.sort((a, b) => a.order - b.order)
  return tiles
}

/** The synthesized「新建终端」tile (the host owns the terminal kind, the
 *  plugin registry has no descriptor for it — hero-row parity). */
function terminalTile(ctx: Context, service: BetterSidebarService): GuideTile {
  const shortcut = terminalShortcutKeys(ctx)
  return {
    kind: TERMINAL_KIND,
    label: () => t('startNewTerminal'),
    icon: terminalTabIcon,
    // The host catalog's keycaps when reachable, the static Ctrl+` fallback
    // otherwise — the same fallback the hero row uses.
    keys: shortcut?.keys ?? ['Ctrl', '`'],
    open: () => { openStartLink('terminal', ctx, service) },
  }
}

/** One group's render shape (`id` anchors `data-dsh-guide-block`). */
interface GuideBlock {
  id: GuideGroupId
  title: string
  tiles: GuideTile[]
}

/** The group title copy per group id (new keys — the old block titles are gone). */
const GROUP_TITLE_KEY: Record<GuideGroupId, CopyKey> = {
  quickstart: 'guideGroupQuickstart',
  workbench: 'guideGroupWorkbench',
  atlas: 'guideGroupAtlas',
  overflow: 'guideGroupOverflow',
}

/** The settings wire face this module reads (a subset of the plugin api). */
interface SettingsView {
  value?: unknown
}

/** Extract the persisted assignment state from a settings view (fault-tolerant). */
function persistedGuideGroups(view: SettingsView | undefined): GuideGroupsState {
  const pluginSettings = (view?.value as { pluginSettings?: Record<string, unknown> } | undefined)?.pluginSettings
  return parseGuideGroups(pluginSettings?.[GUIDE_GROUPS_SETTING_KEY])
}

/**
 * Serialized write queue for drag landings (the plugin-settings.ts recipe):
 * every write re-reads the document, merges `guideGroups` into the CURRENT
 * `pluginSettings` subtree, and patches through the revision-free route —
 * other writers (settings page, workspace groups) share the same
 * last-write-wins seam. A failed write is logged and the UI keeps its local
 * optimistic draft (the next landing re-reads fresh). Never awaited by the
 * caller: a drag lands instantly in the DOM, persistence chases it.
 *
 * The payload comes from `guidePersistPayload` and states the WHOLE explicit
 * truth (see guide-groups.ts): `settings.update` deep-merges, so a missing key
 * never deletes anything on the server. Every landing therefore writes the
 * explicit assignment of each kind the group data knows (a drag back to the
 * default group writes that default explicitly instead of dropping the key),
 * the full four-group block order, and all four `kindOrders` groups (empty
 * arrays included) with each list filtered to its real members — a leftover
 * array from an older write is overwritten instead of being kept alive by the
 * merge.
 */
let persistQueue: Promise<void> = Promise.resolve()
function persistGuideGroups(next: GuideGroupsState): void {
  const payload = guidePersistPayload(next)
  persistQueue = persistQueue.then(async () => {
    const view = await api.settingsGet()
    const pluginSettings: Record<string, unknown> = {
      ...(view?.value as { pluginSettings?: Record<string, unknown> } | undefined)?.pluginSettings,
    }
    pluginSettings[GUIDE_GROUPS_SETTING_KEY] = payload
    await api.settingsUpdate({ pluginSettings })
  }).catch((error: unknown) => {
    console.error('[dsh-better-sidebar] guide groups write failed — keeping the local draft', error)
  })
}

/** Press-and-hold pickup duration (the phone home screen's press semantics). */
const PICKUP_HOLD_MS = 260

/** Mouse-move pickup threshold in px (a desktop drag picks up without waiting). */
const PICKUP_MOVE_PX = 8

/**
 * What a gesture is carrying: a single entry (dragged to another slot / group)
 * or a whole group block (dragged to another position in the container). The
 * block handle is the block TITLE, so the two gestures can never start from the
 * same element.
 */
type DragSubject = { type: 'tile'; kind: string } | { type: 'block'; group: GuideGroupId }

/**
 * The landing under the pointer:
 * - `group` — the group the pointer is over (block drag: the block it would be
 *   inserted next to);
 * - `after` — insert after (true) or before (false) the hovered element;
 * - `index` — the insertion slot in the TARGET GROUP's rendered list (the
 *   pre-removal list still contains the dragged entry, `guidePlaceKind` strips
 *   it before splicing);
 * - `anchorKind` — the entry the indicator line is drawn on (absent on a block
 *   drag, where the anchor is the block itself).
 */
interface DropMarker {
  group: GuideGroupId
  after: boolean
  index: number
  anchorKind?: string
}

/** An in-flight drag gesture (identity of the pointer that started it). */
interface DragSession {
  subject: DragSubject
  pointerId: number
  pointerType: string
  startX: number
  startY: number
  /** The press-and-hold timer (cleared on pickup, release or cancel). */
  holdTimer: number
  /** Whether the tile/block has been picked up (drag visuals + click swallow). */
  picked: boolean
}

/** `data-dsh-guide-block` 的取值是不是合法组 id（DOM 只回读自己写出去的值）。 */
function guideGroupIdOf(element: Element): GuideGroupId | undefined {
  const raw = element.getAttribute('data-dsh-guide-block')
  if (raw === null) return undefined
  return GUIDE_GROUP_ORDER.find(id => id === raw)
}

/**
 * 指针是否落在元素「之后」：先判纵向出界（上一行/下一行），行内再比横向
 * 中线。块是 flex-wrap 的多列布局，两个方向都要看。
 */
function pointerAfterElement(element: Element, event: PointerEvent): boolean {
  const rect = element.getBoundingClientRect()
  if (event.clientY < rect.top) return false
  if (event.clientY > rect.bottom) return true
  return event.clientX >= rect.left + rect.width / 2
}

/** 入口是纵向列表行，落点前后只比纵向中线（横向是整行）。 */
function pointerAfterTile(element: Element, event: PointerEvent): boolean {
  const rect = element.getBoundingClientRect()
  if (event.clientY < rect.top) return false
  if (event.clientY > rect.bottom) return true
  return event.clientY >= rect.top + rect.height / 2
}

/** 块内全部入口（渲染顺序 = DOM 顺序，落位下标直接来自这里）。 */
function tilesOfBlock(block: Element): HTMLElement[] {
  return [...block.querySelectorAll<HTMLElement>('[data-dsh-guide-tile]')]
}

/** 一次落点解析：指针命中的块 / 入口 → {@link DropMarker}，命中无效区域给 undefined。 */
function resolveDropMarker(subject: DragSubject, event: PointerEvent, target: EventTarget | null): DropMarker | undefined {
  const element = target instanceof Element ? target : null
  const blockElement = element?.closest<HTMLElement>('[data-dsh-guide-block]')
  if (blockElement === null || blockElement === undefined) return undefined
  const group = guideGroupIdOf(blockElement)
  if (group === undefined) return undefined
  const blockAfter = pointerAfterElement(blockElement, event)
  // 块拖动：落点是「某块的前/后」，插入位置由调用方按完整块顺序换算。
  if (subject.type === 'block') return { group, after: blockAfter, index: 0 }
  const tiles = tilesOfBlock(blockElement)
  const tileElement = element?.closest<HTMLElement>('[data-dsh-guide-tile]')
  if (tileElement !== null && tileElement !== undefined && blockElement.contains(tileElement)) {
    const at = tiles.indexOf(tileElement)
    const after = pointerAfterTile(tileElement, event)
    const kind = tileElement.getAttribute('data-dsh-guide-tile') ?? undefined
    return {
      group,
      after,
      index: (at < 0 ? tiles.length : at + (after ? 1 : 0)),
      ...(kind !== undefined ? { anchorKind: kind } : {}),
    }
  }
  // 落在块内但不在入口上（标题 / 间距）：追加到组尾（与旧行为一致）。
  const last = tiles[tiles.length - 1]
  const anchorKind = last?.getAttribute('data-dsh-guide-tile') ?? undefined
  return { group, after: true, index: tiles.length, ...(anchorKind !== undefined ? { anchorKind } : {}) }
}

/**
 * The blocks themselves (portal content): quickstart / workbench / atlas /
 * overflow, each a titled section with its own tile grid. The registry is
 * re-read on every render, and the component subscribes to both the registry
 * (register/dispose) and the state/pref store (the side-card enable switches)
 * so the blocks keep mirroring the stock guide's membership. The persisted
 * layout (assignments + block order + per-group entry order) lands
 * asynchronously after mount (default layout first — the start page never waits
 * on settings); a drag landing updates it optimistically and queues the
 * persistence write.
 */
function GuideBlocks(props: { ctx: Context; service: BetterSidebarService }) {
  const { ctx, service } = props
  const [, bump] = useReducer((count: number) => count + 1, 0)
  const [groups, setGroups] = useState<GuideGroupsState>(GUIDE_GROUPS_DEFAULT)
  const [dragging, setDragging] = useState<DragSubject | undefined>()
  const [dropMarker, setDropMarker] = useState<DropMarker | undefined>()
  /** 已打开的二级菜单（「更多工具」入口）：锚点 = 点击点，行 = 打开时现取。 */
  const [tileMenu, setTileMenu] = useState<{ x: number; y: number; items: GuideTileMenuItem[] } | undefined>()
  /** 已打开的样式切换菜单（锚点 = 布局按钮点击点）。 */
  const [styleMenu, setStyleMenu] = useState<{ groupId: GuideGroupId; x: number; y: number } | undefined>()
  /** 已展开的文件夹浮层（入口：标题单击 /「+N」格；Esc/外点关闭由 Modal 承担）。 */
  const [expandedGroup, setExpandedGroup] = useState<GuideGroupId | undefined>(undefined)
  const sessionRef = useRef<DragSession | undefined>(undefined)
  /** Mirror of the latest groups state — a drag session outlives renders, so
   *  its landing must compute from the CURRENT state, not the closure. */
  const groupsRef = useRef(groups)
  groupsRef.current = groups
  /** Mirror of the rendered per-group entry order (the list `index` refers to). */
  const kindListsRef = useRef<Record<GuideGroupId, string[]>>({
    quickstart: [], workbench: [], atlas: [], overflow: [],
  })
  /** Drag pick-ups swallow the click that follows release until this instant. */
  const swallowClickUntilRef = useRef(0)
  const releaseListenersRef = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    const offRegistry = service.subscribe(bump)
    const offPrefs = service.subscribeState(bump)
    // 宿主注册表变更（宿主原生 / 其他插件的 tab 类型晚注册或卸载）也重渲染：
    // 「更多」块的差集入口与宿主 Guide 保持同进同出。服务缺席时是 undefined
    // （旧宿主 / 更早版本没有这份面），按可缺省处理——见 guide-host-entries.ts。
    const offHost = subscribeHostGuide(ctx, bump)
    // 宿主「更多工具」actions slot 的注册变更（entry-customization 装载/卸载）
    // 同样重渲染——差集 tile 的有无跟随该 slot。可缺省（guide-more-tools.ts）。
    const offMore = subscribeGuideMoreTools(ctx, bump)
    return () => { offRegistry(); offPrefs(); offHost?.(); offMore?.() }
  }, [ctx, service, bump])

  // The persisted layout: read once after mount; any failure (route rejected,
  // malformed blob) silently keeps the default layout — the start page must
  // never wait on settings, let alone break on them.
  useEffect(() => {
    let alive = true
    api.settingsGet()
      .then((view) => { if (alive) setGroups(persistedGuideGroups(view)) })
      .catch(() => { /* 缺省布局 */ })
    return () => { alive = false }
  }, [])
  // Unmount with a session still open (HMR, the crash boundary path): drop
  // the document-level listeners so the gesture cannot outlive the portal.
  useEffect(() => () => { releaseListenersRef.current?.() }, [])

  /** Apply one landing: mutate local state (optimistic) + queue the write. */
  const commit = (next: GuideGroupsState): void => {
    if (next === groupsRef.current) return
    setGroups(next)
    groupsRef.current = next
    persistGuideGroups(next)
  }

  /** Entry landing: group + precise slot from the pointer. */
  const landTile = (kind: string, marker: DropMarker): void => {
    commit(guidePlaceKind(groupsRef.current, kind, marker.group, marker.index, kindListsRef.current))
  }

  /**
   * Block landing: the marker names the block the pointer was over and which
   * side of it; convert to the "after removal" index `guideMoveBlock` takes.
   * The full four-group order is used (every group renders a block now, so the
   * DOM order and `guideBlockOrder` are 1:1 — empty blocks included).
   */
  const landBlock = (from: GuideGroupId, marker: DropMarker): void => {
    const current = groupsRef.current
    const order = guideBlockOrder(current)
    const fromIndex = order.indexOf(from)
    const hoverIndex = order.indexOf(marker.group)
    if (fromIndex < 0 || hoverIndex < 0) return
    let to = hoverIndex + (marker.after ? 1 : 0)
    if (fromIndex < to) to -= 1
    commit(guideMoveBlock(current, from, to))
  }

  const endDrag = (session: DragSession | undefined, marker: DropMarker | undefined): void => {
    releaseListenersRef.current?.()
    releaseListenersRef.current = undefined
    sessionRef.current = undefined
    setDragging(undefined)
    setDropMarker(undefined)
    if (session === undefined) return
    if (session.holdTimer !== undefined) clearTimeout(session.holdTimer)
    if (!session.picked) return
    // A picked-up gesture swallows the click that follows its release (a
    // landing must never also open the tile); the swallow window expires on
    // its own, so a lost click event cannot poison the NEXT real click.
    swallowClickUntilRef.current = Date.now() + 600
    // 落点为无效区域（pointercancel / 松手在块外）即不落地：DOM 从未乐观改动，
    // 顺序天然保持原样，也不产生任何写入。
    if (marker === undefined) return
    if (session.subject.type === 'block') landBlock(session.subject.group, marker)
    else landTile(session.subject.kind, marker)
  }

  const attachSession = (session: DragSession): () => void => {
    const pick = (): void => {
      if (session.picked) return
      session.picked = true
      setDragging(session.subject)
    }
    const onMove = (event: PointerEvent): void => {
      if (event.pointerId !== session.pointerId) return
      if (!session.picked) {
        // Touch hands the gesture back to scrolling (the browser finishes it
        // with a pointercancel — an interrupted drag is a no-op anyway);
        // a mouse picks up as soon as it moves past the threshold.
        if (session.pointerType !== 'mouse') { endDrag(session, undefined); return }
        const moved = Math.hypot(event.clientX - session.startX, event.clientY - session.startY)
        if (moved >= PICKUP_MOVE_PX) pick()
        return
      }
      setDropMarker(resolveDropMarker(session.subject, event, event.target))
    }
    const onUp = (event: PointerEvent): void => {
      if (event.pointerId !== session.pointerId) return
      if (!session.picked) { endDrag(session, undefined); return }
      // 落点以松手位置为准（手机桌面「松手落组」）：松手点命中的块/入口收货，
      // move 只负责沿途的高亮与指示线预览。
      endDrag(session, resolveDropMarker(session.subject, event, event.target))
    }
    const onCancel = (): void => { endDrag(session, undefined) }
    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', onUp)
    document.addEventListener('pointercancel', onCancel)
    return () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onCancel)
    }
  }

  const beginSession = (subject: DragSubject, event: React.PointerEvent<HTMLElement>): void => {
    if (event.button !== 0) return
    if (sessionRef.current !== undefined) return
    const session: DragSession = {
      subject,
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      startX: event.clientX,
      startY: event.clientY,
      holdTimer: window.setTimeout(() => {
        if (sessionRef.current === session) {
          session.picked = true
          setDragging(session.subject)
        }
      }, PICKUP_HOLD_MS),
      picked: false,
    }
    sessionRef.current = session
    releaseListenersRef.current = attachSession(session)
  }

  /**
   * Tile 点击：二级菜单入口（tile.menu）以点击点为锚打开菜单（行现取，文案
   * 与门控即时生效）；普通 tile 执行自己的 open。拾起过手势的点击已被吞掉
   * （swallow 窗口），落组不会顺带开菜单。
   */
  const onTileClick = (tile: GuideTile, event: React.MouseEvent<HTMLElement>): void => {
    if (Date.now() < swallowClickUntilRef.current) return
    if (tile.menu !== undefined) {
      setTileMenu({ x: event.clientX, y: event.clientY, items: tile.menu.items() })
      return
    }
    tile.open()
  }

  // 分组成员：合成终端 tile 与注册表 tile 一起交给 guideGroupMembers——它保证
  // 同一个 kind 只进一个组（且只出现一次），所以即便持久化里残留了互相打架的
  // 归属/顺序数据，同一个入口也绝不会在两个块里各渲染一次。
  const registryTiles = collectGuideTiles(ctx, service)
  const synthesized = terminalTile(ctx, service)
  const tileByKind = new Map<string, GuideTile>([[TERMINAL_KIND, synthesized]])
  for (const tile of registryTiles) tileByKind.set(tile.kind, tile)
  // 宿主注册表差集（宿主原生 / 其他插件注册、而插件 registry 没有的 guide
  // 入口）：收集器按 knownKinds 过滤（registry 优先，同名 kind 绝不出两份），
  // 落组走 guideGroupOf 的天然兜底——差集 kind 不进 GUIDE_GROUP_DEFAULTS，
  // 自动落「更多」；成员顺序里排在自有入口之后（宿主类型是晚到的客人，缺省
  // 顺序口径稳定：自有入口在前、差集按宿主 order 在后），拖过之后的顺序仍由
  // kindOrders 裁决（guideOrderedKinds），持久化三段语义不变。
  const hostTiles = collectHostGuideTiles(ctx, new Set(tileByKind.keys()))
  for (const tile of hostTiles) tileByKind.set(tile.kind, tile)
  // 宿主「更多工具」卡片：收编为「更多」块里的**一条**「更多工具」入口，
  // 点击弹二级菜单（行=插件浏览/创建插件，动作直呼宿主公开服务，与宿主行
  // 逐字对齐，见 guide-more-tools.ts）。tile 缺省落「更多」，排在差集之后
  // （同属「宿主有、插件没有」的晚到客人，顺序口径稳定）。
  const moreTools = collectGuideMoreMenu(ctx)
  if (moreTools !== undefined) {
    tileByKind.set(moreTools.kind, {
      kind: moreTools.kind,
      label: () => moreTools.label,
      icon: moreTools.icon,
      open: () => {},
      menu: { items: moreTools.items },
    })
  }
  const members = guideGroupMembers(
    groups,
    [
      TERMINAL_KIND,
      ...registryTiles.map(tile => tile.kind),
      ...hostTiles.map(tile => tile.kind),
      ...(moreTools !== undefined ? [moreTools.kind] : []),
    ],
  )
  const kindLists = {} as Record<GuideGroupId, string[]>
  for (const id of GUIDE_GROUP_ORDER) {
    kindLists[id] = guideOrderedKinds(groups, id, members[id])
  }
  kindListsRef.current = kindLists
  // 块顺序来自持久化（缺省即 GUIDE_GROUP_ORDER）。四个组**恒渲染**：没有成员
  // 的组也保留块与标题（块内出一行空态提示），既是稳定的四块布局，也让空块
  // 继续当拖动落点（resolveDropMarker 的 closest('[data-dsh-guide-block]') 命中
  // 它，tiles 为空时下标 0 = 落到组首/组内唯一位置）。
  const blocks: GuideBlock[] = guideBlockOrder(groups).map(id => ({
    id,
    title: t(GROUP_TITLE_KEY[id]),
    tiles: kindLists[id]
      .map(kind => tileByKind.get(kind))
      .filter((tile): tile is GuideTile => tile !== undefined),
  }))

  const blockClassName = (block: GuideBlock, empty: boolean): string => {
    const parts = [css.block]
    // 空组：块照样渲染，但宽度按自己的内容收窄（CSS 给最小命中宽度，不塌成 0）。
    if (empty) parts.push(css.blockEmpty)
    if (dragging?.type === 'block') {
      if (dragging.group === block.id) parts.push(css.blockDragging)
      // 落点指示线画在参照块的前/后（拖动中指针命中的块）。
      if (dropMarker !== undefined && dropMarker.group === block.id) {
        parts.push(dropMarker.after ? css.blockDropAfter : css.blockDropBefore)
      }
      return parts.join(' ')
    }
    if (dragging?.type === 'tile' && dropMarker !== undefined && dropMarker.group === block.id) {
      parts.push(css.blockDropTarget)
    }
    return parts.join(' ')
  }

  const tileClassName = (block: GuideBlock, tile: GuideTile): string => {
    const parts = [css.tile]
    if (dragging?.type !== 'tile') return parts.join(' ')
    if (dragging.kind === tile.kind) parts.push(css.tileDragging)
    if (dropMarker !== undefined && dropMarker.group === block.id && dropMarker.anchorKind === tile.kind) {
      parts.push(dropMarker.after ? css.tileDropAfter : css.tileDropBefore)
    }
    return parts.join(' ')
  }

  return (
    <div className={css.container} data-dsh-guide-blocks="">
      {blocks.map(block => {
        const empty = block.tiles.length === 0
        // 有效渲染样式（方案 §0/§6，用户已拍板）：存储值合法但本构建未实现
        // （白名单全集 ≠ 已实现清单）时回落 `list`——按钮文案/渲染分支/菜单
        // selectedId 三处同源；持久化原值不动。
        const folderStyle = resolveRenderedFolderStyle(resolveFolderStyle(groups, block.id))
        return (
          <section
            key={block.id}
            data-dsh-guide-block={block.id}
            className={blockClassName(block, empty)}
            aria-label={block.title}
          >
            {/* 块标题本身就是拖动把手（块排序）：短按（非拖）= 展开文件夹浮层
                （已拍板：点标题单击展开，260ms 按住仍是把手——拾起过的点击被
                swallow 窗口吞掉，不会误开浮层）；行尾样式切换按钮阻断指针流，
                点击弹单选菜单。 */}
            <div
              className={css.blockTitle}
              data-dsh-guide-block-title={block.id}
              onPointerDown={(event) => { beginSession({ type: 'block', group: block.id }, event) }}
              onClick={(event) => {
                if (Date.now() < swallowClickUntilRef.current) return
                event.stopPropagation()
                setExpandedGroup(block.id)
              }}
            >{block.title}
              <button
                type="button"
                className={css.styleSwitch}
                aria-label={t('folderStyleSwitch')}
                aria-haspopup="menu"
                aria-expanded={styleMenu?.groupId === block.id}
                onPointerDown={(event) => { event.stopPropagation() }}
                onClick={(event) => {
                  event.stopPropagation()
                  setStyleMenu({ groupId: block.id, x: event.clientX, y: event.clientY })
                }}
              >{t(FOLDER_STYLE_LABEL_KEY[folderStyle])}</button>
            </div>
            {folderStyle !== 'list' ? (
              empty ? (
                // 空块网格化呈现（P2，方案 §7）：所有网格样式下统一渲染现有
                // 「暂无入口」提示（文案与 data-dsh-guide-empty 锚不变，块仍是
                // 拖动落点）；网格容器给最小高度，提示不塌成 0。
                <div className={[gridCss.folderGrid, gridCss.folderGridEmpty].join(' ')}>
                  <div className={css.blockEmptyHint} data-dsh-guide-empty={block.id}>{t('guideEmptyGroup')}</div>
                </div>
              ) : (
              <FolderGrid
                groupId={block.id}
                style={folderStyle}
                tiles={block.tiles}
                beginSession={beginSession}
                onTileClick={onTileClick}
                onExpand={setExpandedGroup}
                moreAriaLabel={(overflow) => t('folderOverflowAria', { count: overflow })}
                draggingKind={dragging?.type === 'tile' ? dragging.kind : undefined}
                dropAnchorKind={dragging?.type === 'tile' && dropMarker !== undefined && dropMarker.group === block.id ? dropMarker.anchorKind : undefined}
                dropAfter={dropMarker !== undefined && dropMarker.group === block.id ? dropMarker.after : undefined}
              />
              )
            ) : (
            <div className={css.blockGrid}>
              {empty ? (
                // 空态本身也是块的一部分（指针命中的是块，落点仍按块→组解析）。
                <div className={css.blockEmptyHint} data-dsh-guide-empty={block.id}>{t('guideEmptyGroup')}</div>
              ) : block.tiles.map(tile => (
                <button
                  key={tile.kind}
                  type="button"
                  className={tileClassName(block, tile)}
                  data-dsh-guide-tile={tile.kind}
                  {...(tile.description !== undefined ? { title: tile.description() } : {})}
                  onPointerDown={(event) => { beginSession({ type: 'tile', kind: tile.kind }, event) }}
                  onClick={(event) => { onTileClick(tile, event) }}
                >
                  <span className={css.tileIcon} aria-hidden="true">{tile.icon?.(20)}</span>
                  <span className={css.tileLabel}>{tile.label()}</span>
                  {tile.keys !== undefined && tile.keys.length > 0 && (
                    <ShortcutKeys keys={tile.keys} className={css.tileKeys} />
                  )}
                </button>
              ))}
            </div>
            )}
          </section>
        )
      })}
      {/* 样式切换菜单：portal 到 body，单选（selectedId=当前有效渲染样式——
          存储了未实现样式时高亮回落的 list），选择即 commit（guideAssignStyle
          显式写 + 持久化）并关闭；菜单 id 白名单复用 isFolderStyleId。 */}
      {styleMenu !== undefined && (
        <Menu
          open
          portal
          autoFocus
          selectedId={resolveRenderedFolderStyle(resolveFolderStyle(groups, styleMenu.groupId))}
          onClose={() => { setStyleMenu(undefined) }}
          onSelect={(id) => {
            if (isFolderStyleId(id)) {
              commit(guideAssignStyle(groupsRef.current, styleMenu.groupId, id))
            }
            setStyleMenu(undefined)
          }}
          items={FOLDER_STYLE_MENU_IDS.map(id => ({ id, label: t(FOLDER_STYLE_LABEL_KEY[id]) }))}
          {...pointerMenuAnchor({ x: styleMenu.x, y: styleMenu.y })}
          anchor={<span />}
        />
      )}
      {/* 文件夹展开浮层（P1）：标题单击 /「+N」格打开；放大版网格全量成员、
          带文字与键帽，格内单击直达（menu tile 先关浮层再弹二级菜单，避免
          Esc 归属歧义）；Esc/外点关闭 + 焦点还原由 Modal 承担（回焦）。 */}
      {expandedGroup !== undefined && (() => {
        const expanded = blocks.find(block => block.id === expandedGroup)
        if (expanded === undefined) return null
        return (
          <FolderOverlay
            open
            title={expanded.title}
            tiles={expanded.tiles}
            onTileClick={(tile, event) => {
              setExpandedGroup(undefined)
              onTileClick(tile, event)
            }}
            onClose={() => { setExpandedGroup(undefined) }}
          />
        )
      })()}
      {/* 「更多工具」的二级菜单：portal 到 body，锚点=点击点（pointerMenuAnchor
          的双代锚点——0.2.0 读 getAnchorRect、0.2.2 读 anchorPoint）；选行执行
          并关闭，点外部/Esc 由 Menu 的 onClose 关闭。 */}
      {tileMenu !== undefined && (
        <Menu
          open
          portal
          autoFocus
          onClose={() => { setTileMenu(undefined) }}
          onSelect={(id) => {
            tileMenu.items.find(item => item.id === id)?.onSelect()
            setTileMenu(undefined)
          }}
          items={tileMenu.items.map(item => ({ id: item.id, label: item.label, icon: item.icon }))}
          {...pointerMenuAnchor({ x: tileMenu.x, y: tileMenu.y })}
          anchor={<span />}
        />
      )}
    </div>
  )
}

/**
 * The portal's local crash boundary: render errors in the blocks unmount the
 * portal content to NOTHING and call `onCrash`, which removes the hide-rule
 * so the HOST's own entry list returns — degraded to the stock guide, never a
 * blank start page. (No error strip here on purpose: the guide is decorative
 * surface inside the host's pane; the stock list IS the graceful face.)
 */
class GuideBlocksBoundary extends Component<{ onCrash: (error: unknown) => void; children?: ReactNode }, { crashed: boolean }> {
  state = { crashed: false }

  static getDerivedStateFromError(): { crashed: boolean } {
    return { crashed: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[dsh-better-sidebar] guide blocks render error — falling back to the stock guide:', error, info.componentStack)
    this.props.onCrash(error)
  }

  render(): ReactNode {
    return this.state.crashed ? null : this.props.children
  }
}

/**
 * The injected hide-rule — the ONLY CSS this module adds. It hides the host's
 * own entry CELLS (each carries the guide-entry slot wrapper) while leaving
 * the compass hero (`> span[aria-hidden]`) and this module's own portal host
 * (a `> div` WITHOUT a guide entry inside) visible. Scoped to the host's
 * published data-* hooks: a host rename simply stops matching — the stock
 * list returns and the page degrades harmlessly.
 */
const GUIDE_BLOCKS_CSS = `
[data-sidebar-right-guide] > div:has([data-slot='sidebar.right.tab.guide.entry']) { display: none; }
[data-sidebar-right-guide] [data-dsh-guide-more-merged] { display: none; }
`

/**
 * The host「更多工具」card's trigger: the ONLY button in the guide root with
 * menu semantics (the entry capsules' buttons carry no aria-haspopup, and the
 * open menu's rows portal to document.body, outside this root). Returns the
 * candidate list — the caller merges only when exactly one exists.
 * @param guideRoot - the host guide root element.
 * @returns trigger buttons outside the plugin's own portal containers.
 */
/**
 * The host「更多工具」card's trigger candidates: menu-semantics buttons
 * (`aria-haspopup="menu"` + `aria-expanded`) inside the guide root, outside
 * the plugin's portal containers, AND outside the host's ENTRY CELLS — the
 * cells stay in the DOM (CSS-hidden only) and can carry their own menu
 * triggers (the terminal entry's shell picker does:
 * `dsh-client-ui-sidebar-terminal/src/client/TerminalGuide.tsx` renders
 * `aria-haspopup="menu"` inside the entry slot), so a trigger whose
 * guide-root direct-child wrapper contains the entry-slot marker is NOT the
 * card. Returns the candidate list — the caller merges only when exactly one
 * exists.
 * @param guideRoot - the host guide root element.
 * @returns trigger buttons that could be the「更多工具」card.
 */
function moreMenuTriggersOf(guideRoot: HTMLElement): Element[] {
  return [...guideRoot.querySelectorAll('button[aria-haspopup="menu"][aria-expanded]')]
    .filter(node => {
      if (node.closest('[data-dsh-guide-blocks-host]') !== null) return false
      // 入口胶囊内部的菜单按钮（终端 Shell 选择器等）不是「更多工具」卡。
      const wrapper = wrapperUnderGuideRoot(node, guideRoot)
      return wrapper !== undefined
        && wrapper.querySelector("[data-slot='sidebar.right.tab.guide.entry']") === null
    })
}

/** 最深到 guide 根直连子节点的上溯（宿主卡的包裹层 = 触发按钮的宿主侧挂点）。 */
function wrapperUnderGuideRoot(node: Element, guideRoot: HTMLElement): Element | undefined {
  let current: Element | null = node
  while (current !== null && current.parentElement !== guideRoot) current = current.parentElement
  return current !== null && current.parentElement === guideRoot ? current : undefined
}

/**
 * 宿主「更多工具」卡的隐藏/还原（合并激活 ↔ 结构识别）。识别口径：guide 根内
 * 唯一的 `button[aria-haspopup="menu"][aria-expanded]` 且不在插件自己的 portal
 * 容器里；命中唯一才给其宿主侧包裹节点打 `data-dsh-guide-more-merged` 标记
 * （注入 CSS 按标记隐藏），不唯一或合并未激活就摘掉标记还原——React 管的节点
 * 不搬不动，属性是宿主不管理的额外键，宿主重渲染不会抹掉它，识别不到时
 * **零动作**（旧宿主没有这张卡，查询为空，天然零差异）。
 * @param guideRoot - 宿主 guide 根。
 * @param ctx - 客户端上下文（合并激活判定：slot 在册 + 至少一个可触发条目）。
 */
/**
 * 已打合并标记的宿主卡包裹层。写入纪律（防 mutation 自激）：只在
 * 「未标记 → 需要标记」与「已标记 → 需要还原」两个跃迁时写 DOM，稳态下
 * 同批重评估零写入——即便观察者将来开始监听 attributes，收敛后也无事件。
 */
const mergedMarkers = new WeakSet<Element>()

function syncMoreToolsMerge(guideRoot: HTMLElement, ctx: Context): void {
  const triggers = moreMenuTriggersOf(guideRoot)
  const activate = triggers.length === 1 && guideMoreToolsActive(ctx)
  if (activate) {
    const wrapper = wrapperUnderGuideRoot(triggers[0]!, guideRoot)
    // 已标记且仍需标记：零写入（setAttribute 同值也会成为 attributes 变更，
    // 绝不做幂等重写——收敛后 sync 再多次也不产生 DOM 写）。
    if (wrapper !== undefined && !mergedMarkers.has(wrapper)) {
      wrapper.setAttribute('data-dsh-guide-more-merged', '')
      mergedMarkers.add(wrapper)
    }
    return
  }
  // 识别不到（旧宿主/结构变更/多候选）或合并未激活：摘掉自己打的标记还原
  // 宿主卡（只动本模块标记过的节点，未标记时零写入）。
  for (const node of guideRoot.querySelectorAll('[data-dsh-guide-more-merged]')) {
    if (mergedMarkers.has(node)) {
      node.removeAttribute('data-dsh-guide-more-merged')
      mergedMarkers.delete(node)
    }
  }
}

/**
 * Register the guide grouped blocks: watch the document for
 * `[data-sidebar-right-guide]` roots, keep one tagged hide-rule stylesheet in
 * `document.head` while any root exists, and portal one `GuideBlocks` per
 * root (appended to the root's END, after the host's own entry cells). A
 * replaced root unmounts its stale portal; when the last guide disappears all
 * portals unmount and the stylesheet is removed.
 * @param ctx - the client context (terminal shortcut catalog + open faces).
 * @param service - the plugin registry service the tiles enumerate.
 * @returns a disposer disconnecting the observer, unmounting every portal
 *   and removing the stylesheet.
 */
export function registerGuideBlocks(ctx: Context, service: BetterSidebarService): () => void {
  const doc = document
  /** One portal root per guide root element (identity-keyed: a replaced host
   *  root is a NEW element and gets a fresh portal; the stale one unmounts). */
  const portals = new Map<HTMLElement, Root>()
  let styleTag: HTMLStyleElement | undefined

  const ensureStyle = (): void => {
    if (styleTag?.isConnected) return
    const tag = doc.createElement('style')
    // Tagged like the sibling patches: the attribute carries the source
    // identity so the running patch is inspectable in DevTools.
    tag.setAttribute('data-dsh-guide-blocks', '')
    tag.textContent = GUIDE_BLOCKS_CSS
    doc.head.appendChild(tag)
    styleTag = tag
  }

  const removeStyle = (): void => {
    styleTag?.remove()
    styleTag = undefined
  }

  const unmountPortal = (rootElement: HTMLElement): void => {
    const root = portals.get(rootElement)
    if (root === undefined) return
    portals.delete(rootElement)
    try {
      root.unmount()
    } catch {
      // 已脱离的 root：卸载失败不影响后续挂载（start-links.tsx 同款处理）。
    }
  }

  const unmountAll = (): void => {
    for (const rootElement of [...portals.keys()]) unmountPortal(rootElement)
    // 合并还原：摘掉自己打的宿主卡标记（标记节点可能仍在文档里——guide 根
    // 没被卸载、只有插件停用的情形），宿主卡回到原样。
    for (const node of doc.querySelectorAll('[data-dsh-guide-more-merged]')) {
      node.removeAttribute('data-dsh-guide-more-merged')
    }
  }

  const sync = (): void => {
    const guideRoots = Array.from(doc.querySelectorAll<HTMLElement>('[data-sidebar-right-guide]'))
    if (guideRoots.length === 0) {
      // guide 全部消失（SPA 导走 / 面板关闭）：收掉全部 portal 与样式标签，
      // 下次 guide 出现时按需重建。已经收干净（含首次 sync 且页面无 guide）
      // 就直接返回——流式输出期间的变异批不再付 unmount/样式遍历。
      if (portals.size === 0 && styleTag === undefined) return
      unmountAll()
      removeStyle()
      return
    }
    // 宿主「更多工具」卡的隐藏/还原必须在稳态早退**之前**评估：卡片由宿主
    // React 在 portal 建立之后才提交到 DOM（首次 sync 时 moreMenuTriggersOf
    // 拿不到它），此后每次 observer 批都会再走 sync——早退前的这次重评估是
    // 卡片被追上标记的唯一时机。已挂 portal 的根才参与（分块渲染崩溃的根已
    // 走 boundary 还原流程，不再合并）；稳态零写入（见 mergedMarkers），所以
    // 这段早退前逻辑是纯读 + 跃迁才写，不会把早退的成本抬高。
    for (const rootElement of guideRoots) {
      if (portals.has(rootElement)) syncMoreToolsMerge(rootElement, ctx)
    }
    // 稳态早退：根集合与 portal 一一对应（无新根、无孤儿、每个根都有
    // portal）时什么都不用做。这是 observer 回调的绝对多数路径——宿主
    // 流式输出期间每帧的变异批在此零成本返回，不再走 portal 遍历。
    if (guideRoots.length === portals.size && guideRoots.every(rootElement => portals.has(rootElement))) return
    ensureStyle()
    // 宿主替换过 guide 根（或根已脱离文档）：旧 portal 一并卸载。
    for (const rootElement of [...portals.keys()]) {
      if (!guideRoots.includes(rootElement)) unmountPortal(rootElement)
    }
    const created: HTMLElement[] = []
    for (const rootElement of guideRoots) {
      if (portals.has(rootElement)) continue
      // 追加到 guide 根**末尾**：藏在原入口列表之后，罗盘 hero 保持在最上。
      const host = doc.createElement('div')
      host.setAttribute('data-dsh-guide-blocks-host', '')
      // 宿主 guide 根是 column + center 的 flex 容器：无宽度样式的 flex 项会
      // 收缩成 fit-content（≈最宽子元素），.container 的 width:100% 只解析到
      // 百来 px，块永远只排得下一列。显式撑满 flex 根修掉收缩根因。
      // （旧的 @container 跨行分档随「块宽按内容自适应」一起删掉了，这里不再
      // 设 container-type——没有容器查询要它当锚。）
      host.style.width = '100%'
      rootElement.appendChild(host)
      const root = createRoot(host)
      // The boundary's crash path REMOVES the hide-rule (the stock entry list
      // returns) — a crashing blocks render must never leave the start page
      // with the stock list hidden and the replacement gone (blank page).
      root.render(createElement(GuideBlocksBoundary, { onCrash: () => removeStyle() },
        createElement(GuideBlocks, { ctx, service })))
      portals.set(rootElement, root)
      created.push(rootElement)
    }
    // 新建 portal 的根在此做首次合并评估（上面的早退前一轮只覆盖已挂根）。
    for (const rootElement of created) syncMoreToolsMerge(rootElement, ctx)
  }

  // rAF 合并：宿主流式输出把 documentElement 的变异按批抛来（一帧多批），
  // 每批一次全页查询会把主线程打满。合成到每帧最多一次 sync；延迟的一帧
  // 对「装饰性入口」无感。卸载时取消未触发的帧，不留悬空回调。
  // 回退：rAF 不可用的环境（嵌入式壳/jsdom 测试环境）退 setTimeout(0)——
  // 帧合并没有了，但 sync 的收敛正确性必须保留（缺这个回退时 observer
  // 驱动的卸载/重建会以 ReferenceError 静默失效）。
  let frame: number | undefined
  const scheduleFrame = (task: () => void): number =>
    typeof requestAnimationFrame === 'function' ? requestAnimationFrame(task) : (setTimeout(task, 0) as unknown as number)
  const cancelScheduled = (handle: number): void => {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle)
    else clearTimeout(handle)
  }
  const scheduleSync = (): void => {
    if (frame !== undefined) return
    frame = scheduleFrame(() => {
      frame = undefined
      sync()
    })
  }

  const observer = new MutationObserver(scheduleSync)
  observer.observe(doc.documentElement, {
    childList: true,
    subtree: true,
  })
  sync()
  return () => {
    if (frame !== undefined) cancelScheduled(frame)
    observer.disconnect()
    unmountAll()
    removeStyle()
  }
}
