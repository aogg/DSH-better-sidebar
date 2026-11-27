//! 侧边栏原生模块（napi-rs 2.x）的**唯一对外导出面**。
//!
//! 与 `src/native/index.ts` 的 `NativeSidebar` 接口一一对应，改动任一侧都要
//! 同时改另一侧：
//!
//! | Rust 导出 | JS 名字 | 状态 |
//! |---|---|---|
//! | `name_walk` | `nameWalk` | **P0，本轮实现/导出**（整树文件名 walk） |
//! | `compact_probe` | `compactProbe` | P1，本轮**不导出**（loader 只校验 `nameWalk`） |
//! | `content_walk` | `contentWalk` | P2，本轮不做 |
//!
//! 为什么是 `AsyncTask`：10 万条目整树实测 22.52 ms（报告 §1.2），同步导出会
//! 全程占着 host 的事件循环；AsyncTask 把 `compute()` 丢到线程池，JS 侧拿到
//! 的是 Promise。多出来的一次投递 + 一次 Promise 跳远小于这个量级。
#[macro_use]
extern crate napi_derive;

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
