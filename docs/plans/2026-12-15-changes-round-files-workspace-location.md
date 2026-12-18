# 文件变动 · 本轮文件 —— 「工作区内外」位置筛选（2026-12-15）

用户需求原文：文件变动 →「本轮文件」tab，新增工作区内外这个搜索项。本轮只出计划 + a2ui 交互稿，不改代码。

## 0. 一分钟结论

- **现状事实**：「本轮文件」（`src/client/changes/SessionLens.tsx`）现在有两层正交过滤——**范围**（会话维度：主会话/子孙/全部/仅此会话）和**类型**（读写编辑 chips）。但模型操作过的文件**分不清在工作区内还是工作区外**：v0.23.0 起插件删除了 fs 路由的工作区路径检测（模型可以读写宿主上任意路径），工作区外的操作（改别的项目、写 /tmp、动 dsh 配置）和项目文件混在同一棵树里，没有区分手段。
- **改法**：新增第三个正交维度**位置**——两枚 chip「工作区内 / 工作区外」插在类型 chips 之后（同一行，flex-wrap 已就绪）。判定是**纯字符串前缀比较**：`FileOp.path`（模型拼写原样）按会话工作区根 `scope.cwd` 词法解析后判断包含关系，不发任何 fs 请求、不加任何接口。
- **默认档 = 全部 = 现状行为，零回归**。`scope.cwd` 缺失时整行筛选项不渲染（防御，行为与现状一致）。
- 「工作区外」文件在「全部」档下额外带一枚「外」小徽标，一眼定位高风险操作。

## 1. 现状事实（代码位置）

| 组件 | 文件:行 | 现状 |
|---|---|---|
| 本轮文件视图 | `src/client/changes/SessionLens.tsx` | 范围按钮+弹层（:689-705）、类型 chips（:706-727）；两层过滤管线 `ops → scopedOps → filteredOps → groupByFile → buildSessionTree`（:230-335） |
| 路径口径 | `src/client/changes/ops.ts:26-27` | `FileOp.path` = 模型拼写原样：**相对或绝对路径** |
| 工作区根 | `src/client/changes/ChangesTab.tsx:529-530` | `const cwd = useSessionRoot(ctx, scopeSessionId)` 已存在，装进 `scope.cwd`，但 **SessionLens 的 props 里没有它**（:548-556 传参清单可证） |
| 放开路径的背景 | `docs/recent-updates.md:29` | v0.23.0 行为变更：删除工作区路径检测，fs 路由可读写宿主用户能访问的任意路径 |
| chips 布局 | `src/client/changes/changes.module.css:615` | `.filterRow { flex-wrap: wrap }` —— chips 加多自动换行，无需改布局骨架 |
| 徽标先例 | `src/client/changes/SessionLens.tsx:354-361` | `scopeSrcBadge`（来源会话短徽标）——「外」徽标镜像此模式 |
| 条件渲染先例 | `src/client/changes/GitLens.tsx:1319` | Git 历史路径筛选在 `isRepo && onPathFilterChange !== undefined` 时才渲染——位置筛选行同型条件（cwd 可用才渲染） |
| meta 持久化 | `src/client/changes/ChangesTab.tsx:129` | `ChangesMeta.sessionScope?: SessionScope` —— `sessionLocation` 镜像此模式（:553-555 patchMeta） |
| 词典锁 | `tests/locales.spec.ts` | 20 份词典 key 集合相等断言，自动守护新 key |

## 2. 设计

### 2.1 位置判定（新纯函数模块 `src/client/changes/op-location.ts`）

```ts
export type OpLocation = 'in' | 'out'
/** cwd 为空时调用方不渲染筛选行；本函数只在 cwd 非空时被调。 */
export function classifyOpLocation(path: string, cwd: string): OpLocation
export function locationCounts(ops: readonly FileOp[], cwd: string): { in: number; out: number }
```

判定规则（依序）：

