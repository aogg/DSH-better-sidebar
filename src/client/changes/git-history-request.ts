/**
 * The 「查看 Git 历史」 hand-off: the meta patch that asks the changes tab to
 * switch to its git lens and filter the history to one path.
 *
 * Why it is its own module (and not part of changes/ChangesTab.tsx): the
 * caller is the FILES window (EditorHost's file-tree context menu), which
 * lives in its own lazy chunk — importing this one function from the changes
 * tab dragged that tab's whole tree (GitLens / DiffPane / the diff stack /
 * changes.module.css) into the files chunk's closure, i.e. both chunks would
 * ship the changes page and the file window would pull it in on first open.
 * This module imports NOTHING, so each side inlines a few hundred bytes.
 *
 * The seq makes every request distinguishable from the tab's own meta writes
 * (lens picks, pane heights), so re-opening the SAME path still re-arms the
 * git lens. Only the files window writes it; the changes tab only reads
 * `meta.gitPathFilterSeq` — so a page-private counter is enough (a chunk
 * bundle's copy of this module has exactly one writer).
 * @module dsh-better-sidebar/changes/git-history-request
 */

/** The meta patch a git-history request rides in on. */
export interface GitHistoryRequestMeta {
  lens: 'git'
  gitPathFilter: string
  gitPathFilterSeq: number
}

/** Monotonic request number, shared by every request of this page. */
let gitPathFilterSeqCounter = 0

/**
 * The meta patch that delivers one 「查看 Git 历史」 request to the changes
 * tab: switch to the git lens and filter its history to `path` (a directory
 * pathspec covers the whole subtree — git's own rule).
 * @param path - the absolute path (file or directory) the tree row names.
 */
export function gitHistoryRequestMeta(path: string): GitHistoryRequestMeta {
  gitPathFilterSeqCounter += 1
  return { lens: 'git', gitPathFilter: path, gitPathFilterSeq: gitPathFilterSeqCounter }
}
