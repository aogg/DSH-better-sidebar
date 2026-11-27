/**
 * fs-content-search 原生/JS 结果一致性守护（P2）。
 *
 * 原生 walk（`rust/crates/sidebar-native` 的 `content_walk`，源码 `content.rs`）是
 * `searchContentPlain` 的**加速实现，不是第二套语义**：同一棵树、同一个查询、同一组
 * 预算，两条路径必须给出**逐字段相同**的结果 —— `matches[].path / count / truncated`
 * 与 `hits[].line / column / length / text / before / after` 全等，`truncated` 全等，
 * 顺序也全等（JS 用 `a.path < b.path`，是 UTF-16 码元序）。方案 §9.1 把这一条列成
 * 「最硬的一条」，本文件就是它。
 *
 * 三个 describe 分工明确：
 * 1. 「闸门与降级」用**假模块**（真 CJS 文件，走真实 loader 的 require 路径）验证接线：
 *    什么情况下进原生、参数是什么、退 JS 的条件、抛错后是否永久停用。不需要 Rust 产物。
 * 2. 「真实产物」用 `lib/native/<triple>/sidebar-native.node` 跑真夹具；机器上没构建过
 *    原生模块时整块 skip（CI 没有 Rust，不能因此失败）。这里的桥接用「转发 + 计数」
 *    的假模块：扫描仍由真 Rust 做，同时能断言原生**真的被调用了**（否则 parity 可能
 *    一直走 JS 却测不出来）。
 * 3. 「预算与内容边界」把方案点名的坑逐条钉死：`maxVisited`（文件被数两次）、四个预算
 *    的截断点、512 KiB 整文件跳过、8 KiB NUL 嗅探、GBK 有损解码、符号链接、跳过名、
 *    上下文头尾不足两行、CR/LF/CRLF 三态、UTF-16 码元序排序、折叠表守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileExcludePatterns } from '../src/exclude-patterns.ts'
import {
  classifyEntries,
  searchContentPlain,
  type ContentScopes,
  type ContentSearchOptions,
  type ContentSearchResult,
} from '../src/fs-content-search.ts'
import {
  platformTriple,
  resetNativeForTest,
  setNativeCandidatesForTest,
  type NativeContentWalkOptions,
} from '../src/native/index.ts'

const require = createRequire(import.meta.url)

/** 真实产物的落点：与 `rust/scripts/copy-into-lib.mjs` 和 loader 用同一个三元组。 */
const ADDON = fileURLToPath(new URL(`../lib/native/${platformTriple()}/sidebar-native.node`, import.meta.url))
const HAS_ADDON = existsSync(ADDON)
/** 一个确定不存在的候选：模拟「没跑过 build:native」的机器。 */
const ABSENT = join(tmpdir(), 'dsh-sidebar-native-absent', 'sidebar-native.node')
/** 生产调用点在这条分支上用的环境变量（默认关）。 */
const FLAG = 'DSH_SIDEBAR_NATIVE_CONTENT'

/** 一份空的作用域（等于「整棵 workspace」）。 */
const EMPTY_SCOPES: ContentScopes = {
  dirs: [],
  files: [],
  includeGlobs: [],
  excludeDirs: [],
  excludeFiles: [],
  excludeGlobs: [],
}

/** 建过的目录（夹具 + 假模块），afterEach 统一清掉。 */
const scratch: string[] = []

function track(path: string): string {
  scratch.push(path)
  return path
}

/** 一台机器上能不能建符号链接（Windows 无特权时不能）：不能就跳过链接夹具。 */
const canSymlink = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-content-probe-'))
  try {
    symlinkSync('target', join(dir, 'link'))
    return true
  } catch {
    return false
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})()

interface FakeAddon {
  file: string
  mod: { calls: number; args: unknown[][] } & Record<string, unknown>
}

/** 写一个假的原生模块（真实 CJS 文件，走真实 loader 的 require 路径返回它）。 */
function fakeAddon(source: string): FakeAddon {
  const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-content-fake-')))
  const file = join(dir, 'sidebar-native.node.cjs')
  writeFileSync(file, source)
  return { file, mod: require(file) as FakeAddon['mod'] }
}

/** 一个只计数、返回固定 payload 的假 `contentWalk`（不需要真实产物）。 */
function cannedAddon(payload: unknown): FakeAddon {
  return fakeAddon(
    'module.exports = { calls: 0, args: [],'
    + ` contentWalk: async (...args) => { module.exports.calls += 1; module.exports.args.push(args); return ${JSON.stringify(payload)} } }`,
  )
}

