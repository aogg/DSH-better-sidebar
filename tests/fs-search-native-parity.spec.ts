/**
 * fs-search 的原生/JS 结果集一致性守护（P0）。
 *
 * 原生 walk（`rust/crates/sidebar-native`）是 `searchFilesPlain` 的**加速实现**，
 * 不是第二套语义：同一棵树、同一个查询，两条路径必须给出**逐元素、逐顺序**相同
 * 的 `matches`，以及相同的 `dirs` / `truncated`。方案 §9.1 把这一条列成「最硬的
 * 一条」，本文件就是它。
 *
 * 两个 describe 分工明确：
 * - 「桥接与降级」用**假模块**（临时 .cjs，走真实 loader 的 require 路径）验证
 *   接线：什么情况下调用原生、参数是什么、抛错后是否永久停用。不需要 Rust 产物。
 * - 「真实产物」用 `lib/native/<triple>/sidebar-native.node` 跑真夹具；机器上没
 *   构建过原生模块时整块 skip（CI 没有 Rust，不能因此失败）。
 *
 * 夹具覆盖方案 §9.1 点名的全部风险：非 ASCII 名字（含只在 UTF-16 序与 UTF-8
 * 字节序下翻面的一对）、符号链接目录/文件/悬空链接、跳过名（大小写变体）、
 * 预算边界（999/1000/1001）、空目录、权限不可读目录。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileExcludePatterns } from '../src/exclude-patterns.ts'
import { searchFilesPlain, type FsSearchOptions, type FsSearchResult } from '../src/fs-search.ts'
import { nativeSidebar, platformTriple, resetNativeForTest, setNativeCandidatesForTest } from '../src/native/index.ts'

const require = createRequire(import.meta.url)

/** 真实产物的落点：与 `rust/scripts/copy-into-lib.mjs` 和 loader 用同一个三元组。 */
const ADDON = fileURLToPath(new URL(`../lib/native/${platformTriple()}/sidebar-native.node`, import.meta.url))
const HAS_ADDON = existsSync(ADDON)
/** 一个确定不存在的候选：模拟「没跑过 build:native」的机器。 */
const ABSENT = join(tmpdir(), 'dsh-sidebar-native-absent', 'sidebar-native.node')

/** 建过的目录（夹具 + 假模块），afterEach 统一清掉。 */
const scratch: string[] = []

function track(path: string): string {
  scratch.push(path)
  return path
}

/** 写一个假的原生模块（真实 CJS 文件，走真实 loader 的 require 路径返回它）。 */
function fakeAddon(source: string): { file: string; mod: Record<string, unknown> } {
  const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-fake-')))
  const file = join(dir, 'sidebar-native.node.cjs')
  writeFileSync(file, source)
  return { file, mod: require(file) as Record<string, unknown> }
}

/** 强制走原生：候选路径指向真实产物；返回它（断言「原生真的被调用」用）。 */
function useNative(): NonNullable<ReturnType<typeof nativeSidebar>> {
  setNativeCandidatesForTest([ADDON])
  resetNativeForTest()
  const native = nativeSidebar()
  if (native === null) throw new Error(`原生模块加载失败：${ADDON}`)
  return native
}

/** 强制走 JS：候选路径指向不存在的文件（loader 返回 null，且结果被缓存）。 */
function useJs(): void {
  setNativeCandidatesForTest([ABSENT])
  resetNativeForTest()
}

/** 同一条查询跑两遍：先强制原生、再强制 JS。 */
async function runBoth(root: string, query: string, opts: FsSearchOptions = {}): Promise<{ native: FsSearchResult; js: FsSearchResult }> {
  useNative()
  const native = await searchFilesPlain(root, query, opts)
  useJs()
  const js = await searchFilesPlain(root, query, opts)
  return { native, js }
}

/** 三条断言：matches 逐元素逐顺序、dirs、truncated。 */
function expectSameResult(pair: { native: FsSearchResult; js: FsSearchResult }): void {
  expect(pair.native.matches).toEqual(pair.js.matches)
  expect(pair.native.dirs).toEqual(pair.js.dirs)
  expect(pair.native.truncated).toEqual(pair.js.truncated)
}

