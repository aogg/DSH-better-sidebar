//! 侧边栏原生模块（napi-rs 2.x）的**唯一对外导出面**。
//!
//! 与 `src/native/index.ts` 的 `NativeSidebar` 接口一一对应，改动任一侧都要
//! 同时改另一侧：
//!
//! | Rust 导出 | JS 名字 | 状态 |
//! |---|---|---|
//! | `name_walk` | `nameWalk` | **P0**（整树文件名 walk） |
//! | `compact_probe` | `compactProbe` | **P1，本轮实现/导出**（宽目录层的批量 compact 探测） |
//! | `content_walk` | `contentWalk` | P2，本轮不做 |
//!
//! 为什么是 `AsyncTask`：10 万条目整树实测 22.52 ms（报告 §1.2），同步导出会
//! 全程占着 host 的事件循环；AsyncTask 把 `compute()` 丢到线程池，JS 侧拿到
//! 的是 Promise。多出来的一次投递 + 一次 Promise 跳远小于这个量级。
#[macro_use]
extern crate napi_derive;

mod compact;
mod exclude;
mod walk;

use napi::bindgen_prelude::*;

/// 整树 walk 的返回值（对齐 `src/fs-search.ts` 的 `FsSearchResult`）。
#[napi(object)]
pub struct NameWalkResult {
  /// root 相对、'/' 分隔、已排序（**UTF-16 码元序**，见 walk.rs 的 sort_utf16）。
  pub matches: Vec<String>,
  /// `matches` 里属于目录（含指向目录的符号链接）的那一部分。
  pub dirs: Vec<String>,
  /// 是否被 `max_visited` 或 `max_matches` 提前截断。
  pub truncated: bool,
}

/// 整树文件名 walk：`src/fs-search.ts:180 searchFilesPlain` 的等价实现。
///
/// 预算是 `f64` 而不是 `u32`：JS 侧 `opts.maxVisited` 是普通 number，调用方
/// 完全可以传 `Infinity`（报告里的基准就传了 1e9 表示「不截断」），而 `u32`
/// 装不下 Infinity、装载时会直接抛错——那会让本可以走原生的请求退化成异常。
/// `f64` 的比较语义与 JS 的 `number` 比较逐条一致（NaN 恒 false = 不截断）。
#[napi(ts_return_type = "Promise<NameWalkResult>")]
pub fn name_walk(
  root: String,
  query: String,
  max_visited: f64,
  max_matches: f64,
  exclude_names: Vec<String>,
) -> AsyncTask<walk::NameWalkTask> {
  AsyncTask::new(walk::NameWalkTask::new(
    root,
    query,
    max_visited,
    max_matches,
    exclude_names,
  ))
}

/// 宽目录层的批量 compact 探测：`src/fs-tree.ts:325 probeCompactRows` →
/// `:342 hasSingletonChild` 的等价实现（语义逐条列在 compact.rs 文件头）。
///
/// 一次调用处理整层目录路径，返回**与入参下标严格对应**的布尔数组。为什么
/// 必须是批量而不是「每条路径一次」：单次 N-API 边界成本实测 23.3 ns（报告
/// §2），6 000 次单独调用是 0.14 ms —— 相比 7.96 ms 的探测本身不算多，但每次
/// 调用都会各起一批线程、各排一次队；摊薄成一次调用是 32× 收益的前提。
///
/// `threads` 用 `u32`（不是 f64）：它只可能是正整数，Rust 侧再 clamp 到
/// `1..=compact::MAX_THREADS`。负数/NaN 会在这里直接变成类型错误 → 抛给 JS →
/// 调用方 `disableNative()` 落回 JS，不会静默算出一个奇怪的结果。
#[napi(ts_return_type = "Promise<boolean[]>")]
pub fn compact_probe(
  paths: Vec<String>,
  exclude_names: Vec<String>,
  threads: u32,
) -> AsyncTask<compact::CompactProbeTask> {
  AsyncTask::new(compact::CompactProbeTask::new(paths, exclude_names, threads))
}
