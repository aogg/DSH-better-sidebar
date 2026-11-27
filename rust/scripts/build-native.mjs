#!/usr/bin/env node
/**
 * 构建侧边栏原生模块（napi-rs）：`cargo build --release` → `rust/dist/<triple>/sidebar-native.node`。
 *
 * 用法（**不在 /code/www 下编**，到 /app/cache 的副本里跑）：
 *   export PATH=/root/.cargo/bin:$PATH   # 本机默认 PATH 上的 rustc 是 1.63，太旧
 *   node rust/scripts/build-native.mjs   # 或 pnpm build:native
 *
 * 这个脚本只产出 `.node`，不碰 `lib/`：往 loader 的固定读取位置
 * `lib/native/<triple>/` 拷是 `copy-into-lib.mjs` 的事（`pnpm build` 会先删
 * `lib/`，所以那是构建后的动作，不是构建前置）。
 *
 * 失败时给中文可读错误，而不是把 cargo 的英文报错直接糊到脸上：缺 Rust、
 * PATH 没指到 rustup 的 1.100、rustc 太旧，这三种占了实际遇到的绝大多数。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { platformTriple } from './triple.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const RUST_ROOT = resolve(HERE, '..')
const REPO_ROOT = resolve(RUST_ROOT, '..')
/** 低于这个版本的 rustc 编不了 napi 2.x（本机系统 rustc 是 1.63）。 */
const MIN_RUSTC = { major: 1, minor: 70 }

function fail(message, detail) {
  console.error(`\n[build:native] ✗ ${message}`)
  if (detail !== undefined) console.error(`[build:native]   ${detail}`)
  process.exit(1)
}

function rel(path) {
  return relative(REPO_ROOT, path) || '.'
}

// ── 1) 工具链自检 ────────────────────────────────────────────────────────────
const probe = spawnSync('rustc', ['--version'], { encoding: 'utf8' })
if (probe.error !== undefined && probe.error.code === 'ENOENT') {
  fail(
    '找不到 cargo/rustc：这台机器没装 Rust，或者 PATH 里没有它。',
    '装法：https://rustup.rs （rustup 装 stable）；装好后 export PATH=/root/.cargo/bin:$PATH 再重跑。',
  )
}
if (probe.error !== undefined) fail('rustc --version 执行失败。', String(probe.error))
if (probe.status !== 0) fail('rustc --version 返回非 0。', (probe.stderr || '').trim())
const versionText = (probe.stdout || '').trim()
const matched = /rustc\s+(\d+)\.(\d+)\.(\d+)/.exec(versionText)
if (matched === null) fail(`读不出 rustc 版本：${versionText}`)
const major = Number(matched[1])
const minor = Number(matched[2])
if (major < MIN_RUSTC.major || (major === MIN_RUSTC.major && minor < MIN_RUSTC.minor)) {
  fail(
    `rustc 太旧：${versionText}（需要 >= ${MIN_RUSTC.major}.${MIN_RUSTC.minor}）。`,
    '本机系统自带的 rustc 是 1.63，编不了 napi 2.x；用 rustup 的 stable：export PATH=/root/.cargo/bin:$PATH',
  )
}

// ── 2) cargo build --release ─────────────────────────────────────────────────
const triple = platformTriple()
console.log(`[build:native] rustc=${versionText} triple=${triple}`)
console.log(`[build:native] cargo build --release（工作区 ${rel(RUST_ROOT)}/）…`)
const started = performance.now()
const build = spawnSync(
  'cargo',
  ['build', '--release', '--manifest-path', join(RUST_ROOT, 'Cargo.toml')],
  { stdio: 'inherit', cwd: RUST_ROOT },
)
const elapsedMs = Math.round(performance.now() - started)
if (build.error !== undefined) {
  fail(
    'cargo 启动失败。',
    build.error.code === 'ENOENT'
      ? 'PATH 里没有 cargo：export PATH=/root/.cargo/bin:$PATH 再重跑。'
      : String(build.error),
  )
}
if (build.status !== 0) {
  fail(`cargo build 失败（退出码 ${String(build.status)}），见上面的编译器输出。`)
}

// ── 3) 改名为 .node 放进 dist/<triple>/ ──────────────────────────────────────
// cargo 的产物名随平台变：Linux libsidebar_native.so / macOS libsidebar_native.dylib /
// Windows sidebar_native.dll。node 的 require 只认 .node 后缀。
const releaseDir = join(RUST_ROOT, 'target', 'release')
const artifactName =
  process.platform === 'win32'
    ? 'sidebar_native.dll'
    : process.platform === 'darwin'
      ? 'libsidebar_native.dylib'
      : 'libsidebar_native.so'
const artifact = join(releaseDir, artifactName)
let artifactSize
try {
  artifactSize = statSync(artifact).size
} catch (error) {
  fail(
    `构建成功但找不到产物 ${rel(artifact)}。`,
    `预期文件名 ${artifactName}（crate=sidebar-native, cdylib）。原始错误：${String(error)}`,
  )
}
const outDir = join(RUST_ROOT, 'dist', triple)
const outFile = join(outDir, 'sidebar-native.node')
mkdirSync(outDir, { recursive: true })
copyFileSync(artifact, outFile)

console.log(`[build:native] ✓ ${rel(outFile)}（${(artifactSize / 1024).toFixed(0)} KB）`)
console.log(`[build:native]   cargo build 耗时 ${elapsedMs} ms`)
console.log('[build:native] 下一步：node rust/scripts/copy-into-lib.mjs（拷进 lib/native/<triple>/）')
