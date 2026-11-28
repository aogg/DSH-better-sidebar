/**
 * Lazy chunk entry: the CHANGES page (the unified changes tab) and the standalone
 * diff tab it opens into the workbench's diff pane. Built as
 * `lib/client-changes.js` and fetched on first render of a `git` / `diff` tab
 * (see chunk-loader.ts / changes-lazy.tsx).
 *
 * The page carries its own subtree: ChangesTab + the four lenses (GitLens,
 * SessionLens, RoundCommitsLens, RoundDiffLens) + the shared diff pane and the
 * unified-diff engine. Its module-level state that the CORE bundle also touches
 * is shared through src/client/shared-state.ts (the op-count badge the core
 * descriptor reads, the tab-loading spinner the core strip renders), so this
 * bundle inlining its own copy of those modules keeps them one store.
 *
 * Never import this module from the core bundle.
 */
export { ChangesTab } from '../changes/ChangesTab.tsx'
export { DiffTab } from '../DiffTab.tsx'
