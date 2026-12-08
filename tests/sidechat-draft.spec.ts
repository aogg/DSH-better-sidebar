/**
 * The side conversations' per-thread composer drafts (src/client/sidechat-draft.ts):
 *
 * - read/write round-trip against the real jsdom storage, and a "reload"
 *   (a fresh module instance over the same storage) picks the draft back up;
 * - writing '' REMOVES the entry (a sent message leaves nothing behind) and
 *   never creates empty entries;
 * - the insertion-order cap drops the LEAST recently typed draft;
 * - corrupt / non-object payloads read as "no drafts" without throwing, and
 *   the store still works afterwards;
 * - the injected-storage path (tests/state.spec.ts pattern): writes land in
 *   the backing map, a refusing write (privacy mode) keeps the in-memory
 *   draft, and an unavailable store degrades to memory-only.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as Drafts from '../src/client/sidechat-draft.ts'

const STORAGE_KEY = 'dsh-sidebar:sidechat-drafts:v1'

/** A fresh module instance = a fresh page load: the store hydrates from
 *  whatever storage currently holds (the module-level singleton is the
 *  production shape, so "reload" is a re-import, not a reset API). */
async function freshStore(): Promise<typeof Drafts> {
  vi.resetModules()
  return import('../src/client/sidechat-draft.ts')
}

describe('sidechat draft store (real localStorage)', () => {
  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEY)
  })

  it('writes a draft, lands the payload in storage, and a fresh store reads it back (reload)', async () => {
    const page1 = await freshStore()
    page1.writeSidechatDraft('t1', 'half-typed question')
    expect(page1.readSidechatDraft('t1')).toBe('half-typed question')
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual({ t1: 'half-typed question' })
    // "Reload": a brand-new module over the SAME storage.
    const page2 = await freshStore()
    expect(page2.readSidechatDraft('t1')).toBe('half-typed question')
  })

  it('reads never-typed threads as empty and stores no entry for them', async () => {
    const store = await freshStore()
    expect(store.readSidechatDraft('never-typed')).toBe('')
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it("writing '' removes the entry (a sent message leaves nothing behind)", async () => {
    const store = await freshStore()
    store.writeSidechatDraft('t2', 'draft')
    store.writeSidechatDraft('t2', '')
    expect(store.readSidechatDraft('t2')).toBe('')
    // The ENTRY leaves the bucket; an emptied bucket keeps an empty payload.
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')).toEqual({})
    // Clearing a thread that never had an entry is a no-op, not a crash.
    expect(() => store.writeSidechatDraft('ghost', '')).not.toThrow()
  })

  it('keeps each thread its own entry and caps the tail by insertion order', async () => {
    const store = await freshStore()
    for (let i = 0; i < store.SIDEDCHAT_DRAFTS_MAX + 5; i += 1) {
      store.writeSidechatDraft(`t${i}`, `draft ${i}`)
    }
    const payload = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as Record<string, string>
    expect(Object.keys(payload)).toHaveLength(store.SIDEDCHAT_DRAFTS_MAX)
    // The OLDEST five threads dropped; the newest ones survived.
    expect(payload.t0).toBeUndefined()
    expect(payload.t4).toBeUndefined()
    expect(payload.t5).toBeDefined()
    // Re-writing a thread moves it to the END of the order (least-recently-
    // typed eviction, not first-key eviction); at the cap nothing drops yet.
    store.writeSidechatDraft('t5', 'draft five again')
    // One more write over the cap drops the LEAST recently typed thread (t6,
    // not the re-touched t5, not the newest t55).
    store.writeSidechatDraft(`t${store.SIDEDCHAT_DRAFTS_MAX + 5}`, 'newest')
    const after = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as Record<string, string>
    expect(after.t5).toBe('draft five again')
    expect(after.t6).toBeUndefined()
    expect(after[`t${store.SIDEDCHAT_DRAFTS_MAX + 5}`]).toBe('newest')
    expect(Object.keys(after)).toHaveLength(store.SIDEDCHAT_DRAFTS_MAX)
  })

  it('reads corrupt / non-object payloads as "no drafts" without throwing', async () => {
    const raws = ['{"t9": broken', '[1, 2]', '"text"', 'null', '{"t9":42}', '{"t9":""}', '{"t9":"kept"}']
    for (const raw of raws) {
      localStorage.setItem(STORAGE_KEY, raw)
      const store = await freshStore()
      // 42 / '' are not drafts; the one string entry survives.
      expect(store.readSidechatDraft('t9')).toBe(raw === '{"t9":"kept"}' ? 'kept' : '')
    }
    // And the store still works after a corrupt payload.
    const store = await freshStore()
    store.writeSidechatDraft('t10', 'recovering')
    expect(store.readSidechatDraft('t10')).toBe('recovering')
  })
})

describe('sidechat draft store (injected storage)', () => {
  const globals = globalThis as { localStorage?: Storage }
  let original: Storage | undefined

  beforeEach(() => {
    original = globals.localStorage
  })

  afterEach(() => {
    if (original !== undefined) globals.localStorage = original
  })

  /** The tests/state.spec.ts injection pattern: a Map-backed stub swapped in
   *  over the global, so the write path is observable without a real store. */
  function injectStorage(): Map<string, string> {
    const backing = new Map<string, string>()
    globals.localStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => { backing.set(key, value) },
      removeItem: (key: string) => { backing.delete(key) },
      clear: () => { backing.clear() },
      key: () => null,
      length: 0,
    } as unknown as Storage
    return backing
  }

  it('writes through the injected storage', async () => {
    const backing = injectStorage()
    const store = await freshStore()
    store.writeSidechatDraft('t5', 'kept')
    expect(store.readSidechatDraft('t5')).toBe('kept')
    expect(JSON.parse(backing.get(STORAGE_KEY)!)).toEqual({ t5: 'kept' })
  })

  it('keeps the in-memory draft when the write refuses (privacy mode)', async () => {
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
    expect(() => store.writeSidechatDraft('t6', 'secret draft')).not.toThrow()
    // The draft holds for this page even though nothing landed in storage.
    expect(store.readSidechatDraft('t6')).toBe('secret draft')
    expect(backing.get(STORAGE_KEY)).toBeUndefined()
  })

  it('degrades to memory-only when the store itself is unavailable', async () => {
    globals.localStorage = undefined
    const store = await freshStore()
    expect(() => store.writeSidechatDraft('t7', 'anyway')).not.toThrow()
    expect(store.readSidechatDraft('t7')).toBe('anyway')
  })
})
