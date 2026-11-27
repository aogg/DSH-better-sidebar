//! 整树文件名 walk —— `src/fs-search.ts:180 searchFilesPlain` 的 Rust 等价实现。
//!
//! **这是逐行等价实现，不是「差不多的快速版」**：结果必须与 JS walk 的
//! `matches`（逐元素逐顺序）、`dirs`、`truncated` 完全一致，否则侧边栏会出现
//! 「同一棵树上原生和 JS 给出不同列表」。对齐点逐条列在下面，改动前先读 JS。
//!
//! 1. `needle = query.trim().toLowerCase()`；空 needle 直接返回空结果。
//! 2. 预算检查**在跳过名检查之前**：每访问一个条目 `visited += 1`，`visited >
//!    maxVisited` 立刻 `truncated = true` 并结束整个 walk（被计数的这个条目
//!    本身既不算匹配、也不再下钻）。
//! 3. `SKIP_DIR_NAMES` 是大小写不敏感的**精确**匹配（`name.toLowerCase()`），
//!    命中即不匹配、不下降。名单与 JS 的 `SEARCH_SKIP_DIRS` 逐条相同。
//! 4. 用户排除名单（`exclude_names`，只含字面名字，见 exclude.rs）在跳过名之后
//!    检查，命中同样不匹配不下降。
//! 5. 命中判定：名字模式比 `name.toLowerCase().includes(needle)`；带分隔符的
//!    路径片段模式比 `relativePath.toLowerCase().includes(pathNeedle)`
//!    （`pathNeedle` 是 needle 把 '/' 换成平台 sep 的结果，与 JS 的那两行一致）。
//! 6. 命中后先记 `matches`，再判断是否是目录（真目录 → 是；符号链接 → stat
//!    跟随一次，见 `is_directory_entry`），是目录才记 `dirs`；**然后**才检查
//!    `matches.length >= maxMatches`（所以刚好把预算用光的那个目录命中同时
//!    出现在 matches 和 dirs 里）。
//! 7. 只下钻「真目录且不是符号链接」的条目（符号链接目录可能指回上层，成环）。
//! 8. **每层保持 `fs::read_dir` 的 getdents 原序，绝不排序。** JS 那边是
//!    `for await (const dirent of await opendir(dir))` —— `fs.opendir` 的迭代器
//!    直接吐 getdents 的结果（实测：同一层按 zz-hit → mid-hit.txt → mm-hit →
//!    aa-hit 创建，`opendir` 给出同一顺序，`readdir` 给出 aa-hit → mid-hit.txt →
//!    mm-hit → zz-hit），只有 `fs.readdir` 才走 libuv 的 `scandir` + `alphasort`
//!    把名字排好（报告 §6.4 第 1 条说的是 `readdir`，曾经的注释把它当成了
//!    `opendir`，于是这里多排了一次序 —— 那是错的）。Rust 的 `fs::read_dir`
//!    同样是 getdents 原序，所以两边**天然同序**。
//!    为什么排序是**真 bug**而不是「顺手对齐」：遍历顺序决定 `maxVisited` /
//!    `maxMatches` 的**截断点**，排过序的截断点会落在另一批条目上，于是截断时
//!    命中的集合与 JS 不是「顺序不同」而是「内容不同」。P2 的 `content.rs` 第 6 条
//!    是同一个结论（那边一开始就没排，本文件照它改）。
//! 9. 结果**仍然是有序的**：全部收完之后按 `sort_utf16`（UTF-16 码元序，等价于
//!    JS 的 `Array.prototype.sort()`）排 `matches` / `dirs`。遍历顺序只影响**截断
//!    到哪些条目**（第 8 条），不影响最终列表的顺序 —— 最终顺序由这一条统一负责。
//!    Rust `String` 的 `Ord` 是 UTF-8 字节序，非 ASCII 上两者不同（U+FF01 与
//!    U+1F600 这类就会翻面），所以必须显式按 UTF-16 排，且排序发生在换成 '/'
//!    分隔符**之前**（JS 也是先 `sort()` 再 `normalize()`）。
//! 10. 读不了的层整层跳过、不失败整次搜索（JS 的 `opendir(...).catch(() =>
//!     undefined)`)。
//! 11. **大小写折叠守卫（`fallback_required`）**：`to_lowercase()` 的表是随 Unicode
//!    版本走的 —— 本机对拍发现 rustc 1.100 的表是 Unicode 16、Node 24 的 ICU 是
//!    15.1，全码点有 **20 个**码点两侧折叠结果不同（U+A7DD / U+A7E2 / U+AB6C /
//!    U+AB6D / U+1DF40 等，Rust 会折叠而 ICU 不折叠）。这会让含这些字符的文件名
//!    在两侧命中集不同。判据与 `content.rs::fold_risky` 完全一致（同一份表事实，
//!    只是这里作用在**文件名/查询串**上）：扫到「非 ASCII 且 `to_lowercase()`
//!    不是它自己」的字符，就把整次 walk 判为**不可信** —— 清空结果、置
//!    `fallback_required = true` + 原因，由 TS 侧 `src/fs-search.ts` 原样改跑
//!    JS walk。**绝不允许把质量可疑的结果直接交给调用方。**
//!
//!    代价（明确接受）：含**非 ASCII 大写字母/带大小写映射字母**的文件名（`Ärger.txt`、
//!    `ÜBUNG/`）会让该次搜索退回 JS —— 这类名字少见，用这一点点保守换「结果永不与
//!    JS 分叉」。纯 ASCII、CJK、emoji、小写重音字母（`ärger.txt`）、全角无大小写
//!    字符（`！`）两侧折叠都是恒等变换，不受影响，照常走原生。
//!
//! 为什么用**显式栈迭代**而不是递归：release profile 里 `panic = "abort"`（见
//! Rust 工作区 Cargo.toml），深目录树递归栈溢出会直接 abort 掉整个 DSH host
//! 进程；JS 那边的递归是异步的、在堆上，几千层也不会崩。迭代版没有这个风险，
//! 遍历顺序仍是 JS 的深度优先前序（进入目录后立刻处理它的子项）。

