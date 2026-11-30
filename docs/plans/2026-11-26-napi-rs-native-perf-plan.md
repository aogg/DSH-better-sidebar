# 服务端热点搬 napi-rs 的取舍与落地方案

**日期**：2026-11-26
**状态**：待拍板（本文只做决策材料与实施方案，未改任何代码、未 build、未重启 dsh）
**目标宿主**：DSH `0.2.0-rc.2`（`/usr/local/lib/node_modules/@deepseek-ai/dsh`），插件 `dsh-better-sidebar` `0.28.37`，Node `>=20`（`package.json:40-42`）
**测量环境**：Debian 12 容器 / glibc 2.36 / `linux-x64` / Node v24.22.2 / `napi: 10` / 10 核；Rust 侧 `rustc 1.100.0`（`/root/.cargo/bin`）+ `napi 2.16.17`；JS 侧直接 import 仓库 `src/*.ts`（Node 24 类型剥离），被测仓库只读、未做任何修改。数字来自 `/app/cache/dsh-tmp/napi-rs-perf/`

**数字口径**：本文每个数字后面标来源。`报告 §x` = `/app/cache/dsh-tmp/napi-rs-perf/报告--实测.md` 的小节；`measurements.json keys` = 原始样本文件里的键路径。**实测** = 本机本次跑出来的；**推算** = 量级估算，文中逐条标注。

一处原始材料自相矛盾，先说清：报告 §1.6 把真实会话样本写成「38.27 MB」，而 `measurements.json` `sections.js.item6.parseOnly.real-session-10m.jsonl.bytes = 34531341`（34.5 MB）。本文一律按 `measurements.json` 的 34.5 MB，不与报告正文的 38.27 MB 互证。

---

## 1. 一句话结论

**只有三处值得做，全都属于「一次调用摊薄整棵目录树」的形态；用户真正感知到的卡顿一分都碰不到，因为那些发生在浏览器里，原生模块只活在 Node（host）侧。**

打个比方：现在的 JS 实现像一个人搬货，每拿一个包裹都要跑去前台登记一次（一个条目一次异步系统调用往返）；Rust 版本是一次进仓库把整箱搬出来。所以只有「整箱搬」的三件事划算。反过来，单件登记本来就不贵，硬改成进仓库搬，还要按件付打包费——实测 12000 行的单层列举，Rust 版反而比 JS 慢（8.29 ms → 15.05 ms，报告 §1.1）。至于用户抱怨的「打开侧栏要卡三百多毫秒」，那是前厅排队的问题（浏览器下载、解析、挂载），给后厨换再快的灶也没用。

三处是：① fd（Rust 写的快速文件名搜索命令行工具）缺失时的**整树文件名遍历**（walk，15.6–28.4×）；② 宽目录层的**批量 compact 探测**（17.7–32×）；③ **内容搜索兜底遍历**（40.7–58×，但只在 rg / ripgrep 缺失或损坏时才走到）。

内存是另一笔账，见 §10：默认配置下 Rust 只能削 2–10 MB（占进程常驻 1–3%），真正的大头是 JS 侧三处策略——会话历史整段读入（36.5 MB 的 jsonl 峰值 163.4 MB）、目录层缓存上界（512 层 × 1000 行，常驻 +70.8 MB）、git stdout 无界单份（`src/git.ts:568`）。这三条跟 Rust 一点关系都没有，改 JS 就够（§10.8 的 J 系列）。

---

## 2. 可提升清单表

下表的「倍数」全部用热态中位，读数口径见报告 §0（每用例预热后连测 5 次取中位；冷态单列）。JS 侧是仓库现有实现，未改一行。

| # | 热点 | 当前实现位置 | 现状实测（JS） | napi-rs 实测 | 倍数 | 真实触发条件与频率 | 用户可感知收益 | 优先级 |
|---|---|---|---|---|---|---|---|---|
| 1 | **整树文件名 walk（默认预算）** | `src/fs-search.ts:180` `searchFilesPlain`，walk 在 `:195-233` | 351.11 ms（10 万条目树，`maxVisited=100000` 截断）〔实测〕 | 22.52 ms | **15.6×** | `fs.search` 路由（`src/index.ts:945`）→ 先试 fd → **fd 不存在**（本机与绝大多数用户机器都没有；Windows CI 用 choco 装过 fd，`ci.yml:103-104`，但用户机器没有）→ **搜索框每次按键（防抖后）都真走 JS walk** | 按键到列表从约 350 ms 降到约 23 ms；这是唯一「每次真走到」的路径（报告 §3.2） | **P0** |
| 2 | 整树文件名 walk（无预算截断，稀有词走完全树） | 同上 | 364.47 ms（访问 105 213 条目 / 211 目录 / 35 命中）〔实测〕 | 23.07 ms | **15.8×** | 同上，根目录很大且查询稀有，预算不够截断 | 同上 | P0（同一份实现，不是独立工作项） |
| 3 | 整树文件名 walk（本仓库规模） | 同上 | 12.21 ms（1 140 条目 / 17 命中）〔`cold_hot` `js.namewalk.repo.full.hotMedian`〕 | 0.43 ms | **28.4×** | 同上；小仓库的收益主要是「几乎瞬时」，绝对时间省 12 ms | 列表出现几乎无延迟；单次收益小，但每次按键都发生 | P0 |
| 4 | **批量 compact 探测**（「这个目录是否只有一个子项」） | `src/fs-tree.ts:325` `probeCompactRows` → `:342` `hasSingletonChild`；调用点在 `:207` | ≈256 ms（6 000 次探测）/ 262.13 ms（6 000 目录 + 4 000 文件的整层）〔实测，报告 §1.1 与 §5.1〕 | 7.96 ms（8 线程）/ 15.91 ms（1 线程）；含父层 readdir 的整层为 14.77 ms | **32×**（仅探测）/ **17.7×**（整层） | 挂载/展开每一层目录时，该层**目录行很多**才触发；6 000 子目录是极端形态，普通项目层通常 < 200 行 | 宽层展开从 260 ms 量级降到 15 ms 量级；普通层只省几十微秒（报告 §7 第 8 条，**推算**） | **P1** |
| 5 | **整树内容搜索 walk** | `src/fs-content-search.ts:701` `searchContentPlain`，walk 在 `:771`，单文件读取 `:648` `readSearchableLines` | 3 366.92 ms（默认预算，200 文件截断）/ 18 764 ms（预算全放开）〔实测〕 | **未测**：addon 只导出了逐段 `scanText`，没导出整树 walk（报告 §7 第 1 条）；Rust std 版已给出上限 82.80 ms / 322.26 ms | **std 40.7× / 58×**（napi 化后不会低于 std） | `fs.contentSearch` → 先试 rg → **rg 存在时正常路径根本不进 walk**（本机 rg 就在 `@vscode/ripgrep-linux-x64/bin`，命中 `src/search-engines.ts:139` 的探测路径）；只有 rg 缺失／损坏／超时才走到 | 没有 rg 的机器点「内容搜索」，从 3.4 s 降到百毫秒量级 | **P2（条件项）** |
| — | 单层列举（cap=1000，生产默认形态） | `src/fs-tree.ts:157` `listDirectory` | 2.04 ms | 1.86 ms | 1.10×（**打平**） | 挂载/展开每一层 | 无可感知收益 | **不做**（列在这里是为了说明「打平」不等于「值得」） |

三处之外的两条反直觉读数，必须放在同一张表旁边看，否则容易把该项目误判为「全面提速」：

- 单层全量列举（12 000 行对象返回）napi 版 **15.05 ms，比 JS 的 8.29 ms 更慢 0.55×**（报告 §1.1）。原因：12 000 个 `{name, isDir, isHidden, compact}` 对象跨 N-API 边界编码的成本，超过了列举本身。
- 8 线程以上不再变快：4 线程 13.84 / 8 线程 14.77 / 16 线程 15.73 ms（同一 6k4k 层，报告 §5.1），已经撞到文件系统元数据吞吐上限。

---

## 3. 不值得做清单

报告 §4 的 8 条，原样搬成表格，并补一列「如果硬做会出现什么负面结果」。这 8 条全部有实测支撑，不是判断。

| # | 项 | 实测数字 | 为什么做完也是噪声 | 如果硬做会出现什么负面结果 |
|---|---|---|---|---|
| 1 | git 输出解析（`parsePorcelainZ` / `parseNumstat`） | 0.17 ms / 0.48 ms（4 万级条目）〔实测〕 | 整条链路里占 **0.16% / 0.18%**；旁边的 `git` 子进程是 109.15 / 270.11 / 309.87 ms（报告 §1.5） | 为一个约 0.15 ms 的节省引入原生依赖与一个 ABI 兼容面；用户端到端完全感觉不到，却永久多一份维护成本 |
| 2 | 路径 patch 解析（`parseUnifiedDiff`） | 10.05 ms（+1.02 ms 分段）〔实测〕 | 跑在**浏览器**里（`src/client/diff/rows.ts:442`），host 侧原生模块物理上碰不到；且只占链路 3.4% | 要么在客户端做（.node 在浏览器加载不了，见 §4），要么把 patch 传回 host 解析再传回客户端——多两次 HTTP 往返，净变慢 |
| 3 | TTL 缓存命中路径（`listDirectoryCached` 等） | 0.002 ms〔实测，报告 §1.1〕 | 已经是 Map 查找；一次 napi 空调用本身就要 23.3 ns（报告 §2），加上参数搬运更贵 | 每次命中都要过边界，纯负收益；还会让缓存路径多一条异步分支，时序更难推理 |
| 4 | 编码探测／解码（真实窗口） | 64 KiB sniff **0.78 ms**、128 KiB page **1.63 ms**〔实测〕 | 真实调用窗口就这么大（`ENCODING_SNIFF_LIMIT` / `PAGE_BYTES`）；即使整块 5 MB 也只有 1.5×（69.04 → 45.23 ms） | 0.78 ms 变成 0.5 ms 级的差异淹没在噪声里；换来的是一条永远要跟着 encoding_rs（Rust 的字符编码库）升级的依赖 |
| 5 | UTF-16 解码 | JS **1.89 ms** / napi **8.27 ms**（5 MB）〔实测〕 | napi 反而慢 **4 倍**：encoding_rs 输出 UTF-8，还要再跨界拷一次；JS 的 `decodeUtf16` 直出 UTF-16 字符串，天生更省 | 直接是负优化。上线等于把一次打开大文件的操作做慢 4 倍 |
| 6 | 单层列举全量 12 000 行 | JS 8.29 ms / napi **15.05 ms**〔实测〕 | 12 000 个对象跨边界编码比原地建行更贵 | 越改越慢，且改的是挂载热路径上调用最频繁的函数，影响面最大、收益为负 |
| 7 | 内容匹配器搬 Rust（把文本传给 Rust 算） | JS 60.34 ms / napi 65.83 ms（整段一次）/ 179 ms（每行一次）〔实测〕 | 28.3 MB 文本过边界约 27 ms，吃掉全部计算收益；每行一次调用的边界成本 154 ns/行 × 1 161 499 行（报告 §2） | 变成 0.92× 的负收益；若按行调用则慢 3 倍。正确形态是让 Rust 自己 open/read 文件，只把结论搬回来 |
| 8 | 会话 JSON 解析折叠 | 140.93 / 164.36 / 151.80 ms（34.5 MB 真实会话）〔实测，无 Rust 对照〕 | std 没有 JSON 解析器；要用就得引 `serde_json`（Rust 的 JSON 库），按公开基准通常 1.5–3×（**推算，未实测**，报告 §7 第 2 条）；且折叠逻辑要整体移植，客户端还跑一份同样的 | 引入第三个 crate 与一段业务逻辑的第二实现；两份实现漂移 = 「同一条会话在 host 和浏览器里行数不一样」，比慢更难查 |