/** 一台机器上能不能建符号链接（Windows 无特权时不能）：不能就跳过链接用例。 */
const canSymlink = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-probe-'))
  try {
    symlinkSync('target', join(dir, 'link'))
    return true
  } catch {
    return false
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})()

/**
 * 混合夹具：把「两边可能对不上」的东西全摆进来。
 *
 * 排序陷阱那一对：`😀`（U+1F600，UTF-16 是代理对 D83D DE00）与 `Ａ`（U+FF21
 * 全角 A，单个码元 FF21）。UTF-16 码元序把 `😀` 排在 `Ａ` 前面，UTF-8 字节序
 * 反过来 —— 只有这两种口径不同的夹具才能钉死「Rust 必须按 UTF-16 排」这条。
 */
function makeMixedFixture(): string {
  const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-parity-')))
  // 非 ASCII 名字
  writeFileSync(join(dir, 'Ärger.txt'), 'x')
  writeFileSync(join(dir, 'straße.md'), 'x')
  writeFileSync(join(dir, '中文.txt'), 'x')
  writeFileSync(join(dir, '日本語.txt'), 'x')
  // 排序口径的判别对
  writeFileSync(join(dir, '😀.txt'), 'x')
  writeFileSync(join(dir, 'Ａ.txt'), 'x')
  // 普通嵌套
  mkdirSync(join(dir, 'src', 'deep'), { recursive: true })
  writeFileSync(join(dir, 'src', 'util.ts'), 'x')
  writeFileSync(join(dir, 'src', 'deep', 'util-helper.ts'), 'x')
  // 空目录
  mkdirSync(join(dir, 'empty-dir'))
  // 跳过名（含大小写变体）——命中名、也要挡住下钻
  mkdirSync(join(dir, 'node_modules', 'left-pad'), { recursive: true })
  writeFileSync(join(dir, 'node_modules', 'left-pad', 'util-nested.js'), 'x')
  mkdirSync(join(dir, '.git', 'objects'), { recursive: true })
  writeFileSync(join(dir, '.git', 'config'), 'x')
  mkdirSync(join(dir, 'NODE_MODULES', 'x'), { recursive: true })
  writeFileSync(join(dir, 'NODE_MODULES', 'x', 'util-nested.txt'), 'x')
  // 排除名单用得到的条目
  writeFileSync(join(dir, 'skip-me.log'), 'x')
  // 权限不可读目录：root 下仍然可读（两侧行为一致即可，见那条用例的注释）
  mkdirSync(join(dir, 'locked'))
  writeFileSync(join(dir, 'locked', 'inside.txt'), 'x')
  // 只在 root 下 chmod 000：root 仍可读（两侧都读），普通用户下真不可读（两侧都
  // 整层跳过）。非 root 建的 000 目录连 afterEach 的清理都会失败，所以不建。
  if (process.platform !== 'win32' && process.getuid?.() === 0) chmodSync(join(dir, 'locked'), 0o000)
  // 符号链接：环（指回根）、目录、文件、悬空
  if (canSymlink) {
    symlinkSync(dir, join(dir, 'loop'))
    symlinkSync(join(dir, 'src'), join(dir, 'src-link'))
    symlinkSync(join(dir, 'Ärger.txt'), join(dir, 'ärger-link.txt'))
    symlinkSync(join(dir, 'gone'), join(dir, 'dangling-link'))
  }
  return dir
}

