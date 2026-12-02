/**
 * guide 分组纯逻辑（src/client/native/guide-groups.ts）：固定组清单与顺序、
 * 已知 kind 默认归属、未知 kind 兜底「更多」、持久化数据的三段容错解析
 * （assignments / blockOrder / kindOrders）、块换位与入口落位（组内换位、
 * 跨组插入到指定位置）的纯变换。
 *
 * 存储契约同 workspace-groups 的先例：pluginSettings 子树的开放 map，任何
 * 一段坏值按段丢弃、整体兜底默认布局——设置通道绝不让坏数据炸掉起始页。
 */
import { describe, expect, it } from 'vitest'
import {
  GUIDE_GROUP_DEFAULTS,
  GUIDE_GROUP_ORDER,
  GUIDE_GROUP_OVERFLOW,
  GUIDE_GROUPS_DEFAULT,
  GUIDE_GROUPS_SETTING_KEY,
  guideAssignKind,
  guideBlockOrder,
  guideGroupOf,
  guideGroupsIsEmpty,
  guideMoveBlock,
  guideOrderedKinds,
  guidePlaceKind,
  normalizeBlockOrder,
  parseGuideGroups,
  type GuideGroupId,
  type GuideGroupsState,
} from '../src/client/native/guide-groups.ts'

/** 手造状态的便捷构造（缺省段即默认布局）。 */
function stateOf(parts: {
  assignments?: Record<string, GuideGroupId>
  blockOrder?: readonly GuideGroupId[]
  kindOrders?: Record<string, readonly string[]>
} = {}): GuideGroupsState {
  return {
    assignments: parts.assignments ?? {},
    blockOrder: parts.blockOrder ?? GUIDE_GROUP_ORDER,
    kindOrders: parts.kindOrders ?? {},
  }
}

describe('guide 分组（组清单与默认归属）', () => {
  it('组清单固定四组且默认顺序是 常用/工坊/万象/更多', () => {
    expect(GUIDE_GROUP_ORDER).toEqual(['quickstart', 'workbench', 'atlas', 'overflow'])
    expect(GUIDE_GROUP_OVERFLOW).toBe('overflow')
    expect(GUIDE_GROUPS_DEFAULT.blockOrder).toBe(GUIDE_GROUP_ORDER)
    expect(GUIDE_GROUPS_DEFAULT.kindOrders).toEqual({})
  })

  it('已知 kind 默认归属：常用(files/search/terminal)、工坊(git/subagent/commands)、万象(sidechat/history/webview/settings)', () => {
    expect(guideGroupOf(GUIDE_GROUPS_DEFAULT, 'files')).toBe('quickstart')
    expect(guideGroupOf(GUIDE_GROUPS_DEFAULT, 'search')).toBe('quickstart')
    // terminal 是宿主拥有的合成 tile，同样是高频入口，归「常用」。
    expect(guideGroupOf(GUIDE_GROUPS_DEFAULT, 'terminal')).toBe('quickstart')
    expect(guideGroupOf(GUIDE_GROUPS_DEFAULT, 'git')).toBe('workbench')
    expect(guideGroupOf(GUIDE_GROUPS_DEFAULT, 'subagent')).toBe('workbench')
    expect(guideGroupOf(GUIDE_GROUPS_DEFAULT, 'commands')).toBe('workbench')
    expect(guideGroupOf(GUIDE_GROUPS_DEFAULT, 'sidechat')).toBe('atlas')
    expect(guideGroupOf(GUIDE_GROUPS_DEFAULT, 'history')).toBe('atlas')
    expect(guideGroupOf(GUIDE_GROUPS_DEFAULT, 'webview')).toBe('atlas')
    expect(guideGroupOf(GUIDE_GROUPS_DEFAULT, 'settings')).toBe('atlas')
    // 默认表恰好覆盖这些已知 kind，不多不少。
    expect(Object.keys(GUIDE_GROUP_DEFAULTS).sort()).toEqual(
      ['commands', 'files', 'git', 'history', 'search', 'settings', 'sidechat', 'subagent', 'terminal', 'webview'].sort(),
    )
  })

  it('未知 kind / 外部插件注册的 tab 类型一律落「更多」', () => {
    expect(guideGroupOf(GUIDE_GROUPS_DEFAULT, 'dsh-context')).toBe('overflow')
    expect(guideGroupOf(GUIDE_GROUPS_DEFAULT, 'some-external-plugin:db')).toBe('overflow')
    expect(guideGroupOf(GUIDE_GROUPS_DEFAULT, '')).toBe('overflow')
  })
})

