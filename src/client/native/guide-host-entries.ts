/**
 * 宿主注册表差集入口（guide-blocks.tsx「更多」块的第二个数据源）。
 *
 * 插件用自己的分块布局**替换**了宿主 Guide 起始页，并整体藏掉宿主自己渲染的
 * 入口胶囊（guide-blocks.tsx 注入的那条 display:none 规则）。插件自己的块只
 * 枚举插件 registry（service.getTabs + 合成 terminal/files tile）——于是宿主
 * 注册表里**插件 registry 没有的** guide 入口（宿主原生新工具面、其他插件注册
 * 的 tab 类型）就被藏掉了且不在任何块里。本模块把这份差集收出来：
 *
 * - 数据源是宿主的**公开服务面**，不是 DOM 扒取：`ctx.get('sidebarRightTabs')`
 *   就是宿主 GuideBody 自己读的那份清单（ui-sidebar-right index.ts 把
 *   `guideEntries` 标准源接在 `tabs.guide()` 上），两个支持版本同形——
 *   rc.5：`dsh-client-ui-sidebar-right/src/client/tab-registry.ts`
 *   `guide(): readonly SidebarRightGuideBox[]`（只含 in-force 类型的条目，已按
 *   `order` 排序）；rc.2：同包 `lib/types/client/tab-registry.d.ts:180` 同签名，
 *   `SidebarRightGuideBox` 形状一致（`{ id, order, title(), description?(),
 *   icon?: ComponentType<IconProps>, providerId, kind }`）。服务缺席 / 形状
 *   不符 / 读取抛错一律降级为空差集（「更多」块维持现状），绝不白页。
 * - 打开路径同样是宿主公开面：`ctx.get('sidebarRight').openTab(kind)`——宿主
 *   GuideBody 自己的 open 就是它（`tab.actions.openTab(kind)` 的服务侧同源），
 *   插件的终端 tile 已在用同一条路（start-links.tsx 的 terminal 分支）。命令面
 *   契约作用于「在屏会话」，无在屏会话时调用会 throw，所以先读 mounted，无会话
 *   即 no-op（与终端 tile 同款守卫），调用失败也只记日志不抛。
 * - 图标：宿主条目的 `icon` 是 `ComponentType<IconProps>`（`{size?, className?}`
 *   的函数组件，primitives props.d.ts），与插件 tile 的 `(size) => ReactNode`
 *   形状对齐方式就是 `createElement(icon, { size })`——不是 descriptor 的
 *   ReactNode 图标（那种按现有规则丢弃），这里可转换且有转换价值（保住宿主
 *   自带字形）。非函数形状一律不转（渲染交给本地崩溃边界兜底）。
 * - 归组：差集 kind **不写进** GUIDE_GROUP_DEFAULTS / assignments——
 *   `guideGroupOf` 对默认表没有的 kind 天然落「更多」（overflow），拖拽换组与
 *   `guideGroups` 三段持久化对任意 kind 字符串本来就生效，纯逻辑层零改动。
 * - 去重：registry 优先——调用方把插件已知 kind（含合成 tile）作为
 *   `knownKinds` 传入，宿主同名 kind 直接跳过，绝不出两份；差集内部同 kind
 *   出现两次（宿主允许 fallback+builtin 同 kind 共存，两份 guide 条目都在
 *   列表里）只认第一份（`guide()` 已按 order 排序，即 order 小的那个）。
 */
import { createElement, type ReactNode } from 'react'
import type { Context } from '../../context-types.ts'
import { mountedSessionId } from './surface.ts'

/** 宿主 tab 注册表的结构化探测面（只取本模块需要的成员）。 */
interface HostRegistryFace {
  /** 宿主 Guide 起始页的在册条目（`tabs.guide()`；已按 order 排序）。 */
  guide?: () => unknown
  /** 注册表低频变更通知（类型晚注册 / 卸载时打点）。 */
  subscribe?: (listener: () => void) => () => void
}

/** 宿主导航控制器的结构化探测面（只取 openTab）。 */
interface HostOpenFace {
  openTab?: (kind: string, options?: { params?: unknown }) => void
}

/** 宿主一条 guide 条目的结构化镜像（只取渲染与打开需要的成员）。 */
interface HostGuideBox {
  kind?: unknown
  title?: unknown
  description?: unknown
  icon?: unknown
}

/** 差集入口的渲染与动作（结构上等同 guide-blocks.tsx 的 GuideTile）。 */
export interface HostGuideTile {
  /** 宿主 tab kind（打开与 `data-dsh-guide-tile` 锚定都用它）。 */
  kind: string
  /** 标题（宿主 `title()`，随语言即时取值）。 */
  label: () => string
  /** 悬停说明（宿主 `description()`；缺席则不出）。 */
  description?: () => string
  /** 宿主图标组件的 size 适配（非函数形状不转，缺席则出无图 tile）。 */
  icon?: (size: number) => ReactNode
  /** 打开动作（宿主 `sidebarRight.openTab(kind)`，见 openHostGuideKind）。 */
  open: () => void
}

