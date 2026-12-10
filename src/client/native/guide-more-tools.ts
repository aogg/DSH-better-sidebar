/**
 * 宿主「更多工具」卡片的收编数据源（guide-blocks.tsx「更多」块的第三个数据源）。
 *
 * 用户诉求：宿主 Guide 起始页在罗盘之下有一张「更多工具」卡片（由宿主的
 * `sidebar.right.tab.guide.actions` slot 驱动，仅当该 slot 有注册项时渲染，
 * 见 dsh-client-ui-sidebar-right GuideBody 的 `entryActions`/`hasEntryActions`），
 * 插件自己的四块布局又渲染了一个「更多」块——同一页出现两个割裂的「更多」。
 * 本模块把卡片里的**条目**收进插件的「更多」块，并让 sync 把宿主卡片藏掉。
 *
 * 技术路径（C：自建 tile 直呼宿主真实动作；A 搬 DOM、B 渲染 slot 落选）：
 * - B 落选证据：`sidebar.right.tab.guide.actions` 的渲染走 ui-renderer 的
 *   SlotRenderer，`useHost()` 的 HostContext 是 ui-renderer 模块私有 React
 *   context，在渲染树之外取值为 null 直接抛 "slot machinery rendered outside
 *   the installed renderer tree"；而本插件的分块渲染在自己的 `createRoot`
 *   容器里（guide-blocks.tsx 的 portal host），天然在该树之外。且该 slot 的
 *   owner props（entries/onOpen/onPinnedChange/onDismiss）是宿主
 *   GuideMoreMenu 内部闭包，外部渲染方给不出。
 * - A 落选证据：宿主卡是宿主 React 树管理的节点（新 primitives 的 Menu 把
 *   anchor 作为子元素内联渲染：`children: [anchor, portal ? createPortal(list, body) : list]`）。
 *   把它搬进插件容器后，宿主卸载/结构性更新会对该节点执行
 *   `parent.removeChild(node)`，而节点实际父级已变 → NotFoundError → 宿主
 *   提交阶段崩溃（guide 页随 tab 切换卸载是常态路径）。改用「结构识别 + 标记
 *   属性 + 注入 CSS 隐藏宿主卡」，React 管理的节点留在原地，零搬运风险。
 * - 条目与动作来自 entry-customization 的公开注入面（其源码
 *   `dsh-client-ui-entry-customization/src/client/index.ts`）：
 *   · 插件浏览 = `ctx.get('productAnalytics')?.track('more_menu_item_click',
 *     { region: 'rightbar', action: 'browse_plugins' })` +
 *     `ctx.get('pluginNavigation')?.openList()`（plugin-manager 的公开导航面，
 *     "Open the Plugins main list"；宿主行也只在 pluginNavigation 在场时显示）；
 *   · 创建插件 = track + `ctx.uiWorkspace.startSession(undefined, {
 *     agentPreset: 'cordis', prompt: t('createPrompt.rightbar'),
 *     whenDraftExists: 'append' })`（文案取自宿主 entryCustomization 词典的
 *     同一键，经 ctx.locale.bind 读取——两版 client-locale 都有 bind）。
 *   点击行为与宿主行逐字对齐（含埋点），不出现点了没反应的入口。
 *
 * 双版本（0.2.0-rc.2 零差异）：
 * - rc.2 的 sidebar-right 不声明 `sidebar.right.tab.guide.actions`（旧包
 *   lib/types 与 lib/client.js 均无该字串），总闸「slot 在册条目数 > 0」在
 *   旧宿主上恒为 false → 不出 tile、不藏任何节点，渲染零差异；
 * - 服务/词典探测全部结构化（`typeof x === 'function'` / bind 出的文案
 *   不是字符串即视为缺席），任一动作不可靠触发就**不出对应 tile**。
 *
 * 宿主卡识别（只在合并激活时用于隐藏，识别不到零动作）：guide 根内唯一一个
 * `button[aria-haspopup="menu"][aria-expanded]`（入口胶囊的按钮没有
 * aria-haspopup；菜单列表打开时 portal 到 body，不在 guide 根内），且不在
 * 插件自己的 portal 容器内；命中唯一才给其宿主侧包裹节点打
 * `data-dsh-guide-more-merged` 标记（由本模块注入的第二条 CSS 规则隐藏），
 * 不唯一/不激活就摘掉标记还原——React 管的节点不动，绝无搬错。
 */