describe('guide 分组（持久化数据的分段容错解析）', () => {
  it('三段都合法时原样保留（块顺序 / 组内入口顺序 / 归属）', () => {
    const parsed = parseGuideGroups({
      assignments: { git: 'quickstart', 'dsh-context': 'overflow' },
      blockOrder: ['atlas', 'quickstart', 'overflow', 'workbench'],
      kindOrders: { atlas: ['settings', 'sidechat', 'history'] },
    })
    expect(parsed.assignments).toEqual({ git: 'quickstart', 'dsh-context': 'overflow' })
    expect(parsed.blockOrder).toEqual(['atlas', 'quickstart', 'overflow', 'workbench'])
    expect(parsed.kindOrders).toEqual({ atlas: ['settings', 'sidechat', 'history'] })
  })

  it('老数据只有 assignments 也能读：块顺序与入口顺序取默认', () => {
    const parsed = parseGuideGroups({ assignments: { git: 'atlas' } })
    expect(parsed.assignments).toEqual({ git: 'atlas' })
    expect(parsed.blockOrder).toBe(GUIDE_GROUP_ORDER)
    expect(parsed.kindOrders).toEqual({})
    // 连 assignments 都没有的就更老：整体是默认布局（同一引用）。
    expect(parseGuideGroups({})).toBe(GUIDE_GROUPS_DEFAULT)
    expect(parseGuideGroups({ other: 1 })).toBe(GUIDE_GROUPS_DEFAULT)
  })

  it('整体坏值兜底默认布局：null/数组/原始值', () => {
    expect(parseGuideGroups(undefined)).toBe(GUIDE_GROUPS_DEFAULT)
    expect(parseGuideGroups(null)).toBe(GUIDE_GROUPS_DEFAULT)
    expect(parseGuideGroups('garbage')).toBe(GUIDE_GROUPS_DEFAULT)
    expect(parseGuideGroups(42)).toBe(GUIDE_GROUPS_DEFAULT)
    expect(parseGuideGroups(['assignments'])).toBe(GUIDE_GROUPS_DEFAULT)
  })

  it('坏段只丢自己：assignments 坏值不拖累块顺序与入口顺序', () => {
    const parsed = parseGuideGroups({
      assignments: 'nope',
      blockOrder: ['overflow', 'atlas', 'workbench', 'quickstart'],
      kindOrders: { quickstart: ['search', 'files'] },
    })
    expect(parsed.assignments).toEqual({})
    expect(parsed.blockOrder).toEqual(['overflow', 'atlas', 'workbench', 'quickstart'])
    expect(parsed.kindOrders).toEqual({ quickstart: ['search', 'files'] })
    // 反过来也一样：坏块顺序不影响归属与入口顺序。
    const other = parseGuideGroups({ assignments: { git: 'atlas' }, blockOrder: 'nope', kindOrders: { atlas: ['git'] } })
    expect(other.assignments).toEqual({ git: 'atlas' })
    expect(other.blockOrder).toBe(GUIDE_GROUP_ORDER)
    expect(other.kindOrders).toEqual({ atlas: ['git'] })
  })

  it('assignments 逐条过滤：值不是合法组 id（未知组/非字符串）丢弃该条，键空串丢弃', () => {
    const parsed = parseGuideGroups({ assignments: { git: 'nope', files: 42, '': 'atlas', history: 'overflow' } })
    expect(parsed.assignments).toEqual({ history: 'overflow' })
  })

  it('blockOrder 容错：非法项丢弃、重复去重、缺的组按默认顺序补齐后仍是四组排列', () => {
    expect(parseGuideGroups({ blockOrder: ['atlas', 'nope', 42, 'atlas', null] }).blockOrder)
      .toEqual(['atlas', 'quickstart', 'workbench', 'overflow'])
    expect(parseGuideGroups({ blockOrder: 'nope' }).blockOrder).toBe(GUIDE_GROUP_ORDER)
    expect(parseGuideGroups({ blockOrder: [] }).blockOrder).toBe(GUIDE_GROUP_ORDER)
    // 归一化后与默认顺序等值 → 回默认引用（不占一次写盘）。
    expect(parseGuideGroups({ blockOrder: ['quickstart', 'workbench', 'atlas', 'overflow'] }).blockOrder)
      .toBe(GUIDE_GROUP_ORDER)
  })

  it('kindOrders 容错：非法组键/非数组段丢弃，条目去空串去重，坏值不抛错', () => {
    const parsed = parseGuideGroups({
      kindOrders: {
        atlas: ['settings', '', 42, 'settings', 'history'],
        nope: ['git'],
        quickstart: 'nope',
        workbench: [],
      },
    })
    expect(parsed.kindOrders).toEqual({ atlas: ['settings', 'history'] })
    expect(() => parseGuideGroups({ kindOrders: { atlas: [{}], files: null } })).not.toThrow()
  })

  it('归一化块顺序是幂等的排列，非法输入给默认顺序', () => {
    expect(normalizeBlockOrder(undefined)).toBe(GUIDE_GROUP_ORDER)
    expect(normalizeBlockOrder(['overflow'])).toEqual(['overflow', 'quickstart', 'workbench', 'atlas'])
    expect(normalizeBlockOrder(['overflow', 'quickstart', 'workbench', 'atlas']))
      .toEqual(['overflow', 'quickstart', 'workbench', 'atlas'])
    const order = guideBlockOrder(stateOf({ blockOrder: ['atlas', 'overflow', 'workbench', 'quickstart'] }))
    expect(order).toEqual(['atlas', 'overflow', 'workbench', 'quickstart'])
    expect(guideBlockOrder(stateOf())).toBe(GUIDE_GROUP_ORDER)
  })

  it('设置键名常量落 pluginSettings 子树（免校验通道先例）', () => {
    expect(GUIDE_GROUPS_SETTING_KEY).toBe('guideGroups')
  })
})