/**
 * 「转发 + 计数」的假模块：把 `contentWalk` 转发给**真实产物**，同时记录调用次数与
 * 参数。这样同一个用例里既能断言「原生真的跑了」，又能拿到生产实际传下去的参数
 * （再原样重放一次就能看 Rust 侧的 `fallback` 标志）。
 */
function proxyAddon(): FakeAddon {
  return fakeAddon(
    `const real = require(${JSON.stringify(ADDON)})\n`
    + 'module.exports = { calls: 0, args: [], nameWalk: real.nameWalk, compactProbe: real.compactProbe,\n'
    + '  contentWalk: async (...args) => { module.exports.calls += 1; module.exports.args.push(args); return real.contentWalk(...args) } }\n',
  )
}

/** 强制走原生：候选指向给定模块并打开环境变量。 */
function forceNative(file: string): void {
  setNativeCandidatesForTest([file])
  resetNativeForTest()
  process.env[FLAG] = '1'
}

/** 强制走 JS：候选指向不存在的文件（loader 返回 null，且结果被缓存）。 */
function forceJs(): void {
  setNativeCandidatesForTest([ABSENT])
  resetNativeForTest()
  delete process.env[FLAG]
}

/** 走 JS 的那一次（对照基线）。 */
async function runJs(
  root: string,
  query: string,
  scopes: ContentScopes = EMPTY_SCOPES,
  opts: ContentSearchOptions = {},
): Promise<ContentSearchResult> {
  forceJs()
  return await searchContentPlain(root, query, scopes, opts)
}

/** 走原生（转发到真产物）的那一次，返回结果和「原生被调了几次 / 传了什么」。 */
async function runNative(
  root: string,
  query: string,
  scopes: ContentScopes = EMPTY_SCOPES,
  opts: ContentSearchOptions = {},
): Promise<{ result: ContentSearchResult; proxy: FakeAddon['mod'] }> {
  const proxy = proxyAddon()
  forceNative(proxy.file)
  try {
    const result = await searchContentPlain(root, query, scopes, opts)
    return { result, proxy: proxy.mod }
  } finally {
    delete process.env[FLAG]
  }
}

/** 同一次搜索跑两条路径：结果逐字段相等，且原生确实被调了一次。 */
async function expectParity(
  root: string,
  query: string,
  scopes: ContentScopes = EMPTY_SCOPES,
  opts: ContentSearchOptions = {},
): Promise<ContentSearchResult> {
  const { result: native, proxy } = await runNative(root, query, scopes, opts)
  const js = await runJs(root, query, scopes, opts)
  // 整份结果 deep equal —— 这一条同时钉死 path/count/truncated/hits 的每个字段和顺序。
  expect(native).toEqual(js)
  expect(proxy.calls).toBe(1)
  return native
}

/**
 * 主夹具：把「两边可能对不上」的东西全摆进来（且**没有**折叠表风险字符，所以原生
 * 真的会跑；排除目录靠 `prefExclude = ['excl']` 这个字面名字带上）。
 */