| # | 规则 | 结果 |
|---|---|---|
| 1 | 绝对路径判定：POSIX `/` 开头；Windows 盘符 `/^[A-Za-z]:[\\/]/`；UNC `\\` 开头 | 进入 2-4 |
| 2 | 相对路径：按 cwd 做**词法解析**（逐段消化 `.` / `..`，纯字符串，不发起任何 fs 请求） | 解析出绝对形式 |
| 3 | 解析结果 === cwd，或以 `cwd + 分隔符` 开头 | `in`（工作区内） |
| 4 | 其余——含 `..` 逃出工作区的相对路径（如 `../my-gs/mac/index.md`） | `out`（工作区外） |
| 5 | Windows 路径（盘符/UNC）比较前双侧 lowercase；POSIX 大小写敏感；分隔符跟随路径自身平台风格（`\` 或 `/`） | 归一化 |

**已知限制（如实声明）**：不解析符号链接/真实路径（不读 fs）；判定只用会话工作区根，不涉 Git worktree。软链接在 cwd 下指向外部会被算作「内」——接受此近似，换来零请求零延迟。

### 2.2 UI：方案 A（推荐）—— 位置 chips，插在类型 chips 之后

- `filterRow` 末尾追加：一枚分隔竖线（新 css 类 `.filterDivider`，1px token 色）+ 两枚 Chip：`工作区内 · N` / `工作区外 · N`（复用 `Chip` 组件，计数同型）。
- **互斥单选**：点未选中的 chip → 切到该档；**再点已选中的 chip → 回「全部」**（不设第三枚「全部」chip，类型行已有全部语义，避免重复）。
- `.filterRow` 已是 `flex-wrap: wrap`（changes.module.css:615），chips 换行自动发生，布局骨架不动。
- **空态**：复用既有 `changesFilterEmpty`（「没有此类操作」），不新增 key。
- **cwd 缺失**（`useSessionRoot` 未就绪/老宿主异常）：整行位置筛选不渲染（与 GitLens pathFilter 的条件渲染同型），行为 = 现状。

### 2.3 备选：方案 B —— 「位置：全部 ▾」按钮 + 弹层

在范围按钮旁加第二个按钮，点开弹层三行单选（全部/工作区内/工作区外，各带计数），「工作区外」行下再列**外部根目录聚合行**（如 `/tmp` ×2、`../my-gs` ×1）。交互完全镜像范围弹层（Esc/外点关闭、radio 样式）。

| 维度 | 方案 A（chips） | 方案 B（按钮+弹层） |
|---|---|---|
| 入口形态 | 类型行尾部两枚 chip | 范围行第二个按钮 |
| 点击成本 | 一次点击到位 | 两次（开弹层→选项） |
| 信息承载 | 只有计数 | 弹层可列外部根目录聚合 |
| 头部空间 | 不占头部（占列表上方一行） | 头部更挤（侧栏窄） |
| 结论 | **推荐**：位置只有两档，chips 一次到位；弹层适合范围那种「多选项+富信息」场景，对两档过重 | 用户点名「不占行/要外部根目录聚合」时再换 |

### 2.4 过滤管线插入点

```
ops
 → [范围 scopePasses]        → scopedOps        （既有，SessionLens.tsx:230）
 → [位置 locationPasses]     → locatedOps       ← 新增一层
 → [类型 chips]              → filteredOps      （既有，输入从 scopedOps 改为 locatedOps）
 → groupByFile → buildSessionTree                （既有，不动）