describe('guide 分组（组内入口顺序）', () => {
  it('登记顺序优先，已不属于该组的条目自动失效，新出现的 kind 按默认顺序补在尾部', () => {
    const state = stateOf({ kindOrders: { atlas: ['settings', 'sidechat', 'git'] } })
    // 成员集合是唯一事实：git 已被迁走（不在 kinds 里）→ 丢弃；webview 没登记
    // → 按调用方给的默认顺序补在后面。
    expect(guideOrderedKinds(state, 'atlas', ['sidechat', 'history', 'settings', 'webview']))
      .toEqual(['settings', 'sidechat', 'history', 'webview'])
    // 没有登记段的组完全走默认顺序（原样返回）。
    expect(guideOrderedKinds(state, 'quickstart', ['terminal', 'files', 'search']))
      .toEqual(['terminal', 'files', 'search'])
  })

  it('登记段里的重复项只认第一个', () => {
    const state = stateOf({ kindOrders: { quickstart: ['files', 'files', 'terminal'] } })
    expect(guideOrderedKinds(state, 'quickstart', ['terminal', 'files', 'search']))
      .toEqual(['files', 'terminal', 'search'])
  })
})

describe('guide 分组（入口落位的纯变换）', () => {
  /** 一份渲染顺序快照（与 guide-blocks 的 kindLists 同口径）。 */
  const lists = (): Record<GuideGroupId, readonly string[]> => ({
    quickstart: ['terminal', 'files', 'search'],
    workbench: ['git', 'subagent', 'commands'],
    atlas: ['sidechat', 'history', 'settings', 'webview'],
    overflow: ['dsh-context'],
  })

  it('组内换位：插到目标入口之前/之后都按渲染列表下标算，DOM 顺序即落位', () => {
    // files（下标 1）插到 terminal（下标 0）之后 → 摘掉再插回原位 = 白动（同一引用）。
    const noop = guidePlaceKind(GUIDE_GROUPS_DEFAULT, 'files', 'quickstart', 1, lists())
    expect(noop).toBe(GUIDE_GROUPS_DEFAULT)
    // files 插到 terminal 之前 → ['files','terminal','search']。
    const moved = guidePlaceKind(GUIDE_GROUPS_DEFAULT, 'files', 'quickstart', 0, lists())
    expect(guideOrderedKinds(moved, 'quickstart', lists().quickstart)).toEqual(['files', 'terminal', 'search'])
    // 块顺序 / 归属段原样带过去。
    expect(moved.blockOrder).toBe(GUIDE_GROUP_ORDER)
    expect(moved.assignments).toEqual({})
    // search 拖到最上方。
    const top = guidePlaceKind(GUIDE_GROUPS_DEFAULT, 'search', 'quickstart', 0, lists())
    expect(guideOrderedKinds(top, 'quickstart', lists().quickstart)).toEqual(['search', 'terminal', 'files'])
  })

  it('跨组插入到指定位置（不是追加到组尾），两组顺序段同时更新，归属落非默认组记显式条目', () => {
    const next = guidePlaceKind(GUIDE_GROUPS_DEFAULT, 'files', 'atlas', 1, lists())
    expect(guideGroupOf(next, 'files')).toBe('atlas')
    expect(next.assignments).toEqual({ files: 'atlas' })
    // atlas 的落位在 sidechat 之后、history 之前（下标 1）。
    expect(guideOrderedKinds(next, 'atlas', ['sidechat', 'history', 'settings', 'webview', 'files']))
      .toEqual(['sidechat', 'files', 'history', 'settings', 'webview'])
    // 源组顺序也更新（files 被摘掉），其余入口保持原序。
    expect(guideOrderedKinds(next, 'quickstart', ['terminal', 'search'])).toEqual(['terminal', 'search'])
    expect(next.kindOrders['quickstart'] ?? []).toEqual(['terminal', 'search'])
  })

  it('落回默认组：删显式 assignment（存储保持最小），顺序仍是落点位置', () => {
    const inAtlas = stateOf({ assignments: { git: 'atlas' }, kindOrders: { atlas: ['sidechat', 'git', 'history'] } })
    const back = guidePlaceKind(inAtlas, 'git', 'workbench', 2, {
      ...lists(),
      atlas: ['sidechat', 'git', 'history', 'settings', 'webview'],
      workbench: ['subagent', 'commands'],
    })
    expect(back.assignments).toEqual({})
    expect(guideGroupOf(back, 'git')).toBe('workbench')
    expect(guideOrderedKinds(back, 'workbench', ['git', 'subagent', 'commands']))
      .toEqual(['subagent', 'commands', 'git'])
  })

  it('非法目标组 / 未知下标越界都收敛：非法组原样返回，越界下标夹到组尾', () => {
    expect(guidePlaceKind(GUIDE_GROUPS_DEFAULT, 'files', 'nope' as never, 0, lists())).toBe(GUIDE_GROUPS_DEFAULT)
    const tail = guidePlaceKind(GUIDE_GROUPS_DEFAULT, 'terminal', 'atlas', 99, lists())
    expect(guideOrderedKinds(tail, 'atlas', ['sidechat', 'history', 'settings', 'webview', 'terminal']))
      .toEqual(['sidechat', 'history', 'settings', 'webview', 'terminal'])
    const negative = guidePlaceKind(GUIDE_GROUPS_DEFAULT, 'terminal', 'atlas', -5, lists())
    expect(guideOrderedKinds(negative, 'atlas', ['sidechat', 'history', 'settings', 'webview', 'terminal']))
      .toEqual(['terminal', 'sidechat', 'history', 'settings', 'webview'])
  })

  it('不可变：返回新状态，原状态的两个顺序段都不被修改', () => {
    const before = stateOf({ kindOrders: { atlas: ['settings', 'sidechat'] } })
    const snapshot = JSON.stringify(before)
    const next = guidePlaceKind(before, 'files', 'atlas', 0, lists())
    expect(next).not.toBe(before)
    expect(JSON.stringify(before)).toBe(snapshot)
    expect(next.kindOrders).not.toBe(before.kindOrders)
  })
})