还有一条不属于这 8 条、但同样别做：**把浏览器端的问题当服务端来处理**。挂载时延 272.9–376.9 ms 与 longtask 84–100 ms 全部发生在浏览器（报告 §3.1，与仓库既有基线 `docs/plans/2026-08-31-perf-optimization.md` §3 一致：挂载 376.9 → 272.9 ms、最长 longtask 96 → 84 ms、核心 `client.js` 1.46 MB → 0.80 MB）。napi-rs 对这张表**零影响**。把它当理由去立项，是最容易发生的误判。

---

## 4. 硬约束与取舍

以下每条都带证据出处（背景文档 `/app/cache/dsh-tmp/napi-rs-perf/背景--发布与平台约束.md` 的小节号），本方案不能绕过任何一条。

### 4.1 发布面

| 约束 | 事实 | 对本方案的影响 |
|---|---|---|
| `files` 白名单 18 条 | `package.json:60-78`；桩包实测 `npm pack --dry-run` 结果 `entryCount = 18`，白名单外的 `lib/native.node`、`native/index.node` **都不进 tarball**；加进 `files` 才出现（背景 §2.1） | 走 npm 通道就必须显式把 `.node` 的路径写进 `files` |
| registry 通道第二份清单 | `scripts/package-registry.mjs:26-48` 是独立硬编码清单（`cp -r` 整个 `registry/`），`tests/manifest-consistency.spec.ts:149-160` 读源码文本守 chunk 那几条 | 走 npm 通道时 registry 通道会各缺一份；要么同步加，要么明确「registry 通道不提供原生加速」 |
| 安装链路禁构建脚本 | `install.ps1:93`、`:194` 明写「0.20.0 起插件不再依赖任何需要构建脚本的包」；`tests/market-manifest.spec.ts:79-85` 断言打包后 manifest 不含 `preinstall/install/postinstall/prepare`；`dsh plugin add` 实际是 pnpm，git 装法会被 `allowBuilds` 拦（DSH `lib/plugin-BGnVfe_D.js:97`），而本机 profile **没配 allowBuilds**（背景 §2.8） | **只能发预编译产物（prebuild，预先编译好的 `.node`）**，绝不能在用户机器上 `cargo build` |
| CI 现状 | `ci.yml` 三个 job 全部**无 matrix**、Node 只有 `22`（`:35`/`:91`/`:168`）、`ci-windows` 用 `choco` 装 fd/rg（`:103-104`）；`release.yml` 只在 `ubuntu-latest` 跑、timeout 30 min、单个 job 直接 `pnpm publish`（`:46-47`、`:111-116`）；**零 rust / cargo / napi 步骤、零交叉编译**（背景 §4） | 多平台二进制必须在 CI 里新增 matrix 与 rust 步骤，`release.yml` 也要从单 job 改成分平台产出再汇总 publish |
| 平台三元组 | 9 个候选（`linux-x64-gnu`、`linux-arm64-gnu`、`linux-x64-musl`、`linux-arm64-musl`、`darwin-arm64`、`darwin-x64`、`win32-x64-msvc`、`win32-arm64-msvc`、`win32-ia32-msvc`），证据见背景 §3.6；本机唯一实测点是 `linux-x64-gnu`（Debian 12 / glibc 2.36） | 「最小 4 个」还是「9 个」是必须拍板的决策（§8 第 2 条） |
| musl 无实测 | 本机 `ls /lib/ld-musl-*` → 不存在；仓库 `grep -rn "musl\|alpine"`（.md/.ts/.yml）**零命中**；上游生态部分覆盖（koffi 有 `musl_x64`，node-pty 预编译面**不含** musl）（背景 §3.4、§3.5） | musl 不能承诺；未覆盖平台与 musl 一律走 JS 兜底 |
| profile 用 `link:` 部署 + 无同步脚本 | `/root/.dsh/profiles/web/node_modules/dsh-better-sidebar` → `/app/cache/my/github/DSH-better-sidebar`；3081 是另一份 `/app/cache/tmp/dsh/my/github/DSH-better-sidebar`；仓库内「同步到副本」只有 3 处说明性文字，**没有脚本**（背景 §6.1、§6.4） | 两份副本各自要有一份 `.node`；漏一份就表现为 dlopen 失败（加载时报错），且缺同步脚本兜底 |
| `build` 第一步删 `lib/`，`lib/` 被 gitignore | `package.json:81` 的 `build` 先 `rmSync('lib')`；`.gitignore:144` = `lib/`；`git ls-files lib` 为空（背景 §1.1、§6.3） | **`.node` 不能放 `lib/` 作为交付位置**（会被删、也不入库）；只能由构建脚本在 build 之后复制进去，或放到发布面里的独立目录 |

### 4.2 与 README 承诺的冲突（单独点出）

`README.md:266` 写着：

> Windows / Linux / macOS 三平台适配（macOS 日常验证；其余经单元测试覆盖）。**插件不再包含原生依赖**（终端与 `node-pty` 已整体交还 DSH 自身），构建只需 Node + pnpm，无需编译工具链。

英文版同一段在 `README_EN.md:275`：「The plugin carries no native dependencies … so building needs only Node + pnpm, with no compiler toolchain.」

引入 napi-rs 直接推翻这句话。这不是措辞问题，它有两个真实后果：

1. **开发者承诺变了**：从「构建只需 Node + pnpm」变成「想要原生加速就需要 Rust 工具链」（可以设计成「没有 Rust 也能构建、自动降级」，见 §5 的 build 分层，这样承诺可以改写成「不需要 Rust 也能构建与运行」——但那是改写措辞，不是不存在冲突）。
2. **用户承诺变了**：从「没有原生依赖」变成「按平台带一份预编译二进制」。用户装的东西形状变了，`files` 白名单与 tarball 体积也变了。

如果只走「本地自用不发布」（§6 方案 C），npm 包表面完全不变，**这条冲突就不存在**——这也是本文建议 P0 先走方案 C 的直接原因。

### 4.3 需要同步修改的文档与断言（一旦决定发布）

| 对象 | 现状位置 | 要改成什么 | 谁在守 |
|---|---|---|---|
| `README.md` | `:266`「插件不再包含原生依赖」 | 改成「host 侧可选原生加速，缺失自动降级；构建仍只需 Node + pnpm，原生产物需 Rust 工具链（可选）」 | 人工 review |
| `README_EN.md` | `:275` 同段 | 同上英文版 | 人工 review |
| `CHANGELOG.md` / `CHANGELOG_EN.md` | 顶部新增版本节 | 加一条 feat：文件名搜索走原生 walk（平台、降级行为写清） | 人工 |
| `package.json#files` | `:60-78`（18 条） | 追加 `.node` 的平台目录条目（如 `native/**/*.node`） | `tests/market-manifest.spec.ts`（tarball 面）间接 |
| `scripts/package-registry.mjs` | `:26-48` 的 `const files = [...]` | 追加同批条目，否则 registry 通道缺文件 | `tests/manifest-consistency.spec.ts:149-160`（现在守 chunk，建议扩成守 `.node`） |
| `tests/market-manifest.spec.ts` | `:79-85` 禁生命周期脚本 | 不必改；若走平台子包，建议新增一条：子包 manifest 同样不含 `LIFECYCLE_SCRIPTS` | 新增断言 |
| `tests/manifest-consistency.spec.ts` | `:149-160` | 新增断言：`files` 与 `package-registry.mjs` 两份清单里的 `.node` 条目集合一致 | 新增断言 |
| `docs/external-plugin-guide.md` | 平台/构建相关章节 | 补一节「原生加速与降级」 | 人工 |

---

## 5. 代码放哪、怎么放

前提（用户明确要求）：**代码放在本工作区内**，即 `/code/www/my/github/DSH-better-sidebar/native/`，与 `src/`、`tests/` 平级，作为 Cargo workspace（Rust 的多 crate 工作区）随仓库入库。

### 5.1 目录结构

```
native/
├── Cargo.toml                     # workspace：members = ["crates/sidebar-native"]
├── Cargo.lock                     # 入库（构建可复现；CI 用 --locked）
├── rust-toolchain.toml            # channel = "1.100.0"（本机 cargo 1.100 才够现代 napi-rs）
├── README.md                      # 怎么编、怎么放进 lib/、两份副本怎么生效
├── crates/
│   └── sidebar-native/
│       ├── Cargo.toml             # napi 2.16 / napi-derive 2.16 / napi-build 2.7（与实测原型同版本）
│       ├── build.rs
│       └── src/
│           ├── lib.rs             # #[napi] 导出面（唯一对外接口）
│           ├── walk.rs            # 整树文件名 walk（P0）
│           ├── compact.rs         # 批量 compact 探测（P1）
│           ├── content.rs         # 内容 walk（P2，先不导出）
│           └── exclude.rs         # 字面量名字排除集合（与 JS 同语义）
├── scripts/
│   ├── build-native.mjs           # cargo build --release → 复制到 lib/native/<triple>/
│   └── copy-into-lib.mjs          # 把已有产物复制进 lib/（build 删 lib 之后跑）
└── dist/<triple>/                 # 交叉编译暂存区（gitignore）
```

三个必须写进 `.gitignore` 的新条目：`native/target/`、`native/dist/`、`*.node`。

产物落地位置是 `lib/native/<triple>/sidebar-native.node`，理由只有一个：`lib/index.js` 是 host 入口（`package.json:13`），从它出发的相对路径要能稳定解析到 `.node`。**不能把 `.node` 直接放在 `lib/` 根目录当交付物**：`pnpm build` 第一步就 `rmSync('lib')`（`package.json:81`），`lib/` 又在 `.gitignore:144` 里，既不留档也会被下一次构建清掉。所以 `.node` 的**源**在 `native/`（入库或由 CI 产出），**副本**在 `lib/native/`（构建产物，随 lib 一起被删、一起被重建）。

### 5.2 build 分层（Rust 不是构建前置条件）

`package.json:81` 现在的 `build` 是「删 lib → tsc → tsdown」。改成：

```json
"build": "node -e \"require('node:fs').rmSync('lib',{recursive:true,force:true})\" && tsc -p tsconfig.build.json && tsdown && node native/scripts/copy-into-lib.mjs",
"build:native": "node native/scripts/build-native.mjs"
```

- `copy-into-lib.mjs` 找不到 `native/dist/` 就**静默跳过并打印一行提示**，退出码 0。这样没装 Rust 的贡献者、以及 CI 的普通 job 都不受影响，README 里「构建只需 Node + pnpm」这条仍然成立。
- `build:native` 需要 Rust，只在做原生产物的机器/CI job 上跑。
- `prepublishOnly`（`package.json:82`）保持 `pnpm build`；发布流程里先在别的 job 跑 `build:native` 把产物放进 `native/dist/`，再跑 `pnpm build` 复制进 `lib/`。

### 5.3 host 侧加载器：`src/native/index.ts`（新增文件，完整）

设计原则：**降级逻辑只此一处**。调用点拿到 `null` 就原样走现有 JS 实现，不得自己写 try/catch，也不得在客户端半 import 任何东西（浏览器侧物理上加载不了 `.node`，背景 §7）。