use std::fs;
use std::path::{Path, PathBuf};

use napi::bindgen_prelude::*;

use crate::exclude::ExcludeSet;
use crate::NameWalkResult;

/// `node:path` 的 `sep`：POSIX '/'、Windows '\\'。相对路径与路径片段匹配都用它
/// 拼装（与 JS 的 `` `${relDir}${sep}${name}` `` 一致），出口再换成 '/'。
const SEP: char = std::path::MAIN_SEPARATOR;

/// `src/search-engines.ts` 的 `SKIP_DIR_NAMES`（24 条），**逐条照抄**。
/// 任何一侧增删都要同步另一侧，否则同名目录会在一侧被跳过、另一侧被下钻。
pub(crate) const SKIP_DIR_NAMES: &[&str] = &[
  ".git",
  "node_modules",
  ".pnpm-store",
  ".yarn",
  ".turbo",
  ".turbopack",
  ".next",
  ".nuxt",
  ".output",
  ".cache",
  ".parcel-cache",
  "coverage",
  "dist",
  "build",
  "out",
  ".worktrees",
  ".worktree",
  "target",
  "venv",
  ".venv",
  "__pycache__",
  ".umi",
  ".umi-production",
  ".dumi",
];

/// napi 的异步任务载体：`compute()` 在线程池里跑完整棵树，事件循环不被占住。
pub struct NameWalkTask {
  root: String,
  query: String,
  max_visited: f64,
  max_matches: f64,
  exclude_names: Vec<String>,
}

impl NameWalkTask {
  pub fn new(
    root: String,
    query: String,
    max_visited: f64,
    max_matches: f64,
    exclude_names: Vec<String>,
  ) -> Self {
    Self {
      root,
      query,
      max_visited,
      max_matches,
      exclude_names,
    }
  }
}

#[napi]
impl Task for NameWalkTask {
  type Output = NameWalkResult;
  type JsValue = NameWalkResult;

  fn compute(&mut self) -> Result<Self::Output> {
    Ok(name_walk(
      &self.root,
      &self.query,
      self.max_visited,
      self.max_matches,
      &self.exclude_names,
    ))
  }

  fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
    Ok(output)
  }
}

/// walk 的运行态：所有计数器都在这一个结构里，等价于 JS 里的闭包变量。
struct State {
  /// `query.trim().to_lowercase()`
  needle: String,
  /// 有值 = 走「路径片段」语义（值为 needle 把 '/' 换成 SEP 的结果）
  path_needle: Option<String>,
  exclude: ExcludeSet,
  /// 内部用 SEP 分隔；出口才换成 '/'
  matches: Vec<String>,
  dirs: Vec<String>,
  visited: usize,
  max_visited: f64,
  max_matches: f64,
  truncated: bool,
  /// 折叠守卫（文件头第 11 条）触发时的原因；`Some` = 这次 walk 的结果一律丢弃，
  /// 由调用方改跑 JS。
  fallback_reason: Option<&'static str>,
}

/// walk 的一层：目录自身路径 + 该层的 `read_dir` 原序条目 + 下一个待处理下标 +
/// 该目录的 root 相对路径（'' 表示 root 本身）。
struct Frame {
  dir: PathBuf,
  entries: Vec<fs::DirEntry>,
  next: usize,
  rel: String,
}

