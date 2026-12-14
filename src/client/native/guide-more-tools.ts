/**
 * 宿主「更多工具」卡片的收编入口（guide-blocks.tsx「更多」块的数据源之一，
 * 二级菜单形态）。
 *
 * 用户诉求：「更多」块里有一条**「更多工具」**入口（宿主卡的四格图标 + 宿主
 * 同款文案），点击它弹出**二级菜单**——菜单内容与宿主原卡完全一致（当前的
 * 两行：插件浏览、创建插件，含埋点与真实动作），宿主原生那张卡继续隐藏。
 *
 * 动作来自 entry-customization 的公开注入面（其源码
 * `dsh-client-ui-entry-customization/src/client/index.ts`，逐字对齐）：
 * - 插件浏览 = `ctx.get('productAnalytics')?.track('more_menu_item_click',
 *   { region: 'rightbar', action: 'browse_plugins' })` +
 *   `ctx.get('pluginNavigation')?.openList()`（plugin-manager 公开导航面，
 *   "Open the Plugins main list"；宿主行只在 pluginNavigation 在场时显示，
 *   本处镜像同一道闸）；
 * - 创建插件 = track + `ctx.uiWorkspace.startSession(undefined, {
 *   agentPreset: 'cordis', prompt: t('createPrompt.rightbar'),
 *   whenDraftExists: 'append' })`。
 * 文案取宿主词典同键：条目名/提示词来自 `entryCustomization` 命名空间
 * （install / create / createPrompt.rightbar），入口名「更多工具」来自
 * `sidebarRight` 命名空间的 `tab.guide.more`（宿主卡自己的文案键），两者都
 * 经 `ctx.locale.bind` 读取、不硬编码；宿主命名空间缺席时回退插件词典的
 * `guideMoreTools` 键。
 *
 * 菜单交互在 guide-blocks.tsx 用 primitives 的 `Menu`（portal + 既有
 * menu-anchor 双代锚点）实现：点入口打开、点菜单项执行并关闭、点外部/Esc
 * 关闭（Menu 自带 onClose 语义），与宿主卡行为对齐。
 *
 * 双版本（0.2.0-rc.2 零差异）：rc.2 的 sidebar-right 不声明
 * `sidebar.right.tab.guide.actions`（旧包 lib/types 与 lib/client.js 均无该
 * 字串），总闸「slot 在册条目数 > 0」在旧宿主恒为 false → 不出入口、不藏
 * 任何节点，渲染零差异。词典/服务探测全部结构化：宿主 translate 对缺键回退
 * 返回**键名本身**（LocaleRuntime.translate 的 `?? key` 兜底），词条等于键名
 * 即视为缺席；任一动作不可靠触发就不出对应菜单行。
 *
 * 图标：入口用宿主那张卡的四格 artwork（`GuideMoreIcon` 的四条 path 原样
 * 复刻、改为 size 感与 currentColor）——宿主组件本体不可运行时导入（其
 * `./src/*` 子路径不在客户端模块表的 graph row 里，require 会 miss；且 rc.2
 * 没有它），复刻是唯一两版都成立的方式；菜单行用与宿主行同款的 primitives
 * 字形（plugin-pinwheel / plus）。
 */
import { createElement, type ReactNode } from 'react'
import { IconPluginPinwheelOutlineRegular, IconPlusOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Context } from '../../context-types.ts'
import { t } from '../locales.ts'

/** 「更多工具」actions slot 的名字（宿主 GuideBody 的 children 声明）。 */
const GUIDE_ACTIONS_SLOT = 'sidebar.right.tab.guide.actions'

/** 宿主 entry-customization 的词典命名空间（行文案与创建提示词的来源）。 */
const ENTRY_CUSTOMIZATION_NS = 'entryCustomization'

/** 宿主右栏词典命名空间（「更多工具」入口名 tab.guide.more 的来源）。 */
const SIDEBAR_RIGHT_NS = 'sidebarRight'

