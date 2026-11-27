# rust/ 原生模块说明（napi-rs）

> 适用的代码版本：`7aef657`（`git log -1 --format=%h`）。代码还在动，你手上这份和这个 sha 差得越多，下面越要对着源码核一遍。
>
> 这份文档写的是**仓库根 `rust/`** 这一套东西：怎么编、编出来放哪、怎么被加载、什么时候不用它、坏了怎么查。
> 方案层面的取舍在 `docs/plans/2026-11-26-napi-rs-native-perf-plan.md`（下文简称「方案」），量化数据在
> `/app/cache/dsh-tmp/napi-rs-perf/报告--实测.md`（下文简称「报告」）。本文只写**已经落地的形态**，方案里的旧稿名字
> （`native/` 目录、P3、J 系列）一律不跟。

---

## 1. 这是什么 / 为什么有它

三件快事，都在 Node（host）进程里，替掉三处纯 JS 的慢实现。用 napi-rs（把 Rust 代码包成 Node 能 `require` 的原生模块的工具链）编译，走 N-API（Node 官方的原生模块接口，跨 Node 大版本稳定）暴露成 `Promise` 形式的函数。

| 能力 | 替掉谁 | 场景 | JS（改前） | 原生（改后） | 倍数 | 来源 |
|---|---|---|---|---|---|---|
| **P0** 文件名整树搜索 | `src/fs-search.ts` 的 `searchFilesPlain` 兜底 walk | tree100k，默认预算（`maxVisited` 10 万） | **294.87 ms** | **20.65 ms** | **14.3×** | 修复后复测（提交 `7aef657` 之后） |
| P0 | 同上 | tree100k，预算放开走完整棵树 | 305.16 ms | 21.90 ms | 13.9× | 同上 |
| P0 | 同上 | 本仓库（`node_modules` / `.git` 跳过，1 140 条目） | 9.94 ms | 0.55 ms | 17.9× | 落地复测（`bca34a1` 之后，未随 `7aef657` 重测） |
| **P1** 宽目录层批量 compact 探测 | `src/fs-tree.ts` 的 `probeCompactRows` → `hasSingletonChild` | 一层 6 000 目录 + 4 000 文件，整层列举 | **307.83 ms** | **14.50 ms** | **21.2×** | 落地复测（提交 `352eb3a` 之后） |
| P1 | 同上 | 同一层，只算探测那一段（剥掉父层 readdir） | 未单独测（整层的 307.83 减父层列举，推算） | **8.24 ms** | — | 同上 |
| **P2** 内容搜索兜底遍历 | `src/fs-content-search.ts` 的 `searchContentPlain` | tree100k，默认预算（200 文件命中即停） | 2 237–2 671 ms | **32.6–90.5 ms** | **24.7–81.8×** | 落地复测（提交 `99cd434` 之后） |
| P2 | 同上 | tree100k，四个预算全放开（读 105 213 个文件） | 15 985–22 669 ms | **168–565 ms** | **40.1–95.1×** | 同上 |

P0 的数字在 `7aef657` 修复前后都测过：修前 tree100k 默认预算 311.73 → 22.96 ms（13.6×）、走完全树 344.15 → 25.39 ms（13.6×）；修后 294.87 → 20.65 ms（14.3×）、305.16 → 21.90 ms（13.9×）。**同量级、没有退化**——修的是截断点与折叠守卫的正确性，不是速度。

**跨 N-API 边界的开销**（报告 §2，实测，不是推算）：空调用 **23.3 ns/次**；1 MB 字符串过边界 **0.15 ms/次**。这两条决定了一件事——**一次调用得摊薄一整车工作**，所以三件能力全是「一次调用处理整棵树 / 整层 / 整次搜索」，没有一个是「每行一次」或「每目录一次」。

更早的原型期数字（报告 §1.2 / §1.3 / §5.1）也在这个量级，差异来自机器状态与夹具不同，不是实现变了。

**一句话说清边界：它只加速服务端（Node）侧，浏览器侧一点都碰不到。** 用户能感觉到的那部分卡顿——挂载时延 273–377 ms、扫 6 个 tab 的 longtask 84–100 ms、`client.js` 体积——全在浏览器（报告 §3.1 实测，与仓库 `docs/plans/2026-08-31-perf-optimization.md` §3 的真机基线一致）。原生模块对那张表零影响，别拿它当浏览器卡的解决方案。

---

## 2. 目录结构

