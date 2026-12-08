/**
 * The Git lens' per-scope commit message drafts (src/client/git-commit-drafts.ts),
 * persisted under the SAME key GitLens' in-memory map uses
 * (`${sessionId}\u0000${cwd}`):
 *
 * - readAll seeds the lens' map; a fresh module over the same storage (a
 *   reload) hands the draft back;
 * - writing '' REMOVES the scope's entry (a successful commit leaves nothing
 *   behind) and never creates empty entries;
 * - the insertion-order cap drops the least recently typed scope;
 * - corrupt / non-object payloads read as "no drafts" without throwing, and
 *   the store still works afterwards;
 * - a refusing write (privacy mode) keeps the in-memory draft.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as Drafts from '../src/client/git-commit-drafts.ts'

const STORAGE_KEY = 'dsh-sidebar:git-commit-drafts:v1'
const KEY = 'session-1\u0000/code/www/repo'

async function freshStore(): Promise<typeof Drafts> {
  vi.resetModules()
  return import('../src/client/git-commit-drafts.ts')
}

describe('git commit draft store (real localStorage)', () => {
  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEY)
  })

  it('writes a draft, lands the payload, and a fresh store reads it back (reload)', async () => {
    const page1 = await freshStore()
    page1.writeGitCommitDraft(KEY, 'feat: half-written message')
    expect(page1.readGitCommitDrafts()[KEY]).toBe('feat: half-written message')
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual({ [KEY]: 'feat: half-written message' })
    const page2 = await freshStore()
    expect(page2.readGitCommitDrafts()[KEY]).toBe('feat: half-written message')
  })

  it('reads scopes with no draft as absent', async () => {
    const store = await freshStore()
    expect(store.readGitCommitDrafts()[`${'other'}\u0000/cwd`]).toBeUndefined()
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it("writing '' removes the entry (the commit landed) and clearing an absent key is a no-op", async () => {
    const store = await freshStore()
    store.writeGitCommitDraft(KEY, 'feat: done')
    store.writeGitCommitDraft(KEY, '')
    expect(store.readGitCommitDrafts()[KEY]).toBeUndefined()
    // The ENTRY leaves the bucket; an emptied bucket keeps an empty payload.
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')).toEqual({})
    expect(() => store.writeGitCommitDraft(KEY, '')).not.toThrow()
  })

  it('keeps scopes apart and caps the least recently typed one', async () => {
    const store = await freshStore()
    for (let i = 0; i < store.GIT_COMMIT_DRAFTS_MAX + 3; i += 1) {
      store.writeGitCommitDraft(`s${i}\u0000/cwd`, `message ${i}`)
    }
    const payload = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as Record<string, string>
    expect(Object.keys(payload)).toHaveLength(store.GIT_COMMIT_DRAFTS_MAX)
    expect(payload['s0\u0000/cwd']).toBeUndefined()
    expect(payload['s2\u0000/cwd']).toBeUndefined()
    expect(payload[`s${store.GIT_COMMIT_DRAFTS_MAX + 2}\u0000/cwd`]).toBeDefined()
  })

  it('reads corrupt / non-object payloads as "no drafts" without throwing', async () => {
    const raws = ['{"k": broken', '[1, 2]', '"text"', 'null', '{"k":42}', '{"k":""}']
    for (const raw of raws) {
      localStorage.setItem(STORAGE_KEY, raw)
      const store = await freshStore()
      expect(store.readGitCommitDrafts()).toEqual({})
    }
    const store = await freshStore()
    store.writeGitCommitDraft(KEY, 'recovering')
    expect(store.readGitCommitDrafts()[KEY]).toBe('recovering')
  })
})

describe('git commit draft store (injected storage)', () => {
  const globals = globalThis as { localStorage?: Storage }
  let original: Storage | undefined

  beforeEach(() => {
    original = globals.localStorage
  })

  afterEach(() => {
    if (original !== undefined) globals.localStorage = original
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
    expect(() => store.writeGitCommitDraft(KEY, 'kept in memory')).not.toThrow()
    expect(store.readGitCommitDrafts()[KEY]).toBe('kept in memory')
    expect(backing.get(STORAGE_KEY)).toBeUndefined()
  })
})