/** 入口的合成 kind（`data-dsh-guide-tile` 锚与持久化键；不与真实 tab kind 重叠）。 */
export const GUIDE_MORE_TOOLS_KIND = 'more-tools'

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

/** 绑定词典后的读取面（键名字符串；缺席键由调用方按回退键名识别）。 */
type BoundTranslate = (key: string) => string

/** 二级菜单的一行（渲染 + 动作；icon 已是可直接渲染的 ReactNode）。 */
export interface GuideMoreMenuItem {
  id: 'more-plugins' | 'more-create'
  label: string
  icon: ReactNode
  onSelect(): void
}

/** 「更多工具」入口的渲染与菜单描述（结构上等同 guide-blocks.tsx 的 GuideTile + menu）。 */
export interface GuideMoreMenuEntry {
  kind: 'more-tools'
  label: string
  icon: (size: number) => ReactNode
  /** 每次打开菜单现取（文案随语言、门控随服务在场即时生效）。 */
  items(): GuideMoreMenuItem[]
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
 * 绑定一个命名空间并验证词典在场。宿主 translate 对缺键/缺命名空间回退返回
 * **键名本身**（LocaleRuntime.translate: `lookup(ns,key,chain) ?? … ?? key`），
 * 所以「探测键取回非键名字符串」才算在场；否则返回 undefined。
 */
function bindDictionary(ctx: Context, ns: string, probeKey: string): BoundTranslate | undefined {
  try {
    const locale = ctx.get('locale') as { bind?: (target: string) => (key: string, params?: Record<string, string | number>) => unknown } | undefined
    const translate = typeof locale?.bind === 'function' ? locale.bind(ns) : undefined
    if (typeof translate !== 'function') return undefined
    const probe = translate(probeKey)
    if (typeof probe !== 'string' || probe === probeKey) return undefined
    return translate as BoundTranslate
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
 * 宿主那张卡的四格 artwork：复刻 `GuideMoreIcon` 的四条 path（三小格 + 加号
 * 格），改为 size 感与 currentColor（随插件 tile 的文字色，主题跟随）。
 */
function moreToolsGlyph(size: number): ReactNode {
  return createElement('svg', {
    width: size,
    height: size,
    viewBox: '0 0 22 22',
    fill: 'none',
    xmlns: 'http://www.w3.org/2000/svg',
    stroke: 'currentColor',
    strokeWidth: 1.38181,
    'aria-hidden': true,
    focusable: false,
  },
    createElement('path', { d: 'M5.45873 5.04102H7.90157C8.57615 5.04102 9.123 5.58787 9.123 6.26244V8.70528C9.123 9.37986 8.57615 9.92671 7.90157 9.92671H5.45873C4.78415 9.92671 4.2373 9.37986 4.2373 8.70528V6.26244C4.2373 5.58787 4.78415 5.04102 5.45873 5.04102Z' }),
    createElement('path', { d: 'M5.45873 12.9805H7.90157C8.57615 12.9805 9.123 13.5273 9.123 14.2019V16.6447C9.123 17.3193 8.57615 17.8662 7.90157 17.8662H5.45873C4.78415 17.8662 4.2373 17.3193 4.2373 16.6447V14.2019C4.2373 13.5273 4.78415 12.9805 5.45873 12.9805Z' }),
    createElement('path', { d: 'M13.3992 12.9805H15.842C16.5166 12.9805 17.0634 13.5273 17.0634 14.2019V16.6447C17.0634 17.3193 16.5166 17.8662 15.842 17.8662H13.3992C12.7246 17.8662 12.1777 17.3193 12.1777 16.6447V14.2019C12.1777 13.5273 12.7246 12.9805 13.3992 12.9805Z' }),
    createElement('path', { d: 'M15.0692 3.86523V6.91879M15.0692 6.91879V9.97235M15.0692 6.91879H12.0156M15.0692 6.91879H18.1227' }),
  )
}

/**
 * 收集「更多工具」二级菜单入口（不可用即 undefined，调用方零渲染）。
 *
 * 门控逐层：actions slot 在册（rc.2 无 → undefined）→ entryCustomization
 * 词典在场（行文案与提示词的来源；宿主卡由它驱动，它不在场时卡也不渲染）→
 * 入口名可解析（宿主 sidebarRight 词典的 `tab.guide.more`，缺席回退插件
 * 词典同义键）→ 至少一行动作可真实触发。
 * @param ctx - 客户端上下文（slots / locale / pluginNavigation / uiWorkspace / productAnalytics）。
 * @returns 入口描述；不可用为 undefined。
 */
export function collectGuideMoreMenu(ctx: Context): GuideMoreMenuEntry | undefined {
  if (!slotRegistered(ctx)) return undefined
  const entryWords = bindDictionary(ctx, ENTRY_CUSTOMIZATION_NS, 'create')
  // 行词典缺席（entry-customization 未装载）：宿主卡此时也不渲染，零差异。
  if (entryWords === undefined) return undefined
  // 入口名：宿主右栏词典的 tab.guide.more；缺席回退插件词典的同义键。
  const hostLabel = bindDictionary(ctx, SIDEBAR_RIGHT_NS, 'tab.guide.more')
  const label = hostLabel !== undefined ? hostLabel('tab.guide.more') : t('guideMoreTools')

  const items = (): GuideMoreMenuItem[] => {
    const rows: GuideMoreMenuItem[] = []
    const pluginNavigation = ctx.get('pluginNavigation') as PluginNavigationFace | undefined
    if (typeof pluginNavigation?.openList === 'function') {
      const openList = pluginNavigation.openList.bind(pluginNavigation)
      rows.push({
        id: 'more-plugins',
        label: entryWords('install'),
        icon: createElement(IconPluginPinwheelOutlineRegular, { size: 16 }),
        onSelect: () => {
          trackMoreClick(ctx, 'browse_plugins')
          try {
            openList()
          } catch (error) {
            console.warn('[dsh-better-sidebar] guide more-tools browse failed:', error)
          }
        },
      })
    }
    const uiWorkspace = ctx.get('uiWorkspace') as UiWorkspaceFace | undefined
    if (typeof uiWorkspace?.startSession === 'function') {
      const prompt = entryWords('createPrompt.rightbar')
      if (typeof prompt === 'string' && prompt !== '' && prompt !== 'createPrompt.rightbar') {
        const startSession = uiWorkspace.startSession.bind(uiWorkspace)
        rows.push({
          id: 'more-create',
          label: entryWords('create'),
          icon: createElement(IconPlusOutlineRegular, { size: 16 }),
          onSelect: () => {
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
    return rows
  }

  return { kind: GUIDE_MORE_TOOLS_KIND, label, icon: moreToolsGlyph, items }
}

/**
 * 合并是否激活（宿主卡隐藏的依据）：入口可用（slot 在册、词典在场、至少一行
 * 可真实触发）——否则还原宿主卡（宁可两个「更多」短暂同屏，也不藏掉一个还有
 * 内容的卡）。
 */
export function guideMoreToolsActive(ctx: Context): boolean {
  return collectGuideMoreMenu(ctx) !== undefined
}

/**
 * 订阅 actions slot 的注册变更（entry-customization 装载/卸载时让入口跟随）。
 * face 缺席（旧宿主/测试假体）返回 undefined，可缺省。
 */
export function subscribeGuideMoreTools(ctx: Context, listener: () => void): (() => void) | undefined {
  try {
    const face = slotsFaceOf(ctx)
    return typeof face?.subscribe === 'function' ? face.subscribe(GUIDE_ACTIONS_SLOT, listener) : undefined
  } catch {
    return undefined
  }
}