```ts
// src/native/index.ts —— host 侧唯一的原生入口。
// 找不到/加载失败/被环境变量禁用 → 返回 null，调用方原样走现有 JS 实现。
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { debugLog } from '../search-debug.ts'

/** 原生模块的导出面，与 native/crates/sidebar-native/src/lib.rs 一一对应。 */
export interface NativeSidebar {
  /** 整树文件名 walk；Promise 形态（AsyncTask，不占事件循环）。 */
  nameWalk(root: string, query: string, maxVisited: number, maxMatches: number, excludeNames: readonly string[]): Promise<NativeNameWalk>
  /** 批量 compact 探测：一次调用传一批目录，按序返回布尔。 */
  compactProbe(paths: readonly string[], threads: number): Promise<boolean[]>
}

export interface NativeNameWalk {
  /** root 相对、'/' 分隔、已排序（与 JS 的 Array.sort() 同为 UTF-16 码元序）。 */
  matches: string[]
  /** matches 中属于目录（含指向目录的符号链接）的那部分。 */
  dirs: string[]
  truncated: boolean
}

/** undefined = 还没试过；null = 试过且不可用（进程内永久降级）。 */
let cached: NativeSidebar | null | undefined

/** 平台三元组：platform-arch-libc。musl 靠 process.report 判（glibc 版本缺席即 musl）。 */
export function platformTriple(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  const libc = platform === 'linux' && isMusl() ? 'musl' : platform === 'linux' ? 'gnu' : platform === 'win32' ? 'msvc' : ''
  return libc === '' ? `${platform}-${arch}` : `${platform}-${arch}-${libc}`
}

function isMusl(): boolean {
  const report = (process.report?.getReport?.() ?? undefined) as { header?: { glibcVersionRuntime?: string } } | undefined
  // 探不到就当 glibc：探不到的运行时（极老的 Node）本来也不会跑这个插件。
  return report?.header !== undefined && report.header.glibcVersionRuntime === undefined
}

/** 候选路径，按先后顺序尝试。第一条是同包内的平台子目录，第二条是平台子包（分发方案 B）。 */
function candidates(triple: string): string[] {
  const local = fileURLToPath(new URL(`./native/${triple}/sidebar-native.node`, import.meta.url))
  return [
    local,
    `@dsh-better-sidebar/native-${triple}`, // 平台子包（若采用 §6 方案 B）
  ]
}

function tryLoad(): NativeSidebar | null {
  // 明确的一键关停：线上出问题时不必回滚包，改环境变量即可。
  if (process.env.DSH_SIDEBAR_NATIVE === '0') return null
  const require = createRequire(import.meta.url)
  const triple = platformTriple()
  for (const spec of candidates(triple)) {
    try {
      const loaded = require(spec) as Partial<NativeSidebar>
      if (typeof loaded.nameWalk === 'function' && typeof loaded.compactProbe === 'function') {
        debugLog(`[dsh-sidebar] native=on triple=${triple}`)
        return loaded as NativeSidebar
      }
    } catch {
      // 这一条不存在或 dlopen 失败：试下一条（平台子包可能没装）。
    }
  }
  debugLog(`[dsh-sidebar] native=off triple=${triple}（走 JS 实现）`)
  return null
}

/** 取原生模块；没有就返回 null。首次调用之后结果被缓存，失败也只试一次。 */
export function nativeSidebar(): NativeSidebar | null {
  if (cached === undefined) cached = tryLoad()
  return cached
}

/** 复位缓存（单测用：模拟「有没有 .node」两种世界）。 */
export function resetNativeForTest(): void {
  cached = undefined
}
```

两个关键点，写进注释了但仍要说明：

- **必须用 `createRequire` 而不是 `import()`**：`lib/index.js` 由 tsdown 打成一个 ESM 文件（`tsdown.config.ts:329-342`，`format: ['esm']`，`platform: 'node'`，无 `external` 配置）。运行时 `require` 用变量拼路径，打包器不会把 `.node` 当模块去内联。
- **必须是 `Promise` 形态**（Rust 侧用 `AsyncTask`）：实测原型导出的是同步 `name_walk`，10 万条目要 23.07 ms 全程占着事件循环。改成 `AsyncTask` 会多一次线程池投递 + 一次 Promise 跳（**推算** < 0.1 ms，未实测，报告 §7 未覆盖这一项）。这 0.1 ms 换一个不卡的 host，值得。

### 5.4 排除规则的接法（先解决它，否则结果集会不一致）

现有 walk 对每个条目调用 `opts.exclude(absolute, name)`（`src/exclude-patterns.ts` 编译出来的 `ExcludeTest`），命中就不匹配**也不下降**。JS 回调不可能逐条目跨边界调用（每次 23.3 ns 起步，10 万条目就是另一种负优化，报告 §2）。所以要让排除规则变成**数据**传进 Rust。

改法：`ExcludeMatcher` 多两个只读字段（`src/exclude-patterns.ts:36-44` 的接口处插入）：

```ts
export interface ExcludeMatcher extends ExcludeTest {
  readonly key: string
  /** 只含「无通配符的纯名字」类模式的字面量集合，可直接传给原生实现。 */
  readonly literalNames: readonly string[]
  /** 是否含有原生实现表达不了的模式（通配符 / 路径锚定 / doublestar 头）。 */
  readonly wildcard: boolean
}
```

`compileExcludePatterns`（`src/exclude-patterns.ts:115`，返回值在 `:162`）末尾改成：

```ts
  const literalNames = compiled.filter(p => p.kind === 'name' && !/[*?]/.test(p.body)).map(p => p.body)
  const wildcard = compiled.some(p => !(p.kind === 'name' && !/[*?]/.test(p.body)))
  return Object.assign(probe, { key, literalNames, wildcard })
```

（`CompiledPattern` 现在只存 `kind` 和 `regex`（`:46-48`），要在 `:56` 的 `normalizePattern` 结果里把 `body` 一起存进去。）

语义等价性要写清：`wildcard === false` 时，原生实现拿到的是「一组名字，大小写按平台语义匹配，命中即不匹配且不下降」，与 JS 逐条 `regex.test(name)` 完全一致。默认排除列表是 `['.DS_Store', 'Thumbs.db']`（`src/prefs-shared.ts:223`），两个都是纯名字字面量——**默认配置下原生可用**。用户自己写了 `build/out`、`*.log` 这类模式时 `wildcard === true`，落回 JS walk（功能正确，只是没有加速）。这条取舍必须写进文档与决策清单，因为「真实用户 exclude 配置分布」没有数据（**缺料**）。

### 5.5 三处调用点：在哪一行插什么

**① 文件名搜索 —— `src/fs-search.ts:345` 之前插入**

现状（`:344-347`）：

```ts
  }
  const result = await searchFilesPlain(root, query, opts)
  debugLog(`[dsh-search] engine=plain …`)
  return result
```

改成（新增 14 行，`:345` 的 JS 兜底**原样保留**）：

```ts
  }
  // ── 新增：fd 缺失时先试原生整树 walk；不可用/含通配排除规则/出错，都原样落到 JS walk。
  const native = nativeSidebar()
  if (native !== null && (opts.exclude === undefined || !opts.exclude.wildcard)) {
    try {
      const walk = await native.nameWalk(
        root,
        needle,
        opts.maxVisited ?? DEFAULT_MAX_VISITED,
        maxMatches,
        opts.exclude?.literalNames ?? [],
      )
      debugLog(`[dsh-search] engine=native root=${relRoot(root)} query="${needle}" hits=${walk.matches.length} visited=? truncated=${walk.truncated} ${(performance.now() - started).toFixed(0)}ms`)
      return { matches: walk.matches, dirs: walk.dirs, truncated: walk.truncated }
    } catch {
      disableNative('nameWalk') // 进程内永久停用，避免每次按键都撞同一堵墙
    }
  }
  const result = await searchFilesPlain(root, query, opts) // ← 原 :345，不动
```

注：`hasSeparator(needle)` 分支（`src/fs-search.ts:317-321`）也走 `searchFilesPlain`，原生实现要同时支持名字匹配与路径片段匹配（`pathNeedle` 语义），否则那条分支永远没有加速——但不是 P0 必须，允许先在原生里只做名字匹配、片段查询继续走 JS。这一点写进 P0 的验收范围。

**② compact 批量探测 —— `src/fs-tree.ts:325-330` 替换**

现状：

```ts
async function probeCompactRows(rows: SidebarFsEntry[], exclude?: ExcludeMatcher, gate?: ProbeGate, concurrency = COMPACT_PROBE_CONCURRENCY): Promise<void> {
  await forEachRow(rows, concurrency, async (row) => {
    if (!row.isDir || row.broken) return
    if (await runProbe(gate, () => hasSingletonChild(row.path, exclude))) row.compact = true
  })
}
```

改成（原生可用时一次性批处理，否则原样走 32 并发的逐行探测）：

```ts
/** 目录行少于此值时不起原生调用：普通项目层 < 200 行，省下的只是几十微秒（报告 §7 第 8 条）。 */
const NATIVE_COMPACT_MIN_DIRS = 64

async function probeCompactRows(rows: SidebarFsEntry[], exclude?: ExcludeMatcher, gate?: ProbeGate, concurrency = COMPACT_PROBE_CONCURRENCY): Promise<void> {
  const dirRows = rows.filter(row => row.isDir && !row.broken)
  const native = nativeSidebar()
  if (native !== null && dirRows.length >= NATIVE_COMPACT_MIN_DIRS && (exclude === undefined || !exclude.wildcard)) {
    try {
      const verdicts = await native.compactProbe(dirRows.map(row => row.path), Math.min(8, os.availableParallelism()))
      // 8 线程是实测拐点：4/8/16 线程 13.84 / 14.77 / 15.73 ms（报告 §5.1）。
      for (let i = 0; i < dirRows.length; i += 1) if (verdicts[i] === true) dirRows[i]!.compact = true
      return
    } catch {
      disableNative('compactProbe')
    }
  }
  await forEachRow(dirRows, concurrency, async (row) => {
    if (await runProbe(gate, () => hasSingletonChild(row.path, exclude))) row.compact = true
  })
}
```

注意语义对齐的三处：`hasSingletonChild` 跳过 `.` 开头的条目（`:350`）、跳过 exclude 命中的条目（`:351`）、且唯一子项是符号链接时返回 false（`:357`）。原生实现必须照抄这三条，其中「exclude 命中」用 §5.4 的 `literalNames`。

**③ 内容搜索 —— `src/fs-content-search.ts:852` 之前插入（P2，默认不实现）**

现状（`:852`）：`return searchContentPlain(root, needle, scopes, opts)`。P2 时在它之前加一段原生尝试，条件比前两处严格：

```ts
  // 只在 rg 完全不可用时才考虑（正常路径 rg 已在 contentSearch 里返回，:841-851）。
  const native = nativeSidebar()
  if (native !== null && process.env.DSH_SIDEBAR_NATIVE_CONTENT === '1') {
    try {
      return await native.contentWalk({ root, needle, scopes: serializableScopes(scopes), opts: pickWireOpts(opts) })
    } catch {
      disableNative('contentWalk')
    }
  }
  return searchContentPlain(root, needle, scopes, opts)
```

为什么 P2 要这么克制：`buildContentFilter`（include/exclude 作用域、glob、`prefExclude`、`gitFiles` 集合）是业务判断层，整个搬进 Rust 属于逻辑移植，不是热点替换；napi 版整树内容搜索也**根本没测**（报告 §7 第 1 条），只有 std 上限。

### 5.6 Rust 侧：导出面与 walk 主体（新增文件，可直接落地）

`native/crates/sidebar-native/Cargo.toml`：

```toml
[package]
name = "sidebar-native"
version = "0.1.0"
edition = "2021"

[lib]
crate-type = ["cdylib"]

[dependencies]
napi = { version = "2.16", default-features = false, features = ["napi4", "async"] }
napi-derive = "2.16"

[build-dependencies]
napi-build = "2.7"

[profile.release]
opt-level = 3
lto = true
codegen-units = 1
panic = "abort"
```

`native/crates/sidebar-native/src/lib.rs` 的导出面（与 §5.3 的 `NativeSidebar` 一一对应）：

```rust
#[macro_use]
extern crate napi_derive;

mod compact;
mod exclude;
mod walk;

use napi::bindgen_prelude::*;

#[napi(object)]
pub struct NameWalkResult {
  pub matches: Vec<String>,
  pub dirs: Vec<String>,
  pub truncated: bool,
}

/// 整树文件名 walk。AsyncTask：10 万条目要 23 ms 量级，不能占着事件循环。
#[napi(ts_return_type = "Promise<NameWalkResult>")]
pub fn name_walk(
  root: String,
  query: String,
  max_visited: u32,
  max_matches: u32,
  exclude_names: Vec<String>,
) -> AsyncTask<walk::NameWalkTask> {
  AsyncTask::new(walk::NameWalkTask { root, query, max_visited, max_matches, exclude_names })
}

#[napi(ts_return_type = "Promise<Array<boolean>>")]
pub fn compact_probe(paths: Vec<String>, threads: u32) -> AsyncTask<compact::CompactProbeTask> {
  AsyncTask::new(compact::CompactProbeTask { paths, threads })
}
```