import { createElement, type ReactNode } from 'react'
import { IconPluginPinwheelOutlineRegular, IconPlusOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Context } from '../../context-types.ts'

/** 「更多工具」actions slot 的名字（宿主 GuideBody 的 children 声明）。 */
const GUIDE_ACTIONS_SLOT = 'sidebar.right.tab.guide.actions'

/** 宿主 entry-customization 的词典命名空间（文案与创建提示词的来源）。 */
const ENTRY_CUSTOMIZATION_NS = 'entryCustomization'

/** slots 服务的结构化探测面（只取本模块需要的成员；旧宿主可缺任一成员）。 */
interface SlotsProbeFace {
  entriesOfSlot?: (key: string) => unknown[]
  subscribe?: (key: string, listener: () => void) => () => void
}

/** 服务探测面（productAnalytics / pluginNavigation / uiWorkspace 的所需成员）。 */
interface AnalyticsFace {
  track?: (event: string, payload: Record<string, unknown>) => void
}
interface PluginNavigationFace {
  openList?: () => void
}
interface UiWorkspaceFace {
  startSession?: (workspaceId?: unknown, options?: {
    agentPreset?: string
    prompt?: string
    whenDraftExists?: 'append' | 'replace' | string
  }) => void
}

/** 差集 tile 的渲染与动作（结构上等同 guide-blocks.tsx 的 GuideTile）。 */
export interface GuideMoreTile {
  /** 合成 kind（`data-dsh-guide-tile` 锚与持久化键；不与真实 tab kind 重叠）。 */
  kind: string
  /** 标题（宿主 entryCustomization 词典同键，随语言即时取值）。 */
  label: () => string
  /** 打开动作（与宿主行逐字对齐：埋点 + 公开服务调用）。 */
  open: () => void
}

/** 读 slots 服务探测面（测试假体/旧宿主缺面时给 undefined）。 */
function slotsFaceOf(ctx: Context): SlotsProbeFace | undefined {
  return ctx.get('slots') as SlotsProbeFace | undefined
}

/**
 * 总闸：宿主「更多工具」卡片是否在渲染（actions slot 有在册条目）。rc.2 不
 * 声明该 slot → 恒 false → 本模块整体零差异。任何读取失败按无卡处理。
 */
function slotRegistered(ctx: Context): boolean {
  try {
    const face = slotsFaceOf(ctx)
    if (face === undefined || typeof face.entriesOfSlot !== 'function') return false
    return face.entriesOfSlot(GUIDE_ACTIONS_SLOT).length > 0
  } catch {
    return false
  }
}

/**
 * 绑定宿主 entry-customization 词典（tile 文案与创建提示词的来源）。宿主
 * translate 对缺键/缺命名空间回退返回**键名本身**（LocaleRuntime.translate:
 * `lookup(ns,key,chain) ?? lookup('common',…) ?? key`），所以词典在场的探测
 * 是「词条 ≠ 键名」：`entryCustomization` 未装载时 `create` 探测返回键名 →
 * 视为缺席（返回 undefined，对应 tile 全部不出——宿主卡由 entry-customization
 * 自己驱动，它不在场时卡片也不渲染，零差异）。
 */
function bindEntryCustomization(ctx: Context): ((key: string) => string) | undefined {
  try {
    const locale = ctx.get('locale') as { bind?: (ns: string) => (key: string, params?: Record<string, string | number>) => unknown } | undefined
    const translate = typeof locale?.bind === 'function' ? locale.bind(ENTRY_CUSTOMIZATION_NS) : undefined
    if (typeof translate !== 'function') return undefined
    // 词典在场探测：宿主 translate 的兜底是回键名（命名空间未注册的形状），
    // 词条必须是非键名字符串才算在场。
    const probe = translate('create')
    if (typeof probe !== 'string' || probe === 'create') return undefined
    return translate as (key: string) => string
  } catch {
    return undefined
  }
}

