/**
 * Unit tests for the host「更多工具」card merge (src/client/native/guide-more-tools.ts)：
 * 「更多」块里的一条「更多工具」入口——点击弹出二级菜单（行=插件浏览/创建
 * 插件），动作直呼宿主真实服务面，文案取宿主词典同键，埋点同款。
 *
 * 双版本零差异锚：rc.2 的 sidebar-right 不声明
 * `sidebar.right.tab.guide.actions` → 总闸 `entriesOfSlot(...).length > 0`
 * 恒 false → 无入口、不隐藏宿主节点。
 */
import { describe, expect, it, vi } from 'vitest'
import { collectGuideMoreMenu, guideMoreToolsActive, subscribeGuideMoreTools } from '../src/client/native/guide-more-tools.ts'
import { GUIDE_MORE_TOOLS_KIND } from '../src/client/native/guide-more-tools.ts'
import type { Context } from '../src/context-types.ts'

/** actions slot 在册一条 + 全套服务在场的 fake ctx。 */
function ctxWith(overrides: {
  actionsEntries?: number
  pluginNavigation?: unknown
  uiWorkspace?: unknown
  productAnalytics?: unknown
  /** 命名空间 → 词典（缺席键回退键名，镜像宿主 translate 兜底）。 */
  dictionaries?: Record<string, Record<string, string>>
  slots?: unknown
} = {}): Context {
  const entries = overrides.actionsEntries ?? 1
  const slots = overrides.slots !== undefined
    ? overrides.slots
    : { entriesOfSlot: (key: string) => (key === 'sidebar.right.tab.guide.actions' ? Array.from({ length: entries }) : []) }
  const dictionaries = overrides.dictionaries
  const locale = {
    bind: (ns: string) => (key: string) => dictionaries?.[ns]?.[key] ?? key,
  }
  return {
    get: (name: string) => {
      if (name === 'slots') return slots
      if (name === 'locale') return locale
      if (name === 'pluginNavigation') return overrides.pluginNavigation
      if (name === 'uiWorkspace') return overrides.uiWorkspace
      if (name === 'productAnalytics') return overrides.productAnalytics
      return undefined
    },
  } as unknown as Context
}

/** 宿主两本词典（sidebarRight 的入口名 + entryCustomization 的行文案/提示词）。 */
const DICTIONARIES = {
  sidebarRight: { 'tab.guide.more': '更多工具' },
  entryCustomization: {
    install: '浏览更多插件',
    create: '创建你的插件',
    'createPrompt.rightbar': '创建一个带右侧栏入口的 DSH 插件。',
  },
}

/** 全套服务在场的 ctx：pluginNavigation/uiWorkspace/埋点均为间谍。 */
function fullCtx() {
  const openList = vi.fn()
  const startSession = vi.fn()
  const track = vi.fn()
  const ctx = ctxWith({
    pluginNavigation: { openList },
    uiWorkspace: { startSession },
    productAnalytics: { track },
    dictionaries: DICTIONARIES,
  })
  return { ctx, openList, startSession, track }
}