`native/crates/sidebar-native/src/walk.rs` 的 walk 主体（语义逐条对齐 `src/fs-search.ts:180-238`，含预算截断顺序）：

```rust
use std::fs;
use std::path::{Path, PathBuf};

/// src/search-engines.ts 的 SKIP_DIR_NAMES（大小写不敏感）
const SKIP: &[&str] = &[
  ".git", "node_modules", ".pnpm-store", ".yarn", ".turbo", ".turbopack", ".next", ".nuxt",
  ".output", ".cache", ".parcel-cache", "coverage", "dist", "build", "out", ".worktrees",
  ".worktree", "target", "venv", ".venv", "__pycache__", ".umi", ".umi-production", ".dumi",
];

pub struct NameWalkTask {
  pub root: String,
  pub query: String,
  pub max_visited: u32,
  pub max_matches: u32,
  pub exclude_names: Vec<String>,
}

pub struct State {
  needle: String,
  exclude: Vec<String>,
  matches: Vec<String>,
  dirs: Vec<String>,
  visited: u32,
  max_visited: u32,
  max_matches: u32,
  truncated: bool,
}

#[napi]
impl Task for NameWalkTask {
  type Output = crate::NameWalkResult;
  type JsValue = crate::NameWalkResult;

  fn compute(&mut self) -> napi::Result<Self::Output> {
    let mut st = State {
      needle: self.query.trim().to_lowercase(),
      exclude: self.exclude_names.iter().map(|n| n.to_lowercase()).collect(),
      matches: Vec::new(),
      dirs: Vec::new(),
      visited: 0,
      max_visited: self.max_visited,
      max_matches: self.max_matches,
      truncated: false,
    };
    if st.needle.is_empty() {
      return Ok(crate::NameWalkResult { matches: vec![], dirs: vec![], truncated: false });
    }
    walk(&Path::new(&self.root), "", &mut st);
    // JS 的 Array.sort() 是 UTF-16 码元序，不是 UTF-8 字节序 —— 非 ASCII 名字上两者不同。
    st.matches.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    st.dirs.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    for m in st.matches.iter_mut() { *m = m.replace('\\', "/"); }
    for d in st.dirs.iter_mut() { *d = d.replace('\\', "/"); }
    Ok(crate::NameWalkResult { matches: st.matches, dirs: st.dirs, truncated: st.truncated })
  }

  fn resolve(&mut self, _env: napi::Env, output: Self::Output) -> napi::Result<Self::JsValue> {
    Ok(output)
  }
}

fn walk(dir: &Path, rel_dir: &str, st: &mut State) {
  if st.truncated { return; }
  let rd = match fs::read_dir(dir) { Ok(v) => v, Err(_) => return }; // 权限错误整层跳过，不失败整次搜索
  // libuv 的 readdir 是 alphasort 后的字节序（报告 §6.4）：不显式排序，截断点就对不上。
  let mut entries: Vec<_> = rd.flatten().collect();
  entries.sort_by_key(|e| e.file_name());
  for entry in entries {
    st.visited += 1;
    if st.visited > st.max_visited { st.truncated = true; return; }
    let name = entry.file_name().to_string_lossy().into_owned();
    let lower = name.to_lowercase();
    if SKIP.iter().any(|s| *s == lower) { continue; }
    if st.exclude.iter().any(|s| *s == lower) { continue; }
    let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
    let is_symlink = entry.file_type().map(|t| t.is_symlink()).unwrap_or(false);
    let rel = if rel_dir.is_empty() { name.clone() } else { format!("{rel_dir}/{}", name) };
    if lower.contains(&st.needle) {
      st.matches.push(rel.clone());
      // 目录行，或指向目录的符号链接（JS 的 isDirectoryEntry 会 stat 链接）——只有命中才 stat。
      let dir_like = is_dir || (is_symlink && fs::metadata(entry.path()).map(|m| m.is_dir()).unwrap_or(false));
      if dir_like { st.dirs.push(rel.clone()); }
      if st.matches.len() >= st.max_matches as usize { st.truncated = true; return; }
    }
    if is_dir && !is_symlink { walk(&entry.path(), &rel, st); }
  }
}
```

`native/crates/sidebar-native/src/compact.rs` 的 `compute` 用固定大小的线程池跑 §5.5 ② 的三条语义：跳过 `.` 开头、跳过 `exclude_names`、唯一子项是符号链接则 false。

三条必须写进代码注释的对齐点（都是踩过的坑，报告 §6.4）：

1. `read_dir` 必须显式按字节排序（libuv 返回的是 `alphasort` 序）；
2. `SKIP` 与 exclude 都是**大小写不敏感的精确匹配**；
3. 字面量匹配用 `contains` 时，命中后 JS 的 `indexOf` 链只前进 1 个字符（可重叠计数）——walk 里用 `contains` 天然等价，但 P2 的命中计数必须按 1 前进。

---

## 6. 二进制怎么到用户机器

三个候选，逐个写清代价。**无论选哪个，未覆盖平台、musl、加载失败一律走 JS 兜底**（`nativeSidebar()` 返回 `null`，行为与今天完全一致，见 §9）。

### 方案 A：同包内、`files` 白名单放平台子目录

`native/<triple>/sidebar-native.node`，`files` 追加 `native/**/*.node`，`package-registry.mjs` 追加同批条目。

| 维度 | 内容 |
|---|---|
| 优点 | 一个包名、一次 publish；安装链路零脚本（不违反 `install.ps1:93` 的承诺）；`files` 白名单的语义已被实测钉死（背景 §2.1），没有新机制要验证 |
| 缺点 | 所有平台的 `.node` 都进每个用户下载的 tarball（实测原型产物 550 KB，正式产物量级待测〔缺料〕；4 平台**推算** 2 MB 级）；`release.yml` 现在是单 ubuntu job 直接 publish（`:46-47`、`:111-116`），要改成先在多 runner 产出再汇总 |
| 对现有安装承诺的影响 | 不破坏「安装不需要构建脚本」；但破坏 README:266「不包含原生依赖」（§4.2），且 tarball 变大 |
| 需要新增的 CI 步骤 | 每个平台 job：装 rust（stable 1.100）+ `pnpm build:native` + 上传 artifact；publish job：下载全部 artifact 到 `native/<triple>/` 再 `pnpm build && pnpm publish` |

### 方案 B：`optionalDependencies` 平台子包（napi-rs 标准做法）

主包声明 `optionalDependencies`（可选依赖）：`@dsh-better-sidebar/native-linux-x64-gnu` 等 4–9 个，每个子包带 `os` / `cpu` / `libc` 元数据。

| 维度 | 内容 |
|---|---|
| 优点 | 用户只装自己平台那一份，体积最小；与 pnpm 的 `os`/`cpu`/`libc` 解析天然对齐；上游有现成范式（`node-addon-require-builtin` 的 9 元组，且其预编译产物标 `napi-v9` 却能在 `napi: 10` 的 Node 24 上跑 → ABI 跨 Node 大版本可用，背景 §3.3）；主包 `files` 不必塞二进制 |
| 缺点 | 4–9 个新包名，每个都要在 npmjs.com 登记一次 Trusted Publishing（`release.yml:14-23` 是按包名登记的）；registry 通道（`package-registry.mjs` 只 `cp -r lib/`，背景 §2.2）**装不到依赖树**，该通道用户必然降级；profile 的 pnpm 配置对新包发布有 `minimumReleaseAge` 类门槛风险（`install.sh:92-112` 已有同类处理，**推断**） |
| 对现有安装承诺的影响 | 安装仍无脚本；但「不包含原生依赖」同样被推翻，且用户装了 1 个额外包 |
| 需要新增的 CI 步骤 | 每个三元组一个 job：rust + `build:native` + 子包 `npm publish`（带 provenance）；主包 publish 前锁定子包版本；新增一个 job 校验 `optionalDependencies` 与产物目录一一对应 |

### 方案 C：只在本地自用，不发布

`.node` 只放进两份部署副本（`/app/cache/my/github/DSH-better-sidebar` 与 `/app/cache/tmp/dsh/my/github/DSH-better-sidebar`）的 `lib/native/<triple>/`。

| 维度 | 内容 |
|---|---|
| 优点 | 不动 `files`、不动 registry 清单、不动 `release.yml`、**不与 README:266 冲突**（npm 包表面完全不变）；立刻能吃到 15.6–28.4×；P0 可以先用它验收正确性与真实收益，再决定要不要发布 |
| 缺点 | npm 用户永远走 JS，收益只属于本机；两份副本各要一份 `.node`（没有同步脚本，背景 §6.4）；`pnpm build` 删 `lib/`（`package.json:81`），每次构建后要重跑 `node native/scripts/copy-into-lib.mjs`，忘了就静默降级 |
| 对现有安装承诺的影响 | 无（发布面零变化） |
| 需要新增的 CI 步骤 | 无（CI 不跑 `build:native`，普通 job 行为不变） |

### 推荐

**P0 走方案 C，验收收益与结果集一致性；通过后按方案 B 发布。理由三条：**

1. C 把「值不值得」和「怎么发」分开。收益实测 15.6–28.4× 与结果集一致性（报告 §0、§6.4）都是硬的，先用最小代价拿真实数字；为一个还没在真机上验收的特性先推翻 README 承诺、先加 4–9 个包名，顺序反了。
2. B 是生态标准形态，体积与平台语义最干净，且上游有可直接照抄的元数据范式（背景 §3.3）。A 的唯一优势是「少 4 个包名」，代价是每个用户多下几 MB——不值得。
3. **所有方案都接受同一条兜底**：musl、未覆盖三元组、`.node` 缺失、dlopen 失败、`DSH_SIDEBAR_NATIVE=0`，全部落到现有 JS 实现。任何一条兜底失效，方案本身就不合格（§9 有对应断言）。

---

## 7. 分阶段落地计划

工作量按「1 名熟悉本仓库、有 Rust/napi 基础的工程师，不含 code review 与发布窗口」估算。人日给区间，区间下限 = 一路顺利，上限 = 遇到一次真机不一致。

### P0：加载器 + 整树文件名 walk

| 项 | 内容 |
|---|---|
| 改动文件 | `src/fs-search.ts`（`:345` 前插入原生尝试）；`src/exclude-patterns.ts`（`ExcludeMatcher` 加 `literalNames` / `wildcard`，`compileExcludePatterns` 一起填）；`package.json`（`build` 末尾挂复制脚本 + 新增 `build:native`）；`.gitignore`（`native/target/`、`native/dist/`、`*.node`）；`tsdown.config.ts` 若发现 `createRequire` 被处理则加 `external`（预期不需要） |
| 新增文件 | `src/native/index.ts`（§5.3 全文）；`native/Cargo.toml`、`native/Cargo.lock`、`native/rust-toolchain.toml`、`native/README.md`；`native/crates/sidebar-native/{Cargo.toml,build.rs,src/lib.rs,src/walk.rs,src/exclude.rs}`；`native/scripts/{build-native.mjs,copy-into-lib.mjs}`；`tests/fs-search-native-parity.spec.ts` |
| 预期收益 | 本仓库 12.21 ms → 0.43 ms（**28.4×**）；10 万条目树默认预算 351.11 ms → 22.52 ms（**15.6×**），走完全树 364.47 → 23.07 ms（**15.8×**）〔报告 §1.2，全部实测；napi 版本含边界开销〕 |
| 验证方式 | ① 单测：同一夹具上 `searchFiles` 走原生与强制走 JS，断言 `matches` **逐行相等（含顺序）**、`dirs` 相等、`truncated` 相等；夹具含非 ASCII 名字（`Ä`/`ß`/`中`）、符号链接目录、999/1000/1001 条目的预算边界；② 排除规则：`wildcard === true` 时断言原生**未被调用**（mock `nativeSidebar()`），结果与 JS 一致；③ 基准：复用 `/app/cache/dsh-tmp/napi-rs-perf/bench/bench-js.mjs` 与 `bench-napi.mjs`，把 `rust-napi/napi_perf_bench.node` 换成本仓库产物，复跑 `searchFilesPlain` 的三个用例（tree100k 全走、默认预算、DSH 仓库），数字应落在报告 §1.2 的同一量级；**不新增 e2e**（本任务口径；仓库既有 Playwright lane 不动） |
| 回滚方式 | 三级，全部不需要回滚包：① `DSH_SIDEBAR_NATIVE=0` 环境变量；② 删 `lib/native/<triple>/sidebar-native.node`（loader 返回 `null`）；③ `git revert`（原生代码全在新增文件里，JS 侧只有 14 行插入 + 2 个只读字段） |
| 风险 | 排序/折叠语义不一致（UTF-16 序 vs UTF-8 字节序，报告 §7 第 7 条：非 ASCII 折叠**未覆盖**）；`AsyncTask` 引入的 Promise 跳（推算 < 0.1 ms，未实测）；`createRequire` 相对路径被 tsdown 处理导致找不到 `.node`（用 `new URL(..., import.meta.url)` 规避，但必须真构建一次验证——注意本项目禁止在仓库目录 build，按环境规则到 `/app/cache` 副本执行） |
| 工作量 | **2.5–4 人日**：加载器与构建脚本 0.5，Rust walk + 语义对齐 1.0–1.5，exclude 数据化 0.5，单测与基准复跑 0.5–1.0，副本部署与真机确认 0.5 |

