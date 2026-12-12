/**
 * Unit tests for the folder grid renderer & expand overlay
 * (src/client/native/guide-grid.tsx + guide-folder-overlay.tsx，大文件夹 P1)：
 *
 * - 各网格样式的渲染形状：grid3/grid2（列变体）、hero（1 大 + 小格堆叠、
 *   仅大格带标签）、row（横排 + 行尾 +N 胶囊）；
 * - 溢出（方案 §3）：可见成员格 = 容量 − 1，最后一个格位是独立的「+N」展开格
 *   （成员格点击=直达，+N 格点击=展开浮层，两者不打架；+N 不带成员锚、不发
 *   拖拽会话，aria 带完整数字）；
 * - 穿透点击：成员格点击走 onTileClick、pointerdown 发成员拖拽拾起；
 * - 展开浮层：全量成员、全名标签、键帽；格内单击直达；Esc / 外点（mask）
 *   关闭；关闭后焦点还原到打开前的元素（Modal 层负责，回焦钉死）。
 *
 * 颜色令牌契约在 tests/theme.spec.ts 统一抓；样式 id 白名单/预览规划在
 * tests/guide-folder-styles.spec.ts；与 guide 块的集成（标题单击展开、拖拽
 * 吞掉标题点击、落盘）在 tests/guide-blocks.spec.tsx。
 */
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react-dom/test-utils'
// First import: browser globals before the primitive-carrying sidebar graph loads.
import './browser-globals.ts'
import { createElement } from 'react'
import { setupReactAct, renderRoot, type RenderedRoot } from './test-utils.ts'
import { FolderGrid, type FolderGridProps, type FolderGridTile } from '../src/client/native/guide-grid.tsx'
import { FolderOverlay } from '../src/client/native/guide-folder-overlay.tsx'
import { t } from '../src/client/locales.ts'
import type { GuideGroupId } from '../src/client/native/guide-groups.ts'

setupReactAct()

/** 造一个假成员 tile（kind 即标签；icon 传可识别的 span，open/onSelect 取证）。 */
function fakeTile(kind: string): FolderGridTile {
  return {
    kind,
    label: () => kind,
    icon: () => createElement('span', null, `icon:${kind}`),
    open: () => {},
  }
}

/** 造 n 个假成员。 */
function fakeTiles(n: number): FolderGridTile[] {
  return Array.from({ length: n }, (_, index) => fakeTile(`tile-${index + 1}`))
}

/** FolderGrid 的公共桩路由（取证 onTileClick / onExpand / beginSession）。 */
function gridEnv(overrides: Partial<FolderGridProps> = {}): FolderGridProps {
  return {
    groupId: 'quickstart' as GuideGroupId,
    style: 'grid3',
    tiles: [],
    beginSession: vi.fn(),
    onTileClick: vi.fn(),
    onExpand: vi.fn(),
    moreAriaLabel: (overflow: number) => t('folderOverflowAria', { count: overflow }),
    ...overrides,
  }
}

/** 渲染一次 FolderGrid 并返回句柄（afterEach 统一卸载）。 */
function mountGrid(props: FolderGridProps): RenderedRoot {
  return renderRoot(createElement(FolderGrid, props))
}

/** 当前挂载里成员格 kind 序（只数带成员锚的格——+N 格没有锚）。 */
function memberKinds(container: HTMLElement): string[] {
  return [...container.querySelectorAll('[data-dsh-guide-tile]')].map(node => node.getAttribute('data-dsh-guide-tile') ?? '')
}

