# 高频 git 只读改进程内直读（纯 JS，无原生模块）

**日期**：2026-11-27
**状态**：已实现（本轮只做「高频/廉价/只读」四项；其余全部保留 git 子进程）
**范围**：`src/git-data.ts`（新增）+ `src/git.ts` / `src/git-cache.ts` / `src/config.ts` / `src/index.ts`（接线）
**测量环境**：Debian 12 容器 / linux-x64 / Node v24.22.2 / 10 核；git 2.39.5；被测三仓 `DSH-better-sidebar`、`my-ai`、`dsh-im`（.git 分别为 15 MB / 79 MB / 283 MB）
**原始数据**：`.dsh/tmp/bench-git-data-result.json`（200 样本 × 双模式）、`.dsh/tmp/bench-git-data.mjs`（脚本）；对拍套件 `tests/git-data.spec.ts`（104 例）

---

## 1. 一句话结论

**这四项每次请求都要 spawn 一个 `git`（17–38 ms，且 HEAD 守卫是「每条被缓存的读都要付一次」），答案却只是 `.git/HEAD`、一个 ref 文件、`packed-refs` 里几十个字节。改成进程内 2–4 次 `readFile` 后实测 27–49×、spawn 全部归零，且语义由「直读答不上来就交回原 CLI」保证逐字节不变。**

为什么只做这四项：另一插件的实测报告（`dsh-git-idea/.dsh/tmp/isogit-probe/report.md`）把 git 读分成两类——**「引用 / HEAD / 提交元数据 / 树与 blob 直读」值得换（25–100×）**；**`status` 整树、`diff`/`show`/`blame`、`worktree` 创建、`submodule`、`stash`、`merge` 冲突、所有网络操作必须继续走 CLI**（iso 包在大仓上慢一个数量级，且有语义硬伤：跳过 `skip-worktree`、不认 linked worktree、stash 写不进 reflog、冲突态留不下 `MERGE_HEAD`）。本轮的边界与那份结论一致，只取第一类里**不需要对象库**的部分。

---

## 2. 为什么不走原生（napi-rs / 不加依赖）

1. **收益与形态不匹配**：原生模块赢在「一次调用摊薄整棵树的系统调用」（目录遍历、批量 compact 探测、内容搜索兜底），本仓库那份 `2026-11-26-napi-rs-native-perf-plan.md` 也是这么划的。而这一层的耗时**不是**系统调用，是 `git` 进程自身的启动 + 仓库初始化（~18 ms），读的字节数是几十个。
2. **依赖成本**：原生意味着每个平台一份 `.node`、ABI 与 Node 版本绑定、CI 交叉编译、安装脚本、Windows 上的 ConPTY 式坑；纯 JS 只需 `node:fs`。本仓库 `package.json` 的 `files`/`engines`（`node >= 20`）与「没有 Rust 的机器照样 build」的现有约定都不必改。
3. **一个纯 JS 的接包路径已经留好**：本层第一层就是「可选 provider」注入点（见 §4），以后要接 `isomorphic-git` 之类**纯 JS** 包是一行；要接原生实现也可以同样挂在 provider 上，而调用方（`git.ts` / `git-cache.ts`）一个字都不用改。
4. **风险面**：直读写错一个字节，面板就可能显示错的分支/仓库。因此本层的设计目标不是「快」，而是**「只在能给出与 git 完全相同答案时才回答」**，其余一律让位（§5）。原生实现同样逃不掉这条，且更难在测试里对拍。

---

## 3. 直读边界

### 3.1 做了（四项，全部只读）

