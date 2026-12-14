/**
 * 文件夹展开浮层（guide 起始页大文件夹 P1，方案
 * docs/plans/2026-12-12-launcher-folder-grid.md §4 的展开层）。
 *
 * 入口（已拍板）：块标题单击展开（260ms 按住仍是拖动把手——拾起过的点击被
 * guide-blocks 的 swallow 窗口吞掉）、「+N」格点击展开。浮层 = primitives
 * Modal（portal + Esc/外点关闭 + 焦点还原「回焦」由 Modal 承担），headless
 * 卡片里是放大版网格：全量成员、上图标下全名标签、带快捷键键帽；格内单击
 * 直达（onTileClick 原路由——「更多工具」菜单 tile 同样弹二级菜单）。
 *
 * 浮层不发拖拽会话（排序发生在文件夹本体；浮层格不挂 beginSession，也不带
 * `data-dsh-guide-tile` 锚——落点解析的 tile 查询绝不能命中浮层）。
 */
import type { ReactNode } from 'react'
import { Modal, ShortcutKeys } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { FolderGridTile } from './guide-grid.tsx'
import css from './guide-folder-overlay.module.css'

export interface FolderOverlayProps {
  /** 是否打开（false 时 Modal 渲染 null）。 */
  open: boolean
  /** 浮层标题 = 文件夹名（Modal 的 aria-label）。 */
  title: string
  /** 全量成员（调用方按 kindOrders 排好）。 */
  tiles: readonly FolderGridTile[]
  /** 点击路由（直达 / 二级菜单；调用方负责先关浮层再弹菜单）。 */
  onTileClick(tile: FolderGridTile, event: React.MouseEvent<HTMLElement>): void
  /** 关闭（Esc / 外点 / 程序关闭）；焦点还原由 Modal 处理。 */
  onClose(): void
}

/**
 * 文件夹展开浮层：放大版网格查看全部成员，行为与文件夹本体一致（穿透点击）。
 * @param props - 开关、标题与成员/点击/关闭路由。
 * @returns portal 浮层（关闭时 null）。
 */
export function FolderOverlay(props: FolderOverlayProps): ReactNode {
  return (
    <Modal
      open={props.open}
      onClose={props.onClose}
      title={props.title}
      headless
      backdropBlur={false}
      className={css.folderOverlayCard}
    >
      <div className={css.overlayGrid} role="group" aria-label={props.title}>
        {props.tiles.map(tile => (
          <button
            key={tile.kind}
            type="button"
            className={css.overlayCell}
            data-dsh-guide-overlay-tile={tile.kind}
            title={tile.label()}
            aria-label={tile.label()}
            onClick={(event) => { props.onTileClick(tile, event) }}
          >
            <span className={css.overlayCellIcon} aria-hidden="true">{tile.icon?.(24)}</span>
            <span className={css.overlayCellLabel} aria-hidden="true">{tile.label()}</span>
            {tile.keys !== undefined && tile.keys.length > 0 && (
              <ShortcutKeys keys={tile.keys} className={css.overlayCellKeys} />
            )}
          </button>
        ))}
      </div>
    </Modal>
  )
}
