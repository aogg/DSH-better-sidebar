/**
 * The side-chat THREAD binding — everything about "which thread is this tab?"
 * and the one-shot reopen seed — with no dependency on the chat page itself.
 *
 * Its own module because the side chat page (SideChatView) lives in the
 * `sidechat` lazy chunk while its bindings are read by the CORE bundle:
 *
 * - `sidechatThreadIdOf` is the descriptor's `dedupeKey` / `onClose` input
 *   (builtins/tabs.tsx) and the dock-back lookup of the floating-window layer
 *   (SidechatWindows.tsx) — a pure function over `tab.meta`;
 * - the reopen seed is PARKED by the page (a thread switch inside the chat
 *   parks the target id) and CONSUMED by the core descriptor's `createTab`
 *   (it mints the tab itself, so a seed's own meta never reaches it).
 *
 * Importing those from SideChatView.tsx instead would drag the whole chat page
 * into the startup bundle (undoing the chunk); keeping them here but with
 * plain module state would give the core and the chunk one seed slot EACH, and
 * a parked reopen would be silently dropped (a thread switch would open a
 * fresh thread). The seed therefore lives on the page-global channel
 * (src/client/shared-state.ts).
 * @module dsh-better-sidebar/sidechat-thread
 */
import { sharedSlot } from './shared-state.ts'
import type { SidebarTab } from './state.ts'

/** The thread a tab is bound to (durable in tab.meta across refreshes). */
export function sidechatThreadIdOf(tab: SidebarTab): string | undefined {
  const meta = tab.meta as { threadId?: unknown } | undefined
  return typeof meta?.threadId === 'string' ? meta.threadId : undefined
}

/** The parked reopen target's page-global slot (see the module doc). */
interface SidechatSeedState {
  parked: string | undefined
}

const seedState = sharedSlot<SidechatSeedState>('sidechat-reopen-seed', () => ({ parked: undefined }))

/** Park a thread id for the NEXT sidechat openTab to reattach. */
export function parkSidechatReopen(threadId: string): void {
  seedState.parked = threadId
}

/** Consume the parked reopen target (undefined = mint a fresh thread tab). */
export function consumeSidechatSeed(): string | undefined {
  const value = seedState.parked
  seedState.parked = undefined
  return value
}