### P1：compact 探测批量化

| 项 | 内容 |
|---|---|
| 改动文件 | `src/fs-tree.ts`（`probeCompactRows` `:325-330` 重构，见 §5.5 ②，新增 `NATIVE_COMPACT_MIN_DIRS = 64` 阈值）；`src/native/index.ts` 的 `NativeSidebar` 已含 `compactProbe`，无需改接口 |
| 新增文件 | `native/crates/sidebar-native/src/compact.rs`；`tests/fs-tree-native-compact.spec.ts` |
| 预期收益 | 6 000 目录层 262.13 ms → 14.77 ms（**17.7×**，8 线程）；仅探测 256 ms → 7.96 ms（**32×**）；**普通项目层（< 200 目录行）收益只有几十微秒**（报告 §7 第 8 条，推算），所以必须带阈值，否则为小层多付一次调用 |
| 验证方式 | ① 单测：同一层夹具，`compact` 标记逐行相等（原生 vs JS），覆盖「唯一子项是符号链接」「唯一子项是 `.` 开头」「排除名唯一子项」「空目录」「两个子项」五种语义；② 断言目录行数 < 64 时不起原生调用；③ 基准复用 `bench-napi.mjs` 的 `compactProbe.6000paths`（实测 8 线程 7.96 ms / 1 线程 15.91 ms） |
| 回滚方式 | 同 P0（环境变量或删 `.node`），删除后 `probeCompactRows` 走原 32 并发实现 |
| 风险 | 与 `hasSingletonChild` 的三条跳过语义漂移（会改变折叠展开行为，用户可见但不易察觉）；`fs.trees` 批量列层时每层各一次原生调用的累积（`FS_TREES_MAX_PATHS` 层 × 一次调用，单次 23.3 ns 边界可忽略，但线程池调度次数需观察） |
| 工作量 | **1.5–3 人日**：Rust compact + 线程池 0.5–1.0，阈值与接入 0.5，语义单测 0.5–1.0 |

### P2：内容搜索 walk 兜底（仅 rg 缺失时）

| 项 | 内容 |
|---|---|
| 改动文件 | `src/fs-content-search.ts`（`:852` 前插入，见 §5.5 ③）；`src/native/index.ts` 扩 `contentWalk` 类型 |
| 新增文件 | `native/crates/sidebar-native/src/content.rs`；`tests/fs-content-search-native-parity.spec.ts` |
| 预期收益 | 上限来自 Rust std：默认预算 3 366.92 ms → 82.80 ms（**40.7×**）；预算全放开 18 764 ms → 322.26 ms（**58×**）。**napi 版未测**（报告 §7 第 1 条），返回值要带命中行文本与上下文，边界成本按 0.15 ms/MB 估（400 命中约 100 KB，**推算**可忽略） |
| 真触发条件 | **只有 rg 缺失或损坏时才有收益**。本机 rg 存在（`@vscode/ripgrep-linux-x64/bin`，命中 `src/search-engines.ts:139`），正常路径不进 walk（报告 §3.2） |
| 验证方式 | ① 逐行一致：`matches`（path/count/truncated/hits 里 line/column/length/text/before/after）全等；② 预算截断点一致（注意报告 §6.4 第 5 条：`visited` 会把文件数两次，两侧都要照抄）；③ 用 `DSH_RG_DISABLE` 类的测试注入强制走 walk，再对比 |
| 回滚方式 | 默认关闭：环境变量 `DSH_SIDEBAR_NATIVE_CONTENT !== '1'` 就不进原生分支，代码在也不生效 |
| 风险 | 作用域与过滤层（`buildContentFilter`、includeGlobs、`gitFiles`、`prefExclude`）移植到 Rust 属于业务逻辑重写，最易出错；测不出来（napi 未测）意味着收益是推算而非实测 |
| 工作量 | **4–8 人日**：类型/线协议 0.5，walk + 读文件 + 匹配器 1.5–3.0，作用域与过滤层 1.5–3.0，一致性单测 1.0–1.5 |

### P3：护栏——不许把浏览器端问题往 napi 上推

| 项 | 内容 |
|---|---|
| 改动文件 | 无代码改动。新增一节到 `docs/plans/2026-08-31-perf-optimization.md` 的相邻文档或本文件 §3 尾部即可（已写）；review 清单里加两条判断 |
| 新增文件 | 无 |
| 预期收益 | 不是性能收益，是防止误立项：**任何「卡顿」工单先定位到哪一侧**。浏览器侧指标（挂载 272.9–376.9 ms、longtask 84–100 ms、bundle 体积、拖拽帧间隔 8/10/11 ms，报告 §3.1）不允许成为原生模块的立项理由 |
| 验证方式 | 引用现有两道门即可，不新增测试：`tsdown.config.ts:259-279` 的客户端 bundle 纯度门（任何 Node builtin 直接 throw）+ `tests/manifest-consistency.spec.ts:66-74` 的 client `require` 白名单 7 项。这两道门已经保证 `.node` 进不了浏览器侧 |
| 回滚方式 | 不适用 |
| 风险 | 唯一的风险是「护栏写了但没人读」；因此把它写进 review 清单而不是只写文档 |
| 工作量 | **0.5 人日** |

另外两条与项目规范直接相关的红线，写在这里防止施工时踩：**不新增文件系统 watch 监听**（插件规范「开发要求」第一条，无明确提示词不允许），**不新增轮询**（同一节：能不用轮询就不用）。本方案三处都是「请求进来时同步算完」，不引入任何后台监听或定时器。

---

## 8. 决策点清单

四条都要用户拍板，逐条给选项与后果。**没拍板之前不动代码。**

### 决策 1：是否接受引入原生依赖（推翻 README:266 的承诺）

| 选项 | 后果 |
|---|---|
| **A. 接受，但只在本地生效（先走方案 C）** | README 不用改、npm 包表面不变、CI 不变；只有本机两份副本拿到 15.6–28.4×。代价：npm 用户没有收益 |
| B. 接受并发布（方案 A 或 B） | 拿到全部用户收益；必须同步改 `README.md:266`、`README_EN.md:275`、`CHANGELOG`、两份文件清单与相关断言（§4.3），并新增 CI matrix |
| C. 不接受，整个方案否决 | 保持「零原生依赖」承诺，代价是「搜索每次按键卡 350 ms」这个真实问题继续存在；替代路线只有「把 fd 打进包」或「改搜索交互（延迟触发/增量）」，都超出本文范围 |

### 决策 2：平台覆盖范围

| 选项 | 后果 |
|---|---|
| **A. 最小 4 个：`linux-x64-gnu` / `darwin-arm64` / `darwin-x64` / `win32-x64-msvc`** | 覆盖本机实测点 + README 声明的三平台主流架构；未覆盖的 arm64 Linux、musl、Win-ARM、32 位 Win 走 JS 兜底（行为与今天一致）。证据支持：`linux-x64-gnu` 是本机唯一实测点，`darwin-arm64` 是 README 说的「日常验证」平台，`win32-x64` 有 19 处 win32 分支与 `ci-windows` 全量测试（背景 §3.6） |
| B. 9 个三元组全出 | 与上游 `node-addon-require-builtin` 一致（背景 §3.3）；代价是 9 个包名/9 个 CI job，而其中 `linux-*-musl`、`win32-ia32-msvc`、`win32-arm64` **在本仓库零证据、零测试点**（背景 §3.5、§3.6），等于发没人验证过的二进制 |
| C. 只出 `linux-x64-gnu` | 最小成本，只服务本机/同类 Linux；用户侧除 linux-x64 外全部兜底。适合只想先验证收益的情形 |

### 决策 3：二进制分发方式

| 选项 | 后果 |
|---|---|
| A. 同包 + `files` 白名单（§6 方案 A） | 一次 publish 搞定；tarball 对每个用户膨胀到多平台总量（推算 2 MB 级）；`release.yml` 单 job 要拆成 matrix + 汇总 |
| **B. `optionalDependencies` 平台子包（§6 方案 B，本文推荐）** | 体积最省、平台语义最干净、生态标准；代价是 4–9 个包名要在 npm Trusted Publishing 逐个登记，registry 通道用户必然降级 |
| C. 只在本地自用不发布（§6 方案 C） | 发布面零改动、与 README 承诺不冲突；收益仅本机。**建议作为 P0 的落地形态** |

### 决策 4：是否只做 P0/P1

| 选项 | 后果 |
|---|---|
| **A. 只做 P0 + P1（本文推荐）** | 覆盖「每次按键都真走到」的唯一路径 + 宽层挂载；合计 4–7 人日。P2 不做，因为 rg 存在时收益为 0，且 napi 版未测，收益是推算 |
| B. P0 + P1 + P2 | 多 4–8 人日，换来「rg 缺失的机器上内容搜索从 3.4 s 到百毫秒」；只有在出现真实「rg 缺失」工单后才值得 |
| C. 只做 P0 | 最小步：3–4 人日拿到 15.6–28.4×，先看真机效果再决定 P1 |

### 决策 5：内存这件事的优先级

| 选项 | 后果 |
|---|---|
| **A. 先做 J 系列（主项 J1–J4 四条，合计 3–5.5 人日；加 J5 收尾约 3.3–6 人日）（本文推荐）** | 拿到 60–200 MB 量级的峰值削减和 70 MB 的常驻回收，而且 `DSH_SIDEBAR_NATIVE=0` 拦不住这些收益。对比原生 P0 的 2.5–4 人日买 15.6–28.4×，这四条的收益量级高一个数量级（J1 一条就削 106 MB 合计峰值 vs 2–10 MB），且不碰发布面、不推翻 README 那条承诺 |
| B. 只做 J1（1–2 人日） | 单条收益最大：36.5 MB 会话峰值 163.4 → 57.3 MB（−65%）、ΔRSS 179.7 → 50.9（−72%）。适合先拿一条证明"改 JS 比上 Rust 划算"，再谈其余四条 |
| C. 暂不做 | 现状不变：没有泄漏（§10.3 的 `mixed-200` 是平的），但一台 host 上同时打开几个大会话就会顶到 200 MB 以上的瞬时峰值，目录层缓存那 70 MB 会一直在 |

---

## 9. 验证与守护

### 9.1 证明「没变慢」