| 能力 | 原命令 | 现在读什么 | 接线点 |
|---|---|---|---|
| HEAD → oid | `rev-parse HEAD` | `.git/HEAD`（oid 或 `ref: refs/heads/x`）→ loose ref 文件，退 `packed-refs` | `src/git-cache.ts` 的 `headOf()` |
| 当前分支 | `rev-parse --abbrev-ref HEAD` | `.git/HEAD` → 短名（`refs/heads/` 去掉）/ detached = `'HEAD'` | `src/git.ts` `currentBranch()` |
| 仓库发现 | `rev-parse --is-inside-work-tree` / `--show-toplevel` | 自 cwd 向上找 `.git`（目录或 `gitdir:` 文件），校验 HEAD+objects+refs，`realpath` 出根 | `src/git.ts` `isGitRepo()` / `directRepoRoot()` / `directChildRepoRoot()` |
| 本地分支列表 | `for-each-ref --format=%(refname:short) refs/heads` | `refs/heads/**` + `packed-refs`，按**字节序**排（= git 的 `strcmp` 序） | `src/git.ts` `localBranchNames()` ← `branches()` |

### 3.2 明确没做（继续 CLI，逐条给原因）

| 保留 CLI 的能力 | 原因 |
|---|---|
| `status` / `statusPaths`（整树工作区状态） | 要扫工作区 + 读索引；iso 实测 10 万文件 22 s vs CLI 0.2 s，且跳过 `skip-worktree`、忽略 split/sparse index。**不是元数据读**。 |
| `diff` / `diffRange` / `diffHead` / `show` / `commitDiff` | 要么逐行 diff（对象库 + 算法），要么读 blob；iso 干脆没有 diff API。 |
| `log` / `blame` | 要遍历提交图与对象库；iso 深历史反而更慢（2000 深：229 ms vs 50 ms）。`blame` 无 API。 |
| `worktree` 一切（`list` / 创建 / 锁定） | 读 `worktree list` 是 CLI 里最省事的一条；写操作更不可能。iso 读 CLI 建的 linked worktree 结果是错的（实测干净 worktree 报 4 个文件变更）。 |
| `submodule` | iso 明确不支持（`160000` 条目返回 null）。 |
| `stash` / `merge` 冲突态 / `apply` / `revert` / `cherry-pick` / `stage` / `commit` / `checkout` / `push` / `pull` / 一切网络 | 写操作与网络：凭据助手、SSH、`GIT_TERMINAL_PROMPT` 语义都在 CLI 里；stash 混用会「吞掉」用户改动；冲突态在 iso 下留不下 `MERGE_HEAD`。 |
| 远端 `ssh://` 工作区的一切 git | 本地进程看不到远端 `.git`（dsh-ssh-workspace 的边界）；直读层对 `ssh://` 一律让位，仍走远端 CLI 通道。 |
| `check-ignore` / `ls-files` / `rev-list` 等 | 不属本轮范围，且（除 `ls-files` 的忽略列表外）都不是「读一个小文件」的形态。 |

---

## 4. 三层结构与切换开关

```
调用方（git.ts / git-cache.ts）
  └─ readHeadOid / readCurrentBranch / readWorkTreeRoot / readChildWorkTreeRoot / readBranchNames
       ├─ 第 1 层  可选 provider（installGitDataProvider(解析函数)，默认未启用，懒加载 + try/catch）
       ├─ 第 2 层  纯 node:fs 直读（默认实现；只 stat + readFile）
       └─ 返回 null → 调用方跑它本来的那条 git 命令（第 3 层，一字未改）
```

* **provider seam**：`GitDataProvider` 有四个可选方法（`headOid` / `currentBranch` / `workTreeRoot` / `branchNames`），约定「返回 `undefined` = 我没答案」。本轮**没有安装任何包**；以后要接包，在 `apply()` 里加一行 `installGitDataProvider(() => createAdapter())` 即可，调用方零改动。provider 抛错只会降级到 fs 层（打一条 `[gitdata][provider-failed]`），不会污染路由。
* **开关**：`gitDataMode: 'auto' | 'js' | 'cli'`（`src/config.ts` 的 Deployment limits；非 volatile——改它会让插件 remount，这正是重新配置这一层的时机）。
  * `auto`（默认）：直读优先，答不上来交回 CLI；
  * `js`：与 `auto` 同义，供测试/基准钉住「直读开启」；
  * `cli`：完全回到改造前（每次 spawn）。
  * 环境变量覆盖 `DSH_SIDEBAR_GIT_DATA=cli|js|auto`（优先级最高，用于排障；非法值忽略，不静默改行为）。
