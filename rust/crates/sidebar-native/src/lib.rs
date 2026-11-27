//! 侧边栏原生模块（napi-rs 2.x）的**唯一对外导出面**。
//!
//! 与 `src/native/index.ts` 的 `NativeSidebar` 接口一一对应，改动任一侧都要
//! 同时改另一侧：
//!
//! | Rust 导出 | JS 名字 | 状态 |
//! |---|---|---|
//! | `name_walk` | `nameWalk` | **P0**（整树文件名 walk） |
//! | `compact_probe` | `compactProbe` | **P1**（宽目录层的批量 compact 探测） |
//! | `content_walk` | `contentWalk` | **P2，本轮实现/导出**（内容搜索兜底遍历） |
//!
//! 为什么是 `AsyncTask`：10 万条目整树实测 22.52 ms（报告 §1.2），同步导出会
//! 全程占着 host 的事件循环；AsyncTask 把 `compute()` 丢到线程池，JS 侧拿到
//! 的是 Promise。多出来的一次投递 + 一次 Promise 跳远小于这个量级。
#[macro_use]
extern crate napi_derive;

mod compact;
mod content;
mod exclude;
mod walk;

use napi::bindgen_prelude::*;

/// 整树 walk 的返回值（对齐 `src/fs-search.ts` 的 `FsSearchResult`）。
#[napi(object)]
pub struct NameWalkResult {
  /// root 相对、'/' 分隔、已排序（**UTF-16 码元序**，见 walk.rs 的 sort_utf16）。
  /// `fallback_required === true` 时一定是空数组：那次 walk 的结果被整份丢弃。
  pub matches: Vec<String>,
  /// `matches` 里属于目录（含指向目录的符号链接）的那一部分。
  pub dirs: Vec<String>,
  /// 是否被 `max_visited` 或 `max_matches` 提前截断。
  pub truncated: bool,
  /// **true = 这次 walk 的语义可能与本进程的 JS 实现分叉**，调用方必须丢掉
  /// `matches` / `dirs`，原样改跑 JS 的 walk（不会返回半份可疑结果）。当前唯一
  /// 触发者是小写折叠表守卫，见 walk.rs 文件头第 11 条。
  pub fallback_required: bool,
  /// 触发退让的具体原因，只用于日志/诊断；调用方不需要按它分支。
  pub fallback_reason: Option<String>,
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

/// 内容搜索的 include 作用域：**只含实体目录/文件**（绝对路径，且都在 root 之内）。
///
/// glob 型 include（`includeGlobs`）、glob/路径型 exclude、`gitFiles` 变更集、正则
/// 查询这四类语义**一律在 TS 侧判定后整次退 JS**（见 `src/fs-content-search.ts` 的
/// `searchContentNative`）；Rust 不重实现 glob 语法，也不猜作用域形状。
#[napi(object)]
pub struct ContentWalkScopes {
  /// include 命中的实体目录（walk 根集合；与 JS 一样逐个直接走）。
  pub dirs: Vec<String>,
  /// include 命中的实体文件（先于目录 walk 逐个扫描）。
  pub files: Vec<String>,
}

/// `content_walk` 的全部参数（对齐 `ContentSearchOptions` 里影响 walk 的那几个）。
///
/// 预算用 `f64` 而不是 `u32`/`u64`：JS 侧的预算就是普通 `number`，调用方可以传
/// `Infinity` / `1e9`（报告里的基准传了 1e6 表示「不截断」），整型装不下会在装载
/// 时抛错，把本可以走原生的请求变成异常。`content.rs::budget` 逐条复刻 JS 的比较
/// 语义（`NaN` = 不截断、负数 = 立刻截断）。
#[napi(object)]
pub struct ContentWalkOptions {
  pub max_visited: f64,
  pub max_matches: f64,
  pub max_hits_per_file: f64,
  pub max_total_hits: f64,
  /// `caseSensitive === true`：区分大小写（不做任何折叠）。
  pub case_sensitive: bool,
  /// `wholeWord === true`：命中 range 两端必须是 ASCII 非词字符（行首/行尾算边界）。
  pub whole_word: bool,
  /// 用户排除名单里能表达成**纯字面名字**的那部分（`exclude.rs` 精确比较，
  /// 大小写语义按平台）。有通配符/路径型的模式时 TS 侧整次退 JS。
  pub exclude_names: Vec<String>,
  /// **JS 侧算好的** `needle.toLowerCase()`：大小写不敏感时 Rust 直接用它当 needle，
  /// 免得两边的小写映射表在这里分叉（行内文本仍然由 Rust 折叠，见 content.rs 第 9 条）。
  pub folded_query: String,
  pub scopes: ContentWalkScopes,
}

/// 一条 wire 命中（对齐 `ContentLineHit`）。
#[napi(object)]
pub struct ContentWalkHit {
  /// 1 基行号。
  pub line: u32,
  /// 0 基列号（**UTF-16 码元下标**，与 JS 字符串下标同币种）。
  pub column: u32,
  /// 命中长度（同样是 UTF-16 码元数）。
  pub length: u32,
  /// 原始行文本（未折叠）。
  pub text: String,
  /// 前两行上下文（文件头不足两行时更短）。
  pub before: Vec<String>,
  /// 后两行上下文（文件尾不足两行时更短）。
  pub after: Vec<String>,
}

/// 一个命中文件的 wire 形状（对齐 `ContentFileHit`）。
#[napi(object)]
pub struct ContentWalkFile {
  /// root 相对、'/' 分隔的路径。
  pub path: String,
  /// 该文件**真实**命中总数（不受 per-file 预算影响）。
  pub count: f64,
  /// `count > hits.length` 时为 true（该文件的 payload 被 per-file/全局预算切过）。
  pub truncated: bool,
  pub hits: Vec<ContentWalkHit>,
}

/// `content_walk` 的返回值。
#[napi(object)]
pub struct ContentWalkResult {
  /// 已按 **UTF-16 码元序**排序（与 JS `Array.sort()` 同口径）。
  pub matches: Vec<ContentWalkFile>,
  /// 是否被预算提前截断（`maxVisited` / `maxMatches` / `maxTotalHits` 任一）。
  pub truncated: bool,
  /// **true = 原生无法精确复刻这次搜索**（非法 UTF-8 文件名 / 读文件失败 /
  /// 作用域相对路径算不出），调用方必须整次改跑 JS 实现。见 content.rs 第 12 条。
  pub fallback: bool,
}

/// 内容搜索兜底遍历：`src/fs-content-search.ts:701 searchContentPlain` 的等价实现
/// （语义逐条列在 content.rs 文件头）。
///
/// 这是三件里风险最高的一件，所以 JS 侧默认**不启用**（要显式
/// `DSH_SIDEBAR_NATIVE_CONTENT=1`）：rg 存在时这条路径根本走不到，只有 rg 缺失/
/// 损坏的机器才有收益（报告 §1.3 / §3.2）。
#[napi(ts_return_type = "Promise<ContentWalkResult>")]
pub fn content_walk(
  root: String,
  query: String,
  options: ContentWalkOptions,
) -> AsyncTask<content::ContentWalkTask> {
  AsyncTask::new(content::ContentWalkTask::new(root, query, options))
}
