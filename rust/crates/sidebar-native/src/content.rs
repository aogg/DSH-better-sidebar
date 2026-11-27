//! 内容搜索兜底遍历 —— `src/fs-content-search.ts:701 searchContentPlain` 的 Rust
//! 等价实现（含 `:771` 的 walk、`:722` 的 scanFile、`:648` 的 readSearchableLines、
//! `:232` 的 createLineMatcher 的**字面量分支**、`:341` 的 buildContentFilter 的
//! 名字排除子集，以及 `:701` 里的预算记账）。
//!
//! **逐字段等价实现，不是「差不多的快速版」**：同一棵树、同一查询、同一组预算，
//! 原生与 JS 必须给出逐字段、逐顺序相同的
//! `matches[].path / count / truncated / hits[].line / column / length / text /
//! before / after`，以及相同的 `truncated`。任何一条拿不准的语义都**整次退 JS**
//! （`fallback = true`，见第 12 条），绝不在遍历途中混着算。
//!
//! ## 语义对齐清单（改动前先读 JS，编号就是 JS 的行号线索）
//!
//! 1. `needle = query.trim()`；空 needle 直接空结果。**trim 由调用方（TS）做**，
//!    这里拿到的是已 trim 的 needle（`query` 参数）。
//! 2. `SEARCH_SKIP_DIRS` 是 `SKIP_DIR_NAMES.map(n => n.toLowerCase())` 的集合，
//!    命中即不匹配、不下钻，但 **visited 已经加过**（预算优先于跳过名）。
//! 3. 排除判定 = 「自己或某个祖先被排除」：本实现只接受**纯字面名字**的排除集合
//!    （`exclude.rs`；平台大小写语义与 JS 编译出来的 matcher 一致），集合为空时整
//!    条判定短路。glob / 路径型排除由 TS 侧判定后**整次退 JS**，Rust 不猜语法。
//! 4. 每个条目在 walk 循环里 `visited += 1`；命中候选文件时 scanFile 再 `visited += 1`
//!    —— **一个文件被数两次**（报告 §6.4 第 5 条）。两次都要做 `> maxVisited`
//!    判定，截断点才与 JS 完全一致；第二次超预算时该文件不扫、walk 立刻结束。
//! 5. 只有「真目录」下钻（`dirent.isDirectory()` 对符号链接恒 false）：符号链接
//!    条目一律当候选文件交给 scanFile（JS 的 `else if (dirent.isFile() ||
//!    dirent.isSymbolicLink())`），因此指向目录的链接只被 stat 一次就被跳过，
//!    既不会成环也不会被误报。
//! 6. **每层都保持 getdents 原序，绝不排序**。JS 这边是
//!    `for await (const dirent of await opendir(dir))` —— 实测 `fs.opendir` 的迭代
//!    顺序是 getdents 原序（建目录时的顺序），只有 `fs.readdir` 才走 libuv 的
//!    `scandir` + `alphasort`（报告 §6.4 第 1 条说的是 readdir）。本机实测：
//!    同一层按 zz/aa/mm/BB 顺序创建，`readdir` 返回 BB/aa/mm/zz，`opendir` 返回
//!    zz/aa/mm/BB。Rust 的 `fs::read_dir` 同样是 getdents 原序，所以两边**天然同序**
//!    —— 一旦像 walk.rs 那样显式排序，`maxVisited` 的截断点就会挪位、结果集也会分叉。
//!    （这也是为什么这里不复用 walk.rs 的 `read_sorted_level`。）
//! 7. `readSearchableLines` 的四条内容规则逐条照抄：`stat`（**跟随符号链接**）
//!    非普通文件或 `size > 512 KiB` → 整文件跳过；读 `min(size, 512 KiB)` 字节；
//!    前 `min(len, 8 KiB)` 出现 0 字节 → 二进制跳过；其余按**有损 UTF-8** 解码。
//!    有损解码用 `String::from_utf8_lossy`：它与 V8 的 `Buffer.toString('utf8')`
//!    都按 Unicode「最大子段」规则替换非法序列，本机 fuzz 35 472 组（GBK 双字节
//!    全空间 + 全部非法首字节尾随形态 + 随机字节 + 合法/非法交织）**逐字节零差异**，
//!    所以 GBK / UTF-16 / 其它非 UTF-8 文件不需要退 JS，替换序列与 JS 完全一致。
//!    读失败（EIO 之类）在 JS 侧会让整次搜索 reject → 这里同样整次退 JS（第 12 条）。
//! 8. 行切分 `split(/\r\n|\n|\r/)` + 「末尾空元素 pop 一次」：`\r\n` 算一个分隔符；
//!    `"a\n"` 是 1 行，`"\n"` 是 1 个空行，空文件是 1 个空行（`split_lines`）。
//! 9. 命中 range：字面量 `indexOf` 链**每命中只前进 1 个字符**（可重叠计数），
//!    `column`/`length` 是 JS 字符串下标（UTF-16 码元），大小写不敏感时**索引基于
//!    小写串**（JS 就是这么算的）。`text`/`before`/`after` 永远取**原始行**（未折叠）。
//!    折叠两边都做全量 Unicode 小写：needle 用**调用方传来的 JS 折叠结果**
//!    （`folded_query`，needle 一侧因此逐字节等于 JS 的 `needle.toLowerCase()`），
//!    行用 `str::to_lowercase()`（与 JS `toLowerCase()` 同一算法，含 Final_Sigma）。
//!
//!    但**折叠表是随 Unicode 版本走的**：本机全码点对拍（U+0000..U+10FFFF，1 508 个
//!    有映射的码点）发现 rustc 1.100 的表是 Unicode 16、Node 的 ICU 是 15.1，有
//!    **20 个码点**不一致（U+A7DD / U+A7E2 / U+AB6C / U+AB6D / U+1DF40 起的若干
//!    Latin Ext. 新字母）：Rust 会折叠、ICU 不折叠。所以大小写不敏感这一支加一道
//!    **保守守卫**：只要扫到一行含「Rust 会折叠的非 ASCII 字符」，整次退 JS
//!    （`fold_risky`）。于是保留下来的情形里 Rust 对行内非 ASCII 字符全是恒等
//!    折叠，而 JS 侧恒等折叠的字符在两边一致 —— 唯一残留的方向是「未来某个 Node 的
//!    ICU 比随包 rustc 的表更新，且该字符出现在文件里」（P0 的 `walk.rs` 名字匹配
//!    用同一张表、同一取舍，见那里的注释）。纯 ASCII 文本（含中文等**无大小写**
//!    的字符）不受影响，照常走原生。
//! 10. `wholeWord` 精确复刻 `isWordChar`（只有 ASCII `[A-Za-z0-9_]`）与
//!    `wordEdgesOk`（行首/行尾算边界），并且**在小写串上判边**（与 JS 一致）。
//! 11. 预算记账（顺序也照抄）：`count` 是该文件**真实总命中数**（不受 per-file cap
//!    影响）；per-file 保留上限 `maxHitsPerFile`；全局再按
//!    `remaining = max(0, maxTotalHits - keptTotal)` 截一刀；`keptTotal >= maxTotalHits`
//!    或 `matches.size >= maxMatches` **一达到就置 truncated 并停**（`>=`，不是 `>`）；
//!    文件的 `truncated = count > 保留数`。
//! 12. 只有四种情形 `fallback = true`（TS 收到后整次改跑 JS）：
//!    a. 文件名不是合法 UTF-8（JS 侧拿到的是有损名字，而路径必须用原始字节才能
//!       打开文件，两份语义在这里无法同时满足 —— 保守退）；
//!    b. 文件读失败（JS 的 `handle.read` 会让整次搜索 reject，退回去才能复现同一行为）；
//!    c. include 作用域/文件的相对路径算不出（`..` 逃逸或不在 root 下）；
//!    d. 大小写不敏感时扫到「Rust 会折叠的非 ASCII 字符」（见第 9 条的折叠表守卫）。
//!    其余一切（编码、二进制、超大、权限、纯 ASCII 折叠）都与 JS 逐条一致，不需要退。
//! 13. 结果排序：JS 的 `Array.prototype.sort()` 是 **UTF-16 码元序**，Rust `String`
//!    的 `Ord` 是 UTF-8 字节序 —— 非 ASCII 上两者不同，所以出口显式按 UTF-16 排
//!    （与 walk.rs 的 sort_utf16 同一口径）。
//! 14. `matches` 是 JS 的 `Map<rel, ContentFileHit>`：同一个 rel 被访问两次时**后一次
//!    覆盖前一次**（`keptTotal` 仍然累加两次），`matches.size` 按唯一路径数算。
//!    本实现用 `HashMap<rel, 下标>` + `Vec` 复刻这一语义。
//!
//! ## 并发模型（为什么要 pipeline，而不是「先走完再并行读」）
//!
//! 预算会让 walk **提前结束**（默认预算下 200 个文件命中就停），所以不能先把整棵树
//! 枚举完再并行读 —— 那会把 10 万条目全部走一遍，白烧掉收益。这里用「一个 walker +
//! N 个 worker + 按 DFS 顺序应用结果」的流水线：
//!
//! - walker（主线程/compute）按 JS 的深度优先前序枚举候选文件，把
//!   `(path, rel)` 派发到队列，**并且只按 DFS 顺序应用结果**（预算判定因此与 JS
//!   逐条一致，早停位置也一致）；
//! - worker 只做「读文件 + 逐行匹配」，返回 wire 形状的命中（含 text/before/after），
//!   不碰任何预算账本；
//! - 预读窗口 `WINDOW` 把「已经派发但还没应用」的候选文件数夹住：窗口越界时 walker
//!   阻塞等结果，所以早停时最多白读 WINDOW 个文件，不会白走整棵树。
//!
//! 线程数 `min(可用核数, 8)`：与 compact.rs 同一个实测拐点（报告 §5.1），再往上
//! 撞的是文件系统元数据吞吐上限。