* **帧格式零变化**：路由名、payload、返回结构、时间戳都没动过——`git.ts` 的两个函数签名与返回类型与改造前相同。

---

## 5. 回退与熔断

**回退（任何一条成立就走 CLI，永不猜）**

1. `gitDataMode === 'cli'`；
2. 路径不是本地绝对路径 / 是 `ssh://` 远程工作区；
3. 环境里有会改变 git 发现的变量（`GIT_DIR`、`GIT_WORK_TREE`、`GIT_COMMON_DIR`、`GIT_NAMESPACE`、`GIT_OBJECT_DIRECTORY`、`GIT_ALTERNATE_OBJECT_DIRECTORIES`、`GIT_CEILING_DIRECTORIES`、`GIT_DISCOVERY_ACROSS_FILESYSTEM`）——本层的目录上溯与这些变量必然不一致；
4. `.git` 不是完整仓库（缺 HEAD / objects / refs）、`.git` 文件不是合法 `gitdir:` 链接、`commondir` 为空；
5. **reftable**（`<gitdir>/reftable` 存在，git 2.45+ `--ref-format=reftable`）——`refs/` 与 `packed-refs` 都不是真相，本层没有解析器；
6. **属主与当前 uid 不符**（git 的 dubious ownership）——git 会拒绝读它，本层也必须拒绝，否则等于替 git 把字符串读出来；
7. 权限读不到（`EACCES`/`EPERM`/`ELOOP`）；
8. ref 文件内容不是 oid 也不是 `ref:`（半写入/损坏）、`packed-refs` 行不合语法、ref 名不合 git 规则；
9. **短名有歧义**：`<name>` 同时存在 `refs/<name>` / `refs/tags/<name>` / `refs/remotes/<name>` / `refs/remotes/<name>/HEAD` 之一时，git 打印的是 `heads/<name>`——本层不复刻缩短规则，直接让位；
10. **unborn HEAD**（`currentBranch` 用；见 §6.1）；
11. 裸仓 / cwd 位于 `.git` 内部（git 说「不在工作树里」，而 `rev-parse HEAD` 在裸仓里会打印字面量 `HEAD` 并 exit 0——这种怪答案交给 CLI）；
12. 任何异常（见熔断）。

**熔断**：直读抛错（例如 `EIO`、路径过长、真实 I/O 故障）→ 该仓库**本进程内 5 分钟**只走 CLI，并打一条
`[gitdata][fell-back] feature=<功能> repo=<仓库> reason=<异常> until=<到期 ISO> —— 本进程内 5 分钟改走 CLI`。
异常**绝不**抛给调用方；调用方拿到的就是 `null`（= 走它原来的 CLI 路径）。`gitDataBreakerOpen(repo)` 可查询当前窗口（排障用）。

**写入**：本层只 `stat` + `readFile`。不写 `.git`、不生成 `.lock`、不碰 index。源码里没有任何写调用（`node:fs/promises` 只 import 了 `readdir/readFile/realpath/stat`）。

---

## 6. 语义对齐的实测细节（都是真跑出来的，不是推测）

### 6.1 unborn 的 CLI 语义与直觉不同

任务书里写「unborn 返回分支名（CLI 就是这个语义）」。**本机 git 2.39.5 实测不是**：

```
$ git init -q . && git rev-parse --abbrev-ref HEAD
HEAD           # ← 打印到 stdout
exit=128       # ← 但退出码是失败（stderr: ambiguous argument 'HEAD'）
```