1. **结果集逐行一致**（最硬的一条）：单测里对同一夹具跑两条路径，断言 `matches` 数组**逐元素、逐顺序**相等，`dirs` 相等，`truncated` 相等。夹具必须包含：非 ASCII 名字、符号链接目录、符号链接文件、`node_modules`/`.git` 等跳过名、预算边界（999 / 1000 / 1001 个条目）、空目录、权限不可读目录。
2. **排序一致**：JS 的 `Array.sort()` 是 UTF-16 码元序，Rust `String` 的默认排序是 UTF-8 字节序，两者在非 ASCII 上不同（报告 §7 第 7 条明确说非 ASCII 折叠**未覆盖**）。故 Rust 侧必须显式按 UTF-16 排序（§5.6 已有），并**用非 ASCII 夹具把这条钉死**。
3. **截断位一致**：`maxVisited` 与 `maxMatches` 两个预算，任一侧算法少一步，命中数就会差一个。参考报告 §6.4 的第 1、4、5 条三个坑（alphasort 顺序、`split` 末尾空元素、内容搜索的 `visited` 双计）。
4. **基准复跑**：直接用 `/app/cache/dsh-tmp/napi-rs-perf/bench/` 的脚本，`bench-js.mjs` 与 `bench-napi.mjs` 对同一份数据跑，数字应落在报告 §1.2 / §1.1 的同一量级（报告 §7 第 5 条提醒：同一命令跨轮差异可达 2–4×，结论用中位不用单次）。

### 9.2 证明「没改变行为」

| 场景 | 断言 |
|---|---|
| 没有 `.node`（最常见状态：用户机器、CI、没跑 `build:native`） | `nativeSidebar()` 返回 `null`；搜索结果与今天完全一致；日志只打一行 `native=off`，不 warn、不刷屏、不抛 |
| `.node` 存在但 dlopen 失败（ABI 不匹配、glibc 太老、被杀软改坏） | `tryLoad` 捕获后返回 `null`；**不重试**（缓存住），不污染后续请求 |
| 原生实现抛错（Rust panic / 参数错误） | 调用点 `catch` → `disableNative()` 进程内永久停用 → 该次请求原样落回 JS walk，用户看到的结果不变 |
| 排除规则含通配符 | 原生分支**不进**，结果与 JS 一致；断言用 mock 检查 `nameWalk` 未被调用 |
| `DSH_SIDEBAR_NATIVE=0` | 与「没有 `.node`」完全等价（这是线上应急开关，必须有测试） |
| 客户端半 | 不动一行。`tsdown.config.ts:259-279` 的纯度门会在任何 Node builtin 出现在 client bundle 时直接 throw；`tests/manifest-consistency.spec.ts:66-74` 的 `require` 白名单只有 7 项。**不需要新增测试，但不能绕过** |

### 9.3 部署到 3080 / 3081 两份副本的事实

- 3080（profile `web`）加载 `/app/cache/my/github/DSH-better-sidebar`，3081（profile `web-sidebar`）加载 `/app/cache/tmp/dsh/my/github/DSH-better-sidebar`。两边都是 `link:` 依赖（profile 的 `node_modules/dsh-better-sidebar` 是符号链接，背景 §6.1、§6.2），所以**两份副本各自要有一份 `lib/native/<triple>/sidebar-native.node`**，缺一份就是那一边静默降级（不会报错，只会慢——这是最容易被漏掉的现象）。
- 仓库内**没有同步脚本**（背景 §6.4 已确认，只有 3 处说明性文字）。所以部署步骤必须写进 `native/README.md`：

```bash
# 在副本里构建（不在 /code/www 下 build）
cd /app/cache/my/github/DSH-better-sidebar
pnpm build:native      # 需要 Rust；产物进 native/dist/<triple>/
pnpm build             # 删 lib → tsc → tsdown → 复制 native/dist → lib/native
# 3081 副本同样两步
cd /app/cache/tmp/dsh/my/github/DSH-better-sidebar
pnpm build:native && pnpm build
```

- `pnpm build` 第一步删 `lib/`（`package.json:81`），所以**每次构建之后都必须重新复制**——这就是把复制挂进 `build` 而不是让人手记的原因。
- 验收方式（不需要重启也能判）：`node -e "require('/app/cache/.../lib/native/linux-x64-gnu/sidebar-native.node')"` 能加载；再触发一次文件名搜索，host 日志出现 `native=on triple=linux-x64-gnu`。两份副本各查一次。

### 9.4 不做的事

- 不新增 e2e（本任务口径；仓库既有 Playwright lane 不动）。
- 不新增文件系统 watch、不新增轮询（插件规范「开发要求」）。
- 不在 `/code/www/my/github/DSH-better-sidebar` 下执行 build/test（环境规则：构建在 `/app/cache` 副本里做）。

---

## 10. 服务端内存：Rust 能压多少、压不动什么

这一节换了一份口径来源：`报告 §x` 一律指 `/app/cache/dsh-tmp/napi-rs-perf/报告--内存实测.md`（前九节引用的 `报告--实测.md` 是另一份，那份只量时间，不量内存）。原始样本是同目录的 `measurements-memory.json` 与 `measurements-memory-hits-2000.json` / `-20000.json`。被测代码和内存报告一致：HEAD `bca34a1` + 工作区未提交改动。`文件:行` 我按当前工作区重新核了一遍，有几处与内存报告差 2 行以内（`fs-tree.ts` 的缓存常量在 `:125`、淘汰在 `:138`），本文用核对后的行号。

术语先对齐，后面不再解释。**napi-rs** 是用 Rust 写 Node 原生模块的框架，产物是一个 `.node` 文件，经 **N-API**（Node 的稳定 C ABI）被 JS 直接 `require`；**RSS**（Resident Set Size，常驻集大小）是进程真正占住的物理内存，峰值取内核的 `VmHWM`；**V8 堆**（`heapUsed`）是 JS 对象的记账区；**external**（外部内存）是 Buffer 以及 malloc 区里被 JS 持有引用的那部分；**off-heap**（堆外内存）指不归 V8 管的 native 分配——它一样算进 RSS。

### 10.1 先校准口径：只盯 heapUsed 会低估一半

内存报告 §0.1 的发现，四个数摆出来就够（实测）：

```
baseline    heapUsed 8.4MB  external 8.6MB
读完 20MB   heapUsed 8.7MB  external 28.7MB (arrayBuffers 20.1)
解码后      heapUsed 8.7MB  external 48.7MB   ← 字符串在这
stringify   heapUsed 29.0MB external 48.7MB   ← JSON 字符串在这
```

读完 20 MB 文件再解码成字符串，`heapUsed` 只动了 0.3 MB，`external` 涨了 40 MB。也就是说「整段文件 → JS 字符串」这一步根本不是 V8 堆压力，是 malloc 区压力：RSS 一样付钱，只看 `heapUsed` 的监控会当成没发生。这一节所有表按 `heapUsed` / `external` / `合计`（两者相加）/ RSS 四列给，不单给堆。

### 10.2 静态排查：谁在持有内存，上界松不松

范围是 host 侧 `src/*.ts`（不含 `src/client/`）。内存报告 §1.1 数了 20 个跨请求结构：12 个有硬上界、5 个上界偏松、只有 3 个真无界（`git-cache` 的单份字节、`runGitLocal` 的 stdout、`pathTopCache` / `linkedWorktreeCache`）。§1.2 的单次请求里另有 3 处会撑峰值。合起来值得写进方案的是下面 10 行，按报告的四类分：有界但很松、只限条数不限字节、压根无界、一次性整段读入。

| # | 结构 | 文件:行 | 上界 | 判定 |
|---|---|---|---|---|
| 1 | `directoryCache` 目录层缓存 | `src/fs-tree.ts:97`（上界 `:125`，淘汰 `:138`） | 条目 512 × 每层 1000 行 | ⚠️ 有界但上界很松：跑满 512 条时实测常驻 **+70.8 MB**（报告 §2.4） |
| 2 | `cacheEntries`（git 读路由缓存） | `src/git-cache.ts:71`（上限 `:44`） | 64 份，值是整份响应，含完整 patch 字符串 | ❌ 只限条数不限字节 |
| 3 | 会话冷读缓存 `state.entries` | `src/session-cache.ts:46`（淘汰 `:155`） | 32 条，值是整个会话的事件日志 | ❌ 只限条数不限字节 |
| 4 | `runGitLocal` 的 stdout | `src/git.ts:568` | 无。没有 `maxBuffer`，也没有流式 | ❌ 完全无界（本插件唯一的"无界单份"） |
| 5 | 会话/历史 jsonl 装载 | `src/prompt-history-persist.ts:485-486`；`src/session-store.ts:36` | 无。`readFile` + `split` + 逐行 parse，或 `handle.read()` 一次返回全部事件 | ❌ 整段读入（本报告最大一笔，§10.3） |
| 6 | rg 引擎事件缓冲 `lines[]` | `src/search-engines.ts:268`；上限算法 `src/fs-content-search.ts:510` | `cap` 随命中预算线性放大，2 万命中 ≈ 12 万行 JSON | ⚠️ 上限跟着预算走，且搜索返回后实测仍有 ~25.5 MB 未释放 |
| 7 | 提示历史项目索引 `projects` | `src/prompt-history-persist.ts:327` | 5000 记录/项目（`:36`），**项目数没有上限** | ⚠️ 单项目最坏 ≈40 MB（推算：5000 × 8000 字符） |
| 8 | `pathTopCache` / `linkedWorktreeCache` | `src/active-worktree.ts:58` / `:59` | 无条目上限、无 TTL、无淘汰 | ❌ 小对象，但会长跑永久增长 |
| 9 | `activeWorktreeRootCache` / `repoRootsCache` | `src/active-worktree.ts:57` / `src/git.ts:784` | 有 TTL，条目永不删 | ⚠️ 每条约 100 B，随会话数、访问过的工作目录数线性涨 |
| 10 | git 队列 `waiting` / `inFlight` | `src/git-queue.ts:109` / `:106` | 并发有上限，`waiting` 数组**没有长度上限** | ⚠️ 只在对象数量层面有风险；同 key 请求被 `inFlight` 合并 |

剩下 12 个 ✅ 都有硬上界，列出来备查：`headCache`（约 100 B/仓库根）、`wideEncodingCache`（64 条）、`transfers`（条目 ≤10 万 + 完成即删）、归档 `tasks`（并发 4 + TTL 5 min）、assistant 直播 `attempts`（64）、changes 节流 `lastAnswers`（128 会话）、四处 WS 推送订阅（256 / 64 / 64 / 64）、`gbkEncodeMap`（一次性 2–4 MB）、bundle `etags`、`remoteMetaCache`、提示历史实时 sinks、`src/search-engines.ts` 的 `broken` / `probePromise`（固定集合）。

单次请求内的峰值也没问题，除了上面 #4 #5 #6：`fs.read` 被 `MAX_EDITABLE_BYTES = 5 MB` 挡住（`src/editor-limits.ts:27`，20 MB 文件实测 ΔRSS **0.0 MB**）、`fs.readPage` 每页 128 KB（20 MB 文件 +3.9 MB，与文件大小无关）、二进制下载与上传都已流式（§10.3 那一对反例）。`MAX_EDITABLE_BYTES` 是当前插件最有效的一条内存护栏，别去动它。

### 10.3 实测峰值表

原始样本见 `measurements-memory.json` 的同名 case（25 个 case 都在这个文件里，可直接核对），每个 case 1 次冷态 + 3 次热态取中位，一个 case 一个独立子进程。`合计` = `heapUsed + external`，`Δ` 相对该 case 自己的 baseline（进程 + 模块图 + 数据加载之后）。