use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::{Condvar, Mutex};

use napi::bindgen_prelude::*;

use crate::exclude::ExcludeSet;
use crate::walk::SKIP_DIR_NAMES;
use crate::{ContentWalkFile, ContentWalkHit, ContentWalkOptions, ContentWalkResult};

/// 线程数硬顶 8（理由见文件头）。
const MAX_THREADS: usize = 8;
/// 预读窗口：已派发、未按序应用的候选文件数上限（见文件头「并发模型」）。
const WINDOW: usize = 64;
/// `CONTEXT_LINES = 2`（`src/fs-content-search.ts:159`）。
const CONTEXT_LINES: usize = 2;
/// `MAX_FILE_BYTES = 512 * 1024`：超了整文件跳过，**不是**截断匹配。
const MAX_FILE_BYTES: u64 = 512 * 1024;
/// `BINARY_SNIFF_BYTES = 8 * 1024` 的 NUL 判定。
const BINARY_SNIFF_BYTES: usize = 8 * 1024;

/// napi 的异步任务载体：`compute()` 在线程池里跑完整次内容搜索。
pub struct ContentWalkTask {
  root: String,
  query: String,
  options: ContentWalkOptions,
}

impl ContentWalkTask {
  pub fn new(root: String, query: String, options: ContentWalkOptions) -> Self {
    Self {
      root,
      query,
      options,
    }
  }
}

