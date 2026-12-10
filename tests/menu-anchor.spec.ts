/**
 * Unit tests for the dual-generation Menu anchor helper: every
 * open-at-pointer menu in the plugin spreads `pointerMenuAnchor(point)` so
 * the 0.2.0 generation reads `getAnchorRect` and the 0.2.2 generation reads
 * `anchorPoint` (upgrade guide v0.2.2-alpha.2 `css-anchored-menus` removed
 * the callback). Both hosts drop unknown props, so carrying both spellings
 * is the compatibility seam.
 */
// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { pointerMenuAnchor } from '../src/client/menu-anchor.ts'

describe('pointerMenuAnchor', () => {
  it('carries the 0.2.0 getAnchorRect rect at the point', () => {
    const props = pointerMenuAnchor({ x: 12, y: 34 }) as {
      getAnchorRect(): DOMRect | null
      anchorPoint?: { x: number; y: number }
    }
    const rect = props.getAnchorRect()
    expect(rect).not.toBeNull()
    expect(rect?.x).toBe(12)
    expect(rect?.y).toBe(34)
    expect(rect?.width).toBe(0)
    expect(rect?.height).toBe(0)
    expect(props.anchorPoint).toEqual({ x: 12, y: 34 })
  })

  it('reports no anchor while the menu is closed', () => {
    const props = pointerMenuAnchor(null) as { getAnchorRect(): DOMRect | null; anchorPoint?: unknown }
    expect(props.getAnchorRect()).toBeNull()
    expect(props.anchorPoint).toBeUndefined()
  })
})
