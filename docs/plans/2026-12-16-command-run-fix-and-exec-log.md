# 「命令」页修复无法执行 + 用户执行日志（执行中/输出/历史）

- 日期：2026-12-16
- 状态：**规划中**（manage 制定；实现委派 code-js；验证委派 tester-e2e测试 @3082）
- 现场约束：本阶段部署/安装只允许 `/app/cache/tmp/dsh/3082/my/github/DSH-better-sidebar`（3082 = DSH 0.3.0-rc.1，profile `web-new`，DSH_HOME=/app/cache/dsh/dsh_home_data/3082）；禁止部署/写入 3080 现役副本 `/app/cache/my/github/DSH-better-sidebar`；除 3082 外不重启任何 dsh。

## 需求（用户原话拆解）

1. **修复**：命令页配置好的自定义命令，点「运行」无法执行（要给出可感知的失败原因，不允许静默无反应）。
2. **执行日志**：用户在命令页手动触发的执行目前没有留下任何日志（现有「执行历史」tab 只收集 agent 的工具调用命令）。规划并实现用户执行日志。
3. **执行中 + 执行输出可见**：执行过程中能看到「执行中」状态，执行输出能看到（执行 tab 与执行日志两处都要）。

## 无法执行的排查线索（候选根因，逐一核对）

- `src/client/CommandsPageView.tsx:257-260` `canRun`：`webTerminals(ctx) === undefined` 或 `serviceOf(ctx)?.isTabEnabled(CMD_RUN_TAB_TYPE) !== true` 时按钮禁用/`mintRun` 直接 `return`（`src/client/CommandsPageView.tsx:376`）——**静默无提示**。在 0.3.0-rc.1 宿主上逐一对照 `webTerminals` / `serviceOf` / `isTabEnabled` / `openTab` 的真实形状（宿主源码：`/app/cache/dsh/runtime/dsh-0.3.0-rc.1/node_modules/@deepseek-ai/dsh/`），确认 0.3 适配后这些能力探测是否失效。
- `parkCmdRun` 一次性 seed + `openTab({type:'cmd-run'})` 在 0.3 的 hidden-tab `createTab` 路径是否仍被消费（`src/client/builtins/tabs.tsx:421-445`、`src/client/commands-open.ts`）。
- `CmdRunView` 注入链（`CMD_RUN_INJECTED_FIELD`）在 0.3 终端服务上的差异。
- 兜底要求：无论根因在哪，**能力缺席时按钮必须给出禁用原因提示**（tooltip/行内文案），不再静默。

## 用户执行日志方案

- **数据面**：服务端新路由 `commands.execLog`（append / update / list / clear，入参带 `sessionId`），行形状 `ExecLogRow`：`id`、`sessionId`、`source`（`command`｜`script`｜`rerun`｜`history`）、`name`、`commandline`、`workdir`、`startedAt`、`finishedAt`、`status`（`running`｜`ok`｜`fail`｜`stopped`）、`exitCode`、`outputTail`（≤4000 字符 + `truncated` 标记）。持久化走插件既有存储契约（plugin-settings 串行写队列），全局 blob + `sessionId` 标注，默认上限 200 条新→旧，超出丢最旧。
- **上报挂点**：`CmdRunView` 生命周期——注入命令即 append(`running`)，拿到 `exitCode` 即 update(`ok`/`fail`)，`stop` 即 update(`stopped`)；输出采集优先复用终端缓冲尾部（serialize 截尾），宿主无采集面则存「输出请进执行 tab 查看」占位，不阻塞主流程；上报失败静默降级（不打断执行）。
- **视图**：`CommandHistoryView`（「执行历史」tab）并入用户执行分区（来源筛选：agent 调用 / 用户执行），行显示状态徽标（执行中=进行中样式、退出码、时长）、输出预览（展开看全文）、「▶ 再次运行」沿用现有 mint 语义、支持清空日志。执行中的行随状态更新实时刷新（沿用 `useSessionOps` WS 帧，禁止轮询）。
- **执行 tab**：已有运行中徽标（`stateBadgeOf`）与输出终端，保持；补「停止」后的状态落格与输出可见性核对。
- **i18n**：新增 key 以 zh 为源，en与其余 locale key-set 相等；zh-TW/MO/HK 跟随 zh。
- **兼容**：保持 0.2.2-rc.5 与 0.3.0-rc.1 双线兼容（engines 现状不回退）。

## 测试

- 纯逻辑：`ExecLogRow` 归一化/截断/状态迁移/上限淘汰 spec。
- 视图：执行历史并入用户执行分区、状态徽标、再次运行契约、清空、失败降级 spec。
- `pnpm vitest run` + `pnpm typecheck` + `pnpm lint` 全绿（真实仓库内跑测试不编译）。

## 部署（本段允许范围）

1. 真实仓库修改 + git 提交（格式：`[auto] feat([侧边栏]): [命令页执行] [修复无法执行+用户执行日志] …`；第三行 `分支: main`；描述列表）。
2. 同步到 `/app/cache/tmp/dsh/3082/my/github/DSH-better-sidebar`（rsync，排除 `.git`/`node_modules`）。
3. 仅在该 3082 目录 `pnpm install --frozen-lockfile` + 构建 + 按 3082 现有安装方式装入 `web-new` profile（不碰 insert 配置、不碰 3080）。
4. 重启 3082 实例：`bash /app/cache/tmp/dsh/3082/restart-3082.sh`（仅 3082）。

## e2e（tester-e2e测试 角色，另派）

- ego lite 有头浏览器打开 `http://172.21.0.199:3082/mobile-auth?pin=123456ao-pin123456`。
- 流程：进命令页 → 新建自定义命令（如 `echo hello-dsh-cmd-e2e-<ts>`）→ 运行 → 验证执行中状态/输出/退出码 → 执行历史日志行核对（来源=用户执行、状态、输出）→ 再次运行。
- 全屏截图每一步，存 `/code/www/.dsh/tmp/e2e/pic`；发现 bug 走 修复→部署→复测 循环（同一 bug 上限 10 轮）。
