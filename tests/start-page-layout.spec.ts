/**
 * 开始页两处布局的样式契约（不跑浏览器，直接读 *.module.css 的规则体）：
 *
 * 1. 主区 hero 快捷入口（src/client/sidebar/start-links.module.css）是**平铺**
 *    布局——flex-wrap，每块宽度跟内容走，一行能铺几块铺几块，放不下换行；
 *    标题 nowrap 且**不做省略号截断**（用户明确不要 "…"）。
 *    历史两版的反例一并钉住：auto-fill + minmax（每块过窄 → 全截断）与
 *    repeat(2, …)（竖排两列）都不许回来。
 * 2. 侧边栏 guide 起始页分组块（src/client/native/guide-blocks.module.css）在
 *    大文件夹方案（docs/plans/2026-12-12-launcher-folder-grid.md §2.1）下换成
 *    **桌面栅格容器**：CSS Grid `auto-fill + minmax(240px, 1fr)`，列数随容器
 *    宽度自适应，960px 上限保留居中；块 = 栅格里的文件夹格子（占满自己的列、
 *    同行等高），不再按最宽入口行撑宽；
 *    `list` 样式的入口行文字同样不许省略号截断；
 *    旧的「140px 下限 + ≤443px 落单末块跨行」规则必须删干净，别留冲突。
 *
 * 颜色令牌契约在 tests/theme.spec.ts 里统一抓，本文件只管几何/截断规则。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/** 只保留声明、剔除注释（注释里会出现历史反例的写法，不能进断言）。 */