fn name_walk(
  root: &str,
  query: &str,
  max_visited: f64,
  max_matches: f64,
  exclude_names: &[String],
) -> NameWalkResult {
  // JS 的 needle：trim + 全量 Unicode 小写（**不能用 to_ascii_lowercase**：
  // 那样 `Ä` / `ß` 这类名字在原生侧与 JS 侧会得到不同的命中集合）。
  let needle = query.trim().to_lowercase();
  if needle.is_empty() {
    return NameWalkResult {
      matches: Vec::new(),
      dirs: Vec::new(),
      truncated: false,
      fallback_required: false,
      fallback_reason: None,
    };
  }
  // 查询串自己就带「Rust 会折叠的非 ASCII 字符」：needle 的第一步折叠就可能与 JS
  // 分叉，连树都不用走（文件头第 11 条）。
  if fold_risky(query.trim()) {
    return fallback_result(None, "query carries a non-ASCII case-folded character");
  }
  let path_needle = if has_separator(&needle) {
    Some(needle.replace('/', &SEP.to_string()))
  } else {
    None
  };

  let mut state = State {
    needle,
    path_needle,
    exclude: ExcludeSet::new(exclude_names),
    matches: Vec::new(),
    dirs: Vec::new(),
    visited: 0,
    max_visited,
    max_matches,
    truncated: false,
    fallback_reason: None,
  };
  walk(Path::new(root), &mut state);
  // 折叠守卫命中：结果一律不返回（TS 侧改跑 JS walk），绝不把可疑结果交出去。
  if let Some(reason) = state.fallback_reason {
    return fallback_result(Some(state.truncated), reason);
  }
  // 先排序（用 SEP 拼的形态，和 JS 一致），再换成 '/' 出口。遍历顺序是 getdents
  // 原序（第 8 条），最终顺序只由这里负责（第 9 条）。
  sort_utf16(&mut state.matches);
  sort_utf16(&mut state.dirs);
  NameWalkResult {
    matches: state.matches.iter().map(|path| normalize(path)).collect(),
    dirs: state.dirs.iter().map(|path| normalize(path)).collect(),
    truncated: state.truncated,
    fallback_required: false,
    fallback_reason: None,
  }
}

/// 「这次别用原生」的空结果：`matches` / `dirs` 一律清空（不留半份可疑结果），
/// 只有 `fallback_required` + `fallback_reason` 说明原因。
fn fallback_result(truncated: Option<bool>, reason: &str) -> NameWalkResult {
  NameWalkResult {
    matches: Vec::new(),
    dirs: Vec::new(),
    truncated: truncated.unwrap_or(false),
    fallback_required: true,
    fallback_reason: Some(reason.to_string()),
  }
}

/// 单个字符是否**可能**在两侧的折叠表上给出不同结果：非 ASCII 且 `to_lowercase()`
/// 不是它自己（判据与 `content.rs::fold_risky` 逐字相同，见文件头第 11 条）。
fn fold_risky_char(ch: char) -> bool {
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
}

/// 一段文本里是否有折叠表风险的字符。纯 ASCII 先走一次快速通道：绝大多数名字与
/// 查询都落在这一支，不该为守卫付 `to_lowercase()` 的钱。
fn fold_risky(text: &str) -> bool {
  if text.is_ascii() {
    return false;
  }
  text.chars().any(fold_risky_char)
}

/// 平台自己的分隔符：POSIX 只有 '/'，Windows 两种拼法都算（对齐
/// `src/fs-search.ts` 的 `SEPARATOR_RE`）。
fn has_separator(query: &str) -> bool {
  if cfg!(windows) {
    query.contains('/') || query.contains('\\')
  } else {
    query.contains('/')
  }
}

/// 把 SEP 换成 '/'：客户端自己往 cwd 上 join，因此每条平台都用 '/' 作为出口形态
/// （JS 的 `path.split(sep).join('/')`）。
fn normalize(path: &str) -> String {
  if SEP == '/' {
    path.to_string()
  } else {
    path.replace(SEP, "/")
  }
}

/// JS `Array.prototype.sort()` 的比较口径：UTF-16 码元序。
fn sort_utf16(paths: &mut [String]) {
  paths.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
}

/// 读一层，**保持 getdents 原序**。`None` = 打不开（权限不足等）：调用方整层跳过，
/// 不失败整次搜索，对齐 JS 的 `await opendir(dir).catch(() => undefined)`。
///
/// 这里**没有** `sort_by`，而且是永久性的：JS 用 `fs.opendir`（getdents 原序），
/// 排了序会让 `maxVisited` / `maxMatches` 的截断点落到另一批条目上（文件头第 8 条）。
/// 想「让结果稳定」请改出口的 `sort_utf16`，别在这里排。
fn read_level(dir: &Path) -> Option<Vec<fs::DirEntry>> {
  let level = fs::read_dir(dir).ok()?;
  Some(level.filter_map(|item| item.ok()).collect())
}