| 用例（case） | 规模 / 做法 | 合计峰值 | Δ合计 | ΔRSS | 请求后常驻 Δ |
|---|---|---|---|---|---|
| `read-5mb-x8` | 5 MB × 并发 8（真实 `fs.read` + wire stringify） | 101.8 | +80.2 | +80.1 | +0.1 |
| `jsonl-text-split` | 36.5 MB 真实会话 jsonl，`readFile` + `split('\n')` | 143.2 | +132.6 | +142.1 | 0 |
| `jsonl-full-parse` | 同上，再逐行 `JSON.parse` 并保留事件数组 | **163.4** | +152.8 | **+179.7** | 0 |
| `jsonl-stream-fold` | 同上，改 `createReadStream` 逐行 + 只留折叠结果（128 条） | **57.3** | +46.7 | **+50.9** | +0.2 |
| `levels-800keys` | 800 个缓存键 × 1000 行（远超 512 上限，验淘汰后不再涨） | 180.4 | +157.3 | +227.8 | **+70.8** |
| `levels-400` | 400 个缓存键 × 1000 行（未到 512 上限） | 99.6 | +76.5 | +119.2 | **+55.3** |
| `levels-600keys` | 600 键，超上限验淘汰 | 146.9 | +123.8 | +198.0 | +70.8（不再涨） |
| `search-dispatch-2k` | rg 引擎，2000 行命中（默认预算） | 33.9 | +10.0 | +15.9 | +4.2 |
| `search-dispatch-20k` | rg 引擎，2 万行命中（放开预算） | 71.7 | +47.8 | +115.6 | +25.5 |
| `transfer-download-100mb` | 100 MB HTTP 下载（`src/file-stream.ts`，已流式） | 24.0 | **+0.9** | +55.1 | +0.7 |
| `transfer-readfile-100mb` | 对照：100 MB 整文件 `readFile` | 110.8 | **+100.2** | +100.5 | 0 |
| `mixed-200` | 200 次混合请求（列层 / 搜索 / 读 5 MB / 会话折叠各 50） | 76.4 | +52.3 | +61.0 | −3.9 |

这张表有三个读法。

**会话 jsonl 是最贵的一笔，而且不是泄漏。** 峰值 ≈ 文件字节 × 4.0–4.5：36.5 MB 的文件，合计峰值 163.4 MB、ΔRSS 179.7 MB。光 `split` 就吃掉 132.6 MB 的 Δ，`JSON.parse` 再加约 20 MB。常驻是 0——读完就没了，问题在峰值，两个大会话并发就叠两倍。改流式 + 只留折叠结果，峰值掉到 57.3 MB（−65%）、ΔRSS 50.9（−72%），常驻 +0.2 MB。这是整份报告里性价比最高的一条改动，和 Rust 没有关系。

**常驻那列只有两处非零。** 一处是 `directoryCache` 到顶时的 +70.8 MB：400 键 +55.3 MB（40 万行），折算 138 B/行，512 键（51.2 万行）按这条线外推；`levels-600keys` 与 `levels-800keys` 常驻完全相同（都是 +70.8），说明 `:138` 的淘汰在跑，两个点都在 512 条上限之外——问题是"上界该调小"（或改成字节预算），不是"有 bug"。另一处是 rg 路径丢结果后残留的 +25.5 MB，重复调 3 次不再增长，属于有界残留（报告 §2.2），持有者未定位（报告 §7 第一条），不要当成"必须上 Rust"的理由。

**二进制传输这一对是最好的反例。** 同样 100 MB，下载走流式时 JS 侧只 +0.9 MB，`readFile` 对照 +100.2 MB，差 111 倍；RSS 上那 +55.1 MB 是 socket 和 glibc 分配器 arena 的保留，不回落，但也不在 JS 那一层的账上。`mixed-200` 印证同一件事：heap 采样 `[14.2, 9.1, 9.1, 8.7, 9.3, 9.1, 9.1, 9.3]` MB 完全平稳，结束后常驻比 baseline 还低 3.9 MB；RSS 单调 +17.3 MB 后趋平，是分配器保留（峰值合计 76.4、ΔRSS +61.0）。**没有 JS 堆泄漏。**

### 10.4 A 类：Rust 能压的只有内容搜索这一条

内存报告 §2.7 的对照实验：Rust 自己 `open/read` 一个 12 MB 源文件、只把命中搬回 JS，和 JS 的 `readFile` + `split` + 逐行匹配比。六行关键数字（实测）：

| 形态 | 命中预算 | 合计峰值 | 相对 JS | RSS 峰值 | 相对 JS | 常驻 |
|---|---|---|---|---|---|---|
| JS | 2 000 | 38.6 MB | — | 108.4 MB | — | 6.6 MB |
| napi 对象形态（每条命中一个对象） | 2 000 | 8.0 MB | **−79%** | 88.9 MB | **−18%** | 6.7 MB |
| napi 列式形态（3 个数字数组 + 2 个大字符串） | 2 000 | 7.5 MB | **−81%** | 88.5 MB | **−18%** | 6.7 MB |
| JS | 20 000 | 46.4 MB | — | 116.0 MB | — | 6.6 MB |
| napi 对象形态 | 20 000 | 19.9 MB | −57% | 118.5 MB | **+2%（更差）** | 6.7 MB |
| napi 列式形态 | 20 000 | 14.2 MB | **−69%** | 101.6 MB | **−12%** | 6.7 MB |

两条做法对应到这里：

- **A1 整树内容搜索一次调用**：Rust 内部遍历、自己读文件、只把命中搬回，省掉「整个文件的字符串 + 每一行的小字符串」这层中间物。单文件 12 MB 形态实测峰值 −79%、RSS −18%；折算到生产形态（`MAX_FILE_BYTES = 512 KB`、逐文件、默认 200 文件 / 2000 行预算）是 **walk 形态约 2–5 MB / rg 形态 6–10 MB（推算）**，口径是「单文件瞬时 ≤1.5 MB + 结果集形状的 50–70% + rg 那条 ~12 万行事件缓冲」。
- **A2 结果集改列式**：数字进 packed 数字数组，文本进大字符串，一次过边界，取代"每条命中一个 `{text, before[], after[]}` 对象"。2 万命中实测合计 46.4 → 14.2 MB（−69%）、RSS 116.0 → 101.6（−12%）。代价是 wire 协议要改，客户端解析跟着改。

必须写清的一句：**off-heap 也算 RSS。Rust 不是让内存变少，是换了个记账科目。** Rust 内部 `read` 那 12 MB 文件缓冲，调用期间同样是进程内存；所以 2000 命中时合计降了 79%，RSS 只降 18%，差的那 61 个百分点就是这笔账。命中数一上来还会反转（§10.7）。另外常驻三种形态都是 6.6–6.7 MB，请求结束后都回到 baseline：**Rust 改的是峰值，不是留在进程里的量。**

### 10.5 B 类：Rust 救不了，必须先改 JS 策略

| 编号 | 根因 | 为什么 Rust 不行 | 必须先做的改动 | 预期收益 |
|---|---|---|---|---|
| **B1** | 会话/历史 jsonl 整段读入（`src/prompt-history-persist.ts:485-486`、`src/session-store.ts:36`） | `JSON.parse` 出来的事件对象必须活在 V8 堆。Rust 可以流式读、甚至自研扁平 parser，但调用方要的是 JS 事件对象，最后一步跨边界仍是全量对象拷贝；napi 边界对大量小对象比 `JSON.parse` 更慢更肥 | `createReadStream` 逐行 parse + 只保留折叠结果 | 峰值 163.4 → 57.3 MB（**−65%**）、ΔRSS 179.7 → 50.9（**−72%**）〔实测〕 |
| **B2** | `directoryCache` 512 × 1000 行的常驻 | 行对象是要发给客户端的数据。Rust 顶多给紧凑数组（省一半），但只要缓存的行要能被 JS 直接回传，就得在 V8 堆里成型；根因是上界太松 | `DIRECTORY_CACHE_MAX` 从"条目数"改成字节/行数预算（例如 ≤8 MB 或 ≤32 条），大层不缓存 | 常驻 **70.8–72 MB → 目标 ≤8 MB**（按 138 B/行折算约 6 万行）〔实测 + 推算〕 |
| **B3** | `runGitLocal` stdout 无界 + `git-cache` 只限条数 | patch 字符串最终要进 JSON 响应，JS 字符串一定存在 | stdout 加字节上限或改流式回传；`git-cache` 加 per-entry 字节上限 | 消除唯一的"无界单份"；单份大小现在没有上界（未测，静态事实） |
| **B4** | `session-cache` 32 份整会话事件 | 事件对象是 JS 图 | 加字节上限，或只缓存折叠结果 | 理论上界 32 × 单会话日志 × 4.4（推算，未构造 32 个大会话实测） |
| **B5** | `pathTopCache` / `linkedWorktreeCache` / `projects` 无条目上限 | 纯 JS 数据结构策略问题 | 加 `MAX` + 淘汰 | 小对象，防长跑增长 |
| **B6** | V8 对象头与字符串开销（20 万行 → +70.8 MB 里 138 B/行） | V8 的固有成本。Rust 只有在你放弃"对象放在 JS 里"时才绕得开，那时客户端协议已经变了 | 同 B2 | 见 B2 |
| **B7** | `src/wire.ts:128` 每条响应多一份完整 payload 字符串 | 响应体本身就是 JS 字符串 | 大响应改流式写或 chunked，别整包 stringify | 1 份 × 响应大小（未测） |

### 10.6 上限结论

| 假设 | Rust 可压的量 | 占什么的比例 |
|---|---|---|
| **默认配置**（200 文件 / 2000 行预算，整树 Rust 扫描 + 列式结果集） | **2–10 MB**（walk 形态 2–5 MB / rg 形态 6–10 MB） | 占默认搜索峰值 ΔRSS 4–16 MB 的 **~40–60%**；占进程常驻（~150 MB）的 **1–3%** |
| **放开预算**（2 万行命中） | **25–35 MB**（合计峰值 46–72 → 15–20 MB，ΔRSS 45–116 → ~35–50 MB） | 占该场景 RSS 峰值的 **20–30%** |
| 会话历史 / 目录层缓存 / git diff（合计 100 MB 以上） | **0**（全是 B 类） | — |

**默认配置下，Rust 对服务端内存的贡献上限就是个位数到十位数 MB，量级 10 MB 以内；只有把搜索预算放得很开，才有 25–35 MB 的空间。而 B 类那三条，一条就是 60–200 MB 的量级。** 所以内存维度不值得为 Rust 单独立项：它该按"省时间"立项（§2 的 15.6–58×），内存只当顺带的副产品，而且必须用列式结果集，否则命中一多连 RSS 都更差。

### 10.7 反向风险

- **命中数一大，对象形态比 JS 更差**：2 万命中时 RSS 118.5 vs JS 116.0，**+2%**（实测，报告 §2.7）。原因是 Rust 侧把 2 万 × 4 条上下文字符串又复制了一遍。只有列式形态还能赢 12%。
- **跨边界拷贝不免费**：`String` 过 N-API 要做 UTF-8 校验和拷贝。上一轮已经实测「把 28 MB 文本传给 Rust 比 JS 原地匹配更慢」（§3 第 7 条）。A 类省掉的是中间物，不是结果——结果终归要变成 JS 字符串。
- **常驻一点都省不了**：三种形态请求结束后的常驻都是 6.6–6.7 MB。想靠 Rust 把常驻压下去，方向本身就是错的。

### 10.8 与 §7 分阶段的接口：内存不进 P0/P1/P2，另起 J 系列

为什么分开：§7 的 P0/P1/P2 全在"把一次调用做成原生"，衡量的是时间。内存这四类问题里有三条（B1 / B2 / B3）改的是 JS 侧策略，跟 `.node` 在不在毫无关系，`DSH_SIDEBAR_NATIVE=0` 也拦不住它们。混进原生阶段会变成"为了修内存被迫先上 Rust"，顺序反了。

所以新增一条并行的 **J 系列**（JS 策略改动），与原生阶段无依赖：可以今天做，也可以原生模块一个都不做、单独发。

