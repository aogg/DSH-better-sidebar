/**
 * The chunk-resident SIDE CHAT page (the `sidechat` lazy chunk): a light stub
 * module so both core-bundle mounts — the `sidechat` tab descriptor
 * (builtins/tabs.tsx) and the floating-window layer (SidechatWindows.tsx) —
 * can render the chat without pulling the page (transcript, composer, model
 * picker, push wiring; ~80KB of source plus its own deps) into the startup
 * path. The chunk itself (src/client/chunks/sidechat.tsx) loads on first
 * render via /sidebar/bundle.
 *
 * Only `import type` reaches SideChatView.tsx here — type-only imports are
 * erased, so this file carries no runtime edge to the chunk's source. The
 * popped-out-window READER in SidechatWindows keeps working because the
 * registry it subscribes to is page-global (sidechat-windows.ts +
 * shared-state.ts), not a module private to this stub.
 */
import type { ComponentType } from 'react'
import { lazyChunkComponent } from './lazy-chunk.tsx'
import type { SideChatViewProps } from './SideChatView.tsx'

/** The side chat page, deferred until its tab or a floating window renders. */
export const LazySideChatView = lazyChunkComponent<SideChatViewProps>(
  'sidechat',
  (mod) => mod.SideChatView as ComponentType<SideChatViewProps> | undefined,
)