```
rust/
├── Cargo.toml                  # Cargo 工作区根：members、resolver=2、release profile（唯一生效的一份）
├── Cargo.lock                  # 入库，构建可复现
├── rust-toolchain.toml         # channel = "stable"；只声明要 stable，不替你改 PATH
├── README.md                   # 三行速记（怎么编、装哪、产物在哪）
├── crates/
│   └── sidebar-native/
│       ├── Cargo.toml          # crate 定义：cdylib、napi 2.16 + napi-derive 2.16 + napi-build 2.7、publish=false
│       ├── build.rs            # 标准 napi-build::setup()，给 napi 的 sys crate 打链接参数
│       └── src/
│           ├── lib.rs          # 唯一对外导出面：name_walk / compact_probe / content_walk + 六个 wire 结构体
│           ├── walk.rs         # 能力一：整树文件名 walk（P0），语义等价清单在文件头 11 条
│           ├── exclude.rs      # 排除名单：只做纯字面名字的精确比较（POSIX 区分大小写、Windows 不区分）
│           ├── compact.rs      # 能力二：宽目录层批量 compact 探测（P1），std::thread 手写分段并行
│           └── content.rs      # 能力三：内容搜索兜底遍历（P2），walker + N worker 流水线
├── scripts/
│   ├── build-native.mjs        # 工具链自检 → cargo build --release → 改名成 .node 放进 rust/dist/<triple>/
│   ├── copy-into-lib.mjs       # rust/dist/<triple>/ → lib/native/<triple>/（loader 的固定读取位置）
│   └── triple.mjs              # 平台三元组计算，构建/拷贝两个脚本共用（必须与 src/native/index.ts 逐字一致）
├── target/                     # cargo 构建缓存（.gitignore 有，不入库）
└── dist/<triple>/              # 产物暂存：sidebar-native.node（.gitignore 有，不入库）
```

几个位置上的事实，都是踩过的：

- **`[profile.release]` 只认工作区根 `rust/Cargo.toml`**，写在 `crates/sidebar-native/Cargo.toml` 里会被 cargo 忽略并打警告。现在配的是 `opt-level=3` + `lto` + `codegen-units=1` + `panic="abort"`。
- `panic="abort"` 是有代价的：Rust 侧 panic 直接 abort 整个 host 进程。所以 `walk.rs` 和 `content.rs` 都用**显式栈迭代**而不是递归——深目录树递归爆栈会把 DSH host 一起带走。
- `crate-type = ["cdylib"]` 产出的是 `libsidebar_native.so` / `.dylib` / `.dll`，Node 只认 `.node` 后缀，改名是 `build-native.mjs` 干的。
- `.gitignore` 第 157–163 行管着 `rust/target/`、`rust/dist/`、`lib/native/`、`*.node` 四条。没有 Rust 的机器照样能 build 出纯 JS 产物，加载不到就降级。

---

## 3. 怎么构建

**在副本里编，不在 `/code/www` 下编**（仓库规则）。三条命令，顺序不能反：

```bash
export PATH=/root/.cargo/bin:$PATH          # 必须；见下面的坑
cd /app/cache/my/github/DSH-better-sidebar  # 副本
pnpm build:native      # 或 node rust/scripts/build-native.mjs → rust/dist/<triple>/sidebar-native.node
pnpm build             # 删 lib/ → tsc → tsdown（不会重建 .node）
pnpm native:install    # 或 node rust/scripts/copy-into-lib.mjs → lib/native/<triple>/sidebar-native.node
```

### PATH 那个坑

本机默认 PATH 上的 `rustc` 是 **1.63**（系统包），编不了 napi 2.x。真正能用的是 rustup 装在 `/root/.cargo/bin` 下的 **1.100.0**。`rust-toolchain.toml` 只声明「要 stable」，**不会替你把 `/root/.cargo/bin` 加进 PATH**。`build-native.mjs` 自己做了一道版本自检，门槛是 `>= 1.70`，不够就报中文错误并退出，不会把 cargo 的英文报错糊到脸上。

### 顺序坑（最容易白干一次的那个）

`package.json` 的 `build` 第一步是 `rmSync('lib', {recursive:true,force:true})`——**整个 `lib/` 被删掉，连带 `lib/native/<triple>/sidebar-native.node`**。而 tsc + tsdown 只产 `lib/*.js`，不会重建 `.node`。所以：

- `pnpm native:install` **必须**在 `pnpm build` 之后。
- `pnpm build:native` 写在前面，是因为它只写 `rust/dist/`——那个目录 `pnpm build` 不碰，先编后装，一次编完就一直能装。
- 忘了 `native:install`，表现不是报错，是**静默变慢**（loader 找不到 `.node` 就落回 JS）。这就是把「拷进 lib」做成独立命令、并且每次 build 后都要重跑的原因。

### 没有 Rust 的机器

`copy-into-lib.mjs` 找不到 `rust/dist/<triple>/sidebar-native.node` 时打印一行提示、**以退出码 0 结束**，绝不阻断构建。CI 的普通 job、没装 Rust 的贡献者都按这条走。`pnpm build` 本身不依赖 Rust。

编译耗时没有实测记录，`rust/Cargo.toml` 的注释里估的是 20–40 s（注释估算，非实测）。

---

## 4. 产物在哪、怎么被加载

### 两个位置