describe('guide 分组（落位与指示线一致：摘除被拖项后的下标修正）', () => {
  /** 一份渲染顺序快照（与 guide-blocks 的 kindLists 同口径，含被拖项）。 */
  const lists = (): Record<GuideGroupId, readonly string[]> => ({
    quickstart: ['terminal', 'files', 'search'],
    workbench: ['git', 'subagent', 'commands'],
    atlas: ['sidechat', 'history', 'settings', 'webview'],
    overflow: ['dsh-context'],
  })

  /**
   * 指示线对应的落点下标（与 guide-blocks `resolveDropMarker` 同口径）：目标组
   * 渲染列表（摘除前，含被拖项）里参照入口的下标，画在它之下则 +1。
   */
  const slotOf = (list: readonly string[], anchorKind: string, side: 'before' | 'after'): number =>
    list.indexOf(anchorKind) + (side === 'after' ? 1 : 0)

  it('组内向下拖到某入口下方：指示线在 files 之下 → terminal 落在 files 之后（不是再往后一位）', () => {
    const order = lists().quickstart
    const next = guidePlaceKind(
      GUIDE_GROUPS_DEFAULT, 'terminal', 'quickstart', slotOf(order, 'files', 'after'), lists(),
    )
    // 指示线在 files 之下：结果必须紧贴 files，search 被顶到后面。
    expect(guideOrderedKinds(next, 'quickstart', order)).toEqual(['files', 'terminal', 'search'])
    expect(next.kindOrders['quickstart']).toEqual(['files', 'terminal', 'search'])
  })

  it('组内向下拖到某入口上方：指示线在 search 之上 → 原位置不动（白动，不写盘）', () => {
    // e2e 复现布局：[新建终端, 搜索, 文件]，把「新建终端」丢到「搜索」的上边缘。
    const before = ['terminal', 'search', 'files']
    const next = guidePlaceKind(
      GUIDE_GROUPS_DEFAULT, 'terminal', 'quickstart', slotOf(before, 'search', 'before'), { ...lists(), quickstart: before },
    )
    // terminal 本来就在 search 之上：摘掉再插回落点 = 顺序不变 → 同一引用。
    expect(next).toBe(GUIDE_GROUPS_DEFAULT)
    // 同组「指示线在最后一个入口之下」才会真移动到组尾（对照组，确认不是随手减 1）。
    const tail = guidePlaceKind(
      GUIDE_GROUPS_DEFAULT, 'terminal', 'quickstart', slotOf(before, 'files', 'after'), { ...lists(), quickstart: before },
    )
    expect(guideOrderedKinds(tail, 'quickstart', before)).toEqual(['search', 'files', 'terminal'])
  })

  it('组内向上拖：指示线在 terminal 之上 → search 落到组首；指示线在 files 之上 → 落在 terminal 之后', () => {
    const order = lists().quickstart
    const top = guidePlaceKind(GUIDE_GROUPS_DEFAULT, 'search', 'quickstart', slotOf(order, 'terminal', 'before'), lists())
    expect(guideOrderedKinds(top, 'quickstart', order)).toEqual(['search', 'terminal', 'files'])
    const middle = guidePlaceKind(GUIDE_GROUPS_DEFAULT, 'search', 'quickstart', slotOf(order, 'files', 'before'), lists())
    expect(guideOrderedKinds(middle, 'quickstart', order)).toEqual(['terminal', 'search', 'files'])
    // 越过一个入口再向下拖到组尾：指示线在最后一个入口之下 → 落到组尾。
    const tail = guidePlaceKind(GUIDE_GROUPS_DEFAULT, 'terminal', 'quickstart', slotOf(order, 'search', 'after'), lists())
    expect(guideOrderedKinds(tail, 'quickstart', order)).toEqual(['files', 'search', 'terminal'])
  })

  it('跨组插入到目标入口之前：目标组没有「摘除前移」问题，源组顺序同步摘掉', () => {
    const order = lists()
    const next = guidePlaceKind(
      GUIDE_GROUPS_DEFAULT, 'files', 'atlas', slotOf(order.atlas, 'history', 'before'), order,
    )
    expect(guideOrderedKinds(next, 'atlas', ['sidechat', 'history', 'settings', 'webview', 'files']))
      .toEqual(['sidechat', 'files', 'history', 'settings', 'webview'])
    expect(guideOrderedKinds(next, 'quickstart', ['terminal', 'search'])).toEqual(['terminal', 'search'])
    expect(next.assignments).toEqual({ files: 'atlas' })
  })

  it('跨组插入到目标入口之后：指示线在 history 之下 → 紧贴 history 之后（不越位）', () => {
    const order = lists()
    const next = guidePlaceKind(
      GUIDE_GROUPS_DEFAULT, 'files', 'atlas', slotOf(order.atlas, 'history', 'after'), order,
    )
    expect(guideOrderedKinds(next, 'atlas', ['sidechat', 'history', 'settings', 'webview', 'files']))
      .toEqual(['sidechat', 'history', 'files', 'settings', 'webview'])
    expect(next.kindOrders['atlas']).toEqual(['sidechat', 'history', 'files', 'settings', 'webview'])
  })
})