/**
 * 只用来钉死排序口径的扁平夹具：8 个 .txt，覆盖 Ä / ß / 中 / 日 与那一对
 * 「UTF-16 序和 UTF-8 字节序翻面」的 `😀`（U+1F600，代理对）/ `Ａ`（U+FF21）。
 *
 * 写死的期望值（UTF-16 码元序，也是 JS `Array.sort()` 的口径）：
 *   Sub(0x53) < zeta(0x7A) < Ärger(0xC4) < ßeta(0xDF) < 中文(0x4E2D)
 *   < 日本語(0x65E5) < 😀(0xD83D) < Ａ(0xFF21)
 * UTF-8 字节序只在最后两个上翻面（😀 是 0xF0 开头，Ａ 是 0xEF），所以这个夹具
 * 能区分两种实现 —— 见用例里的反证断言。
 */
function makeSortFixture(): string {
  const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-sort-')))
  for (const name of ['Sub.txt', 'zeta.txt', 'Ärger.txt', 'ßeta.txt', '中文.txt', '日本語.txt', '😀.txt', 'Ａ.txt']) {
    writeFileSync(join(dir, name), 'x')
  }
  return dir
}

/** 单层恰好 1000 个条目：`maxVisited` 的 999/1000/1001 边界要卡在同一个位置。 */
function makeBudgetFixture(): string {
  const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-budget-')))
  for (let index = 0; index < 1000; index += 1) {
    writeFileSync(join(dir, `entry-${String(index).padStart(4, '0')}.txt`), '')
  }
  return dir
}

