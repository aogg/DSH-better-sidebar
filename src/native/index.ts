/**
 * host 侧**唯一的**原生入口：napi-rs 产物 `sidebar-native.node`
 * （源码在 `rust/crates/sidebar-native/`）。
 *
 * 设计原则只有一条：**降级逻辑只在这一个文件里**。调用方拿到 `null` 就原样走
 * 现有 JS 实现，自己不许再补 try/catch；任何一条失败路径都只能在这里收口：
 *
 * - 平台三元组对不上 / `.node` 不存在（最常见：CI、没跑过 `build:native` 的机器）
 * - dlopen 失败（ABI 不匹配、glibc 太老、产物被杀软改坏）
 * - `DSH_SIDEBAR_NATIVE=0`（线上应急开关，不必回滚包）
 * - 原生调用抛错（Rust panic / 参数越界）→ `disableNative()` 本进程永久停用
 *
 * 一条纪律：**`src/client/` 下的任何文件都不许 import 这个模块**。客户端
 * bundle 禁 Node builtin（`tsdown.config.ts` 的纯度门会直接 throw），而 `.node`
 * 在浏览器里物理上加载不了。（注意别和客户端自己的 `src/client/native/index.ts`
 * 搞混：那个是浏览器侧的 tab/原生壳注册，跟这里没有关系。）
 *
 * 为什么用 `createRequire` 而不是 `import()`：`lib/index.js` 被 tsdown 打成一个
 * ESM 文件，运行时用变量拼出来的绝对路径 `require` 进去，打包器不会把 `.node`
 * 当模块去内联；动态 `import()` 则会留下一个宿主解析不了的依赖。
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { debugLog } from '../search-debug.ts'

/** 整树 walk 的返回值，与 `rust/crates/sidebar-native/src/lib.rs` 的
 *  `NameWalkResult` 一一对应。 */
export interface NativeNameWalk {
  /** root 相对、'/' 分隔、已按 UTF-16 码元序排序（与 JS `Array.sort()` 同口径）。
   *  **遍历顺序是 getdents 原序**（与 `fs.opendir` 相同，决定预算截断点），最终
   *  顺序由出口排序负责 —— 见 walk.rs 文件头第 8、9 条。 */
  matches: string[]
  /** `matches` 里属于目录（含指向目录的符号链接）的那部分。 */
  dirs: string[]
  truncated: boolean
  /** **true = 原生拒绝为这次 walk 负责**：`matches` / `dirs` 一定是空的，调用方
   *  必须原样改跑 JS walk。当前唯一来源是小写折叠表守卫（含非 ASCII 大写名字，
   *  见 walk.rs 文件头第 11 条）。旧产物没有这个字段，按 `false` 处理。 */
  fallbackRequired?: boolean
  /** 退让原因，只用于日志/诊断（不参与分支）。 */
  fallbackReason?: string | null
}

/** 内容搜索兜底遍历的返回值，与 `rust/crates/sidebar-native/src/lib.rs` 的
 *  `ContentWalkResult` 一一对应。 */
export interface NativeContentWalkFile {
  /** root 相对、'/' 分隔的路径。 */
  path: string
  /** 该文件**真实**命中总数（不受 per-file 预算影响）。 */
  count: number
  /** `count > hits.length`：该文件的 payload 被预算切过。 */
  truncated: boolean
  hits: NativeContentWalkHit[]
}

/** 一条 wire 命中（对齐 `ContentLineHit`）。`column` / `length` 是 **UTF-16
 *  码元下标**（与 JS 字符串下标同币种），不是字节偏移。 */
export interface NativeContentWalkHit {
  /** 1 基行号。 */
  line: number
  /** 0 基列号。 */
  column: number
  length: number
  /** 原始行文本（未折叠）。 */
  text: string
  before: string[]
  after: string[]
}

/** 内容搜索 walk 的返回值。 */
export interface NativeContentWalk {
  /** 已按 **UTF-16 码元序**排序（与 JS `Array.sort()` 同口径）。 */
  matches: NativeContentWalkFile[]
  /** 是否被预算提前截断（`maxVisited` / `maxMatches` / `maxTotalHits` 任一）。 */
  truncated: boolean
  /** **true = 原生无法精确复刻这次搜索**（非法 UTF-8 文件名 / 读文件失败 /
   *  作用域相对路径算不出 / 大小写折叠表风险）：调用方必须**整次**改跑 JS 实现。
   *  见 `rust/crates/sidebar-native/src/content.rs` 文件头第 9、12 条。 */
  fallback: boolean
}