| 位置 | 是什么 | 进不进 git |
|---|---|---|
| `rust/dist/<三元组>/sidebar-native.node` | 构建产物的**源**，`build-native.mjs` 写的 | 不进（`.gitignore`） |
| `lib/native/<三元组>/sidebar-native.node` | loader 的**固定读取位置**，`copy-into-lib.mjs` 从上面拷过来的副本 | 不进（`lib/` 与 `lib/native/` 都在 `.gitignore`） |

本机（`linux-x64-gnu`）产出的 `.node` 是 **723 208 字节（约 706 KB，实测 `ls -l`）**。方案里原型产物写的是 550 KB，那是原型，不是现在这个。

`.node` 不能直接扔在 `lib/` 根下当交付物：`lib/` 每次 build 被删、也不入库。

### 三元组（平台-架构-libc 三元组）

目录名和文件名都按 `platform-arch-libc` 拼，例如 `linux-x64-gnu`、`darwin-arm64`、`win32-x64-msvc`、`linux-x64-musl`。

- `platform` / `arch` 就是 `process.platform` / `process.arch`。
- `libc` **只在 linux 上有**：glibc 与 musl 是两种 Linux C 运行库，同一个 `.so` 两边不能通用，光看 `process.platform` 都是 `'linux'` 分不开。判定方式是读 `process.report.getReport().header.glibcVersionRuntime`——**有这个字段就是 glibc（`gnu`），没有就是 musl**。探不到 `report` 的老 Node 保守当 `gnu`（老 Node 本来也加载不了新 ABI 产物）。
- `win32` 拼 `msvc`，macOS 不拼 libc（`darwin-arm64`）。

`rust/scripts/triple.mjs` 和 `src/native/index.ts` 的 `platformTriple()` 是**两份必须逐字一致的实现**：构建脚本按它建目录，loader 按它找文件。对不上就是「静默降级、只是变慢」这种最难发现的现象——`tests/fs-search-native-parity.spec.ts` 里有一条用例专门守着两者的形状。

### 加载器 `src/native/index.ts`

候选路径按顺序试，**当前代码只有两条**（`src/native/index.ts:189-192`；任务书和旧占位稿写过「三条」，以代码为准）：

1. `./native/<triple>/sidebar-native.node`（相对当前模块）——打包后等价于 `lib/native/<triple>/`，这是生产走的那条；
2. `../../lib/native/<triple>/sidebar-native.node`——源码直跑（单测、基准直接 `import src/*.ts`）时从 `src/native/` 回到仓库根；打包后这条指向仓库外，`require` 失败后静默跳过。

用 `createRequire(import.meta.url)` 而不是动态 `import()`：`lib/index.js` 被 tsdown 打成一个 ESM 文件，运行时用绝对路径 `require` 进去，打包器不会把 `.node` 当模块内联；动态 `import()` 会留下一个宿主解析不了的依赖。

**缓存分两层，粒度不同**：

- `loaded`：模块只 `require` 一次。`undefined` = 还没试过，`null` = 试过且整体不可用（不重试）。
- `cachedNameWalk` / `cachedCompactProbe` / `cachedContentWalk`：**按能力分别缓存**。为什么不用整模块粒度——一个只导出了 `nameWalk` 的旧产物不该让另外两条路径一起回 JS；那是「这个产物少了一个能力」，不是「原生坏了」，各降各的。

例外是 `disableNative()`：原生调用**抛错**时按**整模块**停用，不是逐能力重试。一次抛错说明这个产物在这台机器上不可信（ABI、内存、参数都可能是原因），逐能力重试只会把同一个错按能力数量再撞一遍。停用后连 `require` 都不再走。

一条纪律：**`src/client/` 下的任何文件都不许 import 这个模块**。客户端 bundle 禁 Node builtin（`tsdown.config.ts` 的纯度门会直接 throw），`.node` 在浏览器里物理上加载不了。别和客户端自己的 `src/client/native/index.ts` 搞混，那个是浏览器侧的 tab/原生壳注册，跟这里无关。

---

## 5. 开关与降级

| 开关 / 情形 | 写法 | 行为 |
|---|---|---|
| 一键全关 | `DSH_SIDEBAR_NATIVE=0` | `loadModule()` 第一步就返回 `null`，等价于「这台机器没有 `.node`」。线上应急用，不必回滚包 |
| 内容搜索单独打开（**默认关**） | `DSH_SIDEBAR_NATIVE_CONTENT=1` | 不设或设成别的值 → `searchContentNative()` 直接 `return undefined`，走 JS。三件里风险最高的一件，所以默认关 |
| `.node` 不存在 / 三元组对不上 | — | 每条候选各记一行 debug，然后 `native=off`，`loaded=null` **缓存住不再重试**。搜索照常出结果，只是慢 |
| `.node` 存在但 dlopen 失败 | — | dlopen（动态加载动态库）的异常被 `try/catch` 吞掉，记一行 `native 候选加载失败 path=... error=...`，然后试下一条候选；都失败同样 `native=off`。**不重试、不抛给调用方、不刷屏**（每进程每条候选只打一次） |
| 原生调用抛错（Rust panic / 参数类型不对 / 返回值形状不对） | — | 调用点 `catch` → `disableNative(reason)` → 本进程**整模块永久停用**，该次请求原样落回 JS。之后连 `require` 都不再走，也不再刷日志（`disableNative` 里先判「是不是已经全停了」） |

