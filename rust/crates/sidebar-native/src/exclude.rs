//! 排除名单匹配（`src/exclude-patterns.ts` 的原生子集）。
//!
//! 边界在 TS 侧划清，Rust 不猜语法：只有「纯字面名字、不含任何通配符」的
//! 模式集合才会被传进来（`ExcludeMatcher.wildcard === false` 的那一种，
//! 由 `src/fs-search.ts` 判定并拒绝其余情形，见那里的 `literalExcludeNames`）。
//! 所以这里只需要做**精确名字比较**：
//!
//! - POSIX：区分大小写（JS 侧 `globToRegExp(body, false)` 的 regex 没有 `i`）；
//! - Windows：不区分大小写（JS 侧 `globToRegExp(body, true)` 带 `i`）。
//!
//! 语义与 JS 的 `probe(entryPath, name)` 完全相同：命中即**不匹配也不下降**，
//! 调用点在 `walk.rs` 里紧跟跳过名检查之后（顺序也照 JS 抄）。
pub struct ExcludeSet {
  /// Windows 下这里存的是小写化后的模式；POSIX 下是原样模式。
  names: Vec<String>,
}

impl ExcludeSet {
  pub fn new(patterns: &[String]) -> Self {
    if cfg!(windows) {
      Self {
        names: patterns.iter().map(|name| name.to_lowercase()).collect(),
      }
    } else {
      Self {
        names: patterns.to_vec(),
      }
    }
  }

  /// 集合为空时所有判定都短路（内容搜索每条路径都会问一次，空集合是常态）。
  pub fn is_empty(&self) -> bool {
    self.names.is_empty()
  }

  /// `name` 是条目原样名字，`name_lower` 是调用点已经算好的 `to_lowercase()`
  /// 结果（避免每个条目为了 Windows 的大小写不敏感再折叠一次）。
  pub fn hit(&self, name: &str, name_lower: &str) -> bool {
    if self.names.is_empty() {
      return false;
    }
    let candidate = if cfg!(windows) { name_lower } else { name };
    self.names.iter().any(|pattern| pattern == candidate)
  }
}
