/**
 * The chunk-resident CHANGES page + diff tab (the `changes` lazy chunk): a
 * light stub module so the core-bundle tab descriptors can mount them without
 * statically pulling the changes subtree (ChangesTab + four lenses + the
 * shared diff pane + the unified-diff engine, ~220KB of source) into the
 * startup path. The chunk itself (src/client/chunks/changes.tsx) loads on
 * first render via /sidebar/bundle.
 *
 * Only `import type` reaches the real modules here — type-only imports are
 * erased, so this file carries no runtime edge to the chunk's source.
 * The op-count badge (shared-state 'changes-op-counts') and the tab spinner
 * ('tab-loading') therefore keep resolving to the SAME store as the core
 * bundle: the reads in builtins/tabs.tsx and TabBar stay live.
 */
import type { ComponentType } from 'react'
import { lazyChunkComponent } from './lazy-chunk.tsx'
import type { TabComponentProps } from './service.ts'
import type { DiffTabProps } from './DiffTab.tsx'

/** The unified changes tab, deferred until its tab is first mounted. */
export const LazyChangesTab = lazyChunkComponent<TabComponentProps>(
  'changes',
  (mod) => mod.ChangesTab as ComponentType<TabComponentProps> | undefined,
)

/** The diff tab, deferred until a change is first opened. */
export const LazyDiffTab = lazyChunkComponent<DiffTabProps>(
  'changes',
  (mod) => mod.DiffTab as ComponentType<DiffTabProps> | undefined,
)