describe('guide 分组（块换位的纯变换）', () => {
  it('块换位：摘掉自己后插到目标下标（前缀位置即「插到某块之前」）', () => {
    // workbench 插到 quickstart 之前 → toIndex 0。
    const front = guideMoveBlock(GUIDE_GROUPS_DEFAULT, 'workbench', 0)
    expect(front.blockOrder).toEqual(['workbench', 'quickstart', 'atlas', 'overflow'])
    // quickstart 插到最尾 → 摘掉后长度 3，下标 3。
    const back = guideMoveBlock(GUIDE_GROUPS_DEFAULT, 'quickstart', 3)
    expect(back.blockOrder).toEqual(['workbench', 'atlas', 'overflow', 'quickstart'])
    // 「更多」不再恒在末位（块顺序由用户决定）。
    expect(back.blockOrder[back.blockOrder.length - 1]).toBe('quickstart')
  })

  it('同位置 / 非法来源 / 越界下标：白动返回同一引用，越界夹到尾部', () => {
    expect(guideMoveBlock(GUIDE_GROUPS_DEFAULT, 'quickstart', 0)).toBe(GUIDE_GROUPS_DEFAULT)
    expect(guideMoveBlock(GUIDE_GROUPS_DEFAULT, 'nope' as never, 0)).toBe(GUIDE_GROUPS_DEFAULT)
    const clamped = guideMoveBlock(GUIDE_GROUPS_DEFAULT, 'atlas', 99)
    expect(clamped.blockOrder).toEqual(['quickstart', 'workbench', 'overflow', 'atlas'])
  })

  it('空块（不渲染但保留位次）也能被换位：顺序数组恒为四组的排列', () => {
    const before = stateOf({ blockOrder: ['overflow', 'quickstart', 'workbench', 'atlas'] })
    const next = guideMoveBlock(before, 'overflow', 3)
    expect(next.blockOrder).toEqual(['quickstart', 'workbench', 'atlas', 'overflow'])
    expect(new Set(next.blockOrder).size).toBe(4)
  })
})

