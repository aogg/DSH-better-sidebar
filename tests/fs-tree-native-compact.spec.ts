/**
 * fs-tree 原生批量 compact 探测的一致性守护（P1）。
 *
 * `probeCompactRows`（`src/fs-tree.ts`）有两条路径、一个答案：宽层（目录行
 * ≥ `NATIVE_COMPACT_MIN_DIRS`）走一次原生批量调用（Rust `compact_probe`），
 * 其余情况 / 原生不可用 / 原生抛错，都原样走既有的 JS 逐行 `hasSingletonChild`。
 * 本文件钉死三件事：
 *
 * 1. **逐行等价**：同一个夹具层，原生与 JS 给出的每行 `compact` 完全相同，
 *    覆盖空目录、唯一文件、唯一目录、两个子项、唯一子项是符号链接、唯一子项
 *    是隐藏项、唯一子项被排除名单命中、隐藏项 + 正常子项、不可读目录；
 * 2. **阈值**：目录行 < 64 时原生一次都不被调用（假模块计数），≥ 64 时正好
 *    一次（同一条夹具把阈值这个唯一变量夹住）；
 * 3. **降级**：原生抛错 → `disableNative()` 停用 + 本层结果与 JS 一致，且之后
 *    不再摸原生。
 *
 * 真实产物用 `lib/native/<triple>/sidebar-native.node`（构建后才有）；没有产物
 * 的机器上相关块自动 skip —— CI 没有 Rust，不能因此失败。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileExcludePatterns, type ExcludeMatcher } from '../src/exclude-patterns.ts'
import { invalidateDirectoryCache, listDirectory } from '../src/fs-tree.ts'
import { nativeCompactProbe, platformTriple, resetNativeForTest, setNativeCandidatesForTest } from '../src/native/index.ts'

const require = createRequire(import.meta.url)

/** 真实产物的落点（与 `rust/scripts/copy-into-lib.mjs`、loader 用同一个三元组）。 */
const ADDON = fileURLToPath(new URL(`../lib/native/${platformTriple()}/sidebar-native.node`, import.meta.url))
const HAS_ADDON = existsSync(ADDON)
/** 一个确定不存在的候选：模拟「没跑过 build:native」的机器。 */
const ABSENT = join(tmpdir(), 'dsh-sidebar-native-absent', 'sidebar-native.node')

/** 建过的夹具目录 / 假模块目录，afterEach 统一清掉。 */
const scratch: string[] = []
/** 权限被改成 000 的目录：清理前要先改回来（非 root 下 000 的层删不掉）。 */
const locked: string[] = []

function track(path: string): string {
  scratch.push(path)
  return path
}

/** 写一个假的原生模块（真实 CJS 文件，走真实 loader 的 require 路径返回它）。 */
function fakeAddon(source: string): { file: string; mod: Record<string, unknown> } {
  const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-compact-fake-')))
  const file = join(dir, 'sidebar-native.node.cjs')
  writeFileSync(file, source)
  return { file, mod: require(file) as Record<string, unknown> }
}

/** 强制走真实原生产物；拿不到就直说（那是构建问题，不该被静默当成 JS）。 */
function useNative(): void {
  setNativeCandidatesForTest([ADDON])
  resetNativeForTest()
  if (nativeCompactProbe() === null) throw new Error(`原生 compactProbe 不可用：${ADDON}`)
}

/** 强制走 JS：候选指向不存在的文件（loader 返回 null，且结果被缓存）。 */
function useJs(): void {
  setNativeCandidatesForTest([ABSENT])
  resetNativeForTest()
}

/** 一台机器上能不能建符号链接（Windows 无特权时不能）：不能就跳过链接夹具。 */
const canSymlink = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-compact-probe-'))
  try {
    symlinkSync('target', join(dir, 'link'))
    return true
  } catch {
    return false
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})()

/** 每行只留比较需要的字段：`compact` 是这一轮唯一允许变化的字段。 */
interface CompactRow {
  name: string
  isDir: boolean
  isSymlink: boolean
  compact: boolean | undefined
}

/** 列一层并拍平成可比对的行（每次都清 TTL 缓存，否则第二次会直接吃缓存）。 */
async function rowsOf(dir: string, exclude?: ExcludeMatcher): Promise<CompactRow[]> {
  invalidateDirectoryCache()
  const level = await listDirectory(dir, 1000, exclude)
  return level.entries.map(({ name, isDir, isSymlink, compact }) => ({ name, isDir, isSymlink, compact }))
}

/**
 * 宽层夹具（目录行 65 ≥ 阈值 64，否则原生分支根本不启动）：把方案 §9.1 /
 * P1 验收点名的每一种 compact 形态各摆一个目录，再用 56 个「唯一子项」填充层
 * 把宽度顶过阈值。
 */
