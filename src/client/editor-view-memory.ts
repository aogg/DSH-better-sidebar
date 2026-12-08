/**
 * The editor's per-file VIEW memory: the preview scroll position (task:
 * 「编辑器滚动位置」) and the last chosen view mode (task: 「预览/编辑模式切
 * 换」), both keyed `${sessionId}::${path}` and persisted to localStorage so a
 * reload (or a full viewer rebuild that outlives the module Map) restores
 * where the reader was.
 *
 * DESIGN BOUNDARY (do not break): this store remembers positions the USER
 * scrolled to and modes the USER picked. It deliberately knows nothing about
 * a link's landing line — `SidebarTab.line` (state.ts) is a one-shot
 * navigation target that the layout persistence already refuses to restore
 * ("a reload that yanked the reader back to a line they scrolled away from
 * days ago would be worse than starting at the top"). The two channels stay
 * disjoint: a link jump still lands on its fresh target (the editor's
 * `landedAtRef` effect wins), and only an ordinary open re-applies what is
 * stored here.
 *
 * Shape mirrors sidechat-unread.ts: memory is the source of truth (the
 * module-level Map TextEditor already used), storage is hydrated once on the
 * first access and written through afterwards. Scroll writes are HIGH
 * frequency (every scroll event), so the storage write is throttled onto a
 * trailing timer; a `pagehide` flush catches the last position before the
 * page goes away. Every storage error (privacy mode, quota) and corrupt
 * payload degrades silently — persistence is best-effort, the in-session
 * Map is not.
 */

const SCROLL_KEY = 'dsh-sidebar:editor-scroll:v1'
const MODE_KEY = 'dsh-sidebar:editor-mode:v1'

/** Stored entries kept per bucket: the insertion-order tail is dropped. */
export const EDITOR_VIEW_MEMORY_MAX = 200

/** How long a burst of scroll events waits before one storage write. */
const SCROLL_FLUSH_MS = 400

/** The same key TextEditor's `previewScrollKey` always built. */
export function editorViewKey(scope: { sessionId: string }, path: string): string {
  return `${scope.sessionId}::${path}`
}

/** Parse one stored map payload; anything malformed reads as empty. */
function parseMap(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/** Read the bucket into a typed record, dropping malformed values. */
function hydrate<T>(key: string, accept: (value: unknown) => boolean): Record<string, T> {
  try {
    const parsed = parseMap(localStorage.getItem(key))
    if (parsed === null) return {}
    const next: Record<string, T> = {}
    for (const [id, value] of Object.entries(parsed)) {
      if (accept(value)) next[id] = value as T
    }
    return next
  } catch {
    // Storage unavailable (privacy mode / hardened embeds): start empty.
    return {}
  }
}

class EditorScrollStore {
  private memory = new Map<string, number>()
  private hydrated = false
  private timer: ReturnType<typeof setTimeout> | undefined = undefined

  private hydrate(): void {
    if (this.hydrated) return
    this.hydrated = true
    this.memory = new Map(Object.entries(hydrate<number>(SCROLL_KEY, value => typeof value === 'number' && Number.isFinite(value) && value >= 0)))
  }

  /** The remembered scroll position of one file (0 = top / never scrolled). */
  read(scope: { sessionId: string }, path: string): number {
    this.hydrate()
    return this.memory.get(editorViewKey(scope, path)) ?? 0
  }

  /** Remember the user's scroll position. The Map updates synchronously (the
   *  restore path reads it on the next remount); the storage write rides the
   *  trailing timer so a fast scroll cannot turn into hundreds of writes. */
  write(scope: { sessionId: string }, path: string, top: number): void {
    this.hydrate()
    const key = editorViewKey(scope, path)
    // Re-set moves the key to the END of the Map's insertion order, so the
    // cap below always evicts the LEAST recently scrolled file.
    this.memory.delete(key)
    this.memory.set(key, top)
    while (this.memory.size > EDITOR_VIEW_MEMORY_MAX) {
      const oldest = this.memory.keys().next().value
      if (oldest === undefined) break
      this.memory.delete(oldest)
    }
    if (this.timer === undefined) {
      this.timer = setTimeout(() => { this.flush() }, SCROLL_FLUSH_MS)
    }
  }

  /** One storage write for the whole bucket (timer tail or page hide). */
  flush(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.memory.size === 0) return
    try {
      localStorage.setItem(SCROLL_KEY, JSON.stringify(Object.fromEntries(this.memory)))
    } catch {
      // Quota / privacy mode: this page's Map still answers; only the
      // cross-reload persistence is lost.
    }
  }
}

class EditorModeStore {
  private memory = new Map<string, 'preview' | 'edit'>()
  private hydrated = false

  private hydrate(): void {
    if (this.hydrated) return
    this.hydrated = true
    this.memory = new Map(Object.entries(hydrate<'preview' | 'edit'>(MODE_KEY, value => value === 'preview' || value === 'edit')))
  }

  /** The last mode the user picked for one file (undefined = none stored). */
  read(scope: { sessionId: string }, path: string): 'preview' | 'edit' | undefined {
    this.hydrate()
    return this.memory.get(editorViewKey(scope, path))
  }

  /** Remember one user-picked mode (a click, not a navigation). Writes are
   *  click-frequency — straight through, no throttle. */
  write(scope: { sessionId: string }, path: string, mode: 'preview' | 'edit'): void {
    this.hydrate()
    const key = editorViewKey(scope, path)
    this.memory.delete(key)
    this.memory.set(key, mode)
    while (this.memory.size > EDITOR_VIEW_MEMORY_MAX) {
      const oldest = this.memory.keys().next().value
      if (oldest === undefined) break
      this.memory.delete(oldest)
    }
    try {
      localStorage.setItem(MODE_KEY, JSON.stringify(Object.fromEntries(this.memory)))
    } catch {
      // Quota / privacy mode: this page's Map still answers.
    }
  }
}

/** The page-level stores (module singletons, like the old module-level Map). */
export const editorScrollStore = new EditorScrollStore()
export const editorModeStore = new EditorModeStore()

// A page that scrolls and immediately closes (or reloads) would otherwise
// lose the last ≤400ms of positions: flush once when the page goes away.
// Registered once at module load; harmless in tests (jsdom fires nothing).
try {
  window.addEventListener('pagehide', () => { editorScrollStore.flush() })
} catch {
  // A host without addEventListener still has the in-memory Map.
}

/** The remembered preview scroll position of one file (0 = top / none). */
export function readEditorScroll(scope: { sessionId: string }, path: string): number {
  return editorScrollStore.read(scope, path)
}

/** Remember one user scroll position (throttled storage write inside). */
export function writeEditorScroll(scope: { sessionId: string }, path: string, top: number): void {
  editorScrollStore.write(scope, path, top)
}

/** The last mode the user picked for one file (undefined = none stored). */
export function readEditorMode(scope: { sessionId: string }, path: string): 'preview' | 'edit' | undefined {
  return editorModeStore.read(scope, path)
}

/** Remember one user-picked mode (toolbar click; navigations must NOT write). */
export function writeEditorMode(scope: { sessionId: string }, path: string, mode: 'preview' | 'edit'): void {
  editorModeStore.write(scope, path, mode)
}
