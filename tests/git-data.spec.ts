/**
 * Direct-read parity suite for `src/git-data.ts` — the in-process `.git` reads
 * that replaced the four highest-frequency `git` subprocesses (HEAD → oid,
 * current branch, repository discovery, branch list).
 *
 * Two kinds of assertions, because two different contracts are on the line:
 *
 * 1. PARITY (the one that may never break): whatever the direct layer decides,
 *    the PRODUCTION entry points must answer exactly what the git CLI answers —
 *    `headOf` vs `rev-parse HEAD`, `currentBranch` vs `rev-parse --abbrev-ref
 *    HEAD`, `isGitRepo`/`repoRoots` vs `rev-parse --is-inside-work-tree` /
 *    `--show-toplevel` (container child scan included), `branches` vs
 *    `for-each-ref`. Each fixture is checked against a CLI oracle computed right
 *    here, so "the direct layer is wrong" and "the fallback stopped working"
 *    both fail the suite.
 * 2. DECISION (where the layer stops): a plain repo must be answered
 *    in-process; a bare repository, a cwd inside `.git`, a reftable gitdir, a
 *    broken `.git` file, an ambiguous short name, a `GIT_DIR`-carrying
 *    environment, an `ssh://` workspace and an owned-by-someone-else repository
 *    must all DECLINE (answer `null`) so the CLI speaks. The spawn-count block
 *    then proves the point of the whole module: zero child processes for the
 *    four reads, and exactly the old count with `gitDataMode: 'cli'`.
 *
 * The fixtures are real repositories on disk (a plain repo with multi-level,
 * CJK and astral-plane branch names, a packed one, a detached one, an unborn
 * one, a linked worktree, a submodule, a brace of non-repositories, a CJK path,
 * a bare repo, a reftable-shaped gitdir and an ambiguous branch/tag pair):
 * `packed-refs` parsing, `commondir`, `.git`-file indirection and the branch
 * ORDER are exactly the things a mock would let through.
 *
 * `spawn` is wrapped (not replaced): the CLI oracle needs `execFileSync` from
 * the same module, and the real child must still run so the fallback answers
 * are real answers.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { spawnCalls } = vi.hoisted(() => ({ spawnCalls: [] as string[][] }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    // Record the argv and run the real child: the fixtures are built with
    // `execFileSync` (same module) and the CLI fallback must actually work.
    spawn: (...args: unknown[]) => {
      const argv = args[1]
      spawnCalls.push(Array.isArray(argv) ? argv as string[] : [])
      return (actual.spawn as unknown as (...forward: unknown[]) => unknown)(...args)
    },
  }
})

import { branches, clearRepoRootsCache, currentBranch, isGitRepo, repoRoots } from '../src/git.ts'
import { clearGitCache, headOf } from '../src/git-cache.ts'
import {
  configureGitData,
  gitDataBreakerOpen,
  gitDataMode,
  installGitDataProvider,
  readBranchNames,
  readCurrentBranch,
  readHeadOid,
  readWorkTreeRoot,
  resetGitDataState,
} from '../src/git-data.ts'

// ── git CLI helpers (the oracle) ────────────────────────────────────────────

/** Fixture commits need an identity; the developer's global config is not
 *  touched and is not depended on (the reads under test need none at all). */
const CLI_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.com',
  GIT_COMMITTER_NAME: 'fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.com',
}

interface GitOutcome {
  ok: boolean
  out: string
  stderr: string
}