### 怎么在日志里确认走的是哪条路

日志本身是**开关**的：要 `DSH_SEARCH_DEBUG=1`（`src/search-debug.ts`，模块加载时读一次，改这个要重启 host），落盘在 `<存储根>/search-debug.log`，同时镜像到 host 控制台。真实文本如下（按代码原样抄）：

| 日志 | 含义 |
|---|---|
| `[dsh-sidebar] native=on triple=linux-x64-gnu path=... nameWalk=on compactProbe=on contentWalk=on` | 加载成功，三个能力各自是否在（旧产物会是某个 `off`） |
| `[dsh-sidebar] native=off（DSH_SIDEBAR_NATIVE=0，显式关闭）` | 环境变量关的 |
| `[dsh-sidebar] native 候选加载失败 path=... error=...` | 这条候选不存在或 dlopen 失败，`error` 里有原因 |
| `[dsh-sidebar] native=off triple=linux-x64-gnu（走 JS 实现）` | 所有候选都没成 |
| `[dsh-sidebar] native 缺能力 nameWalk（仅该项走 JS）` | 模块在，但这个导出缺了；`compactProbe` / `contentWalk` 同理各一行 |
| `[dsh-sidebar] native=disabled reason=nameWalk threw: ...（本进程后续走 JS 实现）` | 原生调用抛错，整模块停用 |
| `[dsh-search] native=fallback reason=query carries a non-ASCII case-folded character ...` | 折叠守卫触发：这次 walk 原生拒绝负责，已改跑 JS（`7aef657` 起） |
| `[dsh-search] engine=native root=... query="..." hits=N truncated=false 8ms` | **这一次**文件名搜索确实走了原生 |
| `[dsh-search] content engine=native root=... query="..." files=N truncated=false ...` | 内容搜索走了原生 |
| `[dsh-search] content engine=native-fallback ...（原生无法精确复刻，整次走 JS）` | 原生跑了但说「这次我复刻不了」，整次改跑 JS |

没看到 `engine=native` 就是走了 JS——**静默降级是这个设计的一部分**，不会报警。

---

## 6. 每件能力的生效条件与退回 JavaScript 的情形

一条一条列，命中任何一条就整次（整层、整次搜索）回 JS。**边界全在 TS 侧判**，Rust 不猜语法——它只做纯字面名字的精确比较。

### P0 文件名整树搜索（`src/fs-search.ts:227` `searchFilesNative`）

| 条件 | 回 JS 的情形 |
|---|---|
| 排除名单必须能表达成**纯字面名字** | 有 `*` / `?` 通配符、路径锚定、`**` 开头 → `literalExcludeNames()` 返回 `undefined` → 整个请求走 JS。裸 `ExcludeTest` 函数（拿不到 `wildcard` / `literalNames`）同理 |
| 查询非空 | `query.trim() === ''` 直接走 JS（空查询是空结果，不值得跨一次边界） |
| 文件名或查询串里出现「非 ASCII 且带大小写映射」的字符 | Rust 返回 `fallbackRequired: true`（结果清空、带 `fallbackReason`），`searchFilesNative` 丢弃这份结果，整次搜索退回 JS walk。触发例子：`Ärger.txt`、`ÜBUNG/`、西里尔/希腊大写目录名，或查询串本身是 `ÄRGER` |
| 加载器 | `nativeNameWalk()` 返回 `null`（`.node` 缺 / dlopen 失败 / `DSH_SIDEBAR_NATIVE=0` / 旧产物没这个导出）→ 走 JS |
| 最后还会检查返回值形状 | `matches` / `dirs` 不是数组、`truncated` 不是布尔 → 当抛错处理（停用 + 这次落回 JS） |

第三条展开说，因为它是 `7aef657` 修的第二个缺陷。Rust 侧用 `query.trim().to_lowercase()`（**不是** `to_ascii_lowercase`，那样 `Ä` / `ß` 会得到不同命中集），但折叠表随 Unicode 版本走：全码点对拍发现 rustc 1.100 的表是 **Unicode 16**、Node 24 的 ICU 是 **15.1**，有 **20 个码点折叠结果不同**（U+A7DD、U+A7E2、U+AB6C、U+AB6D、U+1DF40 起的几个 Latin Ext. 新字母：Rust 会折叠、ICU 不折叠）。

