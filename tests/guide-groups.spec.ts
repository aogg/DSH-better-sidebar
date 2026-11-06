/**
 * guide 分组纯逻辑（src/client/native/guide-groups.ts）：固定组清单与顺序、
 * 已知 kind 默认归属、未知 kind 兜底「更多」、持久化归属数据的容错解析、
 * 组间迁移的纯变换（幂等 / 不可变 / 落回默认组删显式条目）。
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
  guideGroupOf,
  guideGroupsIsEmpty,
  parseGuideGroups,
} from '../src/client/native/guide-groups.ts'

describe('guide 分组（组清单与默认归属）', () => {
  it('组清单固定四组且「更多」永远最后', () => {
    expect(GUIDE_GROUP_ORDER).toEqual(['quickstart', 'workbench', 'atlas', 'overflow'])
    expect(GUIDE_GROUP_OVERFLOW).toBe('overflow')
    expect(GUIDE_GROUP_ORDER[GUIDE_GROUP_ORDER.length - 1]).toBe(GUIDE_GROUP_OVERFLOW)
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

describe('guide 分组（持久化归属数据的容错解析）', () => {
  it('合法 assignments 原样保留（只留合法组 id 的条目）', () => {
    const parsed = parseGuideGroups({ assignments: { git: 'quickstart', 'dsh-context': 'overflow' } })
    expect(parsed.assignments).toEqual({ git: 'quickstart', 'dsh-context': 'overflow' })
  })

  it('整体坏值兜底默认布局：null/数组/原始值/无 assignments 键', () => {
    expect(parseGuideGroups(undefined)).toBe(GUIDE_GROUPS_DEFAULT)
    expect(parseGuideGroups(null)).toBe(GUIDE_GROUPS_DEFAULT)
    expect(parseGuideGroups('garbage')).toBe(GUIDE_GROUPS_DEFAULT)
    expect(parseGuideGroups(42)).toBe(GUIDE_GROUPS_DEFAULT)
    expect(parseGuideGroups(['assignments'])).toBe(GUIDE_GROUPS_DEFAULT)
    expect(parseGuideGroups({})).toBe(GUIDE_GROUPS_DEFAULT)
    expect(parseGuideGroups({ other: 1 })).toBe(GUIDE_GROUPS_DEFAULT)
  })

  it('assignments 非对象（数组/原始值/null）兜底默认布局', () => {
    expect(parseGuideGroups({ assignments: 'nope' })).toBe(GUIDE_GROUPS_DEFAULT)
    expect(parseGuideGroups({ assignments: ['git'] })).toBe(GUIDE_GROUPS_DEFAULT)
    expect(parseGuideGroups({ assignments: null })).toBe(GUIDE_GROUPS_DEFAULT)
    expect(parseGuideGroups({ assignments: 7 })).toBe(GUIDE_GROUPS_DEFAULT)
  })

  it('逐条过滤：值不是合法组 id（未知组/非字符串）丢弃该条，键空串丢弃', () => {
    const parsed = parseGuideGroups({ assignments: { git: 'nope', files: 42, '': 'atlas', history: 'overflow' } })
    expect(parsed.assignments).toEqual({ history: 'overflow' })
  })

  it('设置键名常量落 pluginSettings 子树（免校验通道先例）', () => {
    expect(GUIDE_GROUPS_SETTING_KEY).toBe('guideGroups')
  })
})

describe('guide 分组（组间迁移的纯变换）', () => {
  it('迁到非默认组记录显式条目；返回新对象，原状态不被修改（不可变）', () => {
    const before: Parameters<typeof guideAssignKind>[0] = { assignments: {} }
    const next = guideAssignKind(before, 'git', 'atlas')
    expect(next).not.toBe(before)
    expect(next.assignments).toEqual({ git: 'atlas' })
    expect(before.assignments).toEqual({})
    // 迁移后的落组生效。
    expect(guideGroupOf(next, 'git')).toBe('atlas')
  })

  it('落回默认组删除显式条目（存储保持最小），落组结果与显式留在默认组一致', () => {
    const moved = guideAssignKind(GUIDE_GROUPS_DEFAULT, 'git', 'atlas')
    const back = guideAssignKind(moved, 'git', 'workbench')
    expect(back.assignments).toEqual({})
    expect(guideGroupOf(back, 'git')).toBe('workbench')
    // 显式 assignment 指向默认组与无 assignment 等价。
    const explicit = guideAssignKind(GUIDE_GROUPS_DEFAULT, 'files', 'overflow')
    const backExplicit = guideAssignKind({ assignments: { files: 'overflow' } }, 'files', 'quickstart')
    expect(backExplicit.assignments).toEqual({})
    expect(guideGroupOf(backExplicit, 'files')).toBe('quickstart')
    void explicit
  })

  it('幂等：重复迁移同组返回同一引用；无变化的迁移不改状态', () => {
    const moved = guideAssignKind(GUIDE_GROUPS_DEFAULT, 'git', 'atlas')
    expect(guideAssignKind(moved, 'git', 'atlas')).toBe(moved)
    expect(guideAssignKind(GUIDE_GROUPS_DEFAULT, 'git', 'workbench')).toBe(GUIDE_GROUPS_DEFAULT)
    // 未知 kind 迁到「更多」= 无变化（本来就在「更多」）。
    expect(guideAssignKind(GUIDE_GROUPS_DEFAULT, 'dsh-context', 'overflow')).toBe(GUIDE_GROUPS_DEFAULT)
  })

  it('非法目标组原样返回（不产条目也不抛错）', () => {
    const state: Parameters<typeof guideAssignKind>[0] = { assignments: { git: 'atlas' } }
    expect(guideAssignKind(state, 'git', 'nope' as never)).toBe(state)
    expect(guideAssignKind(state, 'git', '' as never)).toBe(state)
  })

  it('空迁移表判定：空表为空，任何显式条目后非空', () => {
    expect(guideGroupsIsEmpty(GUIDE_GROUPS_DEFAULT)).toBe(true)
    expect(guideGroupsIsEmpty(parseGuideGroups({ assignments: {} }))).toBe(true)
    expect(guideGroupsIsEmpty(guideAssignKind(GUIDE_GROUPS_DEFAULT, 'git', 'atlas'))).toBe(false)
  })
})
