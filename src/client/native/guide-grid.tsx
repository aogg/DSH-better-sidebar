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
 * 溢出（方案 §3）：预览容量来自 planFolderGrid（guide-folder-styles.ts）——
 * 有溢出时可见成员格 = 容量 − 1，最后一个格位是独立的「+N」展开格（成员格
 * 点击 = 直达，+N 格点击 = 展开浮层，两者不打架）；`row` 的 +N 是行尾胶囊，
 * 同语义。`hero` 是 1 大 + 小格堆叠的特形布局。
 *
 * P2 起六样式齐备：`grid3`/`grid2`/`hero`/`row`/`auto`（`list` 由调用方渲染）。
 * 键盘导航（P2）：格是真按钮，Tab 序 = 渲染顺序；网格样式（grid2/grid3/auto）
 * 另支持方向键按列数移动（←→±1、↑↓±列数，端点收拢），hero/row 按 DOM 序
 * 线性左右移动——Enter 打开与 Esc 关浮层是原生/Modal 行为，不在此重造。
 */
import { useRef } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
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
  /** 文件夹样式（已 resolve 过：合法且本构建已实现的白名单值）。 */
  style: FolderStyleId
  /** 渲染顺序里的成员（调用方已按 kindOrders 排好）。 */
  tiles: readonly FolderGridTile[]
  /** 拖拽拾起入口（透传 guide-blocks 的手势仲裁）。 */
  beginSession: FolderGridBeginSession
  /** 点击路由（直达 / 二级菜单，含吞掉窗口）。 */
  onTileClick(tile: FolderGridTile, event: React.MouseEvent<HTMLElement>): void
  /** 「+N」展开格点击 = 展开文件夹浮层（guide-blocks 持有浮层状态）。 */
  onExpand(groupId: GuideGroupId): void
  /** +N 格的无障碍文案（含完整数字，词典插值）。 */
  moreAriaLabel(overflow: number): string
  /** 拖动中态（半透明指示）。 */
  draggingKind?: string
  /** 落点锚 kind 与先后（指示线画在该格的上/下缘）。 */
  dropAnchorKind?: string
  dropAfter?: boolean
}

/** FolderGridProps 去掉本组件才关心的派生参数（透传给单元格组件用）。 */
type CellEnv = Omit<FolderGridProps, 'tiles' | 'style'>

/** 该格当前的落点/拖动类名拼接。 */
function cellClassName(tile: FolderGridTile, env: CellEnv): string {
  const parts = [css.folderCell]
  if (env.draggingKind === tile.kind) parts.push(css.folderCellDragging)
  if (env.dropAnchorKind === tile.kind) {
    parts.push(env.dropAfter === true ? css.folderCellDropAfter : css.folderCellDropBefore)
  }
  return parts.join(' ')
}

/**
 * 成员图标格（穿透点击的载体）：网格/行共用——点击直达，拖拽拾起沿用
 * guide-blocks 仲裁；仅图标（`hero` 大格带标签），全名走 `title` 悬停。
 */
function MemberCell(props: { tile: FolderGridTile; env: CellEnv; iconSize: number; variant?: 'heroMain' | 'heroSmall' | 'rowCell' }): ReactNode {
  const { tile, env, iconSize, variant } = props
  const variantClass = variant === 'heroMain' ? css.heroMain
    : variant === 'heroSmall' ? css.heroSmall
    : variant === 'rowCell' ? css.rowCell
    : ''
  return (
    <button
      type="button"
      className={[cellClassName(tile, env), variantClass].filter(Boolean).join(' ')}
      data-dsh-guide-tile={tile.kind}
      title={tile.label()}
      aria-label={tile.label()}
      onPointerDown={(event) => { env.beginSession({ type: 'tile', kind: tile.kind }, event) }}
      onClick={(event) => { env.onTileClick(tile, event) }}
    >
      <span className={css.folderCellIcon} aria-hidden="true">{tile.icon?.(iconSize)}</span>
      {variant === 'heroMain' && <span className={css.folderCellLabel} aria-hidden="true">{tile.label()}</span>}
    </button>
  )
}

/**
 * 「+N」展开格（方案 §3：独立格位——成员格点击=直达，+N 格点击=展开浮层，
 * 两者不打架）。它不是成员、不发拖拽会话、不带 tile 锚：指针落点保持「块」
 * 语义（空白区不拦截的延伸——点它只开浮层）。shape 选格形：默认方格（网格），
 * `compact` = row 行尾胶囊，`small` = hero 堆叠小格。
 */
function MoreCell(props: { groupId: GuideGroupId; overflow: number; env: CellEnv; shape?: 'compact' | 'small' }): ReactNode {
  const { groupId, overflow, env, shape } = props
  const aria = env.moreAriaLabel(overflow)
  return (
    <button
      type="button"
      className={[css.folderCell, css.folderCellMore, shape === 'compact' ? css.folderCellMoreCompact : shape === 'small' ? css.heroSmall : ''].filter(Boolean).join(' ')}
      data-dsh-guide-folder-more={groupId}
      title={aria}
      aria-label={aria}
      onClick={(event) => {
        event.stopPropagation()
        env.onExpand(groupId)
      }}
    >
      <span className={css.folderCellMoreText} aria-hidden="true">+{overflow}</span>
    </button>
  )
}

