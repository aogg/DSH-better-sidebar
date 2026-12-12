/**
 * 文件夹网格预览的渲染（guide-blocks.tsx 的非 list 样式分支）。
 *
 * 「更多」块大文件夹化（方案 docs/plans/2026-12-12-launcher-folder-grid.md）：
 * `list` 样式（现状默认，升级零变化）仍由 guide-blocks.tsx 原地渲染（同一份
 * DOM/类名），网格样式走本组件——格 = 手机桌面式图标格（仅图标，全名走
 * `title` 悬停，已决），点击直达成员页面（「更多工具」菜单 tile 同路由：直达
 * = 弹二级菜单）；拖拽拾起与落点指示线沿用 guide-blocks 的手势仲裁
 * （260ms/8px + click 吞掉窗口），格上挂着与列表行相同的
 * `data-dsh-guide-tile` 锚。
 *
 * 列数来自 planFolderGrid 的规划（guide-folder-styles.ts）；P0 支持
 * `grid3`（`list` 由调用方渲染），P1 扩展 grid2/hero/row，P2 扩展 auto。
 */
import type { CSSProperties, ReactNode } from 'react'
import type { GuideGroupId } from './guide-groups.ts'
import { planFolderGrid, type FolderStyleId } from './guide-folder-styles.ts'
import css from './guide-grid.module.css'

/** 二级菜单的一行（tile.menu 描述；icon 已是可渲染 ReactNode）。 */
export interface FolderGridMenuItem {
  id: string
  label: string
  icon?: ReactNode
  onSelect(): void
}

/** 网格成员的结构化视图（guide-blocks 的 GuideTile 结构等价，解耦类型）。 */
export interface FolderGridTile {
  kind: string
  label: () => string
  description?(): string
  icon?(size: number): ReactNode
  keys?: readonly string[]
  open(): void
  menu?: { items(): FolderGridMenuItem[] }
}

/** 块拖动把手的拾起入口（guide-blocks 的 beginSession；本组件只发起成员拾起）。 */
export interface FolderGridBeginSession {
  (subject: { type: 'tile'; kind: string }, event: React.PointerEvent<HTMLElement>): void
}

export interface FolderGridProps {
  /** 所属文件夹组 id（落点判定与持久化键由调用方持有，这里只透传给格锚）。 */
  groupId: GuideGroupId
  /** 文件夹样式（已 resolve 过：合法白名单值）。 */
  style: FolderStyleId
  /** 渲染顺序里的成员（调用方已按 kindOrders 排好）。 */
  tiles: readonly FolderGridTile[]
  /** 拖拽拾起入口（透传 guide-blocks 的手势仲裁）。 */
  beginSession: FolderGridBeginSession
  /** 点击路由（直达 / 二级菜单，含吞掉窗口）。 */
  onTileClick(tile: FolderGridTile, event: React.MouseEvent<HTMLElement>): void
  /** 拖动中态（半透明指示）。 */
  draggingKind?: string
  /** 落点锚 kind 与先后（指示线画在该格的上/下缘）。 */
  dropAnchorKind?: string
  dropAfter?: boolean
}

/** 该格当前的落点/拖动类名拼接。 */
function cellClassName(tile: FolderGridTile, props: FolderGridProps): string {
  const parts = [css.folderCell]
  if (props.draggingKind === tile.kind) parts.push(css.folderCellDragging)
  if (props.dropAnchorKind === tile.kind) {
    parts.push(props.dropAfter === true ? css.folderCellDropAfter : css.folderCellDropBefore)
  }
  return parts.join(' ')
}

/**
 * 网格样式的文件夹体。P0 只接 `grid3`（3×3，成员全量、3 列流动）；其余非
 * list 样式在 P1/P2 扩展——未实现的 id 不会到达这里（切换菜单只列已实现的
 * 样式，见 guide-folder-styles 的菜单清单）。
 * @param props - 文件夹、样式与手势/点击路由。
 * @returns 文件夹体的网格（不含标题行——标题行由 guide-blocks 渲染）。
 */
export function FolderGrid(props: FolderGridProps): ReactNode {
  const { groupId, style, tiles, beginSession, onTileClick, draggingKind, dropAnchorKind, dropAfter } = props
  const plan = planFolderGrid(style, tiles.length)
  const gridStyle: CSSProperties | undefined = style === 'auto'
    ? { gridTemplateColumns: `repeat(${Math.max(1, plan.columns)}, minmax(0, 1fr))` }
    : undefined
  return (
    <div
      className={[css.folderGrid, style === 'grid3' ? css.folderGridGrid3 : ''].filter(Boolean).join(' ')}
      style={gridStyle}
    >
      {tiles.map(tile => (
        <button
          key={tile.kind}
          type="button"
          className={cellClassName(tile, { groupId, style, tiles, beginSession, onTileClick, draggingKind, dropAnchorKind, dropAfter })}
          data-dsh-guide-tile={tile.kind}
          title={tile.label()}
          aria-label={tile.label()}
          onPointerDown={(event) => { beginSession({ type: 'tile', kind: tile.kind }, event) }}
          onClick={(event) => { onTileClick(tile, event) }}
        >
          <span className={css.folderCellIcon} aria-hidden="true">{tile.icon?.(24)}</span>
        </button>
      ))}
    </div>
  )
}