afterEach(() => {
  setNativeCandidatesForTest(undefined)
  resetNativeForTest()
  delete process.env.DSH_SIDEBAR_NATIVE
  while (scratch.length > 0) {
    const dir = scratch.pop()
    if (dir === undefined) continue
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('fs-search 原生的桥接与降级', () => {
  it('字面量排除名单才走原生：参数带 literalNames，结果直接用原生返回值', async () => {
    const { file, mod } = fakeAddon(
      'module.exports = { calls: [], nameWalk: async (root, query, maxVisited, maxMatches, excludeNames) => {'
      + ' module.exports.calls.push({ root, query, maxVisited, maxMatches, excludeNames });'
      + " return { matches: ['native-hit'], dirs: [], truncated: false } } }",
    )
    const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-call-')))
    const exclude = compileExcludePatterns(['skip-me.log', 'src'], dir)
    expect(exclude?.wildcard).toBe(false)
    expect(exclude?.literalNames).toEqual(['skip-me.log', 'src'])

    setNativeCandidatesForTest([file])
    resetNativeForTest()
    const result = await searchFilesPlain(dir, 'anything', { exclude, maxMatches: 7, maxVisited: 11 })
    expect(result).toEqual({ matches: ['native-hit'], dirs: [], truncated: false })

    const calls = mod.calls as Array<Record<string, unknown>>
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      root: dir,
      query: 'anything',
      maxVisited: 11,
      maxMatches: 7,
      excludeNames: ['skip-me.log', 'src'],
    })
  })

  it('通配符 / 路径型排除名单整体退回 JS：原生一次都不调用', async () => {
    const { file, mod } = fakeAddon(
      'module.exports = { calls: 0, nameWalk: async () => { module.exports.calls += 1;'
      + " return { matches: ['native-hit'], dirs: [], truncated: false } } }",
    )
    const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-wild-')))
    writeFileSync(join(dir, 'app.log'), 'x')
    writeFileSync(join(dir, 'keep.txt'), 'x')
    setNativeCandidatesForTest([file])
    resetNativeForTest()

    const cases: Array<{ patterns: string[]; query: string; expected: string[] }> = [
      // 通配符：keep.txt 不受影响，结果仍是 JS walk 真算出来的（不是假模块的 native-hit）
      { patterns: ['*.log'], query: 'keep', expected: ['keep.txt'] },
      // 路径锚定：表达不了，同样退回 JS
      { patterns: ['build/out'], query: 'keep', expected: ['keep.txt'] },
      // `**/` 头：命中 keep.txt 本身，证明排除规则在 JS 侧照常生效
      { patterns: ['**/keep.txt'], query: 'keep', expected: [] },
    ]
    for (const item of cases) {
      const exclude = compileExcludePatterns(item.patterns, dir)
      expect(exclude?.wildcard).toBe(true)
      const result = await searchFilesPlain(dir, item.query, { exclude })
      expect(result.matches).toEqual(item.expected)
    }
    expect(mod.calls).toBe(0)
  })

  it('裸 ExcludeTest 函数（拿不到 wildcard/literalNames）同样退回 JS', async () => {
    const { file, mod } = fakeAddon(
      'module.exports = { calls: 0, nameWalk: async () => { module.exports.calls += 1;'
      + " return { matches: ['native-hit'], dirs: [], truncated: false } } }",
    )
    const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-bare-')))
    writeFileSync(join(dir, 'keep.txt'), 'x')
    setNativeCandidatesForTest([file])
    resetNativeForTest()
    const result = await searchFilesPlain(dir, 'keep', { exclude: () => false })
    expect(result.matches).toEqual(['keep.txt'])
    expect(mod.calls).toBe(0)
  })

  it('空查询不跨边界（JS 直接返回空结果）', async () => {
    const { file, mod } = fakeAddon(
      'module.exports = { calls: 0, nameWalk: async () => { module.exports.calls += 1;'
      + " return { matches: ['native-hit'], dirs: [], truncated: false } } }",
    )
    const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-empty-')))
    setNativeCandidatesForTest([file])
    resetNativeForTest()
    expect(await searchFilesPlain(dir, '  ')).toEqual({ matches: [], dirs: [], truncated: false })
    expect(mod.calls).toBe(0)
  })

  it('DSH_SIDEBAR_NATIVE=0：等价于没有 .node，结果与 JS 完全一致', async () => {
    const dir = makeMixedFixture()
    useJs()
    const baseline = await searchFilesPlain(dir, 'txt')
    process.env.DSH_SIDEBAR_NATIVE = '0'
    setNativeCandidatesForTest([ADDON])
    resetNativeForTest()
    expect(nativeSidebar()).toBeNull()
    expect(await searchFilesPlain(dir, 'txt')).toEqual(baseline)
  })

  it('.node 缺失：loader 返回 null，结果与 JS 完全一致', async () => {
    const dir = makeMixedFixture()
    useJs()
    const baseline = await searchFilesPlain(dir, 'util')
    useJs()
    expect(nativeSidebar()).toBeNull()
    expect(await searchFilesPlain(dir, 'util')).toEqual(baseline)
  })

  it('加载失败只试一次：把候选换成真实产物后，缓存住的 null 不会复活（不重试）', () => {
    setNativeCandidatesForTest([ABSENT])
    resetNativeForTest()
    expect(nativeSidebar()).toBeNull()
    // 不 reset 就换候选：仍然 must 是缓存的 null —— 失败在进程内只发生一次。
    setNativeCandidatesForTest([ADDON])
    expect(nativeSidebar()).toBeNull()
    // reset 之后才重新尝试（这就是「复位缓存」的语义）。
    resetNativeForTest()
    expect(nativeSidebar() === null).toBe(!HAS_ADDON)
  })

  it('原生抛错：该次请求落回 JS（结果不变）+ 本进程永久停用，不再第二次调用', async () => {
    const { file, mod } = fakeAddon(
      'module.exports = { calls: 0, nameWalk: async () => { module.exports.calls += 1;'
      + " throw new Error('boom') } }",
    )
    const dir = makeMixedFixture()
    useJs()
    const expected = await searchFilesPlain(dir, 'txt')

    setNativeCandidatesForTest([file])
    resetNativeForTest()
    // 第一次：撞错 → 停用 → 同一次请求落回 JS。
    expect(await searchFilesPlain(dir, 'txt')).toEqual(expected)
    expect(nativeSidebar()).toBeNull()
    expect(mod.calls).toBe(1)
    // 第二次：已经停用，JS 结果照旧，原生不再被摸一次。
    expect(await searchFilesPlain(dir, 'txt')).toEqual(expected)
    expect(mod.calls).toBe(1)
  })

  it('返回值形状不对（半个模块）同样按抛错处理：停用 + 落回 JS', async () => {
    const { file } = fakeAddon('module.exports = { nameWalk: async () => ({ matches: undefined }) }')
    const dir = makeMixedFixture()
    useJs()
    const expected = await searchFilesPlain(dir, 'txt')
    setNativeCandidatesForTest([file])
    resetNativeForTest()
    expect(await searchFilesPlain(dir, 'txt')).toEqual(expected)
    expect(nativeSidebar()).toBeNull()
  })

  it('平台三元组形状：构建脚本/loader/拷贝脚本共用同一套命名（对不上就是静默降级）', () => {
    const triple = platformTriple()
    expect(triple.startsWith(`${process.platform}-${process.arch}`)).toBe(true)
    if (process.platform === 'linux') expect(triple).toMatch(/^linux-[a-z0-9]+-(gnu|musl)$/)
    if (process.platform === 'win32') expect(triple).toMatch(/^win32-[a-z0-9]+-msvc$/)
    if (process.platform === 'darwin') expect(triple).toMatch(/^darwin-[a-z0-9]+$/)
  })
})

describe.skipIf(!HAS_ADDON)(`fs-search 真实原生产物 vs JS（${ADDON}）`, () => {
  it('名字匹配：非 ASCII 名字逐元素逐顺序一致，且排序口径是 UTF-16 码元序', async () => {
    const dir = makeSortFixture()
    const pair = await runBoth(dir, '.txt')
    expectSameResult(pair)
    // JS 侧的 Array.sort() 就是 UTF-16 码元序 —— 写死一份期望值，两种实现都要对。
    const expected = ['Sub.txt', 'zeta.txt', 'Ärger.txt', 'ßeta.txt', '中文.txt', '日本語.txt', '😀.txt', 'Ａ.txt']
    expect(pair.js.matches).toEqual(expected)
    expect(pair.native.matches).toEqual(expected)
    // 反证：这个夹具确实能区分「UTF-16 序」与「UTF-8 字节序」，否则上面的断言
    // 在错误的排序实现下也会通过。
    const utf8Order = [...expected].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    expect(utf8Order).not.toEqual(expected)
  })

  it('跳过名（含大小写变体）：不匹配也不下钻，两侧一致', async () => {
    const dir = makeMixedFixture()
    expectSameResult(await runBoth(dir, 'util'))
    const pair = await runBoth(dir, 'util')
    // node_modules / .git / NODE_MODULES 里的 util-nested* 一个都不许出现；
    // 项目文件里的两处命中必须在（排序也一致）。
    expect(pair.native.matches).toEqual(['src/deep/util-helper.ts', 'src/util.ts'])
    expect(pair.native.matches.some(match => match.includes('node_modules'))).toBe(false)
    expectSameResult(await runBoth(dir, 'NODE_MODULES'))
    expect((await runBoth(dir, '.git')).native).toEqual({ matches: [], dirs: [], truncated: false })
  })

  it.skipIf(!canSymlink)('符号链接：目录链接不下钻、文件链接算文件、悬空链接算普通条目', async () => {
    const dir = makeMixedFixture()
    // 链接名命中：目录链接是目录行（fs.read 会拒绝它），文件链接不是。
    expectSameResult(await runBoth(dir, 'src-link'))
    expect((await runBoth(dir, 'src-link')).native).toEqual({ matches: ['src-link'], dirs: ['src-link'], truncated: false })
    expectSameResult(await runBoth(dir, 'ärger-link'))
    expect((await runBoth(dir, 'ärger-link')).native).toEqual({ matches: ['ärger-link.txt'], dirs: [], truncated: false })
    expectSameResult(await runBoth(dir, 'dangling-link'))
    expect((await runBoth(dir, 'dangling-link')).native).toEqual({ matches: ['dangling-link'], dirs: [], truncated: false })
    // 环（loop → root）绝不能被下钻：否则整棵树的结果会被复制一份。
    expectSameResult(await runBoth(dir, 'link'))
    expect((await runBoth(dir, 'link')).native.matches.filter(match => match.startsWith('loop/'))).toEqual([])
    // 一般查询：链接目标里的内容不能通过链接出现第二份。
    const utilPair = await runBoth(dir, 'util')
    expectSameResult(utilPair)
    expect(utilPair.native.matches).toEqual(['src/deep/util-helper.ts', 'src/util.ts'])
  })

  it('空目录 / 目录命中：dirs 语义一致（目录命中同样进 dirs）', async () => {
    const dir = makeMixedFixture()
    expectSameResult(await runBoth(dir, 'empty-dir'))
    expect((await runBoth(dir, 'empty-dir')).native).toEqual({ matches: ['empty-dir'], dirs: ['empty-dir'], truncated: false })
    expectSameResult(await runBoth(dir, 'src'))
    // 'src' 也命中符号链接目录 src-link（指到 src）：链接是目录行，但不是真目录，
    // 所以它进 dirs 却不会被下钻（目标里的 util.ts 不会因此重复出现第二次）。
    expect((await runBoth(dir, 'src')).native.dirs).toEqual(canSymlink ? ['src', 'src-link'] : ['src'])
  })

  it('权限不可读目录：两侧一致（root 下仍可读，本用例只保证不因此分叉）', async () => {
    const dir = makeMixedFixture()
    // root 忽略 000 权限，所以这里通常两侧都能读到 locked/inside.txt。真不可读时
    // JS 是 opendir catch → 整层跳过，Rust 是 read_dir Err → 整层跳过，同样一致。
    expectSameResult(await runBoth(dir, 'inside'))
  })

  it('预算边界：maxVisited 999 / 1000 / 1001 截断点完全相同', async () => {
    const dir = makeBudgetFixture()
    for (const maxVisited of [999, 1000, 1001]) {
      const pair = await runBoth(dir, 'entry-', { maxVisited, maxMatches: 5000 })
      expectSameResult(pair)
      if (maxVisited === 999) {
        // 第 1000 个条目「访问到就截断」，所以它自己既不算匹配也不再下钻。
        expect(pair.native.matches).toHaveLength(999)
        expect(pair.native.truncated).toBe(true)
      } else {
        expect(pair.native.matches).toHaveLength(1000)
        expect(pair.native.truncated).toBe(false)
      }
    }
  })

  it('预算边界：maxMatches 用光时同样截断，且命中顺序一致', async () => {
    const dir = makeBudgetFixture()
    for (const maxMatches of [1, 3, 200]) {
      const pair = await runBoth(dir, 'entry-', { maxVisited: 5000, maxMatches })
      expectSameResult(pair)
      expect(pair.native.matches).toHaveLength(maxMatches)
      expect(pair.native.truncated).toBe(true)
    }
  })

  it('排除名单（字面名字）：结果一致，且被排除的目录不再贡献子项', async () => {
    const dir = makeMixedFixture()
    const exclude = compileExcludePatterns(['skip-me.log', 'src'], dir)
    expect(exclude?.wildcard).toBe(false)
    const pair = await runBoth(dir, 'util', { exclude })
    expectSameResult(pair)
    expect(pair.native.matches).toEqual([])
    // 不排除时 src 下面两处 util 都是命中的，证明上面那条空结果确实来自排除规则。
    expect((await runBoth(dir, 'util')).native.matches).toEqual(['src/deep/util-helper.ts', 'src/util.ts'])
  })

  it('带分隔符的路径片段查询：按 root 相对路径匹配，两侧一致', async () => {
    const dir = makeMixedFixture()
    const pair = await runBoth(dir, 'src/util')
    expectSameResult(pair)
    expect(pair.native.matches).toEqual(['src/util.ts'])
    expectSameResult(await runBoth(dir, 'deep/util'))
    expect((await runBoth(dir, 'deep/util')).native.matches).toEqual(['src/deep/util-helper.ts'])
    // 没有任何条目匹配的片段：两侧都空。
    expectSameResult(await runBoth(dir, 'nothing/here'))
  })
})
