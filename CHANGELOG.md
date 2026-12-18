# Changelog

> 本文档收录 dsh-better-sidebar 的完整发布历史（最新版摘要见 [README](README.md)；同步发布于 [GitHub Releases](https://github.com/omdsh-dev/DSH-better-sidebar/releases)）。

### 未发布

- 🐞 **「命令」页修复「配置了无法执行」之一：0.3 终端「窗口 hold 释放」竞态的自恢复**（新增 `src/client/terminal-hold-recovery.ts`，接线 `src/client/CmdRunView.tsx` 与 `src/client/TerminalView.tsx`；规划稿 docs/plans/2026-12-16-command-run-fix-and-exec-log.md）：DSH 0.3.0-rc.1 起 `ClientTerminals.view()` 给每个视图带 `retain` 闭包——输出流挂上之前必须先建一条「窗口 hold」流，宿主用它做无人值守终端的保留判定；而 `reconcileHolds()` 只保留 `openTabs`（宿主自家 sidebar-terminal 按 `kind==='terminal'` 过滤喂入）里登记的 hold，本插件的 cmd-run / terminal-bottom 是插件自建 kind，永远进不了那份名单——于是每次侧边栏布局提交（任何 tab 开/关/导航）都会把插件终端的 hold 释放掉；释放落在「hold 已建、retain 首帧未回」的窗口里时 `hold.ready()` 以 `Terminal window hold released` 拒绝，视图 `fail()`（phase='failed'、writable=false），命令行永远注入不进去——即「点运行无法执行」的 0.3 现场根因；即使过了首帧，hold 也永久丢失，终端空闲 2h 后被宿主保留策略回收。修复（插件侧唯一可动的杠杆）：识别该失败形状（phase='failed' + 无 issue + 宿主固定文案，`isHoldReleaseFailure`）后有界自动 `refresh()`（≤3 次，成功重连即清零预算）——已创建的终端从 inventory 重新 adopt（进程复用不重开）、hold 重建、输出重连；重试耗尽仍失败则错误原样可见。纯终端 chunk 模块，core bundle 不增大。
- 🛡️ **「命令」页修复之二：运行能力缺席的禁用原因可见化，不再静默**（新增 `src/client/commands-run-gate.ts`，`src/client/CommandsPageView.tsx` + `src/client/CommandHistoryView.tsx` 接线）：旧实现的布尔 `canRun` 把「宿主终端服务缺席」与「执行页类型被用户停用」折叠成一个笼统悬停 title，点了没反应却看不出为什么。新门控给出**分类原因**（`terminals` / `tabDisabled`），命令页与执行历史两处的 ▶ 按钮 title/aria-label 与页内提示行（role=alert）共用同一文案；`mintRun` 被拒时带原因记 console.warn 兜底诊断。新增 locale key：`commandsRunUnavailableTerminals` / `commandsRunUnavailableTabDisabled`。
- 🗂️ **「用户执行日志」落地：命令页手动触发的执行进「执行历史」tab**（服务端新模块 `src/exec-log.ts` + 路由 `commands.execLog`（append/update/list/clear，op 分派）；客户端新增 `src/client/exec-log-store.ts`（sharedSlot 页内共享存储），`src/client/CmdRunView.tsx` 生命周期上报，`src/client/CommandHistoryView.tsx` 用户执行分区）：存储走插件既有 settings 文档的 `pluginSettings['__cmdExecLog']` blob（全局 + 每行 `sessionId` 标注；200 条上限新→旧、超出丢最旧；`outputTail` ≤4000 字符打 `truncated`），服务端读改写走自带串行写队列（promise 链，并发 append/update 不互相覆盖）。`CmdRunView` 上报：注入命令即 append(running)（id 由服务端铸造；echo 这类快命令在 append 回来前就退出时由响应落地补终态）、宿主报 exited/failed 即 update(ok/fail)（0 或未知退出码=ok、>0=fail，与 agent 执行历史同一判定）、点「停止」先落 stopped（先到先得，后续 exited 帧不覆盖）；输出采集复用终端缓冲屏幕尾部（≤2000 字符 + 累计字符数判截断），采集缺席存占位不阻塞主流程；上报失败静默降级（console.error，不打断执行）。视图：执行历史 tab 并入用户执行分区——来源筛选三档（全部 / Agent 调用 / 用户执行，segmented 本地态），两源按时间新→旧并成一个列表，用户行带状态徽标（执行中=进行中样式、✓、exit N、已停止）、时间、时长、运行目录、输出预览（展开看全文；无输出给「进执行 tab 查看」占位）、「▶ 再次运行」（命令行原样沿用，sourceKey `history:<rowId>`，落 rerun 来源）、「清空用户日志」（两段式确认，只清当前会话）；同一页面内的实时刷新走 exec-log store 订阅（CmdRunView 上报直写，无计时器），跨页面走既有 `useSessionOps` WS 帧驱动的重拉——**绝无轮询**。关 tab 不杀行的如实语义：运行中关掉执行 tab 的行保持「执行中」直到本次会话日志被清（记录边界在代码注释写明）。新增 locale key 9 键：`commandsExecLogSourceAll` / `commandsExecLogSourceAgent` / `commandsExecLogSourceUser` / `commandsExecLogEmpty` / `commandsExecLogStatusStopped` / `commandsExecLogClear` / `commandsExecLogClearConfirm` / `commandsExecLogOutputPlaceholder` / `commandsExecLogLoadFailed`（zh 为源；en 与全部 19 个 locales-*.ts 第三语言字典 key-set 同步补齐，zh-TW/MO/HK 跟随 zh）。
- 🧪 测试：新增 `tests/exec-log.spec.ts`（normalize 逐字段收窄/上限截断/行数淘汰、append 归并与非法载荷、update 归并与 null 语义、clear 会话隔离、路由工厂的串行写队列与 settings 缺席降级、客户端 store 的乐观更新/失败降级/会话隔离、`workdirFromCommandline` 的 cd 前缀解析（含 `'\''` 转义与「目录含 && 」）、`isHoldReleaseFailure` 的形状判定），共 24 例；`tests/command-history-view.spec.tsx` 扩展用户执行分区 6 例（list 首拉与两源时间轴并表、来源筛选三档、行展开详情与输出占位、再次运行契约 sourceKey=history:<rowId>、清空两段式、用户日志失败降级）并把「无终端服务」用例改为断言带原因的禁用文案 + 新增「执行页被停用」一例，共 15 例。

- 🛡️ **DSH 0.3.0-rc.1 适配（同时不回归 0.2.2-rc.5，双线兼容）**：engines.dsh 从 `>=0.2.0-rc.2 <0.3.0-0` 放开到 `>=0.2.0-rc.2 <0.4.0-0`（上界带 `-0`：宿主预检 includePrerelease:true 会豁免预发布匹配，裸 `<0.4.0` 会放行未验证的 0.4.0-alpha.x，`-0` 上界把它们排除在外）（package.json / dsh.plugin.json 同步；宿主预检在 dsh-app-boot 按 engines 单独判定，semver `includePrerelease:true` 实测同时满足 0.2.0-rc.2 / 0.2.2-rc.5 / 0.2.3-alpha.4 / 0.3.0-rc.1）；14 条 `@deepseek-ai/dsh-*` peer 升为 `^0.2.0-rc.2 || ^0.2.2-rc.5 || ^0.3.0-rc.1` 三段式（每段 caret 只盖自己那条线，并集恰好是三个已发布基线，0.4.0-alpha.1 仍被 `-0` 上界排除）；`@deepseek-ai/schemastery` 由 dependency `^3.18.4` 跟随上游 0.35.1 挪为 peer `>=3.20.0 <4` 并在 devDeps 精确钉 3.20.0；devDependencies 编译基线整体 0.2.0-rc.2 → 0.3.0-rc.1（`@deepseek-ai/cordis` 4.0.4→4.2.0、`cordis-plugin-group`/`include` →1.2.0；**例外**：`@deepseek-ai/dsh-invariants` npm 上没有 0.3.0-rc.1，保持 0.2.0-rc.2——它只当类型基线，源码零 import，不影响运行）。
- 🔀 **宿主半**：`src/sidechat-routes.ts` 的 `MessageId` 从 `@deepseek-ai/dsh-llm/brand` 改走 `@deepseek-ai/dsh-llm/types`（0.3.0-rc.1 删除了 `./brand` 导出；`./types` 在 0.2.2-rc.5 与 0.3.0-rc.1 都存在），全仓库 `dsh-llm/brand` 引用清零。
- 🧩 **客户端半 `/client` 迁移**：0.3 的 client-ui 包根入口变空 Host apply、浏览器实现全在 `/client` 子路径——52 个文件的 `dsh-client-ui-primitives` import 与 `SideCardSection.tsx` 的 `dsh-client-ui-slots` 类型 import 全部加 `/client` 后缀（客户端模块加载器在 0.2.2-rc.5 与 0.3 都有 stripClientSuffix，`<pkg>/client` 与裸包名等价解析，双向安全）；配套四处：`tsdown.config.ts` 的 `CLIENT_EXTERNALS`、`src/client/chunk-loader.ts` 的 `CHUNK_EXTERNALS`（chunk require 词表，超集安全）、`tests/manifest-consistency.spec.ts` 的 require 白名单同步加 `/client` 形态条目，`vitest.config.ts` 加 alias 把 `<pkg>/client` 指到 `<pkg>/src/client/index.ts`（0.3 的 `lib/client.js` 是 `__ModuleLoader__` chunk，测试环境不能直接 import）。
- 🖥️ **open-in-app 双命名空间自适应**（`src/client/index.tsx` + `src/client/open-in-app.ts`）：client inject 从 `['slots','sessions','locale','modules','connection','remote','remote.session']` 收窄为 `['slots','sessions','locale','modules','connection','remote']`——Remote 命名空间是**独立 Cordis 服务**，必须按全名 `ctx.get(...)` 读（全名走 provision 解析不过注入闸门；嵌套读 `ctx.get('remote').xxx` 会被 inject 校验拦截抛错）。`remoteOf()` 改为先按全名读 `remote.desktopFiles`（0.3.0-rc.1：`canOpen`/`applications`/`open`），catch 后回退 `remote.session`（0.2.x：`canOpenWorkspacePath`/`workspacePathApplications`/`openWorkspacePath`），两代都做 `typeof` 结构化探测（0.3 仍存在 `remote.session` 服务但方法已迁走，探测可分辨），都失败返回 undefined——适配层内部收敛到统一三分发（canOpen/applications/open），调用面完全代际无关；探测失败的降级是「桌面能力不存在」的预期形态（纯 web 部署），沿用既有静默守卫风格并在注释写明原因。
- 🧪 测试：`tests/market-manifest.spec.ts` 的 peer 断言从「单 caret 形状正则」改为钉死三段式全文，并新增本地最小 semver 求值器（与宿主 0.3 树自带 semver `includePrerelease:true` 逐 case 对拍一致）钉真值表：peers 对 0.2.2-rc.5 / 0.3.0-rc.1 满足、对 0.1.7-rc.2 / 0.4.0-alpha.1 拒绝；engines 对 0.2.2-rc.5 / 0.3.0-rc.1 满足，并对 0.4.0-alpha.1 在 includePrerelease 下「裸 `<0.4.0` 上界会放行下一线 alpha」的边界如实钉住（与上游 0.35.1 的 engines 形态一致，非本包引入的回归）；`tests/open-in-app.spec.ts` 重写为双代用例（0.3 主路三分发、0.2 回退、双代并存时 desktopFiles 优先、0.3 陈旧 session 服务结构拒绝、inject 闸门抛错降级）；`tests/guide-host-entries.spec.ts` 头注释支持线补 0.3.0-rc.1。
- 🔧 `scripts/e2e-common.sh`：`DSH_NPX_SPEC` / `DSH_EXPECT_VERSION` 默认钉版 0.2.0-rc.2 → 0.3.0-rc.1（只动默认值与注释，冒烟逻辑不变；本阶段不运行 e2e）。

- 💾 **界面状态持久化 6 项**（localStorage 桶照抄 sidechat-unread.ts 守卫模式，内存为准、storage 直写、坏载荷静默兜底，均带容量上限）：① 侧边对话输入草稿按 threadId 持久化（新增 `src/client/sidechat-draft.ts`，`SideChatView.tsx` 绑定即回填、发送成功清除、未绑定 tab 保持内存）；② 编辑器预览滚动位置持久化（新增 `src/client/editor-view-memory.ts`，`TextEditor.tsx` 写穿 + 400ms 尾随节流 + pagehide 兜底；**设计边界不破**：只记「用户滚到的位置」，链接跳转落点仍走 state.ts 的一次性 `tab.line` 通道，绝不持久化跳转目标防陈旧回拉）；③ 文件树排序+搜索词按会话持久化（新增 `src/client/tree-panel-prefs.ts`，sort 高优先、query 同桶、setter 唯一写入口、会话切换重播种）；④ 预览/编辑模式按文件记住「用户的选择」（同桶 `editor-view-memory.ts`，只有工具栏/宿主头的用户点击经 `switchMode` 落桶，链接跳转强开编辑器的导航路径维持裸 `setMode` 不入桶）；⑤ Git 提交信息草稿按 `sessionId\0cwd` 落 localStorage（新增 `src/client/git-commit-drafts.ts`，与 GitLens 内存 map 同键，提交成功 `writeDraft('')` 连桶清除）；⑥ Git 折叠集/历史过滤输入/工作树选择随 tab.meta 持久化（`changes/GitLens.tsx` + `changes/ChangesTab.tsx` 既有 meta 通道扩三字段 `gitCollapsed`/`gitFilterDraft`/`gitWorktree`，过滤输入 400ms 防抖一次写入；持久化的工作树选择视为显式选择跳过首轮自动挑选，会话/cwd 真切换仍重置并上报清除 meta 种子；patchMeta 加 pending ref 防连续折叠丢补丁）。
- ⚡ **乐观更新 2 项**：⑦ 文件树新建文件夹/新建文件/重命名先画后请求（`src/client/FileTree.tsx`：重命名同级行立即翻名、新建行占位顶部，成功 retryDir 重列对账；失败回滚快照行 + 一律 retryDir 重列（服务端可能已建/已改再失败，以重列结果为准），沿用行内编辑器 ref 幂等门禁）；⑧ 团队任务认领/完成/重开/改派徽章即时翻转（`src/client/TaskWindow.tsx`：点击即置乐观覆盖（认领→进行中、完成→已完成、重开→待办、改派→目标负责人），成功采纳路由返回的已提交视图、失败/冲突（复用 team-conflict 文案）回滚+提示；投影按 revision 栅栏收回渲染权；所有 CAS 改读派生视图的 revision，投影未跟上的连续点击不再自我制造冲突；删除维持两步请求序不做翻转）。
- 🧪 测试：新增 `tests/sidechat-draft.spec.ts`、`tests/editor-view-memory.spec.ts`、`tests/tree-panel-prefs.spec.ts`、`tests/git-commit-drafts.spec.ts`（读写往返/重载回读、清除即删条目、容量逐出、坏载荷与隐私模式写失败降级、编辑器滚动节流合并与 flush 尾巴、query 空串存缺席与 merge 不丢 sort、sort 形状校验），新增 `tests/task-window-optimistic.spec.tsx`（点击同步翻转徽章/负责人、冲突回滚+文案、连续动作按已采纳 revision 走 CAS、投影送达后交还渲染权、delete 维持请求序）。

- ⚙️ **开始页「设置」入口改为打开本插件自己的设置页**（`src/client/native/guide-blocks.tsx`，注释同步 `src/client/builtins/tabs.tsx`）：右侧栏开始页分组块（guide）的「设置」tile 原来走 `openStartLink('settings')` → 宿主设置壳探测链（`settings-entry.ts` 的 `openSettingsEntry`），打开的不是插件设置页。现在 `settings` 刻意不进 `START_LINK_KIND_OF` 的 start-link 映射，落回 tile 的直通分支 `service.openTab({ type: 'settings' })`，打开的就是 `settings` 描述符的 SettingsPage（SideCardSection 本体，与新会话底部「设置」胶囊、`+` 菜单同一份 store/数据）；无活动会话时与其它 openTab tile 一致静默 no-op，禁用该类型时由 service 内部拒绝。`openSettingsEntry` 保留：开始页「设置」胶囊在 store 缺席时的降级路径、以及设置卡片头的「打开宿主设置」按钮继续用它。
- 🧩 **设置页「全局设置 → 常规」新增「任务管理自动打开」开关**（`src/client/SideCardSection.tsx`，放在「新会话自动打开」radio 行之后）：复用 `settingsSubagentTitle` / `settingsSubagentDesc` 与 `prefs.autoOpenSubagent`（默认开，`use-host-feeds` 的既有消费点），切换走 `applyPref({ autoOpenSubagent })` 同一条 settings 写路由；与任务管理卡片齿轮弹窗里的同键开关同一数据源（同一 store），两处即时联动，不新增持久化字段、不新增 locale key。
- 🧪 测试：`tests/guide-blocks.spec.tsx` 的设置 tile 用例改为断言点击调用 `service.openTab({ type: 'settings' })` 且不触发宿主设置壳探测（mock `settings-entry` 后取反断言 `openSettingsEntry` 零调用）；`tests/side-card-rightbar-settings.spec.tsx` 新增两例（全局设置里渲染该开关且默认开、点击写入 `autoOpenSubagent: false` 再点写回 `true`）；`tests/side-card-section.spec.tsx` 的常规组/全局复选框计数随新增行 +1 并钉住任务管理弹窗的文案复用（后台任务开关仍只在弹窗内）。
- ⚡ **git 高频只读改进程内直读 `.git`（不再 spawn 子进程）**（新增 `src/git-data.ts`，接线 `src/git.ts` / `src/git-cache.ts` / `src/config.ts` / `src/index.ts`）：四处「高频、廉价、只读」的调用改成直接读文件——① `git-cache` 的 HEAD 守卫（`headOf`，原来每条被缓存的读都要 spawn 一次 `rev-parse HEAD`，是**最热**的一次，现在读 `HEAD` + ref 文件/`packed-refs`）；② `currentBranch()`（原 `rev-parse --abbrev-ref HEAD`）；③ 仓库发现（`isGitRepo` / `repoRoots`，原 `--is-inside-work-tree` / `--show-toplevel`，仍保留「非仓目录扫直接子仓」的既有语义）；④ `branches()` 的分支列表（原 `for-each-ref refs/heads`）。**其余一律不动**：`status` / `statusPaths` / `diff*` / `log` / `show` / `commitDiff` / `blame` / `stage` / `commit` / `checkout` / `push` / `pull` / `worktree` 写操作 / 网络全部继续走 git 子进程（对象库与索引扫描、以及语义硬伤都在那边，见 `docs/plans/2026-11-27-js-git-direct-read-plan.md`）。三层结构：**可选 provider（注入点，默认未启用）+ 纯 `node:fs` 直读 + 现有 CLI**；直读答不上来（`ssh://` 远程工作区、裸仓/`.git` 内部、reftable、半坏 `.git`、ref 内容不认识、**仓库属主与当前 uid 不符**（git 的 dubious ownership）、权限读不到、短名有歧义（同名 tag）、环境里有 `GIT_DIR` 等改变发现的变量、任何异常）一律返回 `null` 交给原 CLI 路径，行为与改造前逐字节一致。开关：新增配置 `gitDataMode`（`auto` 默认 / `js` 测试同 auto / `cli` 完全回到改造前）+ 环境变量 `DSH_SIDEBAR_GIT_DATA=cli|js|auto`（排障用，优先级更高）。熔断：直读抛错 → 该仓库本进程内 5 分钟只走 CLI + 打一条 `[gitdata][fell-back] feature=… repo=… reason=… until=…`；绝不把异常抛给调用方。**只 stat + readFile，不写 `.git`、不建锁、不动 index**。实测（本机三仓 × 200 样本 p50）：`headOf` 17.4–18.0 ms → 0.52–0.57 ms（31–34×）、`currentBranch` 17.9–18.8 ms → 0.61–0.63 ms（29–31×）、发现 32.8–33.9 ms → 0.69–0.71 ms（47–49×）、`branches` 37.7–38.8 ms → 1.33–1.43 ms（27–28×），spawn 数 1/1/2/3 → 全部 0。测试：新增 `tests/git-data.spec.ts`（16 个真实 fixture：普通仓 / 子目录 / `.git` 内部 / packed-refs（含 loose 覆盖 packed）/ detached / unborn / linked worktree / submodule / 容器双子仓 / 非仓 / 不存在路径 / CJK 路径 / 裸仓 / reftable 形状 / 坏 `.git` 文件 / 同名 tag 歧义；含逐 fixture「直读 === CLI」对拍、拒绝决策、模式开关、provider seam、熔断、以及零 spawn 记账），`tests/git-spawn.spec.ts` 与该 case 钉 `gitDataMode=cli`（该文件主题就是子进程 argv 形状）、`tests/plugin-shape.spec.ts` 的非 volatile 字段集加入 `gitDataMode`。
- 🐞 **侧边对话「冷父会话」不再 409**（`src/sidechat-routes.ts` 的 `sidechat.start`）：父会话不在本进程 live 注册表时（宿主重启过、父会话 live 在另一个 DSH 进程——多实例部署/3081 测试实例场景、或从未在本进程打开过），原实现直接抛 409 `parent session "…" is not running`，用户点开侧边对话 Tab（autoCreate → `sidechat.start`）必现失败。现在冷父会话改为**直接从持久层记录构造 fork 源**：新增 `persistedParent()` 走 `persistence.open(id, 'read')` 读头与事件——**读租约不取写租约**，另一进程持有写租约时照样可读（见 session-store.ts 头注释）；记录也读不到（从未打开/已清理）才抛 404 `not found`（替换原 409 文案），`sessionPersistence` 服务缺失仍 503。**禁止用 `agents.resume` 恢复父会话**：resume 要取写租约，跨进程场景必 `SessionAlreadyOwned` 失败，即使成功也会抢走租约干扰持有方。live 路径行为不变；冷路径的取舍：种子/继承快照/预设/模型路由（`model/selection` 投影，缺选择事件时不再有 options 回退）/delegationDepth/cwd 全部照常从持久记录派生，仅 `agentOptions` 无 live options 可继承（只带投影出的 provider/model，maxTokens 等落 deployment 默认——已接受的降级，注释写明）。测试：`tests/sidechat-routes.spec.ts` 原「rejects a non-running parent」改写为「冷父会话从持久记录派生线程」（断言 seed/agentOptions/meta/boundary+question 注入照旧、且绝不调 `agents.resume`），新增持久记录读取失败 → 404、ctx 无 persistence 服务 → 503 两例；其余用例原样保持。

### v0.28.37

- 🗂️ **guide 起始页分组重构**（`src/client/native/guide-blocks.tsx` + 新纯逻辑模块 `src/client/native/guide-groups.ts`）：参考手机 app 桌面的分组方式重新设计分组，组名全部起新名字、locale 全部新键名——旧「工作区 / 会话与任务 / 插件与配置」三块口径废除，改为**固定四组**：`quickstart`「常用」（Quick start：files / search / 合成 terminal，高频入口置顶，手机桌面 dock 语义）、`workbench`「工坊」（Workbench：git 变更 / 任务 / 命令，干活的主题组）、`atlas`「万象」（Atlas：侧边对话 / 历史 / 网页 / 设置，浏览与辅助主题组）、`overflow`「更多」（Overflow：**插件不认识的入口一律收进这里**——未知 kind、外部插件注册的 tab 类型、未归入任何已知组的入口，组永远排最后，手机桌面「更多」文件夹的兜底位）。组内 tile 保持 guide order 升序；组为空自动整组收起不渲染（既有契约保持）。
- 🤝 **组间拖动迁移**：pointer 事件实现手机桌面的按住拖动交互（整 tile 可拖，桌面鼠标同样可用）——按住 260ms 拾起（触摸长按语义）或鼠标移动超 8px 即时拾起，拖动中 tile 半透明、指针命中的组虚线高亮（落点预览），松手落组（落组以**松手位置**命中的组为准）。拖拽中断（pointercancel、触摸手势被浏览器滚回接管、松手在任何组之外）一律无损回原组、零写入；拾起过的一次手势吞掉紧随其后的 click（落组绝不误开入口），吞吃窗口自然过期不残留。拖拽纯前端实现，与 boot 容错契约兼容：渲染异常仍由 GuideBlocksBoundary 兜底退回宿主原生列表，拖拽逻辑不引入新的 apply 失败面。
- 💾 **持久化走 pluginSettings**（v0.28.35 workspaceGroups 同款通道）：数据形态 `pluginSettings.guideGroups`（`{ assignments: { kind: 组id } }`，只记偏离默认布局的显式迁移；落回默认组即删除显式条目保持存储最小）。读写走既有 `api.settingsGet` / `api.settingsUpdate` 串行写队列（每次写先读最新文档、在其 `pluginSettings` 子树上合并再 patch，与设置页 / workspaceGroups 共享 last-write-wins 路由）；挂载异步读一次，坏值按段丢弃、整体兜底默认布局（未知 kind 默认落「更多」）；写失败只记 console.error、界面按本地乐观草稿继续，下一次落组从新读开始。刷新 / 重启后归属保持；跨浏览器跟随宿主存储。
- 🌐 **国际化**：新增 locale key（`guideGroupQuickstart`/`guideGroupWorkbench`/`guideGroupAtlas`/`guideGroupOverflow` 共 4 键）覆盖 locales.ts 的 zh/en，其余语言走 zh/en 回退链；**旧键处置**：`guideBlockWorkspace` / `guideBlockSession` / `guideBlockMore` 随旧三块口径废除，zh/en 与全部 20 个 locales-*.ts 第三语言字典同步删除（locales.spec 的 unknown-key 检查约束第三语言不得携带 zh 没有的键）。
- 🧪 测试：新增 `tests/guide-groups.spec.ts`（固定组清单与顺序、已知 kind 默认归属全表、未知 kind 兜底「更多」、持久化数据容错解析逐段兜底、迁移纯变换的不可变/幂等/落回默认组删条目、空迁移表判定），共 13 例；`tests/guide-blocks.spec.tsx` 扩展（四组渲染与成员集合、持久化归属读取与非法值/整体坏值兜底、settingsGet 失败静默默认布局、空组折叠、鼠标拖动落组全程含拖动态/落点高亮/松手撤下、落点组外无损+吞点击、pointercancel 中断无损、触摸拾起前移动让位滚动/长按拾起落组、写失败只记 error 界面按本地草稿继续、会话内连续落组不丢结果、刷新重挂读回保持、既有回退契约回归），共 17 例。
- **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.37**。

### v0.28.36

- 🧾 **「命令」页新增「执行历史」tab**（`src/client/CommandHistoryView.tsx`，页内双 tab 的第二个；规划稿 docs/plans/2026-10-31-command-exec-history-tab.md）：收集**本次会话**（当前 sessionId 的会话日志）里执行过的命令类工具调用（bash/pwsh/exec_command/write_stdin 与 `terminal_*` 前缀，识别口径复用 process-activity.ts 的 `activityOf`），按时间新→旧平铺。每行带状态徽标（运行中 / ✓ / exit N）、时间、工具名、描述（有则优先）、命令首行（等宽）、workdir（相对 cwd 短显示）、耗时与后台徽标；行点击展开详情：完整命令（pre-wrap 滚动块 + 复制）、workdir、env 键值 chips（**仅当调用参数里带 env 才有**——宿主日志不逐条记录 env，没有就明示「宿主日志未记录该命令的环境变量」）、结果文本块（截断打标；运行中的行显示「运行中」）。
- 🔄 **「再次运行」**：每行「▶」按钮走「命令」页同一套 mint 语义（`parkCmdRun` 紧贴 `openTab({type: CMD_RUN_TAB_TYPE})` 铸 cmd-run 执行 tab），`buildCommandCommandline` 把原 workdir 拼成 `cd 'dir' &&` 前缀（绝对路径原样放行），sourceKey `history:<callId>`；无命令文本（参数 JSON 坏串等）的行不显示按钮，宿主终端能力缺席时禁用并提示。
- 🛰️ **服务端**：新路由 `commands.execHistory`（入参 `{sessionId}`）——活会话 `snapshotEvents()` 优先、未水化退 `readPersistedSessionCached` 冷读（changes.ops 单日志路径同款兜底），都不可得回空列表不报错。折叠纯逻辑在新模块 `src/command-history-extract.ts`（框架自由，与 prompt-history-extract.ts 同形制）：按 callId 配对 `tool/result`（复用导出的 `resultCallId`，认 0.1.6/0.1.7 两种历史日志形态），结果文本复用导出的 `toolResultText`（两种形态）；命令文本取 args 第一个存在的字符串键（command→cmd→input→data→characters，8000 字符截断打标）、workdir/description/timeoutMs/background、env（≤40 条、单值 200 字符、超限打标）；exitCode 认在**完整**结果文本尾部的 `[exit code: N]`（展示截断不影响判定），status=无结果 running / exit 0 或未知 ok / >0 fail；默认 limit 200，超出丢最旧并置 `truncated`。复用面改动：process-activity.ts 的 `resultCallId` 与 sidechat-core.ts 的 `toolResultText`/`resultBlocks` 由私有转导出（勿复制实现）。
- 📡 **数据面**：挂载首拉 + `useSessionOps` 订阅当前会话的 `ops` 帧驱动重拉（WS 驱动，无任何 setInterval 轮询；in-flight 期间帧合并为一次尾随重拉；断线重连 onReconnect 补拉）；关键字本地筛选（command+description 不分大小写子串）+ 条数徽标 + 手动刷新；接口失败静默降级（保留旧列表 + 行内失败提示）。CommandsPageView 页头下新增 tab 行（「命令」/「执行历史」，本地 useState 不持久化），「命令」tab 的列表/表单/变量弹窗行为与 data-* 测试钩子原样不动。
- 🌐 **国际化**：新增 locale key（`commandsHistoryTab`/`commandsHistoryEmpty`/`commandsHistorySearchPlaceholder`/`commandsHistoryRefresh`/`commandsHistoryLoadFailed`/`commandsHistoryCount`/`commandsHistoryTruncated`/`commandsHistoryCommandTruncated`/`commandsHistoryStatusRunning`/`commandsHistoryStatusOk`/`commandsHistoryStatusFail`/`commandsHistoryNoCommand`/`commandsHistoryRerun`/`commandsHistoryRerunDisabled`/`commandsHistoryEnvLabel`/`commandsHistoryEnvUnrecorded`/`commandsHistoryEnvTruncated`/`commandsHistoryResultLabel`/`commandsHistoryNoOutput`/`commandsHistoryResultTruncated` 共 20 键）覆盖 locales.ts 的 zh/en，其余语言走 zh/en 回退链。
- 🧪 测试：新增 `tests/command-history-extract.spec.ts`（正常/exit 2/running、pwsh 与 terminal_* 前缀、非命令类与 `*_inspect` 排除、后台、env 提取与条数/单值双重上限、data.callId / message.source.callId / toolCallId 三种配对形态、参数 JSON 坏串、命令文本键优先序、命令/结果截断上限且退出码不受展示截断影响、limit 排序丢最旧、duration 给法），共 13 例；新增 `tests/command-history-view.spec.tsx`（首拉渲染与徽标、筛选、行展开详情与 env 未记录提示、无终端服务禁用、park+openTab 契约（sourceKey/命令行拼装）、WS ops 帧一次重拉与断线重连补拉、失败降级、页内双 tab 切换），共 8 例。
- **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.36**。

### v0.28.35

- 🗂️ **「独立工作区」一级菜单 + 自绘子菜单**（`src/client/workspace-link-menu.ts`）：工作区行「更多」(…) 菜单里原来的「复制独立工作区链接」「新窗口打开独立工作区」两项平铺收进一个一级项「独立工作区」（14px 层叠窗口图标 + 尾部箭头 + `aria-haspopup="menu"`）。子菜单为自绘嵌套 `div[role=menu]`（核心子菜单同款配方 `bottom:-4px` / `left:calc(100%+10px)`），首层是「复制链接」「新窗口打开」（逻辑与 0.28.31/32 的两项一致：`?ws=<id>` + 剪贴板/toast、点击手势内 `window.open(_blank,'noopener')`，随后都经锚按钮原生 click 收起菜单）；hover 开（对齐核心 onMouseOver 语义）+ 点击兜底，Escape / 菜单外 pointerdown 收起；子菜单挂在父菜单容器内，父菜单随官方 onClose 卸载时天然随迁；贴右缘/上缘翻转复用 menu-flip 的 `data-dsh-sidebar-submenu` body 属性令牌（layout.css 规则只在属性存在时生效，宿主自有菜单不受染）。
- 📍 **注入落点修复（对齐 dsh-ao-local 的成熟做法）**：注入容器从 `menu.firstElementChild` 改为 `menu.querySelector('[class*="_viewport"]') ?? menu`——运行宿主的核心版本若菜单 DOM 多一层包装，firstElementChild 不再是 viewport，注入项会落在菜单卡片外（用户看到「另一块浮层」）；按类名片段匹配才是稳定落点。注入增高后补上同款**视口夹取**：`rect.bottom` 超出视口 12px 边距就把 `menu.style.top` 上移（夹取失败只记 warn，官方 scrollable 的 max-height 兜底），菜单不再被注入项推出屏幕。
- 👥 **新增「独立工作区组」**：多个工作区收进一个组，**一条链接整组打开**。
  - **存储**：DSH 设置服务 `dsh-better-sidebar` 命名空间的 `pluginSettings.workspaceGroups`（`Array<{id,name,workspaceIds}>`，组 id 为短随机唯一值）——`pluginSettings` 子树对新键免校验（顶层未声明字段会被 dsh-settings 拒，先例见 docs/plans/2026-10-15-project-settings-tabs-design.md），跨浏览器跟随宿主存储；读写走既有 `api.settingsGet` / `api.settingsUpdate` 串行写队列，坏值按空数组兜底，写失败只记 error、界面按本地草稿继续。
  - **链接契约升级（向后兼容）**：`?ws=` 值升级 scope 语义——裸 workspaceId = 单工作区（存量链接不变）；`g:<groupId>` = 独立工作区组（组 id 即唯一值）。打开时解析：按组 id 反查组清单，专注视图显示**组内全部工作区及其会话**（显示多少 = 组内 N 个工作区）；组不存在 / 组为空 / 与当前快照交集为空 → 退全量 + toast「专注链接已过期」（对齐既有过期链接契约）；组数据读取失败按「未就绪」不过滤不误报。专注横幅显示组名与数量（「专注：组A（3 个工作区）」）。
  - **子菜单组动作**：「加入到组 ▸」（组清单勾选切换归属，末条「＋ 新建组…」行内输入建组并勾上）；所属组各一条 ▸（**新窗口打开全组** = `window.open` 同一条 `?ws=g:<id>`，一窗整组；**复制全组链接** = 复制同一条；**从该组移出**）；「管理独立工作区组…」打开管理面板。规划中的「每工作区各开一窗 + 弹窗拦截兜底」整套废弃不做。
  - **管理面板**（跟随 open-with-settings / AnchoredPopover 既有模式的自绘 DOM 卡，锚下方 6px、放不下翻上方、左右夹回）：组新建 / 行内重命名 / 删除；成员 chip 增删（候选 = `workspaces.list` 快照）；每组「新窗口打开全组」「复制全组链接」「复制全部单工作区链接」（多行裸链接兜底格式）；失效 id（工作区已删）标灰划线可清。
- 🌐 **国际化**：新增 locale key（`workspaceMenuLabel`/`workspaceMenuCopyLink`/`workspaceMenuOpenWindow`/`workspaceMenuAddToGroup`/`workspaceMenuNewGroup`/`workspaceMenuManageGroups`/`workspaceGroupActions`/`workspaceGroupOpenAll`/`workspaceGroupCopyLink`/`workspaceGroupLeave`/`workspaceGroupLinkCopied`/`workspaceGroupsCopiedAll`/`focusBannerGroupLabel`/`focusGroupUnavailable` 及管理面板 12 键）覆盖 locales.ts 的 zh/en，其余语言走 zh/en 回退链。**旧键处置**：`workspaceCopyLink` / `workspaceOpenStandalone` 随两项平铺废除，由 `workspaceMenuCopyLink` / `workspaceMenuOpenWindow` 取代。
- 🧪 测试：`tests/workspace-link-menu.spec.tsx` 扩展（注入容器落在 `_viewport` 内、无 viewport 旧宿主退菜单本体、一级项 + 子菜单结构、旧两项不再平铺、hover/点击开合 + flip 令牌、Escape/外点收起、组行/加入到组勾选/新建组/组动作 g: 链接/移出、管理面板建组改名删除 chip 失效标灰与两种复制格式、视口夹取、降级契约回归），共 24 例；新增 `tests/workspace-groups.spec.ts`（parseFocusScope 三态、组解析→交集集合、空组/交集空退全量、坏值兜底与增删改幂等、两种复制格式），共 18 例。
- **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.35**。

### v0.28.34

- 🧹 **工作区切换即释放**（`src/client/feed-release.ts` + 新模块 `src/client/workspace-release.ts` + `src/client/feed-hub.ts`）：切换到不同工作区的会话时（新旧会话各一次 `session.cwd` 读取 + 每会话根缓存，尾部斜杠归一后字符串比对，本地路径与 `ssh://` 根一视同仁），旧工作区的侧边栏资源**立即**全部释放，不等「切走延时释放」的 30s 窗口——同一工作区内的普通会话切换行为完全不变（30s 延迟、sidechat 豁免原样保留；任一端 cwd 读取失败时保守走原延迟流程，绝不误判）。具体释放：① feed 单连接上旧会话**全部频道**的推送订阅（新增 `feedReleaseWorkspace`：会话维度订阅不限频道 + 跨会话的 sidechat 键一并挂起——sidechat 豁免是「切会话」规则，「切工作区」不豁免；挂起键集合由下一次任意 `feedRestoreSession` 脉冲统一恢复）；② 全部 keepMounted 标签体（编辑器、文件树、浏览器、历史、变更……）的**真实组件树立即卸载**，替换为「恢复中」占位（`NativeTabBody` 释放态直接渲染 stub——React 树卸载即释放其推送句柄与页面内存），tab 列表元数据（native records 与 localStorage 持久化）原样保留，切回原工作区原页面原样重开；③ 工作区维度内存缓存清空：文件树 levels 存储的内存镜像（`fsLevelsRelease`，磁盘副本保留、待写盘先落盘）、编辑器 file-op 流数据与游标（`opsStreamReleaseSession`）、悬停 blame 备忘（`forgetSessionBlame`）。
- 🔄 **「恢复中」状态提醒**：被释放（或初次激活 / 推送通道断线重连中）的页面有两路可见提示——tab 芯片前导槽换转圈（复用自动刷新环同槽位、无布局位移，`restoreBadge` 文案），内容区顶部盖一条状态条（`role=status`，绝对定位不挤压页面布局）：释放后重开/初次激活显示「恢复中…正在重新加载」，断连重连期间显示「恢复中…正在重新连接」，直到该会话首帧数据（或 socket 重开放回+种子重放=订阅确认）才消失——用户能明确区分「断了」和「恢复中」。presence 标记由 feed-hub 新增的轻量事件流驱动（`onFeedHubEvent`：open / closed（点名有活跃订阅的会话）/ 每帧 routed），`workspace-release.ts` 维护 released/reloading/reconnecting 状态机，epoch 守卫沿用（连切多次时迟到的 cwd 答案不会误释放）。
- 🌐 **国际化**：新增 locale key `restoreBadge`/`restoreReloading`/`restoreReconnecting`（zh/en），其余语言按 v0.28.27 策略走 zh/en 回退链。
- 🧪 测试：新增 `tests/workspace-release.spec.ts`（feedReleaseWorkspace 挂起全部频道含 sidechat + 下次 restore 脉冲恢复、重入 join 自恢复、open/closed/frame 事件与 presence 状态机 released→reloading→live/reconnecting、释放即清三类工作区缓存、标签体 stub 渲染与恢复重载、切回根标记清理），共 14 例；`tests/feed-release.spec.ts` 扩展（跨工作区切换立即 `feedReleaseWorkspace` 且不 arm 30s 定时器、同工作区不触发、根缓存命中只读一次）。
- **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.34**。

### v0.28.32

- 🪟 **工作区「更多」(…) 菜单新增「新窗口打开独立工作区」**（`src/client/workspace-link-menu.ts`）：注入从「分隔线 + 1 项」扩为「分隔线 + 2 项」——「复制独立工作区链接」（逻辑不变）之下新增第二项，点击拼与复制项相同的 `?ws=<workspaceId>` 独立链接，并在用户点击手势内同步 `window.open(url, '_blank', 'noopener')` 打开（不受弹窗拦截；`noopener` 断开 opener），随后复用锚按钮的原生 click 按核心 toggle 语义收起菜单；不写剪贴板、不弹 toast。两项均为 `role=menuitem` + aria-label 的原生 button（键盘可达性走核心菜单的上下键漫游，注入项天然在序），图标为同规格 14px 外链 SVG，样式仍全走 `--dsw-*` 令牌；核心改 aria 模板/行键 → 静默降级策略不变（缺两项，绝不坏页）。
- ✏️ **菜单项改名**：「复制工作区独立链接」→「复制独立工作区链接」，en 同步 "Copy workspace link" → "Copy standalone workspace link"；成功 toast 等所有含「工作区独立链接」字样的文案按新语序统一（"Standalone workspace link copied — …"）。
- 🌐 **国际化**：新增 locale key `workspaceOpenStandalone`（zh「新窗口打开独立工作区」/ en "Open standalone workspace in new window"）覆盖 locales.ts 的 zh/en，其余语言走 zh/en 回退链。
- 🧪 测试：`tests/workspace-link-menu.spec.tsx` 更新改名断言 + 新增 2 例（双项注入的顺序/role/aria-label/分隔线位置、新窗口项拼参 `_blank`+`noopener` + 不写剪贴板不弹 toast + 经锚收起），共 10 例。
- **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.32**。

### v0.28.31

- 🔗 **左侧「工作区」行的「更多」(…) 菜单新增「复制工作区独立链接」**：核心的工作区菜单是组件内硬编码数组（重命名/删除两项），`sidebar.workspaces` 只有会话级菜单孔位、没有工作区级 slot，故按本仓库 DOM 注入先例实现（`src/client/workspace-link-menu.ts`）——捕获阶段识别「更多」锚按钮（核心 locale 模板的 aria-label，zh/en 双档），从所属行的 `data-row-key="workspace:<id>"` 记下工作区；portal 菜单（`body > [role="menu"]`）挂载时把「分隔线 + 菜单项」追加进内容区末尾（键盘上下键导航天然覆盖注入项）。点击拼 `http://<host>:<port>/<path>?ws=<workspaceId>`（当前页地址 + `ws` 参数：核心 web 前端不消费 query、无路由冲突，刷新/转发均保持）写入剪贴板——Clipboard API 优先，http 非安全上下文（如局域网 IP 访问）退 `execCommand('copy')`；成功/失败都有 toast 反馈（`role=status` + `aria-live`，颜色全走 `--dsw-*` 令牌），随后复用锚按钮的原生 click 按核心自己的 toggle 语义收起菜单。「已有 portal 菜单挂在 body 下」的锚点击视为收起而非打开（不 arm pending，紧跟着打开的无关菜单不会被误注入）。核心改 aria 模板/行键 → 静默降级为原菜单，绝不坏页。
- 🎯 **单工作区专注模式**（URL 带 `?ws=<workspaceId>` 时生效，`src/client/workspace-focus.ts` 纯逻辑 + `workspace-focus-dom.ts` DOM 层）：左侧只剩这一个工作区——工作区分组头、会话行（活跃/待确认会话都是会话行，随成员集合一起过滤）、其它分组的「展开其余」按钮按 `data-row-key` 行级隐藏，未分组桶一并隐藏；侧边栏本身保留（搜索/加工作区/视图选项一概不动、不收起、不空白）。树上方注入「专注模式」横幅 + 「退出专注」按钮：`history.replaceState` 清掉 `ws` 参数并**就地**摘除全部标记恢复全量（不刷新页面）。实现选 DOM 行过滤而非改核心数据：过滤 `workspaces.list` 会把其它工作区的会话赶进核心推导的「未分组」桶，过滤 `sessions.list` 会伤到主对话区（它按 id 读会话摘要）——行级隐藏对共享 store 零写入，`data-row-key` 是核心自己也在消费的稳定 DOM 契约，核心改名时规则不再命中、静默不过滤。当前主视图会话有入组在途保护（保底并进过滤集合，正开着的会话绝不闪没）；主视图开的不是该工作区的会话时自动转到该工作区最近的会话（每次激活至多一次，不与用户后续导航打架）；链接过期（工作区已删）→ 不过滤，宁可多显示也不空白。未带 `?ws` 时模块整体不启动（无观察器/无样式/无监听），对现有行为零影响。
- 🌐 **国际化**：5 个新 locale key（`workspaceCopyLink`/`workspaceLinkCopied`/`workspaceLinkCopyFailed`/`focusBannerLabel`/`focusExit`）覆盖 locales.ts 的 zh/en，其余语言走 zh/en 回退链。
- 🧪 测试：`tests/workspace-focus.spec.ts`（URL 参数读/拼/清 + 成员集合 + 行判定 11 例）、`tests/workspace-focus-dom.spec.tsx`（未带参零启动/过滤与横幅/重渲染重对齐/订阅重对齐/过期链接/主视图保底/纠偏开最近会话/退出恢复/dispose 10 例）、`tests/workspace-link-menu.spec.tsx`（注入/双语言锚/复制链接+toast+经锚收起/execCommand 兜底失败反馈/未分组跳过/无 pending 不碰菜单/pending 800ms 窗口/dispose 8 例）。
- **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.31**。

### v0.28.30

- 🔌 **新增对 dsh-ssh-workspace（远程 SSH 工作区插件）的集成支持：开始页标识 + 状态页 + 网关工厂封装，插件未安装时全程优雅降级（零痕迹）**。所有 ssh-workspace 逻辑封装在独立文件夹 `src/client/ssh-workspace/` 内（工厂模式创建），外面唯一的接入点是 start-links.tsx 引一个胶囊组件与 client/index.tsx 的一个 `ctx.effect`：
  - **网关工厂**（`ssh-workspace/gateway.ts`）：`createSshWorkspaceGateway()` 铸造真实网关——GET `api/dsh-ssh-workspace/status`（ssh 插件挂宿主 webServer 的只读路由；走 `hostRouteUrl` 反向代理前缀安全，`no-store` + AbortController 4s 超时），2xx → available 并缓存宽松解析的 status（字段形状按 `lib/routes.js` 766-830 行 / `lib/remote-fs.js` / `lib/forward.js` 定义，缺省字段消费端兜底）；404（未装/被禁用）→ 定论不可用并清空 status；网络错/超时 → 有旧数据则保可用并记「读取失败」，无旧数据判不可用。TTL 60s 定期重试让后装插件能浮出徽章，重试失败不刷 console（只在「可用→不可用」翻转上 warn 一次，失败原因落在快照 `error` 给状态页展示）；Null-object 模式的 `UnavailableSshWorkspaceGateway`（available 恒 false、方法安全 no-op）承接「未注册」与「已 dispose」窗口的迟到读取；模块级单例由 `getSshWorkspaceGateway` / `disposeSshWorkspaceGateway` 管（HMR 安全，probe 之前零定时器零请求）。
  - **开始页标识**（`ssh-workspace/start-pill.tsx`，start-links.tsx 最小接入）：hero 入口网格里 commands 与 settings 之间新增「远程工作区」胶囊——仅网关 available 才渲染（未安装 = 连 DOM 都不留）；点击 `service.openTab({ type: 'ssh-workspace' })`。胶囊带三样徽章：已挂载数量数字 chip（>0 才显示）、连接状态小圆点（全部 connected=正常色，任一 broken=警示色）、当前会话工作区是 `ssh://` 时追加「远程」小标记；title/aria 注明来源（「dsh-ssh-workspace 插件 · 已挂载远端工作区一览」）；胶囊类复用 start-links.module.css，附加徽章样式在本文件夹 css 模块内。
  - **状态页**（`ssh-workspace/page.tsx`，tab id `ssh-workspace`）：`single: true`、order 42（commands 40 / terminal-bottom 41 之后、settings 50 之前）、不 hidden、`available` 回调按网关可用态返回（不可用时宿主渲染 disabled 行）；图形是本文件夹内的 `VscRemoteExplorer` 令牌上色（对齐 builtins/tab-icons.tsx 形制）。只读内容：概览统计（主机数/已挂载/停用/转发数 + 连接状态点）、「当前会话工作区」行（`ssh://` 时显示展示拼写 `ssh://别名@/路径` + 复制按钮复制原始拼写 + 「远程」标记；读法同 conversation-draft.ts 的 WorkspaceView 按会话成员匹配）、已挂载工作区列表（title、展示路径+复制、会话数、disabled 灰显）、SSH 主机（alias + connected/broken 状态点；status 接口不携带密钥信息）、端口转发（活动 + 已存，老插件无 forwardRows 时退活动列表）、最近事件 ≤5 条。页面可见时 8s 一轮强拉 + 手动刷新按钮，不可见即停；读取失败显示「读取失败 + 重试」行；网关不可用显示安装提示空态。
  - **优雅降级**：ssh 插件未安装/被禁用时路由 404 → 网关判不可用 → tab 从不注册、胶囊渲染 null，宿主 + 菜单/guide/tab 条零痕迹；本插件不做 ssh 插件的管理界面（那是它自带「远程工作区」面板的事），只做状态展示与入口标识。
- 🌐 **国际化**：18 个新 locale key（胶囊名/说明/页面区块标题/刷新/复制·已复制/当前会话工作区/远程标记/不可用空态/读取失败/重试/已停用等）覆盖 locales.ts 的 zh/en + 全部 19 个 locales-*.ts 语言文件。
- **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.30**。

### v0.28.29

- ⚡ **文件页 Git 图标状态改为「逐文件增量刷新 + localStorage 缓存上色」，不再一有变动就整仓库重拉**。文件树每行的 M/U/⊘/✓ 徽标此前在任何 git 变动通知（`/sidebar/ws/git` 失效帧）到达时都会整体重拉一次 `git.status` 全量快照（全仓库变更行 + 全 ignored 列表，5 个 git 进程），文件树随新快照整体重渲染。现在三段一起收：
  - **宿主帧带上「变了什么」**（`src/git-push.ts`）：fs.watch 的「工作区文件」组把事件 filename 规范化为 worktree 相对 POSIX 路径（`\`→`/`，null 丢弃），在 250ms 去抖窗口内收集去重，触发的帧带上 `paths`；`.git` 内的路径剔除（主 checkout 的递归 watch 会看见自己的 `.git/index`，stage/commit 属于全仓库事件）；去重上限 64 条，超限整个帧退化为不带 paths（「不知道变了什么」→ 客户端走全量校准）。纯 `.git` 元数据事件（stage/commit/checkout）不带 paths，旧客户端对多余字段天然兼容。
  - **新增按路径答状态的接口 `git.statusPaths`**（`src/git.ts` + `src/index.ts` 路由，客户端 `api.gitStatusPaths`）：绝不返回全仓库——请求路径折叠为 repo 根相对 pathspec（根外跳过、目录按目录本身作 pathspec 答整棵子树、空答=子树干净），一批 git 进程答齐 porcelain 状态 + `check-ignore` 忽略子集（NUL 走 stdin）+ 两侧 numstat 行数（复用 `parsePorcelainZ`/`parseNumstat`/`addLineCounts`）；每次调用上限 200 条路径（`GIT_STATUS_PATHS_LIMIT`，路由与函数双重校验），答出 `GitStatusPathsResult`（含 `truncated` 标记：截断的答案不可信，调用方须退全量）。
  - **客户端 store 三层升级**（`src/client/ui/git-status.ts`，新增 `src/client/ui/git-status-storage.ts`）：① **Storage 持久化**——每个被接受的快照写穿到 localStorage（key `dsh-sidebar:v1:git-status:<sessionId>:<cwd/worktree 的 FNV-1a 摘要>`，紧凑数组编码 entries 含 xy/counts（binary 用 `'-','-'` 标记，绝不伪造 0/0）/root/branch/truncated/ignored/ignoredTruncated + 写入时间戳），slot 创建时同步水合——新开页面首屏即用缓存上色，且水合出的 root 让 ws 订阅在首次拉取返回前就挂上；retain 的全量拉取照跑做校准（缓存只决定首屏观感，不定最终状态）；写失败（隐私模式/配额满）静默降级内存，坏 payload 当无缓存；LRU 只保留最近 8 个 slot 文档。② **逐路径增量补丁**——带 paths 的帧去重后分块（每块 ≤128）调 `gitStatusPaths`，答案逐路径补丁进快照：答到的行更新字母与行数、没答到的旧行视为转干净而删除、ignored 同爆炸半径合并，索引每批重建一次，只在确实有变化时 notify 一次（保持「空转静默」语义），带 paths 的帧不再触发全量重拉；截断答案/根不一致/请求失败/快照被全量抢先 → 静默退回全量校准。③ **回合落定校准**——slot 有可见消费者期间额外持有 `subscribeSessionTurns(sessionId)` 订阅（与 git watch 同一条 visible 边），`turn` 帧到达触发一次全量异步校准重拉（走既有 fetchSlot 合并/防乱序/幂等静默路径）；页面没打开（visible=0）时无 ws watch、无 turn 订阅、无任何拉取。不带 paths 的帧与 ws 重连维持既有整快照重拉。
- 🧪 测试：`tests/git-push-hub.spec.ts` 新增（宿主 hub：filename 收集/去重/64 上限溢出丢字段/`.git` 内路径剔除/纯元数据帧不带 paths/帧形状）；`tests/git-status-poll.spec.tsx` 新增 7 例（水合先上色且订阅先于首拉挂上、带 paths 帧不整拉且逐路径增删、空转补丁不 notify、截断答案退全量、turn 订阅随 visible 建立/释放且触发校准）；`tests/git-status-storage.spec.ts` 新增（存储键按 slot 身份稳定、快照读写回环含行数变体、坏 payload/缺文档容错读、LRU 清理且手清不动、无 localStorage 静默降级）。
- **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.29**。

### v0.28.28

- 🧾 **终端新增「执行命令历史」按钮 + 弹窗（纯客户端，无后端接口、无轮询）**。底部工作台终端视图右上角新增「执行命令历史」按钮（`VscHistory` 图标 + 文案，`aria-label`/`aria-haspopup="dialog"`，11 个新 locale key 覆盖 locales.ts + 19 个语言文件），点击经 AnchoredPopover 弹出会话级命令记录浮层：列表最新在上，每条带状态点（运行中/成功/失败/已中断/完成(未知退出码) 四态配色全走 `--dsw-alias-state-*` 令牌）+ 命令 + 状态文案；点行展开完整输出（等宽字体、`max-height: 240px` 内部滚动、头部+尾部各 4000 字符中间 `[…]` 截断）；空态有文案（含「仅内存、刷新清空」说明）。运行中记录经 `useSyncExternalStore` 订阅日志 revision 实时刷新，数据按 sessionId 共享同一份内存环形队列（同会话所有终端 tab 与「命令」执行 tab 都喂进同一份），刷新页面即清空。
- 🎛 **保留条数进设置页**：终端卡片齿轮弹窗新增数值行「终端命令历史保留条数」（`pluginSettings['terminal-bottom'].terminalHistoryLimit`，默认 100，夹取 10–1000，提交处按 min/max clamp），读取侧 `terminalHistoryLimitOf` 带默认值兜底（缺省/损坏值都落 100），录制器每次开新记录时重读设置，改完即对下一条生效、无需重挂。
- 🩹 **终端粘贴修复（R2）**：粘贴带 ANSI 转义（如复制的 `ls --color` 输出）不再变黑底黑字——粘贴前剥离全部转义序列（CSI/OSC/DCS/SOS/PM/APC、nF、两字节 ESC 及截断尾巴）；字面 `^[[200~`/`^[[201~` 标记也被净化；接管 textarea 的 paste 事件（容器 capture 阶段 `preventDefault`+`stopPropagation`，先于 xterm 自身监听），换行统一 `\r`，仅当 shell 开启括号粘贴（DECSET 2004，经 `registerCsiHandler` 跟踪、handler 返回 false 不改 xterm 内部状态）时才以 `\x1b[200~…\x1b[201~` 包裹写入。「命令」执行 tab 同套修复。
- 🩹 **「新建终端」白屏排查与防御（R0）**：根因之一是旧主题桥在启动窗口读到未落地令牌（`getComputedStyle` 答 `rgba(0,0,0,0)`/透明）后写进 xterm 且此后无 scheme/phase 变化就永不重读——整块终端冻在透明底上（玻璃皮肤半透明底同理）；之二是一处 `return null` 在 model/state 未就绪时把整个工作台面板清空。防御：`readPaintColors` 只在颜色真的可画时不透明才返回（玻璃半透明也算未就绪），未就绪时经 `subscribeStylesReady`（`<head>` MutationObserver，非轮询）在样式落地一刻补读；加载期永远渲染 `data-terminal-state="loading"` 状态行占位，不再返回 null；「新建终端」mint 加同拍去重锁（连点/点按+快捷键同 tick 只铸一次，微任务即释放不碍真点击）。
- 🧪 测试：新增 `tests/terminal-paste.spec.ts`（净化纯函数 11 例 + 接管 DOM 行为 4 例）、`tests/terminal-history.spec.ts`（OSC 133 解析、输出截断、提交推导、环形队列、录制器输入侧状态机、shell integration 精确边界 vs 400ms 静默启发、^C 中断、容量设置 12 组）；`tests/terminal-tab.spec.tsx` 补 4 例（加载期占位不返回 null、历史按钮开/关弹窗与空态、按键录制进共享日志、粘贴净化到 model）；`tests/theme.spec.ts` 补守卫主题桥 4 例（不可画时拒绝写主题、`<head>` 样式落地补读、watcher 幂等）。
- **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.28**。

### v0.28.27

- 🧹 **「历史发送」分组展示去重：单条会话组不再渲染组头，多条组头去掉项目名**。总发送历史页过去每个只有 1 条记录的会话组都渲染「组头 + 行」两行重复信息（时间两遍、项目名每组建一遍），整页成一堵重复的墙。现在 `count === 1` 的组完全不渲染组头并去掉边框圆角（`.sessionGroupSolo`），读起来就是一条平铺行（时间已在行 meta 里）；`count > 1` 的组头只保留最近时间 + `{count} 条记录`（完整 sessionId 放组头 title 提示），项目名 span 连同 `baseNameOf` 一起移除。
- 🩹 **空文本记录不再整行留白：占位文案 + 无文本记录可被后到的全文原位升级**。历史上有些账目先以「只有 key 没有正文」的形态上屏，又被 key 幂等去重（入队侧 seen 剪枝 + `mergeHistoryRecords` 已存在跳过）钉死，后到的完整文本版本永远进不来。现在：`RecordRow` 对空文本行渲染占位文案（新 locale key `historyEmptyText`：zh「（未提取到文本）」/ en `(no text captured)`，只上 zh/en 两段，其余语言走 zh/en 回退链；次级色调斜体、无可点开的假交互）；`mergeHistoryRecords` 对同 key 的「无文本 → 有文本」原位替换（顺序不动，已展示正文绝不降级/改写），入队侧 `enqueue` 新增 `textlessSeenRef`——已入队版本无文本而本次有文本时放行走 merge 升级，其余同 key 重复照旧剪枝。
- 🧪 测试：`tests/prompt-history-groups.spec.ts` 补 merge 升级用例（无→有原位替换、有→有/有→无跳过保序、乱序仓不回卷）；`tests/history-view-tabs.spec.tsx` 补分组展示用例（单条组无组头且挂去边框类、多条组头无项目名含条数且 title=完整 sessionId、空文本占位无假交互、ws 后到全文原位升级不重复成两行）；`tests/locales.spec.ts` 的第三语言字典门禁按实情从「key 集合相等」放宽为「不得携带 zh 没有的 key」（新文案允许先上 zh/en、其余语言走回退链）。
- **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.27**。

### v0.28.22

- 🌐 **开始页新增「webview网页」：把常用网页收进侧边栏——配置页 + 沙箱网页 tab + 固定打开**。开始页入口行在「历史发送」之后、「设置」之前新增一枚「webview网页」胶囊，点击打开单实例的「webview 配置页」（新内置 tab 类型 `webview`，order 39，与 history 同一单实例形态）。各层一起收：
  - **纯逻辑**（新增 `src/client/webview-pages.ts`）：单条配置 `{ id, name, url, openMode: 'tab'|'window', pinned }`；持久化 blob 容错解析（坏行兜底默认值，openMode 只认 'window'、pinned 只认严格 true）；全局+工作区合并（工作区在前、id 冲突工作区赢，与 `mergeOpenWithConfigs` 同一语义）；pinned 挑选（合并序 + 名称非空 + URL 为 http/https 的严格过滤）；两个 scope 的读取与 upsert/remove 辅助。无 React、无 api，整体可单测。
  - **存储**：全局放 `pluginSettings['webview'].pages`，工作区放 `pluginSettings['__project'][cwd].webviewPages`；读写一律走 `plugin-settings.ts` 的 `updatePluginSettings` / `updateProjectSettings`（同一条串行写队列，改范围 = 从原 scope 删除 + 写入新 scope 两次入队，顺序即调用序）。
  - **配置页**（新增 `src/client/WebviewPagesSettings.tsx` + `webview.module.css`）：列出「全局 + 当前工作区」合并后的全部条目（工作区在前），每行带来源徽章（全局/工作区）与「固定打开」徽标；新增/编辑共用一张表单（名称、URL（仅 http/https）、打开方式（当前侧边栏tab｜新窗口，默认 tab）、固定打开开关（默认否）、配置范围（全局｜工作区，默认全局；会话无 cwd 时工作区选项禁用并提示））；点行进编辑、删除两段式确认（先点变确认态再点执行，与后台任务终止按钮同一手法）。
  - **网页 tab**（新增 `src/client/WebviewPageView.tsx`；新内置隐藏类型 `webview-page`）：`openMode: 'tab'` 的落点，一条配置一个 tab（tab id 固定 `webview:<pageId>`，dedupeKey = pageId——重复「打开」聚焦已开 tab 不重铸；createTab 消费 `webview-open.ts` 的一次性 seed，无 seed 拒绝铸造，绝不出现裸空白页）。正文是沙箱 iframe：sandbox tokens 沿用 `html-preview.ts` 的 `HTML_IFRAME_SANDBOX`（不含 allow-same-origin / allow-top-navigation），只允许 http/https；URL 与标题按 pageId 从现行配置解析即时跟随（编辑地址后 iframe 以 key 强制重载，条目被删退回铸造时的 meta 快照），改名/改地址经 `updateTab` 回写 tab 记录（native chip 标题同步）。
  - **新窗口**：`openMode: 'window'` 走 `window.open(url, '_blank', 'noopener,noreferrer')`（与 `link-intercept.ts` 的兜底同一出口；`src/open-external.ts` 只服务自定义 scheme，明确不收 http/https）。
  - **固定打开**：`pinned: true` 的条目在每次 dsh 新建会话上屏时自动打开（全局+当前工作区合并、按列表顺序），复用 `sidebar/new-session-open.ts` 的钩子（页面加载后新出现的会话 id 才算新会话；`origin: 'subagent'` / 带 parentId 不算）。与 `rightbarOpenOnNewSession` 偏好解耦：pinned 是页面级配置，展开偏好关闭时 tab 照开（tab 打开不依赖展开）；展开本身仍由该偏好决定。防重复靠 dedupeKey 天然保证；store 座位未就绪时让给 250ms 重试窗口，pinned 页不丢。`Sidebar.tsx` 向钩子传入 `useSessionRoot` 的 cwd 以决定工作区条目参与合并。
  - **文案与图标**：21 处 locale（`locales.ts` zh/en 两段 + 19 个 `locales-*.ts`）新增 `webviewPages` / `guideDescWebview` / `webviewEmpty` / `webviewAdd` / `webviewEdit` / `webviewName(Placeholder)` / `webviewUrl(Placeholder)` / `webviewOpenMode(Tab|Window)` / `webviewPinned(Desc)` / `webviewScope(Global|Workspace|WorkspaceUnavailable)` / `webviewDeleteConfirm` / `webviewInvalidHint` / `webviewOpen` / `webviewFrameHint`；`tab-icons.tsx` 新增 `webviewTabIcon`（配置页，链节 glyph，business 族）与 `webviewPageTabIcon`（网页 tab，地球 glyph，ink）。
  - **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.22**。
  - 🧪 测试：新增 `tests/webview-pages.spec.ts`（解析容错、合并冲突、pinned 挑选、scope 读取、打开出口的 window/tab/禁用/非法四路、seed 一次性手递手）；`tests/builtins.spec.ts` 同步 11 个内置 tab、隐藏集合（diff + webview-page）、+ 菜单序（webview 在 history 与 terminal-bottom 之间）并新增配置页/网页 tab 铸造与 dedupe 用例；`tests/start-links.spec.tsx` 同步 9 枚胶囊与「webview网页」点击参数。

### v0.28.21

- 📌 **markdown 预览的标题目录（TOC）新增「固定展开」图钉与滚动跟随**：预览右上角在目录按钮旁多一枚图钉按钮，点击后目录面板常驻展开——固定状态是插件级偏好 `tocPinned`（默认 false），对本项目内打开的所有 md 预览同时生效（跨文件、跨会话、重启后仍在）；面板可见（弹出或固定）时，预览滚动会实时计算当前激活标题，目录对应条目高亮并自动滚到面板垂直居中。各层一起收：
  - **偏好链路**（`src/prefs-shared.ts` / `src/config.ts` / `src/client/prefs.ts`）：`SidebarPrefs` 新增 `tocPinned: boolean`（默认 false——目录默认保持点开的弹出形态，固定是用户显式手势后被记住的选择），PrefsSchema 加 `tocPinned: z.boolean().default(false)`（随既有 volatilePrefs 机制自动 volatile，旧宿主 schema 未声明该字段时写校验拒收 → 客户端读回退默认，不炸），客户端 `parsePrefs` 宽松解析（非 boolean 回退默认）。
  - **固定 store**（新增 `src/client/md-toc-pin.ts`）：模块级外部 store（值 + 订阅者集 + 通知）。`MdToc` 挂载时经模块级 promise 守卫只读一次 `api.settingsGet()` → `parsePrefs(view.value).tocPinned` 播种（失败静默回退 false；只在 true 时写 store，绝不覆盖已经发生的用户切换）；组件用 `useSyncExternalStore` 订阅——任意一个 md 预览切换固定，同页所有 md 预览同拍重渲染。持久化用 `createPrefsWriter(api)`：每次 toggle 惰性创建、挂在组件 `useRef` 上（工厂规则：不允许模块级 writer 单例），卸载时 dispose；写失败静默（writer 本身不抛）。
  - **组件**（`src/client/md-toc.tsx`）：图钉按钮与目录按钮并排在 `.tocBar` 右侧（同样受 `TOC_MIN_HEADINGS = 3` 门控，<3 个标题都不显示；已固定的偏好不会让短文档凭空出面板）。未固定 `IconPinOutlineRegular` + `aria-pressed=false`，固定 `IconPinFillRegular` + `data-pinned='true'` 高亮，title/aria-label 用 `tocPin`/`tocUnpin`。`expanded = pinned || open`：固定时 Esc、面板外 pointerdown、jump 都不收起面板；目录按钮在固定态一次手势 = 取消固定 + 收起（非固定态行为不变）。
  - **滚动跟随**：expanded 时给滚动容器挂 passive + rAF 节流的 scroll 监听（收起/卸载清理；entries 重扫后也重算）。激活标题：阈值线 = 容器可视顶部往下 `max(clientHeight/3, 72px)`，激活条目 = 最后一个 `getBoundingClientRect().top <= 阈值` 的 entry（折叠 `<details>` 里隐藏标题的零尺寸矩形不参与，不冒领高亮），一个都没有 → 第一条，容器滚到底（`scrollTop + clientHeight >= scrollHeight - 2`）→ 最后一条。激活条目加 `data-active='true'` 高亮，且 `panel.scrollTop = item.offsetTop - (panel.clientHeight - item.offsetHeight) / 2` 直接赋值垂直居中（不用 smooth，跟随连续滚动；面板自身滚动不回写预览）；点击目录条目跳转后同样立即居中该条目。
  - **样式与文案**（`src/client/sidebar.module.css` / 21 处 locale）：`.tocPinButton` 尺寸/边框照抄 `.tocButton`（与目录按钮间隔 4px）+ `[data-pinned='true']` 固定态高亮 + `.tocItem[data-active='true']` hover 级高亮（`--dsw-alias-interactive-bg-hover` + `--dsw-alias-label-primary`）；zh/en 两段 + 19 个 `locales-*.ts` 各新增 `tocPin`/`tocUnpin`（插在各文件 `toc:` 之后，译文随各语言术语）。
  - **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.21**。

### v0.28.20

- 🔎 **「搜索」页新增可选「git 起点」：从某个提交或某天起，只搜 git 有差异的文件**（PhpStorm 式 Find in Files 的候选范围过滤——搜的仍是当前工作树的内容，只是候选文件集被 git 差异过滤）。三处一起收：
  - **宿主**（`src/git-scope.ts` 新模块 + `src/index.ts` 的 `fs.contentSearch` 路由）：新增可选 payload 字段 `gitFrom`（字符串 trim 后非空才生效，其余类型按宽松风格忽略）。解析顺序：会话 cwd 不是 git 仓库 → bad-request「当前工作区不是 git 仓库（not a git repository）」；先 `git rev-parse --verify --quiet <输入>^{commit}`（`--end-of-options` 防 `-` 开头输入被解析成选项），命中即以该 commit 为基线；否则 `git rev-list -1 --before=<输入> HEAD` 交给 git 自己的日期文法（`2026-10-01`、`2026-10-01 12:00` 都行），答案为空（日期早于分支首个提交）也算失败；两者皆非 → bad-request「无法识别为提交或日期」。基线定了之后一条 `git diff --name-only -z <基线>`（NUL 帧防路径转义）拿全「已提交 + 暂存 + 未暂存」的差异文件（有意不含 untracked——它们不存在可比较的基线；删除的文件不在工作树，自然缺席）；git 的仓库根相对路径经 `relative(realpath(cwd), join(realpath(repoRoot), 路径))` 折算成会话 cwd 相对、'/' 分隔，落在 cwd 外的丢弃。
  - **引擎**（`src/fs-content-search.ts`）：`ContentSearchOptions` 新增 `gitFiles?: ReadonlySet<string>`（cwd 相对 '/' 分隔路径集），是叠加在 include/exclude chips 与 explorerExclude 偏好之上的额外一道与运算，两引擎判定一致——rg 路径在 `begin` 事件处按集合早跳过（不装配任何事件状态），walk 路径在 scanFile 的 chips 判定后、读文件前早退。
  - **客户端**（`SearchView.tsx` / `api.ts` / `search-history.ts`）：chips 区域下新增「git 起点」输入框（placeholder 说明提交 hash/ref 与日期两种写法；有值显示 × 清除），Enter 落盘 `tab.meta.gitFrom`（'' = 未启用），内容变化进 runKey——有 committed query 时自动重跑；`api.fsContentSearch` 增加可选 `gitFrom` 参数（非空才带 wire 字段）；历史条目 `SearchHistoryEntry` 增加可选 `gitFrom?`，进 `historyKeyOf` 去重与回填（skipKey 钉住逻辑同步带上；旧条目无此字段视为未启用，向后兼容——回填旧条目时以 `''` 落盘），下拉里带 git 起点的条目显示徽标。
  - **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.20**。
  - 🧪 测试：新增 `tests/git-scope.spec.ts`（临时真实 git 仓库：commit 起点、日期起点 `--before`、非法输入与 `--exec` 形输入的 bad-request、非 git 目录、repoRoot≠cwd 的路径映射与 cwd 外丢弃、staged/unstaged 入集而 untracked 不入集；以及 rg（脚本化 `--json` 事件）与 walk 两引擎对同一 gitFiles 集结果逐字段一致、空 diff 集两引擎都答空）；`tests/smoke.spec.ts` 新增路由级 1 例（非字符串 gitFrom 忽略、非 git 仓库 bad-request、真仓 commit 基线收窄结果、非法 ref bad-request）；`tests/search-view.spec.tsx` 新增 4 例（持久化 gitFrom 进挂载请求、输入 Enter 落 meta 且 runId 不动并自动重跑、× 清除回未启用、带 gitFrom 的历史回填不自动执行且 Enter 带值运行、提交把 committed gitFrom 记入历史）并同步 7 参 → 8 参的新 API 签名；`tests/search-history.spec.ts` 新增 3 例（gitFrom 进去重键、空与缺省同键向后兼容、坏类型读作缺省、空值落盘为字段缺席）。

### v0.28.19

- 🙈 **文件树的 git 状态徽标认识 .gitignore 了——被忽略的路径不再冒领「无改动」绿✓，改戴灰色 ⊘「已忽略」徽标**：过去只要路径在仓库根内、又不在变更索引里就打绿✓，`node_modules/`、`lib/` 这类被 .gitignore 排除的目录因此谎报「无改动」。现在宿主端 `src/git.ts` 的 `status()` 在同一并行批次里多带一路 `git ls-files --others --ignored --exclude-standard --directory -z`（忽略目录折叠成一条 `dir/` 行，pnpm 规模的树约 0.4s 出答案，等效的 `status --ignored` 下钻要走 45s——`tests/smoke.spec.ts` 的真仓冒烟正是被它拖到 30s 超时），解析为 `GitStatusResult.ignored`（独立 `GIT_STATUS_LIMIT` 截断 + `ignoredTruncated` 标志，忽略溢出不会误亮变更面板的截断提示）；客户端 `src/client/ui/git-status.ts` 把忽略集合并入快照索引并新增 `isIgnored()`（自身 + 祖先链 O(depth) 查询，`node_modules` 保持 O(1)，空集快路径让非仓库树回到 O(1)），`sameStatus` 把忽略集合纳入相等判定（集合没变的空闲轮询不重渲染，集合变了 ⊘ 徽标要移动）；`src/client/FileTree.tsx` 新增 `'ignored'` 徽标词汇（灰色 ⊘，`data-mark='ignored'`），文件行与目录行在「变更色调 → 忽略 ⊘ → 绿✓」的次序里判定，且忽略清单截断时绿✓一律不画（部分答案不配宣称「无改动」）。21 处 locale（`src/client/locales.ts` zh/en 两段 + 19 个 `src/client/locales-*.ts`）新增 `gitStatusIgnored`（各文件紧挨 `gitStatusClean`），zh/en 的 `settingsExplorerGitBadgesDesc` 徽标清单补「已忽略灰⊘」。
  - **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.19**。
  - 🧪 测试：`tests/git.spec.ts` 新增 2 例（ls-files NUL 帧解析；临时真仓里 `status()` 带出折叠的 `node_modules/` 且变更行不受扰动）；`tests/file-tree-git-status.spec.tsx` 新增 4 例（忽略目录 ⊘、忽略目录下的每个文件经祖先链 ⊘、忽略文件精确命中且变更词汇不受扰、忽略清单截断时绿✓不画）；`tests/git-status-poll.spec.tsx` 新增 3 例（`isIgnored` 自身/子树/兄弟与 Windows 分隔符、无忽略数据时退化 false、忽略集合相等保持安静/变化才通知）。

### v0.28.18

- 🗂️ **「本轮文件」视图（SessionLens）的筛选 chip 新增「写入+编辑」合并项——一枚 chip 同时放行 write 与 edit 两类操作，既有单类筛选行为一字不变**：`OpFilter` 在 `'all'` 与单 kind 之间加 `'mutate'` 合并桶（放行 `write` + `edit`），chip 行顺序变为 全部｜写入+编辑｜写入｜编辑｜读取，合并 chip 的计数是 write 与 edit 两个计数之和（读取不计入）。改动文件：`src/client/changes/SessionLens.tsx`；21 处 locale（`src/client/locales.ts` zh/en 两段 + 19 个 `src/client/locales-*.ts`）新增 `changesFilterMutate`（译法 = 各文件自己的 `changesWrite` + `changesEdit`）；`tests/session-lens-tree.spec.tsx` 新增 1 例（点合并 chip 后 read 分支整体消失、write/edit 行仍在、chip 计数为两者之和，回「全部」恢复）。
  - **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.18**。
  - 🧪 测试：`tests/session-lens-tree.spec.tsx` 新增「合并写入+编辑筛选」1 例（沿用既有 `chip()` 辅助与筛选用例风格）。

### v0.28.17

- 🔁 **会话完成时，侧边栏打开的文件页自动异步重读，重读期间标签转圈——全程 WS 推送，零轮询**：`/sidebar/ws/session` 新增 `turn` 帧——会话日志落定一条 durable `assistant/message`（一条即回复的一个步骤；流式帧不进日志，`assistant/attempt` 是失败尝试不推）就安排一拍，400ms 合并（首拍定时为准），多步回复每步各一拍、最后一拍即"说完了"；订阅/重新订阅绝不推（重连不得伪造完成信号），`user/message` 与 `tool/*` 不推。三处一起收：
  - **宿主**（`src/session-push.ts`）：`SessionPushFrame` 增加 `{kind:'turn', sessionId}`；`SessionSocket.notifyTurn` 用独立的每会话定时器表（与 cwd 的 250ms 窗口分开，互不驱逐；unwatch/dispose/close 一并清理）。
  - **客户端**：新增 `src/client/turn-push.ts` 的 `subscribeSessionTurns`——每会话引用计数共享一条 `connectSessionPush` 连接（原生右栏 keepMounted 会让 N 个编辑器页签同活，per-tab 连接会翻倍；ops-stream「每会话一个 leader」的 WS 版，但零轮询），只分发本会话的 `turn` 帧、抛错订阅者被隔离不拖累其余。`src/client/session-push.ts` 的 kind 联合加 `'turn'`：旧宿主不发、旧客户端按既有 unknown-kind 过滤丢弃，双向兼容。
  - **编辑器**（`EditorHost.tsx`）：有真实文件的页签订阅本会话回合（与 `visible` 无关——后台驻留页签也要能在会话完成后跟上；连接每会话共享，多页签零额外成本）。收到帧先过 #855 同款护栏（`dirty` 草稿或 `edit` 模式绝不重载，ref 镜像读最新工具栏防重订阅抖动），通过后置临时 `refreshingTabs` 标记并走与手动刷新同一条加载路径重读；标记随 load 离开 `loading` 清除，路径/会话切换与卸载都不残留（对非活动会话走 `reduceFor` 定向写，不污染当前快照——原生页签 id 按会话重新计数，跨会话同号会撞）。**状态面**：`SidebarState.refreshingTabs` 为 transient 字段（对齐 `revealed`：sanitize 不持久化，重载即清）；底部工作台 `tabIconOf` 与原生栏 `NativeTabTitle` 照 unread 的 `useSyncExternalStore` 模式读同一字段，刷新期间把文件图标换成 14px 转圈圆环（槽位固定零位移，`prefers-reduced-motion` 降级为静态圆环，`role="img"` + 既有 `t('loading')`，不新增 locale key）。
  - **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.17**。
  - 🧪 测试：`tests/session-push.spec.ts` 新增 `turn frames` 一组 9 例（400ms 后推帧、burst 合并且首拍定时为准、可再触发、每 socket 各一拍、watch 过滤、订阅/重订阅不推、unwatch 中途取消、close/dispose 清理、cwd 与 turn 两套定时器互不驱逐；既有两处 assistant/message 断言同步补上 turn 帧）；新增 `tests/turn-push.spec.ts` 6 例（N 订阅者一条连接、最后一个退订关闭、disposer 幂等、退订后重开新连接、按会话隔离、只分发本会话 turn 帧、抛错订阅者被隔离）；新增 `tests/editor-turn-refresh.spec.tsx` 8 例（一帧恰一次重读且无时钟轮询、parked 页签也刷新、dirty/edit 不重载且不打标记、重载期间标记在 store 结束后清除、中途关页签不残留标记、目录页与无 path 页从不订阅、卸载退订重挂重订）；`tests/state.spec.ts` 新增 `refreshingTabs` 一组 3 例（引用不变式、isTabRefreshing、sanitize 不持久化且旧布局照常加载）。

### v0.28.3

- 💬 **原生右栏的侧边对话页签真正多开：每次打开都铸造独立新页签，重开已打开线程聚焦既有页签而不是再切一遍**（9521db7 把「每次打开都新建线程」做进了底部工作台，原生栏却纹丝不动——根因是原生 tab 类型注册处漏传宿主 `SidebarRightTabDefinition.multiple` 契约（「有 `multiple` 则每次按 kind 打开都铸造独立内容；缺省则每 pane 每 kind 一页」），宿主于是把 sidechat 当单页类型：每次打开只是对同一页重发导航参数（切线程），页签永远只有一个）。三处一起收：
  - **注册面**：`registerDescriptor` 按 `descriptor.createTab !== undefined` 传 `multiple`——sidechat 每开一次拿一个独立页面地址；files/changes/tasks/subagent/settings 等无 `createTab` 的类型保持单页，由宿主继续负责「重开即聚焦 + 参数重投递」（subagent 跳转等靠它）；`terminal-bottom` 虽有 `createTab` 但 `bottomOnly` 从不注册原生类型。
  - **去重搬进插件**：`multiple` 之后宿主对 sidechat 不再有「每 pane 一页」的兜底去重，「重开已打开线程 → 聚焦既有页签」由插件侧接手——`service.openTab` 原生分支在 `descriptor.createTab` **mint 之后**从 mint 出的 tab 求 `dedupeKey`（先 mint、后判定：parked 线程 id 已被本次打开消费，不会泄漏到下一次无关打开），把匹配器经 `SidebarSurface.openTab` 交给 surface；surface 在自己持有的原生记录里扫「同 seat 会话 + 同 kind + `dedupeKey` 匹配」（`NativeTabRecords` 相应增加 `findBy(sessionId, predicate)` 枚举能力，`Pending` 条目带上 `dedupeKey`），命中走 `activate`（`ISidebarRight.focus`）而不再调 `controller.openTab`；为后台会话排队的打开在重放时重跑同一判定，两个排队的打开不会都铸造。未绑定（`meta.autoCreate`）的全新 tab 键为 `undefined`、永不去重，与底部工作台 `applyDedupe` 同一语义。生命周期保持原生面「每次打开只报一次 `onOpen`」的既有契约——去重聚焦也报 mint 出的 tab，不切 `onActivate`；外部插件指南同步订正。
  - **版本**：`SIDEBAR_SERVICE_VERSION` 与 package.json / dsh.plugin.json 一起升到 **0.28.3**。
  - 🧪 测试：`tests/native-registration.spec.ts` 新增 `multiple` 契约一组（sidechat 形状的 `createTab` 类型注册带 `multiple: true`；editor/git/files/subagent/settings 逐个断言该字段**缺席**——宿主的铸页判定是严格 `=== true`）；新增 `tests/sidechat-native-dedupe.spec.ts` 5 例（真实 service → `createNativeSurface` → controller mock 全链路：重开已打开线程 → `focus('tab-1')` 恰一次且 `openTab` 零调用、parked 种子被本次消费、`onOpen` 恰一次带 mint tab；聚焦后的普通打开 mint `autoCreate` 新页签且不带去重键——证明 parked 种子没有泄漏；重开未打开的 parked 线程 → 带 `dedupeKey` 匹配器照常新开；为后台会话排队的打开在 `flushPending` 重放时命中中途出现的记录 → 聚焦一次、二次 flush 不再聚焦；`single` 类型（subagent）不带匹配器、参数照常重投递）。判别性：注册处退掉 `multiple` → 注册断言红；surface 不扫记录（或 service 不传匹配器）→ 聚焦用例红、`openTab` 被重复调用；把 `createTab` 挪到去重判定之后（或命中即跳过）→ 泄漏用例红。

### v0.27.0

- 🔌 **编辑器保存变成插件可见的事件：保存成功后，别的插件可以注入回调参与这个时机，也可以只是订阅到这次保存**（v0.27.0+，feature `'fileSaveEvents'`；面向消费方的完整说明——字段表、最小示例与边界——见 [docs/file-save-events.md](docs/file-save-events.md)；另增「本插件未安装 / 版本过旧时会怎样」一节：client 未装 → 消费插件停等、服务出现自动激活，旧版 → 先探 `features` 再订阅，host 面 → 无人 emit、零错误——按 vendored cordis 与宿主 client runtime 代码逐条查证）。两个暴露面，同一事实来源（写入成功）：
  - **client（`ctx.betterSidebar`，浏览器侧）**：新增 `onFileSaved(listener)`——返回 disposer；投递按快照走（派发途中新注册的 listener 从下一个事件开始收）；单个 listener 抛错被 `console.error` 吞掉，不影响保存本身、其余 listener 与发射方。事件类型 `SidebarFileSavedEvent`：`path`（保存时路径原样，不归一化不拼 cwd）/ `sessionId` / `bytes`（保存内容的 UTF-8 字节数；落盘字节可能因宿主的编码 / 行尾还原而不同）/ `savedAt`（写入确认时刻）/ `source: 'editor'`（内置文本编辑器；字段为复用同一发射器的 viewer 预留）。发射点在编辑器 `save()` 的 `fsWrite` 成功分支——fs-conflict 拒绝与普通失败都不发射；模块级导出 `emitFileSaved` 是发射方入口，内置编辑器与想参与进来的 viewer 调同一个函数。
  - **host（Node 侧）**：`/sidebar/write` 路由在 `writeWorkspaceText` 成功、响应写回**之后**广播 cordis 字符串事件 `better-sidebar/file-saved`，payload `{ sessionId, cwd, path, size?, mtimeMs?, at }`——`cwd` 是该路由自己解析出的 activeWorktreeRoot（可能是 linked worktree），`size` / `mtimeMs` 取自写入结果（`writeWorkspaceText` 的收尾 stat 现在把 `size` 一并带回；stat 失败时两者缺省），`at = Date.now()`。任意 host 插件 `ctx.on('better-sidebar/file-saved', …)` 即订阅（cordis 事件总线跨插件上下文可达）；路由对派发包了 try/catch——cordis `emit` 同步派发且把 listener 异常传回调用方，坏 listener 不得把已完成的保存变成错误响应。`context-types.ts` 相应补了字符串事件的 `emit` 重载（与既有 `on` 的字符串重载同一先例）。
  - **版本与类型面**：`SIDEBAR_FEATURES` 追加 `'fileSaveEvents'`（features 只增不减）；`SIDEBAR_SERVICE_VERSION` 与 package.json 一起升到 **0.27.0**。`SidebarFileSavedEvent` 进入包根的类型 re-export；`tests/consumer-types.ts` 与 `scripts/check-consumer-types.sh` 的消费面夹具同步演练新方法与新类型。
  - 🧪 测试：`tests/service.spec.ts` 新增 `file save events` 一组 5 例（注册/退订与事件对象原样投递、快照投递——投递中新注册的 listener 只从下一个事件收、抛错 listener 被记录且不挡其余 listener、多个 service 实例共享同一监听集、feature 在列）；`tests/text-editor-conflict.spec.tsx` 新增 3 例（保存成功后事件字段正确——多字节内容验证 `bytes` 是 UTF-8 字节数 7 而非字符数 3；fs-conflict 拒绝不发射；普通失败也不发射）；`tests/fs-write-route.spec.ts` 新增 `file-saved broadcast` 一组 3 例（成功保存恰好广播一次且 payload 字段齐全——含实测 `size` 与解析后的 `cwd`；fs-conflict 拒绝零广播；listener 在派发中抛错仍回 `ok: true` 且字节落盘）。判别性：去掉 TextEditor 成功分支的 `emitFileSaved` → 编辑器发射用例当场红；把发射挪进失败分支 → 两条「不发射」红；去掉路由的 `ctx.emit` 块 → 广播用例红；把广播挪到写入判定之前（或失败也广播）→ 「拒绝不广播」红；去掉 emit 的快照拷贝或 `safeCall` 包裹 → service 对应用例红。

### v0.26.0

- ⚡ **git 状态轮询不再拖慢界面**（[#212](https://github.com/omdsh-dev/DSH-better-sidebar/issues/212) 后续；设计与实测见 [docs/plans/2026-10-13-git-poll-ladder-and-idle-notify.md](docs/plans/2026-10-13-git-poll-ladder-and-idle-notify.md)）：一次抓取是 `git status --untracked-files=all` 加两条全仓库 `--numstat`（4 个进程），在**未忽略的大目录**（嵌套 `node_modules`、pnpm store，就是「根锚定 `/node_modules` 盖不住子目录」那种仓库）上实测 **59,631 条 / 9.24 MB / 0.131 s**，而截断上限是在整份输出产出并解析成五万多个对象**之后**才生效的。三处一起收：
  - **编辑器 gutter 不再持有轮询**——它此前把**功能开关**当成了页签可见性传进共享 store，而那个参数正是启动定时器的开关；加上原生页签 `keepMounted`（切走不卸载），**只要打开过任何一个文件，整页生命周期就每 2.5 s 跑一次那个扫描**，哪怕你正在打字。现在它只读共享答案、只在**换文件或保存**时各重读一次；页签不可见时连订阅都不建立。
  - **节奏降到 30 s 起，并按实测自动退档**——往返超 750 ms / 2 s / 5 s 依次退到 60 s / 180 s / **停止自动轮询**（快响应自动回落；暂存、提交、丢弃、保存、手动刷新这类事件驱动的刷新永远即时，也是恢复通道）。文件列表与染色条目的语义零变化，只是后台不再常驻 git 进程。
  - **空闲轮询不再触发重渲染**——store 的 `notify()` 原先每 tick 无条件自增 `version`，而它就是 `useSyncExternalStore` 的 snapshot，于是**每个消费者每 2.5 s 整体重渲染一次**（文件树那一列逐行重算 git 状态也在其中），即便数据一字未变；现在只有真的变了才通知。
  - **linked-checkout 清单的计数改单命令**——变动页的 worktree 选择器每 30 s 为**每个** checkout 跑一次完整 `status()` 只为读条目数，现改为一条轻量 `status --untracked-files=normal`。**一处刻意的语义变化**：未跟踪**目录**计 1（此前展开计入每个文件，而且数字还被 2000 上限悄悄截断）。文件树与变动页的逐文件行不受影响。
  - 🧪 测试：新增 `tests/git-status-poll.spec.tsx`（7 例：非轮询消费者不得启动定时器、非轮询先到不阻塞后来的轮询者而轮询者离开即停表、空闲同结果不通知、30 s 基线、慢往返退档与快响应回落、极慢往返停止自动轮询且事件刷新可恢复、不可见不订阅）；`tests/editor-git-gutter.spec.tsx` +3（在屏编辑器推进 120 s 仍只读一次、不可见完全不订阅、换文件与保存各只重读一次而纯重渲染不重读）；`tests/git-worktree.spec.ts` +1（未跟踪目录计 1，完整 `status()` 仍展开）。判别性：分别回退空闲守卫、`poll` 归属与 gutter 的 `poll: false`，对应用例当场红（已逐条实测）。同批还把 `.delta/` 加进 `vitest.config.ts` 的 `exclude` 与 `eslint.config.js` 的 `ignores`——那是 DSH worktree 通道留下的陈旧检出，`.git/info/exclude` 忽略它，但这两个工具只读各自的配置，不排除时本地 `pnpm test` 会报 6 文件 / 7 用例**假红**、`pnpm lint` 报 1115 errors（`eslint` 的「点开头目录默认也不进」那句注释同时订正）。

- ⚡ **文件树两处性能放大收敛：折叠链预加载 + 宿主逐子目录探测**（逐条核查结论与「按用户决定不做」的清单见 [docs/plans/2026-10-13-file-tree-perf-fold-preload-and-probe-budget.md](docs/plans/2026-10-13-file-tree-perf-fold-preload-and-probe-budget.md)）：① **折叠链的预加载与渲染现在共用同一个 32 链上限**——`compactLoadTargets` 此前扫描**所有已加载层**，而渲染侧 `compactChain` 在 `MAX_COMPACT_DEPTH` 就停手，于是渲染收在 32 节、预加载仍继续请求第 33、34… 节（每节一次串行 `fs.trees` POST 加一次全树 render，标签却不会再变长）；现改为从渲染根（`cwd` + 展开集）沿**同一条** `compactChain` 下行，上限自然继承。顺带订正了「安全上限，健康缓存下永不触及」这处不准确注释：合法的深单子目录链（`src/main/java/com/...` 这类）真会触及，循环守卫是 `compactChain` 的 `visited` 而不是这个常量。② **`fs.trees` 整批共享一个探测预算**——新增 `PROBE_BUDGET` / `ProbeGate` / `createProbeGate`，`listDirectory` 增加可选 `gate` 参数（只在真实文件系统探测外层取槽，**缓存命中的层一次都不花**），路由每请求建一个 gate 并传给它的所有层：此前一个批次最多 64 条路径 × 每层 32 路探测可**同开约 2048 个 `opendir`**，冷挂载一棵宽目录树就是一次 syscall 风暴。单层与 `fs.tree` 单路径行为逐字不变（gate 缺省即原并发）。**明确未做**：文件树**不引入虚拟化**（memo 边界 + 每层 1000 行上限 + `truncated` 提示已够，用户判断当前性能无问题）、**watch 上限不加用户提示也不加全局句柄**（无法 watch 的机器本就存在，VS Code 同样不提示）、不改 `DirRow` 的 chain identity。
  - 🧪 测试：新增 `tests/fs-tree-probe-gate.spec.ts`（gate 在飞上界、排队任务抛错后释放且保持 FIFO、`limit<1` 夹紧；`listDirectory` 每个目录探测恰花一个槽位、缓存命中零开销；三层共享一个 gate 合计 9 次）；`tests/file-tree-compact.spec.ts` 与 `tests/file-tree-compact-fold.spec.tsx` 新增「到渲染上限即停」（把实现回退到旧扫描，两条当场红：预加载会一路问到链尾）；`tests/smoke.spec.ts` 新增路由级断言「一次 `fs.trees` 只建一个 gate」（`vi.mock` 包一层计数，其余导出保持真实）。

- 🐞 **文件树的「加载中」占位不再把子树永久卡死**：`loadLevels` 对非强制加载会先写一个空 `{}` 占位（渲染即 Loading 行），而应答被世代守卫**丢弃**时（刷新 tick / 排除列表变化 / 卸载都会 bump 世代）那个占位没人回收——之后任何加载都把「缓存里有条目」当成已加载（空占位也算命中，注释里写明是为了避免重复请求），于是这一层再也不会被重新请求，**子树停在 Loading 行直到下一次强制刷新或重挂**。现在占位的**所有权跟着请求走**（`pendingRef`：path → 写下它的世代）：应答被丢弃时只回收**本次调用仍持有、且仍是空占位**的层（已有列表或错误的一律不动——丢弃的应答不得清空屏上的行），并**补发一次**该批请求，让丢弃自愈而不是等下一个 tick。
  - 🧪 测试：`tests/editor-host.spec.tsx` 新增「a listing dropped by a refresh tick does not strand the level on Loading…」（首答延迟 300 ms、tick 在飞行中使其失效、tick 触发的强制重列人为挂死）；去掉本修复该用例当场红并打印现场。

- 🖥️ **底部工作台可以同时开多个终端 Tab（[#927](https://github.com/omdsh-dev/DSH-better-sidebar/issues/927)，PR [#926](https://github.com/omdsh-dev/DSH-better-sidebar/pull/926)）**：`terminal-bottom` 去掉 `single: true` 改为提供 `createTab`——每开一个 mint 一个 `terminal-bottom:<uuid>` 的 id，并在 `meta.terminalInstance` 里记下自己的实例；宿主侧的出现键与内容身份都带上它（`dsh-better-sidebar:terminal-bottom:<instance>[#run]`），于是两个 tab **各自一个 shell**、刷新后各回各的进程，关掉一个只结束它自己那条。**旧 tab（`meta` 里没有 `terminalInstance`）读出来仍是 `undefined`，身份与改造前逐字节相同**，恢复绑定不丢。**维护者收尾**：`nextTerminalMeta()` 必须把实例一起带过去——`patchTab` 是**整份替换 `meta`**，只回 `terminalRun` 会让「新建终端」之后的 tab 掉回旧命名空间，于是两个都换过进程的 tab 撞在同一个 `…terminal-bottom#1` 上、被宿主（按 `(sessionId, key)` 记忆一个 model）发成**同一个 shell**。设计文档 `docs/plans/2026-10-05-bottom-terminal-tab.md` 的「一个终端」限制随之标注放开。
  - 🧪 测试：`tests/terminal-tab.spec.tsx` +3（实例随「新建终端」保留、旧 tab 不长出实例；两个实例各自 `#1` 不撞、且都不等于旧的裸 `#1`；两个实例渲染出两个宿主终端与两条不同的 `(session,key,contentId)`），描述符关闭钩子补一条「带实例的 tab 只结束自己的终端」。判别性：把 `nextTerminalMeta` 退回只回 `terminalRun`，前两条当场红。

- 💬 **侧边对话补齐到接近原生：实时推送 + 排队可见 + per-thread 模型选择 + 底栏重构**（PR [#925](https://github.com/omdsh-dev/DSH-better-sidebar/pull/925)；设计、真机证据与「哪些做不到」的清单见 [docs/plans/2026-10-12-sidechat-native-surface.md](docs/plans/2026-10-12-sidechat-native-surface.md)）：
  - **实时推送**：新增 `/sidebar/ws/sidechat`（`src/sidechat-push.ts`，客户端 `src/client/use-sidechat-push.ts`）。宿主把 `session/event`（60 ms 去抖）与 `agent/assistant-stream`（250 ms 去抖）压成**纯失效帧** `{threadId}`——不带事件体、客户端收到才带 `afterSeq` 增量重拉，协议面最小、单一事实源、断线自愈；每 socket 最多观察 64 个线程，空闲时**零帧**，重连指数退避 1→15 s，轮询降级为 15 s 兜底。
  - **排队可见**：`sidechat.events` 增返 `pending`（`agent.inbox.nextStep/nextTurn` 投影，按 claim 顺序），队列在底栏可见；`sidechat.dequeue` 可按 id 撤一条、不带 id 清空整队。注入门控同时看 `boundaryDelivered` 与 `boundaryPending`——否则「首问还没被 claim 就连发第二条」会注入第二对 boundary + question。
  - **per-thread 模型选择**：宿主对 `origin:'subagent'` 会话**显式禁用**自带选择器（`modelDirectories.assertAvailable`），`sessionController.selectModel` 也被 subagent fence 挡住，所以插件自建两条路由——`sidechat.models`（直通 `sessionController.modelCatalog()`，缺服务即 `available:false`，此时 UI 只提供「继承主对话」）与 `sidechat.model`（`ctx.get('llm').resolveCallConfig` 归一化后**同时**落 `session.append('model/selection')` 与 `installModelSelection(agent.ctx, ref)`，否则控制器缓存的 per-agent selection 永不回读投影；resume 后按日志里的有效选择重装）。
  - **幽灵输入改为精确清扫**：冷恢复（`sidechat.prompt` → `agents.resume`）此前没有 create 路径那道 `inbox.clear()` 围栏。现在改为 `dropInheritedGhosts`——只折**继承前缀**得到幽灵 id 集合，再逐个 `agent.inbox.remove(id)`，精确且幂等，不会误杀「用户在线程里排队、宿主重启后尚未领取」的合法输入。同时确认幽灵的来源比原先记录的更宽：父会话 mid-turn 且工具有未返回调用时，种子被截断在 `turn/start` **之前**，而 inbox 的领取 splice 发生在 `turn/start` **之后**，所以父会话本轮开头已领取的输入在种子折叠里仍是 pending。
  - 🧪 测试：新增 `tests/sidechat-push.spec.ts`、`tests/use-sidechat-push.spec.ts`、`tests/sidechat-transcript.spec.ts`；`tests/sidechat-core.spec.ts` / `tests/sidechat-routes.spec.ts` / `tests/sidechat-view.spec.tsx` 大幅增补（含真实 `Session.create` + 真实 `SessionProjectionRegistry` 的种子验证）；挂载 lane 的 sidechat 宿主路由烟测同步。

- 🛡 **三处静默数据问题**（[#898](https://github.com/omdsh-dev/DSH-better-sidebar/issues/898) / [#899](https://github.com/omdsh-dev/DSH-better-sidebar/issues/899) / [#900](https://github.com/omdsh-dev/DSH-better-sidebar/issues/900)）：① 编辑器草稿守卫的记账键从**裸 tab id** 改成 **`会话::tab id`**——原生右栏每个会话的 id 都从 `tab1` 重新计数、底部工作台对同一路径在各会话复用 `editor:<path>`，两套身份原先挤在同一个键上，**另一个会话打开编辑器就会把本会话的草稿记录一并删掉**（刷新时静默丢失）；② 面包屑折叠行（`a/b/c` 压成一行）的重命名此前提交的是**链头**目录、与预填名不一致——不改字直接回车等于把父目录改名，现在落到链尾；③ 无 BOM 的 16 位小端数据（低幅采样表 / 未压缩音频数据段这类）不再被判成 UTF-16 文本打开、保存后整份改写（奇数长度还会丢尾字节）：新的文本闸门要求 ≥90% 的单元是合法文本单元。同批还带了 dev 新增代码的一轮去重（内部导出 `runGitRaw` / `bottomTerminalKey` / `formatModelRoute` / `dirtyCountForSession` 收敛，仓内调用点同批改完）。（贡献者 PR [#901](https://github.com/omdsh-dev/DSH-better-sidebar/pull/901) @UNscientific-9）
  - 🧪 测试：`tests/editor-unsaved-guard.spec.tsx`（跨会话草稿：第二个会话挂同一个原生 id，既不能清掉、也不能确认掉第一个会话的草稿）、`tests/file-tree-compact-fold.spec.tsx`（折叠行重命名断言落到链尾：`/tmp/a/b/c` → `renamed`）、`tests/text-encoding.spec.ts`（uint16LE 采样表 / WAV `data` 段 / 奇数长度判二进制，真 UTF-16LE/BE 仍是文本）。

- 🧷 **文件的重命名 / 删除现在作用于两个承载面的页签（[#915](https://github.com/omdsh-dev/DSH-better-sidebar/issues/915)）**：改名 / 删除后的页签调解此前**只遍历插件自己的底部工作台**（`pathTabsOf` 走 `state.bottomSplits`），而当前架构下文件**默认开在 DSH 原生右侧栏**——原生承载面一挂上，`service.openTab` 就直接走 native、**从不写 store**，那些页签因此从不参与调解。后果是数据面的：把开在右侧栏的文件改名，页签仍绑着旧路径，**下一次保存用 `mkdir -p` 把改名掉的文件重建出来**（磁盘上新旧两份、新名字那份是旧内容，界面还报「已保存」）；删掉文件，页签仍在、保存把它复活，而且**连「有未保存改动，确定关吗」都不弹**。现在两个页签空间一起遍历：原生一侧由 `src/client/native/tab-adapter.tsx` 的 `NativeTabRecords.pathTabs()` 按路径枚举（原生 id **每会话各自计数**、多会话同号并存，所以每条都带上**自己的 seat 会话**与内容会话的 `cwd`），经 `SidebarSurface.pathTabs?()` 由承载面交回 service——与 `tabTypeOf?` 同一条缝，插件不再另持一份承载面句柄。策略同时补齐三处：**目录改名按子树搬移**（此前只做精确匹配，改了目录名之后 `dir/a.ts` 整条漏掉，而删除那条早就是子树口径，两条现在统一走 `isWithinWorkspace` + `relativeTo`）、**改名不再重载文档**（`path` 变化原本会触发编辑器重载，而改名并没有改字节——重载等于白丢只活在编辑器实例里的草稿；现在这次移动经 `markRetargetedPath` / `consumeRetargetedPath` 交给编辑器**认领**，文档与草稿都留着、下一次保存直接落到新名字，没有这个标记的 `path` 变化（真实切换文件）照旧加载；认领检查排在清空工具栏状态**之前**，否则会把「有未保存改动」的标记以及关闭前的确认一起清掉）、**删除照旧先走草稿确认**，拒绝即保留，关闭时带上该页签自己的会话。另有一处 **导航门控**：原生承载面每次渲染都会**重投同一次导航**，原来无条件按地址改 `path`，于是插件侧的改址会被下一次渲染当渲染垃圾丢掉——现在 `path` 与 `meta` 同闸门，**只被「尚未采纳的导航修订」覆盖**，真实导航（新修订）仍按地址改回。**聊天链接打开的页签也覆盖**：走地址的页签在工作区内是**相对拼写**（`src/a.ts`），而文件树给的是**绝对路径**，按原样比较会被整条判成「无关」——比较统一在按会话 `cwd` **解析后的绝对拼写**上进行，写回记录时写的是调用方给的新名（绝对拼写，即文件树那一侧的拼写），而改名标记里另存该页签自己的旧拼写、由它自己认领（`movedPath` 的相等判断交给 `relativeTo` 的 `.`，原先的字符串相等在 `E:/a` 与 `E:\a` 混拼时会漏出一个 `新名/.`）。**改名后的关闭确认按内容会话记账**：草稿注册表的键是 `sessionId::tabId`，而原生页签的座位会话与内容会话可达地不同（编辑器由文件地址解析出的 scope 驱动），所以调解把**内容会话**（`scopeSessionId`）而不是座位 id 传给 `confirmDiscardDraft`——传座位时只要两者不同就会查不到草稿、静默放行、把未保存改动丢掉（这正是 #901 修的那一类）。净效果：改动的 5 个源文件是 `src/client/tree-mutations.ts`（新增 `pathTabKey` / `consumeRetargetedPath` / `clearRetargetedPath`）、`src/client/EditorHost.tsx`（认领这次移动）、`src/client/native/tab-adapter.tsx`（`pathTabs()` 枚举 + 导航门控）、`src/client/service.ts`（`NativePathTab` / `SidebarSurface.pathTabs?()`，以及**只在内部使用的 `BetterSidebarService.nativePathTabs()`**——原生枚举**没有**当成消费 API 宣传：它带 `@internal`，而 `SidebarSurface` 的成员本就不在接入指南的公开方法表里）、`src/client/native/surface.ts`（把枚举转交给 service）。（贡献者 PR [#912](https://github.com/omdsh-dev/DSH-better-sidebar/pull/912) @UNscientific-9）
  - 🧪 测试：`tests/editor-unsaved-guard.spec.tsx` 新增 `tree rename/delete reconciliation` 一组 7 例（真实 service + 真实原生承载面 + 记录仪控制器：文件改名改址 / **聊天链接的相对拼写**也改址 / **两个 seat 同号 id 的改名标记互不干扰** / **改名不重读文件且草稿仍在**（断言 `fsRead` 调用数不变 + 脏标记仍在）/ **目录改名按子树改道两个空间** / 删除文件时脏页签**先问** / 目录删除连子树一起关）；`tests/native-surface.spec.ts` 新增 `native records: path enumeration and the navigation gate` 一组 2 例（枚举只含带路径的记录并跨会话 / **插件侧改址扛得住同一导航修订的重投**，新修订仍按地址改回）。（不再包含已废弃的 `tests/tree-mutations.spec.ts`——那是被取代的 PR #917 的新增面，#912 把用例并进了上面两个既有文件。）

- 🔁 **引用行号的四处收尾（[#826](https://github.com/omdsh-dev/DSH-better-sidebar/issues/826) 后续）**：上一批把行号接进了编辑器，真机手测与代码审计在这条路上又抓到四类问题，一并收掉。
  - **跳转后回不到预览**：`line` 的「已消费」记忆原本在 **viewer 组件实例**里，而 `EditorHost` 每次 reload 都用 loading 行把 viewer 整个重建——重建出的实例 `mode` 回到 `preview`、记忆为空，于是同一条行号再次强制切编辑；**而「预览」按钮本身就会 reload**（#167 part B 的编辑→预览重载），所以读者点下去必然被切回去，页头刷新 / #855 自动刷新 / 预览态保存后的刷新同理。记忆改由**宿主**持有（它比 viewer 活得久）：viewer 落地后回调 `onLineConsumed()`，`EditorHost` 记住已消费的 `${path}#${line}` 并停止再下发（换文件清空、换行号自然重置）。公开面纯增量：`FileViewerProps.onLineConsumed?: () => void`。
  - **插件自绘的预览里点 `#L131` 根本不跳行**：`MarkdownDelegate.openFile(path, { line })` 收到的行号只被当成「这是行号不是标题锚点」的判据，随后在 `use-markdown-surface` → `openSidebarFile` → `openTab` 三跳里被丢掉（种子没有 `line` 字段、原生分支的 `surface.openResource` 也没传，而末跳 `src/client/native/surface.ts` 本来就支持）。现在补齐三跳，并新增 `lineOfHostFragment` 兜住只有 destination 的调用方（区间取起始行）；四处插件自绘 markdown（编辑器预览 / 侧边对话转录 / 文件变动阅读窗 / 任务窗口）从此与聊天正文行为一致：**跳到那一行 + 离开预览**。
  - **换文件会继承上一个文件的行号**：`updateTab` 的补丁只有 title/path/meta，合并模式在页头换文件、以及文件树里重命名打开的文件，都把上一个文件的行号留在记录里——新文件跳到旧行号，markdown 还被拉进编辑态（与 reload 那条同症状，触发点不同）。规则统一成「**改 path 就是一次新的打开**」，两个记录层（`patchTab` 与原生 `records.update`）都清掉瞬态行号；只改 title / meta 的补丁不动它。
  - **落地没有光标，还会被预览的阅读位置覆盖**：落地只 `dispatch({ selection })`，而 CodeMirror **只在获焦的编辑器里画光标**、零长度选择本身什么都不画——文件短时一页装得下又没有光标，读者无从判断落在哪。且「进入编辑态按预览滚动位置恢复」那条副作用**声明在落地之后**，同一次提交里会把选择与滚动重新写回读者刚才预览的位置：先在预览里滚动、再点带行号的引用，跳转被静默抹掉。现在行号引用这条路上 `view.focus()`（普通打开不动读者焦点，他可能正从聊天输入框点链接），并在落地前清空 `previewSyncRef`。
  - 🧪 测试：新增 `tests/editor-line-nav-mode.spec.tsx`（4 例，**真 `TextEditor` 过真 `EditorHost`**：落地后能切回预览 / 页头刷新不回弹 / 同文件新行号仍落地 / 换文件不继承行号），`tests/text-editor-line-jump.spec.tsx` +6（落地获焦 / 普通打开不抢焦点 / markdown 翻转后仍获焦 / 消费契约两例 / 预览位置覆盖），`tests/markdown-surface.spec.tsx` +2（真实宿主 `MarkdownText` 下点 `#L42` 与 `#L20-L25` 进记录、标题锚点仍只走 parked 片段），`tests/native-tab-line.spec.ts` +2（换 path 清行号 / 只改 title 保留），`tests/markdown-navigation.spec.ts` +1（`lineOfHostFragment`），`tests/file-open-claim.spec.ts` +1（种子透传与「不传就不带这个键」）。判别性：去掉 `previewSyncRef` 清空 → 预览覆盖用例红（期望第 3 行的 offset 8、实得按比例算出的 14）；去掉两个记录层的清行号 → 对应两条红。（回归报告 [#914](https://github.com/omdsh-dev/DSH-better-sidebar/issues/914)；贡献者 PR [#916](https://github.com/omdsh-dev/DSH-better-sidebar/pull/916) @yanzhaohui1999）

- 💾 **带基线保存时目标已不存在判冲突（[#911](https://github.com/omdsh-dev/DSH-better-sidebar/pull/911)）**：文件读进来之后被删掉或改名走，此前会当成「没有基线可比」直接写回，`mkdir -p` 于是把用户刚删掉的文件（连同父目录）**无提示重建出来**，界面还报「已保存」。数字基线只可能来自一次成功的读取，所以「读不到」是冲突而不是新建意图——现在同样回 409 `fs-conflict`，文案分成「已不存在」与「已在磁盘上被改过」两种；新建走 `fs.createFile`、上传走上传路径，都不受影响。
  - 🧪 测试：`tests/fs-write-route.spec.ts` +2（删文件后保存 → 409 且文件不复活、无临时残留；父目录被删 → 409 且目录不重建）。

- 🧭 **改动块内以 `---` / `+++` 开头的正文不再被当成文件头（[#910](https://github.com/omdsh-dev/DSH-better-sidebar/pull/910)）**：删掉一行以 `-- ` 开头的源码（SQL / Lua / Haskell 注释、文档里的命令行参数行）在 git diff 里就是 `--- …`，与文件头分隔行**逐字节同形**——解析器据此把该文件**从这一行往后的改动整段丢掉**，而且不报错。现在两条头部分支只在**尚未进入 hunk** 时生效，并补了「真文件头跟在 hunk 之后仍能解析」的反证用例。
  - 🧪 测试：`tests/diff-rows.spec.ts` 3 例（删除的 `-- foo` 留在 hunk 内、新增的 `++ i;` 不改文件名、真文件头仍能开场）。

- 📜 **超大文件的预览改成 VS Code 那种追加式滚动**：第一版做的是「上一页/下一页」的显式翻页（新页替换当前页），现在改为**滚到底自动取下一页并拼接**——读者读过的内容不会被抽走，行号跨页连续，「加载全部」就是一路追加到 EOF（必须串行：每一页的 `offset` 就是上一页响应的 `nextOffset`）。超限提示条最右侧新增「加载全部」按钮，加载中显示已读字节进度，到 EOF 后自动置灰。

  配套的**行数上限**（`MAX_PREVIEW_ROWS = 50_000`）是这里唯一 VS Code 不需要、而本插件必须有的东西：它的 `TextModel` 与视图都做了虚拟化，所以模型里塞进一个 GB、DOM 仍然很小；本插件渲染的是真实元素。到顶后停止追加并明确提示改用下载——看得见的天花板胜过卡死的标签页，且这个数远高于任何人在侧栏里真会读的日志（6 MB 参考日志约 3.5 万条记录）。上限由读取 hook 持有而不是视图按**已渲染**行数判断：`loadAll` 在 `await` 循环里推进时 React 尚未重渲染，读渲染态的数字会滞后好几页把上限冲过去（新 spec 直接抓到：worker 十秒内 OOM）。


> 📦 **上传、下载、HTML 预览与打包全部改为流式传输，不再有大小限制。** 三个部署限额键 `readLimit` / `mediaLimit` / `uploadLimit` 随之删除（旧 profile 里残留的值会被当作未知键静默忽略，无需迁移）；`listLimit` 保留。

- ⚡ **下载不再有 20 MB 上限，宿主内存不再随文件增长**：`/sidebar/file` 与 `/sidebar/html` 从「整份 `readFile` → `res.end(buffer)`」改为 `createReadStream` + `pipeline`。关键在**写响应头的时机**——先等流的 `open` 事件再 `writeHead`，所以文件读不到（ENOENT/EACCES/目录）仍然回插件的 JSON 错误信封，而不是一个 200 加空体；提交之后再失败（文件被换掉、客户端断开）就 `destroy()` 掉连接，并给 `writeJson` 加了 `headersSent` 早退守卫，避免路由的 catch 块在已提交的响应上抛 `ERR_HTTP_HEADERS_SENT` 把「下载被截断」升级成「请求崩溃」。判别性用例见 `tests/file-stream-route.spec.ts`（21 MiB 真 `node:http` 下发、中途断开存活、不可读路径仍是 4xx 信封）。

- ⚡ **上传的两道 128 MB 闸门删除**：上传本就已经端到端流式（`for await (chunk of req)` → 临时文件 → 原子 rename），挡路的只是客户端的 `MAX_UPLOAD_BYTES` 预检与宿主的逐块 `limit` 检查，两者一并去掉；流式核心、失败清理、不留残file的保证一字未改。

- ⚡ **打包改由系统命令完成，不再自己写 ZIP**：删除手写的 300 行 ZIP writer（`src/zip.ts`，连同 `ZIP_MAX_BYTES` / `ZIP_MAX_ENTRIES` 两道上限），改为探测并调用系统的 `zip`（恒带 `-y`，否则会**跟随**符号链接、一个 `a -> .` 的自指环会一直递归）或 `tar`（Windows 10 1803+ 自带 `bsdtar` 而没有 `zip`）。压缩包的 stdout 直接写进 OS 临时目录，**从不整包进内存**，下载时流式下发、流结束后删除。`archive.status` 的 `done/total` 逐条目进度随之消失（子进程不报），状态收缩为 `{ state, bytes }`；工具都不存在时 `archive.build` 立刻回新的 wire 错误码 **`unavailable`**，界面显示一句可操作的提示。客户端的下载也从 `fetch → blob` 改回普通 `<a download>` 直链——Blob 会把整包放进标签页内存，正好抵消宿主侧的改造。

- ⚡ **编辑器保存拆掉 1 MiB 的墙**：`fs.write` 原走 JSON，而 `/sidebar/api` 的请求体上限是 1 MiB，所以「能打开的文件存不回去」。保存改为 `POST /sidebar/write` 的 raw 路由（**文档即请求体**），编码与行尾还原逻辑（#523 / #871 的两条保证）原样保留并由 `tests/fs-write-route.spec.ts` 继续钉住，另加一条「远超旧上限的一次保存」。

- 🧾 **超大文件从「截断成只读」改为「只读分页预览」**：`fs.read` 从「全读或截断」变成三态（`text` / `binary` / **`too-large`**）。超过编辑上限（5 MiB）的文本文件不再回半份文档，而是只带 4 KiB 嗅探头的 `too-large`，客户端据此渲染**分页只读预览**（等宽行列表，日志查看器形态）并提供下载出口；超过该大小的**二进制**走原来的 media 路径，行为完全不变。`FileViewerProps.truncated` 与 `truncation` 文案键一并删除——「拿到半份文档但看起来能编辑」这个状态本身就是 #732 的成因。新 `fs.readPage` 按字节窗口分页，窗口回退到最后一个换行，所以一页是整数行；超长单行原样返回而不是空页（否则「下一页」会停在一个永不前进的偏移上）。

- 🔧 **`.jsonl` 预览不再谎报「文件过大」**：预览态的 JSONL（小于编辑上限）走的是同一套分页记录视图，但顶部那段「文件过大，仅提供分页预览」对它是一句谎话——**阈值决定提示，不是组件决定**。`LargeFileView` 现在自己按 `MAX_EDITABLE_BYTES` 判断，一个 2 KB 的记录文件不再顶着超限提示条。

- 🆕 **`.jsonl` / `.ndjson` 有原生支持了**：此前它们既没有语法高亮（`lang.ts` 无映射 → 纯白文本），也不能简单地映射到 `json()`——`@lezer/json` 的文法只接受一个顶层值，实测 400 条记录的文件会解析出 **402 个错误节点**。现在有一个手写的逐行 JSON 词法分析器（一行一次、不携带跨行状态、未闭合字符串直接标错），新增第 4 个内置 viewer `jsonl`：**预览**是每条记录一张可折叠卡片（默认折叠成一行摘要，点开用宿主的 `JsonTree`），**编辑**是原样可保存的 CodeMirror，由预览/编辑开关切换。行引用（`a.jsonl#L131`）仍会先切到编辑档再落行。

- 🎨 **修掉「错误标记看不见」**：`tags.invalid` 在深浅两种配色下都是 `#ffffff` —— 在浅色主题里就是白底白字。它是 JSON/JSONL 语法错误落到的 token，读者本该能看出哪段没解析；现改为红色波浪下划线。

- 🔧 **`stat` 失败从 500 变 400**：两条字节路由原先让 `stat` 的原始 rejection 逃成「internal」500，读起来像插件故障；不可读的用户路径是 400。

- 🔧 **分页读取的编码一致性（一处只有真机才会发现的回归）**：第一版锁死了第一页嗅探到的编码，于是「长 ASCII 前缀 + GBK 正文」的文件第一页判成 UTF-8 后，后半段 GBK 字节被按 UTF-8 解成乱码——而一次性全读是能正确解出来的。现在**只锁宽字符编码**（UTF-16/UTF-32 是文件属性，一页恰好没有 NUL 不能重新裁决），字节序编码逐页各自嗅探（纯 ASCII 页在两种编码下解出来是同一个字符串）。这在分页按行对齐的前提下是安全的：`0x0A` 既不能是 UTF-8 的续字节，也不能是 GBK 的尾字节。双向用例见 `tests/fs-read-page.spec.ts`。

- 🧪 新守护：`tests/file-stream-route.spec.ts`、`tests/fs-read-page.spec.ts`、`tests/jsonl.spec.ts`、`tests/jsonl-language.spec.ts`、`tests/archive-tools.spec.ts`、`tests/archive.spec.ts`、`tests/editor-large-file.spec.tsx`（超限只读预览 + 可编辑反证）。`tests/zip.spec.ts` 随 writer 一起重写为 `tests/archive.spec.ts`；唯一一条真二进制用例自探测、缺席即跳过（CI 上没有 `zip` 的 Windows runner 不会红）。

- 📖 设计过程、与 VS Code Web 的对照（含「VS Code 并不分页，它的模型是阈值 + 确认 + 关闭 tokenization」这一条纠错）以及实施偏差记录见 [docs/plans/2026-10-11-streaming-transfer-jsonl-preview.md](docs/plans/2026-10-11-streaming-transfer-jsonl-preview.md)。

- 🃏 **任务卡小条只说原生状态**：运行中小条不再是「● 运行中 正在读取文件」这样把状态念两遍，而是**活动行取代状态词**——`正在分析请求` / `正在读取文件 · main.ts` / `正在准备读取文件` / `正在运行命令 · npm run build` 等措辞全部来自宿主 `chat` 命名空间，与主对话逐字一致；已结算小条同理（只留 `已读取文件、执行了命令`，不重复「已完成」）。**`空闲` 与 `出错` 保留状态词**（「待命」「失败」不被任何活动措辞蕴含），**完全没有活动数据时回退状态词**，小条永不空着。状态点、执行扫光与折叠 chevron 不变，小条仍是 22px——画布几何与卡片高度预算零改动。
- 🧩 **主代理卡片接上自己的实时数据**：`subagents.live` 路由一直把拓扑根的 fold 结果放在 `live[rootSessionId]`，而模型从未把它挂到根节点上——于是**主代理卡片的状态文本恒为 thinking 兜底**（「正在分析请求」），与主会话在做什么无关。现在根卡显示真实状态，树模式根行的实时行也从恒定的「思考中…」变成真实活动。
- 🔎 **节点详情浮窗的活动行移到标题下方**：那行原来在键值格里（`最近活动 ｜ 值`），右对齐的值列在 280px 里被省略，标签又占掉三分之一宽；现在它是标题下的一行 10px 小字（宿主措辞），实时文本尾行紧接其下并夹到两行。**没有活动数据就不渲染这一块**——此前每个节点浮窗都会显示「最近活动：正在分析请求」，已结算节点也不例外。词条 `tasksNodeActivity` 随这一行从 20 份词典删除。
- 🗂 **聚合卡改为「按组展开」**：点一个聚合卡只展开**该组**（`fold:<parentId>` / `fold:<parentId>:idle`），兄弟组、页级折叠与手工折叠都不受影响——此前一次点击会清空手工折叠集并关掉全局规则，等于**点一个全开**。控制条按钮仍是页级展开/折叠，且**收起时清掉按组展开**（全局收起必须真的收起）；树里的聚合行同一语义，行内副文案固定为「展开」（该行只在折叠态存在）。
- 🔢 **聚合卡不再两处写计数**：待命组的徽标此前印的是**字面量字母 N**（`tasksFoldIdleGroup` 在 20 份词典里都是 `'N waiting' / 'N 个待命'`，没有 `{count}` 插值）——现在插值出真实计数，小条只保留`出错 N` 尾注与展开箭头；完整 tally 仍是卡片的 `aria-label` 与 tooltip。
- 🎨 **树模式实时行的图标按活动类别取**：`tool-icons.tsx`（工具名映射，只有一处写死的调用）换成 `activity-icons.tsx` 的 `activityGlyph(kind)`——读文件 / 搜索 / 编辑 / 命令 / 网页 / 子代理 / 计划 / 提问 / 通用工具各用自己的宿主图标，尚未派发时是思考图标；`Record<ProcessActivity, …>` 让上游新增类别编译失败而不是静默兜底。
- 🧪 测试：`tests/tasks-page.spec.tsx` 新增一个 `FakeChatLocale`（挂宿主 `chat` 命名空间，否则只能断言到 fallback 的 detail）并补 5 条（原生状态取代状态词、无数据回退、根卡真实状态、浮窗活动块位置与「无数据不渲染」、一次只开一组＋全局收起折回、徽标真实计数）；`tests/tasks-model.spec.ts` 补 4 条（按组展开的双向隔离、组 id、`expandedGroups` 盖过残留手工折叠、根节点带 live）；新增 `tests/activity-icons.spec.ts`（类别全覆盖 + 读/命令/搜索/网页互不同型 + `undefined` 走思考图标）。[设计文档](docs/plans/2026-10-11-tasks-status-and-group-fold.md)。

- 🔌 **预览插件目录收录音频预览插件**：[`@huanlin/dsh-plugin-better-sidebar-plugin-audio`](https://github.com/HuanLinOTO/dsh-plugin-better-sidebar-plugin-audio)——设置页「添加插件」弹窗的预览插件目录里可一键复制安装命令（20 份词典同步 `pluginAudioName` / `pluginAudioDesc`，条目写进 `tests/plugin-list.spec.ts` 的目录断言，README 的预览插件表格 3 → 4）。

### v0.25.0

> 📦 **支持线前移：仅适配 DSH `0.2.0-rc.2+`**（peer 下限 `^0.2.0-rc.2`，CI 与挂载 lane 钉 `@deepseek-ai/dsh@0.2.0-rc.2`）。DSH 的 npm `latest` 现在正是 **0.2.0-rc.2**（不再停在 0.1.7-rc.2），本版就钉在它上面。**0.2.0-rc.1 及更早（含 0.1.7 线）请固定 v0.24.1**——`^0.2.0-rc.2` 对 rc.1 判定为 false，会被宿主的启动兼容性预检整行静默禁用；0.1.7 线的最后支持版是 v0.22.1。本次前移是一次纯声明与钉版变更：0.2.0-rc.2 对本插件消费的宿主面仍是纯增量，运行时零改动。

> 🙏 **本版包含以下贡献者的工作**（按合并先后；括号内为其 PR 带来的能力）：
> [@NolanHo](https://github.com/NolanHo)（#880 搜索框粘贴路径直开 + 噪声目录名单、#884 子进程输出偶发清空）、
> [@yanzhaohui1999](https://github.com/yanzhaohui1999)（#865 文件引用落到那一行、#828 行号后缀切分）、
> [@finley08](https://github.com/finley08)（#890 编辑器显现后重新测量、#859 桌面壳 HTTP 走页面基址、#832 新建文件）、
> [@ZinChl](https://github.com/ZinChl)（#806 目录命中点击、#809 打包状态按会话、#811 树批量拆分、#813 重启后的子代理、#814 任务折叠守卫）、
> [@graydovee](https://github.com/graydovee)（#807 空白会话的底部入口）、
> [@btsd321](https://github.com/btsd321)（#818 tab 条右侧动作）、
> [@ZhangFengshun](https://github.com/ZhangFengshun)（#641 宿主加载不带会话日志偏移）、
> [@PerryLink](https://github.com/PerryLink)（#843 目录条目清理）、
> [@UNscientific-9](https://github.com/UNscientific-9)（#842 checkout 的 `--end-of-options`、#645 引用胶囊）、
> [@lpf20200901](https://github.com/lpf20200901)（#821 插件目录 memory-delta）、
> [@dat-lequoc](https://github.com/dat-lequoc)（#837 编辑器可见性重测量）、
> [@lhh010](https://github.com/lhh010)（#823 插件目录 file-trace）、
> [@MengJiapeng](https://github.com/MengJiapeng)（#803 多仓库 git 历史）、
> [@zhanghunuaa](https://github.com/zhanghunuaa)（#802 文件树跟随活动 worktree）、
> [@mengge237](https://github.com/mengge237)（#817 自动激活保留已开页）、
> [@Waser750](https://github.com/Waser750)（#840 侧边对话归档线程）、
> [@suiyideali](https://github.com/suiyideali)（#587 编辑器内查找）、
> [@wang-kaopu](https://github.com/wang-kaopu)（#612 WSL 外部打开、#523 非 UTF-8 编码、#566/#565/#521 Windows 路径）、
> [@nyantused-cpun](https://github.com/nyantused-cpun)（#600 编辑器草稿保护）、
> [@bulingbuling688](https://github.com/bulingbuling688)（#574 工作区提及）、
> [@ingeb0rga](https://github.com/ingeb0rga)（#845 IME 229 守卫）、
> [@shyuan-hub](https://github.com/shyuan-hub)（#264 面包屑折叠与排除模式，方向）、
> [@rijiu915](https://github.com/rijiu915)（#363 Markdown 跨文件锚点，方向）。
> 谢谢每一位！


- 🧷 **右侧面板展开时不再显示底部入口**：宿主右上角在那种状态下是它自己的一簇控件（Split / Fullscreen / Collapse right sidebar），插件的「展开底部面板」挤进去只会跟它们打架 —— 现在右侧栏一展开，头部入口与空白会话的备用入口都退场，收起后重新出现。这条规则把「展开态该把入口摆在哪儿」整个问题去掉了，让位逻辑只需服务收起态（那里宿主的角落只有一个按钮）。**判据必须按「可见」而不是「在不在 DOM 里」**：实测宿主把两个角落控件都留在文档里（落屏时 `data-sidebar-right-expand` 与 `data-sidebar-right-toggle` 各 1 个、而面板已经展开），只查属性会一直读成「没展开」、按钮照旧冒出来。判别性用例见 `tests/dock-fallback.spec.tsx`（造一个可见的 Collapse 控件，还原门即红）。

- 🧷 **再修一处同源的碰撞：右侧栏打开时，空白会话的底部入口压在宿主「收起右侧栏」上**。备用入口是按宿主**角落控件**的 rect 左移 8+28px 定位的，但那只认控件**关闭形态**的属性 `data-sidebar-right-expand`——右侧栏**打开**时这个属性整个消失、同一个座位换成 `data-sidebar-right-toggle`，于是定位落到视口兜底坐标（`innerWidth - 44`），而那里正是宿主自己的角落按钮群。实测 2200px 视口、右侧栏打开时：入口落在 `2156..2184`，与宿主「Collapse right sidebar」（`2166..2194`）**重叠 18px**、并切到「Fullscreen」2px——与用户截图逐字一致。现在锚点同时认两种形态，**并且让位不再是一个固定偏移**——宿主的角落控件是肩并肩一簇（打开态实测 `Split@2094 / Fullscreen@2130 / Collapse@2166`，各 28px、间隔 8px），只往左挪 36px 会精确落在**下一个**按钮上（实测压住 Fullscreen 28x28px），所以改为逐个槽位左移直到与**任何**宿主按钮都不相交。真机复测（2200px 视口）：关闭态入口 `2124..2152`、宿主 `Open right sidebar@2160`，打开态入口让到 `2058..2086`、整簇从 `2094` 起——**两种状态都零重叠**。**占位判定改用命中测试**：早先按 `button, [role="button"]` 筛「谁占着这一格」，而右侧栏的**页签芯片**不是这两者——页签一多，让位就停在芯片上（用户报的「tab 多的时候位置也错误」）。现在用 `document.elementsFromPoint` 直接问页面「这一格下面有什么」：**不透明的小控件**（≤300px 宽，含页签芯片）算占位，整行的背景板（会话头 titleRow、面板 tabStrip、面板本体）不算；并且沿水平方向采 **5 个点**——只测中心点会漏掉「中心空着、右缘却压着邻居」的情况（实测这样压住 Split/Fullscreen）。让位步长同时收到 4px。判别性用例见 `tests/dock-fallback.spec.tsx`（还原锚点即红 `expected '980px' to be '464px'`；关掉让位步进即红 `expected '464px' to be '428px'`）。

- 🧷 **修掉「展开底部面板」按钮在会话头与备用入口之间叠成两个**：blank 会话里宿主不渲染会话头，插件的会话头入口随之不可达，于是空白会话专用入口以 `position: fixed` 贴到宿主「Open right sidebar」按钮左侧（#698 / #623）。但**相位判定不足以互斥**——相位是每 1s 轮询来的，而会话头入口由宿主自行决定何时渲染，两者之间必然存在窗口（相位读取失败时还会按「非 blank」降级，一个从未成功读到的会话可能一直停在 blank）；而两套入口在版面上**就是同一个位置**，同时在场即精确重叠成一团。现在除相位外再加一条与相位无关的兜底：**会话头那套入口只要真的在 DOM 里，备用入口就让位**，判别性用例见 `tests/dock-fallback.spec.tsx`（造出「相位说 blank + 会话头入口在场」的不一致状态，还原守卫即红）。最多 500ms 的让位延迟（与位置对齐同一节拍）。

- 🎯 **文件引用终于落到那一行（[#826](https://github.com/omdsh-dev/DSH-better-sidebar/issues/826) 第二半）**：第一半把 `path:131` 的行号从地址上切了下来、文件能打开了，但行号**被解析出来就扔掉**——点开停在第 1 行。现在两种写法合流到同一个字段：`#L131` 由宿主解析成 `navigation.params.line`，`path:131` 由插件在 `src/client/path-line.ts` 切出，都落到 `SidebarTab.line`，再经 `FileViewerProps.line` 交给 viewer；文本编辑器在**到达时定位一次**并给编辑器焦点（CodeMirror 只在获焦时画光标），越界行号钳到最后一行，区间（`:起-止`）只取起始行、列号丢弃（编辑器只有一处光标）。定位直接写 `view.scrollDOM.scrollTop` 而不是 `scrollIntoView`——后者会走遍每一层可滚动祖先，浏览器缩放时连 window 都算上、把整个侧栏拖上去。**`line` 是瞬态**：`sanitizePersistedTab` 的白名单不含它（与 `revealed` 同处理），链接可能是几天前写的，刷新后不该把读者拽回那一行。**markdown / html 收到行号会先强制切到编辑态再定位**——预览里没有源码行号可放，而它自己挂载时的滚动恢复（`useLayoutEffect`）会和跳转抢同一个 `scrollTop`；引用要的是源码，所以让源码先可见。**公开面纯增量**：`FileViewerProps.line?: number`（§5 已同步），第三方 viewer 忽略它即可。原地把 `a.ts:131` 切到 `a.ts` 时行号会被**清掉**（更新路径比的是当前值而不是「有没有传」），否则每次通知都会把读者弹回去；同一引用重复投递不重复跳，同一文件的新行号照跳。
  - 🧪 测试：`tests/native-tab-line.spec.ts`（6 例：记录铸造 / 宿主 `#L` 片段 / 普通打开不种子 / 新导航改行 / **裸路径清行** / 重复投递保住记录身份）、`tests/text-editor-line-jump.spec.tsx`（6 例：落到指定行 / 越界钳位 / 普通打开不跳 / **markdown 强制切出预览** / 无行号留在预览 / 只落一次），`tests/native-surface.spec.ts` 的 `fileParamsOf` 断言补上 `line` 并加区间与 `行:列` 两例。scroll 那一步刻意不断言（骑在两层嵌套 rAF 之后、且 jsdom 不排版），断言的是同一次 dispatch 的 selection anchor。（贡献者 PR [#865](https://github.com/omdsh-dev/DSH-better-sidebar/pull/865) @yanzhaohui1999）

- 🖥️ **桌面壳里插件路由不再满屏「Failed to fetch」**：HTTP 与 WebSocket 需要**不同**基址，而壳正是把两者拉开的地方——页面在 `dsh-app://app/`，注入的 `__DSH_TRANSPORT__.streamBaseUrl` 却是宿主的 `http://127.0.0.1:<port>`（另一个 origin）。壳的 `protocol.handle` 会把非静态的 `dsh-app://app/*` 路径**同源转发**给宿主，所以 HTTP 必须骑**页面基址**（`hostHttpBase()` → `document.baseURI`，反代目录前缀也带在里面，一套规则覆盖两种部署）；发到注入 origin 就是跨源，而插件自己的 `/sidebar/*` 路由不带 `Access-Control-Allow-*`，浏览器直接拒（文件树 / git / 编辑器全部请求失败）。WebSocket 反过来，必须用注入 origin：自定义 scheme 承载不了 `ws:`，而 `dsh-app://app` 的 host 是字面量 `app`，DNS 永远不解析。`tests/base-path.spec.ts` 钉住三种场景（壳内页面基址 + 注入 origin 的 socket、无页面基址时回退注入基址、普通 http 页面同源不变）。
- 👁️ **被 park 过的编辑器不再是一片空白**：原生页签在宿主里靠 `keepMounted` 存活，宿主把不活跃的 body **移动**进隐藏 seat、需要时再移回来——而移动一个节点**不改变它的 border box**，所以只看尺寸变化的 `ResizeObserver` 一次都不触发，一个在隐藏宿主里被打开的编辑器会把视口量成 0 并把这个空的虚拟视口一直留着（症状很有辨识度：**行号槽照常画，正文空白**）。现在每次「显现」都重新测量：`IntersectionObserver` 报显现本身（补上移动这条 ResizeObserver 看不见的路径），`requestAnimationFrame` 兜住「显现与挂载同帧」的那一次（此时 CodeMirror 的首次测量仍可能读到 0），另接 `visibilitychange` 与 `window` resize；四种观察器都可缺省、逐个 dispose，旧浏览器/测试环境不受影响。
- 🛡️ **会话切换不再把上一个项目的写操作带进新项目（[#848](https://github.com/omdsh-dev/DSH-better-sidebar/issues/848)）**：右侧栏的每个 page 都按「会话 + 页签 id」**复用同一个组件实例**，而页签 id 每会话重新计数——换会话（或换 cwd）时组件是**原地重渲染**而不是重挂，于是上一个项目里选中的行、打开的行菜单、内联重命名/新建编辑器、以及**已经弹出来的删除确认框**都会活到下一个项目里。最危险的是选中集：「删除选中」会把**新会话的 scope 配上一个会话的绝对路径**发给宿主，而 v0.23.0 起包含性检查是刻意移除的，宿主对绝对路径照单执行——**它会删掉另一个项目的文件**。现在这些状态随会话与 cwd 一起失效（选中集、锚点、行菜单、内联编辑器、确认框、拖拽落点、busy 标志、错误条），批量删除与打包构建按 generation 捕获自己的 scope、并把**结算**（pruneTree / 选中集 / busy / 任务条）在换代后退役（它们结算的是「在屏项目」的状态，已经不一定是自己开始的那个项目了）。
  - **一并修掉两处「靠 passive effect 兜底」的窗口**：换会话的清理写在 `useEffect` 里，而点击可以落在「swap 已提交、effect 尚未 flush」之间，此时 props 已经是新会话。单行删除的确认框与拖拽上传因此改为**在调用点复核自己 armed 时的 scope**（`sameScope`），不一致就整条请求不发（fail closed）；请求本身用 armed scope，scope 与路径永远同源。实测还原守卫即红：那个窗口里会发出 `fsRemove({sessionId:'s2',cwd:'/projects/beta'}, '/projects/alpha/a.ts')`。
  - 🧪 测试：新增 `tests/file-tree-session-scope.spec.tsx`（6 条：选中集/确认框随换代清除、同会话重渲染**不**清除、批量走的在途结算不写进新会话、上面那条窗口的判别性用例、以及一条钉住「请求里的 scope 与 path 必须同源」的正向对照——只数调用次数抓不到 scope 被换掉的回归）、`tests/task-window-delete-arm.spec.tsx`（3 条：任务窗口的两步删除按钮不跨任务武装）、`fs-operations` / `git-view-worktree` / `file-tree-archive` 各补相关用例。**已知未修（另立跟进）**：宿主侧 `fs.remove/rename/mkdir` 没有项目归属校验，客户端仍是唯一守卫；`isWorkspaceRoot` 的 `catch` 会吞掉 EACCES/EPERM 而回退到拼写比较。

- 🪟 **保存不再把 CRLF 文件写成 LF（[#871](https://github.com/omdsh-dev/DSH-better-sidebar/issues/871)）**：上一批只修了读取侧，写入侧仍有洞——编辑器传送的永远是 LF 文档（CodeMirror 没有别的行模型），而 `fs.write` 把它原样落盘，于是在 Windows 检出上**改一行 = 整文件 diff**。现在保存前用**同一趟** 64 KiB sniff 读取同时取出编码与行尾（`text-encoding.ts` 的 `encodingOfFile` 扩成 `fileFormatOf`，新增 `detectEol` / `restoreEol`），落盘改为 `encodeText(restoreEol(content, eol), encoding)`：CRLF 文件保持 CRLF、LF 文件不被引入 `\r`、已含 `\r\n` 的内容不会被写成 `\r\r\n`。口径与宿主自己的 `edit` 工具逐字一致（前 4096 字符多数票；孤立 `\r` 既不计票也不改写），所以插件保存与模型 `edit` 对同一个文件得到同一个结论——顺带核实：宿主的 `write` 工具**不做**这件事（`writeText` 原样写模型文本），模型整份覆盖时文件仍会变成 LF，那是宿主写入、插件无权干预，已在 issue 里留结论。**客户端零改动**，保存入口（含快捷键与草稿边沿）自动全覆盖。新文件仍是 UTF-8 + LF：「项目级行尾约定」不在本批范围。
- 🧪 测试：`tests/text-encoding.spec.ts` 补 3 条新用例（CRLF/LF 检测、多数票与孤立 `\r`、`restoreEol` 不双写）并把既有的编码三例扩成 `fileFormatOf` 断言；`tests/fs-write-route.spec.ts` 补 3 条端到端（CRLF 文件写 LF 文档后除被编辑行外全 CRLF 且无裸 `\n`、LF 文件不引入 `\r`、GBK + CRLF 组合下两个 restore 同时开火）。判别性：把 `restoreEol(...)` 换回 `content` → 2 条端到端红，其余仍绿。
- 🔎 **搜索框支持直接粘贴路径：指名路径 stat 直开、相对片段按路径匹配**（[#879](https://github.com/omdsh-dev/DSH-better-sidebar/issues/879)）：`fs.search` 之前把整个输入当作文件名子串在整个 cwd 树里递归匹配——文件名永不包含分隔符，所以粘贴任何带 `/` 的路径都是**结构性零命中**，却仍烧满 10 万条访问预算（实测含 worktree 森林的 Rust 仓库上 1.9s 返回 `{matches:[],truncated:true}`，工作区外文件如 `/tmp` 下的实验产物图因此在右侧无从预览）。现在 `searchFiles` 按查询形态分流：**指名单一目标的 query（绝对路径、`~/…`、`./x`、`../x`）经 `resolveTarget`——与 fs.read 同一解析原语（`~` 展开 #713、会话 cwd 拼接、win32 WSL/dsh-remote 命名空间改写、词法 resolve）——stat 直取**，命中返回**解析后的绝对路径**（resolve 剥掉 shell 补全带的尾分隔符；客户端对匹配行与树行做精确字符串比对，客户端 `resolveSidebarPath` 对绝对路径透传，TreePanel 现有点击链路零改动即可打开），目录目标按 #801 契约同列 `dirs`（行内树导航而非按文件打开；**工作区外的目录命中行只清空查询**——树以 cwd 为根，没有可导航的行，客户端守卫同时避免了 `ancestorDirs` 为外部路径合成垃圾 `expanded` 条目），目标缺失立即返回空结果（不再烧预算换一个注定为空的遍历）；**含分隔符的相对片段按根相对路径匹配**（大小写不敏感，Windows 两种分隔符都收；同名文件消歧正是 #306 的诉求）。引擎不参与路径分支——fd 的 `--fixed-strings` 不带 `--full-path`、rg 的三个 glob 以单路径段为匹配单元，路径语义由遍历独占，引擎 argv 构造零改动（新 skip 名仍由 `SKIP_DIR_NAMES` 派生进 fd `--exclude` / rg glob，`check:engines` 门禁不受影响）。用户 exclude 列表不作用于直开分支：粘贴路径是显式意图，与点击后的 `fs.read` 行为一致（fs.read 同样不应用 exclude）。POSIX 上 `\` 仍是文件名合法字符而非分隔符（`~\foo` 形态仅在 win32 计入路径手势）；单独的 `~` 按客户端 `isAbsolutePath` 的口径视为指名 home 目录，其余不带分隔符的 `~`/点前缀拼写（`util.ts~`、`~$doc.docx`、`.env`）仍是名字查询，引擎资格不受影响。
- 🧹 **噪声目录名单补 worktree 森林与语言环境**：`SKIP_DIR_NAMES` 增加 `.worktrees` / `.worktree`（两种 git worktree 布局拼写，`.worktrees/` 正是 DeepSeek Harness 自己的约定）、`target`（Rust / Maven 构建产物）、`venv` / `.venv` / `__pycache__`（Python 环境与字节码缓存）——此前两片 worktree 森林实测可烧掉 100k 预算的 97k，真实目录从未被遍历、`truncated` 恒真。walk 与两条引擎 argv 共用同一名单（fd `--exclude` 与 rg glob 对自动派生），引擎与遍历的跳过行为保持一致。
- 🧪 测试：`tests/fs-search.spec.ts` 新增 9 条——路径片段匹配（深度无关 / 大小写 / 目录行的 dirs 拆分 / 噪声围栏照常生效）、直开分支（文件与目录目标、目标缺失即空且 `maxVisited:1` 下仍 `truncated:false` 钉住「未走遍历」、尾分隔符 / `./` / `../` / `~` 经 `resolveTarget` 解析后返回解析路径）、`probed===false` 证明路径分支不触引擎、不带分隔符的 `~`/点前缀拼写仍是名字查询（引擎资格保持）、分隔符 query 不进引擎（假引擎返回污染行判别）、POSIX 反斜杠名字（探针式 skipIf 只在名字可存在的平台运行）、worktree/语言环境森林不进入；`tests/smoke.spec.ts` 新增 1 条路由级用例（绝对命中 / 立即空结果 / 相对片段 / `./` 锚定解析四态穿真实 mount）；`tests/file-tree-search-persist.spec.tsx` 新增 1 条（工作区外目录命中行只清空查询、不触发任何 toggle）。判别性：还原 `fs-search.ts` 的分支即红（引擎污染行会浮出来）；还原 skip 名单即红（森林内的 guide.md 命中）；拿掉客户端守卫即红（外部路径的垃圾 toggle 浮出）。
- 🐞 **修掉 `streamLines` 以 `exit` 结算子进程输出、负载下 fd 目录结果偶发静默清空**（[#883](https://github.com/omdsh-dev/DSH-better-sidebar/issues/883)）：Node 的 `exit` 在进程死亡**瞬间**触发，stdout 管道可能还有未排空的数据；正确信号是 **`close`**（进程结束**且 stdio 全部关闭**，stdout 读到 EOF、readline 的全部 `line` 事件已发出）。宿主负载高时 `exit` 抢在管道排空前到达，`lines` 数组还是空就 resolve——fd 双调用的第二路（`--type d`）最常受害，签名恒为 **`matches` 完好、`dirs: []`**，目录命中行退化为按文件打开（报 `is a directory`，正是 #801 修的错误面被偶发化）。实证（装 fd 的 Linux 宿主，`tests/search-engines.spec.ts` 单文件连跑）：干净 dev 基线 **7/30 复现**、签名恒一；`exit`→`close` 一行后 **0/30**。截断 / 超时 / spawn-error 三条既有结算路径换事件后语义不变（`finish` 幂等守卫 + `if (truncated)` 分支照旧）；探测函数的 `--version` 调用是 `stdio: 'ignore'`、只读退出码，`exit` 即正确信号，不改。上游 CI 从未暴露的原因：ubuntu lane 无 fd（真引擎用例自跳过，双 spawn 路径不存在）、ci-windows 串行跑撞不进竞态窗口——#872 记录的「慢机/负载才暴露」类隐患。
- 🧹 **`runChild` 的 fd 分支不再吞掉第二路的失败**：删除 `streamLines(dirChild, cap).catch(() => ({ lines: [], truncated: false }))`——rejection 现在流进 `runEngine` 既有的 broken 标记 + 本次回退 JS 遍历（与主路对称；旧 catch 把失败降级成「目录恰好为零」，在所有环境都不可见）。
- 🧪 测试：`setEngineHooks` 新增 `spawner` 缝隙（类型收窄为 `EngineSpawner`），两条**确定性**用例用脚本化 PassThrough 子进程直接钉住契约——「`exit` 先于 stdout 排空时零行丢失」（复放竞态的真实次序：先 exit、数据在途、close 后至；exit 版代码在「close 前仍未结算」断言即红）与「fd 目录路失败整路 reject 并标记 broken」（swallow-catch 版代码红在「以空 dirs resolve 而非 reject」）。判别性均已临时还原对应实现验证：还原 `exit` → 用例 1 红；还原 catch → 用例 2 红。真引擎用例（'matches literals…'）此前正是该竞态的偶发受害者，负载机器上 ~23% 概率红。
- 🪟 **修掉 CRLF 行尾文件在预览里的三层 `\r` 误判与「预览渲染两遍」（ci-windows 上暴露）**：Windows 检出下 README 的锚点用例全红，根因不是 slug 而是① `markdown-html.ts` 的 `isBlank`、`mermaid-blocks.ts` 的 `CLOSE_FENCE_RE`、`markdown-code.ts` 的 `closesFence` 都把行尾的 `\r` 当内容——于是 **HTML 段永不终止**（实测 `splitHtmlBlocks(README.md)`：LF 36 段 vs CRLF **4 段**，`# b` 被当原始 HTML 文字渲染）、**mermaid 围栏吞掉文件余下部分**、**链接改写从第一个围栏起全部失效**（首个分歧在第 16883 字节）；② `TextEditor` 的 draft 快照把 CodeMirror 归一化后的 LF 文档在挂载后一个 commit 发布出去，`previewMdText` 从 CRLF 翻成 LF，宿主 `MarkdownText` 于是重建了文本变化的标题节点——挂载那一趟写入的 **26/26 个 id 被丢弃**（断言时只剩 7/26、13/15 个 TOC 锚点 `id=missing`），MutationObserver 一个微任务后才自愈。现已把 draft 定义成「编辑」：与已加载正文逐字节相等（或行尾归一后相等）时不发布。
- 🧪 测试：新增 `tests/markdown-crlf.spec.ts`（7 条 **CRLF ≡ LF** 不变式，覆盖分段器 / mask / 两个改写器 / mermaid 分段器）与两条真实渲染器用例（含把 `README.md` **在内存里**转成 CRLF，让 ubuntu / macOS lane 也跑 Windows 的拼写）；测试脚手架 `scanDocumentAnchors` 改为 CRLF 安全（实测 CRLF 标题 0 → 26）。判别性：还原三个扫描文件 → 9 条红；还原 `TextEditor` → CRLF 检出下 2 条红（即 CI 原症状）。
- 📝 **已知未修（另立 [#871](https://github.com/omdsh-dev/DSH-better-sidebar/issues/871)）**：同一归一化意味着**保存会把 CRLF 文件写成 LF**（一次内容修改变成整文件 diff），需要产品取舍；本轮只修读取侧。
- 🔄 **模型改完文件后，正在看的预览自己刷新**（[#855](https://github.com/omdsh-dev/DSH-better-sidebar/issues/855)）：此前模型在会话里 `write` / `edit` 一个你正开着的文件，侧栏里仍是旧内容，只能手点刷新（或切走再切回、关掉重开）。现在**命中即静默重载**：走页头刷新按钮那条完全相同的加载路径（同样的 `fsRead` / `load()`），因此手动刷新入口原样保留。信号来自**插件自有的会话事件增量流** `changes.ops`（不是新的文件系统观察者）：宿主按 `seq > afterSeq` 增量下发 `tool/call` + `tool/result`，客户端折成文件操作后只认**结算成功**的 `write` / `edit`（`running === false && !isError`）——半写内容与失败的调用都不触发重载。**每会话一个共享轮询器**（`src/client/ops-stream.ts` 的成员选举，2.5s、self-scheduling，与文件变动页的会话透镜同一节奏、同一路由）：一个会话开 N 个编辑器 tab 每 tick 仍只有 **1 个** `changes.ops` 请求，页签全部离开即停；**没有 fs.watch，也没有任何周期性的 `fsRead` 指纹轮询**。**叠加口径**：文件变动页的**会话透镜保留它自己的轮询器**（两条流的可见性条件不同），所以同一会话**同时**开着会话透镜与编辑器时，该会话每 tick 是 **2 个** `changes.ops` 请求——「1 个」说的是编辑器这一份，不是全会话总数（把两者合并会改动会话透镜那条已被既有 spec 钉住的「只在透镜在屏时轮询」语义，见[设计文档 §4.1](docs/plans/2026-10-06-editor-auto-refresh.md)）。
  - **只刷新命中的那一个**：命中判定用 `resolveSidebarPath` 把模型写的相对路径按会话 cwd 归一（含 `.` / `..` 词法折叠、Windows 盘符与 UNC 大小写折叠），未命中的文件**零重读**、不重挂、不动滚动位置。
  - **脏态优先**：编辑器上报 `dirty` 时自动刷新**直接跳过**——草稿只活在编辑器实例里，重载会重挂它，用户没保存的输入永远不会被磁盘内容覆盖；处于**编辑态**（`mode === 'edit'`）同样跳过，免得光标跳走。**跳过不等于死路**：未 dirty 时既有的「编辑 → 预览」边沿照旧重载并拿到新内容（实测 `fsRead` 1→2，`tests/editor-refresh.spec.tsx` 的 B 例）；**dirty 时这条边沿自身也带 dirty 守卫**（`EditorHost.tsx` 的边沿判定要求 `dirty !== true`；`tests/editor-refresh.spec.tsx` 的 B 例两半都钉住了它——干净时 `fsRead` 1→2，dirty 时仍是 1）因而被抑制，此时的两条出口是**页头刷新按钮**（`window.confirm` 后重载，draft 换成新内容）与**「保存 → `fs-conflict` 横幅的 reload」**（`TextEditor.tsx` 的保存带 `mtimeMs` 基线，模型写过就会被拒成 `fs-conflict` 而不会静默覆盖模型字节，横幅里的 reload 就是新内容入口）。一句话：**dirty 期间保持旧内容直到用户显式动作，不存在看不到新内容的死路**。
  - **不误报历史**：流的第一帧是**基线**——打开文件之前会话里已经结算的写入一条都不会触发（该文件刚刚才被读过），只有**打开之后**才结算的动作会刷新。会话作用域按会话 id 分账，别的会话写同一个路径不会串台。
  - 🧪 测试：`tests/editor-auto-refresh.spec.tsx`（14 例，jsdom + 假计时器），每条都做了**还原源码即红**的证伪：拿掉重载调用 → 「命中即重读重渲染」与「相对路径命中」红；拿掉路径命中判定 → 「未命中零重读」红；拿掉 dirty 判定 → 「脏草稿不被覆盖」红；把每会话一条流改成全局共享 → 「另一会话写本文件不刷新」红（并带正向对照，证明两个编辑器确实都在轮询）；拿掉成员选举 → 「N 个 tab 每 tick 恰 1 个请求」红（3 个 tab 变 3 个请求）；拿掉编辑态判定 → 编辑态用例红；拿掉基线 → 「打开前写过的文件不被重读」红；放行 running / err 的调用 → 「结算成功才刷新」红；**放行 `kind === 'read'`** → 「模型 read 本文件零重读」红；**放松 `EditorHost` 的 `opBaseline` 守卫**（只留 `null` 判断、不再按路径比对基线）→ 「重新定向到刚被 touch 的路径不重复读」红（既有 12 例仍全绿）；**塞进一个周期性 `fsRead`** → 「无事件不轮询 fsRead」红。`tests/editor-refresh.spec.tsx` 的既有 4 条（#167）未改动、仍绿。
  - ⚠️ **滚动位置与「真实浏览器」边界（如实记录）**：重载走的是既有那条加载路径（与 #167 的保存后刷新、页头刷新按钮逐字相同），所以 markdown / html **预览态**的滚动位置由 `TextEditor` 既有的模块级 per-file 滚动记忆恢复（`previewScrollMemory` + 布局 effect；jsdom 量不出 `scrollHeight`，这一层是**读源码得出、未在真机浏览器验证**）；`code` 这类「编辑器就是唯一视图」的文件（`toolbar.mode` 恒为 `preview`）**无法保留光标/滚动**——重挂会回到文档开头，但**内容不会丢**（dirty 时根本不刷新）。真实浏览器里「预览是否真的刷到了新内容」这一层本轮**只在 jsdom 验证**，没有做真机点击验证。[设计文档](docs/plans/2026-10-06-editor-auto-refresh.md)
- 🔗 **Markdown 里的本地 `.md` 链接改在侧栏打开，标题锚点可跳转**（[#363](https://github.com/omdsh-dev/DSH-better-sidebar/issues/363)）：插件自绘的四处 markdown（编辑器预览 / 侧边对话转录 / 文件变动阅读视图 / 任务笔记）原先把 `[x](./other.md)` 渲染成**不可点的纯文本**——宿主渲染器只有在 `MarkdownDelegateProvider` 提供 `openFile` 时才把本地目标变成可点元素，且它自己的 `parseFileLink` **只认行号 fragment**（`#L24`），带标题 fragment 会让整个目标判为非法，于是「点了没反应」。现在链接被判为「同文档 fragment」或「要打开的文件」：同文档的就地滚动预览**自己的滚动容器**（不用 `window.scrollTo`，也不用 `scrollIntoView`——后者会连整条侧栏一起滚），跨文件的把 fragment 以 `%23` 编码带过宿主解析器、按「会话 + 绝对路径」暂存，目标文件渲染出来后落到对应标题。

- 🔗 **Markdown 里的本地 `.md` 链接改在侧栏打开，标题锚点可跳转**（贡献者 PR [#363](https://github.com/omdsh-dev/DSH-better-sidebar/pull/363)（@rijiu915）提出方向；因宿主渲染器的两条硬约束——本地链接无官方 delegate 时退化为纯文本、`#标题` 片段被 `parseFileLink` 判非法——维护者以**官方 `MarkdownDelegateProvider` + `%23` 片段载体**重新实现，该 PR 已带署名关闭）：插件自绘的四处 markdown（编辑器预览 / 侧边对话转录 / 文件变动阅读视图 / 任务笔记）原先把 `[x](./other.md)` 渲染成**不可点的纯文本**——宿主渲染器只有在 `MarkdownDelegateProvider` 提供 `openFile` 时才把本地目标变成可点元素，且它自己的 `parseFileLink` **只认行号 fragment**（`#L24`），带标题 fragment 会让整个目标判为非法，于是「点了没反应」。现在链接被判为「同文档 fragment」或「要打开的文件」：同文档的就地滚动预览**自己的滚动容器**（不用 `window.scrollTo`，也不用 `scrollIntoView`——后者会连整条侧栏一起滚），跨文件的把 fragment 以 `%23` 编码带过宿主解析器、按「会话 + 绝对路径」暂存，目标文件渲染出来后落到对应标题。
  - **标题 id 现在与 GitHub 逐字一致**：`githubHeadingSlug` 改成 GitHub `github-slugger` 的真实规则——**不 trim、不折叠连续空白**（每个空格各转一个 `-`）、删 emoji 与 `\uFE0F` 等 variation selector、删标点与符号、保留任意文字系统的字母/数字/组合标记、重复标题 `-1`/`-2`，文档里已存在的显式 id 先占用。**这是本批最有用户价值的一处**：仓库自己的两份 README 目录锚点因此从 **0/15 全部失效**（点击被认领成按钮但 `scrollTop` 纹丝不动，静默 no-op）变为 **15/15 全部可用**（真实 `TextEditor` + 真实宿主 `MarkdownText` 渲染后逐个锚点点击实测）。旧实现错在两处：先 `trim` 再把空白折叠成一个 `-`（GitHub 两者都不做，`## 🛠️ Development & Build` 的真实 id 是 `-development--build`），以及保留 `\p{M}` 而把 VS16 留在 id 里（`🖼️ 特性巡礼` 曾得到含不可见字符的 `"\uFE0F-特性巡礼"`）。
  - 🧹 `<a id="x"></a>` 这类空显式锚点（GitHub README 常用）被标为 `hidden`——不再占版面，id 仍在，`#x` 深链照旧。
  - **范围决定**：非 markdown 的本地链接（`./notes.txt`、`./pic.png`、`./docs`）**维持纯文本不变**——本批只认领 `.md` / `.markdown`，目的是不把用户交到插件不打算服务的动作上。`#L24` 行号目标仍交给宿主自己的语法，**本批不做「打开后跳到第 24 行」**。
  - 🧪 测试：`tests/markdown-navigation.spec.ts`（认领判定 / `%23` 载体 / 幂等 / 跨文件 fragment 表）、`tests/markdown-slug.spec.ts`（**以真实 `github-slugger` 正则做对照**的 slug 判定 + 两份 README 的锚点解析率断言）、`tests/markdown-surface.spec.tsx`（真实渲染下的 host delegate 点击路径、祖先滚动容器、跨文件落点）。
- 🐞 **修掉 `~~~` 代码围栏内的链接与图片被改写**：两份源码改写器（`markdown-images.ts` / `markdown-navigation.ts`）各自内联的围栏 mask 只认三个反引号，于是 `~~~` 围栏里当作**示例**展示的 `[y](./b.md#u)` 会被写成 `[y](./b.md%23u)`、`![i](./p.png)` 会被写成 `/sidebar/file` URL（与 58d7f71 基线逐字对比，这是本批唯一的渲染差异）。现在抽出一个共享 mask（`src/client/markdown-code.ts`，CommonMark 规则：**3 个及以上反引号或 3 个及以上波浪号**开栏、闭合不短于开栏、未闭合则延伸到文末），两个 pass 共用。**图片那条盲区是既有缺陷而非本批引入**（58d7f71 上 `rewriteLocalImageUrls('~~~\n![i](./p.png)\n~~~')` 已经会改写），一并修掉。
- 📝 如实记录的窄边（不修、无损坏）：目的地含**转义括号**（`[x](./a\(1\).md)`）或**单引号 title**（`[x](./a.md 'title')`）的链接不会被认领，回退成纯文本——与本批之前的渲染逐字一致。

- 💻 **底部工作台也有终端了**（[#774](https://github.com/omdsh-dev/DSH-better-sidebar/issues/774)）：`+` 菜单新增内置类型 **`terminal-bottom`**——页面是插件自绘的 xterm，**进程由宿主的会话级终端服务 `ctx.webTerminals` 供给**（`@deepseek-ai/dsh-api-terminal-controller` 的 client 半边），插件不持有 PTY，也与右侧栏那条 **互不干扰**（右列仍是 `ui-sidebar-terminal` 的地盘）。**恢复语义**：页面每次都用**同一份 `(sessionId, key, contentId)`** 调宿主的 `webTerminals.view()`，宿主持久化在 localStorage 的 `(会话, contentId) → 终端 id` 绑定因此能在刷新后认回**同一个 shell**；`terminalId` **不写进 `tab.meta`**（`view()` 显式传 id 会关掉宿主的「缺了就建」，一个过期 id 会把页签永久卡在 `missingTerminal`），DSH 重启后 PTY 已消失而绑定还在，所以状态面板的「**新建终端**」按钮把 `tab.meta.terminalRun` +1 换一代 `contentId` 另铸进程。**关页签**才结束进程（`onClose` → `webTerminals.close()`），卸载**不**关——宿主的契约是「视图跨 DOM 卸载存活」，这正是刷新能认回同一个 shell 的原因。宿主没挂终端控制器时该行置灰、页面显示「宿主未提供终端能力」，**不**把整行拖成 `pending`（`webTerminals` 走结构化探测，没有写进 `dsh.client.inject`）。
- 🧩 **新 API：`TabDescriptor.bottomOnly`**（#774）——只投插件自己的底部工作台、**永不注册原生右侧栏承载面**的类型：`openTab` 落点强制 `'bottom'`（`target: 'side'` 也被改道），原生 tab 类型与 guide 条目都不注册。它是 `terminal-bottom` 不变成「宿主右栏里第二个终端胶囊」的全部机制（挂载 lane 钉住宿主 `terminal` guide 条目恰好 1 条），也**不是** `hidden` 的替代品——后者会连 `+` 菜单一起摘掉。字段说明与承载面差异已进 [接入指南](docs/external-plugin-guide.md)，内置清单从 5 变 6。
- 📦 **新依赖 `@xterm/xterm@^6.0.0` + `@xterm/addon-fit@^0.11.0`**（与宿主自用版本一致，两者安装期零脚本），**只进新 chunk `lib/client-terminal.js`**：核心包 `lib/client.js` 里连一处 `@xterm/xterm` / `xterm-char-measure-element` 都没有（chunk **748,716** 字节，xterm 与它的样式表整份在内；实测于合并 dev 之后的树，该 chunk 还内嵌 zh/en 词典，所以数字随词典增删浮动——#774 分支单独构建时是 749,897 字节），并已写进 `package.json#files` 与 registry 清单——chunk 名镜像点同步到 8 处。
- 🧪 测试：`tests/terminal-tab.spec.tsx`（15 条，jsdom + `vi.mock` 掉 xterm/addon-fit，钉住 `view()` 调用形状与 contentId 恒定性、mount/detach、`write`/`resize` 转发与上限夹紧、snapshot 重放 + `acknowledge`、无服务降级、「新建终端」走真实 `updateTab` 路由、`onClose` → `close()`）；`tests/builtins.spec.ts` 内置清单 5 → 6 并新增「`terminal-bottom` 是 `bottomOnly`，其余内置都不是」；`tests/native-registration.spec.ts` 新增「`bottomOnly` 类型一个原生 tab 类型、一个 slot、一条 guide 条目都不产生」（**删掉 `sync()` 里那行 skip 即红**——此前这半边只有挂载 lane 抓得住）；`tests/chunk-artifact.spec.ts` 新增「chunk 里必须有 xterm、核心包里一处都不许有」的产物断言；`tests/e2e/mount.e2e.ts` 新增第三条真实浏览器用例（展开底部 → **空面板里的「Terminal」类型卡片** → 断言 `.xterm` 挂载、`/sidebar/bundle/terminal.js` 有响应、无 pageerror，且宿主 `terminal` guide 条目**仍恰好 1 条**、`terminal-bottom` 的 guide 条目**为 0**；`+` 菜单那条点击路径 lane 里没有覆盖，两条入口共用同一份 `buildNewTabOptions`）。
- 📄 词条 `terminalNew` / `terminalUnavailable` / `terminalGone` 进 `locales.ts` 的 zh/en 与 19 份第三语言词典。[设计文档](docs/plans/2026-10-05-bottom-terminal-tab.md)。

- 🧹 **移除「位置兼容模式 / 标题栏条带」整套机制与设置**（[#430](https://github.com/omdsh-dev/DSH-better-sidebar/issues/430)，细节与消费者普查见 [移除记录](docs/plans/2026-10-05-remove-titlebar-compat-strip.md)）：这套设置想让人手动声明「我的桌面壳在顶部占了 N 像素」、好让插件把内容下移，但**插件内部早已没有消费者**——唯一的三条读 `--dsh-title-bar-strip` 的 CSS 规则随「顶部自绘 chrome 交还宿主」在 v0.19.0（`223b254`）删除，而用户期望被移动的「侧边栏按钮」是**宿主原生控件**（插件没有它的位置 API），宿主也不读这条契约（DSH 源码树对该契约与 `desktopWindow` 全 0 命中）。于是改设置只会写一个没人读的变量、**什么都不动**。本版把整套机制删除：`titlebar-strip.ts` / `wco.ts` / `shell-presets.ts` 三个模块与各自 spec、`titleBarScheme` / `titleBarPresetId` / `titleBarCompat` / `titleBarStripPx` 四个偏好键与设置界面、12 个词典 key × 21 份词典、挂载 lane 里两条 WCO / preset 场景。**保留**：`desktop-env.ts` 的 `hostTransportBase()`（反向代理前缀与 `dsh-app://` 解析基准，另有 3 个消费者）与「**自定义 CSS**」逃生口（改为独立分组、**非空即生效**）。旧偏好数据**安全忽略**（宿主 schema 为 OPEN 不报错、客户端 `parsePrefs` 只按声明字段构造、一次性 `settings.yaml` 回迁丢弃未声明键），三层各有测试与变异证伪。
- 🧪 测试：新增「旧数据被安全忽略」三层断言（`tests/prefs.spec.ts` / `tests/plugin-shape.spec.ts` / `tests/smoke.spec.ts`），挂载 lane 改为**负向断言**（戳记 URL 下 `body[data-dsh-title-bar-compat]` 必须缺席、`--dsh-title-bar-strip` 必须为空）并保留「自定义 CSS 实时注入」用例；删除 5 个只服务该机制的 spec。
- 🗂️ **资源管理器补「新建文件」**（[#132](https://github.com/omdsh-dev/DSH-better-sidebar/issues/132)，移植贡献者 PR [#832](https://github.com/omdsh-dev/DSH-better-sidebar/pull/832) 的交互语义）：目录行右键「新建文件夹」旁新增「**新建文件**」，在该层顶部插入同款行内输入（Enter 提交 / Escape 取消 / 失焦提交 / IME 保护，图标跟随输入的文件名），与「新建文件夹」**互斥**（开一个即关另一个）。与 PR 的差别是**写路径落在服务端**：新增路由 `fs.createFile` → `fs-operations.ts` 的 `createWorkspaceFile`，复用既有 rename/mkdir 的单段名与「已存在即拒」规则（`fs-error` 409，同一句 `"x" already exists`），并额外拒绝 Windows 非法字符（`< > : " | ? *` 与控制字符）与保留设备名（CON / PRN / AUX / NUL / COM1-9 / LPT1-9，带不带扩展名都拒）；落盘用 `wx`，**同名文件绝不被截断**；客户端在已加载的那一层先做一次大小写不敏感的占用检查（`newFileExists`），服务端仍是最终裁决。词条 `newFile` / `newFilePlaceholder` / `newFileInvalid` / `newFileExists` 同批进入 `locales.ts` 的 zh/en 与 19 份第三语言词典。
- ↕️ **资源管理器排序三档**（[#132](https://github.com/omdsh-dev/DSH-better-sidebar/issues/132)）：文件树头部工具区（刷新 / 上传按钮旁）新增排序菜单——**按名称 / 按类型**二选一（打勾）+ **文件夹优先**独立开关。排序作用于 `level.entries` 的**副本**，不改服务端、不原地重排共享的目录缓存；**默认（名称 + 文件夹优先）与宿主原有顺序逐元素一致**（`tests/file-tree-sort.spec.tsx` 直接拿 `fs-tree.ts` 的 `compareEntries` 当基准）。「按修改时间」不在本批范围（维护者另立 issue）。
- 🧪 测试：`tests/fs-create-file.spec.ts`（11 例：成功 / 根目录为父 / 空名·`.`·`..`·分隔符·`../escape` 路径穿越 / 全部 Windows 非法字符 / 保留名与近似名 / 已存在且内容不被截断 / 同名为目录 / 不可写父目录 / 工作区外父目录 / 路由 200·409·400 三态），`tests/file-tree-new-file.spec.tsx`（11 例：菜单只在目录行、根层与子层提交、Escape、非法名、占用名、服务端拒绝进错误条、失焦提交、两种创建器互斥），`tests/file-tree-sort.spec.tsx`（12 例：三档顺序、文件夹优先两种取值、默认等于宿主顺序、不原地排序、`typeOf`，以及 FileTree 渲染与 TreePanel 头部控件端到端切档）。

- 📑 **Tab 右键菜单补两项**（[#109](https://github.com/omdsh-dev/DSH-better-sidebar/issues/109)）：「**关闭全部页签**」与「**在资源管理器中定位**」。前者作用域与相邻三项一致——**右键所在的那个标签组**（分栏各管各的），含右键的那个页签本身（这是它与「关闭其他页签」的区别），逐条走既有单页签关闭路径（descriptor `onClose` 生命周期 + 终端 pty 释放 + 会话作用域），页签在滚动视口外也能关；菜单只从页签上打开，所以该项恒可用。后者对页签关联的文件（`tab.path`，即编辑器/文件夹窗口）调用宿主 **open-in-app** 的 reveal——与资源管理器行右键「在文件管理器中显示」**同一个适配器**（`createOpenInApp` → `ctx.remote.session.openWorkspacePath({ action: 'reveal' })`），不新增任何宿主调用；变更 / 任务 / 侧边对话 / diff 页签没有可定位的文件（diff 的 ref 是仓库相对路径，不是宿主能定位的路径），该项置灰，无 resolver 时同样置灰。词条 `closeAllTabs` / `revealTabInFileManager` 同批进入 `locales.ts` 的 zh/en 与 19 份第三语言词典。
- 🧪 测试：`tests/tab-bar-context-menu.spec.tsx` 把菜单整份钉到 **6 项**（标签序 + 每行 disabled 数组），新增「关闭全部」「定位」「无关联文件置灰」「无 resolver 置灰」用例，并新增一条 Workbench 用例钉住 reveal resolver 穿到**分栏后每个 pane 的** tab 条（回退任一层传递即红）。
- 🔍 **文件搜索优先走本机原生引擎（fd / ripgrep），缺失或失败自动回退 JS 遍历**（[#203](https://github.com/omdsh-dev/DSH-better-sidebar/issues/203)，PR [#303](https://github.com/omdsh-dev/DSH-better-sidebar/pull/303) 重写落地）：`fs.search` 之前是纯 JS 递归遍历，十万级目录秒级、10 万条访问预算一顶就静默截断。现在启动后惰性探测一次（每个候选二进制 `--version` 500ms 内验证通过才用，进程内缓存），探到就用引擎，探不到/运行失败回退原遍历；rg 优先用 DSH 自己捆绑的 `@vscode/ripgrep`（agent 侧搜索工具同一个二进制，从 CLI 入口的依赖树推导候选路径），fd 走 `--fixed-strings` 字面量匹配。噪声目录排除名单单源化到 `SKIP_DIR_NAMES`（18 项，walk 与两条 argv 共用），引擎输出统一归一化成 walk 契约（根相对、`/` 分隔、大小写不敏感），**路由与客户端零改动**。**目录命中按 #801 的契约同时产出 `dirs`**：fd 用 `--type d` 直接列目录，rg 由文件路径倒推匹配的目录段（`deriveRgMatches`）——唯一残留差异是**空目录在 rg 下不可见**（已记录）。运行失败禁用该引擎（坏二进制不该拖慢后续搜索），**超时只降级本次**（树太大不等于二进制坏）。调试插桩 `DSH_SEARCH_DEBUG=1` 写 `$DSH_HOME/search-debug.log`，默认完全静默。Windows 侧由 `ci-windows` lane 承载：`choco install fd ripgrep` + `pnpm check:engines` 对插件自己的 argv 做字节级断言（不得含 `\`/CR、非 ASCII 文件名必须命中）。
- 🧪 测试：`tests/search-engines.spec.ts`（探测缓存 / 失败禁用 / 超时不禁用 / argv 对称性 / `deriveRgMatches` / 捆绑 rg 候选路径推导 / 真引擎在场时的端到端），`tests/fs-search.spec.ts` 的 dispatch 组（引擎优先、`dirs` 透传、预算透传、运行失败回退并禁用）。

### v0.24.1

> 🎁 **本版包含从 v0.22.1 起的全部内容**（v0.23.0 的文件页 / 文件变动页 UI/UX 重构与性能打磨、v0.24.0 的 DSH 0.2.0-rc.1 支持线前移，以及本节的修复）。
>
> 🐞 **修复版**：文件树「一操作就整体刷新」的两处根因。① 原生承载面（`src/client/native/index.ts` 的 `sync()`）把 `files` 接管项当成多余注册——它按 KIND 记账、永远不在 `wanted` 里，于是**每次会话状态写入**都被 dispose + 重建；替换 slot 注册等于替换宿主的 slot entry，**整个插件 tab body 被卸载重挂**（展开/收起、切 tab、拖底部工作台都会触发）→ 文件树丢失层缓存、滚动位置与目录 watcher，并重新 `fs.trees([root, ...expanded])` 重列整棵可见树。② 目录实时刷新（`FileTree.tsx` 的 `retryDir`）**先把该层缓存删掉**再请求，行被占位替换后重建（构建 / 格式化 / 模型跑 bash 时整层闪空）。

- 🧪 判别性证据：真实挂载 lane 新增 `tests/e2e/zz-expand-refresh.e2e.ts`（展开只请求该层、tab body 存活、行数不归零；回退任一修复即红），配套两个 jsdom 单测（回退后 `registered` 6 → 12、`disposed` 全是 `dsh-better-sidebar:files`；另一条断言重列期间旧行仍在屏）
- 📉 修复后实测（40 子项目录）：展开 `fs.trees` payload 由 `[root, big]`（空缓存特征）变为 **`[big]`**，新开 WebSocket 1 → **0**，被删行 45 → **0**，外部写入由「删 40 建 40」变为 **只增 1 行**
- 🔧 `src/fs-watch.ts` / `use-dir-watch.ts` / `TreePanel.tsx` / `tab-adapter.tsx` 零改动（`fs.watch` 新建自身不投递事件，已实测证伪）

### v0.24.0

> 📦 **支持线前移**：仅适配 DSH **0.2.0-rc.1+**（peer 下限 `^0.2.0-rc.1`，CI 钉 `@deepseek-ai/dsh@0.2.0-rc.1`）。**0.1.7 线（含 npm `latest` 的 0.1.7-rc.2）请固定 v0.22.1（0.1.7 线最后发布的版本）**——宿主 0.2.0 的启动兼容性预检按 `semver.satisfies(宿主版本, peer范围, {includePrerelease:true})` 判定，caret 范围跨 minor 不成立（实测 `^0.1.7-rc.1` 对 `0.2.0-rc.1` 为 **false**，整行会被静默禁用），因此本版不保留任何 0.1.7 兼容分支。

- 📦 **基线抬到 `0.2.0-rc.1`**：14 条 DSH peer + 27 个 `@deepseek-ai/*` devDependencies 同步钉版；`dsh.plugin.json` 的 `engines.dsh` 随之前移；挂载 lane（`scripts/e2e-common.sh`）与 CI 钉版同步。
- 🔍 **适配前的实测结论（纯增量，故无运行时改动）**：本插件消费的 19 个宿主包里**零个值导出被删除**；类型面仅 `dsh-client-ui-primitives`（`DisclosureRow`/`TextShimmer`/`Tooltip` 新增可选 prop、overlay 顶部内距）、`dsh-session`（新增 `ToolCallRecovery`）、`dsh-api-remotes`（新增 product-analytics remote）有变化；会话格式仍 **v4**（无迁移包）、`SUBAGENT_DESCRIPTOR_VERSION` 仍 **3**、`dsh/lib/bin.js`（`dsh plugin` / `dsh web` / 启动行 / `--version`）与 `dsh-client-modules` 运行时**逐字节相同**、web profile 的客户端 inject 列表相同、`ui-primitives` 的裸 import 集合相同（无需新增测试期依赖）。
- 🧩 **宿主 web profile 组成变化与本插件无关但已核对**：新增 desktop-only 的 `product-analytics` / `desktop-product-telemetry`（web profile 上 `disabled`）；原先就 `disabled` 的 `time-context` / `schedule` / `ui-schedule` 三行移入可选的 `dsh-experimental-schedule-bundle`。「宿主 tab 只有 terminal、browser 缺席」的挂载断言不受影响。
- 🧪 **测试与规则**：`tests/market-manifest.spec.ts` 的 peer 形状断言改为钉当前基线 tuple，并把「caret 跨 minor 必失效」写进注释（这条与 §3.4 第 12 条里「includePrerelease 更宽松」的经验不冲突：宽松只发生在同一 minor 内）。
- ⚠️ **唯一残留**：可选集成 `@huanlin/dsh-plugin-better-locale`（未被任何源码/测试 import，仅结构化运行时探测）的 peer 钉在 `^0.1.0-rc.8`，其最新 0.4.3 同样钉 `^0.1.5-rc.2`——两者在 0.2.0 上都会被宿主预检禁用，故 `pnpm peers check` 会报它的 5 条 unmet peer。这是上游未适配 0.2.0 的结果，与本插件自身 14 条 peer 无关。
### v0.23.0

> 🧭 **开发线版本（从未发布到 npm，全部内容随 v0.24.1 一并发布）**：文件页与文件变动页的整体 UI/UX 重构，加上一轮性能与交互打磨。文件页新增 **Ctrl/Cmd 与 Shift 多选**（VS Code 语义）、批量操作条、**Git 变更着色**（与 VS Code 同色的新增/修改/删除/冲突，目录带汇总点）、**新建文件夹**、拖拽上传体验重做；**多选可右键「压缩并下载」**，打包在宿主侧成为带进度的任务（`archive.build` / `archive.status`，逐条目回调，4 并发 + 5 分钟 TTL + sessionId 绑定）。「打开方式」改为**双源并存**：宿主探测到的本机关联应用（资源管理器 / VS Code / Cursor / Zed / 自定义编辑器，含 SSH 远端）与插件自研目标，可用设置开关 `openWithPluginTargets` 强制并存；右键菜单收敛层级（一级只留默认动作，应用列表进子菜单）。文件变动页**重构为层级树**，Git 视角（工作区 / 暂存 / 历史）与 Agent 视角（会话内改动）各自保留，目录行可暂存/取消暂存。交互与性能：`/sidebar/api/fs.tree` 实测 **22.8ms → 3.8ms**（10k 条目，readdir 一次取回 + 只为 cap 建行 + 小写比较排序 + 1.5s 目录级缓存，由写操作与 fs-watch 失效），新增批量路由 `fs.trees`（挂载/刷新的 N+1 请求变 1 个），右键菜单打开不再重列目录、行不再随 git 轮询重渲染。修掉「在侧边打开」没有效果（原来只写未展开的底部工作台，现按承载面分流到宿主 `openResource(preferNewPane)` 真正分栏）。

- ⚠️ **行为变更（安全相关）**：**删除工作区路径检测**——插件 fs 路由（tree/read/write/rename/remove/mkdir/媒体/HTML/upload/archive）不再做包含性检查，可读写宿主用户能访问的任意路径（仅受 OS 权限约束），`workspaceFence` 设置与围栏提示一并移除。
- 🧩 抽出可复用的全局组件与共享 store（`IconButton` / `Chip` / `SectionHeader` / `Notice` / `ConfirmDialog` / `StatusBadge` + 共享 git 状态 store），皮肤契约（`tests/theme.spec.ts`）继续守护；ZIP 打包器自研（无第三方依赖）并修掉非 latin1 文件名的下载头 500（RFC 5987）。
- 🐞 同时修掉：关闭文件后返回文件树时展开状态被重置（原生承载面的展开集合原先按 tab 记录，现改为**每会话状态**的投影）。

### v0.22.1

> 📦 **正式版**（npm `latest`）：仅支持 **DSH 0.1.7-rc.1+**（peer 下限 `^0.1.7-rc.1`，CI 钉 `@deepseek-ai/dsh@0.1.7-rc.1`）——**支持线不变**，0.21.1 / 0.22.0 的用户直接升级即可；**DSH 0.1.6-alpha.2 及更早请继续固定 v0.19.1**。这是一次补丁版：两个缺陷在真机上可稳定复现，而当时的单元测试**全绿**。

- 🐛 **`files` 接管 id 被孤儿化 → `native register files error: … already registered` 刷屏 + 文件树落到宿主空态（需刷新页面才恢复）**（社区 issue #770 / #771 / #766）。根因链由官方桌面壳日志逐字确认（`desktop.frontdesk.log` 2026-09-27 15:51:39.338）：客户端条目替换（插件市场更新 / Plugins 页禁用→启用 / HMR 重打）期间，插件 teardown 逐个注销内置描述符 → `service.notify()`（同步内联）驱动 `sync()` 在**已经 inactive** 的插件上下文上运行；清理循环把**不是描述符**的 `files` 接管释放后又**在同一轮里重建**它——`tabs.register` 建在**宿主**上下文上（宿主上下文仍活着）因此照样取走 id，紧随的 `ctx.slots.inject` 建在插件上下文上抛 `cannot create effect on inactive context`，`live.set(FILES_KIND, …)` 永不执行，disposer 丢失 → 该 id 在**整个页面生命周期内不可再注册**。修复（社区 PR #777，@yanzhaohui1999）：① 清理循环**跳过 `FILES_KIND`**——接管的寿命只由编辑器类型的 `wantsFiles/hasFiles` 开关与 seat disposer 决定；② **任何在宿主取走 id 之后失败的注册都回滚释放**该 type 与已建好的槽位，失败只留一个「下次通知可重试」的状态，绝不留下无处释放的 id；③ teardown / 清理循环逐个安全释放（一个释放抛错不再中断其余）。
- 🐛 **macOS 桌面版窗口拖拽「拖一次就失效」并且双击标题栏缩放也失效**（issue #772）。插件宿主是直挂 `body` 的子元素，宿主的 `html[data-platform=darwin] body > :not(#root) { -webkit-app-region: no-drag }`（选择器含 id，只有 `!important` 能压过）命中它，而 app-region **无视 `pointer-events`**——铺满视口的面板层把下面每条 `[data-window-drag]` 拖拽带一起抵消。修复（社区 PR #773 合并；随后 #786 补齐）：`[data-dsh-better-sidebar]`、`[data-dsh-panel-host]`（`> *` 保持 `no-drag`）与放大视图 `.mermaidModal` 用**中性值** `-webkit-app-region: initial !important` 退出计算——`initial` 的计算值 `none` **不**扣减拖拽区，而字面量 `none` 不是中性值（它计算成 `no-drag`）；交互弹层（`.selectionPopup`、`FloatingWindow`、`AnchoredPopover`）**不**加 `initial`，否则按下会变成拖窗（重演 #103/#111）。
- ✅ **守护**：`tests/native-registration.spec.ts` 把两条不变量钉在注册表的**事件日志**上（在未修复代码上 4/4 红，且「失败后仍能重新注册」不再是非判别断言）；槽位失败判据改为 `name::key`，让 `registerSlots` 的**部分回滚**释放路径真正被执行；新增**部署级回归门** `tests/e2e/native-reload.e2e.ts`（`utimesSync` 已安装的 `lib/client.js` → 页面内条目替换 → 断言无 `native register … error`、无诊断条、`files` 接管重新可用；npm 0.22.0 上连续 3 次运行全红、修复版连续 3 次全绿（该用例只有 1 个 test，重复跑三次））。拖拽契约由 `tests/panel-host-css.spec.ts` 在 Linux 的 `pnpm test` 里钉形状（无 macOS runner），并由挂载 lane 的**真实级联探针**按宿主规则读计算值（面板宿主/放大视图在未修复产物上都判红）。
- 📐 **基线不变**：`@deepseek-ai/dsh-*` 仍钉 `0.1.7-rc.1`，peer 下限 `^0.1.7-rc.1`；无公共 API / 契约 / 词典 / chunk 改动。事故记录与「为什么否决 #766 的吸收方案」见 [docs/plans/2026-09-28-native-files-takeover-reload-leak.md](./docs/plans/2026-09-28-native-files-takeover-reload-leak.md)。
- 🧪 **验证**：`pnpm test` 122 files / 1293 passed / 9 skipped；`pnpm test:mount` 与 `DSH_CMD=… pnpm test:mount:aggregate` 绿；打包产物里 `app-region:initial!important` ×2、`no-drag` ×2。

### v0.22.0

> 📦 **正式版**（npm `latest`）：仅支持 **DSH 0.1.7-rc.1+**（peer 下限 `^0.1.7-rc.1`，CI 钉 `@deepseek-ai/dsh@0.1.7-rc.1`）——本版没有动支持线，0.21.1 的用户直接升级即可。**DSH 0.1.6-alpha.2 及更早仍请固定 v0.19.1**。主内容是把任务管理页从「子代理拓扑」重做成**工作流图**，并在随后几轮里按真机反馈打磨；期间 DSH 0.1.7 删掉了 Agent Teams 的 Remote 方法，团队与后台任务两个数据面随之改写。

- 🧩 **任务管理页 = 工作流图（全新主显示模式）**：会话树渲染为分层节点 + 贝塞尔连线的画布——拖拽平移、滚轮缩放到光标、内容包围盒居中适配（双击背景重新适配）、右下角控制条（图/树切换 + 折叠开关 + 缩放 + 适配）。**经典缩进树保留**（键盘可导航），两种模式共享同一个视图模型，折叠状态与团队富化不会视觉漂移；默认视图走设置里的偏好。
- 🃏 **双段式节点卡**：上段 = 类型徽章（主代理 / 子代理 / 成员 / 工作流 / 已完成聚合）+ 相位徽标 + 名称 + 元信息；下段小条 = 状态点 + 状态词 + **主 Agent 同款合并活动行**（并发工具按类别归并 + 计数 + 最新在跑那条的细节，措辞直接取宿主 `chat` 命名空间的词条）+ 已完成节点的折叠 chevron。运行中小条从左到右**完整扫过**（1.5s，令牌渐变，`prefers-reduced-motion` 下关闭）。卡片 8px 圆角、只用上段极淡底色表达层级、当前会话用加粗 accent 描边。
- 🔀 **工作流 run 入图**：宿主侧从 `tool-workflow/*` 会话事件折叠出 run（与官方 workflow-run 面板同一批事件），run 挂在发起代理下、成员 agent 重新挂到 run 节点下并按相位分框、同色相位徽标；catalog 里没有的成员用 run 自身数据合成占位节点，所以跑完的 run 仍能看到它的成员。
- 🗂 **折叠分两组，各自说清自己是什么**：`✓ N 已完成`（已完成 + 出错，失败会单独报 `出错 N`）与 `N 个待命`（跑完一轮、随时可被叫起来的 teammate）是**两行**；**手动 chevron 永远有效**（不设阈值），**自动聚合**只在「待命成员 ≥3」时收空闲成员——1~2 个待命成员就是这个团队的工作集，而且它们的卡上会挂任务行。聚合卡名字行写「前两个名字 + `+N`」，点聚合全部展开。
- 🪟 **两个常驻浮动窗**（抽出可复用的 `FloatingWindow`）：后台任务输出与共享任务详情/编辑都在其中——可拖拽、可四边拉伸、内容区自滚动、只靠关闭按钮或 Escape 结束时消失（外部点击、失焦、锚点离屏都不关）。任务窗把窗口余量交给描述区（编辑态交给多行输入框），拉大窗口是给内容更多空间而不是留白；动作行固定在 footer，长描述不会把按钮推出视野。
- 👥 **Agent Teams 任务板（实验层）**：团队成员富化到对应节点上、常驻任务条列出成员与共享任务；任务状态机跟随宿主（待办 → 认领 → 进行中 → 完成 → 重开）+ 改派 / 编辑 / 两击删除，CAS 过期修订单独提示（别人改过 → 已刷新）。**成员活动由 `subagents.live` 的 running 叠加**，不是在客户端猜。
- 🔄 **后台任务改读宿主客户端服务**：0.1.7 的 web profile 挂载客户端 `ctx.jobs`（推送 roster + 非消费输出流 + kill），插件因此删掉自建的 `jobs.list` / `jobs.output` / `jobs.kill` 三条路由与事件回放镜像，也彻底不碰模型 `job_output` 游标（宿主把这层约束变成了能力）。输出改在常驻浮动窗里流式显示并尾随，代理数 ≥ 8 时抽屉自动折叠。
- 🛠 **DSH 0.1.7 的两处数据面重写**：① 团队读——0.1.6 的 `agentTeams.remoteView` 三个 Remote 方法被上游删除，插件改为读 Lead Session 的 **`agentTeam` Session projection**（与 `subagentCatalog` 同源、推送式），删掉 `teams.view` 路由与 5 秒轮询；写路径保留两条路由（`createTask` / `updateTask`），拒绝从「返回联合」变为「抛 `TeamError`」，`TEAM_TASK_STALE_REVISION` 映射成 409 `team-conflict`。② 后台任务——见上一条。**修掉的真实故障**：0.1.7 上团队条从来不渲染（路由报 `remoteView is not a function`，页面静默无提示）。
- 🐛 **真机抓到的四个缺陷**（单测都绿的）：
  - 逐节点折叠按钮点了没反应——它被**自动**折叠的守卫卡住了（`isAutoFoldable` 要求非成员且是叶子），而按钮是**手动**触发，现在两种触发各有各的守卫；
  - 「待命」的卡片**从来不画**折叠按钮（chevron 的渲染条件写死成「已完成/出错」），现在「不在执行」即提供；
  - 认领任务后标签变「阻塞」——`ready` 的语义只是「待办且无未完成 blocker 可认领」，对所有非 pending 任务都是 false，现在收敛成唯一规则 `taskBlocked/taskStatusLabel/taskTone/taskDotState`；
  - 任务窗「完成」在队列中的任务上必失败——宿主状态机要求先认领，动作行现在跟随状态。
- 🎨 **窄屏与手机设置**：卡片/行距/字号按原生右侧栏的窄宽重新定档（内容包围盒居中、缩放夹取、平移边界、相位框配色、连线 stub 加粗、卡片高度预算重算）；设置页新增**手机**分组——窄屏（≤768px）时新任务页不再自动弹出、任务管理页默认走树状图。
- 📐 **基线**：`@deepseek-ai/dsh-*` 钉版与支持线**不变**（0.1.7-rc.1，peer `^0.1.7-rc.1`）。新增词条若干（含 `teamTaskClaim` / `tasksFoldIdle` / `taskWindowCreate` / `tasksStateProvisioning` 等）×20 份词典；设计文档见 [docs/plans/2026-09-14-tasks-graph-workflow-teams-design.md](docs/plans/2026-09-14-tasks-graph-workflow-teams-design.md)、[2026-09-27-tasks-graph-polish.md](docs/plans/2026-09-27-tasks-graph-polish.md)、[2026-09-27-floating-window-mobile-settings.md](docs/plans/2026-09-27-floating-window-mobile-settings.md)、[2026-09-27-agent-teams-dsh-0.1.7-adaptation.md](docs/plans/2026-09-27-agent-teams-dsh-0.1.7-adaptation.md)（含实施偏差与已知限制）。

### v0.20.0（开发线，**从未发布**）

> 🚫 **这一版没有发布到 npm**（npm 上 `latest` 仍是 v0.19.1）：它原本是 0.1.6-alpha.2 线的正式版，开发完成后被 0.21 线直接取代，所以下面这些变更实际随 **v0.21.1** 一起发布。原本的定位：仅支持 **DSH 0.1.6-alpha.2+**（peer 下限 `^0.1.6-alpha.2`，CI 钉 `@deepseek-ai/dsh@0.1.6-alpha.2`）。**这是一次破坏性变更版**：0.1.5-rc.* 用户请固定 `dsh-better-sidebar@0.19.1`。适配记录见 [docs/plans/2026-09-21-dsh-0.1.6-alpha.2-adaptation.md](docs/plans/2026-09-21-dsh-0.1.6-alpha.2-adaptation.md)。

- 🖥️ **终端交给 DSH 内置**：DSH 0.1.6 自带右列终端（`ui-sidebar-terminal`），所以插件删掉了整套自研终端——`pty-manager` / `agent-pty` / `pty-deps` / 8 个 `terminal_*` 工具 / xterm 视图与字体链接 / 跨会话固定终端，以及 `node-pty` 依赖、它的 `allowBuilds` 放行与安装脚本的 `-Repair` 模式。**注意**：模型因而失去跨调用持久的终端（只剩一次性 `bash` / `pwsh`）；上游 `@deepseek-ai/dsh-tool-terminal` 未被内置 bundle 挂载，需要时请自行在 profile 里启用。
- 🌐 **浏览器视图让给内置**：插件删掉 `BrowserView` / 沙箱状态条 / 嵌入性探测（含宿主 `browser.probe` 路由）与两个只配置自家 iframe 的设置项；**保留**聊天与界面的外链接管（按协议分流是宿主没有的能力），目标改为 DSH 内置的 `browser` tab 类型。
- 🧩 **产物行交回宿主**：DSH 0.1.6 把 `conversation.chat.turnTail` 从 chain 改成 list（上游有意让多个插件**追加**而非互相替换），插件原来的接管只能与内置产物卡重复，因此整体删除；点击行为不变（内置走宿主 `openFile` → 本插件编辑器）。代价是失去轮尾那一个「在文件树中显示」入口（树内右键仍在）。
- 🐛 **修复两个静默破坏**：`SidebarRightGuideEntry.id` 变成必填后，缺 id 会让**整个原生承载面静默空掉**（抛在 `ctx.inject` 回调里被吞）；`turnTail` 改 list 后原注册直接抛错、产物行失效。两处都已修好并加测试守护，同时补了注册失败的上报口。
- 🎨 **空白面板卡片对齐内置卡风格**：`.paneCard` 改用 DSH 指南胶囊那套配方（0.5px l4 描边 / 24px 圆角 / layer-1 填充 / 56px 下限 / 14×20 内边距），并加测试守护其几何、令牌化配色，以及不复制上游那套**未定义**的 `--dsw-alias-bg-l1/-l2` 拼写。
- 📐 **基线**：`@deepseek-ai/dsh-*` 全部钉 `0.1.6-alpha.2`，`dsh-code-runtime` 整包消失已移除，`diff` / `simple-icons` 作为 primitives 的新裸 import 提升进 devDependencies；`ui-primitives` 本版三处破坏（`IconSendOutline16` 下线、`TerminalBlockLabels.noExitCode` 新增、`ConnectionIndicator.reconnectLabel` 移除）同步适配。

### v0.19.1

> 📌 **正式版**（npm `latest`，无 prerelease 后缀）：钉版推进到 **DSH 0.1.5-rc.2**（npm `next`），**peer 下限仍是 `^0.1.5-rc.1`**——rc.2 的上游 delta 里没有任何触及本插件的面（零 `packages/api|host|session|agent` 变更，真实代码改动只有消息反馈弹窗、产物卡片 CSS 与 `CodeFileIcon` 的 SVG 数据拆分），因此 rc.1 用户无需升级 DSH 即可用本版。DSH 0.1.5-alpha.2 用户继续用 **v0.19.0-alpha.1**；0.1.2-rc.1 稳定线继续用 **v0.18.1**。

- 🎯 **适配 DSH 0.1.5-rc.2**：devDependency 钉版、CI 挂载车道与 `SIDEBAR_SERVICE_VERSION` 同步到 rc.2；插件侧**零代码改动**（上游 delta 未触及本插件，逐文件核对见 [docs/plans/2026-09-10-dsh-0.1.5-rc.2-adaptation.md](docs/plans/2026-09-10-dsh-0.1.5-rc.2-adaptation.md)——300 个变更文件里绝大多数只是各包 `package.json` 的版本号单行）。
- 🎨 **文件图标（#611）与内置 Tab 图标改为彩色**（#531 + #594 合并，实现按 rc.2 重做）：
  - **文件/文件夹图标走 DSH 官方图形**：回退链末端是宿主 `ui-primitives` 的 `FileTypeIcon`（48 类官方全彩代码/配置图形 + markdown/图片/PDF/Office/视频/文件夹的类目色板），插件**不再自带扩展名表，也不再需要图标懒加载 chunk**——`#429` 那份 563 条彩色数据与 `lib/client-file-icons.js`（255 kB）连同 `fileIconTheme` 设置开关一并删除，彩色就是唯一形态（核心 bundle 因此只增 10 kB）。
  - **新增对外 `registerFileIcon` API**（能力 `'fileIcons'`）：按扩展名（`exts`）、精确文件名（`names`）、目录名（`folderNames`）注册自己的图标，优先级降序、同级按注册序；**注意**：宿主分类器覆盖任意路径，所以注册 `exts: []` 的 catch-all 会接管所有未具体命中的行。
  - **内置 tab 图标彩色**：文件 / 文件变动 / 任务管理 / 侧边对话 / 终端 / 浏览器 六个类型与 diff 视图的 glyph 换成彩色版本（颜色全部来自 `--dsw-alias-*` 令牌，皮肤照旧全覆盖）。
  - **原生右侧栏的 tab 芯片也带图标**：宿主的 tab 定义没有 icon 字段，但 `sidebar.right.pane.tab.title` 槽就是芯片内容——插件在该槽渲染「图标 + 标题」（编辑器 tab 带路径时显示该文件的图标），glyph 为 `aria-hidden`，芯片可访问名不变。
- 🛠 **CI 修复一：Windows lane 的真实超时**。`ci-windows` 在 2026-09-09/10 窗口内红了 8 次，其中 6 次是真起进程的用例撞上 vitest 默认 5000ms：`tests/agent-pty.spec.ts`（真起 PowerShell + ConPTY）与 `tests/install-powershell.spec.ts`（冷启 `powershell.exe` 实测 12.1s）现在各自声明 30s 预算，且 `vitest.config.ts` 的全局 `testTimeout` 从默认 5000ms 提到 **15s**（第一次真实 Windows 跑又在**第三个**文件上翻车：`tests/git.spec.ts:85` 耗时 9607ms——三个文件同一个根因，逐文件加超时是打地鼠）；`waitForTranscript` 的内层轮询预算从 5000ms 降到 15s，**内层预算必须小于外层**（原先是同一个 5000ms，结构性必然超时）。`ci-windows` 的 `Test` 改跑 `pnpm test:windows`（`--maxWorkers=2`），在 2 核 runner 上不再让真起进程的 spec 互相抢占。
- 🛠 **CI 修复二：挂载车道的 npm 安装**。`plugin-mount` 的 `npm install -g @deepseek-ai/dsh@<ver>` 曾 4 次失败（2 次 `ETARGET`、2 次 `JavaScript heap out of memory` exit 134）：钉版自身的传递依赖是浮动 `^` 范围，上游**分阶段发布**预发布版时（rc.2 于 09-10 的 14:43–14:57 逐包上线）npm 会组出 rc.1/rc.2 混合 peer 图（3062 条 ERESOLVE）。现在钉一个**已完整发布**的 rc.2（修 ETARGET）并加 `NODE_OPTIONS=--max-old-space-size=4096`（修 OOM）。中途试过 `--legacy-peer-deps`，被真实 CI 否掉：它跳过的正是全局安装必须提供的 peer，`dsh-app-boot` 在 boot 时 require 的 `@deepseek-ai/cordis-plugin-group` 是 peer 而非 dependency，加了它 CLI 直接 `ERR_MODULE_NOT_FOUND`。

### v0.19.0

> 📌 **正式版**（npm `latest`，无 prerelease 后缀）：本版仅支持 **DSH 0.1.5-rc.1+**（peer 下限 `^0.1.5-rc.1`，CI 钉 `@deepseek-ai/dsh@0.1.5-rc.1`）。DSH 0.1.5-alpha.2 用户请继续用 **v0.19.0-alpha.1**（npm `alpha` 标签仍指向它）；0.1.2-rc.1 稳定线继续用 **v0.18.1**。

**✨ 新功能**

- 📝 **新建标签页列表恢复可选说明**（#613）：DSH 0.1.5-rc.1 让 `SidebarRightGuideEntry.description` 回归（可选），插件随之恢复 `TabDescriptor.description`，六个内置类型各写回一条说明（原生指南的 文件 / 文件变动 / 任务管理 / 侧边对话 / 终端 / 浏览器 六行都带上它），`guideDesc*` 词条回到 20 份词典。**宿主的原生指南只在列出的条目 ≤ 4 条时渲染说明**（更长的列表是整列丢弃，不是截断），而插件默认贡献 6 个 guide 条目——因此默认组合下说明不渲染，只有在插件设置页关掉足够多的 tab 类型、把 guide 压到 ≤ 4 条时才会出现。未声明说明的条目仍是「图标 + 标题」单行（插件不补通用兜底句）。

**🐛 修复**

- 无。rc.1 相对 alpha.2 的 delta 很小（373 个变更文件，绝大多数是上游各包版本号、原生右侧栏预览 UI 打磨与测试快照），除上述说明字段回归（并附带上游 `files` 类型改用自己的彩色文件夹图标作指南字形）外，没有需要插件适配的变更。

**🧰 CI 与内部**

- 基线推进到 **DSH 0.1.5-rc.1+**（#613）：peer 下限、devDependency 钉版、CI 挂载车道与 `dsh.plugin.json` 的 `engines.dsh` 同步（rc.1 在 npm 上同时是 `latest` 与 `next`）。
- 明确未变、不必再核：全局主面板模型（`main` 槽 / `sidebar.panellist` / `ctx.layout` / 根级 `rightbar` + `rightbar.session`，插件仍不接入）、文件地址语法（`packages/util/workspace-path` 只动了版本号）、原生 tab 体宿主契约（`.paneBody` 仍是有确定高度的块级滚动容器）、core / agent / session / subagent 宿主 API 与 `ui-primitives` 导出面（仅 CodeBlock 渲染变化）。
- `@deepseek-ai/dsh-client-ui-primitives@0.1.5-rc.1` 仍不声明 `dependencies` 而 bundle 仍裸 import `anser` / `shiki` / `@shikijs/langs/*` / `mdast-util-*` / `micromark-*` / `katex`——上一版提升进 devDependencies 的那组包因此保留，不得回退。
- 真机验证（DSH 0.1.5-rc.1 + 插件 0.19.0）：门禁 `typecheck` / `lint` / `check:consumer-types` 全绿，单测 **124 files · 1296 passed · 9 skipped**，`pnpm peers check` 干净；挂载冒烟对真实 rc.1 **7 passed**（含 tab 体填充断言，以及新增的「指南 ≤4 条时说明才渲染」断言）；本地 3080 实测：guide 六行仍是「图标 + 标题」（6 > 4，说明按上游规则不渲染；上游把胶囊 `min-height` 从 48px 调到 56px），文件树点击 `AGENTS.md` 落到插件编辑器（CodeMirror 就绪），sidechat 输入框贴底（宿主盒 962px == 面板体 962px，composer 底边距 8px），底部工作台与中心列左右边完全重合，`pageerror` 0（控制台仅有第三方 `dsh-tauri-worktree` 的 `/api/dsh-worktree/attach` 500，与本次改动无关）。

### v0.19.0-alpha.1

> 🧪 **alpha 通道**（npm dist-tag `alpha`，安装 `dsh-better-sidebar@latest`）：本版仅支持 **DSH 0.1.5-alpha.2+**（peer 下限 `^0.1.5-alpha.2`，CI 钉 `@deepseek-ai/dsh@0.1.5-alpha.2`）。0.1.5-alpha.1 请继续用 **v0.19.0-alpha.0**；0.1.2-rc.1 稳定线用 **v0.18.1**（npm `latest`）。

**✨ 新功能**

- 🪟 **每个 tab 体都填满面板**（#609）：原生右侧栏的 tab 体宿主是「有确定高度的块级滚动容器」而非 flex 容器，此前插件各 tab 的根只写 `flex: 1`，在块容器里塌成内容高度——侧边对话的输入框因此贴不到面板底（转录一长就被推出可视区）。现在 native 适配层统一给每个 tab 体包一层 `height: 100%` 的列 flex 宿主，插件全部 tab（含第三方 `registerTab` 注册的 descriptor）恢复与底部工作台一致的填满语义。

**🐛 修复**

- 🧭 **跟随 DSH 0.1.5-alpha.2 的文件地址语法**：`fileAddressFor` 一律产出 session 作用域地址、绝对路径保留前导 `/`；`parseFileAddress` 改为前缀解析并忽略 `?`/`#` 后缀。
- 🪟 **底部工作台的中心列定位跟随 alpha.2 全局面板改动**：`conversation` 槽改为根级 `main` keyed 槽下的 `main.conversation`，定位器改认新 key 并跳过 `display: contents` 槽宿主（alpha.1 的旧 key 仍兼容）。

**🧰 CI 与内部**

- 基线推进到 DSH 0.1.5-alpha.2（#609）：peer 下限、22 个 devDependency 钉版、CI 挂载车道与 `dsh.plugin.json` engines 同步；`pnpm peers check` 干净（按 §3-9 补提 `dsh-session-persistence` 传递 peer）。
- **移除 `TabDescriptor.description`**：alpha.2 的原生指南条目不再渲染第二行（改为「图标+标题」胶囊），该字段与 6 个 `guideDesc*` 词条（20 份词典）一并下线；新建标签页的默认页改由注册表选（恰好 1 个指南条目则直接打开它）。

### v0.19.0-alpha.0

> 🧪 **alpha 通道**（npm dist-tag `alpha`，安装 `dsh-better-sidebar@latest`）：本版仅支持 **DSH 0.1.5-alpha.1+**（peer 下限 `^0.1.5-alpha.1`，CI 钉 `@deepseek-ai/dsh@0.1.5-alpha.1`）。0.1.2-rc.1 稳定线请继续用 **v0.18.1**（npm `latest`）。

**✨ 新功能**

- 🖥️ **接入 DSH 原生右侧栏**（#604）：右列改为 DSH 自己的右侧栏——插件的 7 个 tab 类型全部注册成原生 tab 类型 + 原生 tab 体；聊天里的文件打开统一走 `ctx.sidebarRight.openResource(dsh-resource://file/…)`；`editor` 类型以 `extension` 优先级认领文件资源（压过内置文本预览）并接管内置「文件」页 kind（注销即复位）；跨会话打开在目标会话未上屏时排队重放。
- 🧩 **退役插件自绘右侧面板与自由窗口**（#605）：右列归 DSH 后，插件只保留底部工作台（单分栏树、随会话持久化），开合按钮注册进 DSH 会话头 utilities 槽；浮窗 API（`floats` / `floatTab` / `dockFloat` / `raiseFloat` / 右键「移动到自由窗口」）、`features` 里的 `'floatWindows'`，以及 `openByDefault` / `defaultWidthPercent` / `changesDiffFloat` 三个设置项一并删除（旧持久化文档里的 `floats` 字段被忽略，不影响加载）。
- 🔗 **适配 DSH 0.1.5 宿主契约**（#603）：`assistant/chunk` 事件删除 → 实时增量改由 `agent/assistant-stream` 帧折叠（侧边对话转录的 `live` 字段）；`sessionPersistence.inspect` 删除 → 冷会话读取改走 `open(id,'read')`；会话头 `version` 用 `SESSION_FORMAT_VERSION`。

**🐛 修复**

- 侧边对话转录 / `jobs.output` 回放 / fork 继承等 8 处会话事件读取跟随 0.1.5 契约；自定义种子补齐 fork 标记对，避免继承父会话未领取的 inbox 输入。

**🧰 CI 与内部**

- 真机挂载冒烟门禁钉 0.1.5-alpha.1，e2e 增加「展开原生栏 → 经引导页逐个打开插件 tab 类型」的巡检；typecheck / lint / 单测 / 挂载车道全绿。

### v0.19.0（未发布）

- 🎨 **可选彩色图标主题**：设置页「文件 → 文件图标」可在**内置单色**与**彩色品牌图标**之间切换——彩色主题含 563 条规则（218 扩展名 + 197 精确文件名 + 148 目录名，如 `.tsx → React`、`package.json → npm`、`node_modules` 着色），数据在**懒加载 chunk**（`lib/client-file-icons.js`）里，只有选中时才下载，默认关闭时启动零开销。数据源自 [#429](https://github.com/omdsh-dev/DSH-better-sidebar/pull/429)（@fenter）。
- 🎨 **文件图标多样化 + 对外图标注册 API（[file-icons.tsx](./src/client/file-icons.tsx)）**：文件树与编辑器文件 tab 不再是单一 `VscFile`——markdown / 图片媒体 / PDF / JSON / 40+ 代码扩展 / 配置 / 数据库 / lock / 压缩包各有专属 glyph（VSCodicons 单色 `currentColor`，遵循皮肤契约），未知扩展回退通用图标。`ctx.betterSidebar` 新增 `registerFileIcon`（`features` 含 `'fileIcons'`）：按扩展名 / 精确文件名（`names`）/ 目录名（`folderNames`）注册自定义图标（彩色 ReactNode 亦可，颜色责任在注册方），`exts: []` 为全局默认（只兜内置 glyph 没认领的扩展，不吞掉内置多样性），保留扩展名 `'folder'` / `'folder-open'` 可换目录行图标；`fileIcon` / `folderIcon` 为权威解析器（完整回退链 + 逐工厂崩溃隔离），注册/注销即时生效。接入示例见[外部插件指南 §7](./docs/external-plugin-guide.md)。

### v0.18.1

> 📌 **正式版**（npm `latest`）：DSH 基线不变（**0.1.2-rc.1+**，peer 下限 `^0.1.2-rc.1`）——本版是 v0.18.0 之后的增量发布：变更面板预览能力增强、文件树可写，以及五项修复。

**✨ 新功能**

- 📄 **变更面板操作预览增强**（#499）：`.md` 阅读模式（含 mermaid 渲染）、`.html` 与 `.pdf` 内嵌渲染预览；diff 语法高亮扩展到 mjs/cjs/mts/cts、CSS/SCSS/Less、HTML/XML/SVG/Vue、GraphQL、JSONC/JSON5；新增**密钥脱敏**层（预览默认开启，面板头部可切换）
- 🗂️ **文件树重命名 / 删除**（#550）：行内重命名 + 确认式删除，右键菜单减重与子菜单视口钳制
- 🧩 **插件目录名与 shell 预设文案词典化**（#535）：跟随宿主语言

**🐛 修复**

- 🔀 **git diff 折叠上下文真实展开**（#576，修复 #577）：折叠行此前显示「n 行…点击展开」却点不动（`-U3` 裁剪使 gap 段没有行文本）；现按需经 `git.show` 拉取两侧完整内容切片填充，带加载 / 失败降级三态与请求去重；顺带修复该路由的 `rev:path` 寻址（此前恒返空）
- 💬 **侧边对话种子不再继承父会话未领取的 inbox 消息**（#562）：补 fork 标记对，消除「上下文很长时侧边对话先把之前的 User 消息发出去」的幽灵消息
- 🖼️ **Markdown 分栏渲染器内的本地图片**（#569）：改写为可访问 URL，不再 404

**🧰 CI 与内部**

- ESLint flat config 接入 CI 与 Makefile（#536）、Makefile 命令面规范化（#526）、e2e 脚本加固（#527）、共享组件测试工具收敛样板（#524）
- 重构：Sidebar.tsx 按关注点拆分（#542）、四处轮询习语收敛到 `use-polling`（#541）、删除 rc.7 宿主的 `__DSH_MODULES__` 回退路径（#540）、One Dark/Light 语法色板单源化（#534）、重复实现收敛与死代码清理（#525）

### v0.18.0

> 📌 **正式版**（npm `latest`）：本版仅支持 **DSH 0.1.2-rc.1+**（peer 下限 `^0.1.2-rc.1`）；不再支持 0.1.0-rc.8 ~ 0.1.1-rc.2——DSH stable 用户请固定安装 `dsh-better-sidebar@0.17.1`，停留在 0.1.2-alpha.x 的宿主继续用 `dsh-better-sidebar@latest`（v0.18.0-alpha.0）。

**✨ 新功能**

- 🌿 **「文件变动」统一 tab**（#475）：Git 视角（真 diff / 历史 / 暂存·提交·还原 / worktree·子仓库选择）与本轮文件视角（模型读/写/编辑实时追踪）双视角合一；统一 diff 渲染（改蓝配对 + 行内字符级高亮 + 语法着色 + 上下文折叠）、底部可拖拽预览面板、一键展开独立 diff tab
- 💬 **侧边对话渲染升级**（#486）：主对话级 Blocks 结构、turn 用量尾标、断线重连横幅
- ⚙️ **工作区路径围栏开关**（#458）：新增 `workspaceFence` 声明式设置键，工作区外路径 403 时错误面一键关闭并指引

**⚡ 性能**

- 🚀 **核心包 -45%**（#489）：19 个非中英词典 chunk 懒加载、渲染稳定化（转录行复用 / tree Sets / 批量 drag）、启动与轮询开销削减（单次 settings fetch、每 tick 单 git 进程）；新增 perf 测量 lane；顺带修复底栏拖拽把面板宽度泄漏进宿主布局、原生左栏突跳的 bug
- 📉 会话列重复 DOM 查询削减（#456）

**🐛 修复（节选）**

- ✏️ 编辑器 / Markdown：SSH 远程链接客户端打开（#522）、预览/编辑切换保持阅读位置（#467）、预览隐藏 YAML frontmatter（#394）、TOC 外点关闭与层级修复（#461）、@-引用保留 basename（#417）
- 💻 终端 / 平台：Windows 自定义 shell 解析（#503）、resize 失败容错（#428）、字体解析兜底等宽（#366）、WSL 会话 Linux 绝对路径（#455）、Windows Explorer reveal 保留选中（#508）
- 🗂️ 布局 / 状态 / 文件树 / 对话：桌面 shell 布局与侧卡片共存（#398）、窄屏自动激活不强制抽屉（#373）、自由窗口 id 恢复冲突（#385）、窗口聚焦自动刷新文件树（#469）、引用提示固定行尾（#509）、划选弹窗关闭与草稿插入锚定（#427）、折叠态开关组对齐（#361）、旧引擎滚动跳变兼容（#448）、旧版 Git worktree 列表（#454）

**🧰 CI 与内部**

- Windows CI 车道（#520）、Makefile 命令面规范化（#526）、e2e 脚本加固 + 聚合双挂载回归（#527）、共享组件测试工具收敛样板（#524）、重复实现收敛与死代码清理（#525）

**🌐 生态收录**

- 新收录 10+ 插件：dsh-better-sidebar-icons（#441）、dsh-sidenote（#451，原 dsh-sidechat #470）、dsh-github-workbench（#410）、dsh-bilingual-reader（#379）、dsh-server-deck（#413）、dsh-md-export（#405）、dsh-code-nav（#404）、dsh-suhuang-scroll（#392）、dsh-better-overleaf（#370）等（均含 18+ 语言 i18n 补齐）

<details>
<summary><b>历史版本（v0.12.0 – v0.15.2）</b></summary>

### v0.19.0-alpha.0（0.1.2-alpha.5 适配，未发布，内容并入 v0.18.0）

> 🧪 **alpha 通道**：本版仅支持 **DSH 0.1.2-alpha.x**（peer 下限 `^0.1.2-alpha.5`，npm dist-tag `alpha`）。该版本号当时未单独发布，内容已并入 **v0.18.0** 正式版；v0.19.0-alpha.0 这个号后来被 0.1.5 适配线复用（见上）。

- 🔗 **适配 DSH 0.1.2-alpha.5（npm 已发布，`alpha` dist-tag）**：CI 挂载门禁钉版、`dsh.plugin.json` engines 下限与 `@deepseek-ai/*` peer / devDependencies 基线升至 0.1.2-alpha.5（真机挂载冒烟 14/14 验证）。`dsh-client-locale` 上游停在 0.1.2-alpha.3 未发新版，其 peer 下限 / devDep 保持并天然兼容 alpha.5 运行时（`pnpm peers check` 零失配，无需新增提升传递 peer）。代码适配了 alpha.4 的兼容性标记改动——`Session.events` 属性移除，迁移到按需读 API `snapshotEvents()`（sidechat 转录 live 读、fork 继承、`jobs.output` 回放、subagent 活跃度共 8 处），新建线程 meta 中宿主已删的 `seedLength` 一并移除；alpha.4 其余变化（双向 `send_message`、自定义模型发现复用 Profile 请求头、`SessionSeq`/`SessionLogOffset` 强类型）与 alpha.5（升级启动修复）经核实不触及本插件其余表面。

### v0.18.1-alpha.0

> 🧪 **alpha 通道**：本版仅支持 **DSH 0.1.2-alpha.x**（peer 下限 `^0.1.2-alpha.3`，npm dist-tag `alpha`，安装 `dsh-better-sidebar@latest`）。该版本号未单独发布，内容已并入 **v0.18.0** 正式版。

- 🔗 **适配 DSH 0.1.2-alpha.3（npm 已发布，`alpha` dist-tag）**：CI 挂载门禁钉版、`dsh.plugin.json` engines 下限与 `@deepseek-ai/*` peer / devDependencies 基线升至 0.1.2-alpha.3（真机挂载冒烟 14/14 验证）。逐点核查了 alpha.2 → alpha.3 全部 117 个 commit：插件依赖的宿主契约（token 鉴权、斜杠 RPC、`MarkdownText` labels、`sidechat.events` 所依赖的事件流与持久化 API、`SettingsNamespaceInput`、`SUBAGENT_DESCRIPTOR_VERSION`（仍为 3）、`dsh-client-store`、profile 加载器、node-pty 钉版）均无变化，无需代码适配；alpha.3 的破坏性改动（`BeginSubmissionInput.mode` 必填、subagent 错误码改名 `attachment-invalid`、SQLite 持久化后端移除、投影 change feed 收紧为 identity-gated）经核实均不触及本插件。

### v0.18.0-alpha.0

> 🧪 **alpha 通道**：本版仅支持 **DSH 0.1.2-alpha.x**（peer 下限 `^0.1.2-alpha.2`，npm dist-tag `alpha`，安装 `dsh-better-sidebar@latest`）；不再支持 0.1.0-rc.8 ~ 0.1.1-rc.2——stable DSH 用户请用 v0.17.1（npm `latest`）。

- 🔗 **适配 DSH 0.1.2-alpha.2（npm 已发布，`alpha` dist-tag）**：CI 挂载门禁钉版与 `@deepseek-ai/*` devDependencies 基线升至 0.1.2-alpha.2（真机挂载冒烟 14/14 验证）。适配点：`dsh-settings` 移除运行时导出 `settingsNamespace`（命名空间改为编译期校验，宿主侧直接传常量）；`dsh-subagent` 描述符版本 2→3（由宿主包盖章，测试断言跟随 `SUBAGENT_DESCRIPTOR_VERSION` 常量）；`SessionEvent.ignorable` 恢复与 Remote 网关 `RemoteError` 封装经核实对本插件无破坏。
- 🐛 **修复 DSH 0.1.2-alpha.1+ 上侧边对话转录空白**：转录轮询此前仍走 alpha.1 已移除的 `ctx.connection.api`（错误被静默吞掉，tab 永远渲染空转录），现改由插件自有 `sidechat.events` 路由供给（活线程读内存事件日志、冷线程读会话持久化，`afterSeq` 增量拉取，[sidechat-routes.ts](./src/sidechat-routes.ts)）。
- 🧹 **删除对 0.1.1-rc.x 及更早的兼容层**：e2e 宿主 RPC 从点分/斜杠双方言收敛为斜杠单方言（token URL 必选，[host-protocol.ts](./tests/e2e/host-protocol.ts)）；`MarkdownText` labels 收敛为嵌套单形状（[markdown-labels.tsx](./src/client/markdown-labels.tsx)，不再双 prop 名）；peerDependencies / devDependencies / `dsh.client.inject` / chunk externals 白名单四处同步清除已消亡的 `@deepseek-ai/dsh-client-runtime`。

### v0.17.1

- 🔗 **DSH 0.1.2-alpha.1 适配（双版本兼容）**：DSH 0.1.2-alpha.1 的 Remote gateway、一次性 token 浏览器鉴权与 `MarkdownText` labels 契约变更已全量适配，插件在 0.1.0-rc.8 ~ 0.1.1-rc.2 与 0.1.2-alpha.1 上一致工作（后者经 GitHub tag 源码构建的真机挂载冒烟 14/14 验证；alpha.1 至今未发布 npm，CI 钉版已在 v0.18.0-alpha.0 升至 npm 发布的 0.1.2-alpha.2）。要点：`MarkdownText` 四个渲染点统一改走双形状 labels helper（[markdown-labels.tsx](./src/client/markdown-labels.tsx)），修复 alpha.1 上 markdown/mermaid 预览的 `reading 'code'` 崩溃；e2e 冒烟双协议化（token URL 换 cookie、`/api` 斜杠端点 + 按参数名包装 args，[tests/e2e/host-protocol.ts](./tests/e2e/host-protocol.ts)）；移除已在 0.1.2-alpha.1 消亡的 `@deepseek-ai/dsh-client-runtime` peer

### v0.16.1

自 v0.16.0 以来的全部更改：

**🐛 修复**

- 🧊 **Git 面板卡死 + 重启死循环**（[#376](https://github.com/omdsh-dev/DSH-better-sidebar/pull/376)，修复 [#369](https://github.com/omdsh-dev/DSH-better-sidebar/issues/369)）：开启「源代码管理」面板可能整页冻结、重启后自动恢复冻结状态且无法退出——三层无上限操作叠加所致，现已全部设界：**① status 截断**——`git status --untracked-files=all` 响应上限 2000 条（超限置 `truncated`，面板显示截断提示，对齐 `fs.read` 截断语义；worktree 变更计数同步有界），海量未跟踪文件不再冻结浏览器主线程；**② 仓库发现限界**——cwd 非 Git 仓库（如家目录）时不再对每个可见子目录串行无界探测：探测超时 30s→5s、子目录探测上限 200 个、并发请求共享同一次扫描并按 60s TTL 缓存，家目录不再引发 `git rev-parse` 进程风暴；**③ 重置逃生通道**——带 `?dsh-sidebar-reset` 打开页面即丢弃持久化布局（含共享宽度）从默认布局启动，即使原页面已卡死也能自救，移除参数后恢复持久化；`statusTruncated` 文案同步全部 19 个词典

### v0.16.0

自 v0.15.2 以来的全部更改：

**✨ 新功能**

- 🪟 **自由窗口**（[#354](https://github.com/omdsh-dev/DSH-better-sidebar/pull/354)）：把标签栏的任意 tab（内置或插件注册）**拖到主会话区域**——会话列出现虚线提示浮层，松开即成为悬浮窗口（默认 390×780，手机竖屏比例，创建时按视口钳制后居中于松点）；窗口支持头部拖动移动、右下角 SE 缩放（≥320×200）、点击任意处置顶、头部右键「回到侧边栏 / 关闭」、X 走 `closeTab` 正常关闭生命周期（释放终端等）；拖到侧边栏 pane 上时该 pane 高亮、松开即**停靠**合并回该 pane；`floats` 随会话持久化（刷新原样恢复，宽容 sanitize + 几何钳入视口）；服务语义：`features` 新增 `'floatWindows'`——`openTab` 的 dedupe/id 聚焦命中浮动 tab = **置顶窗口**（不重复开、不展开面板），`closeTab` / `activateTab` 对浮窗正常关窗 / 置顶并照常触发回调，浮窗内 tab `visible` 恒 true，agent 终端 reconcile 覆盖浮窗；tab 内容复用常规渲染、插件 tab 与 pane 完全同契约；附带文件二级页面 8px 网格间距规整（[设计文档](docs/plans/2026-08-23-free-window-design.md)）
- 📂 **模型主动打开（`sidebar_open` 工具）**（[#353](https://github.com/omdsh-dev/DSH-better-sidebar/pull/353)）：侧边栏新增全局设置 `agentOpenTools`（**默认关闭**），开启后向模型注入**一个**工具——模型可在调用方会话的侧边栏打开本地**文件**（editor tab，按 path 去重）、**文件夹**（全窗树窗口，以该目录为根，`meta.dir`）与 **HTTP(S) 网页**（browser tab，URL 预填）；关闭设置即注销工具并清空未投递队列，已打开 tab 保留；非激活会话的打开排队、下次可见时重放（`/sidebar/ws/agent-opens` 推送，同一 trust fence）；无新增公共 API、不改变 `BetterSidebarService`（[设计文档](docs/plans/2026-08-23-agent-open-tools-design.md)）
- 📝 **Markdown README 级内嵌 HTML + 目录大纲（TOC）**（[#360](https://github.com/omdsh-dev/DSH-better-sidebar/pull/360)）：Markdown 预览现在真实渲染**块级内嵌 HTML**——徽章墙 `<div align=center>`、`<details>` 折叠块内嵌 markdown、表格单元格 `<br/>`/`<sub>`/`<img>`、`<video>`/`<picture>` 全部经 DOMPurify 白名单消毒（`<script>` 等活性内容剥除、`<a>` 强制 `_blank rel=noopener`），本地媒体 src 重写为会话媒体路由；≥3 标题出现浮动**目录大纲**按钮，点击平滑滚动并自动展开折叠 `<details>`，HTML 段内标题同样收录；渲染器仍是宿主 `MarkdownText`（shiki / KaTeX / GFM 保留），纯 markdown（零 HTML）文档走原路径零回归（[设计文档](docs/plans/2026-08-24-markdown-html-toc-design.md)）
- 🌏 **第三语言覆盖（19 语言）**（[#339](https://github.com/omdsh-dev/DSH-better-sidebar/pull/339)）：接入可选 peer `@huanlin/dsh-plugin-better-locale`——ja / de / fr / pt / ko / ar / hi / id / tr / vi / th / ru / it / nl / sv / pl / zh-HK / zh-TW / zh-MO 全量词典（每种约 340 keys）；覆盖**借用 DSH 英文槽位**（DSH active=en 时生效，zh 下完全惰性、界面不混语言）；19 语言词典同时注册进 better-locale，外部 `ctx.locale.lookup('betterSidebar', key)` 调用者同样可拿覆盖文本；未安装时 `ctx.get('betterLocale')` 为 undefined、整段 no-op，zh/en 行为不变
- 🌿 **Git 多仓库选择 + linked worktree 变更发现**（[#326](https://github.com/omdsh-dev/DSH-better-sidebar/pull/326) [#285](https://github.com/omdsh-dev/DSH-better-sidebar/pull/285)）：会话 cwd 是工作区容器（非 Git 仓库）时自动发现直接子仓库并显示**仓库选择器**——status / 分支 / 历史 / diff / 暂存 / 提交 / 还原 / cherry-pick / 文件打开全部按所选仓库线程化；linked worktree 的变更发现与按工作树操作（含延迟分页响应的事务一致性），并拒绝过期 / 可修剪的 worktree 命令目标、对单库存取失败降级
- 🖥️ **浏览器本地回环允许清单**（[#365](https://github.com/omdsh-dev/DSH-better-sidebar/pull/365)）：新增侧边卡设置 `browserAllowedLoopback`（逗号分隔 host 或 host:port；裸 host 匹配任意端口、带有端口精确匹配）——显式信任的本地开发服务器（如 Vite）可导航，并额外获得 iframe `allow-same-origin` 令牌（模块 / HMR / fetch 管线需要真实 origin，否则白屏）；页面相对 GUI 与其他站点仍是跨源；服务端 `browser.probe` 镜像同一允许清单，本地服务器不再被误拒
- 📝 **编辑器 Vue + 28 种 legacy 语言语法高亮**（[#202](https://github.com/omdsh-dev/DSH-better-sidebar/pull/202)）：`.vue` 映射 `@codemirror/lang-vue`（template / script / style 按 `lang` 属性分派、`<style lang="scss">` 预处理器）；零新依赖用 legacy-modes 补齐 scss/sass/less/stylus/ruby/lua/perl/r/dart/scala/groovy/powershell/diff/protobuf/cmake/pug/tcl/haskell/clojure/erlang/julia/pascal/vb/vhdl/stex/objectivecpp；语言工厂抛错降级纯文本（console.warn），不再炸编辑器；`.v` / `.m` 跨语言歧义故意不映射
- 🔄 **编辑器预览刷新三件套**（[#215](https://github.com/omdsh-dev/DSH-better-sidebar/pull/215) [#228](https://github.com/omdsh-dev/DSH-better-sidebar/pull/228)，修复 [#167](https://github.com/omdsh-dev/DSH-better-sidebar/issues/167)）：文本预览新增**手动刷新**按钮；编辑保存后切回预览自动重载（dirty 时抑制，草稿不丢）；预览模式下保存成功边沿自动重载；移除自动轮询与 `fs.stat` 版本端点（后台 API 零流量）
- 🖼️ **Markdown 本地 / 相对图片**（[#292](https://github.com/omdsh-dev/DSH-better-sidebar/pull/292)）：`![alt](./img.png)`、`/cwd/img.png` 与引用式 `[id]: url` 目标重写为 `/sidebar/file` 媒体 URL（会话 cwd 边界不变）——预览不再只显示 alt 文本
- ➕ **推荐插件目录新增 ego-browser**（[#340](https://github.com/omdsh-dev/DSH-better-sidebar/pull/340)）：`@dsh-external/ego-browser` Agent 浏览器 Tab（会话侧边栏自动注册本机浏览器页，无 better-sidebar 时回退浮动浮窗）；描述词典 19 语言补全（[#371](https://github.com/omdsh-dev/DSH-better-sidebar/pull/371)）

**🐛 修复**

- 🛒 **DSH 市场受管安装兼容**（[#338](https://github.com/omdsh-dev/DSH-better-sidebar/pull/338)）：移除 `peerDependencies` 里的公开版 `cordis`（市场预览硬拒依赖字段出现 `cordis`，optional 无效）——npm 包满足 [dsh-community-market 安装规范](https://github.com/anywhere-labs/deepseek-harness-desktop/blob/master/dsh-community-market/docs/install-and-uninstall.zh.md)，dshfind / 1024Store 目录里的条目重新获得 `repository_backlink` 验证目标，可直接从 Desktop 市场受管安装
- 🔤 **类型基底迁移到 `@deepseek-ai/cordis`**（[#338](https://github.com/omdsh-dev/DSH-better-sidebar/pull/338)）：`Context` = 真实 vendored cordis Context 与结构化服务面的**交集**，`ctx.betterSidebar` 类型合并改挂 `@deepseek-ai/cordis`，公开版 cordis 不再被依赖。**消费者迁移**：`import type { Context } from 'cordis'` 改为 `import type { Context } from '@deepseek-ai/cordis'`（`import type {} from 'dsh-better-sidebar'` 的类型合并方式不变）；未使用该导入的插件无影响
- 🧩 **插件树内 `ctx.betterSidebar` 读取全面修复**（[#357](https://github.com/omdsh-dev/DSH-better-sidebar/pull/357)，修复 [#356](https://github.com/omdsh-dev/DSH-better-sidebar/issues/356)）：npm 安装的 DSH 0.1.1-rc.x（web bundle）下侧边栏页面每次加载即崩（`cannot get property "betterSidebar" without inject`）——26 处内部直读 `ctx.betterSidebar` 改走 `ctx.get('betterSidebar')`（root reflect store 解析，不受 fiber 链影响）；外部消费者 `inject: ['betterSidebar'] + ctx.betterSidebar` 契约不变
- 🔐 **文件 API 会话工作区边界**（[#345](https://github.com/omdsh-dev/DSH-better-sidebar/pull/345)，修复 [#328](https://github.com/omdsh-dev/DSH-better-sidebar/issues/328)）：`fs.tree / fs.read / fs.write` 的 workspace 越界访问修复；媒体、HTML 预览与上传统一 real-path 符号链接校验；新增绝对路径 / 符号链接 / 上传 / 嵌套 Git 会话回归测试
- 🪟 **面板宿主层级与视口裁剪**（[#330](https://github.com/omdsh-dev/DSH-better-sidebar/pull/330) [#278](https://github.com/omdsh-dev/DSH-better-sidebar/pull/278)，修复 [#277](https://github.com/omdsh-dev/DSH-better-sidebar/issues/277)）：面板宿主层 z-index 40→25——低于 DSH cordis 动态插件面板 30，工作台不再遮挡 cordis 清单 / 审批面（AppFrame 20 之上、100+ 浮层之下）；宿主 `overflow: hidden` 裁剪视口边缘，收起的面板不再把文档撑出双向滚动（实测 `scrollWidth` 2289→1672 / `scrollHeight` 1280→1032，任意皮肤）
- 📐 **布局推挤加固**（[#310](https://github.com/omdsh-dev/DSH-better-sidebar/pull/310) [#130](https://github.com/omdsh-dev/DSH-better-sidebar/pull/130) [#180](https://github.com/omdsh-dev/DSH-better-sidebar/pull/180)）：对话列补 `min-height: 0` + `overflow: hidden` + `overflow-wrap: anywhere`（长不可断 URL / OAuth 链接不再把 composer 与左侧设置按钮挤出视口）；layout-push effect 拆「仅设置 + 仅卸载移除」并按 `panelOpen` 门控宽度 push——右栏关闭时拖底部高度不再挤压对话区、松手瞬间不再整页右铺再回弹；`useLayoutEffect` 消除跨 paint 全宽闪帧；松手 flush 最终帧 + `centerRect.right` 同步提交；底部高度按 `viewportHeight - PANEL_MIN` 封顶；拖拽手柄拖动中不再高亮
- 📱 **移动端无会话状态说明 + 1px 溢出修复**（[#254](https://github.com/omdsh-dev/DSH-better-sidebar/pull/254)）：无会话时开关改用 `aria-disabled` 保持不可执行语义、同时允许触摸 / 键盘聚焦显示「选择一个会话以使用侧边栏」提示；panel 改 `border-box`——移动端 `100vw` 含左边框，不再产生 1px 横向溢出
- 📏 **侧边栏宽度跨会话共享**（[#36](https://github.com/omdsh-dev/DSH-better-sidebar/pull/36)）：面板宽度是布局偏好而非会话内容——「最后一次拖拽胜出」写入全局 `dsh-sidebar:v1:width`，缓存会话切换与新建会话即时跟随；无全局键（首次运行 / 旧会话）时行为逐字节不变
- 🧹 **会话删除立即关闭该会话终端**（[#130](https://github.com/omdsh-dev/DSH-better-sidebar/pull/130)）：新增 `PtyManager.closeSession()` + 订阅 DSH `session/disposed`——删除会话不再等 30s 重连宽限到期（agent 终端由 agent 生命周期管理，不受影响）
- 🔍 **文件名搜索跳过噪声目录**（[#342](https://github.com/omdsh-dev/DSH-better-sidebar/pull/342)）：`node_modules` / `.pnpm-store` / `.yarn` / `.turbo` / `.next` / `dist` / `build` / `coverage` 等黑名单（小写不敏感，`.git` 仍跳）——超大依赖树不再耗尽 10 万访问预算提前 `truncated`，`docs/` 等后序目录里的真实文件能搜到；不引入 `.gitignore` 语义，保持「文件名查找」
- 📝 **mermaid 全局错误渲染抑制**（[#341](https://github.com/omdsh-dev/DSH-better-sidebar/pull/341)）：开启 `suppressErrorRendering`——非法图表不再把大错误 SVG 注入 `document.body`；组件级错误回退与源码展示保留
- 🖥️ **终端 Nerd Font 图标字体回退**（[#190](https://github.com/omdsh-dev/DSH-better-sidebar/pull/190)）：starship / powerlevel10k 提示符的补充平面 PUA 图标（Nerd Fonts v3 Material 图标集）不再显示豆腐块——`withIconFontFallbacks()` 为胜出的基础字体追加 Nerd Font 图标族（插入首个通用族之前、按族名去重、过滤 CSS 全局关键字、不列彩色 emoji 字体）
- 🌐 **HTML 预览 UTF-8 声明**（[#193](https://github.com/omdsh-dev/DSH-better-sidebar/pull/193)，修复 [#170](https://github.com/omdsh-dev/DSH-better-sidebar/issues/170)）：`/sidebar/html` 响应带 `charset=utf-8`（无 `<meta charset>` 的中文片段不再乱码），保留原始文件字节
- 🧪 **trust-fence Origin 改按 hostname 比较**（[#182](https://github.com/omdsh-dev/DSH-better-sidebar/pull/182)）：Edge 151 把非默认端口 loopback 页面的 Origin 序列化为无端口形式——`http://127.0.0.1` 对 `Host: 127.0.0.1:3080` 不再 403（对齐 DSH 官方网关栅栏）；不同 hostname / opaque null origin 仍拒绝
- 🪟 **「在文件夹中显示」改为资源管理器揭示**（[#94](https://github.com/omdsh-dev/DSH-better-sidebar/pull/94)）：不再把目录当文件开进编辑器（`"..." is a directory`）——`revealInExplorer` 切到资源管理器 tab、面板折叠时自动展开、展开父目录并高亮滚动到本轮产出文件；产物行数据改读引擎 Turn deliverable（与 ui-deliverables 同源）
- 🖱️ **面板拖动布局闪烁**（[#180](https://github.com/omdsh-dev/DSH-better-sidebar/pull/180)）：右侧栏关闭时拖底部高度不再左移挤压对话区；松手瞬间不再整体右铺再回弹
- 🖥️ **PowerShell 安装脚本修复**（[#47](https://github.com/omdsh-dev/DSH-better-sidebar/pull/47)）：远程入口统一为「下载脚本 → 移除 UTF-8 BOM → 内存执行」，`-Version` / `-DryRun` 参数在 Windows PowerShell 5.1 下恢复生效（BOM 解析不再吃掉首行 `param(...)`）；安装前校验 `pnpm --version`（主版本 <10 时明确报错并以退出码 1 结束，不再写一半 profile）
- 🔄 **浏览器嵌入探测 GET 兜底**（[#69](https://github.com/omdsh-dev/DSH-better-sidebar/pull/69)）：HEAD 响应同时缺 CSP 与 X-Frame-Options 时回退 GET 重试一次——阿里云百炼等只在 GET 回头发嵌入策略的站点不再显示误导性「拒绝连接请求」，而是正确显示「该站点拒绝嵌入」面板 + 「在浏览器中打开」
- 🔧 **git 源安装修复 `unrun` devDependency**（[#336](https://github.com/omdsh-dev/DSH-better-sidebar/pull/336)）：tsdown 0.22 经 `unrun` 加载配置而 pnpm 11 不自动装 peer——git-hosted 安装的 `prepare` 不再报 `Failed to import module "unrun"`（npm tarball 不受影响）
- 🍃 **`ctx.effect` 严格化顺手修了 4 处**：拦截注册失败时 effect 体返回 `undefined` 改为 no-op disposer（vendored cordis 的 effect 契约要求返回 disposer，返回 `undefined` 属非法形状）

### v0.15.2

自 v0.15.1 以来的全部更改：

**✨ 新功能**

- 🗂️ **文件树「在应用中打开」子菜单**（[#334](https://github.com/omdsh-dev/DSH-better-sidebar/pull/334)）：文件树右键菜单新增「在应用中打开 >」子菜单——内置打开方式（资源管理器显示/选中、VS Code、Cursor、Zed），每行右侧图钉可固定为右键菜单顶层直达项（再点取消）；配置可选 SSH host 后 VSCode 系条目改用 `vscode-remote/ssh-remote+<host>/<path>` 协议打开，本地专用条目自动隐藏；支持自定义编辑器（名称 + URL 模板 `{path}` + 是否 VSCode 系，配置入口在 Files 卡片齿轮弹窗）。打开动作经新宿主路由 `POST /sidebar/api/open.external`（argv 数组 spawn，无 shell 注入）（[设计文档](docs/plans/2026-08-22-open-with-menu-design.md)）
- 📑 **Tab 右键菜单**（[#331](https://github.com/omdsh-dev/DSH-better-sidebar/pull/331)）：页签右键提供「关闭 / 关闭其他页签 / 关闭左侧页签 / 关闭右侧页签」，作用范围为当前 pane（标签组），无可关对象时置灰；仅打开菜单、不切换激活页签；批量关闭逐条走既有 `onClose` 路径，生命周期完整
- 📄 **Diff 文件默认折叠**（[#270](https://github.com/omdsh-dev/DSH-better-sidebar/pull/270)）：改动文件头部改为可访问的展开/折叠控件；识别出的源文件默认展开，测试 / 文档 / 生成文件 / lockfile 与未知类型默认折叠；保留现有 500 行上限
- 📖 **README 更新**：特性巡礼改为表格展示（每行两张图，节省空间）；社区补全微信群 / QQ 群二维码（[#325](https://github.com/omdsh-dev/DSH-better-sidebar/pull/325)，QQ 群 577011007）

**🐛 修复**

- 🪟 **空分栏清理**（[#268](https://github.com/omdsh-dev/DSH-better-sidebar/pull/268)）：持久化的 split pane 在临时 diff tab 被清理后遗留全尺寸空分栏——`sanitizeState` 现在同时修剪空的 split leaf，并修复修剪后的失效激活 pane 指针；整个工作台为空时保留唯一空 pane
- 🖥️ **Windows 下隐藏 Git 子进程窗口**（[#301](https://github.com/omdsh-dev/DSH-better-sidebar/pull/301)，关闭 [#124](https://github.com/omdsh-dev/DSH-better-sidebar/issues/124)）：`runGit()` 统一加 `windowsHide: true`，仓库状态轮询与操作不再闪现控制台窗口（其他平台行为不变）
- 📁 **未跟踪文件夹内文件差异**（[#242](https://github.com/omdsh-dev/DSH-better-sidebar/pull/242)）：`git status` 从 `--untracked-files=normal` 切换为 `--untracked-files=all`——新文件夹内每个文件独立成行、可正常加载差异（修正 `fs.read` 报 "is a directory"，与 VSCode 默认行为一致）
- ⚡ **开关/拖拽每帧 React 重渲染消除**（关闭 [#315](https://github.com/omdsh-dev/DSH-better-sidebar/issues/315)）：centerRect 改 ref + 底栏 DOM 直写（零 React 渲染）；TabContent memo（显式比较器）；新增 frame-batcher 对 Divider/dock 拖拽按帧合并；拖拽期跳过无意义 locate。4x CPU 节流 A/B：开关 >17ms 帧 collapse 19→6 / expand 24→4~6，p95 21ms→15ms；拖拽不变（非回归）

### v0.15.1

自 v0.15.0 以来的全部更改：

**✨ 新功能**

- 💬 **侧边对话 Codex 风格转录重构**（[#314](https://github.com/omdsh-dev/DSH-better-sidebar/pull/314)）：转录改为**折叠行**——工具调用 / 思考 / 上下文注入统一为安静的单行 chrome（chevron + 标签 + 单行参数摘要，展开为 hairline 缩进正文，无卡片无填充），流式标签与创建 shimmer（shimmer = 生成中）、失败工具 danger、`prefers-reduced-motion` 停帧；**首条问题不再被边界提示吞掉**——上下文注入与首问拆分交付（边界 + 快照经 `agent.inject` 排队、问题唤醒驱动），转录把注入映射为可折叠注入行、真实用户消息（**含首问**）渲染为用户气泡，旧线程的首问同样拆分为独立气泡
- 📖 **README 重写**：功能导览（逐特性实机截图）、用户视角 DSH 兼容徽章、简化安装流程（`add` → `approve-builds` → `add`、node-pty 安全构建、粘贴到 DSH 安装提示）、插件生态 28+ 与分类折叠展示

**🐛 修复**

- 🖥️ **终端跨会话切换保活**（[#323](https://github.com/omdsh-dev/DSH-better-sidebar/pull/323)）：切到其他会话不再被当作瞬时掉线——客户端卸载时发送 `park` 控制帧，主机跳过 30s 重连宽限倒计时；切回会话（`open()` 取消 parked）或显式关闭恢复正常生命周期；agent 终端保持无限期存活
- 📂 **文件树上传遮罩不再拦截 Tab 拖拽**（[#317](https://github.com/omdsh-dev/DSH-better-sidebar/pull/317)）：拖拽 Tab（重排 / 跨 pane split）经过资源管理器时不再弹上传遮罩、不吞事件——统一按 `dataTransfer.types` 含 `Files` 门控（与面板宿主 shield 一致），Tab 正常落下；OS 文件拖拽行为不变
- 💬 **子代理自动展开去抖**（[#314](https://github.com/omdsh-dev/DSH-better-sidebar/pull/314)）：Side Chat 线程创建不再误弹任务页——0→N 触发 500ms 重臂并对实时快照按原基线重评估，标题过滤器识别线程后才放行；真实子代理依然自动激活任务页（宽屏展开侧边栏，窄屏只准备 Tab、不强制展开抽屉）

### v0.15.0

自 v0.14.0 以来的全部更改：

**✨ 新功能**

- 💬 **侧边对话(beta) Tab**（[#286](https://github.com/omdsh-dev/DSH-better-sidebar/pull/286)）：Codex 风格的侧边线程，**每个对话一个独立 Tab**——子会话继承主会话完整上下文（已完成回合 + 未回答消息 + 进行中回合的 assistant 输出与工具调用，以「interrupted」冻结标记诚实继承）；同组合创建（同 preset / provider / model）复用前缀输入缓存；线程对主会话列表不可见、零子代理目录噪音；线程内可持续追问（重启后自动冷恢复）；一键「保存为新会话」提升为顶层会话（[设计文档](docs/plans/2026-08-20-sidechat-tab-design.md)）
- 📤 **文件窗口上传**（[#239](https://github.com/omdsh-dev/DSH-better-sidebar/pull/239)）：头部「上传文件 / 上传文件夹」按钮 + 拖放上传（拖到树区 = 工作区根，目录行 = 进该目录，文件行 = 进其所在目录，对齐 VSCode）；上传时全屏模糊进度弹层（文件级进度 + 取消 / Esc）；上传中按钮禁用、成功后文件树自动刷新
- 🧩 **桌面兼容四选项**（[#284](https://github.com/omdsh-dev/DSH-better-sidebar/pull/284)）：位置兼容模式改为**主行下拉**——**自动检测**（默认，保守：仅使用标准的 Window Controls Overlay 几何，32/36px 等各壳差异自动跟随、最大化/还原实时更新，网页环境零修改）/ **DSH官方Web**（显式零适配）/ **壳兼容方案**（内置预设，手动启用；只收录 issue/PR 中出现过且 100+ star 的壳，命中环境带「已检测」提示）/ **自定义方案**（自定义 CSS + 下移距离）。旧版本已有兼容配置的用户自动落到自定义方案；交互控件统一退出桌面拖拽区（`no-drag`）；底栏推挤锚点复合选择器双保险（`[data-pane]` 与 `:has(> [data-slot])`）
- 🎛️ **设置页 UI/UX 现代化**（[#300](https://github.com/omdsh-dev/DSH-better-sidebar/pull/300)）：侧边卡片二级设置入口改为卡片底部「功能设置」设置条（替代右下角隐形齿轮，可发现性提升）；协调双色启用态（brand 激活强调 + success 绿勾选徽标）；全部颜色仍为 `--dsw-alias-*` 令牌派生，皮肤体系自动跟随
- ➕ **推荐插件目录新增**：`dsh-docs-panel` 全局文档面板（[#230](https://github.com/omdsh-dev/DSH-better-sidebar/pull/230)）、`dsh-flowglass`（[#261](https://github.com/omdsh-dev/DSH-better-sidebar/pull/261)）、`dsh-git-forge` 与 `dsh-ssh-tunnel`（[#204](https://github.com/omdsh-dev/DSH-better-sidebar/pull/204)）、`dsh-turn-review`（[#102](https://github.com/omdsh-dev/DSH-better-sidebar/pull/102)）

**🐛 修复**

- ⚡ **子代理页实时预览批量接口**（[#298](https://github.com/omdsh-dev/DSH-better-sidebar/pull/298)）：旧实现每个 running 子代理独立轮询 `subagents.history`，host 侧每次触发全量子代理枚举形成 O(N²) 放大、多子代理并发时页面卡顿——改为单个批量接口 `subagents.live`（一次枚举整棵子代理树）+ 客户端单轮询、单在途请求；展示逻辑与文案不变
- 🖱️ **拖拽中断 / 快速释放不再回滚**（[#249](https://github.com/omdsh-dev/DSH-better-sidebar/pull/249)，关闭 [#247](https://github.com/omdsh-dev/DSH-better-sidebar/issues/247) [#248](https://github.com/omdsh-dev/DSH-better-sidebar/issues/248)）：中断 / 快速释放提交最后已知位置；HMR 后中心列重定位兜底（修复热更新后底栏空白）
- 📐 **推挤变量挂载期持续有效**（[#259](https://github.com/omdsh-dev/DSH-better-sidebar/pull/259)，修复 [#258](https://github.com/omdsh-dev/DSH-better-sidebar/issues/258)）：拖拽松手后底边栏不再闪全宽
- 🔧 **适配 DSH 0.1.1-rc.1 / rc.2（@next）**（[#297](https://github.com/omdsh-dev/DSH-better-sidebar/pull/297) [#305](https://github.com/omdsh-dev/DSH-better-sidebar/pull/305)）：无代码逻辑改动
- 🔒 **上传链路安全加固**（[#239](https://github.com/omdsh-dev/DSH-better-sidebar/pull/239)）：`relativePath` 空段 / 绝对路径显式拒绝；临时文件唯一命名（并发上传互不干扰、崩溃不阻塞）；写流错误监听（磁盘失败不崩溃进程）；客户端错误码与服务端统一、413 本地化
- 🔐 **文件 API workspace 边界加固**（[#328](https://github.com/omdsh-dev/DSH-better-sidebar/issues/328)）：`fs.tree/read/write`、媒体、HTML 预览和上传统一按真实路径限制在会话 workspace 内，拒绝越界绝对路径与外链符号链接

### v0.14.0

> ⚠️ 本版起需要 DSH ≥ 0.1.0-rc.8。自 v0.13.1 以来的全部更改：

**✨ 新功能**

- 🖼️ **统一面板宿主注入重构**（[#232](https://github.com/omdsh-dev/DSH-better-sidebar/pull/232)）：面板/开关簇迁入 `[data-dsh-panel-host]` 固定含块层（`fixed inset-0 z-40`），免疫桌面套壳中间层 transform 对 fixed 含块的劫持；挂载自检（页面级 transform → `data-dsh-panel-host-degraded` 降级同步，按未修正几何判定、祖先变换消失才退出）；推挤锚点改 `#root [data-dsh-frame] > [data-pane="conversation"]` + `#root` calc 宽度防桌面壳加性溢出；chunk 激活重验证（HEAD+ETag 保留未变 chunk，5s 超时兜底 fail-open）；`visualViewport` 键盘 inset + `env(safe-area-inset-*)` 移动端适配
- 📂 **文件打开方式默认独立**（[#232](https://github.com/omdsh-dev/DSH-better-sidebar/pull/232)）：`editorExplorer` 默认从「合并」改为「独立」——新会话树点击 / 打开文件按路径**新开**文件 tab，无路径窗口即纯资源管理器；合并模式保留为可选手动开启
- 🖥️ **终端 shell / shellArgs 设置页可配**（[#232](https://github.com/omdsh-dev/DSH-better-sidebar/pull/232)）：终端卡齿轮二级页面新增「Shell 路径」「Shell 参数」两行配置（此前只能通过 `cordis.patch.yml` 配置）——设置页写入后对**之后打开的** UI 终端与模型终端（`terminal_create`）即时生效；留空保持 yaml → `$SHELL` / 登录 shell / `powershell.exe` 的既有解析顺序
- 🏷️ **设置页版本徽标**（[#232](https://github.com/omdsh-dev/DSH-better-sidebar/pull/232)）：侧边卡片设置页顶部新增 `DSH-better-sidebar v0.14.0` 身份徽标（版本与服务实例同步，由测试守护）
- 🔍 **添加插件目录搜索 / 分组 / 独立滚动**（[#232](https://github.com/omdsh-dev/DSH-better-sidebar/pull/232)）：为插件生态增长做准备——目录列表顶部加实时搜索（按名称 / id / 描述过滤），条目支持可选 `category` 分组渲染，列表独立滚动（弹窗不再随条目数无限增长）

**🐛 修复**

- 🧩 **rc.8 模块系统迁移**（[#232](https://github.com/omdsh-dev/DSH-better-sidebar/pull/232)）：rc.8 不再暴露 `window.__DSH_MODULES__` 页面全局（改由 `ctx.modules` 服务提供），懒加载 chunk 的外部依赖解析全面失效——client 注入 `modules` 服务 + 插件自有全局共享给 chunk 副本（终端 / 编辑器 / Mermaid 恢复正常按需加载）
- 🧩 **chunk 重验证屏障健壮性**（[#232](https://github.com/omdsh-dev/DSH-better-sidebar/pull/232)）：HEAD 重验证加 5s 超时兜底（路由挂起时 fail-open 重取，屏障不再可能无限期阻塞懒加载）；`resetChunks` 清挂起的重验证屏障
- 🖱️ **拖拽健壮性**（[#232](https://github.com/omdsh-dev/DSH-better-sidebar/pull/232)）：快速释放（浏览器合并 / 丢失 pointermove 突发）时提交最后已知拖动位置而非回退；`pointercancel` / 捕获丢失中断同样保留拖动结果；提交后立即重测中心列（消除底栏宽度中间帧抖动）；HMR 重激活后中心列重定位兜底（`<html>` 样式观察 + 底栏打开重测），修复热更新后底栏空白 / 输入框位移

### v0.13.1

**✨ 新功能**

- 📊 **Markdown 预览安全渲染 Mermaid 图表**（[#164](https://github.com/omdsh-dev/DSH-better-sidebar/pull/164)）：预览的 md 含 mermaid fence 时按需下发 `client-mermaid.js` chunk（~7MB，无 mermaid 文件零加载）；纵深防御渲染——`securityLevel: 'strict'` + `htmlLabels: false`（节点文字走真实 SVG `<text>`）+ SVG 注入前二次清洗（删 `foreignObject`/`script`/外来 HTML 元素、剥 `@*`/`on*`/`href` 属性）；点击图表在弹窗中放大（滚轮以鼠标为中心缩放、拖拽平移、工具栏与快捷键），深浅色跟随重渲、解析失败回退原码
- 🖥️ **终端 shell 与 shellArgs 可配置**（[#125](https://github.com/omdsh-dev/DSH-better-sidebar/pull/125)）：`cordis.patch.yml` 的 `better-sidebar.config` 可指定 `shell` / `shellArgs`（`shellArgs` 非空时完全替换默认参数；未配置维持自动解析 `$SHELL` / 登录 shell / `powershell.exe` 原行为），UI 终端与 agent 终端（`terminal_create`）同时生效；终端 tab 标题改用 shell 名（bash / zsh / powershell），内部标识改 UUID，同 shell 可开多个终端

**🐛 修复**

- 🔗 **聚合双挂载自动退让**（[#200](https://github.com/omdsh-dev/DSH-better-sidebar/pull/200)）：聚合包（如 dsh-web-ui-all）以独立条目 id 挂载同包时，`cordis.patch.yml` 的守卫表达式自动禁用自身 `better-sidebar` 行，不再重复注册 `/sidebar/api` 导致 `duplicate prefix route` 整个插件树启动失败（`dsh web` 崩溃）；独立安装行为不变
- 🔧 **适配 DSH 0.1.0-rc.7**（[#207](https://github.com/omdsh-dev/DSH-better-sidebar/pull/207)，修复 [#206](https://github.com/omdsh-dev/DSH-better-sidebar/issues/206)）：修复 DSH 主框架升至 rc.7 后选模型 / 发消息报 `agent-presets: refusing to compose an unscoped context` 的问题

### v0.13.0

**✨ 新功能**

- 📁 **文件窗口与资源管理器二合一**（[#151](https://github.com/omdsh-dev/DSH-better-sidebar/pull/151)）：新 `editorExplorer` 设置（编辑器卡齿轮）——文件 tab 增加路径输入框头部 + 可开关的右侧停靠文件树（每 tab 记忆展开/宽度，左缘拖拽调宽 160~480px，全局文件名搜索走 host `fs.search` 路由，预算封顶并跳过 `.git` / 符号链接目录）；独立模式（默认）树点击 / 输入框 Enter **按路径新开**文件 tab，合并模式**原地切换**当前 tab；新会话默认 seed 空文件窗口（`Files`）替代 explorer tab，无路径窗口在独立模式为纯资源管理器、合并模式为带 chrome 的空文件窗口；树右键提供「在新 Tab 中打开」「在侧边打开」（split）
- 🎛️ **声明式设置 select 行**（[#151](https://github.com/omdsh-dev/DSH-better-sidebar/pull/151)）：设置项新增 `type: 'select'`（`options` 支持 value/title/desc/icon，`multi` 多选存数组）；带图标的选项渲染大图标选项卡、收起态同样显示图标；`editorExplorer` 改为图标化下拉（合并 / 独立）；能力清单新增 `settingSelect`
- 🔀 **与 dsh-web-ui 家族右侧面板互斥**（[#181](https://github.com/omdsh-dev/DSH-better-sidebar/pull/181)）：读取 `aionui-panel` 设置命名空间的提供方选择——当选择「使用 aionui-panel」时，整个 better-sidebar（右侧栏 / 底部面板 / 浮动入口 / 各类接管）不再挂载；选择 DSH-better-sidebar（或未安装 aionui）时正常。设置页保存后实时生效（settings-document 推送），无需刷新

### v0.12.3

**✨ 新功能**

- 🎨 **皮肤兼容（令牌驱动）**：全面消费 DSH 设计令牌，与 dsh-web-ui 皮肤中心 10 款皮肤兼容，换肤自动跟随；终端/编辑器表面在透明/半透明玻璃值下回退不透明底色，文字不叠在皮肤背景上（[#110](https://github.com/omdsh-dev/DSH-better-sidebar/pull/110)，修复 #106 #105 #90 #60，附带 #52 #57 #92）
- 🗂️ **统一路径处理**：UNC 路径 / 软链接分类（目录软链接可展开、失效链接标红）、HTML 路由平台守卫（[#134](https://github.com/omdsh-dev/DSH-better-sidebar/pull/134)，#65 #67 #43 #79 #115）
- 🖥️ **终端 shell 可配置**：设置项自定义 shell，Windows 自动探测 pwsh（[#95](https://github.com/omdsh-dev/DSH-better-sidebar/pull/95)）
- 📝 **编辑器新增语言**：C# / Kotlin / Swift 语法高亮（[#120](https://github.com/omdsh-dev/DSH-better-sidebar/pull/120)）
- 🧭 **设置页导航图标**：设置页导航图标与布局优化（[#114](https://github.com/omdsh-dev/DSH-better-sidebar/pull/114)）
- ➕ **推荐插件目录新增**：`dsh-git-remotes`——Git 远程 Tab（分支/上游/ahead-behind、fetch 可 prune、ff-only pull、确认后才 push，不替换内置暂存/提交）（[#91](https://github.com/omdsh-dev/DSH-better-sidebar/pull/91)）；`dsh-video-preview`——视频内联预览（.mp4/.webm/.mov/.mkv/.avi 等，自带 /video 宿主路由支持 HTTP Range 206 拖进度条，不受 20MB mediaLimit 限制）（[#126](https://github.com/omdsh-dev/DSH-better-sidebar/pull/126)）

**🐛 修复**

- 🔧 **xterm 依赖迁移**：弃用的 xterm 迁移至 `@xterm/xterm`（Closes [#122](https://github.com/omdsh-dev/DSH-better-sidebar/issues/122)，[#128](https://github.com/omdsh-dev/DSH-better-sidebar/pull/128)）
- 📝 **Markdown 编辑器**：选区转对话弹窗恢复可用（[#24](https://github.com/omdsh-dev/DSH-better-sidebar/pull/24)）
- 🖼️ **Markdown 预览支持本地/相对路径图片**：预览 `.md` 时把指向本地文件的图片目标（相对/绝对路径、引用式 `[id]: url`）重写为 `/sidebar/file` 媒体 URL 并显示（此前仅绝对 http(s) 图片能渲染，相对路径只显示 alt 文本）
- 🐛 **node-pty 加载失败不再拖垮 server**（[#140](https://github.com/omdsh-dev/DSH-better-sidebar/issues/140)）：宿主半改为懒加载 node-pty，缺失时插件照常挂载，终端以修复提示横幅（可复制命令 + 重试按钮）呈现，agent 终端工具自动跳过
- 🧪 测试工程：单元测试拆分（#141）+ smoke 偶发失败修复

</details>