function makeMainFixture(): string {
  const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-content-native-main-')))
  writeFileSync(join(dir, 'README.md'), '# The Answer\n')
  mkdirSync(join(dir, 'src', 'deep'), { recursive: true })
  writeFileSync(join(dir, 'src', 'a.ts'), 'const answer = 42\n')
  writeFileSync(join(dir, 'src', 'multi.ts'), 'an answer and another answer here\n')
  // 行 1 与行 6 各一处命中：上下文的「头尾不足两行」与「两处共享窗口」
  writeFileSync(join(dir, 'src', 'lines.ts'), 'answer one\np2\np3\np4\np5\nanswer two\n')
  writeFileSync(join(dir, 'src', 'deep', 'deep.txt'), 'answer deep\n')
  // 行尾三态：CRLF / 只有 CR / 混合 / 末尾没有换行
  writeFileSync(join(dir, 'src', 'crlf.txt'), 'first\r\nanswer here\r\nlast\r\n')
  writeFileSync(join(dir, 'src', 'cr.txt'), 'first\ranswer here\rlast\r')
  writeFileSync(join(dir, 'src', 'mixed.txt'), 'a\r\nanswer b\rc\nanswer d\n')
  writeFileSync(join(dir, 'no-final-newline.txt'), 'answer at the very end')
  // 空文件 / 只有一个分隔符（都是「1 个空行」，不该出命中）
  writeFileSync(join(dir, 'empty.txt'), '')
  writeFileSync(join(dir, 'only-newline.txt'), '\n')
  // wholeWord 的三态
  writeFileSync(join(dir, 'src', 'words.txt'), 'answers here\nanswer there\n_answer\n')
  // 一行多处 + 可重叠（indexOf 链每次只前进 1 个字符）
  writeFileSync(join(dir, 'overlap.txt'), 'aaaa\n')
  // 折叠：小写重音字母两侧都是恒等折叠，不触发守卫
  writeFileSync(join(dir, 'fold-low.txt'), 'ärger und ärger\n')
  // 无大小写的非 ASCII（CJK 内容）：不触发折叠守卫
  writeFileSync(join(dir, 'cjk.txt'), '中ANSWER文 answer\n')
  // 排序口径的判别对：UTF-16 码元序把 😀(D83D) 排在 Ａ(FF21) 前，UTF-8 字节序反过来
  writeFileSync(join(dir, '😀.txt'), 'answer smile\n')
  writeFileSync(join(dir, 'Ａ.txt'), 'answer wide\n')
  // 隐藏目录照搜（只有 SKIP_DIR_NAMES 里的名字才跳过）
  mkdirSync(join(dir, 'hidden'))
  writeFileSync(join(dir, 'hidden', '.secret.txt'), 'answer in hidden dir\n')
  // 跳过名：依赖 / VCS / 构建输出
  mkdirSync(join(dir, 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(dir, 'node_modules', 'dep', 'x.js'), 'answer inside dependency\n')
  mkdirSync(join(dir, '.git'))
  writeFileSync(join(dir, '.git', 'config'), 'answer in git\n')
  mkdirSync(join(dir, 'dist'))
  writeFileSync(join(dir, 'dist', 'bundle.js'), 'answer in build output\n')
  // 排除名单（prefExclude 的字面名字）命中的目录
  mkdirSync(join(dir, 'excl'))
  writeFileSync(join(dir, 'excl', 'drop.txt'), 'answer excluded\n')
  // 符号链接：指向目录的不下钻，指向文件的照扫
  if (canSymlink) {
    symlinkSync(join(dir, 'src'), join(dir, 'src-link'))
    symlinkSync(join(dir, 'README.md'), join(dir, 'readme-link.md'))
  }
  return dir
}

/** 折叠表守卫夹具：大小写不敏感时含「Rust 会折叠的非 ASCII 字符」→ 整次退 JS。 */
function makeFoldRiskFixture(): string {
  const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-content-native-fold-')))
  writeFileSync(join(dir, 'de.txt'), 'ÄRGER und ärger\n')
  writeFileSync(join(dir, 'greek.txt'), 'ΟΔΟΣ οδος\n')
  return dir
}

/**
 * 内容规则夹具：512 KiB 上限、8 KiB NUL 嗅探、非 UTF-8 编码（GBK / UTF-16LE）。
 *
 * GBK 那一份是关键：JS 就是 `slice.toString('utf8')` 的**有损**解码（没有编码探测），
 * Rust 用 `String::from_utf8_lossy` 复刻（本机 fuzz 35 472 组逐字节一致）。中文在前、
 * ASCII 查询在后 —— 命中列号直接依赖替换字符的数量，能一眼看出两侧是否一致。
 */
function makeLimitsFixture(): string {
  const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-content-native-limits-')))
  // 刚好 512 KiB：会被读、会命中（上限是「大于」才跳过）
  writeFileSync(join(dir, 'exact.txt'), 'x'.repeat(512 * 1024 - 'answer'.length) + 'answer')
  // 512 KiB + 1 字节：整文件跳过（不是截断匹配）
  writeFileSync(join(dir, 'big.txt'), 'answer' + 'x'.repeat(512 * 1024))
  // 前 8 KiB 内有 NUL → 二进制跳过
  writeFileSync(join(dir, 'bin.dat'), 'answer\0binary\n')
  // NUL 落在第 8 KiB 之后 → 不算二进制，照常解码（行里带一个 U+0000）
  writeFileSync(join(dir, 'late-nul.txt'), 'x'.repeat(8192) + '\0' + ' answer\n')
  // GBK「中文」+ ASCII 查询：有损解码后 ASCII 部分照常命中
  writeFileSync(join(dir, 'gbk.txt'), Buffer.concat([
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4]),
    Buffer.from(' answer here\n'),
  ]))
  // 无 BOM 的 UTF-16LE 中文（字节里没有 0，不会被当二进制）：只测两侧解码一致
  writeFileSync(join(dir, 'utf16le-cjk.txt'), Buffer.from('中文内容', 'utf16le'))
  // UTF-16LE + BOM：字节里有 0 → 两侧都当二进制跳过
  writeFileSync(join(dir, 'utf16le-bom.txt'), Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('answer\r\n', 'utf16le'),
  ]))
  return dir
}

/**
 * `maxVisited` 夹具：文件被 walk 与 scanFile 各数一次，截断点要逐点对齐。
 *
 * 关键在于**创建顺序 ≠ 名字顺序**：JS 的 walk 走 `opendir`（getdents 原序），不是会
 * 排序的 `readdir` —— 原生侧若按名字排序，`maxVisited` 的截断点立刻挪位。
 */
