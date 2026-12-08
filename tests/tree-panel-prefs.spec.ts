/**
 * The file window's per-session preferences (src/client/tree-panel-prefs.ts):
 * the row SORT and the search QUERY persisted per session id.
 *
 * - round-trip against the real jsdom storage, and a "reload" (a fresh module
 *   instance over the same storage) restores both fields;
 * - the sort high-priority guarantee: a stored sort survives queries being
 *   written and cleared beside it, and only well-formed sorts hydrate;
 * - the query stores '' as the field's ABSENCE (the repo's cleared-draft
 *   convention), and patches MERGE — writing the query must not drop the
 *   sort or vice versa;
 * - the insertion-order cap drops the least recently touched session;
 * - corrupt / malformed payloads are dropped row-by-row, not trusted;
 * - a refusing write (privacy mode) keeps the in-memory copy.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as Prefs from '../src/client/tree-panel-prefs.ts'

const STORAGE_KEY = 'dsh-sidebar:tree-panel:v1'

async function freshStore(): Promise<typeof Prefs> {
  vi.resetModules()
  return import('../src/client/tree-panel-prefs.ts')
}

const SORT = { key: 'type' as const, dirsFirst: false }
const OTHER_SORT = { key: 'name' as const, dirsFirst: true }

describe('tree panel prefs (real localStorage)', () => {
  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEY)
  })

  it('stores the sort, lands the payload, and a fresh store reads it back (reload)', async () => {
    const page1 = await freshStore()
    expect(page1.readTreePanelSort('s1')).toBeUndefined()
    expect(page1.readTreePanelSort('s1') ?? page1.TREE_PANEL_DEFAULT_SORT).toEqual(page1.TREE_PANEL_DEFAULT_SORT)
    page1.writeTreePanelSort('s1', SORT)
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual({ s1: { sort: SORT } })
    const page2 = await freshStore()
    expect(page2.readTreePanelSort('s1')).toEqual(SORT)
  })

  it('stores the query beside the sort WITHOUT dropping the sort (merge, not replace)', async () => {
    const store = await freshStore()
    store.writeTreePanelSort('s1', SORT)
    store.writeTreePanelQuery('s1', 'fixture')
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual({ s1: { sort: SORT, query: 'fixture' } })
    const again = await freshStore()
    expect(again.readTreePanelSort('s1')).toEqual(SORT)
    expect(again.readTreePanelQuery('s1')).toBe('fixture')
  })

  it("stores the cleared query as the field's ABSENCE and keeps the sort", async () => {
    const store = await freshStore()
    store.writeTreePanelQuery('s1', 'fixture')
    store.writeTreePanelSort('s1', SORT)
    store.writeTreePanelQuery('s1', '')
    const payload = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as { s1: { query?: string; sort?: unknown } }
    expect(payload.s1.query).toBeUndefined()
    expect(payload.s1.sort).toEqual(SORT)
    const again = await freshStore()
    expect(again.readTreePanelQuery('s1')).toBe('')
    expect(again.readTreePanelSort('s1')).toEqual(SORT)
  })

  it('keeps sessions apart and caps the least recently touched one', async () => {
    const store = await freshStore()
    for (let i = 0; i < store.TREE_PANEL_PREFS_MAX + 2; i += 1) {
      store.writeTreePanelSort(`s${i}`, OTHER_SORT)
    }
    const payload = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as Record<string, unknown>
    expect(Object.keys(payload)).toHaveLength(store.TREE_PANEL_PREFS_MAX)
    expect(payload.s0).toBeUndefined()
    expect(payload[`s${store.TREE_PANEL_PREFS_MAX + 1}`]).toBeDefined()
    // An untouched session reads the defaults.
    const again = await freshStore()
    expect(again.readTreePanelQuery('ghost-session')).toBe('')
    expect(again.readTreePanelSort('ghost-session')).toBeUndefined()
  })

  it('drops malformed rows instead of trusting them', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      good: { sort: SORT, query: 'kept' },
      badSort: { sort: { key: 'size' } },
      notAnObject: 'text',
      halfSort: { sort: { key: 'name', dirsFirst: 'yes' } },
    }))
    const store = await freshStore()
    expect(store.readTreePanelSort('good')).toEqual(SORT)
    expect(store.readTreePanelQuery('good')).toBe('kept')
    expect(store.readTreePanelSort('badSort')).toBeUndefined()
    expect(store.readTreePanelSort('halfSort')).toBeUndefined()
  })

  it('reads corrupt payloads as empty without throwing, then keeps working', async () => {
    const raws = ['{"s9": broken', '[1, 2]', '"text"', 'null']
    for (const raw of raws) {
      localStorage.setItem(STORAGE_KEY, raw)
      const store = await freshStore()
      expect(store.readTreePanelSort('s9')).toBeUndefined()
      expect(store.readTreePanelQuery('s9')).toBe('')
    }
    const store = await freshStore()
    store.writeTreePanelSort('s10', SORT)
    expect(store.readTreePanelSort('s10')).toEqual(SORT)
  })
})

describe('tree panel prefs (injected storage)', () => {
  const globals = globalThis as { localStorage?: Storage }
  let original: Storage | undefined

  beforeEach(() => {
    original = globals.localStorage
  })

  afterEach(() => {
    if (original !== undefined) globals.localStorage = original
  })

  it('keeps the in-memory preference when the write refuses (privacy mode)', async () => {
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
    expect(() => store.writeTreePanelSort('s5', SORT)).not.toThrow()
    expect(store.readTreePanelSort('s5')).toEqual(SORT)
    expect(backing.get(STORAGE_KEY)).toBeUndefined()
  })
})
