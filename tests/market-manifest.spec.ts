/**
 * DSH community-market compatibility guard: keeps the npm package inside the
 * "Host 接受什么" rules of dsh-community-market's
 * docs/install-and-uninstall.zh.md, so the catalog's verified npm install
 * target (repository_backlink) keeps passing for this package:
 *
 * - no `cordis` entry in dependencies / peerDependencies /
 *   optionalDependencies (the market preview hard-rejects the legacy Cordis
 *   runtime name in any of the three fields, even when optional),
 * - no install lifecycle scripts (preinstall / install / postinstall /
 *   prepare) in the **packed** manifest — the repo manifest legitimately
 *   keeps `prepare` for git-install builds; pnpm strips it from the published
 *   surface, and this guard verifies that stripped surface stays clean,
 * - a safe, bund-visible `dsh.bundle.patch` path (`./cordis.patch.yml`),
 * - a repository identity that normalizes to a credential-free HTTPS GitHub
 *   owner/repo URL (the catalog ↔ npm backlink comparison),
 * - an exact SemVer version (no ranges, no tags; a prerelease suffix is
 *   allowed — prerelease releases ride the npm `alpha` dist-tag and are not
 *   the market's verified `latest` install target until a stable cut).
 *
 * The packed-manifest checks run `pnpm pack` into a temp dir (the `prepare`
 * script rebuilds the gitignored lib/, like the release flow does).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
  name: string
  version: string
  repository?: { type?: string; url?: string }
  engines?: { node?: string; dsh?: string }
  dsh?: { bundle?: { patch?: string } }
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

/** The market's lifecycle-script reject list (install-and-uninstall.zh.md). */
const LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'] as const

/** Exact SemVer: exactly three numeric segments, optional prerelease suffix
 *  (no range / tag — prerelease cuts publish under the npm `alpha` dist-tag). */
const EXACT_SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u