#[napi]
impl Task for ContentWalkTask {
  type Output = ContentWalkResult;
  type JsValue = ContentWalkResult;

  fn compute(&mut self) -> Result<Self::Output> {
    Ok(content_walk(&self.root, &self.query, &self.options))
  }

  fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
    Ok(output)
  }
}

/// 把 JS 的 `number` 预算换成 `u64`，语义逐条对齐（`NaN` 一律「不截断」）。
///
/// - `NaN`：JS 里 `visited > NaN` 恒 false、`length >= NaN` 恒 false ⇒ 永不截断；
/// - 负数：JS 的 `>=` / `>` 立刻成立 ⇒ 0（第一次就截断）；
/// - `Infinity` / 超大值：饱和到 `u64::MAX`（报告里的基准就传 1e9 / 1e6）。
fn budget(value: f64) -> u64 {
  if value.is_nan() {
    u64::MAX
  } else if value <= 0.0 {
    0
  } else if value >= u64::MAX as f64 {
    u64::MAX
  } else {
    value as u64
  }
}

/// 匹配器：与 `createLineMatcher` 的字面量分支一一对应（正则分支由 TS 侧挡住）。
struct Needle {
  /// `caseSensitive` 时用的 needle（原样，已 trim）。
  raw: String,
  /// `caseSensitive === false` 时用的 needle —— **TS 侧 `needle.toLowerCase()` 的结果**。
  folded: String,
  case_sensitive: bool,
  whole_word: bool,
  /// `needle.length`（UTF-16 码元数）= wire 上的 `length`。
  raw_utf16: usize,
  folded_utf16: usize,
}

impl Needle {
  fn new(query: &str, folded: &str, case_sensitive: bool, whole_word: bool) -> Self {
    Self {
      raw: query.to_string(),
      folded: if folded.is_empty() {
        query.to_lowercase()
      } else {
        folded.to_string()
      },
      case_sensitive,
      whole_word,
      raw_utf16: query.encode_utf16().count(),
      folded_utf16: if folded.is_empty() {
        query.to_lowercase().encode_utf16().count()
      } else {
        folded.encode_utf16().count()
      },
    }
  }
}

/// 一个候选文件被 worker 扫出来的结论。
enum VerdictKind {
  /// 非普通文件 / 超 512 KiB / 二进制 / 打不开 / stat 失败：**按 JS 一样静默跳过**。
  Skipped,
  /// 原生无法精确复刻（文件读失败 / 大小写折叠表风险）：整次退 JS（第 12 条 b/d）。
  Unsupported,
  /// 扫完了：`count` 是真实总命中数，`hits` 已按 per-file 预算截好（wire 形状）。
  Scanned { count: u64, hits: Vec<ContentWalkHit> },
}

/// worker 的回执（`rel` 跟着回执走，因为应用端需要它，而 worker 独占 job）。
struct Verdict {
  rel: String,
  kind: VerdictKind,
}

/// 派发给 worker 的一个候选文件。
struct Job {
  index: usize,
  path: PathBuf,
  rel: String,
}

/// walker 与 worker 之间的共享状态（一把锁 + 一个条件变量）。
#[derive(Default)]
struct Shared {
  /// 待读的候选文件（**按 DFS 顺序**派发，worker 从队首取）。
  queue: VecDeque<Job>,
  /// 每个派发下标的结果槽（下标 = 派发顺序 = DFS 顺序）。
  results: Vec<Option<Verdict>>,
  /// walker 已经把该派的都派完了（worker 见它且队列空就退出）。
  walking_done: bool,
  /// walker 决定收工（预算截断 / 要退 JS / 正常结束）：worker 立刻退出。
  stop: bool,
}

/// 一次内容搜索的不可变配置（worker 共享只读）。
struct Ctx {
  root: PathBuf,
  exclude: ExcludeSet,
  needle: Needle,
  max_visited: u64,
  max_matches: u64,
  max_hits_per_file: usize,
  max_total_hits: u64,
}

