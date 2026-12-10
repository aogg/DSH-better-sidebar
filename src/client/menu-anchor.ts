/**
 * Pointer-anchored Menu props that work on BOTH supported DSH generations.
 *
 * DSH 0.2.2-alpha.2 removed `Menu`'s `getAnchorRect` callback and replaced it
 * with CSS-anchored positioning: `anchorRef` names the trigger element and
 * `anchorPoint` carries the raw {x, y} for open-at-pointer menus (upgrade
 * guide `css-anchored-menus`). The 0.2.0 generation only knows
 * `getAnchorRect`, and both components destructure a fixed prop list — an
 * unknown extra prop is dropped, never forwarded — so passing BOTH props is
 * safe in both directions:
 *
 * - 0.2.0-rc.x: `getAnchorRect` positions the portaled list; `anchorPoint`
 *   is dropped.
 * - 0.2.2-rc.5: `anchorPoint` positions the anchored menu; `getAnchorRect`
 *   is dropped.
 *
 * `pointerMenuAnchor` is therefore the ONE seam for every open-at-pointer
 * menu in this plugin (tab bar row menu, file tree row menu, editor gutter
 * menu, changes file/history menus). The props object is typed loosely on
 * purpose: the pinned devDependencies carry the 0.2.0 typings, which do not
 * declare `anchorPoint`, so a strict prop type would reject the very key the
 * new host needs — the cast documents that gap instead of hiding it.
 */

/** Client-viewport coordinates of the menu's anchor point (the pointer). */
export interface MenuPoint {
  x: number
  y: number
}

/**
 * Build the anchor props for a menu opened at a pointer position.
 * @param point - the anchor coordinates, or null while the menu is closed.
 * @returns props to spread onto the host `Menu` (both generations' spellings).
 */
export function pointerMenuAnchor(point: MenuPoint | null): Record<string, unknown> {
  return {
    // 0.2.0 generation: portal mode measures through this callback.
    getAnchorRect: () => (point === null ? null : new DOMRect(point.x, point.y, 0, 0)),
    // 0.2.2 generation: CSS-anchor mode reads this raw point.
    anchorPoint: point === null ? undefined : { x: point.x, y: point.y },
  }
}