function makeWideFixture(): string {
  const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-compact-wide-')))
  // 空目录：没有有效子项 → 不折叠
  mkdirSync(join(dir, 'empty-dir'))
  // 唯一子项是文件：折叠（链末端）
  mkdirSync(join(dir, 'sole-file'))
  writeFileSync(join(dir, 'sole-file', 'only.txt'), 'x')
  // 唯一子项是目录：折叠
  mkdirSync(join(dir, 'sole-dir', 'child'), { recursive: true })
  // 两个子项：不折叠
  mkdirSync(join(dir, 'two-children'))
  writeFileSync(join(dir, 'two-children', 'a.txt'), 'x')
  writeFileSync(join(dir, 'two-children', 'b.txt'), 'x')
  // 唯一子项是符号链接：永远不折叠（自指链接会折不停）
  writeFileSync(join(dir, 'target.txt'), 'x')
  mkdirSync(join(dir, 'sole-link'))
  if (canSymlink) symlinkSync(join(dir, 'target.txt'), join(dir, 'sole-link', 'link'))
  // 唯一子项是隐藏项：不折叠（隐藏项不算有效子项）
  mkdirSync(join(dir, 'hidden-only'))
  writeFileSync(join(dir, 'hidden-only', '.gitkeep'), '')
  // 唯一子项被用户排除名单命中：不折叠
  mkdirSync(join(dir, 'excluded-only'))
  writeFileSync(join(dir, 'excluded-only', 'Thumbs.db'), '')
  // 隐藏项 + 一个正常子项：折叠（隐藏项被跳过，剩下正好一个）
  mkdirSync(join(dir, 'hidden-plus'))
  writeFileSync(join(dir, 'hidden-plus', '.hidden'), 'x')
  mkdirSync(join(dir, 'hidden-plus', 'real'))
  // 不可读目录（root 会忽略 000：那种环境下两侧会读到同一份内容，仍须逐行相等）
  mkdirSync(join(dir, 'locked'))
  writeFileSync(join(dir, 'locked', 'inside.txt'), 'x')
  chmodSync(join(dir, 'locked'), 0o000)
  locked.push(join(dir, 'locked'))
  // 填充：56 个 singleton 目录，把目录行数顶到 65
  for (let index = 0; index < 56; index += 1) {
    mkdirSync(join(dir, `filler-${String(index).padStart(2, '0')}`, 'child'), { recursive: true })
  }
  return dir
}

/** 窄层夹具：目录行远小于阈值（原生不该被碰）。 */
function makeNarrowFixture(): string {
  const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-compact-narrow-')))
  for (let index = 0; index < 8; index += 1) {
    mkdirSync(join(dir, `single-${index}`, 'child'), { recursive: true })
  }
  mkdirSync(join(dir, 'pair'))
  writeFileSync(join(dir, 'pair', 'a.txt'), 'x')
  writeFileSync(join(dir, 'pair', 'b.txt'), 'x')
  return dir
}

afterEach(() => {
  setNativeCandidatesForTest(undefined)
  resetNativeForTest()
  delete process.env.DSH_SIDEBAR_NATIVE
  while (locked.length > 0) {
    const path = locked.pop()
    if (path !== undefined && existsSync(path)) chmodSync(path, 0o755)
  }
  while (scratch.length > 0) {
    const dir = scratch.pop()
    if (dir === undefined) continue
    rmSync(dir, { recursive: true, force: true })
  }
})

/** 这一层要装的排除名单：`Thumbs.db` 是纯字面名字，原生可复现。 */
function excludeOf(dir: string): NonNullable<ReturnType<typeof compileExcludePatterns>> {
  const exclude = compileExcludePatterns(['Thumbs.db'], dir)
  if (exclude === undefined) throw new Error('排除名单编译失败（夹具改了？）')
  return exclude
}

describe.skipIf(!HAS_ADDON)('fs-tree 原生 compact 与 JS 逐行一致（真实产物）', () => {
  it('宽层：每一行的 compact 完全相同，且全部语义夹具都按同一套规则落定', async () => {
    const dir = makeWideFixture()
    const exclude = excludeOf(dir)
    // 字面名字排除名单才走原生（通配符/路径型会整体退回 JS）。
    expect(exclude.wildcard).toBe(false)
    expect(exclude.literalNames).toEqual(['Thumbs.db'])

    useNative()
    const native = await rowsOf(dir, exclude)
    useJs()
    const js = await rowsOf(dir, exclude)
    // 1) 逐行逐字段相等（compact 是重点，isDir/isSymlink 顺带钉住）。
    expect(native).toEqual(js)

    // 2) 断言这条路径真的被触发：目录行必须过阈值。
    const dirCount = native.filter(row => row.isDir).length
    expect(dirCount).toBeGreaterThanOrEqual(64)

    // 3) 把每条语义写死（避免「两侧一起错」也算通过）。
    const compactOf = (name: string): boolean | undefined => native.find(row => row.name === name)?.compact
    expect(compactOf('empty-dir')).toBeUndefined()
    expect(compactOf('sole-file')).toBe(true)
    expect(compactOf('sole-dir')).toBe(true)
    expect(compactOf('two-children')).toBeUndefined()
    expect(compactOf('hidden-only')).toBeUndefined()
    expect(compactOf('excluded-only')).toBeUndefined()
    expect(compactOf('hidden-plus')).toBe(true)
    expect(compactOf('filler-00')).toBe(true)
    if (canSymlink) expect(compactOf('sole-link')).toBeUndefined()
  })
})