/// 入口：`content_walk`。
pub fn content_walk(root: &str, query: &str, options: &ContentWalkOptions) -> ContentWalkResult {
  let empty = ContentWalkResult {
    matches: Vec::new(),
    truncated: false,
    fallback: false,
  };
  // 调用方已经 trim 过；空查询是空结果（两边都一样，不必过边界再来一次）。
  if query.is_empty() {
    return empty;
  }
  let root_path = PathBuf::from(root);
  if !root_path.is_absolute() {
    // root 必须是绝对路径（TS 侧来自 resolveTarget/cwd）。不是就退 JS —— JS 的
    // relative() 在这里也只会给出奇怪结果，不值得在 Rust 里复刻。
    return ContentWalkResult {
      matches: Vec::new(),
      truncated: false,
      fallback: true,
    };
  }
  let ctx = Ctx {
    root: root_path,
    exclude: ExcludeSet::new(&options.exclude_names),
    needle: Needle::new(
      query,
      &options.folded_query,
      options.case_sensitive,
      options.whole_word,
    ),
    max_visited: budget(options.max_visited),
    max_matches: budget(options.max_matches),
    max_hits_per_file: {
      let value = budget(options.max_hits_per_file);
      if value > usize::MAX as u64 {
        usize::MAX
      } else {
        value as usize
      }
    },
    max_total_hits: budget(options.max_total_hits),
  };

  let threads = std::thread::available_parallelism()
    .map(|value| value.get())
    .unwrap_or(1)
    .clamp(1, MAX_THREADS);
  let state: Mutex<Shared> = Mutex::new(Shared::default());
  let cond = Condvar::new();

  // 作用域线程：worker 借 `ctx` / `state` / `cond`，不 clone 任何路径数组。
  std::thread::scope(|scope| {
    for _ in 0..threads {
      scope.spawn(|| worker(&state, &cond, &ctx));
    }
    let mut driver = Driver::new(&ctx, &state, &cond, &options.scopes);
    driver.run()
  })
}

/// worker：从队首取候选文件，读完把结果写回自己的槽位。
fn worker(state: &Mutex<Shared>, cond: &Condvar, ctx: &Ctx) {
  loop {
    let job = {
      // 只在等队列/退出条件时持锁；读文件全程不持锁（否则并行就没了）。
      let mut guard = state.lock().expect("shared state poisoned");
      loop {
        if guard.stop {
          return;
        }
        if let Some(job) = guard.queue.pop_front() {
          break job;
        }
        if guard.walking_done {
          return;
        }
        guard = cond.wait(guard).expect("shared state poisoned");
      }
    };
    let kind = scan_file(&job.path, &ctx.needle, ctx.max_hits_per_file);
    {
      let mut guard = state.lock().expect("shared state poisoned");
      // 下标严格递增、每个下标只派发一次，所以这里是纯写入，没有竞态。
      if job.index < guard.results.len() {
        guard.results[job.index] = Some(Verdict {
          rel: job.rel,
          kind,
        });
      }
    }
    cond.notify_all();
  }
}

/// 一个候选文件的完整扫描（对齐 `readSearchableLines` + 逐行匹配）。
///
/// worker 线程里跑，**不持任何锁**：这就是 40× 收益的来源（同步 syscall + 不分配
/// 小写副本，报告 §5.3）。
fn scan_file(path: &Path, needle: &Needle, max_hits: usize) -> VerdictKind {
  // `stat`（跟随符号链接）：非普通文件或超上限 → 整文件跳过。
  let info = match fs::metadata(path) {
    Ok(value) => value,
    Err(_) => return VerdictKind::Skipped,
  };
  // `Metadata::len()` 就是 JS 的 `stats.size`（字节数）。
  if !info.is_file() || info.len() > MAX_FILE_BYTES {
    return VerdictKind::Skipped;
  }
  let handle = match fs::File::open(path) {
    Ok(value) => value,
    Err(_) => return VerdictKind::Skipped,
  };
  // JS 只读 `min(size, 512 KiB)` 字节（`Buffer.alloc(max(1, min(size, MAX)))`）：
  // 用 `take(size)` 精确复刻，文件在 stat 与 read 之间长大也不会多读。
  let mut buf: Vec<u8> = Vec::with_capacity(info.len() as usize);
  if handle.take(info.len()).read_to_end(&mut buf).is_err() {
    // JS 的 `handle.read` 抛错会让整次搜索 reject，退回去才能复现同一行为。
    return VerdictKind::Unsupported;
  }
  let sniff = buf.len().min(BINARY_SNIFF_BYTES);
  if buf[..sniff].contains(&0) {
    return VerdictKind::Skipped;
  }
  // 有损 UTF-8 解码：与 V8 的 `toString('utf8')` 逐字节等价（文件头第 7 条）。
  let text = String::from_utf8_lossy(&buf);
  let lines = split_lines(&text);
  let mut count: u64 = 0;
  let mut hits: Vec<ContentWalkHit> = Vec::new();
  let mut ranges: Vec<(usize, usize)> = Vec::new();
  for (index, line) in lines.iter().enumerate() {
    let room = max_hits.saturating_sub(hits.len());
    ranges.clear();
    if needle.case_sensitive {
      count += find_ranges(
        line,
        &needle.raw,
        needle.raw_utf16,
        needle.whole_word,
        room,
        &mut ranges,
      );
    } else {
      if fold_risky(line) {
        // 行里有「Rust 会折叠的非 ASCII 字符」：折叠表版本差异可能让命中集与 JS
        // 分叉，整次退 JS（文件头第 9、12.d 条）。
        return VerdictKind::Unsupported;
      }
      let hay = fold_line(line);
      count += find_ranges(
        &hay,
        &needle.folded,
        needle.folded_utf16,
        needle.whole_word,
        room,
        &mut ranges,
      );
    }
    for (column, length) in ranges.iter().copied() {
      hits.push(build_hit(&lines, index, column, length));
    }
  }
  VerdictKind::Scanned { count, hits }
}

