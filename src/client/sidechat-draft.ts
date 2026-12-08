/**
 * The side conversations' per-thread COMPOSER DRAFTS: a tiny module-level
 * store mapping thread id → the text sitting in the composer's textarea.
 * Backed by localStorage under `dsh-sidebar:sidechat-drafts:v1` (the repo's
 * `dsh-sidebar:*` key family) so a draft survives a tab switch, a floating
 * window and a full reload; the same shape of store as the read watermarks
 * (sidechat-unread.ts) — memory is authoritative, storage is hydrated once
 * on the first access and written through on every edit.
 *
 * Keys are THREAD ids, not tabs: two tabs bound to the same thread share one
 * draft, which is the honest semantics (the composer belongs to the
 * conversation, not to the window showing it). A thread with no entry reads
 * as '' — no entry is created until the reader actually types.
 *
 * Every write dispatches nothing: the composer is the only reader, and it
 * re-reads on binding changes. Storage failures (privacy mode, quota) and
 * corrupt payloads degrade silently to the in-memory copy for this page's
 * lifetime — the draft never throws into a render path.
 *
 * The tail is capped ({@link SIDEDCHAT_DRAFTS_MAX}): a thread whose draft was
 * cleared (send succeeded) drops out of the bucket, so the map only ever
 * holds threads the reader typed into and did not finish; the oldest entries
 * (insertion order) are dropped beyond the cap.
 */

const STORAGE_KEY = 'dsh-sidebar:sidechat-drafts:v1'

/** Newest-writes-kept cap on the stored map: the tail (oldest keys) is lost. */
export const SIDEDCHAT_DRAFTS_MAX = 50

/** The empty snapshot: a stable reference so equality checks never loop. */
const EMPTY: Readonly<Record<string, string>> = {}

/** Parse one stored payload; anything malformed reads as "no drafts". */
function parseDrafts(raw: string | null): Readonly<Record<string, string>> {
  if (raw === null) return EMPTY
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return EMPTY
    const next: Record<string, string> = {}
    for (const [id, text] of Object.entries(parsed as Record<string, unknown>)) {
      // Only non-empty strings are drafts; an empty value is a cleared one —
      // never resurrected as an entry.
      if (typeof text === 'string' && text !== '') next[id] = text
    }
    return Object.keys(next).length === 0 ? EMPTY : next
  } catch {
    // A hand-edit / truncated write must never surface as an exception.
    return EMPTY
  }
}

class SidechatDraftStore {
  private drafts: Readonly<Record<string, string>> = EMPTY
  /** Storage is read exactly once (first access, i.e. page load): afterwards
   *  memory is authoritative and every edit writes through, so a failed
   *  write cannot clobber fresher in-memory text on the next read. */
  private hydrated = false

  private hydrate(): void {
    if (this.hydrated) return
    this.hydrated = true
    try {
      this.drafts = parseDrafts(localStorage.getItem(STORAGE_KEY))
    } catch {
      // Storage unavailable (privacy mode / hardened embeds): start empty
      // rather than throwing into a render.
      this.drafts = EMPTY
    }
  }

  /** The draft of one thread ('' = none). */
  read(threadId: string): string {
    this.hydrate()
    return this.drafts[threadId] ?? ''
  }

  /** Store one thread's draft; '' clears the entry (a sent message leaves
   *  nothing behind). Clearing a thread that has no entry is a no-op that
   *  still counts as the hydrating access. */
  write(threadId: string, text: string): void {
    this.hydrate()
    if (text === '') {
      if (!(threadId in this.drafts)) return
      const next = { ...this.drafts }
      delete next[threadId]
      this.drafts = Object.keys(next).length === 0 ? EMPTY : next
    } else {
      // Re-inserting moves the key to the END of the insertion order, so the
      // cap below always drops the LEAST recently typed draft.
      const next: Record<string, string> = {}
      for (const [id, value] of Object.entries(this.drafts)) {
        if (id !== threadId) next[id] = value
      }
      next[threadId] = text
      const keys = Object.keys(next)
      if (keys.length > SIDEDCHAT_DRAFTS_MAX) {
        for (const id of keys.slice(0, keys.length - SIDEDCHAT_DRAFTS_MAX)) delete next[id]
      }
      this.drafts = next
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.drafts))
    } catch {
      // Quota / privacy mode: this page's draft still holds; only the
      // cross-reload persistence is lost.
    }
  }
}

/** The page-level draft store (module singleton: every side-chat tab and
 *  floating window shares it, keyed per thread). */
export const sidechatDraftStore = new SidechatDraftStore()

/** The stored draft of one thread ('' = none). */
export function readSidechatDraft(threadId: string): string {
  return sidechatDraftStore.read(threadId)
}

/** Store one thread's draft; '' clears it (send succeeded / composer emptied). */
export function writeSidechatDraft(threadId: string, text: string): void {
  sidechatDraftStore.write(threadId, text)
}