describe('原生降级的接线（假模块，不需要 Rust 产物）', () => {
  it('目录行 < 64：原生一次都不被调用；同一假模块在宽层上恰好调用一次', async () => {
    // 假模块把每条路径都判成 compact=true：只要被调用，结果就会和 JS 明显不同。
    const { file, mod } = fakeAddon(
      'module.exports = { calls: 0, compactProbe: async (paths) => { module.exports.calls += 1;'
      + ' return paths.map(() => true) } }',
    )
    const narrow = makeNarrowFixture()
    useJs()
    const expected = await rowsOf(narrow)
    // 先证明假模块本身是「能用」的：候选换过去后 loader 认为 compactProbe 可用。
    setNativeCandidatesForTest([file])
    resetNativeForTest()
    expect(nativeCompactProbe()).not.toBeNull()

    // 窄层：9 个目录行 < 64 → 走 JS，原生 0 次调用，结果与 JS 基线一致。
    const narrowResult = await rowsOf(narrow)
    expect(mod.calls).toBe(0)
    expect(narrowResult).toEqual(expected)
    expect(narrowResult.filter(row => row.isDir && row.compact === true)).toHaveLength(8)

    // 正对照：同一个假模块 + 宽层 → 恰好一次调用（阈值是唯一的变量）。
    const wide = makeWideFixture()
    await rowsOf(wide)
    expect(mod.calls).toBe(1)
  })

  it('排除名单带通配符：整层退回 JS，原生一次都不被调用', async () => {
    const { file, mod } = fakeAddon(
      'module.exports = { calls: 0, compactProbe: async (paths) => { module.exports.calls += 1;'
      + ' return paths.map(() => true) } }',
    )
    const wide = makeWideFixture()
    const exclude = compileExcludePatterns(['*.log'], wide)
    expect(exclude?.wildcard).toBe(true)
    setNativeCandidatesForTest([file])
    resetNativeForTest()
    await rowsOf(wide, exclude)
    expect(mod.calls).toBe(0)
  })

  it('原生抛错：停用 + 本层落回 JS 且结果不变，之后不再摸原生', async () => {
    const { file, mod } = fakeAddon(
      "module.exports = { calls: 0, compactProbe: async () => { module.exports.calls += 1; throw new Error('boom') } }",
    )
    const wide = makeWideFixture()
    const exclude = excludeOf(wide)
    useJs()
    const expected = await rowsOf(wide, exclude)

    setNativeCandidatesForTest([file])
    resetNativeForTest()
    // 第一次：撞错 → disableNative → 同一次调用里落回 JS，结果与基线一致。
    expect(await rowsOf(wide, exclude)).toEqual(expected)
    expect(mod.calls).toBe(1)
    expect(nativeCompactProbe()).toBeNull()
    // 第二次：已停用，不再调用原生，结果照旧。
    expect(await rowsOf(wide, exclude)).toEqual(expected)
    expect(mod.calls).toBe(1)
  })
})

describe.skipIf(!HAS_ADDON)('原生 compact 的读失败语义（真实产物）', () => {
  it('读不了的路径：单条探测返回 false，绝不抛（整个批次照常完成）', async () => {
    const dir = track(mkdtempSync(join(tmpdir(), 'dsh-sidebar-native-compact-missing-')))
    const probe = nativeCompactProbe()
    if (probe === null) throw new Error(`原生 compactProbe 不可用：${ADDON}`)
    await expect(probe([join(dir, 'does-not-exist'), dir], [], 2)).resolves.toEqual([false, false])
  })

  // root（本机 uid=0）持有 CAP_DAC_OVERRIDE，000 权限的目录照样能读，拿不到
  // EACCES；这条用例只在非 root 下有意义（CI 的普通用户、开发者本机）。
  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    '权限不可读目录：两侧都是 false（非 root 环境）',
    async () => {
      const wide = makeWideFixture()
      useNative()
      const nativeRows = await rowsOf(wide)
      useJs()
      const jsRows = await rowsOf(wide)
      expect(nativeRows).toEqual(jsRows)
      expect(nativeRows.find(row => row.name === 'locked')?.compact).toBeUndefined()
    },
  )
})