/// JS 的 `split(/\r\n|\n|\r/)` + 「长度 > 1 且末元素为空则 pop 一次」。
///
/// 只在 ASCII 的 CR/LF 上切（多字节字符的字节里不可能出现 0x0D/0x0A），所以按字节
/// 扫一遍就是 JS 正则分隔的等价物。
fn split_lines(text: &str) -> Vec<&str> {
  let bytes = text.as_bytes();
  let mut lines: Vec<&str> = Vec::new();
  let mut start = 0usize;
  let mut index = 0usize;
  while index < bytes.len() {
    match bytes[index] {
      b'\r' => {
        lines.push(&text[start..index]);
        // `\r\n` 是一个分隔符（正则交替里 `\r\n` 在 `\r` 之前）。
        index += if bytes.get(index + 1) == Some(&b'\n') { 2 } else { 1 };
        start = index;
      }
      b'\n' => {
        lines.push(&text[start..index]);
        index += 1;
        start = index;
      }
      _ => index += 1,
    }
  }
  lines.push(&text[start..]);
  if lines.len() > 1 && lines.last().is_some_and(|line| line.is_empty()) {
    lines.pop();
  }
  lines
}

/// `caseSensitive === false` 时把行折叠成小写。
///
/// 纯 ASCII 且没有大写字母时折叠是恒等变换，直接借用原行（省一次分配 —— 这正
/// 是报告 §5.3 里「不分配小写副本」的那部分收益）；其余情况走全量 Unicode 小写。
fn fold_line(line: &str) -> Cow<'_, str> {
  if line.is_ascii() && !line.bytes().any(|byte| byte.is_ascii_uppercase()) {
    Cow::Borrowed(line)
  } else {
    Cow::Owned(line.to_lowercase())
  }
}

/// 一行里是否出现「**Rust 会折叠**的非 ASCII 字符」。
///
/// 折叠表随 Unicode 版本走：本机全码点对拍发现 rustc 1.100（Unicode 16）与 Node 的
/// ICU 15.1 在 20 个新码点上不一致（Rust 折叠、ICU 不折叠）。只要行内出现这种字符，
/// 命中集就可能与 JS 分叉 —— 整次退 JS，不赌版本（文件头第 9 条）。
///
/// 判据是「非 ASCII 且 `to_lowercase()` 不是它自己」：纯 ASCII（大小写折叠两边完全
/// 一致）与无大小写的字符（CJK、emoji、小写重音字母……两侧都是恒等折叠）都不受影响，
/// 所以中文注释不会把原生分支打掉。
fn fold_risky(line: &str) -> bool {
  line.chars().any(|ch| {
    if ch.is_ascii() {
      return false;
    }
    let mut lower = ch.to_lowercase();
    match (lower.next(), lower.next()) {
      // 一对一映射：映射到别的字符（多半是大写字母）才算风险
      (Some(single), None) => single != ch,
      // 零个或 2+ 个字符的映射：展开粒度在两张表里可能不同，一律算风险
      _ => true,
    }
  })
}

/// 一行的全部命中 range（JS 的 `indexOf` 链）：返回**真实命中数**，并按剩余额度把
/// 前 `room` 个 `(column, length)` 收进 `out`（列是 UTF-16 码元下标）。
fn find_ranges(
  hay: &str,
  needle: &str,
  needle_utf16: usize,
  whole_word: bool,
  room: usize,
  out: &mut Vec<(usize, usize)>,
) -> u64 {
  if needle.is_empty() {
    return 0;
  }
  let mut count: u64 = 0;
  // 字节游标 → UTF-16 下标的换算游标：命中位置单调递增，所以整行只扫一遍字符。
  let mut byte_cursor = 0usize;
  let mut utf16_cursor = 0usize;
  let mut search_from = 0usize;
  loop {
    let Some(offset) = hay[search_from..].find(needle) else {
      break;
    };
    let start = search_from + offset;
    // find 的命中点一定在字符边界上（needle 首字节是前导字节，续字节不可能相等）。
    while byte_cursor < start {
      let ch = hay[byte_cursor..]
        .chars()
        .next()
        .expect("byte cursor sits on a char boundary");
      byte_cursor += ch.len_utf8();
      utf16_cursor += ch.len_utf16();
    }
    let end = start + needle.len();
    if !whole_word || word_edges_ok(hay, start, end) {
      count += 1;
      if out.len() < room {
        out.push((utf16_cursor, needle_utf16));
      }
    }
    // JS 的 `from = start + 1` 是「前进一个 UTF-16 码元」，但低代理项永远不可能
    // 是 needle 的首个码元，所以前进一个字符与前进一个码元命中集合完全相同（可重叠）。
    let step = hay[start..]
      .chars()
      .next()
      .map(|ch| ch.len_utf8())
      .unwrap_or(1);
    search_from = start + step;
  }
  count
}

/// JS `\w` = 只有 ASCII `[A-Za-z0-9_]`（星体字符的非 ASCII 码点自然不是词字符）。
fn is_word_char(ch: char) -> bool {
  ch.is_ascii_alphanumeric() || ch == '_'
}