/** 读宿主注册表 face（缺席 / 非对象给 undefined；get 本身不抛）。 */
function registryFaceOf(ctx: Context): HostRegistryFace | undefined {
  return ctx.get('sidebarRightTabs') as HostRegistryFace | undefined
}

/**
 * 宿主图标组件 → 插件 tile 的 size 函数。只接受函数组件（宿主类型契约就是
 * `ComponentType<IconProps>`）；其余形状给 undefined（tile 无图，不猜）。
 */
function hostIconOf(icon: unknown): ((size: number) => ReactNode) | undefined {
  return typeof icon === 'function' ? (size: number) => createElement(icon as (props: { size: number }) => ReactNode, { size }) : undefined
}

/**
 * 打开一个宿主 tab kind（差集入口的点击动作）。无在屏会话时 no-op（宿主命令
 * 面按契约会 throw，hero 相位可以完全没有会话，点击不应报错）；服务缺席或
 * 调用失败记日志后放弃——打开路径是真实 API，失败只可能是会话窗口竞态。
 * @param ctx - 客户端上下文（sidebarRight 服务 + 在屏会话）。
 * @param kind - 宿主 tab kind（宿主注册表条目的 `kind` 字段）。
 */
export function openHostGuideKind(ctx: Context, kind: string): void {
  if (mountedSessionId(ctx) === undefined) return
  try {
    const face = ctx.get('sidebarRight') as HostOpenFace | undefined
    if (typeof face?.openTab !== 'function') {
      console.warn(`[dsh-better-sidebar] host guide entry "${kind}" cannot open: sidebarRight.openTab unavailable`)
      return
    }
    face.openTab(kind, {})
  } catch (error) {
    // 会话切换窗口 / 宿主 store 未铸成的竞态：与终端 tile 同款处理，只记不抛。
    console.warn(`[dsh-better-sidebar] host guide entry "${kind}" failed to open:`, error)
  }
}

/**
 * 收集宿主注册表里插件 registry 没有的 guide 入口（差集）。
 *
 * 任何失败都降级为空数组（「更多」块维持现状）：服务缺席（旧组合未挂或更老
 * 宿主）、`guide` 不是函数、`guide()` 抛错、单条形状不符（该条跳过并记日志）。
 * @param ctx - 客户端上下文（sidebarRightTabs 服务）。
 * @param knownKinds - 插件侧已覆盖的 kind 全集（合成 terminal/files tile +
 *   registry 描述符 id）；宿主同名 kind 跳过，registry 优先。
 * @returns 差集入口，保持宿主 `guide()` 的顺序（已按 order 排序）。
 */
export function collectHostGuideTiles(ctx: Context, knownKinds: ReadonlySet<string>): HostGuideTile[] {
  let raw: unknown
  try {
    const face = registryFaceOf(ctx)
    if (face === undefined || typeof face.guide !== 'function') return []
    raw = face.guide()
  } catch (error) {
    // 宿主注册表读取失败（HMR 重载窗口等）：差集降级为空，不打扰起始页。
    console.warn('[dsh-better-sidebar] host guide entries unavailable — skipping the difference set:', error)
    return []
  }
  if (!Array.isArray(raw)) return []
  const tiles: HostGuideTile[] = []
  const seen = new Set<string>()
  for (const box of raw as HostGuideBox[]) {
    const kind = box?.kind
    if (typeof kind !== 'string' || kind === '' || knownKinds.has(kind) || seen.has(kind)) continue
    if (typeof box.title !== 'function') {
      console.warn(`[dsh-better-sidebar] host guide entry "${kind}" has no callable title — skipped`)
      continue
    }
    seen.add(kind)
    const title = box.title as () => string
    const description = typeof box.description === 'function' ? (box.description as () => string) : undefined
    const icon = hostIconOf(box.icon)
    tiles.push({
      kind,
      label: title,
      ...(description !== undefined ? { description } : {}),
      ...(icon !== undefined ? { icon } : {}),
      open: () => { openHostGuideKind(ctx, kind) },
    })
  }
  return tiles
}

/**
 * 订阅宿主注册表变更（类型晚注册 / 卸载时让「更多」块跟上）。服务缺席或
 * `subscribe` 不是函数时返回 undefined（调用方按可缺省处理——旧宿主 / 更早
 * 版本没有这份面时，块仍按挂载时的快照渲染，行为同现状）。
 * @param ctx - 客户端上下文。
 * @param listener - 注册表变更打点（与插件 registry 订阅同一重渲染通道）。
 * @returns 取消订阅的 disposer；无可订阅面时 undefined。
 */
export function subscribeHostGuide(ctx: Context, listener: () => void): (() => void) | undefined {
  try {
    const face = registryFaceOf(ctx)
    return typeof face?.subscribe === 'function' ? face.subscribe(listener) : undefined
  } catch {
    return undefined
  }
}
