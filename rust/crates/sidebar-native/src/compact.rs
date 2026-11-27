//! 宽目录层的批量 compact 探测 —— `src/fs-tree.ts:342 hasSingletonChild` 的
//! Rust 等价实现：一次调用处理整层目录行，内部用 `std::thread` 手写并行。
//!
//! **逐行等价，不是「差不多的快速版」**：同一层、同一份排除名单，两条路径
//! 必须给出逐行相同的 `compact` 标记。语义对齐点（改动前先读 JS）：
//!
//! 1. 只看 `is_dir && !broken` 的行 —— 这个筛选在 TS 侧完成（`probeCompactRows`
//!    先按同样的条件挑行），传进来的每一条都要探测。返回数组与入参**按下标
//!    严格对应**：结果预分配成定长 Vec，每个线程只写自己那一段，写完才返回。
//! 2. 读目录失败（权限、不存在、遍历中途条目被删）一律 `false`，绝不向上抛：
//!    JS 的 `opendir(...)` 和 `level.read()` 抛错都被同一个 catch 收成 false。
//! 3. POSIX 隐藏项（名字以 '.' 开头）不计，且**先于**排除名单判断（顺序照抄 JS）。
//! 4. 用户的排除名单不计，只接受纯字面名字（`exclude.rs`；大小写语义按平台，
//!    与 JS 编译出来的 matcher 一致）。
//! 5. 恰好一个「有效子项」才算 compact；读到第二个立刻 false（JS 也是提前 return）。
//! 6. 唯一子项是**符号链接**则 false：`DirEntry::file_type()` 不跟随链接，与
//!    `Dirent::isSymbolicLink()` 同口径（自指链接会让客户端折叠不停）。
//!
//! ## 为什么这里**不**像 walk.rs 那样显式按字节排序
//!
//! walk 必须排序，是因为 `maxVisited` 的截断点依赖遍历顺序；这里的输出是一个
//! 布尔值，判据只有「有效子项的数量」，与顺序无关。排序既白烧 CPU，又会把
//! 这个批量探测的收益吃掉一大块（6 000 层排序是 O(n log n) 的额外工作），
//! 所以故意不做 —— 这是与 walk 不同的取舍，不是漏了。
//!
//! ## 线程模型
//!
//! 不引第三方线程池：每次调用把 `paths` 切成 `min(threads, 8, paths.len())` 段，
//! 用 `std::thread::scope` 起相同数量的短命线程（作用域借用，不 clone 路径
//! 数组）。批次的寿命只有几毫秒，池化省下的创建成本抵不过复杂度。

use std::fs;

use napi::bindgen_prelude::*;

use crate::exclude::ExcludeSet;

/// 线程数硬顶 8。
///
/// 实测（报告 §5.1）：同一个 6 000 目录 + 4 000 文件的整层，4/8/16 线程分别是
/// 13.84 / 14.77 / 15.73 ms —— 8 是拐点，再往上撞的是文件系统元数据吞吐上限，
/// 多出来的线程只多付线程栈与调度。仅探测的形态是单线程 15.91 ms → 8 线程
/// 7.96 ms（3.2×），16 线程没有增益。
///
/// TS 侧同样传 `min(8, availableParallelism())`；这里的 clamp 是第二道保险，
/// 防止调用方传 0 / 超大值把一次普通列举变成线程风暴。
pub const MAX_THREADS: u32 = 8;

/// napi 的异步任务载体：`compute()` 在线程池里跑完这层探测，事件循环不被占住。
pub struct CompactProbeTask {
  paths: Vec<String>,
  exclude_names: Vec<String>,
  threads: u32,
}

impl CompactProbeTask {
  pub fn new(paths: Vec<String>, exclude_names: Vec<String>, threads: u32) -> Self {
    Self {
      paths,
      exclude_names,
      threads,
    }
  }
}