/// `wordEdgesOk`：range 两端都必须贴非词字符，行首/行尾算边界。
fn word_edges_ok(hay: &str, start: usize, end: usize) -> bool {
  let left = start == 0 || hay[..start].chars().next_back().is_none_or(|ch| !is_word_char(ch));
  let right = end >= hay.len() || hay[end..].chars().next().is_none_or(|ch| !is_word_char(ch));
  left && right
}

/// `buildLineHits`：把 (line, column, length) 变成 wire 命中，上下文直接从行数组切。
fn build_hit(lines: &[&str], index: usize, column: usize, length: usize) -> ContentWalkHit {
  let before_start = index.saturating_sub(CONTEXT_LINES);
  let after_start = (index + 1).min(lines.len());
  let after_end = (index + 1 + CONTEXT_LINES).min(lines.len());
  ContentWalkHit {
    line: (index + 1) as u32,
    column: column as u32,
    length: length as u32,
    text: lines[index].to_string(),
    before: lines[before_start..index]
      .iter()
      .map(|line| (*line).to_string())
      .collect(),
    after: lines[after_start..after_end]
      .iter()
      .map(|line| (*line).to_string())
      .collect(),
  }
}

/// 读一层，**保持 getdents 原序**（见文件头第 6 条：JS 那边是 `opendir`，不是
/// 会排序的 `readdir`；排了序反而会让 `maxVisited` 的截断点与结果集分叉）。
fn read_level(dir: &Path) -> Option<Vec<fs::DirEntry>> {
  let level = fs::read_dir(dir).ok()?;
  Some(level.filter_map(|item| item.ok()).collect())
}

/// `root` 相对、'/' 分隔的路径（对齐 `relative(root, absolute).split(sep).join('/')`）。
/// `None` = `..` 逃逸 / 不是 root 之下 —— 调用方整次退 JS。
fn rel_of(root: &Path, path: &Path) -> Option<String> {
  let rel = path.strip_prefix(root).ok()?;
  let mut out = String::new();
  for component in rel.components() {
    match component {
      Component::Normal(part) => {
        let part = part.to_str()?;
        if !out.is_empty() {
          out.push('/');
        }
        out.push_str(part);
      }
      Component::CurDir => {}
      // ParentDir / RootDir / Prefix：出界或形态不认识，交给 JS。
      _ => return None,
    }
  }
  Some(out)
}

/// 深度优先的一层（显式栈迭代，避免深目录树递归栈溢出 —— release 是
/// `panic = "abort"`，递归溢出会 abort 掉整个 DSH host 进程）。
struct Frame {
  dir: PathBuf,
  entries: Vec<fs::DirEntry>,
  next: usize,
  /// 该目录相对 root 的 '/' 形态（'' = root 本身）。
  rel_dir: String,
  /// 祖先里已经有被排除的名字：这一层的子项只计 visited，不派发也不下钻
  /// （对应 JS 的 `filter.excluded(absolute)` 在祖先上命中）。
  clean: bool,
}

/// walker + 应用端（主线程）：按 DFS 顺序派发、按 DFS 顺序应用结果。
struct Driver<'a> {
  ctx: &'a Ctx,
  state: &'a Mutex<Shared>,
  cond: &'a Condvar,
  scope_dirs: &'a [String],
  scope_files: &'a [String],
  matches: Vec<ContentWalkFile>,
  /// rel → `matches` 下标（复刻 JS 的 `Map.set` 覆盖语义，见文件头第 14 条）。
  index: HashMap<String, usize>,
  /// 已经计入的命中总数（wire 保留数，不是真实总数）。
  kept_total: u64,
  /// 内容预算（`maxTotalHits` / `maxMatches`）触发的截断。
  truncated: bool,
  /// visited 预算触发的截断（与上面同口径：任一为真，结果里就是 true）。
  walk_truncated: bool,
  /// 整次退 JS。
  fallback: bool,
  visited: u64,
  /// 下一个要应用的结果下标。
  apply_at: usize,
  /// 已经停下（预算截断 / 退 JS）：不再派发、不再应用。
  stopped: bool,
}

impl<'a> Driver<'a> {
  fn new(
    ctx: &'a Ctx,
    state: &'a Mutex<Shared>,
    cond: &'a Condvar,
    scopes: &'a crate::ContentWalkScopes,
  ) -> Self {
    Self {
      ctx,
      state,
      cond,
      scope_dirs: &scopes.dirs,
      scope_files: &scopes.files,
      matches: Vec::new(),
      index: HashMap::new(),
      kept_total: 0,
      truncated: false,
      walk_truncated: false,
      fallback: false,
      visited: 0,
      apply_at: 0,
      stopped: false,
    }
  }

  /// 走完 / 走到截断点，然后把结果集按 UTF-16 码元序排好返回。
  fn run(&mut self) -> ContentWalkResult {
    self.walk();
    // 通知 worker：不会再派发了（早停时连 stop 一起置上）。
    {
      let mut guard = self.state.lock().expect("shared state poisoned");
      guard.walking_done = true;
      if self.stopped {
        guard.stop = true;
      }
    }
    self.cond.notify_all();
    if !self.stopped {
      // 正常走完（或 visited 截断）：把已派发的全部按序应用完。
      self.drain_all();
    }
    // 收工：worker 见 stop 立刻退出，scope 结束时自动 join。
    {
      let mut guard = self.state.lock().expect("shared state poisoned");
      guard.stop = true;
    }
    self.cond.notify_all();
    sort_utf16(&mut self.matches);
    ContentWalkResult {
      matches: std::mem::take(&mut self.matches),
      truncated: self.truncated || self.walk_truncated,
      fallback: self.fallback,
    }
  }