/** 「+N」展开格（无成员锚，按 data-dsh-guide-folder-more 找）。 */
function moreCell(container: HTMLElement): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>('[data-dsh-guide-folder-more]')
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('FolderGrid（网格样式渲染）', () => {
  it('grid3：成员全量成格（≤9 无溢出），点击直达、pointerdown 发成员拾起', () => {
    const env = gridEnv({ tiles: fakeTiles(3) })
    const view = mountGrid(env)
    expect(memberKinds(view.container)).toEqual(['tile-1', 'tile-2', 'tile-3'])
    expect(moreCell(view.container)).toBeNull()
    const cell = view.container.querySelector<HTMLButtonElement>('[data-dsh-guide-tile="tile-2"]')
    expect(cell?.getAttribute('title')).toBe('tile-2')
    act(() => { cell!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(env.onTileClick).toHaveBeenCalledTimes(1)
    act(() => { cell!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })) })
    expect(env.beginSession).toHaveBeenCalledWith({ type: 'tile', kind: 'tile-2' }, expect.anything())
    view.unmount()
  })

  it('grid2：2 列变体类挂在网格容器上', () => {
    const view = mountGrid(gridEnv({ style: 'grid2', tiles: fakeTiles(3) }))
    expect(view.container.querySelector('[class*="folderGridGrid2"]')).not.toBeNull()
    expect(view.container.querySelector('[class*="folderGridGrid3"]')).toBeNull()
    view.unmount()
  })

  it('hero：首成员大格带标签文字，其余小格仅图标；溢出时 +N 小格收进堆叠', () => {
    const view = mountGrid(gridEnv({ style: 'hero', tiles: fakeTiles(6) }))
    // 溢出（容量 4）：可见成员 = 3（1 大 + 2 小），+N = 6 − 3 = 3。
    expect(memberKinds(view.container)).toEqual(['tile-1', 'tile-2', 'tile-3'])
    const main = view.container.querySelector('[class*="heroMain"]')!
    expect(main.textContent).toContain('tile-1')
    expect(view.container.querySelectorAll('[class*="heroSmall"]').length).toBe(3) // 2 小成员格 + 1 个 +N 小格
    const more = moreCell(view.container)!
    expect(more.textContent).toContain('+3')
    expect(more.getAttribute('aria-label')).toBe(t('folderOverflowAria', { count: 3 }))
    view.unmount()
  })

  it('row：横排可见 5，行尾 +N 胶囊（compact）带完整数字 aria', () => {
    const view = mountGrid(gridEnv({ style: 'row', tiles: fakeTiles(8) }))
    // 溢出（容量 5）：可见成员 = 4，+N = 8 − 4 = 4。
    expect(memberKinds(view.container)).toEqual(['tile-1', 'tile-2', 'tile-3', 'tile-4'])
    const more = moreCell(view.container)!
    expect(more.className).toContain('MoreCompact')
    expect(more.getAttribute('aria-label')).toBe(t('folderOverflowAria', { count: 4 }))
    expect(view.container.querySelector('[class*="rowCell"]')).not.toBeNull()
    view.unmount()
  })

  it('溢出（grid3）：12 成员 → 8 成员格 + 独立「+N」展开格（不带成员锚）', () => {
    const view = mountGrid(gridEnv({ tiles: fakeTiles(12) }))
    expect(memberKinds(view.container)).toEqual(Array.from({ length: 8 }, (_, i) => `tile-${i + 1}`))
    const more = moreCell(view.container)!
    expect(more.querySelector('[data-dsh-guide-tile]')).toBeNull()
    expect(more.textContent).toContain('+4')
    expect(more.getAttribute('aria-label')).toBe(t('folderOverflowAria', { count: 4 }))
    view.unmount()
  })

  it('「+N」格点击 = onExpand（展开浮层），不发拖拽、不路由成员点击', () => {
    const env = gridEnv({ tiles: fakeTiles(12) })
    const view = mountGrid(env)
    const more = moreCell(view.container)!
    act(() => { more.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })) })
    act(() => { more.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(env.onExpand).toHaveBeenCalledWith('quickstart')
    expect(env.beginSession).not.toHaveBeenCalled()
    expect(env.onTileClick).not.toHaveBeenCalled()
    view.unmount()
  })

  it('无溢出容量内：grid3 九成员全显、无 +N 格', () => {
    const view = mountGrid(gridEnv({ tiles: fakeTiles(9) }))
    expect(memberKinds(view.container)).toHaveLength(9)
    expect(moreCell(view.container)).toBeNull()
    view.unmount()
  })
})

describe('FolderGrid（auto 自适应样式，P2）', () => {
  it('auto 列数按成员数自适应（内联 grid-template-columns）：1 个→1 列、2 个→2 列、≥3 个→3 列', () => {
    const one = mountGrid(gridEnv({ style: 'auto', tiles: fakeTiles(1) }))
    const gridOne = one.container.querySelector<HTMLElement>('[class*="folderGrid"]')!
    expect(gridOne.style.gridTemplateColumns).toBe('repeat(1, minmax(0, 1fr))')
    one.unmount()
    const two = mountGrid(gridEnv({ style: 'auto', tiles: fakeTiles(2) }))
    expect(two.container.querySelector<HTMLElement>('[class*="folderGrid"]')!.style.gridTemplateColumns).toBe('repeat(2, minmax(0, 1fr))')
    two.unmount()
    const four = mountGrid(gridEnv({ style: 'auto', tiles: fakeTiles(4) }))
    expect(four.container.querySelector<HTMLElement>('[class*="folderGrid"]')!.style.gridTemplateColumns).toBe('repeat(3, minmax(0, 1fr))')
    expect(memberKinds(four.container)).toEqual(['tile-1', 'tile-2', 'tile-3', 'tile-4'])
    four.unmount()
  })

  it('auto 溢出与九宫格同容量（9）：12 成员 → 8 成员格 + 「+N」展开格', () => {
    const view = mountGrid(gridEnv({ style: 'auto', tiles: fakeTiles(12) }))
    expect(memberKinds(view.container)).toHaveLength(8)
    const more = moreCell(view.container)!
    expect(more.getAttribute('aria-label')).toBe(t('folderOverflowAria', { count: 4 }))
    view.unmount()
  })
})