function declarationsOf(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

/** 取出一条规则声明的 body（选择器精确匹配，注释先剔除）。 */
function ruleBody(css: string, selector: string): string {
  const source = declarationsOf(css)
  const index = source.indexOf(`\n${selector} {`)
  if (index < 0) throw new Error(`missing rule: ${selector}`)
  const start = source.indexOf('{', index)
  const end = source.indexOf('}', start)
  if (start < 0 || end < 0) throw new Error(`unterminated rule: ${selector}`)
  return source.slice(start + 1, end)
}

const startLinks = declarationsOf(readFileSync('src/client/sidebar/start-links.module.css', 'utf8'))
const guideBlocks = declarationsOf(readFileSync('src/client/native/guide-blocks.module.css', 'utf8'))
const guideGrid = declarationsOf(readFileSync('src/client/native/guide-grid.module.css', 'utf8'))

describe('hero 快捷入口：平铺 + 不截断标题', () => {
  it('入口行是自动换行的平铺（flex-wrap），不是固定列网格', () => {
    const row = ruleBody(startLinks, '.row')
    expect(row).toMatch(/display:\s*flex/)
    expect(row).toMatch(/flex-wrap:\s*wrap/)
    expect(row).toMatch(/justify-content:\s*center/)
    // 整宽自适应：不再把行钉在 720px（面板 1200/1600 时一行能多铺几块）。
    expect(row).not.toMatch(/width:\s*min\(720px/)
    // 两版反例：自适应多列（过窄截断）与固定两列（竖排）。
    expect(row).not.toMatch(/grid-template-columns/)
    expect(startLinks).not.toMatch(/repeat\(2,\s*minmax/)
    expect(startLinks).not.toMatch(/auto-fill/)
  })

  it('每块宽度跟内容走（fit-content），不被拉伸也不被压缩', () => {
    const pill = ruleBody(startLinks, '.pill')
    expect(pill).toMatch(/flex:\s*0\s+0\s+auto/)
    // 旧版靠 min-width: 0 让标题可以被压窄截断——平铺方案不需要它。
    expect(pill).not.toMatch(/min-width:\s*0\b/)
  })

  it('标题 nowrap 但不做省略号截断（不出现 text-overflow / overflow: hidden）', () => {
    const label = ruleBody(startLinks, '.label')
    expect(label).toMatch(/white-space:\s*nowrap/)
    expect(label).not.toMatch(/text-overflow/)
    expect(label).not.toMatch(/overflow:\s*hidden/)
  })
})

describe('guide 分组块：桌面栅格容器（大文件夹）+ 不截断入口文字', () => {
  it('容器是桌面栅格（CSS Grid auto-fill 列，960px 上限保留），块占栅格格子', () => {
    const container = ruleBody(guideBlocks, '.container')
    expect(container).toMatch(/display:\s*grid/)
    expect(container).toMatch(/grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(240px,\s*1fr\)\)/)
    // 超宽面板 960px 上限保留（已决）：居中观感不丢。
    expect(container).toMatch(/max-width:\s*960px/)
    expect(container).not.toMatch(/auto-fit/)
    // 块 = 栅格里的文件夹格子：flex 时代的自适应宽（flex / min-width:min-content）
    // 随 flex 容器作废，min-width: 0 允许列内收缩。
    const block = ruleBody(guideBlocks, '.block')
    expect(block).not.toMatch(/flex:\s*1/)
    expect(block).toMatch(/min-width:\s*0/)
    expect(block).toMatch(/max-width:\s*100%/)
    // 旧口径的 140px 下限 / 三轨推导不许残留。
    expect(guideBlocks).not.toMatch(/minmax\(140px/)
  })

  it('旧的「≤443px 落单末块跨满整行」容器查询删干净（新布局不再需要）', () => {
    expect(guideBlocks).not.toMatch(/@container/)
    expect(guideBlocks).not.toMatch(/443px/)
    expect(guideBlocks).not.toMatch(/nth-child\(odd\)/)
  })

  it('入口文字不许省略号截断；块与入口都有拖动视觉态', () => {
    const label = ruleBody(guideBlocks, '.tileLabel')
    expect(label).toMatch(/white-space:\s*nowrap/)
    expect(label).not.toMatch(/text-overflow/)
    expect(label).not.toMatch(/overflow:\s*hidden/)
    // 拖动反馈：被拖块/入口半透明，落点指示线两块都有（只用令牌上色）。
    expect(ruleBody(guideBlocks, '.blockDragging,\n.tileDragging')).toMatch(/opacity:\s*0?\.\d+/)
    expect(guideBlocks).toMatch(/\.blockDropBefore::before[\s\S]*?background:\s*var\(--dsw-alias-/)
    expect(guideBlocks).toMatch(/\.tileDropAfter::after[\s\S]*?background:\s*var\(--dsw-alias-/)
    // 触摸纵向滚动语义保留（手势被浏览器接管 → pointercancel）。
    expect(guideBlocks).toMatch(/touch-action:\s*pan-y/)
    expect(ruleBody(guideBlocks, '.blockTitle')).toMatch(/cursor:\s*grab/)
  })
})

describe('guide 大文件夹网格（触摸手势契约，P2 核对钉死）', () => {
  it('网格格 pan-y（纵滚让渡、拖动 pointercancel 无损）；横排家族局部 pan-x（横滑优先——已决）', () => {
    // 网格格子与列表行同一纵向语义：拖拽/穿透判定的 260ms/8px 仲裁不动。
    expect(ruleBody(guideGrid, '.folderCell')).toMatch(/touch-action:\s*pan-y/)
    // 横排样式横滑优先（拍板 §11-7）：行容器与行内格子都 pan-x。
    expect(ruleBody(guideGrid, '.folderGridRow')).toMatch(/touch-action:\s*pan-x/)
    expect(ruleBody(guideGrid, '.rowCell')).toMatch(/touch-action:\s*pan-x/)
    // 浮层成员格（真按钮）同为 pan-y。
    const overlayGrid = declarationsOf(readFileSync('src/client/native/guide-folder-overlay.module.css', 'utf8'))
    expect(ruleBody(overlayGrid, '.overlayCell')).toMatch(/touch-action:\s*pan-y/)
  })

  it('拖动视觉态与落点指示线在网格格上同样只用令牌上色', () => {
    expect(guideGrid).toMatch(/\.folderCellDropBefore::before[\s\S]*?background:\s*var\(--dsw-alias-/)
    expect(guideGrid).toMatch(/\.folderCellDropAfter::after[\s\S]*?background:\s*var\(--dsw-alias-/)
  })
})