/** One git invocation, failures included (a failing git IS an answer here). */
function gitRun(cwd: string, args: readonly string[], prefix: readonly string[] = []): GitOutcome {
  try {
    const out = execFileSync('git', [...prefix, '-C', cwd, ...args], {
      encoding: 'utf8',
      env: CLI_ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, out: out.trim(), stderr: '' }
  } catch (error) {
    const failure = error as { stderr?: Buffer | string }
    return { ok: false, out: '', stderr: String(failure.stderr ?? '') }
  }
}

/** One git invocation that MUST succeed (fixture construction). */
function gitMust(cwd: string, ...args: string[]): string {
  const result = gitRun(cwd, args)
  if (!result.ok) throw new Error(`fixture: git ${args.join(' ')} failed in ${cwd}: ${result.stderr}`)
  return result.out
}

/** Same path spelling git reports and this repo's own tests compare with:
 *  native realpath (symlinks and Windows 8.3 names resolved), forward slashes. */
const canonical = (path: string): string => realpathSync.native(path).replaceAll('\\', '/')

const cliHead = (dir: string): string | null => {
  const result = gitRun(dir, ['rev-parse', 'HEAD'])
  return result.ok ? result.out : null
}
const cliCurrentBranch = (dir: string): string => {
  const result = gitRun(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
  return result.ok ? result.out : 'HEAD'
}
const cliIsInsideWorkTree = (dir: string): boolean => {
  const result = gitRun(dir, ['rev-parse', '--is-inside-work-tree'])
  return result.ok && result.out === 'true'
}
const cliToplevel = (dir: string): string | null => {
  const result = gitRun(dir, ['rev-parse', '--show-toplevel'])
  return result.ok ? canonical(result.out) : null
}
const cliBranchNames = (dir: string): string[] => {
  const result = gitRun(dir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
  return result.ok ? result.out.split('\n').filter(line => line !== '') : []
}

/** CLI-only mirror of `repoRoots`' two branches (top level, else the direct
 *  child scan) — production must land on the same array. */
function cliRepoRoots(dir: string): string[] {
  const top = cliToplevel(dir)
  if (top !== null) return [top]
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    // A missing/unreadable directory scans to nothing, exactly like the
    // unreadable readdir in discovery.
    return []
  }
  const names = entries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
    .map(entry => entry.name)
    .sort((left, right) => left.localeCompare(right))
    .slice(0, 200)
  const roots: string[] = []
  for (const name of names) {
    const childTop = cliToplevel(join(dir, name))
    if (childTop !== null && !roots.includes(childTop)) roots.push(childTop)
  }
  return roots
}

// ── Fixtures ────────────────────────────────────────────────────────────────

interface Fixture {
  label: string
  dir: string
}

/** Build every repository shape the layer has to agree with git about. */
function buildFixtures(base: string): Fixture[] {
  const make = (relative: string): string => {
    const dir = join(base, relative)
    mkdirSync(dir, { recursive: true })
    return dir
  }
  const init = (dir: string): void => { gitMust(dir, 'init', '-q') }
  const commit = (dir: string, message: string): void => {
    writeFileSync(join(dir, `${message}.txt`), `${message}\n`)
    gitMust(dir, 'add', '-A')
    gitMust(dir, 'commit', '-q', '-m', message)
  }

  // A plain repository whose branch names exercise multi-level names, CJK, the
  // `-` vs `/` byte-order edge (a-b before a/b/c) and the astral-plane case
  // (`%refname` order is BYTE order; JS string order would put 😀 first).
  const repo = make('repo')
  init(repo)
  commit(repo, 'one')
  // A subdirectory to prove the upward walk (created here, not in a test, so the
  // parity table covers it from fixture construction).
  mkdirSync(join(repo, 'sub', 'deep'), { recursive: true })
  gitMust(repo, 'branch', 'feat/x')
  gitMust(repo, 'branch', 'feat/deep/y')
  gitMust(repo, 'branch', 'A')
  gitMust(repo, 'branch', 'a-b')
  gitMust(repo, 'branch', 'a/b/c')
  gitMust(repo, 'branch', '中文分支')
  if (process.platform !== 'win32') gitMust(repo, 'branch', '😀')

  // packed-refs: `pack-refs --all` leaves every ref in the file, then two loose
  // refs are written on top — one NEW, one OVERWRITING a packed entry, so the
  // loose-over-packed precedence is exercised rather than assumed.
  const packed = make('packed')
  init(packed)
  commit(packed, 'one')
  commit(packed, 'two')
  gitMust(packed, 'branch', 'shadow', 'HEAD~1')
  gitMust(packed, 'branch', 'stays-packed')
  gitMust(packed, 'pack-refs', '--all')
  gitMust(packed, 'branch', 'loose-after-pack')
  gitMust(packed, 'branch', '-f', 'shadow', 'HEAD')
  gitMust(packed, 'checkout', '-q', 'shadow')

  // Detached HEAD: `rev-parse --abbrev-ref HEAD` answers the literal 'HEAD'.
  const detached = make('detached')
  init(detached)
  commit(detached, 'one')
  gitMust(detached, 'checkout', '-q', '--detach')

  // Unborn: HEAD points at a branch that does not exist yet. `rev-parse HEAD`
  // fails and `--abbrev-ref HEAD` fails with it (git 2.39.5, verified).
  const unborn = make('unborn')
  init(unborn)

  // A linked worktree: `.git` is a FILE with `gitdir:`, a new branch lives in
  // it, and refs/objects come from the main repository through `commondir`.
  const linked = join(base, 'wt-linked')
  gitMust(repo, 'worktree', 'add', '-q', '-b', 'wt-feature', linked, 'HEAD')

  // Submodule: the child's `.git` is a `gitdir: ../.git/modules/...` file.
  const subSource = make('sub-source')
  init(subSource)
  commit(subSource, 'sub-one')
  const superRepo = make('super')
  init(superRepo)
  commit(superRepo, 'super-one')
  gitRun(superRepo, ['submodule', 'add', subSource, 'sub'], ['-c', 'protocol.file.allow=always'])

  // A workspace container: no repository at the top, two child repositories —
  // the discovery fallback must still find exactly those two, in name order.
  const container = make('container')
  for (const name of ['child-a', 'child-b']) {
    const child = join(container, name)
    mkdirSync(child)
    init(child)
    commit(child, 'one')
  }

  // Not a repository at all, an empty directory, and a path that does not exist.
  const notrepo = make('notrepo')
  writeFileSync(join(notrepo, 'readme.txt'), 'plain directory\n')
  const missing = join(base, 'does-not-exist')

  // CJK path segments (git reports the native path; nothing may be re-encoded).
  const cjk = make('中文目录/仓库')
  init(cjk)
  commit(cjk, 'one')

  // Bare repository: a git dir, never a work tree.
  const bare = join(base, 'bare.git')
  mkdirSync(bare)
  gitMust(bare, 'init', '-q', '--bare')

  // A reftable-shaped git dir (git 2.45+ `--ref-format=reftable`): refs live in
  // `reftable/`, so `refs/` + `packed-refs` are not the truth. The layer must
  // decline even though plain git (2.39) happily reads the repository.
  const reftable = make('reftable-shaped')
  init(reftable)
  commit(reftable, 'one')
  mkdirSync(join(reftable, '.git', 'reftable'))

  // A `.git` FILE that is not a gitdir link (a half-written worktree/submodule
  // checkout): git errors, so the layer must hand over.
  const brokenDotGit = make('broken-dotgit')
  writeFileSync(join(brokenDotGit, '.git'), 'this is not a gitdir link\n')

  // An ambiguous short name: a TAG carrying the checked-out branch's name makes
  // `--abbrev-ref` and `%(refname:short)` print `heads/<name>`.
  const ambiguous = make('ambiguous')
  init(ambiguous)
  commit(ambiguous, 'one')
  gitMust(ambiguous, 'checkout', '-q', '-b', 'dup')
  gitMust(ambiguous, 'tag', 'dup')

  return [
    { label: 'plain repo', dir: repo },
    { label: 'plain repo subdirectory', dir: join(repo, 'sub', 'deep') },
    { label: 'cwd inside .git', dir: join(repo, '.git') },
    { label: 'packed-refs (+ loose overriding a packed ref)', dir: packed },
    { label: 'detached HEAD', dir: detached },
    { label: 'unborn branch', dir: unborn },
    { label: 'linked worktree', dir: linked },
    { label: 'submodule', dir: join(superRepo, 'sub') },
    { label: 'container with two child repos', dir: container },
    { label: 'non-repository directory', dir: notrepo },
    { label: 'missing directory', dir: missing },
    { label: 'CJK path', dir: cjk },
    { label: 'bare repository', dir: bare },
    { label: 'reftable-shaped gitdir', dir: reftable },
    { label: 'broken .git file', dir: brokenDotGit },
    { label: 'ambiguous branch/tag name', dir: ambiguous },
  ]
}

const base = mkdtempSync(join(tmpdir(), 'dsh-better-sidebar-gitdata-'))
const fixtures = buildFixtures(base)
const fixtureOf = (label: string): Fixture => {
  const found = fixtures.find(fixture => fixture.label === label)
  if (found === undefined) throw new Error(`no fixture labelled ${label}`)
  return found
}

afterAll(() => {
  rmSync(base, { recursive: true, force: true })
})

/** Every test starts from a cold layer: no breaker windows, no HEAD probe
 *  cache, no discovery cache, no spawn log, no environment override. */
beforeEach(() => {
  delete process.env.DSH_SIDEBAR_GIT_DATA
  configureGitData('auto')
  resetGitDataState()
  clearGitCache()
  clearRepoRootsCache()
  spawnCalls.length = 0
})

afterEach(() => {
  delete process.env.DSH_SIDEBAR_GIT_DATA
  configureGitData('auto')
  vi.restoreAllMocks()
})

// ── 1. Parity: the production entry points equal the CLI, on every shape ─────

describe('direct reads agree with the git CLI (production entry points)', () => {
  for (const fixture of fixtures) {
    describe(fixture.label, () => {
      it('headOf === `rev-parse HEAD` (null when that fails)', async () => {
        expect(await headOf(fixture.dir)).toEqual(cliHead(fixture.dir))
      })

      it('currentBranch === `rev-parse --abbrev-ref HEAD`', async () => {
        const actual = await currentBranch(fixture.dir).catch(() => 'HEAD')
        expect(actual).toEqual(cliCurrentBranch(fixture.dir))
      })

      it('isGitRepo === `rev-parse --is-inside-work-tree`', async () => {
        expect(await isGitRepo(fixture.dir)).toEqual(cliIsInsideWorkTree(fixture.dir))
      })

      it('repoRoots === the CLI top level (or the CLI child scan)', async () => {
        expect(await repoRoots(fixture.dir)).toEqual(cliRepoRoots(fixture.dir))
      })

      it('branches === `for-each-ref refs/heads` with the current branch prepended', async () => {
        const expectedRoots = cliRepoRoots(fixture.dir)
        if (expectedRoots.length === 0) {
          // No repository anywhere: the pre-existing contract is a rejection,
          // and the direct layer must not turn it into an empty answer.
          await expect(branches(fixture.dir)).rejects.toThrow()
          return
        }
        // Production resolves the SELECTED repository first (the cwd when it is
        // a repository, otherwise the first discovered child) and reads the
        // branch there — so the oracle asks the same directory.
        const root = expectedRoots[0]!
        const current = cliCurrentBranch(root)
        const names = cliBranchNames(root)
        const expected = { current, names: names.includes(current) ? names : [current, ...names] }
        expect(await branches(fixture.dir)).toEqual(expected)
      })
    })
  }
})

// ── 2. Decisions: where the layer answers and where it hands over ────────────

describe('direct-read decisions', () => {
  it('answers a plain repository from the filesystem, list included', async () => {
    const repo = fixtureOf('plain repo').dir
    expect(await readHeadOid(repo)).toEqual({ value: cliHead(repo) })
    expect(await readCurrentBranch(repo)).toEqual({ value: cliCurrentBranch(repo) })
    expect(await readWorkTreeRoot(repo)).toEqual({ value: canonical(repo) })
    const names = await readBranchNames(repo)
    expect(names).toEqual({ value: cliBranchNames(repo) })
    // The ORDER of the explicit names is git's byte order, not insertion order
    // and not JavaScript's UTF-16 order: `-` (0x2d) sorts before `/` (0x2f), and
    // an astral-plane name sorts AFTER a CJK one (its UTF-8 lead byte is 0xf0).
    const ordered = names?.value ?? []
    const created = ['A', 'a-b', 'a/b/c', 'feat/deep/y', 'feat/x', '中文分支']
    const positions = created.map(name => ordered.indexOf(name))
    expect(positions.every(position => position >= 0)).toBe(true)
    expect([...positions].sort((left, right) => left - right)).toEqual(positions)
    if (process.platform !== 'win32') expect(ordered[ordered.length - 1]).toEqual('😀')
  })

  it('reads a subdirectory to the same top level', async () => {
    const repo = fixtureOf('plain repo').dir
    expect(await readWorkTreeRoot(join(repo, 'sub', 'deep'))).toEqual({ value: canonical(repo) })
  })

  it('reads a linked worktree through its gitdir file and commondir', async () => {
    const linked = fixtureOf('linked worktree').dir
    expect(await readWorkTreeRoot(linked)).toEqual({ value: canonical(linked) })
    expect(await readCurrentBranch(linked)).toEqual({ value: 'wt-feature' })
    // refs/heads and packed-refs live in the MAIN repository for a worktree, so
    // the worktree's own (empty) refs/ must not answer.
    const names = await readBranchNames(linked)
    expect(names).toEqual({ value: cliBranchNames(linked) })
    expect(names?.value).toContain('wt-feature')
    expect(names?.value).toContain('feat/x')
  })

  it('reads a submodule through its .git file', async () => {
    const sub = fixtureOf('submodule').dir
    expect(await readWorkTreeRoot(sub)).toEqual({ value: canonical(sub) })
    expect(await readCurrentBranch(sub)).toEqual({ value: cliCurrentBranch(sub) })
    expect(await readBranchNames(sub)).toEqual({ value: cliBranchNames(sub) })
  })

  it('unborn HEAD: oid is null (as the failed rev-parse is), branch declines', async () => {
    const unborn = fixtureOf('unborn branch').dir
    expect(await readHeadOid(unborn)).toEqual({ value: null })
    // On this git `--abbrev-ref HEAD` FAILS for an unborn branch, so the layer
    // must decline and let the CLI raise it (callers .catch() it to 'HEAD').
    expect(await readCurrentBranch(unborn)).toBeNull()
    expect(cliCurrentBranch(unborn)).toEqual('HEAD')
  })

  it('detached HEAD answers the literal HEAD', async () => {
    const detached = fixtureOf('detached HEAD').dir
    expect(await readCurrentBranch(detached)).toEqual({ value: 'HEAD' })
  })

  it('a non-repository directory is answered (not declined): no work tree, no HEAD', async () => {
    for (const label of ['non-repository directory', 'missing directory']) {
      const dir = fixtureOf(label).dir
      expect(await readWorkTreeRoot(dir)).toEqual({ value: null })
      // "Not a repository" is exactly what the failing rev-parse means, so the
      // HEAD probe needs no subprocess to say null.
      expect(await readHeadOid(dir)).toEqual({ value: null })
      expect(await readCurrentBranch(dir)).toBeNull()
      expect(await readBranchNames(dir)).toBeNull()
    }
  })

  it('declines a bare repository and a cwd inside .git (git says "not a work tree")', async () => {
    for (const label of ['bare repository', 'cwd inside .git']) {
      const dir = fixtureOf(label).dir
      expect(await readWorkTreeRoot(dir)).toEqual({ value: null })
      // git's own answer in a bare repo is the strange string 'HEAD', so the
      // oid read must NOT be answered in-process here.
      expect(await readHeadOid(dir)).toBeNull()
      expect(await readCurrentBranch(dir)).toBeNull()
      expect(await readBranchNames(dir)).toBeNull()
    }
  })

  it('declines a reftable-shaped gitdir (refs/ is not the truth there)', async () => {
    const dir = fixtureOf('reftable-shaped gitdir').dir
    expect(await readWorkTreeRoot(dir)).toBeNull()
    expect(await readHeadOid(dir)).toBeNull()
    expect(await readCurrentBranch(dir)).toBeNull()
    expect(await readBranchNames(dir)).toBeNull()
    // ... and the CLI fallback still answers correctly.
    expect(await isGitRepo(dir)).toEqual(true)
  })

  it('declines a broken `.git` file and keeps git\'s "not a repository" answer', async () => {
    const dir = fixtureOf('broken .git file').dir
    expect(await readWorkTreeRoot(dir)).toBeNull()
    expect(await isGitRepo(dir)).toEqual(cliIsInsideWorkTree(dir))
    expect(await repoRoots(dir)).toEqual(cliRepoRoots(dir))
  })

  it('declines an ambiguous short branch name (git would print heads/dup)', async () => {
    const dir = fixtureOf('ambiguous branch/tag name').dir
    expect(cliCurrentBranch(dir)).toEqual('heads/dup')
    expect(await readCurrentBranch(dir)).toBeNull()
    expect(await readBranchNames(dir)).toBeNull()
    // Production still answers git's spelling (through the fallback).
    expect(await currentBranch(dir)).toEqual('heads/dup')
  })

  it('declines when the environment changes how git discovers the repository', async () => {
    const repo = fixtureOf('plain repo').dir
    process.env.GIT_DIR = join(repo, '.git')
    try {
      expect(await readWorkTreeRoot(repo)).toBeNull()
      expect(await readHeadOid(repo)).toBeNull()
    } finally {
      delete process.env.GIT_DIR
    }
    expect(await readWorkTreeRoot(repo)).toEqual({ value: canonical(repo) })
  })

  it('declines an ssh:// workspace (no local .git to read)', async () => {
    // Remote workspaces keep the remote-CLI channel; the direct layer has
    // nothing to read and must say so instead of inventing a local path.
    expect(await readWorkTreeRoot('ssh://example-host/home/user/project')).toBeNull()
    expect(await readHeadOid('ssh://example-host/home/user/project')).toBeNull()
    expect(await readCurrentBranch('ssh://example-host/home/user/project')).toBeNull()
    expect(await readBranchNames('ssh://example-host/home/user/project')).toBeNull()
    // `isGitRepo` therefore goes through runGit — which, with no
    // dsh-ssh-workspace bridge installed here, rejects and reads as false.
    await expect(isGitRepo('ssh://example-host/home/user/project')).resolves.toBe(false)
  })
})

// ── 3. Mode switch, provider seam, breaker ──────────────────────────────────

describe('mode switch', () => {
  it('`cli` turns the layer off; `auto`/`js` turn it on', async () => {
    const repo = fixtureOf('plain repo').dir
    configureGitData('cli')
    expect(gitDataMode()).toEqual('cli')
    expect(await readWorkTreeRoot(repo)).toBeNull()

    configureGitData('js')
    expect(gitDataMode()).toEqual('js')
    expect(await readWorkTreeRoot(repo)).toEqual({ value: canonical(repo) })

    // The environment override wins over the configured mode (both ways).
    process.env.DSH_SIDEBAR_GIT_DATA = 'cli'
    expect(gitDataMode()).toEqual('cli')
    expect(await readWorkTreeRoot(repo)).toBeNull()
    process.env.DSH_SIDEBAR_GIT_DATA = 'js'
    expect(await readWorkTreeRoot(repo)).toEqual({ value: canonical(repo) })
    // A typo is ignored: the configured mode stands, nothing silently flips.
    process.env.DSH_SIDEBAR_GIT_DATA = 'nonsense'
    configureGitData('cli')
    expect(gitDataMode()).toEqual('cli')
  })
})

describe('provider seam (layer 1)', () => {
  it('a provider answers before the filesystem', async () => {
    const seen: string[] = []
    installGitDataProvider(() => ({
      workTreeRoot: async (dir: string) => { seen.push(dir); return '/from/provider' },
      currentBranch: async () => 'provider-branch',
    }))
    try {
      const repo = fixtureOf('plain repo').dir
      expect(await readWorkTreeRoot(repo)).toEqual({ value: '/from/provider' })
      expect(await readCurrentBranch(repo)).toEqual({ value: 'provider-branch' })
      expect(seen).toEqual([repo])
    } finally {
      installGitDataProvider(undefined)
    }
    // Detached again: the filesystem layer answers.
    const repo = fixtureOf('plain repo').dir
    expect(await readWorkTreeRoot(repo)).toEqual({ value: canonical(repo) })
  })

  it('a provider that throws degrades to the filesystem layer, not to an error', async () => {
    installGitDataProvider(() => ({ workTreeRoot: async () => { throw new Error('boom') } }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const repo = fixtureOf('plain repo').dir
      expect(await readWorkTreeRoot(repo)).toEqual({ value: canonical(repo) })
      expect(warn.mock.calls.some(call => String(call[0]).includes('[gitdata][provider-failed]'))).toBe(true)
    } finally {
      installGitDataProvider(undefined)
    }
  })

  it('a provider that resolves nothing keeps the layer dormant', async () => {
    installGitDataProvider(() => undefined)
    try {
      const repo = fixtureOf('plain repo').dir
      expect(await readWorkTreeRoot(repo)).toEqual({ value: canonical(repo) })
    } finally {
      installGitDataProvider(undefined)
    }
  })
})

describe('circuit breaker', () => {
  it('one exception means five minutes of CLI for that repository, logged once', async () => {
    // ENAMETOOLONG is not one of the "this file is absent/denied" outcomes, so
    // it is a real failure: it must never reach the caller, must log one
    // labeled line and must open the breaker.
    const doomed = join(base, 'x'.repeat(300))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(readHeadOid(doomed)).resolves.toBeNull()
    const line = error.mock.calls.map(call => String(call[0])).find(text => text.includes('[gitdata][fell-back]'))
    expect(line).toBeDefined()
    expect(line).toContain('feature=head-oid')
    expect(line).toContain(`repo=${doomed}`)
    expect(line).toContain('reason=')
    expect(line).toContain('until=')
    expect(gitDataBreakerOpen(doomed)).toBe(true)
    // Short-circuited: no second attempt, no second log line, still no throw.
    await expect(readHeadOid(doomed)).resolves.toBeNull()
    expect(error.mock.calls.length).toEqual(1)
    // Reset restores the attempt (the repository stays a bogus path, but the
    // point is that the breaker is gone).
    resetGitDataState()
    expect(gitDataBreakerOpen(doomed)).toBe(false)
  })
})

// ── 4. Spawn accounting: the whole point of the module ──────────────────────

describe('subprocess accounting', () => {
  const spawnsSince = (mark: number): string[][] => spawnCalls.slice(mark)

  it('HEAD probe: 0 spawns directly, 1 through `cli`', async () => {
    const repo = fixtureOf('plain repo').dir
    const mark = spawnCalls.length
    clearGitCache()
    await headOf(repo)
    expect(spawnsSince(mark)).toEqual([])

    process.env.DSH_SIDEBAR_GIT_DATA = 'cli'
    const markCli = spawnCalls.length
    clearGitCache()
    await headOf(repo)
    const spawned = spawnsSince(markCli)
    expect(spawned.length).toEqual(1)
    expect(spawned[0]).toContain('rev-parse')
  })

  it('current branch: 0 spawns directly, 1 through `cli`', async () => {
    const repo = fixtureOf('plain repo').dir
    const mark = spawnCalls.length
    await currentBranch(repo)
    expect(spawnsSince(mark)).toEqual([])

    process.env.DSH_SIDEBAR_GIT_DATA = 'cli'
    const markCli = spawnCalls.length
    await currentBranch(repo)
    expect(spawnsSince(markCli).length).toEqual(1)
  })

  it('isGitRepo: 0 spawns directly, 1 through `cli`', async () => {
    const repo = fixtureOf('plain repo').dir
    const mark = spawnCalls.length
    await isGitRepo(repo)
    expect(spawnsSince(mark)).toEqual([])

    process.env.DSH_SIDEBAR_GIT_DATA = 'cli'
    const markCli = spawnCalls.length
    await isGitRepo(repo)
    expect(spawnsSince(markCli).length).toEqual(1)
  })

  it('repoRoots: 0 spawns directly, 1 through `cli`', async () => {
    const repo = fixtureOf('plain repo').dir
    clearRepoRootsCache()
    const mark = spawnCalls.length
    await repoRoots(repo)
    expect(spawnsSince(mark)).toEqual([])

    process.env.DSH_SIDEBAR_GIT_DATA = 'cli'
    clearRepoRootsCache()
    const markCli = spawnCalls.length
    await repoRoots(repo)
    expect(spawnsSince(markCli).length).toEqual(1)
  })

  it('branches: 0 spawns directly, 3 through `cli` (discovery + branch + refs)', async () => {
    const repo = fixtureOf('plain repo').dir
    clearRepoRootsCache()
    clearGitCache()
    const mark = spawnCalls.length
    await branches(repo)
    expect(spawnsSince(mark)).toEqual([])

    process.env.DSH_SIDEBAR_GIT_DATA = 'cli'
    clearRepoRootsCache()
    const markCli = spawnCalls.length
    await branches(repo)
    const spawned = spawnsSince(markCli)
    expect(spawned.length).toEqual(3)
    expect(spawned.some(argv => argv.includes('for-each-ref'))).toBe(true)
  })

  it('the container child scan spends one probe per child, not one per level', async () => {
    const container = fixtureOf('container with two child repos').dir
    clearRepoRootsCache()
    const mark = spawnCalls.length
    await repoRoots(container)
    expect(spawnsSince(mark)).toEqual([])
  })
})