#[napi]
impl Task for CompactProbeTask {
  /// 与入参一一对应的布尔数组，`true` = 该目录恰好一个有效子项。
  type Output = Vec<bool>;
  type JsValue = Vec<bool>;

  fn compute(&mut self) -> Result<Self::Output> {
    Ok(compact_probe(&self.paths, &self.exclude_names, self.threads))
  }

  fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
    Ok(output)
  }
}

/// 批量探测：`verdicts[i]` 是 `paths[i]` 的结论，顺序与入参严格对应。
pub fn compact_probe(paths: &[String], exclude_names: &[String], threads: u32) -> Vec<bool> {
  let mut verdicts = vec![false; paths.len()];
  if paths.is_empty() {
    return verdicts;
  }
  let exclude = ExcludeSet::new(exclude_names);
  // 线程数不超过条目数：6000 条路径、8 线程没问题，但 3 条路径起 8 个线程
  // 纯属浪费 —— 空闲线程照样要付创建成本。
  let workers = (threads.clamp(1, MAX_THREADS) as usize).min(paths.len());
  let chunk = (paths.len() + workers - 1) / workers;
  std::thread::scope(|scope| {
    // `chunks` / `chunks_mut` 切出来的段两两对应，各线程写自己那段，
    // 没有任何共享可变状态，所以不需要锁，也不会串行化。
    for (path_chunk, verdict_chunk) in paths.chunks(chunk).zip(verdicts.chunks_mut(chunk)) {
      let exclude = &exclude;
      scope.spawn(move || {
        for (path, verdict) in path_chunk.iter().zip(verdict_chunk.iter_mut()) {
          *verdict = has_singleton_child(path, exclude);
        }
      });
    }
  });
  verdicts
}

/// `dir` 是否恰好只有一个**有效**子项，且那一个不是符号链接。
///
/// 任何读失败都返回 `false`（见文件头第 2 条）—— 读不了的层不折叠，与 JS 一样。
fn has_singleton_child(dir: &str, exclude: &ExcludeSet) -> bool {
  let level = match fs::read_dir(dir) {
    Ok(level) => level,
    Err(_) => return false,
  };
  // 只记「那一个有效子项的类型」，不记整个 DirEntry：JS 最后只用到
  // `isSymbolicLink()`，这里同样只需要 FileType。
  let mut only: Option<fs::FileType> = None;
  for item in level {
    // 遍历中途单条出错：JS 的 `level.read()` 会让整个循环 reject → catch → false，
    // 所以这里也直接放弃整次探测（不是跳过这一条继续数）。
    let entry = match item {
      Ok(entry) => entry,
      Err(_) => return false,
    };
    // 文件名按 UTF-8 有损解码：非法字节变成 U+FFFD（与 Node 的 dirent 名字
    // 同口径），`.` 开头的判断不受影响。
    let name = entry.file_name().to_string_lossy().into_owned();
    if name.starts_with('.') {
      continue;
    }
    // exclude.rs 的 `hit` 在 POSIX 上用原名、Windows 上用 lowercase；
    // 小写化只为 Windows 那条分支准备（名字很短，且每条目录最多算两次）。
    let name_lower = name.to_lowercase();
    if exclude.hit(&name, &name_lower) {
      continue;
    }
    if only.is_some() {
      // 第二个有效子项：JS 在这里立刻 false，不再读剩余条目。
      return false;
    }
    // file_type() 失败意味着条目在遍历途中消失 —— 与 JS 抛错 → false 同一结局。
    match entry.file_type() {
      Ok(kind) => only = Some(kind),
      Err(_) => return false,
    }
  }
  match only {
    // 一个有效子项都没有（空目录 / 全是隐藏项 / 全被排除）→ 不折叠。
    None => false,
    // 符号链接子项永远不算：客户端会沿 compact 链预展开，自指链接会折不停。
    Some(kind) => !kind.is_symlink(),
  }
}