所以 `currentBranch()` 现在对 unborn **让位给 CLI**（由 CLI 抛出，调用方原本就 `.catch(() => 'HEAD')`），而不是自己编一个分支名——这与改造前完全一致。`headOf` 的 unborn 是另一回事：`rev-parse HEAD` 失败 → 改造前就是 `null`，直读给出的也是「HEAD 的 symref 目标不存在 → `{ value: null }`」，同值。

### 6.2 裸仓里 `rev-parse HEAD` 会「成功」

裸仓（有 HEAD、无工作区）里 `git rev-parse HEAD` 打印字面量 `HEAD` 并 **exit 0**（实测），`headOf` 因此会把它当成 oid。这是改造前就有的行为，本层不去「修正」它——**裸仓一律让位**，由 CLI 继续给这个答案。

### 6.3 cwd 位于 `.git` 内部

`git -C repo/.git/objects rev-parse HEAD` 能工作（git 在上溯时逐层判断「这个目录本身是不是 git 目录」）；但 `--is-inside-work-tree` = false、`--show-toplevel` 报错。本层的上溯**逐层做出同样的判断**，因此 `.git` 内部与裸仓都被归为「不是工作树」，与 CLI 一致（对拍里是 `cwd inside .git` 与 `bare repository` 两个 fixture）。

### 6.4 linked worktree / submodule / commondir

* linked worktree：`.git` 是文件 `gitdir: /abs/path/.git/worktrees/<name>`，`commondir` 是 `../..`；`refs/`、`packed-refs`、`objects/` 都在主仓。本层按 `commondir` 找共享目录，`HEAD` 仍在自己的 gitdir 里读。
* submodule：`.git` 是文件 `gitdir: ../.git/modules/<name>`（相对当前工作树），模块目录里 HEAD/objects/refs/packed-refs 齐全、无 `commondir`。
* `.git/HEAD` 里的 oid 只可能是 40/64 位小写十六进制；`ref: ` 前缀是符号引用；两者都不是 → 让位。

### 6.5 分支顺序是「字节序」，不是 JS 的字符串序

`for-each-ref` 按 refname 的**字节**比较。实测反例：分支名 `😀`（UTF-8 `F0 9F 98 80`）与 `￠`（`EF BF A0`）——git 认为 `￠` 在前，JS 的默认 `sort()`（UTF-16 code unit，`D83D` < `FFE0`）认为 `😀` 在前。本层用 `Buffer.compare(Buffer.from(name,'utf8'))`，对拍里 `['A','a-b','a/b/c','feat/deep/y','feat/x','master','中文分支','😀']` 逐元素相等。

### 6.6 packed-refs 与 loose 的优先级

`pack-refs --all` 之后 `packed-refs` 是所有 ref 的真相；之后再写 ref 会留下 loose 文件。本层**loose 优先、packed 兜底**（与 git 一致），fixture 里专门造了「packed 里是旧 oid、loose 是新 oid」的 `shadow` 分支，并 `checkout` 到它来验证 —— 对拍会抓到读错的 oid。注释行（`# pack-refs with:`）与 peel 行（`^<oid>`）跳过。

### 6.7 `.git` 属主、reftable、坏 `.git`

* `dubious ownership`：`stat` 工作树根与 gitdir 的 uid 与 `process.getuid()` 比对（非 POSIX 无 uid → 跳过）；不匹配 → 让位，让 git 自己报那句 `detected dubious ownership`。
* reftable：`<gitdir>/reftable` 或 `<commondir>/reftable` 存在 → 让位（fixture 里用一个空 `reftable/` 目录模拟，`isGitRepo` 仍能从 CLI 得到 `true`）。
* 坏 `.git` 文件（内容不是 `gitdir: …`）→ 让位，`isGitRepo` 仍是 CLI 的 `false`。

### 6.8 路径拼写

