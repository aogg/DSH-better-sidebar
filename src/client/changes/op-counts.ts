/**
 * The changes page's op-count badge cache: one number per session, written by
 * the tab's poller, read synchronously by the tab-strip badge during render.
 *
 * Its own module (and not part of changes/ChangesTab.tsx) for the same reason
 * git-history-request.ts has one: the READER is the core descriptor
 * `builtins/tabs.tsx`, and importing `opCountOf` from the tab module would
 * drag the whole changes page (four lenses + the diff stack) into the startup
 * bundle — i.e. it would undo the `changes` chunk. This module holds only the
 * map, and the map lives on the page-global channel (src/client/shared-state.ts)
 * because the WRITER ends up in the changes chunk while the reader stays in
 * the core bundle: two private copies would freeze the badge at its first
 * value.
 * @module dsh-better-sidebar/changes/op-counts
 */
import { sharedSlot } from '../shared-state.ts'

/** Live op count per session (a badge cannot fetch — it must resolve
 *  synchronously during render). */
const opCounts = sharedSlot<Map<string, number>>('changes-op-counts', () => new Map())

/** The session's traced-op count as of the last poll (undefined before the
 *  tab has ever pulled; 0 hides the badge pill). */
export function opCountOf(sessionId: string): number | undefined {
  return opCounts.get(sessionId)
}

/** Publish one poll's folded op count (the changes tab's own poller). */
export function setOpCount(sessionId: string, count: number): void {
  opCounts.set(sessionId, count)
}