/** 埋点（宿主行同款事件与负载；服务/方法缺席即跳过，失败只记日志）。 */
function trackMoreClick(ctx: Context, action: 'browse_plugins' | 'create_plugin'): void {
  try {
    (ctx.get('productAnalytics') as AnalyticsFace | undefined)?.track?.('more_menu_item_click', { region: 'rightbar', action })
  } catch (error) {
    console.warn('[dsh-better-sidebar] guide more-tools analytics failed:', error)
  }
}

/**
 * 收集「更多工具」卡片的条目（每条都可真实触发，触发不了就不出该条）。
 * @param ctx - 客户端上下文（slots / locale / pluginNavigation / uiWorkspace / productAnalytics）。
 * @returns 可执行条目，顺序与宿主卡一致：先「插件浏览」后「创建插件」。
 */
export function collectGuideMoreTiles(ctx: Context): GuideMoreTile[] {
  if (!slotRegistered(ctx)) return []
  const translate = bindEntryCustomization(ctx)
  // 词典缺席（entry-customization 未装载）：两条 tile 的文案与提示词都来自它，
  // 整组不出——宿主卡此时同样不渲染（行由它注册），零差异。
  if (translate === undefined) return []
  const tiles: GuideMoreTile[] = []
  // 插件浏览：宿主行仅在 pluginNavigation 在场时渲染，镜像同一道闸。
  const pluginNavigation = ctx.get('pluginNavigation') as PluginNavigationFace | undefined
  if (typeof pluginNavigation?.openList === 'function') {
    const openList = pluginNavigation.openList.bind(pluginNavigation)
    tiles.push({
      kind: 'more-plugins',
      label: () => translate('install'),
      open: () => {
        trackMoreClick(ctx, 'browse_plugins')
        try {
          openList()
        } catch (error) {
          console.warn('[dsh-better-sidebar] guide more-tools browse failed:', error)
        }
      },
    })
  }
  // 创建插件：需要 uiWorkspace 面与宿主同键的创建提示词（键名回退 = 词条
  // 缺席，不可用即不出）。
  const uiWorkspace = ctx.get('uiWorkspace') as UiWorkspaceFace | undefined
  if (typeof uiWorkspace?.startSession === 'function') {
    const prompt = translate('createPrompt.rightbar')
    if (typeof prompt === 'string' && prompt !== '' && prompt !== 'createPrompt.rightbar') {
      const startSession = uiWorkspace.startSession.bind(uiWorkspace)
      tiles.push({
        kind: 'more-create',
        label: () => translate('create'),
        open: () => {
          trackMoreClick(ctx, 'create_plugin')
          try {
            startSession(undefined, { agentPreset: 'cordis', prompt, whenDraftExists: 'append' })
          } catch (error) {
            console.warn('[dsh-better-sidebar] guide more-tools create failed:', error)
          }
        },
      })
    }
  }
  return tiles
}

/** 差集 tile 的图标（与宿主行同款 primitives 字形，size 函数形态）。 */
export function guideMoreTileIcon(kind: string): ((size: number) => ReactNode) | undefined {
  if (kind === 'more-plugins') return (size: number) => createElement(IconPluginPinwheelOutlineRegular, { size })
  if (kind === 'more-create') return (size: number) => createElement(IconPlusOutlineRegular, { size })
  return undefined
}

/**
 * 合并是否激活（宿主卡隐藏的依据）：actions slot 在册 **且** 至少有一个可
 * 真实触发的条目——两者都成立才允许藏宿主卡，否则还原（宁可两个「更多」
 * 短暂同屏，也不出点了没反应的空块）。
 */
export function guideMoreToolsActive(ctx: Context): boolean {
  return collectGuideMoreTiles(ctx).length > 0
}

/**
 * 订阅 actions slot 的注册变更（entry-customization 装载/卸载时让 tile 跟
 * 随）。face 缺席（旧宿主/测试假体）返回 undefined，可缺省。
 */
export function subscribeGuideMoreTools(ctx: Context, listener: () => void): (() => void) | undefined {
  try {
    const face = slotsFaceOf(ctx)
    return typeof face?.subscribe === 'function' ? face.subscribe(GUIDE_ACTIONS_SLOT, listener) : undefined
  } catch {
    return undefined
  }
}