`--show-toplevel` 打印的是「`chdir` 之后内核报的路径」：符号链接被解析（`/tmp/gt2/link2` → `/tmp/gt2/r`），Windows 上是短名被展开、并且用**正斜杠**（`C:/x/y`）。本层用 `realpath()` 解析符号链接与短名，win32 上把 `\` 换成 `/`，对拍时两边都过 `realpathSync.native` 归一。

---

## 7. 对拍与测试

`tests/git-data.spec.ts` —— **104 例**，16 个真实 fixture（普通仓 / 子目录 / `.git` 内部 / packed-refs（含 loose 覆盖 packed）/ detached / unborn / linked worktree / submodule / 容器双子仓 / 非仓目录 / 不存在的路径 / CJK 路径 / 裸仓 / reftable 形状 / 坏 `.git` 文件 / 同名 tag 歧义）：

1. **逐 fixture 对拍（生产入口）**：`headOf` vs `rev-parse HEAD`、`currentBranch` vs `--abbrev-ref HEAD`、`isGitRepo` vs `--is-inside-work-tree`、`repoRoots` vs `--show-toplevel`/子仓扫描、`branches` vs `for-each-ref`（含「当前分支不在列表里就前置」这条既有语义）。每个 fixture 5 条 → 80 例。
2. **决策（该答的答、该让的让）**：普通仓/子目录/worktree/submodule 必须答；裸仓、`.git` 内部、reftable、坏 `.git`、非仓、不存在路径、`GIT_DIR`、`ssh://`、歧义短名必须让位——共 12 例。
3. **模式开关 / provider seam / 熔断**：`configureGitData` 与环境变量优先级、provider 优先/抛错降级/空解析、熔断（一次 `ENAMETOOLONG` 异常 → 返回 `null` + 一条带 `feature/repo/reason/until` 的日志 + 5 分钟窗口 + 不重复刷日志）—— 6 例。
4. **spawn 记账**（`spawn` 被 mock 记录但真实执行）：`headOf` / `currentBranch` / `isGitRepo` / `repoRoots` / `branches` 在 `js` 下 **0 spawn**，在 `cli` 下 1/1/1/1/3 —— 6 例。

`pnpm test` 数字见 §8.2。

---

## 8. 基准（before / after）

**口径**：同一脚本（`.dsh/tmp/bench-git-data.mjs`）、同一进程、同一机器跑两种模式——`DSH_SIDEBAR_GIT_DATA=cli` 就是改造前的行为，`js` 是直读。每项 **200 样本**、预热 20；**每次取样前清空模块自身的缓存**（`headOf` 的 1.5 s 微缓存、`repoRoots` 的 60 s 缓存），所以数字是「一次冷请求」的成本，也就是微缓存过期后路由真实付的那一份。p50/p90 取排序后分位。**spawn 数是真数的**：把 `git` 用一个 PATH shim 包起来记录每次调用（计数轮 20 样本，计时轮不开 shim，避免 shim 的 shell 启动污染时间）。

### 8.1 时间与 spawn（200 样本）

