/**
 * Unit tests for the host「更多工具」card merge (src/client/native/guide-more-tools.ts)：
 * 把宿主 `sidebar.right.tab.guide.actions` 卡片里的条目（插件浏览/创建插件）
 * 收进插件「更多」块——自建 tile 直呼宿主真实动作（pluginNavigation.openList /
 * uiWorkspace.startSession），文案取宿主 entryCustomization 词典同键，埋点同款。
 *
 * 双版本零差异锚：rc.2 的 sidebar-right 不声明该 slot → 总闸
 * `entriesOfSlot('sidebar.right.tab.guide.actions').length > 0` 恒 false →
 * 无 tile、不合并；任一动作不可靠触发就不出对应 tile。
 */
import { describe, expect, it, vi } from 'vitest'
import { collectGuideMoreTiles, guideMoreTileIcon, guideMoreToolsActive, subscribeGuideMoreTools } from '../src/client/native/guide-more-tools.ts'
import type { Context } from '../src/context-types.ts'

/** actions slot 在册一条 + 全套服务在场的 fake ctx。 */
function ctxWith(overrides: {
  actionsEntries?: number
  pluginNavigation?: unknown
  uiWorkspace?: unknown
  productAnalytics?: unknown
  locale?: unknown
  /** 显式传 null = slots 服务缺席（get('slots') 返回 undefined）；传对象 = 自定 face；不传 = 标准假面。 */
  slotsFace?: unknown
} = {}): Context {
  const entries = overrides.actionsEntries ?? 1
  const slotsAbsent = overrides.slotsFace === null
  const slots = overrides.slotsFace !== undefined && overrides.slotsFace !== null
    ? overrides.slotsFace
    : { entriesOfSlot: (key: string) => (key === 'sidebar.right.tab.guide.actions' ? Array.from({ length: entries }) : []) }
  const locale = overrides.locale !== undefined
    ? overrides.locale
    : { bind: (ns: string) => (key: string) => {
        if (ns !== 'entryCustomization') return key
        return { install: '浏览更多插件', create: '创建你的插件', 'createPrompt.rightbar': '创建一个带右侧栏入口的 DSH 插件。' }[key] ?? key
      } }
  return {
    get: (name: string) => {
      if (name === 'slots') return slotsAbsent ? undefined : slots
      if (name === 'locale') return locale
      if (name === 'pluginNavigation') return overrides.pluginNavigation
      if (name === 'uiWorkspace') return overrides.uiWorkspace
      if (name === 'productAnalytics') return overrides.productAnalytics
      return undefined
    },
  } as unknown as Context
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
  })
  return { ctx, openList, startSession, track }
}