/**
 * 网格样式的文件夹体。P1 接 `grid3`（3×3）/`grid2`（2×2）/`hero`（1 大 +
 * 小格堆叠）/`row`（横排 + 行尾 +N 胶囊，局部 pan-x 横滑优先——已决）；
 * 其余非 list 样式在 P2 扩展——未实现的 id 不会到达这里（切换菜单只列已
 * 实现的样式，见 guide-folder-styles 的菜单清单）。
 * @param props - 文件夹、样式与手势/点击/展开路由。
 * @returns 文件夹体的网格（不含标题行——标题行由 guide-blocks 渲染）。
 */
/**
 * 网格样式的文件夹体。P2 起接 `grid3`（3×3）/`grid2`（2×2）/`hero`（1 大 +
 * 小格堆叠）/`row`（横排 + 行尾 +N 胶囊，局部 pan-x 横滑优先——已决）/
 * `auto`（按成员数 1–3 列自适应）。
 * @param props - 文件夹、样式与手势/点击/展开路由。
 * @returns 文件夹体的网格（不含标题行——标题行由 guide-blocks 渲染）。
 */
export function FolderGrid(props: FolderGridProps): ReactNode {
  const { groupId, style, tiles, onExpand, moreAriaLabel } = props
  const containerRef = useRef<HTMLDivElement | null>(null)
  const env: CellEnv = {
    groupId,
    beginSession: props.beginSession,
    onTileClick: props.onTileClick,
    onExpand,
    moreAriaLabel,
    ...(props.draggingKind !== undefined ? { draggingKind: props.draggingKind } : {}),
    ...(props.dropAnchorKind !== undefined ? { dropAnchorKind: props.dropAnchorKind } : {}),
    ...(props.dropAfter !== undefined ? { dropAfter: props.dropAfter } : {}),
  }
  const plan = planFolderGrid(style, tiles.length)
  const visible = tiles.slice(0, plan.memberSlots)
  /**
   * 方向键网格导航（P2）：成员格/+N 格之间按方向移动焦点。网格样式按
   * plan.columns 走二维（←→±1、↑↓±列数）；hero/row 布局无稳定列语义，
   * 退化为 DOM 序线性的左右移动。端点收拢（不环绕），非方向键不拦截。
   */
  const onGridKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const container = containerRef.current
    if (container === null) return
    const cells = [...container.querySelectorAll<HTMLButtonElement>('[data-dsh-guide-tile], [data-dsh-guide-folder-more]')]
    const current = cells.findIndex(cell => cell === event.target)
    if (current < 0) return
    const columns = style === 'grid2' || style === 'grid3' || style === 'auto' ? Math.max(1, plan.columns) : 1
    let next = current
    if (event.key === 'ArrowRight') next = current + 1
    else if (event.key === 'ArrowLeft') next = current - 1
    else if (event.key === 'ArrowDown') next = current + columns
    else if (event.key === 'ArrowUp') next = current - columns
    else return
    event.preventDefault()
    cells[Math.min(cells.length - 1, Math.max(0, next))]?.focus()
  }
  if (style === 'hero') {
    // 突出首图标：左侧大格（首成员 + 标签），右侧小格堆叠（含 +N 小格）。
    const [main, ...smalls] = visible
    return (
      <div ref={containerRef} className={[css.folderGrid, css.folderGridHero].join(' ')} onKeyDown={onGridKeyDown}>
        {main !== undefined && <MemberCell tile={main} env={env} iconSize={28} variant="heroMain" />}
        <div className={css.heroStack}>
          {smalls.map(tile => <MemberCell key={tile.kind} tile={tile} env={env} iconSize={16} variant="heroSmall" />)}
          {plan.hasMore && <MoreCell groupId={groupId} overflow={plan.overflow} env={env} shape="small" />}
        </div>
      </div>
    )
  }
  if (style === 'row') {
    // 横排预览：1×N 横排（溢出横向滚动看全部——局部 pan-x 横滑优先），行尾 +N 胶囊。
    return (
      <div ref={containerRef} className={[css.folderGrid, css.folderGridRow].join(' ')} onKeyDown={onGridKeyDown}>
        {visible.map(tile => <MemberCell key={tile.kind} tile={tile} env={env} iconSize={22} variant="rowCell" />)}
        {plan.hasMore && <MoreCell groupId={groupId} overflow={plan.overflow} env={env} shape="compact" />}
      </div>
    )
  }
  // grid2（2 列）/ grid3（3 列）：CSS 变体给列数；auto 按规划内联列数（1 个→
  // 1 列、2 个→2 列、≥3 个→3 列，P2）。
  const gridStyle: CSSProperties | undefined = style === 'auto'
    ? { gridTemplateColumns: `repeat(${Math.max(1, plan.columns)}, minmax(0, 1fr))` }
    : undefined
  return (
    <div
      ref={containerRef}
      className={[css.folderGrid, style === 'grid2' ? css.folderGridGrid2 : style === 'grid3' ? css.folderGridGrid3 : ''].filter(Boolean).join(' ')}
      style={gridStyle}
      onKeyDown={onGridKeyDown}
    >
      {visible.map(tile => <MemberCell key={tile.kind} tile={tile} env={env} iconSize={24} />)}
      {plan.hasMore && <MoreCell groupId={groupId} overflow={plan.overflow} env={env} />}
    </div>
  )
}