/// 命中条目是否是**目录**（对齐 JS `isDirectoryEntry`）：真目录直接是；符号
/// 链接跟随一次 stat（指向目录的链接也是目录行，因为 `fs.read` 会拒绝它）；
/// stat 失败的链接当普通条目。
///
/// 这里 `map(...).unwrap_or(false)` 是**照抄 JS 的行为**（`stat(...).catch(() =>
/// undefined)` → `info?.isDirectory() === true`），不是吞异常：坏链接在 JS
/// 侧同样只是「不算目录」，不影响它作为匹配项出现。
fn is_directory_entry(path: &Path, file_type: fs::FileType) -> bool {
  if file_type.is_dir() {
    return true;
  }
  if !file_type.is_symlink() {
    return false;
  }
  fs::metadata(path)
    .map(|meta| meta.is_dir())
    .unwrap_or(false)
}

/// 深度优先、前序遍历整棵树（与 JS 的递归 walk 顺序一致），用显式栈实现。
fn walk(root: &Path, state: &mut State) {
  let mut stack: Vec<Frame> = Vec::new();
  match read_level(root) {
    Some(entries) => stack.push(Frame {
      dir: root.to_path_buf(),
      entries,
      next: 0,
      rel: String::new(),
    }),
    // 根都打不开：与 JS 一样返回空结果（truncated 保持 false）。
    None => return,
  }

  while let Some(top) = stack.len().checked_sub(1) {
    if state.truncated {
      break;
    }
    // 1) 取下一个条目。borrow 只活在这个块里，后面才能 push 下一层。
    let picked = {
      let frame = &mut stack[top];
      if frame.next >= frame.entries.len() {
        None
      } else {
        let entry = &frame.entries[frame.next];
        frame.next += 1;
        let name = entry.file_name().to_string_lossy().into_owned();
        // 与 JS 相同的拼法：relDir === '' ? name : `${relDir}${sep}${name}`
        let rel = if frame.rel.is_empty() {
          name.clone()
        } else {
          format!("{}{}{}", frame.rel, SEP, name)
        };
        // file_type() 失败（几乎只有条目在遍历途中被删）当「既非目录也非链接」
        // 处理：条目本身照常参与匹配，只是不下钻 —— 与 dirent 类型不可知时
        // JS 侧的行为一致。
        Some((name, rel, entry.file_type().ok()))
      }
    };
    let Some((name, rel, file_type)) = picked else {
      stack.pop();
      continue;
    };

    // 0) 折叠守卫（文件头第 11 条）：这个名字里出现「Rust 会折叠的非 ASCII 字符」，
    //    说明这次的大小写不敏感匹配可能与本机 Node 的 ICU 给出不同命中集 —— 立刻
    //    停，把整次 walk 判为不可信（结果一律不返回，TS 侧改跑 JS）。
    //    放在预算之前：已经决定退 JS 了，再算 visited 没有意义。
    if fold_risky(&name) {
      state.fallback_reason = Some("a visited name carries a non-ASCII case-folded character");
      break;
    }

    // 2) 预算（在跳过名检查之前，见文件头第 2 条）。
    state.visited += 1;
    if state.visited as f64 > state.max_visited {
      state.truncated = true;
      break;
    }

    // 3) 噪声目录名：大小写不敏感精确匹配，命中即不匹配、不下降。
    let name_lower = name.to_lowercase();
    if SKIP_DIR_NAMES.iter().any(|skip| *skip == name_lower) {
      continue;
    }

    // 4) 用户的字面量排除名单（不含通配符，语义由 TS 侧保证）。
    if state.exclude.hit(&name, &name_lower) {
      continue;
    }

    // 5) 命中判定。
    let hit = match &state.path_needle {
      Some(path_needle) => rel.to_lowercase().contains(path_needle.as_str()),
      None => name_lower.contains(&state.needle),
    };
    if hit {
      state.matches.push(rel.clone());
      let child_path = stack[top].dir.join(&name);
      let is_dir_entry = match file_type {
        Some(kind) => is_directory_entry(&child_path, kind),
        None => false,
      };
      if is_dir_entry {
        state.dirs.push(rel.clone());
      }
      // 6) 预算用完就截断（含刚推进来的这一条，与 JS 的 `>=` 一致）。
      if state.matches.len() as f64 >= state.max_matches {
        state.truncated = true;
        break;
      }
    }

    // 7) 只下钻真目录、且不是符号链接（cycle safety）。
    let descend = match file_type {
      Some(kind) => kind.is_dir() && !kind.is_symlink(),
      None => false,
    };
    if descend {
      let child_path = stack[top].dir.join(&name);
      if let Some(entries) = read_level(&child_path) {
        stack.push(Frame {
          dir: child_path,
          entries,
          next: 0,
          rel,
        });
      }
    }
  }
}