function makeVisitFixture(): string {
  const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-content-native-visit-')))
  mkdirSync(join(dir, 'zz-sub'))
  writeFileSync(join(dir, 'zz-sub', 'q.txt'), 'answer\n')
  writeFileSync(join(dir, 'm.txt'), 'answer\n')
  writeFileSync(join(dir, 'a.txt'), 'answer\n')
  writeFileSync(join(dir, 'zz-sub', 'b.txt'), 'answer\n')
  writeFileSync(join(dir, 'z.txt'), 'answer\n')
  return dir
}

beforeEach(() => {
  delete process.env[FLAG]
})

afterEach(() => {
  delete process.env[FLAG]
  delete process.env.DSH_SIDEBAR_NATIVE
  setNativeCandidatesForTest(undefined)
  resetNativeForTest()
  while (scratch.length > 0) {
    const dir = scratch.pop()
    if (dir === undefined) continue
    rmSync(dir, { recursive: true, force: true })
  }
})

// ───────────────────────────── 闸门与降级 ─────────────────────────────

describe('内容搜索原生分支的闸门与降级', () => {
  it('DSH_SIDEBAR_NATIVE_CONTENT 未设：原生一次都不被调用，结果与 JS 一致', async () => {
    const dir = makeMainFixture()
    const prefExclude = compileExcludePatterns(['excl'], dir)
    const baseline = await runJs(dir, 'answer', EMPTY_SCOPES, { prefExclude })
    const proxy = proxyAddon()
    // 候选是可用产物、但没设环境变量：默认关闭的这条路径必须一步都不进原生。
    setNativeCandidatesForTest([proxy.file])
    resetNativeForTest()
    expect(await searchContentPlain(dir, 'answer', EMPTY_SCOPES, { prefExclude })).toEqual(baseline)
    expect(proxy.mod.calls).toBe(0)
  })

  it('环境变量打开时直接用原生返回值（逐字段），参数按生产形态传下去', async () => {
    const canned = {
      matches: [{
        path: 'only.txt',
        count: 2,
        truncated: false,
        hits: [{ line: 3, column: 4, length: 6, text: 'the answer here', before: ['a', 'b'], after: ['c'] }],
      }],
      truncated: true,
      fallback: false,
    }
    const proxy = cannedAddon(canned)
    const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-content-call-')))
    writeFileSync(join(dir, 'only.txt'), 'x\n')
    const prefExclude = compileExcludePatterns(['skip-me.log', 'excl'], dir)
    forceNative(proxy.file)
    const result = await searchContentPlain(dir, '  answer  ', EMPTY_SCOPES, {
      prefExclude,
      caseSensitive: true,
      wholeWord: true,
      maxMatches: 7,
      maxVisited: 11,
      maxHitsPerFile: 3,
      maxTotalHits: 5,
    })
    expect(result).toEqual({ matches: canned.matches, truncated: true })
    expect(proxy.mod.calls).toBe(1)
    const [root, query, options] = proxy.mod.args[0] as [string, string, NativeContentWalkOptions]
    expect(root).toBe(dir)
    expect(query).toBe('answer') // trim 过的 needle
    expect(options).toEqual({
      maxVisited: 11,
      maxMatches: 7,
      maxHitsPerFile: 3,
      maxTotalHits: 5,
      caseSensitive: true,
      wholeWord: true,
      excludeNames: ['skip-me.log', 'excl'],
      // 大小写敏感时 needle 原样（不做折叠）
      foldedQuery: 'answer',
      scopes: { dirs: [], files: [] },
    })
  })

  it('大小写不敏感时把 JS 算好的小写 needle 送过去', async () => {
    const proxy = cannedAddon({ matches: [], truncated: false, fallback: false })
    const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-content-folded-')))
    forceNative(proxy.file)
    await searchContentPlain(dir, 'AnSwEr', EMPTY_SCOPES)
    const options = (proxy.mod.args[0] as [string, string, NativeContentWalkOptions])[2]
    expect(options.foldedQuery).toBe('answer')
    expect(options.caseSensitive).toBe(false)
  })

  it('include 的实体目录/文件作用域按 classifyEntries 的形状传下去', async () => {
    const dir = makeMainFixture()
    const proxy = cannedAddon({ matches: [], truncated: false, fallback: false })
    const scopes = await classifyEntries(dir, ['src', 'README.md'])
    forceNative(proxy.file)
    await searchContentPlain(dir, 'answer', scopes)
    const options = (proxy.mod.args[0] as [string, string, NativeContentWalkOptions])[2]
    expect(options.scopes).toEqual({ dirs: [join(dir, 'src')], files: [join(dir, 'README.md')] })
  })

  it('regex 查询：整次退 JS，原生一次都不调用', async () => {
    const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-content-re-')))
    writeFileSync(join(dir, 're.txt'), 'run 42 times\n')
    const proxy = cannedAddon({ matches: [], truncated: false, fallback: false })
    forceNative(proxy.file)
    const result = await searchContentPlain(dir, '\\d+', EMPTY_SCOPES, { regex: true })
    expect(result.matches[0]?.hits[0]).toMatchObject({ line: 1, column: 4, length: 2 })
    expect(proxy.mod.calls).toBe(0)
  })

  it('有 includeGlobs / gitFiles / 路径型排除 / 裸 ExcludeTest：每一种都整次退 JS', async () => {
    const dir = makeMainFixture()
    const proxy = cannedAddon({ matches: [], truncated: false, fallback: false })
    const cases: Array<{ label: string; scopes: ContentScopes; opts: ContentSearchOptions }> = [
      // includeGlobs：不在 Rust 里重实现 glob 语法
      { label: 'includeGlobs', scopes: { ...EMPTY_SCOPES, includeGlobs: ['**/*.ts'] }, opts: {} },
      // 变更集过滤
      { label: 'gitFiles', scopes: EMPTY_SCOPES, opts: { gitFiles: new Set(['README.md']) } },
      // 实体路径型排除（排除 chip 解析成了真实目录/文件）
      { label: 'excludeDirs', scopes: { ...EMPTY_SCOPES, excludeDirs: [join(dir, 'excl')] }, opts: {} },
      { label: 'excludeFiles', scopes: { ...EMPTY_SCOPES, excludeFiles: [join(dir, 'README.md')] }, opts: {} },
      // glob 型排除
      { label: 'excludeGlobs', scopes: { ...EMPTY_SCOPES, excludeGlobs: ['*.log'] }, opts: {} },
      // 裸函数（拿不到 wildcard / literalNames）
      { label: 'bare prefExclude', scopes: EMPTY_SCOPES, opts: { prefExclude: () => false } },
      // 通配符型的 prefExclude
      { label: 'wildcard prefExclude', scopes: EMPTY_SCOPES, opts: { prefExclude: compileExcludePatterns(['*.log'], dir) } },
    ]
    for (const item of cases) {
      const baseline = await runJs(dir, 'answer', item.scopes, item.opts)
      forceNative(proxy.file)
      expect(await searchContentPlain(dir, 'answer', item.scopes, item.opts), item.label).toEqual(baseline)
    }
    expect(proxy.mod.calls).toBe(0)
  })

  it('原生返回 fallback=true：整次改用 JS 结果（不是原生那份半成品）', async () => {
    const proxy = cannedAddon({
      matches: [{ path: 'native-only.txt', count: 1, truncated: false, hits: [] }],
      truncated: false,
      fallback: true,
    })
    const dir = makeMainFixture()
    const baseline = await runJs(dir, 'answer', EMPTY_SCOPES)
    forceNative(proxy.file)
    const result = await searchContentPlain(dir, 'answer', EMPTY_SCOPES)
    expect(result).toEqual(baseline)
    expect(result.matches.some(match => match.path === 'native-only.txt')).toBe(false)
    expect(proxy.mod.calls).toBe(1)
  })

  it('原生抛错：这次落回 JS（结果不变）+ 本进程永久停用，不再第二次调用', async () => {
    const proxy = fakeAddon(
      'module.exports = { calls: 0,'
      + " contentWalk: async () => { module.exports.calls += 1; throw new Error('boom') } }",
    )
    const dir = makeMainFixture()
    const baseline = await runJs(dir, 'answer', EMPTY_SCOPES)
    setNativeCandidatesForTest([proxy.file])
    resetNativeForTest()
    process.env[FLAG] = '1'
    expect(await searchContentPlain(dir, 'answer', EMPTY_SCOPES)).toEqual(baseline)
    // 第二次：模块已被 disableNative 停用，连 require 都不会再走。
    expect(await searchContentPlain(dir, 'answer', EMPTY_SCOPES)).toEqual(baseline)
    expect(proxy.mod.calls).toBe(1)
  })

  it('原生返回坏形状：当抛错处理（该次落回 JS，且永久停用）', async () => {
    const proxy = fakeAddon(
      'module.exports = { calls: 0,'
      + " contentWalk: async () => { module.exports.calls += 1; return { matches: 'not-an-array', truncated: false } } }",
    )
    const dir = makeMainFixture()
    const baseline = await runJs(dir, 'answer', EMPTY_SCOPES)
    setNativeCandidatesForTest([proxy.file])
    resetNativeForTest()
    process.env[FLAG] = '1'
    expect(await searchContentPlain(dir, 'answer', EMPTY_SCOPES)).toEqual(baseline)
    expect(await searchContentPlain(dir, 'answer', EMPTY_SCOPES)).toEqual(baseline)
    expect(proxy.mod.calls).toBe(1)
  })

  it('孤立代理项的 query 不进原生（napi 转不了 Rust String）', async () => {
    const proxy = cannedAddon({ matches: [], truncated: false, fallback: false })
    const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-content-surrogate-')))
    writeFileSync(join(dir, 'x.txt'), 'answer\n')
    forceNative(proxy.file)
    // \uD800 是孤立高代理项：JS 侧 indexOf 照常工作（没有命中），原生侧必须跳过。
    expect(await searchContentPlain(dir, '\uD800answer', EMPTY_SCOPES)).toEqual({ matches: [], truncated: false })
    expect(proxy.mod.calls).toBe(0)
  })

  it('DSH_SIDEBAR_NATIVE=0 + 环境变量打开：loader 直接返回 null，结果与 JS 一致', async () => {
    const dir = makeMainFixture()
    const baseline = await runJs(dir, 'answer', EMPTY_SCOPES)
    process.env.DSH_SIDEBAR_NATIVE = '0'
    process.env[FLAG] = '1'
    setNativeCandidatesForTest([ADDON])
    resetNativeForTest()
    expect(await searchContentPlain(dir, 'answer', EMPTY_SCOPES)).toEqual(baseline)
  })
})

