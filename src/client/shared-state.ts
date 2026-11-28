/**
 * The page-global state channel.
 *
 * A lazy chunk bundle (lib/client-<name>.js, see tsdown.config chunkBundle)
 * is a SELF-CONTAINED script: every module it imports is inlined into it, so
 * the same source module exists twice on one page — once in the core bundle
 * and once in each chunk that uses it — and plain module-level state stops
 * being a page singleton. That is harmless for pure helpers, fatal for the
 * ones whose writer and reader end up on DIFFERENT sides of the split (a
 * tab's spinner written by the files chunk and read by the core tab strip,
 * the minted-id counter, a one-shot seed parked in the chunk and consumed by
 * the core descriptor's `createTab`, ...): the two copies silently desync.
 *
 * This module is the fix, and the sibling of chunk-loader.ts's
 * `__dshSidebarModuleSystem__` global: state that must be unique per page is
 * created ONCE and parked on a named slot of a plugin-owned page global, so
 * every copy of the declaring module (core or chunk, first load or HMR
 * re-activation) resolves to the same object.
 *
 * Contract:
 * - module public APIs keep their signatures; only the storage of the state
 *   moves behind {@link sharedSlot}, so no caller changes;
 * - the slot key names the state (kebab-case, module-scoped), never a class
 *   or an API — it only has to be unique inside this plugin's bag;
 * - the object returned by `create()` must be a stable container (a map, a
 *   set, a plain record). Anything captured inside it is whatever copy
 *   created it first, so a slot must never hold a value that only makes
 *   sense to the copy that wrote it (no `instanceof` checks between copies).
 *
 * Chunks load AFTER the core in practice (a chunk is fetched on first use of
 * its feature), so the core copy usually creates the slot and the chunk copy
 * adopts it; the order does not matter, both sides only need the identity.
 */

/** The plugin-owned page global carrying every shared slot. */
const SHARED_GLOBAL = '__dshSidebarShared__'

/**
 * Resolve (creating on first use) one page-global state slot.
 * @param key - slot name, unique inside the plugin's bag.
 * @param create - builds the state when no slot exists yet; runs exactly
 *   once per page (HMR re-activation included).
 * @returns the ONE instance every copy of the calling module shares.
 */
export function sharedSlot<T>(key: string, create: () => T): T {
  const g = globalThis as Record<string, unknown>
  // Explicit create-if-absent (no `??=`): the bag is read through a
  // `Record<string, unknown>` view, so the narrow form keeps the assignment
  // unambiguously typed for every compiler setting.
  let bag = g[SHARED_GLOBAL] as Record<string, unknown> | undefined
  if (bag === undefined) {
    bag = {}
    g[SHARED_GLOBAL] = bag
  }
  const existing = bag[key]
  if (existing !== undefined) return existing as T
  const created = create()
  bag[key] = created
  return created
}
