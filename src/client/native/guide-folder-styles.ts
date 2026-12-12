/**
 * 文件夹网格样式目录与预览规划（guide 起始页大文件夹，方案
 * docs/plans/2026-12-12-launcher-folder-grid.md）。纯数据与纯函数：不碰
 * React/DOM/api，vitest 直测（tests/guide-folder-styles.spec.ts）。
 *
 * 样式集合（默认 `list` = 现状的纵向列表，用户已拍板）：
 * - `list`  列表：一行一个、46px 行、显示文字与快捷键键帽（现状零变化）；
 * - `grid3` 九宫格：3×3 图标格（仅图标，全名走 title 悬停）；
 * - `grid2` 四宫格：2×2（P1 渲染）；
 * - `hero`  突出首图标：1 大 + 3 小（P1 渲染）；
 * - `row`   横排预览：1×N 横排、行尾 +N（P1 渲染）；
 * - `auto`  自动：按成员数取 1–3 列的网格（P2 渲染）。
 *
 * 溢出（P1）：样式有预览容量（list 除外），溢出时最后一个格位是独立的
 * 「+N」展开格——成员格点击=直达，+N 格点击=展开文件夹，两者不打架；
 * 即有溢出时可见成员格数 = 容量 − 1，+N 数字 = 成员总数 − 预览成员数。
 */

import type { CopyKey } from '../locales.ts'

/** 文件夹网格样式 id（= `blockStyles[groupId]` 的持久化值）。 */
export type FolderStyleId = 'list' | 'grid2' | 'grid3' | 'hero' | 'row' | 'auto'

/** 默认样式：现状列表式（用户已拍板——缺省/缺条目/非法值一律回落它）。 */
export const FOLDER_STYLE_DEFAULT: FolderStyleId = 'list'

/** 全部合法样式 id（白名单：解析段/落盘都用它；渲染层按阶段逐步支持）。 */
export const FOLDER_STYLE_IDS: readonly FolderStyleId[] = ['list', 'grid2', 'grid3', 'hero', 'row', 'auto']

/**
 * 样式切换菜单的清单（只列**已实现**的样式，按切换顺序；也是渲染层的
 * 「已实现」判定源，见 resolveRenderedFolderStyle）。P2 起六样式齐备：
 * `list`（现状默认）/ grid2 / grid3 / hero / row / auto。
 */
export const FOLDER_STYLE_MENU_IDS: readonly FolderStyleId[] = ['list', 'grid2', 'grid3', 'hero', 'row', 'auto']

const STYLE_IDS_SET: ReadonlySet<string> = new Set(FOLDER_STYLE_IDS)

/** 样式 id 白名单判定（持久化值/菜单 id 共用）。 */
export function isFolderStyleId(value: unknown): value is FolderStyleId {
  return typeof value === 'string' && STYLE_IDS_SET.has(value)
}

/** 非法值回落默认：合法原样返回，否则 `list`。 */
export function resolveFolderStyleId(value: unknown): FolderStyleId {
  return isFolderStyleId(value) ? value : FOLDER_STYLE_DEFAULT
}

/**
 * 有效**渲染**样式：白名单全集固定为 6 个样式，但渲染按阶段逐步支持（菜单
 * 清单 {@link FOLDER_STYLE_MENU_IDS} = 当前构建已实现的样式）。存储里可能有
 * 合法但本构建未实现的 id（新版写入后回滚、或跨版本读盘）——按用户拍板
 * 「未知样式回落 `list`」，渲染层（块分支/按钮文案/菜单 selectedId）一律用
 * 回落后的有效样式，持久化原值不动（切到已实现样式时显式覆盖）。
 */
export function resolveRenderedFolderStyle(style: FolderStyleId): FolderStyleId {
  return FOLDER_STYLE_MENU_IDS.includes(style) ? style : FOLDER_STYLE_DEFAULT
}

/** 样式名（guide-blocks/菜单用）：插件词典键。 */
export const FOLDER_STYLE_LABEL_KEY: Record<FolderStyleId, CopyKey> = {
  list: 'folderStyleList',
  grid2: 'folderStyleGrid2',
  grid3: 'folderStyleGrid3',
  hero: 'folderStyleHero',
  row: 'folderStyleRow',
  auto: 'folderStyleAuto',
}

/** 一种样式的预览规划（渲染层按它摆格子）。 */
export interface FolderGridPlan {
  /** 网格列数（`row` 恒 1 行、列数=可见格数；`list` 恒 1 列）。 */
  columns: number
  /** 预览的成员格数量（不含 +N 展开格）。 */
  memberSlots: number
  /** 是否出「+N」展开格（true 时它占最后一个格位/行尾）。 */
  hasMore: boolean
  /** +N 的数字（成员总数 − 预览成员数）；无溢出为 0。 */
  overflow: number
}

/** 各样式的预览容量（可见成员上限）；`list` 无容量（全量列出）。 */
const PREVIEW_CAPACITY: Record<Exclude<FolderStyleId, 'list'>, number> = {
  grid2: 4,
  grid3: 9,
  hero: 4,
  row: 5,
  auto: 9,
}

/**
 * 规划一种样式下的文件夹预览。
 * - 无溢出（成员数 ≤ 容量）：全部成员成格，无 +N；
 * - 溢出：最后一个格位是「+N」展开格，成员格 = 容量 − 1，+N = 成员总数 − 成员格数；
 * - `list` 全量列出（无容量概念）；
 * - `auto`：列数按成员数取 1–3（1 个→1 列、2 个→2 列、≥3 个→3 列），
 *   容量同九宫格（预览上限 9）。
 * @param style - 文件夹样式 id。
 * @param memberCount - 该文件夹的成员总数。
 */
export function planFolderGrid(style: FolderStyleId, memberCount: number): FolderGridPlan {
  if (style === 'list') {
    const count = Math.max(0, Math.trunc(memberCount))
    return { columns: 1, memberSlots: count, hasMore: false, overflow: 0 }
  }
  const total = Math.max(0, Math.trunc(memberCount))
  if (style === 'auto' && total <= 2) {
    // 自动样式的 1–2 成员：单行少列（1 个→1 列、2 个→2 列），无溢出。
    return { columns: Math.max(1, total), memberSlots: total, hasMore: false, overflow: 0 }
  }
  const capacity = PREVIEW_CAPACITY[style]
  const columns = style === 'grid2' ? 2 : style === 'hero' ? 2 : style === 'row' ? Math.min(capacity, Math.max(1, total)) : 3
  if (total <= capacity) {
    return { columns, memberSlots: total, hasMore: false, overflow: 0 }
  }
  // 溢出：末格让给「+N」展开格。
  const memberSlots = capacity - 1
  return { columns, memberSlots, hasMore: true, overflow: total - memberSlots }
}