| 仓库 | 读 | cli p50 | cli p90 | 直读 p50 | 直读 p90 | 提速 (p50) | spawn/样本 cli → 直读 |
|---|---|---|---|---|---|---|---|
| DSH-better-sidebar | headOf | 17.86 ms | 18.96 ms | 523 µs | 1.02 ms | **34.1×** | 1.00 → 0.00 |
| DSH-better-sidebar | currentBranch | 18.15 ms | 19.22 ms | 629 µs | 856 µs | **28.9×** | 1.00 → 0.00 |
| DSH-better-sidebar | 发现（isGitRepo+repoRoots） | 33.21 ms | 35.81 ms | 714 µs | 844 µs | **46.5×** | 2.00 → 0.00 |
| DSH-better-sidebar | branches | 37.80 ms | 41.66 ms | 1.38 ms | 3.33 ms | **27.3×** | 3.00 → 0.00 |
| my-ai | headOf | 18.00 ms | 18.97 ms | 573 µs | 636 µs | **31.4×** | 1.00 → 0.00 |
| my-ai | currentBranch | 18.78 ms | 20.10 ms | 614 µs | 702 µs | **30.6×** | 1.00 → 0.00 |
| my-ai | 发现 | 33.91 ms | 36.94 ms | 692 µs | 761 µs | **49.0×** | 2.00 → 0.00 |
| my-ai | branches | 37.73 ms | 41.41 ms | 1.33 ms | 1.44 ms | **28.4×** | 3.00 → 0.00 |
| dsh-im | headOf | 17.40 ms | 18.73 ms | 565 µs | 609 µs | **30.8×** | 1.00 → 0.00 |
| dsh-im | currentBranch | 17.87 ms | 24.27 ms | 621 µs | 897 µs | **28.8×** | 1.00 → 0.00 |
| dsh-im | 发现 | 32.82 ms | 38.27 ms | 704 µs | 848 µs | **46.6×** | 2.00 → 0.00 |
| dsh-im | branches | 38.76 ms | 44.08 ms | 1.43 ms | 2.28 ms | **27.1×** | 3.00 → 0.00 |

**spawn 总数**（每个样本的 spawn 数相加，即一次「打开变更页」量级的读）：cli = 1+1+2+3 = **7 次**；直读 = **0 次**。`branches` 的 3 次是「发现 + 当前分支 + for-each-ref」，`branches()` 自身会解析仓库根。

**为什么直读还有 0.5–1.4 ms**：不是系统调用，是 `fs.promises` 的线程池往返——一次 `stat`/`readFile` ≈ 20–30 µs，一层读要 10 次上下（上溯 + 校验 + 读 HEAD + 读 ref/packed-refs）。独立探测已经把它们**批成一轮**（`Promise.all`，见 `isGitDirectory`/`openGitDir`/`lookupRef`/歧义探测），从串行的 ~900 µs 降到 ~600 µs。**再往下就是同步 `node:fs`（每个 ~3 µs，能再快 5–8×），本轮没做**：同步 I/O 在慢挂载（NFS/网络盘）上会卡住整个宿主事件循环，而这个插件的 fs 侧（`fs-tree` / `fs-search`）全是异步；直读的 p50 已经比 spawn 低 20–50×，再压这点对用户不可见。

### 8.2 验证命令

跑在 `/app/cache/tmp/dsh-better-sidebar-verify`：从 `git archive HEAD`（= 提交基线 `352eb3a`）解出，只加本次改动，`node_modules` 与部署副本同一份（硬链接），并把该目录做成一个真 git 仓库（否则「对本仓库跑 git」的用例会因为「不是仓库」假失败）。

| 命令 | 结果 |
|---|---|
| `pnpm typecheck` | **通过**（0 error） |
| `pnpm build` | **通过**（`rm lib` + `tsc -p tsconfig.build.json` + `tsdown`，`lib/index.js` 含本次代码） |
| `pnpm lint` | 本次改动涉及的 9 个文件 **0 error / 0 warning**；全仓 21 error + 1 warning —— **全部是基线 `352eb3a` 上已存在的**（`rust/scripts/*.mjs` 19 条 `no-undef`（该目录没有配 node globals）+ `tests/fs-search-native-parity.spec.ts` 2 条 `rules-of-hooks` 误报 + `ChangesTab.tsx` 1 条既有 warning），在未改动的 HEAD 副本上同样是 21+1。本轮新增的唯一 eslint 改动是把 `.dsh/`（项目约定的 gitignored 临时目录）加进 ignores，避免基准脚本被 `no-undef` 追着跑 |
| `pnpm test` | 3737 例：**3635 通过 / 76 失败 / 26 skip**；同一个 `node_modules`、同一个「真仓库」形态上跑 **未改动的 HEAD 副本**：3639 例 **3534 通过 / 76 失败 / 29 skip** —— **失败清单双向差集为空**（见下），即本改动 **0 新增失败**，并多出 101 条通过（= 新增 104 例里可跑的） |