/** `contentWalk` 的参数对象（对齐 Rust 的 `ContentWalkOptions`）。 */
export interface NativeContentWalkOptions {
  maxVisited: number
  maxMatches: number
  maxHitsPerFile: number
  maxTotalHits: number
  caseSensitive: boolean
  wholeWord: boolean
  /** 能表达成**纯字面名字**的排除名单（有通配符/路径型时调用方整次退 JS）。 */
  excludeNames: readonly string[]
  /** **JS 侧算好的** `needle.toLowerCase()`：免得两边的小写映射表分叉。 */
  foldedQuery: string
  /** include 命中的实体目录/文件（绝对路径，且都在 root 之内）。 */
  scopes: { dirs: readonly string[]; files: readonly string[] }
}

/** 原生模块的导出面。 **加方法必须先加 Rust 导出**（lib.rs 是唯一事实来源）。 */
export interface NativeSidebar {
  /**
   * 整树文件名 walk，`Promise` 形态（Rust 侧 AsyncTask，不占事件循环）。
   *
   * `excludeNames` 只接受**纯字面名字**（无 `*` / `?` / 路径锚定）：这个判断在
   * 调用方（`src/fs-search.ts` 的 `literalExcludeNames`）做，Rust 不猜语法。
   */
  nameWalk(
    root: string,
    query: string,
    maxVisited: number,
    maxMatches: number,
    excludeNames: readonly string[],
  ): Promise<NativeNameWalk>
  /**
   * 宽目录层的批量 compact 探测（Rust `compact_probe`，AsyncTask）：
   * `paths` 是一次列举里所有 `isDir && !broken` 的行，返回与入参**下标严格
   * 对应**的布尔数组（`true` = 该目录恰好一个有效子项，见 `src/fs-tree.ts` 的
   * `hasSingletonChild`）。`threads` 由调用方给（Rust 侧再 clamp 到 8）。
   */
  compactProbe(
    paths: readonly string[],
    excludeNames: readonly string[],
    threads: number,
  ): Promise<boolean[]>
  /**
   * 整树**内容**搜索的兜底遍历（Rust `content_walk`，AsyncTask）：
   * `src/fs-content-search.ts` 的 `searchContentPlain` 的等价加速实现。
   *
   * 只接受「字面量查询 + 无 includeGlobs + 无 gitFiles + 排除集合是纯字面名字」
   * 这一种形态（判断全在调用方 `searchContentNative` 做，Rust 不猜语法）。
   * 返回值里的 `fallback === true` 表示原生无法精确复刻这次搜索，调用方**整次**
   * 改跑 JS —— 不是「这一条不准」，而是「这次别用原生」。
   *
   * 注意：这是三件里风险最高的一件，生产默认关闭（`DSH_SIDEBAR_NATIVE_CONTENT=1`
   * 才启用，见调用点注释）。
   */
  contentWalk(
    root: string,
    query: string,
    options: NativeContentWalkOptions,
  ): Promise<NativeContentWalk>
}

/**
 * 已 require 到的模块（本进程只解析一次）；`undefined` = 还没试过，
 * `null` = 试过且整个不可用（不重试）。
 *
 * 类型是 `Partial`：一个只导出了其中一个能力的旧产物（例如 P0 那版 `.node`）
 * 也是合法输入 —— 缺哪个能力只让**那一个**调用点降级，不能连累另一个。
 */
let loaded: Partial<NativeSidebar> | null | undefined

/**
 * 每个能力**各自**的可用性缓存：`undefined` = 还没问过；`null` = 已验证不可用；
 * 函数 = 可用。拆分理由见 {@link disableNative} 上方与 {@link nativeNameWalk}。
 */
let cachedNameWalk: NativeSidebar['nameWalk'] | null | undefined
let cachedCompactProbe: NativeSidebar['compactProbe'] | null | undefined
let cachedContentWalk: NativeSidebar['contentWalk'] | null | undefined

/** 单测注入的候选路径（`undefined` = 用默认候选表）。见 `setNativeCandidatesForTest`。 */
let candidateOverride: string[] | undefined

/**
 * 平台三元组：`platform-arch-libc`。
 *
 * **必须与 `rust/scripts/triple.mjs` 逐字一致**：构建脚本按它建目录，loader 按它
 * 找文件，对不上就是「静默降级、只是变慢」这种最难发现的现象。
 */