所以 `walk.rs` 加了一道守卫，判据与 `content.rs::fold_risky` 逐字相同（同一份表事实，只是这里作用在文件名与查询串上）：扫到「非 ASCII 且 `to_lowercase()` 不是它自己」的字符，就把整次 walk 判为**不可信**——清空 `matches` / `dirs`、置 `fallback_required = true` + 原因，由 `src/fs-search.ts` 原样改跑 JS walk，并打一行 `[dsh-search] native=fallback reason=...`。**宁可慢一次，也不把质量可疑的结果交出去**（测试里连「被 truncate 的这次」也不许交回）。

代价是明确的：这类名字少见，碰到就整次退回 JS。纯 ASCII、CJK、emoji、**小写**重音字母（`ärger.txt`）、全角无大小写字符（`！`）两侧折叠都是恒等变换，不受影响，照常走原生。

### P1 宽目录层批量 compact 探测（`src/fs-tree.ts:359` `probeCompactRows`）

compact 是侧边栏的一个显示标记：某目录只有一个有效子目录时，把这条链折叠成一行。原生就是批量判「这一层的每个目录是不是恰好一个有效子项」。

| 条件 | 回 JS 的情形 |
|---|---|
| 目录行数 | **`isDir && !broken` 的行 >= 64** 才走原生（`NATIVE_COMPACT_MIN_DIRS = 64`）。普通项目一层几十行，为省几十微秒多付一次跨边界调用不划算；宽层（大仓顶层、`node_modules` 平铺层）才值得 |
| 排除名单 | 与 P0 同一套「纯字面名字」判定，不满足整层回 JS |
| 能力可用 | `nativeCompactProbe()` 返回 `null` → 走 JS 的 32 并发逐行 `hasSingletonChild` |
| 返回值形状 | 不是数组或长度对不上 → 当抛错处理（停用 + 本层落回 JS）。**绝不按下标硬套**，那会标错行 |

线程数由 TS 侧给 `min(8, availableParallelism())`，Rust 侧再 clamp 到 `1..=8`（第二道保险，防调用方传 0 或超大值变线程风暴）。

### P2 内容搜索兜底遍历（`src/fs-content-search.ts:763` `searchContentNative`）

**默认关闭**，必须 `DSH_SIDEBAR_NATIVE_CONTENT=1`。八条前置条件，每条都整次回 JS：

| # | 条件 |
|---|---|
| 1 | 环境变量是 `'1'`，且 `nativeContentWalk()` 非 `null` |
| 2 | `regex === false`——正则方言留给 JS（在 Rust 里重实现一遍正则不是热替换，是重写） |
| 3 | `includeGlobs` 为空——Rust 里没有 glob 语法 |
| 4 | 无路径型排除（`excludeGlobs` / `excludeDirs` / `excludeFiles` 全空） |
| 5 | `prefExclude` 能表达成纯字面名字 |
| 6 | `gitFiles === undefined`——变更集过滤留在 JS |
| 7 | include 的实体作用域都在 `root` 之内（Rust 用 `strip_prefix` 算相对路径，表达不了 `..`） |
| 8 | needle 是合法 UTF-16（孤立代理项过不了 JS→Rust 的 String 转换，napi 会拒） |

**大小写折叠守卫**：`caseSensitive === false` 时，Rust 逐行扫，只要某行出现「Rust 会折叠的非 ASCII 字符」，整个文件判 `Unsupported`，整次搜索改跑 JS。needle 那一侧的折叠不做在 Rust 里——TS 把算好的 `needle.toLowerCase()` 传过去（`foldedQuery`），免得两张表在边界上分叉。

另外 Rust 自己也会返回 `fallback = true`，只有四种情形（`content.rs` 文件头第 12 条）：文件名不是合法 UTF-8、文件读失败、作用域相对路径算不出、上面那条折叠守卫。收到 `fallback` 的 TS 侧直接 `return undefined` → 整次走 JS，**不会出现「原生算一半、JS 算一半」的混合结果**。

---

## 7. 平台覆盖现状

**当前只产出 `linux-x64-gnu`**（本机实测三元组 `linux-x64-gnu`、`glibcVersionRuntime = 2.36`）。`rust/dist/` 与 `lib/native/` 都不入库，`.node` 是在副本里编出来的：当前 3080 那份副本有、3081 那份没有（2026-11-27 的状态，见 §9 那一行）。

其它平台 / 架构的表现：loader 按本机三元组找 `lib/native/<triple>/`，找不到 → `require` 抛 → 内层 catch 记一行 → `native=off` → 走 JS。**行为和今天完全一样，只是没有加速**。不会报错、不会崩、不会半血工作。musl（Alpine）同理：三元组变成 `linux-x64-musl`，目录不存在，降级。

### 要发到 npm 上，还得动这些