/** Read `package.json` from a fresh `pnpm pack` tarball (the publish surface). */
function packedManifest(): Record<string, unknown> {
  const dir = mkdtempSync(join(tmpdir(), 'market-pack-'))
  try {
    // On Windows `pnpm` ships as a `.cmd` shim that `execFileSync` cannot
    // spawn directly (ENOENT). Run it through the shell so the same call
    // works on every platform; `tar` is available on all supported OSes.
    execFileSync('pnpm', ['pack', '--pack-destination', dir], { cwd: ROOT, stdio: 'pipe', shell: process.platform === 'win32' })
    // Never hand tar an absolute Windows path: Git Bash's GNU tar reads the
    // drive-letter colon as a remote-host spec ("Cannot connect to C:").
    // Run it from the pack dir with the bare tarball name instead.
    execFileSync('tar', ['-xzf', `${pkg.name}-${pkg.version}.tgz`, 'package/package.json'], { cwd: dir, stdio: 'pipe' })
    return JSON.parse(readFileSync(join(dir, 'package/package.json'), 'utf8')) as Record<string, unknown>
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('DSH community-market manifest compatibility', () => {
  it('declares no cordis entry in any dependency field (dependencies / peerDependencies / optionalDependencies)', () => {
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies'] as const) {
      const deps = pkg[field]
      if (deps === undefined) continue
      expect(Object.keys(deps), field).not.toContain('cordis')
    }
  })

  it('declares no install lifecycle scripts in the PACKED manifest (the published surface)', () => {
    const packed = packedManifest()
    const scripts = (packed.scripts as Record<string, string> | undefined) ?? {}
    for (const script of LIFECYCLE_SCRIPTS) {
      expect(scripts, script).not.toHaveProperty(script)
    }
  }, 180000)

  it('declares a safe bundle patch that exists inside the package', () => {
    const patch = pkg.dsh?.bundle?.patch
    expect(patch, 'dsh.bundle.patch').toBeDefined()
    const path = patch!
    expect(path.startsWith('./'), 'must be a relative path').toBe(true)
    const relative = path.slice(2)
    expect(relative).not.toBe('')
    expect(relative.startsWith('/')).toBe(false)
    expect(relative.includes('\\')).toBe(false)
    expect(relative.split('/').every(segment => segment.length > 0 && segment !== '.' && segment !== '..'))
      .toBe(true)
    expect(existsSync(resolve(ROOT, relative)), relative).toBe(true)
  })

  it('declares a repository identity the market can normalize to a credential-free HTTPS GitHub owner/repo URL', () => {
    const repository = pkg.repository
    expect(repository, 'repository').toBeDefined()
    const url = new URL(repository!.url!)
    expect(url.protocol).toBe('https:')
    expect(url.username).toBe('')
    expect(url.password).toBe('')
    expect(url.search).toBe('')
    expect(url.hash).toBe('')
    expect(url.hostname.toLowerCase()).toBe('github.com')
    expect(url.pathname.split('/').filter(Boolean)).toHaveLength(2)
  })

  it('declares an exact SemVer version (no range or tag; prerelease allowed for the alpha track)', () => {
    expect(pkg.version).toMatch(EXACT_SEMVER)
  })

  it('keeps every DSH peer exactly on the published baseline-tuple alternation (0.2.0-rc.2 / 0.2.2-rc.5 / 0.3.0-rc.1)', () => {
    // DSH 0.1.7-rc.1 added a startup compatibility preflight
    // (packages/boot/app-boot/src/plugin-compatibility.ts): for every peer
    // named `@deepseek-ai/dsh` or `@deepseek-ai/dsh-*`, the host evaluates
    // `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`
    // and DISABLES the whole profile row when it fails — one stderr line in a
    // log nobody reads, no dialog, and `peerDependenciesMeta.optional` grants
    // no exemption. An exact pin (the style devDependencies use) or a
    // comparator carrying no prerelease (`^0.2.0`) would therefore make the
    // plugin silently stop loading, so the published ranges stay carets on
    // baseline tuples. `pnpm peers check` cannot see this: it validates the
    // resolved dev tree, not the range shape a host will read.
    //
    // Since the DSH 0.3.0-rc.1 adaptation the support line is a DELIBERATE
    // widening across two host lines: each peer is the explicit alternation
    // `^0.2.0-rc.2 || ^0.2.2-rc.5 || ^0.3.0-rc.1`. The single-caret hazard
    // this spec used to guard against still holds — a caret never spans a
    // minor bump even with `includePrerelease` on (`^0.1.7-rc.1` expands to
    // `>=0.1.7-rc.1 <0.2.0-0` and rejects `0.2.0-rc.2`, measured: false) —
    // which is exactly why the widening is an ALTERNATION of per-line carets
    // rather than one stretched comparator: every alternative still covers
    // only its own line, so the union covers precisely the published
    // baselines and nothing else (see the satisfies assertions below).
    const peers = pkg.peerDependencies ?? {}
    const dshPeers = Object.keys(peers).filter(name => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
    expect(dshPeers.length).toBeGreaterThan(10)
    for (const name of dshPeers) {
      expect(peers[name], name).toBe('^0.2.0-rc.2 || ^0.2.2-rc.5 || ^0.3.0-rc.1')
    }
  })

  it('the peer alternation admits both supported host lines and rejects the next line even with prereleases on', () => {
    // The truth table under the host's own evaluator options
    // ({ includePrerelease: true }): both 0.2.2-rc.5 and 0.3.0-rc.1 must
    // satisfy, the 0.1.7 line must not, and 0.4.0-alpha.1 must stay out —
    // the caret upper bounds carry `-0`, so even a next-line prerelease is
    // beyond every alternative (this is the property one stretched caret
    // could NOT give, and the reason the widening is an alternation).
    const range = (pkg.peerDependencies ?? {})['@deepseek-ai/dsh-llm'] ?? ''
    expect(satisfiesDsh('0.2.0-rc.2', range)).toBe(true)
    expect(satisfiesDsh('0.2.2-rc.5', range)).toBe(true)
    expect(satisfiesDsh('0.2.3-alpha.4', range)).toBe(true)
    expect(satisfiesDsh('0.3.0-rc.1', range)).toBe(true)
    expect(satisfiesDsh('0.1.7-rc.2', range)).toBe(false)
    expect(satisfiesDsh('0.4.0-alpha.1', range)).toBe(false)
  })

  it('engines.dsh spans both supported host lines and keeps the 0.1.7 line out (an engines.dsh decides the preflight alone)', () => {
    // When engines.dsh exists the dsh-app-boot preflight decides on IT alone
    // (peers are ignored), with `includePrerelease: true`. The floor stays
    // 0.2.0-rc.2; the ceiling opens the 0.3 line and stops BEFORE the 0.4
    // line — with the `-0` prerelease bound, because includePrerelease
    // lifts semver's same-tuple rule and a bare `<0.4.0` would admit the
    // UNVERIFIED 0.4.0-alpha.x line (0.4.0-alpha.1 < 0.4.0 and the option
    // waives the prerelease restriction). Upstream 0.35.1's bare upper is
    // acceptable only because its floor is 0.3 — this package spans from
    // 0.2.0-rc.2, so the unverified exposure would be wider; the `-0` bound
    // keeps the accepted set to the two supported lines exactly.
    const engines = pkg.engines?.dsh
    expect(engines, 'engines.dsh').toBe('>=0.2.0-rc.2 <0.4.0-0')
    expect(satisfiesDsh('0.2.0-rc.2', engines!)).toBe(true)
    expect(satisfiesDsh('0.2.2-rc.5', engines!)).toBe(true)
    expect(satisfiesDsh('0.2.3-alpha.4', engines!)).toBe(true)
    expect(satisfiesDsh('0.3.0-rc.1', engines!)).toBe(true)
    expect(satisfiesDsh('0.1.7-rc.2', engines!)).toBe(false)
    // 0.4.0's early alphas are BEYOND the `-0` upper bound: compare against
    // the 0.4.0-0 sort key puts every 0.4.0-alpha.x strictly above it, so
    // the unverified next line stays out even with includePrerelease on.
    expect(satisfiesDsh('0.4.0-alpha.1', engines!)).toBe(false)
  })
})

/**
 * A minimal SemVer precedence compare, enough for the truth tables this spec
 * pins: numeric major/minor/patch, then the standard prerelease rules — a
 * release outranks any prerelease of the same tuple, identifiers compare
 * numerically when both are numeric, numeric < alphanumeric, otherwise
 * ASCII-lex, and a shorter identifier list ranks lower. Build metadata is not
 * used by any range this package publishes.
 */
function compareVersions(a: string, b: string): number {
  const parse = (v: string): { core: number[]; pre: string[] } => {
    const [core, pre] = v.split('-')
    return { core: core!.split('.').map(Number), pre: pre === undefined ? [] : pre.split('.') }
  }
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i]! < pb.core[i]! ? -1 : 1
  }
  if (pa.pre.length === 0 || pb.pre.length === 0) return pa.pre.length - pb.pre.length === 0 ? 0 : pa.pre.length === 0 ? 1 : -1
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i]
    const y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x) ? Number(x) : null
    const ny = /^\d+$/.test(y) ? Number(y) : null
    if (nx !== null && ny !== null) {
      if (nx !== ny) return nx < ny ? -1 : 1
    } else if (nx !== null) return -1
    else if (ny !== null) return 1
    else if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/**
 * The host preflight's evaluator for the TWO range shapes this package
 * publishes (a `^0.x.y[-pre]` caret, or an explicit `>=a <b` comparator
 * pair), always under `includePrerelease: true`: a prerelease version
 * matches whenever it falls inside the comparator interval, without the
 * same-tuple restriction plain satisfies applies. Anything else throws — a
 * future range edit must extend this evaluator consciously instead of
 * silently passing a shape it does not understand.
 */
function satisfiesDsh(version: string, range: string): boolean {
  return range.split('||').some(part => {
    const clause = part.trim()
    const caret = /^\^(\d+)\.(\d+)\.(\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(clause)
    if (caret !== null) {
      const [, major, minor, patchPre] = caret
      if (major !== '0') throw new Error(`market-manifest spec: caret on major "${major}" is not a shape this package publishes`)
      // `^0.m.p` spans one minor line with the `-0` upper: >=0.m.p <0.(m+1).0-0.
      const lower = `${major}.${minor}.${patchPre}`
      return compareVersions(version, lower) >= 0 && compareVersions(version, `0.${Number(minor) + 1}.0-0`) < 0
    }
    const pair = /^>=([0-9A-Za-z.-]+)\s*<([0-9A-Za-z.-]+)$/.exec(clause)
    if (pair !== null) {
      return compareVersions(version, pair[1]!) >= 0 && compareVersions(version, pair[2]!) < 0
    }
    throw new Error(`market-manifest spec: unsupported range clause "${clause}" — extend satisfiesDsh()`)
  })
}