describe('collectGuideMoreTiles', () => {
  it('slot 在册 + 服务在场：出「插件浏览/创建插件」两条，label 取宿主词典', () => {
    const { ctx } = fullCtx()
    const tiles = collectGuideMoreTiles(ctx)
    expect(tiles.map(tile => tile.kind)).toEqual(['more-plugins', 'more-create'])
    expect(tiles[0]?.label()).toBe('浏览更多插件')
    expect(tiles[1]?.label()).toBe('创建你的插件')
    // 图标（size 函数形态，与宿主行同款 primitives 字形）。
    expect(typeof guideMoreTileIcon('more-plugins')).toBe('function')
    expect(guideMoreTileIcon('more-plugins')?.(16)).not.toBeNull()
    expect(guideMoreTileIcon('more-create')?.(16)).not.toBeNull()
    expect(guideMoreTileIcon('unknown')).toBeUndefined()
  })

  it('tile 动作逐字对齐宿主行：埋点 + openList / startSession( undefined, {agentPreset,prompt,whenDraftExists} )', () => {
    const { ctx, openList, startSession, track } = fullCtx()
    const tiles = collectGuideMoreTiles(ctx)
    tiles[0]?.open()
    expect(track).toHaveBeenCalledWith('more_menu_item_click', { region: 'rightbar', action: 'browse_plugins' })
    expect(openList).toHaveBeenCalledTimes(1)
    tiles[1]?.open()
    expect(track).toHaveBeenLastCalledWith('more_menu_item_click', { region: 'rightbar', action: 'create_plugin' })
    expect(startSession).toHaveBeenCalledWith(undefined, {
      agentPreset: 'cordis',
      prompt: '创建一个带右侧栏入口的 DSH 插件。',
      whenDraftExists: 'append',
    })
  })

  it('actions slot 未在册（rc.2 形态）：零 tile（零差异总闸）', () => {
    const empty = ctxWith({ actionsEntries: 0, pluginNavigation: { openList: vi.fn() }, uiWorkspace: { startSession: vi.fn() } })
    expect(collectGuideMoreTiles(empty)).toEqual([])
    // entriesOfSlot 缺席（旧 slots face/测试假体）同样零 tile。
    expect(collectGuideMoreTiles(ctxWith({ slotsFace: {}, pluginNavigation: { openList: vi.fn() }, uiWorkspace: { startSession: vi.fn() } }))).toEqual([])
    expect(collectGuideMoreTiles(ctxWith({ slotsFace: null, pluginNavigation: { openList: vi.fn() }, uiWorkspace: { startSession: vi.fn() } }))).toEqual([])
  })

  it('pluginNavigation 缺席：只出「创建插件」（镜像宿主行的在场门控）', () => {
    const ctx = ctxWith({ uiWorkspace: { startSession: vi.fn() } })
    const tiles = collectGuideMoreTiles(ctx)
    expect(tiles.map(tile => tile.kind)).toEqual(['more-create'])
  })

  it('uiWorkspace 缺席：只出「插件浏览」；键名回退=词条缺席（宿主 translate 兜底形状）：整组不出', () => {
    const noWorkspace = ctxWith({ pluginNavigation: { openList: vi.fn() } })
    expect(collectGuideMoreTiles(noWorkspace).map(tile => tile.kind)).toEqual(['more-plugins'])
    // 宿主 LocaleRuntime.translate 对缺命名空间回退返回键名本身：词条缺席 → 整组不出。
    const keyFallbackLocale = ctxWith({
      pluginNavigation: { openList: vi.fn() },
      uiWorkspace: { startSession: vi.fn() },
      locale: { bind: () => (key: string) => key },
    })
    expect(collectGuideMoreTiles(keyFallbackLocale)).toEqual([])
    const badLocale = ctxWith({
      pluginNavigation: { openList: vi.fn() },
      uiWorkspace: { startSession: vi.fn() },
      locale: { bind: () => () => 42 },
    })
    expect(collectGuideMoreTiles(badLocale)).toEqual([])
  })

  it('动作抛错只记日志不外抛（点击不炸页面）', () => {
    const ctx = ctxWith({
      pluginNavigation: { openList: () => { throw new Error('navigation race') } },
      uiWorkspace: { startSession: () => { throw new Error('workspace race') } },
      productAnalytics: { track: () => { throw new Error('analytics down') } },
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const tiles = collectGuideMoreTiles(ctx)
      expect(() => tiles[0]?.open()).not.toThrow()
      expect(() => tiles[1]?.open()).not.toThrow()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('guideMoreToolsActive / subscribeGuideMoreTools', () => {
  it('active = slot 在册且至少一条可触发', () => {
    const { ctx } = fullCtx()
    expect(guideMoreToolsActive(ctx)).toBe(true)
    expect(guideMoreToolsActive(ctxWith({ actionsEntries: 0 }))).toBe(false)
    expect(guideMoreToolsActive(ctxWith({}))).toBe(false)
  })

  it('订阅走 slots face 且可缺省', () => {
    const listener = vi.fn()
    const unsubscribe = vi.fn()
    const calls: Array<[string, () => void]> = []
    const ctx = ctxWith({ slotsFace: { entriesOfSlot: () => [{}], subscribe: (key: string, fn: () => void) => { calls.push([key, fn]); return unsubscribe } } })
    const dispose = subscribeGuideMoreTools(ctx, listener)
    expect(typeof dispose).toBe('function')
    expect(calls[0]?.[0]).toBe('sidebar.right.tab.guide.actions')
    calls[0]?.[1]()
    expect(listener).toHaveBeenCalled()
    dispose?.()
    expect(unsubscribe).toHaveBeenCalled()
    expect(subscribeGuideMoreTools(ctxWith({ slotsFace: null }), () => {})).toBeUndefined()
  })
})
