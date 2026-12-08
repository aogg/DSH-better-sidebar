/**
 * The Git lens' per-scope COMMIT MESSAGE DRAFTS, persisted to localStorage
 * under `dsh-sidebar:git-commit-drafts:v1` (the repo's `dsh-sidebar:*` key
 * family), keyed `${sessionId}\u0000${cwd}` — the exact key GitLens' in-memory
 * `commitDrafts` map already uses (#712), so the persisted bucket and the
 * live map never disagree about identity.
 *
 * A draft typed against one project must not submit verbatim under another
 * (the key carries both), and it must not vanish on a reload or a lens
 * unmount — it only leaves when a COMMIT SUCCEEDS (GitLens' own
 * `writeDraft('')` on the success callback), which clears the scope's entry
 * here too.
 *
 * Shape mirrors sidechat-unread.ts: memory is the source of truth, storage is
 * hydrated once on the first access and written through on every edit.
 * Storage failures (privacy mode, quota) and corrupt payloads degrade
 * silently to the in-memory copy — never a throw into a render path. The
 * bucket is capped ({@link GIT_COMMIT_DRAFTS_MAX}) so abandoned scopes cannot
 * grow it forever.
 */

const STORAGE_KEY = 'dsh-sidebar:git-commit-drafts:v1'

/** Stored drafts kept: the insertion-order tail (least recently typed) is lost. */
export const GIT_COMMIT_DRAFTS_MAX = 20

/** The empty snapshot: a stable reference so equality checks never loop. */
const EMPTY: Readonly<Record<string, string>> = {}

/** Parse one stored payload; anything malformed reads as "no drafts". */
function parseDrafts(raw: string | null): Readonly<Record<string, string>> {
  if (raw === null) return EMPTY
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return EMPTY
    const next: Record<string, string> = {}
    for (const [key, text] of Object.entries(parsed as Record<string, unknown>)) {
      // Only non-empty strings are drafts; an empty value is a cleared one —
      // never resurrected as an entry.
      if (typeof text === 'string' && text !== '') next[key] = text
    }
    return Object.keys(next).length === 0 ? EMPTY : next
  } catch {
    // A hand-edit / truncated write must never surface as an exception.
    return EMPTY
  }
}

class GitCommitDraftStore {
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
      // Storage unavailable (privacy mode / hardened embeds): start empty.
      this.drafts = EMPTY
    }
  }

  /** The whole draft map (GitLens seeds its state from this once). */
  readAll(): Readonly<Record<string, string>> {
    this.hydrate()
    return this.drafts
  }

  /** Store one scope's draft; '' clears the entry (a successful commit
   *  leaves nothing behind). Clearing an absent entry is a no-op. */
  write(key: string, text: string): void {
    this.hydrate()
    if (text === '') {
      if (!(key in this.drafts)) return
      const next = { ...this.drafts }
      delete next[key]
      this.drafts = Object.keys(next).length === 0 ? EMPTY : next
    } else {
      // Re-inserting moves the key to the END of the insertion order, so the
      // cap below always drops the LEAST recently typed draft.
      const next: Record<string, string> = {}
      for (const [id, value] of Object.entries(this.drafts)) {
        if (id !== key) next[id] = value
      }
      next[key] = text
      const keys = Object.keys(next)
      if (keys.length > GIT_COMMIT_DRAFTS_MAX) {
        for (const id of keys.slice(0, keys.length - GIT_COMMIT_DRAFTS_MAX)) delete next[id]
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

/** The page-level store (module singleton: every changes tab shares it). */
export const gitCommitDraftStore = new GitCommitDraftStore()

/** The whole persisted draft map (seed GitLens' state from this once). */
export function readGitCommitDrafts(): Readonly<Record<string, string>> {
  return gitCommitDraftStore.readAll()
}

/** Store one scope's draft; '' clears it (the commit succeeded). */
export function writeGitCommitDraft(key: string, text: string): void {
  gitCommitDraftStore.write(key, text)
}