**76 条预存失败**与本改动无关（未改动的 HEAD 副本上同一条都失败，逐条名字一致）：集中在 `sidebar-auto-activation`(23)、`git-status-poll`(9)、`sidebar-crash`(6)、`ui-kit`(5)、`file-tree-git-status`(5)、`smoke`(5)、`editor-git-gutter`(3)、`feed-release`(3)、`changes-ops`(3) 等客户端 React 用例，典型报错是 `act()` 内状态未 flush（`expected {…} not to be {…} // Object.is equality`）。本容器里这些用例在**任何**副本（含 3080 的部署副本）都失败；本改动没有新增一条。

> 并行会话说明：本轮工作期间另一个会话正在同一仓库提交 napi-rs 原生模块（`352eb3a` / `bca34a1` / `64b2863`），并且它的 `lib/`、`rust/dist/` 正在被反复重建。所以「`pnpm build` 后 lib/ 是产物」这一步是在**独立的验证副本**里跑完的，没有去重建部署副本的 `lib/`（那会覆盖它正在产出的产物），部署副本只同步了源码与测试，保持代码一致。


---

## 9. 后续接包路径

1. **第一步（零风险）**：把 `src/config.ts` 的 `gitDataMode` 留在 `auto`，只观察 `[gitdata][fell-back]` 日志——若某类仓库频繁让位（例如大家的仓库都是 reftable），说明该升级解析器（reftable 读取器只需读 `reftable/` 的 block 表）。
2. **接纯 JS 包**：在 `apply()` 里 `installGitDataProvider(() => createAdapter())`，adapter 只需实现 `GitDataProvider` 的四个可选方法，且每个方法都必须能回答 `undefined`。provider 优先于 fs 层，所以接包后 fs 层自动退化成兜底。注意实测结论：iso 的 `readCommit/readBlob` 会把整个 pack 读进内存做全量 SHA-1 校验（276 MB pack 上单次 400 ms），**只能用来读 ref/HEAD 这类小文件**，别用它做对象读。
3. **要再快 5–8×**：把本层的 `node:fs/promises` 换成同步 `node:fs`（`statSync({ throwIfNoEntry: false })` / `readFileSync`），代价是慢挂载上阻塞事件循环——建议做成 provider 的第二实现，用配置选择，而不是替换默认。
4. **提交元数据 / 树（可选）**：`readTree`-级别的读（25–50×）需要解析对象库（loose object + pack idx + zlib），纯 JS 可行但工作量大；真要做，最省的路径就是 provider + iso（共享 cache），并按 §3.2 的边界继续把 diff/status/worktree 留在 CLI。

---

## 10. 风险与已知边界

1. **Windows 路径拼写**：`--show-toplevel` 在 Windows 上打印正斜杠长路径；本层用 `realpath()` + `\`→`/` 对齐，但这台机器是 Linux，**Windows 上只有 CI 才能验证**。对拍用例本身跨平台（两边都过 `realpathSync.native` 归一）。
2. **并发改写 ref 的窗口**：`packed-refs` 是「写锁 + rename」的，读到半个文件不可能；但 loose ref 与 `packed-refs` 之间**没有**跨文件快照（git 自己也没有）。极端并发下（`git pack-refs` 正在搬 ref），本层可能读到「旧的 packed + 新的 loose」，这与 git 同一时刻的答案可能差一拍；下一次读就对上了（ref 更新不是原子广播，CLI 也一样不是）。真正的强一致不在本层目标内。
3. **慢/坏挂载**：直读走线程池（异步），不会卡事件循环；但线程池被占满时这一层也会排队——`git` 子进程路径同样会排队，不存在「退化到更差」。
4. **deployment 语义**：`gitDataMode` 非 volatile，改它会 remount 插件（默认值 `auto` = 改造前行为 + 兜底，所以老 profile 不需要迁移）。