| 要改的 | 现状 | 为什么 |
|---|---|---|
| `package.json` 的 `files` 白名单 | 18 条，**没有 `.node` 也没有 `lib/native`** | 白名单外的文件不进 tarball。实测记录（方案 §4.1）：桩包 `npm pack --dry-run` 的 `entryCount = 18`，白名单外的 `lib/native.node`、`native/index.node` 都不出现 |
| `scripts/package-registry.mjs` 的**第二份**清单 | 独立硬编码的 `files` 数组，`cp -r` 整个 `registry/` | npm 通道加了、registry 通道没加，那一条通道的用户就永远拿不到原生加速。要么同步加，要么明说「registry 通道不提供」 |
| CI 多平台矩阵 | `ci.yml` 三个 job 全无 matrix、Node 只有 22、零 rust/cargo/napi 步骤；`release.yml` 只在 `ubuntu-latest` 单 job 直接 `pnpm publish` | 4 个或 9 个三元组要各编一遍再汇总 publish。安装链路禁构建脚本（`install.ps1:93`、`tests/market-manifest.spec.ts:79-85`），所以**只能发预编译产物**，绝不能在用户机器上 `cargo build` |
| `README.md:266` 那句 | 「插件不再包含原生依赖（终端与 `node-pty` 已整体交还 DSH 自身），构建只需 Node + pnpm，无需编译工具链」 | 引入 napi-rs 直接推翻这句。可改写成「host 侧可选原生加速，缺失自动降级；构建仍只需 Node + pnpm，原生产物需 Rust 工具链（可选）」 |
| `README_EN.md:275` | 同段英文 | 同步改 |
| `CHANGELOG.md` / `CHANGELOG_EN.md` | — | 加一条 feat，写清平台与降级行为 |
| `tests/manifest-consistency.spec.ts` | 现在守 chunk 那几条 | 建议新增断言：`files` 与 `package-registry.mjs` 两份清单里的 `.node` 条目集合一致 |

分发形态（同包内带二进制 vs `optionalDependencies` 平台子包）方案 §6 有三种写清代价的方案，结论是「先本地自用不发布（方案 C），验收收益与一致性，再按方案 B 发布」。这件事**没有做**，所以现在 npm 用户拿到的包表面和以前一样，没有原生加速。多平台产物的体积量级在方案里是**推算**（4 平台 2 MB 级），不是实测。

---

## 8. 怎么验证

### 三个 parity（一致性）测试各守什么

共同点：都用「假模块」（临时 `.cjs` 文件，走真实 loader 的 `require` 路径）验证接线，用「真产物」（`lib/native/<triple>/sidebar-native.node`）跑真夹具；机器上没构建过产物时，真产物那几块整块 skip——CI 没有 Rust，不能因此失败。

| 文件 | 守什么 | 用例数 |
|---|---|---|
| `tests/fs-search-native-parity.spec.ts` | P0。① 接线：什么情况下进原生、参数带什么（`literalNames`）、通配符/路径型/裸函数排除一律不调原生、空查询不跨边界；② 降级：`.node` 缺失、`DSH_SIDEBAR_NATIVE=0`、加载失败不重试、抛错后永久停用、返回值形状不对同等处理、三元组两份实现形状一致；③ 结果一致：非 ASCII 名字（含只在 UTF-16 序与 UTF-8 字节序下翻面的一对）、跳过名大小写变体、空目录、目录命中进 `dirs`、权限不可读目录、`maxVisited` 999/1000/1001 三个截断点、`maxMatches` 用光、字面排除名单、带分隔符的路径片段查询；④ `7aef657` 的两个修复各有一组：**getdents 原序**（非字典序夹具 + `maxVisited` 5/6/7 + `maxMatches` 1/2/3，`skipIf` 掉原序等于字典序的机器）与**折叠守卫**（`Ärger.txt` / `ÜBUNG/` / 查询串触发、`fallbackRequired` 且结果为空、退 JS 后结果与纯 JS 一致、纯 ASCII/CJK/emoji/小写重音不误伤） | 24 |
| `tests/fs-tree-native-compact.spec.ts` | P1。① 逐行等价：空目录、唯一文件、唯一目录、两个子项、唯一子项是符号链接、唯一子项是隐藏项、唯一子项被排除名单命中、隐藏项+正常子项、不可读目录；② 阈值：目录行 < 64 时原生一次都不被调用（假模块计数），≥ 64 时正好一次；③ 降级：原生抛错 → 停用 + 本层结果与 JS 一致 + 之后不再摸原生；④ 读不了的路径单条返回 `false`，绝不抛 | 5 |
| `tests/fs-content-search-native-parity.spec.ts` | P2。闸门与降级（环境变量未设时原生一次都不被调用、八条前置条件逐条验证、`fallback=true` 时整次换 JS、抛错/坏形状永久停用、孤立代理项不进原生）、主夹具逐字段相等且每次都真的调了一次原生、UTF-16 排序（`😀` 在 `Ａ` 之前，UTF-8 字节序会反过来）、上下文头尾不足两行、`maxVisited` 文件被数两次的截断点、512 KiB 整文件跳过、8 KiB NUL 嗅探、GBK/UTF-16LE 有损解码、折叠守卫、`count` 是真实总数与 `truncated` 的语义 | 25 |

### 基准脚本

