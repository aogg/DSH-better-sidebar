/**
 * The editor's per-file view memory (src/client/editor-view-memory.ts) — the
 * preview scroll position and the last user-picked view mode, persisted:
 *
 * - round-trip against the real jsdom storage, and a "reload" (a fresh module
 *   instance over the same storage) restores both;
 * - the scroll write is throttled onto a trailing timer (one storage write
 *   per burst) with a `flush()` tail, and the re-insertion cap evicts the
 *   LEAST recently scrolled file;
 * - mode reads undefined for files never picked, and only the two legal
 *   spellings hydrate;
 * - corrupt / non-object / out-of-domain payloads read as empty without
 *   throwing, and the stores still work afterwards;
 * - a refusing write (privacy mode) keeps the in-memory entry.
 *
 * The DESIGN BOUNDARY these tests pin: the store holds positions the USER
 * scrolled to and modes the USER picked — it has no API that could record a
 * link's landing line (that stays the one-shot `tab.line` channel).
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as Memory from '../src/client/editor-view-memory.ts'

const SCROLL_KEY = 'dsh-sidebar:editor-scroll:v1'
const MODE_KEY = 'dsh-sidebar:editor-mode:v1'
const SCOPE = { sessionId: 's1' }

async function freshStore(): Promise<typeof Memory> {
  vi.resetModules()
  return import('../src/client/editor-view-memory.ts')
}

describe('editor view memory (real localStorage)', () => {
  beforeEach(() => {
    localStorage.removeItem(SCROLL_KEY)
    localStorage.removeItem(MODE_KEY)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('writes a scroll position, lands the payload in storage, and a fresh store reads it back (reload)', async () => {
    vi.useFakeTimers()
    const page1 = await freshStore()
    page1.writeEditorScroll(SCOPE, '/notes/a.md', 812)
    expect(page1.readEditorScroll(SCOPE, '/notes/a.md')).toBe(812)
    vi.advanceTimersByTime(500) // the trailing flush
    expect(JSON.parse(localStorage.getItem(SCROLL_KEY)!)).toEqual({ 's1::/notes/a.md': 812 })
    // "Reload": a brand-new module over the SAME storage.
    const page2 = await freshStore()
    expect(page2.readEditorScroll(SCOPE, '/notes/a.md')).toBe(812)
  })

  it('reads never-scrolled files as 0', async () => {
    const store = await freshStore()
    expect(store.readEditorScroll(SCOPE, '/never/opened.md')).toBe(0)
    expect(localStorage.getItem(SCROLL_KEY)).toBeNull()
  })

  it('coalesces a scroll burst into ONE storage write, and flush() catches the tail', async () => {
    const store = await freshStore()
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    store.writeEditorScroll(SCOPE, '/a.md', 10)
    store.writeEditorScroll(SCOPE, '/a.md', 20)
    store.writeEditorScroll(SCOPE, '/a.md', 30)
    // No flush yet: the write count is still zero, the memory is current.
    expect(setItem).not.toHaveBeenCalled()
    expect(store.readEditorScroll(SCOPE, '/a.md')).toBe(30)
    store.editorScrollStore.flush()
    expect(setItem).toHaveBeenCalledTimes(1)
    expect(JSON.parse(localStorage.getItem(SCROLL_KEY)!)).toEqual({ 's1::/a.md': 30 })
    setItem.mockRestore()
  })

  it('caps stored scroll entries by least-recently-scrolled order', async () => {
    vi.useFakeTimers()
    const store = await freshStore()
    for (let i = 0; i < store.EDITOR_VIEW_MEMORY_MAX + 3; i += 1) {
      store.writeEditorScroll(SCOPE, `/f${i}.md`, i)
    }
    store.editorScrollStore.flush()
    const payload = JSON.parse(localStorage.getItem(SCROLL_KEY)!) as Record<string, number>
    expect(Object.keys(payload)).toHaveLength(store.EDITOR_VIEW_MEMORY_MAX)
    expect(payload['s1::/f0.md']).toBeUndefined()
    expect(payload[`s1::/f${store.EDITOR_VIEW_MEMORY_MAX + 2}.md`]).toBeDefined()
  })

  it('remembers the picked mode per file and a fresh store reads it back (reload)', async () => {
    const page1 = await freshStore()
    expect(page1.readEditorMode(SCOPE, '/b.md')).toBeUndefined()
    page1.writeEditorMode(SCOPE, '/b.md', 'edit')
    expect(JSON.parse(localStorage.getItem(MODE_KEY)!)).toEqual({ 's1::/b.md': 'edit' })
    const page2 = await freshStore()
    expect(page2.readEditorMode(SCOPE, '/b.md')).toBe('edit')
  })

  it('caps stored mode entries by least-recently-picked order', async () => {
    const store = await freshStore()
    for (let i = 0; i < store.EDITOR_VIEW_MEMORY_MAX + 2; i += 1) {
      store.writeEditorMode(SCOPE, `/m${i}.md`, i % 2 === 0 ? 'edit' : 'preview')
    }
    const payload = JSON.parse(localStorage.getItem(MODE_KEY)!) as Record<string, string>
    expect(Object.keys(payload)).toHaveLength(store.EDITOR_VIEW_MEMORY_MAX)
    expect(payload['s1::/m0.md']).toBeUndefined()
    expect(payload[`s1::/m${store.EDITOR_VIEW_MEMORY_MAX + 1}.md`]).toBeDefined()
  })

  it('reads corrupt / out-of-domain payloads as empty without throwing', async () => {
    localStorage.setItem(SCROLL_KEY, '{"s1::/x.md": broken')
    localStorage.setItem(MODE_KEY, '{"s1::/x.md":"source"}') // not preview|edit
    const store = await freshStore()
    expect(store.readEditorScroll(SCOPE, '/x.md')).toBe(0)
    expect(store.readEditorMode(SCOPE, '/x.md')).toBeUndefined()
    localStorage.setItem(SCROLL_KEY, '[1,2]')
    localStorage.setItem(MODE_KEY, '"text"')
    const again = await freshStore()
    expect(again.readEditorScroll(SCOPE, '/x.md')).toBe(0)
    expect(again.readEditorMode(SCOPE, '/x.md')).toBeUndefined()
    // And both stores still work afterwards.
    again.writeEditorScroll(SCOPE, '/x.md', 5)
    again.writeEditorMode(SCOPE, '/x.md', 'preview')
    expect(again.readEditorScroll(SCOPE, '/x.md')).toBe(5)
    expect(again.readEditorMode(SCOPE, '/x.md')).toBe('preview')
  })
})

describe('editor view memory (injected storage)', () => {
  const globals = globalThis as { localStorage?: Storage }
  let original: Storage | undefined

  beforeEach(() => {
    original = globals.localStorage
  })

  afterEach(() => {
    if (original !== undefined) globals.localStorage = original
  })

  it('writes through the injected storage', async () => {
    const backing = new Map<string, string>()
    globals.localStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => { backing.set(key, value) },
      removeItem: (key: string) => { backing.delete(key) },
      clear: () => { backing.clear() },
      key: () => null,
      length: 0,
    } as unknown as Storage
    const store = await freshStore()
    store.writeEditorMode(SCOPE, '/c.md', 'edit')
    expect(JSON.parse(backing.get(MODE_KEY)!)).toEqual({ 's1::/c.md': 'edit' })
  })

  it('keeps the in-memory position when the write refuses (privacy mode)', async () => {
    const backing = new Map<string, string>()
    globals.localStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: () => { throw new Error('quota exceeded') },
      removeItem: (key: string) => { backing.delete(key) },
      clear: () => { backing.clear() },
      key: () => null,
      length: 0,
    } as unknown as Storage
    const store = await freshStore()
    expect(() => store.writeEditorScroll(SCOPE, '/d.md', 77)).not.toThrow()
    expect(store.readEditorScroll(SCOPE, '/d.md')).toBe(77)
    expect(backing.get(SCROLL_KEY)).toBeUndefined()
  })
})
