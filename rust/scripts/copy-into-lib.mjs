#!/usr/bin/env node
/**
 * 把 `rust/dist/<triple>/sidebar-native.node` 拷到 **loader 的固定读取位置**
 * `lib/native/<triple>/sidebar-native.node`。
 *
 * 为什么要单独一步、而不是挂进 `pnpm build`：
 * - `package.json` 的 `build` 第一步就 `rmSync('lib')`，所以拷贝必须发生在
 *   build **之后**；
 * - 没有 Rust 的机器也要能 `pnpm build` 出纯 JS 产物 —— 本脚本在产物不存在时
 *   打印一行提示、以退出码 0 结束（静默降级，绝不阻断构建）。
 *
 * 用法：`pnpm native:install`（或 `node rust/scripts/copy-into-lib.mjs`）。
 */
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { platformTriple } from './triple.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const RUST_ROOT = resolve(HERE, '..')
const REPO_ROOT = resolve(RUST_ROOT, '..')

function rel(path) {
  return relative(REPO_ROOT, path) || '.'
}

const triple = platformTriple()
const from = join(RUST_ROOT, 'dist', triple, 'sidebar-native.node')
const to = join(REPO_ROOT, 'lib', 'native', triple, 'sidebar-native.node')

if (!existsSync(from)) {
  // 正常情况：这台机器没跑过 build:native（没装 Rust / CI 的普通 job）。
  // 降级本身是设计好的，所以这里只提示，不算失败。
  console.log(`[native:install] 跳过：${rel(from)} 不存在（先跑 pnpm build:native 再回来）`)
  console.log('[native:install] 宿主侧会安静地走 JS 实现，行为不变，只是没有加速。')
  process.exit(0)
}

mkdirSync(dirname(to), { recursive: true })
copyFileSync(from, to)
console.log(`[native:install] ✓ ${rel(from)} → ${rel(to)}（${(statSync(to).size / 1024).toFixed(0)} KB）`)