| 脚本 | 测什么 | 跑法 |
|---|---|---|
| `/app/cache/dsh-tmp/napi-rs-perf/bench/bench-js.mjs` | 六个热点的 JS 侧基准（直接 `import src/*.ts`） | `node --experimental-transform-types bench/bench-js.mjs` |
| `bench/bench-napi.mjs` | napi 端到端（含边界开销）+ 结果集比对 | `node bench/bench-napi.mjs` |
| `bench/bench-content-native.mjs` | P2：JS / 原生 / 直调 `contentWalk` 三种形态，同时逐字段校验结果集相同 | `node --experimental-transform-types bench/bench-content-native.mjs` |
| `/app/cache/dsh-tmp/napi-rs-perf/bench-compact-p1.mjs` | P1：`6k4k` 那一层，JS 逐行探测 vs 原生批量，只切 loader 开关 | `cd /app/cache/my/github/DSH-better-sidebar && node /app/cache/dsh-tmp/napi-rs-perf/bench-compact-p1.mjs` |

计时口径与报告一致：预热后连测 5 次取中位、热态（page cache 已就绪）、每次 `invalidateDirectoryCache()` 绕过 TTL 缓存。数据夹具在 `/app/cache/dsh-tmp/napi-rs-perf/data/`（`tree100k`、`one-level-6k4k` 等），重造用 `bench/gen-data.mjs`（约 63 s）与 `bench/gen-git.mjs`（约 90 s）。

### 为什么「结果集逐元素一致」比「跑得更快」更重要

原生不是第二套语义，是同一个 walk 的快实现。同一棵树、同一个查询、同一组预算，两条路径必须给出**逐元素、逐顺序**相同的 `matches` / `dirs` / `truncated`（P2 还要 `count` / `hits[].line / column / length / text / before / after` 全等）。任一处不一致，用户看到的是「同一棵树，搜索框一会儿给这个列表、一会儿给那个列表」——这种 bug 不崩、不报错，只是**答案是错的**，出了也没人信任何一次结果。所以三个 spec 的第一原则是钉死一致性，速度只是附带结果；数字快但结果漂移的实现，一条都不合格。

对齐上真实踩过的坑（改 Rust 前先读）：`split(/\r\n|\n|\r/)` 末尾留一个空元素要 pop 一次；内容搜索的 `visited` **文件被数两次**（walk 循环一次 + `scanFile` 一次），少一次截断点就错；排序口径上，JS 的 `Array.sort()` 是 UTF-16 码元序、Rust `String` 的 `Ord` 是 UTF-8 字节序，非 ASCII 名字上会翻面，所以出口显式按 UTF-16 排。

### 遍历顺序：必须是 getdents 原序（`7aef657` 修的坑）

`walk.rs` **绝不给每层的条目排序**。理由不是风格，是正确性：

- JS 那边是 `for await (const dirent of await opendir(dir))`——`fs.opendir` 的迭代器直接吐内核 **getdents（Linux 读目录内容的系统调用）原序**；只有 `fs.readdir` 才走 libuv 的 `scandir` + `alphasort` 把名字排好。早先的注释拿 `readdir` 的行为去对齐 `opendir`，于是多排了一次序，那是错的。Rust 的 `fs::read_dir` 同样是 getdents 原序，两边**天然同序**，什么都不用做。
- 排序会挪动 `maxVisited` / `maxMatches` 的**截断点**：截断时命中的是**另一批条目**，不是顺序不同，是内容不同。预算一开满（不截断）就看不出来，所以拿默认预算测才瞒得住。
- 最终结果**仍然有序**：全部收完之后由出口 `sort_utf16` 按 UTF-16 码元序排 `matches` / `dirs`（等价于 JS 的 `Array.prototype.sort()`），排序发生在换 `/` 分隔符之前。遍历顺序只决定「截到哪些条目」，不决定输出顺序。

**验证方式**（`tests/fs-search-native-parity.spec.ts` 里那块 `describe.skipIf(!GETDENTS_UNORDERED)`）：造一个非字典序夹具，按 `zz-hit` → `mid-hit.txt` → `mm-hit` → `aa-hit` 创建（字典序恰好是反的），共 9 个条目全部含 `hit`；然后在 `maxVisited` 5 / 6 / 7 与 `maxMatches` 1 / 2 / 3 六个预算点上逐元素比对 `matches` / `dirs` / `truncated`。**用旧 `.node` 先跑，确实红了 4 条**（两个用例 × 各自的预算循环）；换成修好的产物后整组全绿。这个「先红后绿」是这两个缺陷唯一靠谱的证据，改排序逻辑时务必重跑一遍。

---

## 9. 排错清单

