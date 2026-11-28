/**
 * The chunk-resident FILES window (the `files` lazy chunk): a light stub
 * module so the core-bundle tab descriptor can mount the editor host without
 * statically pulling FileTree / TreePanel / the tree mutation + upload stack
 * (~260KB of source) into the startup path. The chunk itself
 * (src/client/chunks/files.tsx) loads on first render via /sidebar/bundle.
 *
 * Only `import type` reaches EditorHost.tsx here — type-only imports are
 * erased, so this module carries no runtime edge to the chunk's source.
 */
import type { ComponentType } from 'react'
import { lazyChunkComponent } from './lazy-chunk.tsx'
import type { EditorHostProps } from './EditorHost.tsx'

/** The files window, deferred until its tab is first mounted. */
export const LazyEditorHost = lazyChunkComponent<EditorHostProps>(
  'files',
  (mod) => mod.EditorHost as ComponentType<EditorHostProps> | undefined,
)