  /// 作用域文件先扫，然后按顺序走每个作用域目录（对齐 JS 的 walkRoots 顺序）。
  fn walk(&mut self) {
    let root = self.ctx.root.clone();
    // ── 作用域文件（JS 在 dir walk 之前逐个 scanFile，visited 各 +1）
    for file in self.scope_files {
      if self.stopped {
        return;
      }
      self.visited += 1;
      if self.visited > self.ctx.max_visited {
        self.walk_truncated = true;
        return;
      }
      let path = PathBuf::from(file);
      let Some(rel) = rel_of(&root, &path) else {
        self.fallback = true;
        return;
      };
      if self.chain_excluded(&path) {
        continue;
      }
      self.dispatch(path, rel);
    }
    // ── 作用域目录：dirs 为空且 files 为空时就是 root 自己（JS 的 walkRoots 逻辑）
    let mut roots: Vec<PathBuf> = Vec::new();
    if self.scope_dirs.is_empty() && self.scope_files.is_empty() {
      roots.push(root.clone());
    } else {
      for dir in self.scope_dirs {
        let path = PathBuf::from(dir);
        // JS 用 Set 去重
        if !roots.contains(&path) {
          roots.push(path);
        }
      }
    }
    let mut stack: Vec<Frame> = Vec::new();
    for dir in roots {
      if self.stopped {
        return;
      }
      let Some(rel_dir) = rel_of(&root, &dir) else {
        self.fallback = true;
        return;
      };
      // 作用域目录自己不被 `filter.excluded` 挡住（JS 的 walk(dir) 不看自己），但它的
      // 子项会被祖先判定挡住 —— 用 clean 标记复刻（子项照旧计 visited）。
      let clean = !self.chain_excluded(&dir);
      stack.clear();
      if let Some(entries) = read_level(&dir) {
        stack.push(Frame {
          dir,
          entries,
          next: 0,
          rel_dir,
          clean,
        });
      }
      self.dfs(&mut stack);
    }
  }

  /// 显式栈的深度优先前序遍历（顺序与 JS 的递归 walk 逐条一致）。
  fn dfs(&mut self, stack: &mut Vec<Frame>) {
    while let Some(top) = stack.len().checked_sub(1) {
      if self.stopped {
        return;
      }
      // 先在本块里把条目信息取成 owned 值，之后才能改 stack（借用冲突）。
      let mut bad_name = false;
      let picked = {
        let frame = &mut stack[top];
        if frame.next >= frame.entries.len() {
          None
        } else {
          let entry = &frame.entries[frame.next];
          frame.next += 1;
          match entry.file_name().to_str() {
            None => {
              bad_name = true;
              None
            }
            Some(name) => {
              let file_type = entry.file_type().ok();
              let rel = if frame.rel_dir.is_empty() {
                name.to_string()
              } else {
                format!("{}/{}", frame.rel_dir, name)
              };
              Some((name.to_string(), file_type, rel, frame.dir.clone(), frame.clean))
            }
          }
        }
      };
      if bad_name {
        // 非法 UTF-8 文件名：JS 侧拿到的是有损名字（路径与名字在这里无法同时对齐），
        // 保守整次退 JS（文件头第 12 条 a）。
        self.fallback = true;
        return;
      }
      let Some((name, file_type, rel, dir, clean)) = picked else {
        stack.pop();
        continue;
      };
      // 1) walk 循环的 visited（预算在跳过名检查之前）
      self.visited += 1;
      if self.visited > self.ctx.max_visited {
        self.walk_truncated = true;
        return;
      }
      // 2) 跳过名：大小写不敏感精确匹配，命中即不匹配不下降
      let name_lower = name.to_lowercase();
      if SKIP_DIR_NAMES.iter().any(|skip| *skip == name_lower) {
        continue;
      }
      // 3) 祖先里已经有被排除的名字：只计 visited（JS 在这里 continue）
      if !clean {
        continue;
      }
      let Some(kind) = file_type else {
        // 类型不可知（遍历途中被删）：JS 的 dirent 不会是目录也不会是文件/链接 → 什么都不做
        continue;
      };
      let absolute = dir.join(&name);
      if kind.is_dir() {
        // 真目录才下钻；`filter.excluded(absolute)` 只可能来自名字（祖先已 clean）
        if self.ctx.exclude.hit(&name, &name_lower) {
          continue;
        }
        if let Some(entries) = read_level(&absolute) {
          stack.push(Frame {
            dir: absolute,
            entries,
            next: 0,
            rel_dir: rel,
            clean: true,
          });
        }
      } else if kind.is_file() || kind.is_symlink() {
        // 4) scanFile 自己的 visited：文件被数第二次（报告 §6.4 第 5 条）
        self.visited += 1;
        if self.visited > self.ctx.max_visited {
          self.walk_truncated = true;
          return;
        }
        if self.ctx.exclude.hit(&name, &name_lower) {
          continue;
        }
        self.dispatch(absolute, rel);
      }
      // 其余类型（fifo / socket / 设备）：JS 的 isFile/isSymbolicLink 都为 false，忽略
    }
  }