describe('guide 分组（组间迁移 / 默认布局判定）', () => {
  it('迁到非默认组记录显式条目；返回新对象，原状态不被修改（不可变）', () => {
    const before = stateOf()
    const next = guideAssignKind(before, 'git', 'atlas')
    expect(next).not.toBe(before)
    expect(next.assignments).toEqual({ git: 'atlas' })
    expect(before.assignments).toEqual({})
    // 迁移后的落组生效，块顺序 / 入口顺序段原样带过去。
    expect(guideGroupOf(next, 'git')).toBe('atlas')
    expect(next.blockOrder).toBe(GUIDE_GROUP_ORDER)
    expect(next.kindOrders).toEqual({})
  })

  it('落回默认组删除显式条目（存储保持最小），落组结果与显式留在默认组一致', () => {
    const moved = guideAssignKind(GUIDE_GROUPS_DEFAULT, 'git', 'atlas')
    const back = guideAssignKind(moved, 'git', 'workbench')
    expect(back.assignments).toEqual({})
    expect(guideGroupOf(back, 'git')).toBe('workbench')
    const backExplicit = guideAssignKind(stateOf({ assignments: { files: 'overflow' } }), 'files', 'quickstart')
    expect(backExplicit.assignments).toEqual({})
    expect(guideGroupOf(backExplicit, 'files')).toBe('quickstart')
  })

  it('幂等：重复迁移同组返回同一引用；非法目标组原样返回', () => {
    const moved = guideAssignKind(GUIDE_GROUPS_DEFAULT, 'git', 'atlas')
    expect(guideAssignKind(moved, 'git', 'atlas')).toBe(moved)
    expect(guideAssignKind(GUIDE_GROUPS_DEFAULT, 'git', 'workbench')).toBe(GUIDE_GROUPS_DEFAULT)
    expect(guideAssignKind(GUIDE_GROUPS_DEFAULT, 'dsh-context', 'overflow')).toBe(GUIDE_GROUPS_DEFAULT)
    const state = stateOf({ assignments: { git: 'atlas' } })
    expect(guideAssignKind(state, 'git', 'nope' as never)).toBe(state)
    expect(guideAssignKind(state, 'git', '' as never)).toBe(state)
  })

  it('默认布局判定：三段任一非默认即非空（块顺序 / 入口顺序单独生效也算）', () => {
    expect(guideGroupsIsEmpty(GUIDE_GROUPS_DEFAULT)).toBe(true)
    expect(guideGroupsIsEmpty(parseGuideGroups({ assignments: {} }))).toBe(true)
    expect(guideGroupsIsEmpty(guideAssignKind(GUIDE_GROUPS_DEFAULT, 'git', 'atlas'))).toBe(false)
    expect(guideGroupsIsEmpty(stateOf({ blockOrder: ['atlas', 'quickstart', 'workbench', 'overflow'] }))).toBe(false)
    expect(guideGroupsIsEmpty(stateOf({ kindOrders: { atlas: ['settings'] } }))).toBe(false)
  })
})