describe('collectGuideMoreMenu', () => {
  it('slot 在册 + 服务在场：单条「更多工具」入口，四格图标 + 宿主同款文案，两行菜单', () => {
    const { ctx } = fullCtx()
    const entry = collectGuideMoreMenu(ctx)
    expect(entry).not.toBeUndefined()
    expect(entry?.kind).toBe(GUIDE_MORE_TOOLS_KIND)
    // 入口名来自宿主 sidebarRight 词典的 tab.guide.more。
    expect(entry?.label).toBe('更多工具')
    // 四格图标：size 感 SVG（宿主 GuideMoreIcon artwork 的复刻）。
    expect(typeof entry?.icon).toBe('function')
    const glyph = entry?.icon(20)
    expect(glyph).not.toBeNull()
    // 菜单行：插件浏览在前、创建插件在后，文案取宿主 entryCustomization 词典。
    const items = entry?.items() ?? []
    expect(items.map(item => item.id)).toEqual(['more-plugins', 'more-create'])
    expect(items[0]?.label).toBe('浏览更多插件')
    expect(items[1]?.label).toBe('创建你的插件')
    // 行图标已是要渲染的 ReactNode（宿主行同款 primitives 字形）。
    expect(items[0]?.icon).not.toBeNull()
  })

  it('菜单行动作逐字对齐宿主行：埋点 + openList / startSession(undefined,{agentPreset,prompt,whenDraftExists})', () => {
    const { ctx, openList, startSession, track } = fullCtx()
    const items = collectGuideMoreMenu(ctx)?.items() ?? []
    items[0]?.onSelect()
    expect(track).toHaveBeenCalledWith('more_menu_item_click', { region: 'rightbar', action: 'browse_plugins' })
    expect(openList).toHaveBeenCalledTimes(1)
    items[1]?.onSelect()
    expect(track).toHaveBeenLastCalledWith('more_menu_item_click', { region: 'rightbar', action: 'create_plugin' })
    expect(startSession).toHaveBeenCalledWith(undefined, {
      agentPreset: 'cordis',
      prompt: '创建一个带右侧栏入口的 DSH 插件。',
      whenDraftExists: 'append',
    })
  })

  it('actions slot 未在册（rc.2 形态）：undefined（零差异总闸）', () => {
    const empty = ctxWith({ actionsEntries: 0, pluginNavigation: { openList: vi.fn() }, uiWorkspace: { startSession: vi.fn() }, dictionaries: DICTIONARIES })
    expect(collectGuideMoreMenu(empty)).toBeUndefined()
    expect(collectGuideMoreMenu(ctxWith({ slots: {}, pluginNavigation: { openList: vi.fn() }, uiWorkspace: { startSession: vi.fn() }, dictionaries: DICTIONARIES }))).toBeUndefined()
    expect(collectGuideMoreMenu(ctxWith({ slots: null, pluginNavigation: { openList: vi.fn() }, uiWorkspace: { startSession: vi.fn() }, dictionaries: DICTIONARIES }))).toBeUndefined()
  })

  it('entryCustomization 词典缺席：undefined（宿主卡此时也不渲染，零差异）', () => {
    // 宿主 translate 对缺命名空间回退返回键名本身 → 词典在场的探测失败。
    const keyFallback = ctxWith({
      pluginNavigation: { openList: vi.fn() },
      uiWorkspace: { startSession: vi.fn() },
      dictionaries: { sidebarRight: DICTIONARIES.sidebarRight },
    })
    expect(collectGuideMoreMenu(keyFallback)).toBeUndefined()
  })

  it('pluginNavigation 缺席：菜单只剩「创建插件」一行（镜像宿主行的在场门控）', () => {
    const ctx = ctxWith({
      uiWorkspace: { startSession: vi.fn() },
      dictionaries: DICTIONARIES,
    })
    const items = collectGuideMoreMenu(ctx)?.items() ?? []
    expect(items.map(item => item.id)).toEqual(['more-create'])
  })

  it('uiWorkspace 缺席：菜单只剩「插件浏览」一行（不出点不动的入口）', () => {
    const ctx = ctxWith({
      pluginNavigation: { openList: vi.fn() },
      dictionaries: DICTIONARIES,
    })
    const items = collectGuideMoreMenu(ctx)?.items() ?? []
    expect(items.map(item => item.id)).toEqual(['more-plugins'])
  })

  it('宿主右栏词典缺席：入口名回退插件词典（guideMoreTools 键）', () => {
    const ctx = ctxWith({
      pluginNavigation: { openList: vi.fn() },
      uiWorkspace: { startSession: vi.fn() },
      dictionaries: { entryCustomization: DICTIONARIES.entryCustomization },
    })
    const entry = collectGuideMoreMenu(ctx)
    expect(entry?.label.length ?? 0).toBeGreaterThan(0)
    expect(entry?.label).not.toBe('tab.guide.more')
  })

  it('动作抛错只记日志不外抛（点击不炸页面）', () => {
    const ctx = ctxWith({
      pluginNavigation: { openList: () => { throw new Error('navigation race') } },
      uiWorkspace: { startSession: () => { throw new Error('workspace race') } },
      productAnalytics: { track: () => { throw new Error('analytics down') } },
      dictionaries: DICTIONARIES,
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const items = collectGuideMoreMenu(ctx)?.items() ?? []
      expect(() => items[0]?.onSelect()).not.toThrow()
      expect(() => items[1]?.onSelect()).not.toThrow()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('guideMoreToolsActive / subscribeGuideMoreTools', () => {
  it('active = slot 在册且入口可用（词典 + 至少一行可触发）', () => {
    const { ctx } = fullCtx()
    expect(guideMoreToolsActive(ctx)).toBe(true)
    expect(guideMoreToolsActive(ctxWith({ actionsEntries: 0, dictionaries: DICTIONARIES }))).toBe(false)
    expect(guideMoreToolsActive(ctxWith({}))).toBe(false)
  })

  it('订阅走 slots face 且可缺省', () => {
    const listener = vi.fn()
    const unsubscribe = vi.fn()
    const calls: Array<[string, () => void]> = []
    const ctx = ctxWith({
      slots: { entriesOfSlot: () => [{}], subscribe: (key: string, fn: () => void) => { calls.push([key, fn]); return unsubscribe } },
      dictionaries: DICTIONARIES,
    })
    const dispose = subscribeGuideMoreTools(ctx, listener)
    expect(typeof dispose).toBe('function')
    expect(calls[0]?.[0]).toBe('sidebar.right.tab.guide.actions')
    calls[0]?.[1]()
    expect(listener).toHaveBeenCalled()
    dispose?.()
    expect(unsubscribe).toHaveBeenCalled()
  })
})