| 症状 | 原因 | 处理 |
|---|---|---|
| 日志 `native=off`，`lib/native/<triple>/sidebar-native.node` 不存在 | 没跑 `pnpm native:install`，或跑在了另一个副本里 | 在**正在运行的那个副本**里跑一次 `pnpm native:install`，然后重启 host |
| 日志里 `native 候选加载失败 ... error=...` | dlopen 失败：ABI 不匹配、glibc 太老、产物被改坏、目录名与三元组不一致 | 看 `error` 文本；重新 `pnpm build:native && pnpm native:install`；确认目录名和 `platformTriple()` 完全一致 |
| 加载时报 `version GLIBC_2.xx not found` | 编译机 glibc 比运行机新（本机编译机 2.36） | 在更老的基线镜像里编；或换 musl 目标（当前不支持）；否则降级跑 JS 是唯一选择 |
| Alpine / `linux-x64-musl` 上加载不到 | 只产出了 `linux-x64-gnu`，musl 的 `.so` 不通用 | 预期行为，退 JS。要支持得单独编一个 musl 产物 |
| 构建时提示「找不到 rustup / rustc 太旧」 | PATH 上是系统 `rustc` 1.63 | `export PATH=/root/.cargo/bin:$PATH`（1.100.0）再编 |
| 改了 Rust 代码没生效 | 进程内 `loaded` 缓存住整模块，且 `.node` 是 dlopen 进来的 | 必须**重启 DSH host**（3080 / 3081 各自重启），不是刷新页面 |
| 3080 快、3081 还是慢 | 两份副本各要一份 `.node`。2026-11-27 实测：`/app/cache/my/github/DSH-better-sidebar/lib/native/linux-x64-gnu/sidebar-native.node` 在（723 208 字节），`/app/cache/tmp/dsh/my/github/DSH-better-sidebar/lib/native/` 不存在 | 在 3081 那个副本里跑 `pnpm build:native && pnpm build && pnpm native:install`，然后重启 3081 |
| 本来是快的，`pnpm build` 之后又变慢 | `pnpm build` 第一步 `rmSync('lib')`，把 `.node` 一起删了 | 重跑 `pnpm native:install`（不用重新 `build:native`，`rust/dist/` 还在） |
| 日志一行都没有 | `DSH_SEARCH_DEBUG` 没设成 `1`（模块加载时读一次） | 设上 `DSH_SEARCH_DEBUG=1` 再重启 host；日志在 `<存储根>/search-debug.log` |

---

## 10. 已知限制与未做的事

- **P2 默认关闭**，且正则查询、include 通配、变更集过滤（`gitFiles`）、任何非字面排除一律不进原生。风险最高的一件，收益只在 rg 缺失/损坏/超时的机器上才有——rg 正常时这条路径根本走不到。
- **含非 ASCII 大写（或任何带大小写映射的非 ASCII 字符）名字的仓库，那一次搜索退回 JavaScript**。P0 的折叠守卫判据是「非 ASCII 且 `to_lowercase()` 不是它自己」，扫到就整次走 JS（Rust 1.100 的表是 Unicode 16、Node 的 ICU 是 15.1，20 个码点不一致），代价是这类目录树完全不享受 P0 加速。有留痕：`[dsh-search] native=fallback reason=...`。P2 用同一套判据（`content.rs::fold_risky`）。
- **Windows NTFS 上那两条「原序 ≠ 字典序」的 parity 用例会整块 skip**。NTFS 目录索引本身就是名字序，`fs.opendir` 返回的已经不是 getdents 原序，夹具证明不了「不能排序」，与其留一条看着绿、其实什么都没钉住的用例，不如 skip——写法与符号链接那几条的 `canSymlink` 同惯例（`describe.skipIf(!GETDENTS_UNORDERED)`）。所以「遍历顺序」这个修法在 Linux/macOS 上有测试兜着，在 Windows 上只能靠代码审查。
- **线程上限 8**。实测拐点：6k4k 那一层 4/8/16 线程是 13.84 / 14.77 / 15.73 ms，8 以上撞的是文件系统元数据吞吐上限，多出来的线程只多付栈和调度。
- **compact 阈值 64**。目录行少于 64 不起原生调用。所以普通项目的层**没有加速**——6 000 行是极端形态，不是日常形态（报告 §7 第 8 条，推算）。
- **以 root 运行时，「不可读目录」这个用例测不出真的 EACCES**。root 能读 000 权限的目录，测试里那条只保证「两侧一致、不因此分叉」，不等于验证了权限降级路径。要真验得用非 root 用户跑。
- **没做 npm 发布与多平台二进制**。发布面一行没动（`files`、registry 清单、CI、README 都还是原样），所以 npm 用户拿不到加速。
- **没做 e2e**。仓库既有 Playwright lane 不动，本模块的验收全靠单测 parity + 基准脚本 + 日志人工确认。
- **浏览器侧零影响**。挂载 273–377 ms 这类用户能感觉到的卡顿不在这里，别指望它。
- 方案里提到的 P3（护栏）、J 系列（内存）没有实现；服务端内存这一块的实测数据在 `/app/cache/dsh-tmp/napi-rs-perf/报告--内存实测.md`，与本文这套原生加速是两件事。