  /// 「自己或某个祖先被排除」（只对作用域文件/目录用；walk 内部的祖先已 clean）。
  fn chain_excluded(&self, path: &Path) -> bool {
    if self.ctx.exclude.is_empty() {
      return false;
    }
    let mut current = Some(path);
    while let Some(item) = current {
      if item == self.ctx.root {
        // JS 的 excluded(root) 恒 false：祖先判定止于 root，root 自己不算
        break;
      }
      if let Some(name) = item.file_name() {
        let name = name.to_string_lossy();
        if self.ctx.exclude.hit(&name, &name.to_lowercase()) {
          return true;
        }
      }
      current = item.parent();
    }
    false
  }

  /// 派发一个候选文件；窗口满时先阻塞着把结果应用下去。
  fn dispatch(&mut self, path: PathBuf, rel: String) {
    if self.pending() >= WINDOW {
      // 把窗口压到一半：来回震荡的幅度小，也不会每个文件都等一次。
      self.drain_blocking(WINDOW / 2);
      if self.stopped {
        return;
      }
    }
    let index = {
      let mut guard = self.state.lock().expect("shared state poisoned");
      let index = guard.results.len();
      guard.results.push(None);
      guard.queue.push_back(Job {
        index,
        path,
        rel,
      });
      index
    };
    self.cond.notify_all();
    let _ = index;
    // 顺手把已经就绪的结果按序应用掉 —— 预算一达到就停（与 JS 的早停同位置）。
    self.drain_ready();
  }

  /// 已派发但还没应用的数量。
  fn pending(&self) -> usize {
    let guard = self.state.lock().expect("shared state poisoned");
    guard.results.len().saturating_sub(self.apply_at)
  }

  /// 取下一个结果；`blocking` 时等它出现。
  fn take_result(&mut self, blocking: bool) -> Option<Verdict> {
    let state = self.state;
    let cond = self.cond;
    let mut guard = state.lock().expect("shared state poisoned");
    loop {
      if self.apply_at < guard.results.len() {
        match guard.results[self.apply_at].take() {
          Some(verdict) => {
            self.apply_at += 1;
            return Some(verdict);
          }
          None => {
            if !blocking {
              return None;
            }
            guard = cond.wait(guard).expect("shared state poisoned");
            continue;
          }
        }
      }
      return None;
    }
  }

  /// 应用所有**已经就绪**的结果（不阻塞）。
  fn drain_ready(&mut self) {
    while !self.stopped {
      let Some(verdict) = self.take_result(false) else {
        return;
      };
      self.apply(verdict);
    }
  }

  /// 阻塞到 pending 降到 `target` 以下（窗口控制）。
  fn drain_blocking(&mut self, target: usize) {
    while !self.stopped && self.pending() > target {
      let Some(verdict) = self.take_result(true) else {
        return;
      };
      self.apply(verdict);
    }
  }

  /// 走完后把剩下的结果全部按序应用。
  fn drain_all(&mut self) {
    loop {
      if self.stopped {
        return;
      }
      let remaining = {
        let guard = self.state.lock().expect("shared state poisoned");
        self.apply_at < guard.results.len()
      };
      if !remaining {
        return;
      }
      let Some(verdict) = self.take_result(true) else {
        return;
      };
      self.apply(verdict);
    }
  }

  /// 应用一个文件的结果：预算记账与 JS 的 `scanFile` 后半段逐行一致。
  fn apply(&mut self, verdict: Verdict) {
    match verdict.kind {
      VerdictKind::Skipped => {}
      VerdictKind::Unsupported => {
        self.fallback = true;
        self.stopped = true;
      }
      VerdictKind::Scanned { count, mut hits } => {
        if count == 0 {
          // count 为 0 的文件不进结果集（JS 的 `if (count === 0) return`）
          return;
        }
        // 全局预算可能只够这个文件的一部分：诚实地切，`count` 保持真实总数。
        let remaining = self.ctx.max_total_hits.saturating_sub(self.kept_total);
        if (hits.len() as u64) > remaining {
          hits.truncate(remaining.min(usize::MAX as u64) as usize);
        }
        self.kept_total += hits.len() as u64;
        let file = ContentWalkFile {
          path: verdict.rel.clone(),
          count: count as f64,
          truncated: count > hits.len() as u64,
          hits,
        };
        match self.index.get(&verdict.rel).copied() {
          Some(slot) => self.matches[slot] = file,
          None => {
            let slot = self.matches.len();
            self.index.insert(verdict.rel, slot);
            self.matches.push(file);
          }
        }
        // 一达到预算就置位并停（`>=`，含刚刚填满那个文件）
        if self.kept_total >= self.ctx.max_total_hits {
          self.truncated = true;
        }
        if (self.matches.len() as u64) >= self.ctx.max_matches {
          self.truncated = true;
        }
        if self.truncated {
          self.stopped = true;
        }
      }
    }
  }
}

/// JS `Array.prototype.sort()` 的比较口径：UTF-16 码元序（文件头第 13 条）。
fn sort_utf16(files: &mut [ContentWalkFile]) {
  files.sort_by(|left, right| left.path.encode_utf16().cmp(right.path.encode_utf16()));
}