```

- 类型 chips 的 `counts`（:336-340）输入从 `scopedOps` 改为 `locatedOps`——计数跟随位置过滤，与「范围先滤、chips 计数跟随」的既有口径一致。
- 位置 chips 自己的计数从 `scopedOps` 统计（不受类型筛选影响，同 `counts` 不受 filter 影响的口径）。

### 2.5 「外」徽标（建议做）

位置档为「全部」时，判定为 `out` 的文件在其折叠头与 op 行加一枚小徽标「外」（新 css 类，镜像 `scopeSrcBadge`，SessionLens.tsx:354-361）；`in` / `out` 档下不显示——整列表已同质，徽标变噪音。作用：默认档下不用切筛选也能一眼看到工作区外操作（往往是风险最高的那批）。

### 2.6 持久化

`ChangesMeta` 增加 `sessionLocation?: 'all' | 'in' | 'out'`（默认 `all` = 现状），经 `patchMeta` 持久化，重开 tab / 重载后恢复——镜像 `sessionScope` 的既有模式（ChangesTab.tsx:129、:553-555）。

## 3. 逐文件修改清单

| # | 文件 | 位置 | 改动 |
|---|---|---|---|
| 1 | `src/client/changes/op-location.ts` | 新增 | `classifyOpLocation` / `locationCounts` 纯函数 |
| 2 | `src/client/changes/SessionLens.tsx` | props（:157-180）、状态区、:324-340 管线、:706-727 chips 行、折叠头/op 行 | `workspaceRoot` / `initialLocation` / `onLocationChange` 三个 props；位置状态+过滤 memo；位置 chips + 分隔线；「外」徽标 |
| 3 | `src/client/changes/ChangesTab.tsx` | :84-129（ChangesMeta）、:548-556（传参） | `sessionLocation` meta 字段；传 `scope.cwd` 与回调 |
| 4 | `src/client/changes/changes.module.css` | 追加 | `.filterDivider` + 「外」徽标样式（token-only，theme.spec 约束） |
| 5 | `src/client/locales.ts` + 19 份 `locales-*.ts` | — | 3 个新 key（见 §5） |
| 6 | `tests/op-location.spec.ts` | 新增 | §2.1 判定表逐行 + cwd 空 + 尾分隔符 + Windows 大小写 |
| 7 | `tests/session-lens-tree.spec.tsx` | 增补 | 位置过滤/计数/互斥回 all/三方叠加/持久化往返/徽标显隐/cwd 缺失不渲染 |

## 4. 兼容与边界（非目标）

- **Git 视角 / 本轮提交 / 本轮 diff 三个视角不接位置筛选**（用户只点名「本轮文件」）。
- tab 徽标口径（`op-counts.ts`）不变：仍统计整棵树全部操作。
- 不新增任何宿主接口 / 网络请求 / fs 请求。
- 默认档 = 全部 = 现状行为；cwd 缺失时 UI 退回现状——零回归。

## 5. 文案（i18n，3 个新 key）

| key | zh | en |
|---|---|---|
| `changesLocationLabel` | 位置 | Location |
| `changesLocationIn` | 工作区内 | In workspace |
| `changesLocationOut` | 工作区外 | Outside workspace |

「全部」档不设 chip（点选中 chip 回全部），无需新 key；若改选方案 B 则补 `changesLocationAll`（全部 / All）。20 份词典同步，`tests/locales.spec.ts` key 相等断言自动守护。

## 6. 测试计划

- `tests/op-location.spec.ts`（新）：§2.1 判定表每行（POSIX 绝对/相对/`..` 逃逸/`./` 前缀/尾分隔符；Windows 盘符两种斜杠/UNC/大小写不敏感）+ cwd 空串防御。
- `tests/session-lens-tree.spec.tsx` 增补：两枚位置 chips 过滤正确；互斥再点回全部；计数口径（位置计数看 scopedOps、类型计数看 locatedOps）；位置×类型×范围三方叠加；meta 持久化往返；「外」徽标在全部档显示、单档隐藏；cwd 缺失整行不渲染且行为=现状。
- `tests/locales.spec.ts`：既有 key 相等断言自动覆盖新 key，无需新用例。

## 7. 实施顺序（两次同步 subagent 委派）

1. **纯函数层**：#1 + #6（独立可验证，无 React）。
2. **UI 层**：#2-#5 + #7；`pnpm typecheck` + 相关 vitest 全绿后收尾。

验收（实施轮执行）：真机 3081 冒烟——切两档、计数、三方叠加、刷新后恢复、「外」徽标、cwd 缺失退回现状。**部署遵守当前 0.3 兼容阶段闸门**：禁止写 3080 现役副本 `/app/cache/my/github/DSH-better-sidebar`，只允许 `/app/cache/tmp/dsh/3082/my/github/DSH-better-sidebar`。