describe('FolderGrid（方向键网格导航，P2）', () => {
  /** dispatch 一个方向键 keydown 到指定成员格（冒泡到容器被 React 接住）。 */
  function pressArrow(view: RenderedRoot, kind: string, key: string): void {
    const cell = view.container.querySelector<HTMLElement>(`[data-dsh-guide-tile="${kind}"]`)
    if (cell === null) throw new Error(`missing cell: ${kind}`)
    act(() => {
      cell.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
  }

  it('grid3：←→±1、↑↓±列数（3 列），端点收拢不环绕；Enter 打开不在此拦截', () => {
    const view = mountGrid(gridEnv({ style: 'grid3', tiles: fakeTiles(7) }))
    const cellOf = (index: number): HTMLElement =>
      view.container.querySelectorAll<HTMLElement>('[data-dsh-guide-tile]')[index]!
    cellOf(0).focus()
    pressArrow(view, 'tile-1', 'ArrowRight')
    expect(document.activeElement).toBe(cellOf(1))
    pressArrow(view, 'tile-2', 'ArrowDown')
    expect(document.activeElement).toBe(cellOf(4)) // 1 + 3 列 = 4
    pressArrow(view, 'tile-5', 'ArrowRight')
    expect(document.activeElement).toBe(cellOf(5))
    pressArrow(view, 'tile-6', 'ArrowUp')
    expect(document.activeElement).toBe(cellOf(2)) // 5 − 3 列 = 2
    view.unmount()
  })

  it('端点收拢：首格 ArrowLeft / 末格 ArrowDown 都停在边界', () => {
    const view = mountGrid(gridEnv({ style: 'grid3', tiles: fakeTiles(7) }))
    const cells = view.container.querySelectorAll<HTMLElement>('[data-dsh-guide-tile]')
    cells[0]!.focus()
    pressArrow(view, 'tile-1', 'ArrowLeft')
    expect(document.activeElement).toBe(cells[0])
    cells[6]!.focus()
    pressArrow(view, 'tile-7', 'ArrowDown')
    expect(document.activeElement).toBe(cells[6])
    view.unmount()
  })

  it('row 横排：方向键退化为 DOM 序线性左右移动', () => {
    const view = mountGrid(gridEnv({ style: 'row', tiles: fakeTiles(4) }))
    const cells = view.container.querySelectorAll<HTMLElement>('[data-dsh-guide-tile]')
    cells[1]!.focus()
    pressArrow(view, 'tile-2', 'ArrowRight')
    expect(document.activeElement).toBe(cells[2])
    pressArrow(view, 'tile-3', 'ArrowLeft')
    expect(document.activeElement).toBe(cells[1])
    view.unmount()
  })
})

describe('FolderOverlay（展开浮层）', () => {
  it('全量成员渲染：上图标下全名标签、键帽保留；格内单击直达（onTileClick）', () => {
    const onTileClick = vi.fn()
    const tiles = fakeTiles(3)
    tiles[0]!.keys = ['Ctrl', 'K']
    const view = renderRoot(createElement(FolderOverlay, {
      open: true,
      title: '常用',
      tiles,
      onTileClick,
      onClose: () => {},
    }))
    const cells = [...document.querySelectorAll('[data-dsh-guide-overlay-tile]')]
    expect(cells.map(node => node.getAttribute('data-dsh-guide-overlay-tile'))).toEqual(['tile-1', 'tile-2', 'tile-3'])
    expect(cells[0]!.textContent).toContain('tile-1')
    expect(cells[0]!.querySelectorAll('kbd').length).toBeGreaterThanOrEqual(2)
    // 浮层格不带成员拖拽锚（落点解析绝不命中浮层）。
    expect(document.querySelectorAll('[data-dsh-guide-overlay-tile][data-dsh-guide-tile]')).toHaveLength(0)
    act(() => { cells[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(onTileClick).toHaveBeenCalledTimes(1)
    expect(onTileClick.mock.calls[0]![0].kind).toBe('tile-2')
    view.unmount()
  })

  it('Esc 关闭（Modal 层），关闭后焦点还原到打开前的元素（回焦）', () => {
    const onClose = vi.fn()
    const opener = document.createElement('button')
    opener.textContent = 'opener'
    document.body.append(opener)
    opener.focus()
    const view = renderRoot(createElement(FolderOverlay, {
      open: true,
      title: '常用',
      tiles: fakeTiles(2),
      onTileClick: () => {},
      onClose,
    }))
    // 打开后初始焦点进浮层（首个可聚焦元素 = 第一格）。
    expect(document.activeElement).not.toBe(opener)
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
    view.unmount()
    // 卸载（= 关闭渲染）后焦点还原到打开前的元素。
    expect(document.activeElement).toBe(opener)
  })

  it('外点（mask 点击）关闭', () => {
    const onClose = vi.fn()
    const view = renderRoot(createElement(FolderOverlay, {
      open: true,
      title: '常用',
      tiles: fakeTiles(2),
      onTileClick: () => {},
      onClose,
    }))
    const mask = document.querySelector('[role="presentation"] [aria-hidden="true"]')
    expect(mask, 'Modal 必须渲染 mask 层').not.toBeNull()
    act(() => { mask!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(onClose).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it('open=false 渲染 null（关闭即无浮层 DOM）', () => {
    const view = renderRoot(createElement(FolderOverlay, {
      open: false,
      title: '常用',
      tiles: fakeTiles(2),
      onTileClick: () => {},
      onClose: () => {},
    }))
    expect(document.querySelector('[data-dsh-guide-overlay-tile]')).toBeNull()
    view.unmount()
  })
})