| 编号 | 改哪里（文件:行） | 做什么 | 预期收益 | 风险 | 人日 |
|---|---|---|---|---|---|
| **J1 历史流式** | `src/prompt-history-persist.ts:485-486`（`readFile` + `split`）、`src/session-store.ts:36`（`handle.read()` 一次返回全部事件） | 逐行流式 parse，只保留折叠结果；确实需要全量事件的地方单独标出来 | 36.5 MB 会话峰值 **163.4 → 57.3 MB（−65%）**、ΔRSS **179.7 → 50.9（−72%）**〔实测〕 | 折叠结果必须与今天逐行一致（水位、`byKey` 去重、单行损坏跳过都要照抄）；`session-store` 的全量事件有调用方，得先查清谁要整份 | 1.0–2.0 |
| **J2 目录层缓存改字节预算** | `src/fs-tree.ts:125`（`DIRECTORY_CACHE_MAX = 512`）、淘汰 `:138` | 把"条目数 512"换成字节/行数预算（如 ≤8 MB 或 ≤32 条），单层过大不缓存 | 常驻 **+70.8 MB → 目标 ≤8 MB**（138 B/行 折算约 6 万行）〔实测 + 推算〕 | 预算调小会降低深层目录来回折叠的命中率，表现为重复 readdir；要盯缓存命中计数 | 1.0–1.5 |
| **J3 git stdout + 缓存字节上限** | `src/git.ts:568`（`stdout +=`）、`src/git-cache.ts:44` / `:71` | stdout 加字节上限（超限走流式或截断报错）；`git-cache` 加 per-entry 字节上限 | 消除唯一的"无界单份"；大 patch 仓库单次峰值从"patch × 1–2"收到上限值〔未测，静态事实 + 推算〕 | 截断会改 `git.diff` 的返回语义（客户端拿到半份 patch），必须先定"超限报错"还是"分页"；这是五条里唯一会改用户可见行为的 | 0.5–1.0 |
| **J4 session-cache 字节上限** | `src/session-cache.ts:46`（32 条）、淘汰 `:155` | 同 J2 思路按字节封顶，或只缓存折叠结果 | 理论上界 32 × 单会话日志 × 4.4（推算）→ 收进上限内 | 缓存变小会让"切回旧会话"变慢（要重读文件），与 J1 的流式方案有耦合 | 0.5–1.0 |
| **J5 小缓存加条目上限** | `src/active-worktree.ts:58` / `:59`、`src/prompt-history-persist.ts:327` | 三个 Map 补 `MAX` + 淘汰，写法照现有那几处 | 小对象，防长跑增长（实测出不了量级，静态结论） | 淘汰掉正在用的条目会多一次 git 调用，得按"最近使用"淘汰 | 0.3–0.5 |

人日假设与 §7 同一口径：1 名熟悉本仓库的 TS 工程师，不含 review 与发布窗口；下限 = 一路顺利，上限 = 遇到一次调用方语义不一致。J1–J4 是主项，合计 **3–5.5 人日**，加上 J5 收尾约 **3.3–6 人日**。

顺序是 J1 → J2 → J3 → J4 → J5。J3 与 J4 是纯加护栏，和 J1 互不依赖，可以并行或单独先上。J1 落地之后，§7 的 P2（内容搜索兜底）优先级再降一档：同样是削峰值，J1 削掉的是 106 MB 合计峰值（129 MB ΔRSS），P2 削掉的是"rg 缺失的机器上 3.4 s 耗时"。

---

## 附录 A：数字溯源台账

每一处带数字的论断指回原始位置，供 review 逐条核对。

| 论断 | 来源 | 结论 |
|---|---|---|
| 整树文件名 walk 351.11 / 364.47 ms → 22.52 / 23.07 ms | 报告 §1.2；`measurements.json` `sections.js.item2.searchFilesPlain.tree100k.*.medianMs`、`sections.napi_rs.napi.nameWalk.item2.tree100k.*.medianMs` | 有源（实测） |
| 本仓库 12.21 → 0.43 ms（28.4×） | 报告 §1.2；`sections.cold_hot.js.namewalk.repo.full.hotMedian = 12.2113`、`sections.cold_hot.napi.nameWalk.repo.full.hotMedian = 0.3988` | 有源（实测）。注意 12.2113 / 0.3988 = 30.6，报告写 28.4× 是用另一轮 0.43 做除数；本文沿用报告口径 |
| compact 探测 256 → 7.96 ms（8 线程）/ 15.91 ms（1 线程） | 报告 §1.1、§5.1；`napi.compactProbe.6000paths.threads8/threads1` | 有源（实测） |
| 6k4k 整层 262.13 → 14.77 ms（17.7×） | 报告 §1.1；`js.item1.listDirectory.6kdir4kfile.uncapped.medianMs = 262.127`、`napi.listDir.6kdir4kfile.threads8 = 14.770` | 有源（实测） |
| 单层全量 8.29 → 15.05 ms（0.55×，更慢） | 报告 §1.1；`napi.listDir.12k.uncapped = 15.052` | 有源（实测） |
| 单层 cap=1000 2.04 → 1.86 ms（1.10×） | 报告 §1.1；`napi.listDir.12k.cap1000 = 1.8618` | 有源（实测） |
| 内容搜索 3 366.92 → std 82.80 ms（40.7×）、18 764 → 322.26 ms（58×） | 报告 §1.3；`rust_ststd.item3.*.medianMs` | 有源（实测）；**napi 列未测**（报告 §7 第 1 条） |
| 匹配器 60.34 / 38.80 / 65.83 / 179 ms | 报告 §1.3；`napi.scanText.oneCall`、`napi.countHitsLine.perCall` | 有源（实测） |
| 编码 69.04 → 45.23 ms（5 MB GBK）、1.89 → 8.27 ms（UTF-16，慢 4×） | 报告 §1.4 | 有源（实测） |
| 64 KiB sniff 0.78 ms / 128 KiB page 1.63 ms | 报告 §1.4；`item4.decodeTextBytes.gbk.64KiB.sniff / .128KiB.page` | 有源（实测） |
| git 解析 0.17 / 0.48 ms，占链路 0.16% / 0.18%；子进程 109.15 / 270.11 / 309.87 ms | 报告 §1.5；`item5.*` | 有源（实测） |
| 会话解析 140.93 / 164.36 / 151.80 ms，样本 34 531 341 字节 | 报告 §1.6 与 `measurements.json` `sections.js.item6.*.bytes = 34531341` | 有源（实测）；报告正文写「38.27 MB」与 raw 不符，本文按 raw |
| 边界 23.3 ns / 0.15 ms per MB / 154 ns 每行 | 报告 §2；`napi_rs.boundary.*` | 有源（实测） |
| 浏览器侧挂载 272.9–376.9 ms、longtask 84–100 ms、`client.js` 1.46 → 0.80 MB | 报告 §3.1，转引 `docs/plans/2026-08-31-perf-optimization.md` §3 | 有源（实测，macOS arm64 + Playwright） |
| `files` 白名单 18 条、白名单外 `.node` 不进包 | 背景 §2.1；`package.json:60-78` | 有源（实测 `npm pack --dry-run`） |
| registry 通道第二份清单 | 背景 §2.2；`scripts/package-registry.mjs:26-48` | 有源 |
| 安装链路禁构建脚本 | 背景 §2.3、§2.7；`install.ps1:93`/`:194`、`tests/market-manifest.spec.ts:79-85` | 有源 |
| CI 无 matrix、Node 只有 22、release 只在 ubuntu | 背景 §4.1、§4.2 | 有源 |
| 9 个三元组与各平台证据 | 背景 §3.6 | 有源 |
| musl 无实测、仓库零 musl 字面证据 | 背景 §3.4、§3.5 | 有源 |
| README 承诺（`:266` / `README_EN.md:275`） | 背景 §3.1 + 本次直读 | 有源 |
| `build` 先删 `lib/`、`lib/` 被 gitignore | `package.json:81`、`.gitignore:144` | 有源 |
| 影子副本与 `link:` 部署、无同步脚本 | 背景 §6.1、§6.2、§6.4 | 有源 |
| 内存口径：20 MB 文件读完 external +20 MB、解码后再 +20 MB，`heapUsed` 只动 0.3 MB | 报告--内存实测 §0.1（独立小脚本输出，未进 measurements） | 有源（实测）；这是 Node 24.22 的记账行为，换 Node 版本可能记到 `heapUsed`（报告 §7） |
| 5 MB × 8 并发：合计 101.8 / Δ合计 +80.2 / ΔRSS +80.1 | 内存报告 §2.1；`measurements-memory.json` `results[name=read-5mb-x8].median` | 有源（实测） |
| 36.5 MB jsonl：split 后合计 143.2、ΔRSS +142.1；全 parse 后 163.4、ΔRSS +179.7 | 内存报告 §2.3；case `jsonl-text-split` / `jsonl-full-parse` | 有源（实测） |
| 同一文件改流式折叠：合计 57.3、ΔRSS +50.9（−65% / −72%） | 内存报告 §2.3；case `jsonl-stream-fold` | 有源（实测） |
| `directoryCache` 到顶常驻 +70.8 MB，折 138 B/行 | 内存报告 §2.4；case `levels-400` / `levels-600keys` / `levels-800keys`（400 键 +55.3 MB 与到顶点线性吻合，512 键为外推） | 有源（实测） |
| 400 键形态：合计 99.6 / ΔRSS +119.2 / 常驻 Δ+55.3 MB | `measurements-memory.json` `results[name=levels-400].median`：hwmMB 270.6 − baselineRssMB 151.4 = +119.2；residentTotalMB 78.4 − baselineTotalMB 23.1 = +55.3 | 有源（实测）。55.3 MB ÷ 40 万行 = 138 B/行，与到顶点一致 |
| 淘汰生效：600 键与 800 键常驻相同（都 +70.8 MB） | 内存报告 §2.4；case `levels-600keys` / `levels-800keys` | 有源（实测） |
| 100 MB 下载 JS 侧 +0.9 MB / ΔRSS +55.1；`readFile` 对照 +100.2 | 内存报告 §2.5；case `transfer-download-100mb` / `transfer-readfile-100mb` | 有源（实测） |
| 200 次混合：峰值 76.4（+52.3）、ΔRSS +61.0、常驻 −3.9 MB、RSS 单调 +17.3 MB 后趋平 | 内存报告 §2.6；case `mixed-200` | 有源（实测） |
| A 类：2000 命中 38.6 → 8.0 / 7.5 MB（−79% / −81%），RSS 108.4 → 88.9 / 88.5（−18%）；20000 命中对象形态 RSS 118.5（+2%）、列式 101.6（−12%） | 内存报告 §2.7；`measurements-memory-hits-2000.json` / `-20000.json` 的 `rows[mode=js\|napi-obj\|napi-col]` | 有源（实测） |
| Rust 内存上限：默认配置 2–10 MB、放开预算 25–35 MB | 内存报告 §5.2（由 §2.7 实测折算到生产形态） | 有源（推算，报告已标） |
| 静态排查：20 个跨请求结构、12 个有硬上界、5 个偏松、3 个无界；另 §1.2 三处峰值问题 | 内存报告 §1.1、§1.2；行号按当前工作区核对（`fs-tree.ts:125` / `:138`、`git.ts:568`、`prompt-history-persist.ts:485-486`） | 有源 |

〔口径说明（内存部分）：`measurements-memory.json` 现在装着完整 25 个 case（17:07 整套重跑落盘），每个 case 的 `median.totalPeakMB` / `hwmMB` / `residentTotalMB` 与 `baselineTotalMB` / `baselineRssMB` 可直接复算上表的 Δ；A 类那六行在 `measurements-memory-hits-2000.json` / `-20000.json` 的 `rows` 里，同样可查。一处命名差异要记：内存报告 §2.4 的用例名只有 `levels-400` / `levels-600keys` / `levels-800keys`，没有「512 键」这个 case——512 是 `DIRECTORY_CACHE_MAX` 的上界值，那 +70.8 MB 由 400 键 +55.3 MB 与到顶点（600/800 键都不再涨）单调吻合外推（138 B/行）。另有一处报告正文自己的口径不一：默认配置的 Rust 上限，§1 与 §8 写「2–10 MB（占搜索峰值 30–50%）」，§5.2 写「≈2–10 MB（~40–60%）」，本文 §10.6 取 §5.2 那行（表格原始处），MB 区间一致、只是比例口径略不同。〕

〔缺料：正式 `.node` 的产物体积（实测只有原型 550 KB）、真实用户 exclude 配置的分布（决定原生覆盖多少请求）、`AsyncTask` 相对同步调用的额外延迟（未实测）——三处都不影响上面的取舍结论，但会影响发布方案 A 的体积估算与 P0 的覆盖率预期。〕