// ───────────────────────────── 真实产物：逐字段一致 ─────────────────────────────

describe.skipIf(!HAS_ADDON)('内容搜索原生/JS 逐字段一致（真实产物）', () => {
  /** 主夹具的对照矩阵：默认档 + 三个模式 + 四个预算的组合。 */
  const CASES: Array<{ label: string; query: string; opts: ContentSearchOptions }> = [
    { label: '默认（字面量 + 大小写不敏感）', query: 'answer', opts: {} },
    { label: '大小写敏感', query: 'answer', opts: { caseSensitive: true } },
    { label: '大写查询（不敏感）', query: 'ANSWER', opts: {} },
    { label: '大小写敏感 + 大写查询', query: 'ANSWER', opts: { caseSensitive: true } },
    { label: 'wholeWord', query: 'answer', opts: { wholeWord: true } },
    { label: 'wholeWord + 大小写敏感', query: 'answer', opts: { wholeWord: true, caseSensitive: true } },
    { label: 'maxHitsPerFile=1', query: 'answer', opts: { maxHitsPerFile: 1 } },
    { label: 'maxHitsPerFile=2', query: 'answer', opts: { maxHitsPerFile: 2 } },
    { label: 'maxTotalHits=1', query: 'answer', opts: { maxTotalHits: 1 } },
    { label: 'maxTotalHits=3', query: 'answer', opts: { maxTotalHits: 3 } },
    { label: 'maxMatches=1', query: 'answer', opts: { maxMatches: 1 } },
    { label: 'maxMatches=2', query: 'answer', opts: { maxMatches: 2 } },
    { label: '三个预算同时收紧', query: 'answer', opts: { maxMatches: 2, maxHitsPerFile: 1, maxTotalHits: 2 } },
    { label: '无命中', query: 'zzz_no_such_text', opts: {} },
    { label: '可重叠命中 aa', query: 'aa', opts: { caseSensitive: true } },
    { label: '非 ASCII needle', query: 'ärger', opts: {} },
    { label: '非 ASCII needle + 大小写敏感', query: 'ärger', opts: { caseSensitive: true } },
    { label: 'CJK 内容里的 ASCII 查询', query: 'ANSWER', opts: {} },
  ]

  it('主夹具：整个矩阵逐字段相等，且每次都真的调了一次原生', async () => {
    const dir = makeMainFixture()
    const prefExclude = compileExcludePatterns(['excl'], dir)
    for (const item of CASES) {
      // 逐个用例带上 label：矩阵里哪一档不一致要能一眼看出来
      const { result: nativeResult, proxy } = await runNative(dir, item.query, EMPTY_SCOPES, { ...item.opts, prefExclude })
      const jsResult = await runJs(dir, item.query, EMPTY_SCOPES, { ...item.opts, prefExclude })
      expect(nativeResult, item.label).toEqual(jsResult)
      expect(proxy.calls, item.label).toBe(1)
      const native = nativeResult
      // 夹具自检：默认档必须有命中，否则矩阵是空转
      if (item.label === '默认（字面量 + 大小写不敏感）') expect(native.matches.length).toBeGreaterThan(5)
    }
  })

  it('Rust 真的扫了：用生产实际传的参数重放，fallback 必须是 false', async () => {
    const dir = makeMainFixture()
    const { result, proxy } = await runNative(dir, 'answer', EMPTY_SCOPES)
    expect(proxy.calls).toBe(1)
    const real = require(ADDON) as {
      contentWalk: (root: string, query: string, options: NativeContentWalkOptions) => Promise<{
        matches: unknown[]
        truncated: boolean
        fallback: boolean
      }>
    }
    const [root, query, options] = proxy.args[0] as [string, string, NativeContentWalkOptions]
    const direct = await real.contentWalk(root, query, options)
    expect(direct.fallback).toBe(false)
    expect(direct.truncated).toBe(result.truncated)
    expect(direct.matches).toEqual(result.matches)
  })

  it('结果排序是 UTF-16 码元序（😀 在 Ａ 之前，UTF-8 字节序会反过来）', async () => {
    const dir = makeMainFixture()
    const native = await expectParity(dir, 'answer')
    const paths = native.matches.map(match => match.path)
    expect(paths).toContain('😀.txt')
    expect(paths).toContain('Ａ.txt')
    expect(paths.indexOf('😀.txt')).toBeLessThan(paths.indexOf('Ａ.txt'))
    // 反证：JS 默认排序口径下这两个的顺序就是上面那样（UTF-8 字节序会把它们翻面）
    expect(['😀.txt', 'Ａ.txt'].sort()).toEqual(['😀.txt', 'Ａ.txt'])
  })

  it('命中在第 1 行 / 最后 1 行时上下文更短，两处命中共享窗口', async () => {
    const dir = makeMainFixture()
    const native = await expectParity(dir, 'answer', EMPTY_SCOPES, { caseSensitive: true })
    const lines = native.matches.find(match => match.path === 'src/lines.ts')
    expect(lines?.hits).toEqual([
      { line: 1, column: 0, length: 6, text: 'answer one', before: [], after: ['p2', 'p3'] },
      { line: 6, column: 0, length: 6, text: 'answer two', before: ['p4', 'p5'], after: [] },
    ])
    const end = native.matches.find(match => match.path === 'no-final-newline.txt')
    expect(end?.hits[0]).toMatchObject({ line: 1, before: [], after: [] })
  })

  it('排除名单里的目录整体跳过（prefExclude 字面名字）', async () => {
    const dir = makeMainFixture()
    const prefExclude = compileExcludePatterns(['excl'], dir)
    const native = await expectParity(dir, 'answer', EMPTY_SCOPES, { prefExclude })
    expect(native.matches.some(match => match.path.startsWith('excl/'))).toBe(false)
  })

  it('跳过名（node_modules / .git / dist）不匹配也不下钻，隐藏目录照搜', async () => {
    const dir = makeMainFixture()
    const native = await expectParity(dir, 'answer')
    const paths = native.matches.map(match => match.path)
    expect(paths.some(path => path.startsWith('node_modules/'))).toBe(false)
    expect(paths.some(path => path.startsWith('.git/'))).toBe(false)
    expect(paths.some(path => path.startsWith('dist/'))).toBe(false)
    expect(paths).toContain('hidden/.secret.txt')
  })

  it('符号链接：指向目录的不下钻，指向文件的照扫（内容来自目标）', async () => {
    if (!canSymlink) return
    const dir = makeMainFixture()
    const native = await expectParity(dir, 'answer')
    const paths = native.matches.map(match => match.path)
    expect(paths).not.toContain('src-link')
    expect(paths.some(path => path.startsWith('src-link/'))).toBe(false)
    expect(paths).toContain('readme-link.md')
  })

  it('include 的实体目录 / 实体文件作用域逐字段一致', async () => {
    const dir = makeMainFixture()
    const prefExclude = compileExcludePatterns(['excl'], dir)
    const dirScopes = await classifyEntries(dir, ['src'])
    const dirNative = await expectParity(dir, 'answer', dirScopes, { prefExclude })
    expect(dirNative.matches.every(match => match.path.startsWith('src/'))).toBe(true)
    const fileScopes = await classifyEntries(dir, ['README.md'])
    const fileNative = await expectParity(dir, 'answer', fileScopes, { prefExclude })
    expect(fileNative.matches.map(match => match.path)).toEqual(['README.md'])
    // 两个作用域一起：先扫作用域文件，再走作用域目录
    const both = await classifyEntries(dir, ['README.md', 'src'])
    await expectParity(dir, 'answer', both, { prefExclude })
  })
})

