/**
 * Unit tests for the folder grid style catalog & preview planning
 * (src/client/native/guide-folder-styles.ts)：样式白名单、非法值回落列表
 * （用户拍板：默认 = 现状列表式）、各样式的预览规划（格数/列数/溢出）。
 */
import { describe, expect, it } from 'vitest'
import {
  FOLDER_STYLE_DEFAULT,
  FOLDER_STYLE_IDS,
  FOLDER_STYLE_MENU_IDS,
  isFolderStyleId,
  planFolderGrid,
  resolveFolderStyleId,
  resolveRenderedFolderStyle,
} from '../src/client/native/guide-folder-styles.ts'

describe('style catalog', () => {
  it('default is the current list style (用户拍板)', () => {
    expect(FOLDER_STYLE_DEFAULT).toBe('list')
    expect(FOLDER_STYLE_IDS).toContain('list')
    expect(FOLDER_STYLE_IDS).toContain('grid3')
  })

  it('whitelist accepts exactly the catalog ids', () => {
    for (const id of FOLDER_STYLE_IDS) expect(isFolderStyleId(id)).toBe(true)
    expect(isFolderStyleId('grid9')).toBe(false)
    expect(isFolderStyleId(42)).toBe(false)
    expect(isFolderStyleId(undefined)).toBe(false)
  })

  it('invalid values fall back to list (现状默认)', () => {
    expect(resolveFolderStyleId('grid9')).toBe('list')
    expect(resolveFolderStyleId(undefined)).toBe('list')
    expect(resolveFolderStyleId('grid3')).toBe('grid3')
  })

  it('rendered style falls back to list for valid-but-unimplemented ids (未知样式回落 list，已拍板)', () => {
    // 菜单清单 = 当前构建已实现的样式：其中成员渲染原样，白名单全集里的
    // 其余 id（合法但未实现）渲染一律回落 list，持久化不受影响。
    for (const id of FOLDER_STYLE_MENU_IDS) expect(resolveRenderedFolderStyle(id)).toBe(id)
    expect(FOLDER_STYLE_MENU_IDS).toContain('list')
    for (const id of FOLDER_STYLE_IDS) {
      if (!FOLDER_STYLE_MENU_IDS.includes(id)) expect(resolveRenderedFolderStyle(id)).toBe('list')
    }
  })
})

describe('planFolderGrid', () => {
  it('list lists everything (现状全量，无 +N)', () => {
    expect(planFolderGrid('list', 3)).toEqual({ columns: 1, memberSlots: 3, hasMore: false, overflow: 0 })
    expect(planFolderGrid('list', 0)).toEqual({ columns: 1, memberSlots: 0, hasMore: false, overflow: 0 })
  })

  it('grid3 fits up to 9 members in 3 columns', () => {
    expect(planFolderGrid('grid3', 5)).toEqual({ columns: 3, memberSlots: 5, hasMore: false, overflow: 0 })
    expect(planFolderGrid('grid3', 9)).toEqual({ columns: 3, memberSlots: 9, hasMore: false, overflow: 0 })
  })

  it('overflow reserves the last slot for the +N expander cell', () => {
    // 12 个成员：8 个成员格 + 1 个 +N 格（容量 9 − 1），N = 12 − 8 = 4。
    const plan = planFolderGrid('grid3', 12)
    expect(plan).toEqual({ columns: 3, memberSlots: 8, hasMore: true, overflow: 4 })
  })

  it('grid2 plans a 2×2 preview with the same overflow rule', () => {
    expect(planFolderGrid('grid2', 3)).toEqual({ columns: 2, memberSlots: 3, hasMore: false, overflow: 0 })
    expect(planFolderGrid('grid2', 6)).toEqual({ columns: 2, memberSlots: 3, hasMore: true, overflow: 3 })
  })

  it('hero plans 1 hero + small stack cells', () => {
    expect(planFolderGrid('hero', 2)).toEqual({ columns: 2, memberSlots: 2, hasMore: false, overflow: 0 })
    expect(planFolderGrid('hero', 6)).toEqual({ columns: 2, memberSlots: 3, hasMore: true, overflow: 3 })
  })

  it('row plans a single horizontal strip with a trailing +N cell', () => {
    expect(planFolderGrid('row', 4)).toEqual({ columns: 4, memberSlots: 4, hasMore: false, overflow: 0 })
    expect(planFolderGrid('row', 8).hasMore).toBe(true)
    expect(planFolderGrid('row', 8).overflow).toBe(4)
  })

  it('auto adapts the column count to the member count (1–3 列)', () => {
    expect(planFolderGrid('auto', 1)).toEqual({ columns: 1, memberSlots: 1, hasMore: false, overflow: 0 })
    expect(planFolderGrid('auto', 2)).toEqual({ columns: 2, memberSlots: 2, hasMore: false, overflow: 0 })
    expect(planFolderGrid('auto', 4)).toEqual({ columns: 3, memberSlots: 4, hasMore: false, overflow: 0 })
    expect(planFolderGrid('auto', 12).columns).toBe(3)
    expect(planFolderGrid('auto', 12).overflow).toBe(4)
  })
})
