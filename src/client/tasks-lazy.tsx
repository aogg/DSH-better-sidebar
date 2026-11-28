/**
 * The chunk-resident TASKS page (the `tasks` lazy chunk): a light stub so the
 * core-bundle tab descriptor can mount the subagent view without statically
 * pulling SubagentView + TasksGraph + TasksTree + the task cards (~320KB of
 * source) into the startup path. The chunk itself
 * (src/client/chunks/tasks.tsx) loads on first render via /sidebar/bundle.
 *
 * Only `import type` reaches SubagentView.tsx here — type-only imports are
 * erased, so this file carries no runtime edge to the chunk's source.
 */
import type { ComponentType } from 'react'
import { lazyChunkComponent } from './lazy-chunk.tsx'
import type { SubagentViewProps } from './SubagentView.tsx'

/** The tasks page, deferred until its tab is first mounted. */
export const LazySubagentView = lazyChunkComponent<SubagentViewProps>(
  'tasks',
  (mod) => mod.SubagentView as ComponentType<SubagentViewProps> | undefined,
)