// ───────────────────────────── 预算与内容边界 ─────────────────────────────

describe.skipIf(!HAS_ADDON)('内容搜索原生的预算与内容边界', () => {
  it('maxVisited 的截断点逐点一致（文件被 walk 与 scanFile 各数一次）', async () => {
    const dir = makeVisitFixture()
    // 结构（getdents 原序）：zz-sub(1) → 子层 m/a/b/z 各 2 次 + zz-sub 本身 1 次
    // 合计 1 + 8 = 9 次访问；1..10 覆盖全部截断点。
    for (let maxVisited = 1; maxVisited <= 10; maxVisited += 1) {
      await expectParity(dir, 'answer', EMPTY_SCOPES, { maxVisited })
    }
  })

  it('512 KiB 上限：刚好 512 KiB 会读会命中，超 1 字节整文件跳过', async () => {
    const dir = makeLimitsFixture()
    const native = await expectParity(dir, 'answer', EMPTY_SCOPES, { maxVisited: 1_000_000 })
    const paths = native.matches.map(match => match.path)
    expect(paths).toContain('exact.txt')
    expect(paths).not.toContain('big.txt')
    const exact = native.matches.find(match => match.path === 'exact.txt')
    expect(exact?.hits[0]).toMatchObject({ line: 1, column: 512 * 1024 - 6, length: 6 })
  })

  it('8 KiB 内的 NUL 当二进制跳过；NUL 在 8 KiB 之后照常解码', async () => {
    const dir = makeLimitsFixture()
    const native = await expectParity(dir, 'answer', EMPTY_SCOPES, { maxVisited: 1_000_000 })
    const paths = native.matches.map(match => match.path)
    expect(paths).not.toContain('bin.dat')
    expect(paths).not.toContain('utf16le-bom.txt')
    expect(paths).toContain('late-nul.txt')
    // utf16le-cjk.txt 里没有 ASCII 查询 → 不进结果；它没被当二进制只是因为前 8 KiB
    // 没有 NUL 字节（这一条由「结果集与 JS 完全一致」间接钉住）。
  })

  it('GBK / UTF-16LE 的有损 UTF-8 解码与 JS 完全一致（含替换字符数决定的列号）', async () => {
    const dir = makeLimitsFixture()
    const native = await expectParity(dir, 'answer', EMPTY_SCOPES, { maxVisited: 1_000_000 })
    const gbk = native.matches.find(match => match.path === 'gbk.txt')
    // GBK「中文」4 字节全部非法 → 4 个 U+FFFD + 1 个空格，ASCII 查询落在第 5 列（0 基）
    expect(gbk?.hits[0]).toMatchObject({ line: 1, column: 5, length: 6 })
    expect(gbk?.hits[0]?.text).toBe(`${'\uFFFD'.repeat(4)} answer here`)
  })

  it('大小写不敏感的折叠守卫：非 ASCII 大写字母出现时整次退 JS（parity 不变）', async () => {
    const dir = makeFoldRiskFixture()
    // 大小写不敏感：'Ä'/'Σ' 会触发 Rust 折叠 → 整次退 JS，但结果必须逐字段一致。
    const native = await expectParity(dir, 'ärger')
    expect(native.matches.map(match => match.path)).toEqual(['de.txt'])
    // 大小写敏感不做折叠 → 原生可用；用生产实参重放确认 fallback=false。
    const { proxy } = await runNative(dir, 'ÄRGER', EMPTY_SCOPES, { caseSensitive: true })
    expect(proxy.calls).toBe(1)
    const real = require(ADDON) as {
      contentWalk: (root: string, query: string, options: NativeContentWalkOptions) => Promise<{ fallback: boolean }>
    }
    const [root, query, options] = proxy.args[0] as [string, string, NativeContentWalkOptions]
    expect((await real.contentWalk(root, query, options)).fallback).toBe(false)
    await expectParity(dir, 'ÄRGER', EMPTY_SCOPES, { caseSensitive: true })
  })

  it('计数与「预算达到就截断」：count 是真实总数，file.truncated 标记 payload 被切', async () => {
    const dir = makeMainFixture()
    const prefExclude = compileExcludePatterns(['excl'], dir)
    const native = await expectParity(dir, 'answer', EMPTY_SCOPES, { maxHitsPerFile: 1, prefExclude })
    const multi = native.matches.find(match => match.path === 'src/multi.ts')
    expect(multi).toMatchObject({ count: 2, truncated: true })
    expect(multi?.hits).toHaveLength(1)
    const overlap = await expectParity(dir, 'aa', EMPTY_SCOPES, { caseSensitive: true, prefExclude })
    expect(overlap.matches.find(match => match.path === 'overlap.txt')).toMatchObject({ count: 3 })
  })
})