export function platformTriple(platform: string = process.platform, arch: string = process.arch): string {
  const libc = platform === 'linux' && isMusl() ? 'musl' : platform === 'linux' ? 'gnu' : platform === 'win32' ? 'msvc' : ''
  return libc === '' ? `${platform}-${arch}` : `${platform}-${arch}-${libc}`
}

/** musl 判定：glibc 运行时版本缺席即 musl（探不到 report 的老 Node 保守当 gnu）。 */
function isMusl(): boolean {
  const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined
  return report?.header !== undefined && report.header.glibcVersionRuntime === undefined
}

/**
 * 候选路径，按先后顺序尝试。
 *
 * 1. 构建产物：`lib/index.js` 旁边的 `lib/native/<triple>/`（`copy-into-lib.mjs` 的落点）；
 * 2. 源码直跑（单测/基准直接 import `src/*.ts`）：从 `src/native/` 回到仓库根的
 *    `lib/native/<triple>/`。打包后这一条会指向仓库外，`require` 失败后静默跳过。
 */
function candidates(triple: string): string[] {
  if (candidateOverride !== undefined) return candidateOverride
  return [
    fileURLToPath(new URL(`./native/${triple}/sidebar-native.node`, import.meta.url)),
    fileURLToPath(new URL(`../../lib/native/${triple}/sidebar-native.node`, import.meta.url)),
  ]
}

/**
 * 加载模块本身（只跑一次，结果缓存在 {@link loaded}）。
 * @returns 至少导出了一个原生能力的模块，或 `null`。
 */
function loadModule(): Partial<NativeSidebar> | null {
  // 明确的一键关停：线上出问题时改环境变量即可，不必回滚包。
  if (process.env.DSH_SIDEBAR_NATIVE === '0') {
    debugLog('[dsh-sidebar] native=off（DSH_SIDEBAR_NATIVE=0，显式关闭）')
    return null
  }
  const triple = platformTriple()
  const require = createRequire(import.meta.url)
  for (const spec of candidates(triple)) {
    try {
      const module = require(spec) as Partial<NativeSidebar>
      // 我们随包发布的那一版应当**三个能力都在**：这是对产物的可用性校验。
      // 但校验结果按能力分别记（见 cachedNameWalk / cachedCompactProbe /
      // cachedContentWalk）：一个只有 nameWalk 的旧产物不该让另外两条路径一起
      // 失效 —— 那不是「原生坏了」，只是「这个产物少了一个能力」，各降各的。
      const hasNameWalk = typeof module.nameWalk === 'function'
      const hasCompactProbe = typeof module.compactProbe === 'function'
      const hasContentWalk = typeof module.contentWalk === 'function'
      if (hasNameWalk || hasCompactProbe || hasContentWalk) {
        debugLog(`[dsh-sidebar] native=on triple=${triple} path=${spec} nameWalk=${hasNameWalk ? 'on' : 'off'} compactProbe=${hasCompactProbe ? 'on' : 'off'} contentWalk=${hasContentWalk ? 'on' : 'off'}`)
        return module
      }
      debugLog(`[dsh-sidebar] native 候选缺 nameWalk / compactProbe / contentWalk path=${spec}（跳过）`)
    } catch (error) {
      // 这一条不存在或 dlopen 失败：记录原因后试下一条。
      // 这里必须吞掉异常 —— loader 的契约就是「拿不到返回 null」，把 dlopen 的
      // 错误抛给每一次按键的搜索路径才是真正的 bug；所以有一行 debug 日志留痕。
      debugLog(`[dsh-sidebar] native 候选加载失败 path=${spec} error=${String(error)}`)
    }
  }
  debugLog(`[dsh-sidebar] native=off triple=${triple}（走 JS 实现）`)
  return null
}

/** 取（并缓存）已加载的模块。 */
function moduleOf(): Partial<NativeSidebar> | null {
  if (loaded === undefined) loaded = loadModule()
  return loaded
}

/**
 * 取 `nameWalk` 能力；不可用返回 `null`（调用方原样走 JS）。
 *
 * 为什么按能力分别缓存：`.node` 只 dlopen 一次，但「导出面缺哪个函数」是逐能力
 * 的事实。分能力缓存让「缺 compactProbe」只让 compact 那条路径降级，nameWalk
 * 照常可用 —— 用整模块粒度会让一个旧产物把两条路径一起拖回 JS。
 */
