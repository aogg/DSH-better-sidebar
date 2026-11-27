/**
 * 平台三元组（`platform-arch-libc`）——构建脚本与拷贝脚本共用一份。
 *
 * **必须与 `src/native/index.ts` 的 `platformTriple()` 逐字一致**：loader 按这个
 * 字符串找 `lib/native/<triple>/sidebar-native.node`，产物目录名对不上就是
 * 「静默降级、只是变慢」这种最难发现的现象。改这里就要同步改那边。
 *
 * 为什么 libc 用 process.report 判：musl（alpine）与 glibc 的 .so 不通用，
 * 而 `process.platform` 都是 'linux'。拿不到 glibcVersionRuntime 就当 musl；
 * 探不到 report 时保守当 gnu（老 Node 上 loader 本来也加载不了新 ABI 产物）。
 */

/** @returns {string} 例如 `linux-x64-gnu` / `darwin-arm64` / `win32-x64-msvc` */
export function platformTriple(platform = process.platform, arch = process.arch) {
  const report = process.report?.getReport?.()
  const isMusl =
    platform === 'linux' &&
    report?.header !== undefined &&
    report.header.glibcVersionRuntime === undefined
  const libc = platform === 'linux' ? (isMusl ? 'musl' : 'gnu') : platform === 'win32' ? 'msvc' : ''
  return libc === '' ? `${platform}-${arch}` : `${platform}-${arch}-${libc}`
}