export function nativeNameWalk(): NativeSidebar['nameWalk'] | null {
  if (cachedNameWalk !== undefined) return cachedNameWalk
  const module = moduleOf()
  const found = module !== null && typeof module.nameWalk === 'function' ? module.nameWalk : null
  if (found === null && module !== null) debugLog('[dsh-sidebar] native 缺能力 nameWalk（仅该项走 JS）')
  cachedNameWalk = found
  return found
}

/** 取 `compactProbe` 能力；不可用返回 `null`（调用方原样走 JS 的逐行探测）。 */
export function nativeCompactProbe(): NativeSidebar['compactProbe'] | null {
  if (cachedCompactProbe !== undefined) return cachedCompactProbe
  const module = moduleOf()
  const found = module !== null && typeof module.compactProbe === 'function' ? module.compactProbe : null
  if (found === null && module !== null) debugLog('[dsh-sidebar] native 缺能力 compactProbe（仅该项走 JS）')
  cachedCompactProbe = found
  return found
}

/**
 * 取 `contentWalk` 能力；不可用返回 `null`（调用方原样走 JS 的内容搜索 walk）。
 *
 * 缺这个能力通常意味着两件事之一：产物是 P0/P1 那一版（没导出 contentWalk），
 * 或者本机根本没构建过原生模块 —— 两种都只让内容搜索那条路径降级。
 */
export function nativeContentWalk(): NativeSidebar['contentWalk'] | null {
  if (cachedContentWalk !== undefined) return cachedContentWalk
  const module = moduleOf()
  const found = module !== null && typeof module.contentWalk === 'function' ? module.contentWalk : null
  if (found === null && module !== null) debugLog('[dsh-sidebar] native 缺能力 contentWalk（仅该项走 JS）')
  cachedContentWalk = found
  return found
}

/** P0+P1 的两个能力（`nativeSidebar()` 的返回类型）。 */
export type NativeSidebarCore = Pick<NativeSidebar, 'nameWalk' | 'compactProbe'>

/**
 * 完整可用的原生模块核心能力：**nameWalk 与 compactProbe 都在**才返回，否则 `null`。
 *
 * 生产调用点用 {@link nativeNameWalk} / {@link nativeCompactProbe} /
 * {@link nativeContentWalk} 拿单个能力（那个粒度不会因为另一个能力缺失而失效）；
 * 这个函数保留给「要整个模块」的单测与诊断场景（P0/P1 的四个 spec 在用）。
 */
export function nativeSidebar(): NativeSidebarCore | null {
  const nameWalk = nativeNameWalk()
  const compactProbe = nativeCompactProbe()
  if (nameWalk === null || compactProbe === null) return null
  return { nameWalk, compactProbe }
}

/**
 * 永久停用原生模块（本进程内不再重试）：任何一次原生调用抛错时由调用点调用。
 * 该次请求由调用方原样落回 JS 实现；后续请求连 `require` 都不会再走。
 *
 * 停用是**整个模块**粒度，不是逐能力：一次抛错说明这个产物在这台机器上不可
 * 信（ABI、内存、参数…），逐能力重试只会把同一个错按能力数量再撞一遍。这也
 * 保证了「一个坏产物只付一次慢查询」。
 */
export function disableNative(reason: string): void {
  // 已经全停了就什么都不做：避免每次请求都刷同一行日志。
  const already = loaded === null
    && cachedNameWalk === null
    && cachedCompactProbe === null
    && cachedContentWalk === null
  if (!already) debugLog(`[dsh-sidebar] native=disabled reason=${reason}（本进程后续走 JS 实现）`)
  loaded = null
  cachedNameWalk = null
  cachedCompactProbe = null
  cachedContentWalk = null
}

/** 复位缓存（单测用：模拟「有没有 .node」两种世界）。候选路径保持不动。 */
export function resetNativeForTest(): void {
  loaded = undefined
  cachedNameWalk = undefined
  cachedCompactProbe = undefined
  cachedContentWalk = undefined
}

/**
 * 单测注入候选路径（`undefined` 恢复默认候选表）。用来构造「产物在 / 产物缺失」
 * 两种世界，同时仍然走真实的 `require` + `loadModule` 路径。
 */
export function setNativeCandidatesForTest(paths: string[] | undefined): void {
  candidateOverride = paths
}
