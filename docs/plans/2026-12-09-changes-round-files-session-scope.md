# 文件变动 · 本轮文件 —— 会话范围树状选择器（2026-12-09）

用户需求原文：文件变动 →「本轮文件」，增加树状结构选择：**主会话 / 所有子孙会话 / 全部**。本轮只出计划，不改代码。

## 0. 一分钟结论

- **现状事实**：`changes.ops` 路由（`src/index.ts:1530`）在宿主暴露存储会话头列表时，已经把「当前会话 + 全部子孙会话」的工具事件合并成一个时间窗（`src/changes-subtree.ts`）。但合并时只重编号了 `seq`，**丢掉了"这条事件来自哪个会话"**——前端「本轮文件」（`SessionLens.tsx`）拿到的是一锅混在一起的文件树，分不清哪些操作是谁做的。
- **改法**：合并窗口的每条事件补一个来源标记 `src`（来源会话 id，核心改动约 4 行）；客户端折叠时透传到 `FileOp`；「本轮文件」顶部加一行**范围选择器**——收起时是一个显示当前范围的按钮，点开是弹层：三个预设（主会话 / 所有子孙会话 / 全部，各带操作计数）+ 一棵真实会话树（**每个子孙会话逐行列出，不许合并成一个汇总数字**；每行带基本会话信息：标题、运行状态、操作数与类型分布、最近活动），点树节点可只看那一个会话。
- **默认「全部」= 现在的行为**。没有 `src` 的事件（单日志路径、旧宿主）一律视为主会话，完全向后兼容。

## 1. 现状事实（代码位置）

| 组件 | 文件:行 | 现状 |
|---|---|---|
| 宿主合并路由 | `src/index.ts:1530-1628` | `changes.ops`：子树模式逐会话读日志，`SubtreeEventPart` 带 `id`/`isRoot`，交给 `mergeSubtreeEvents` |
| 合并算法 | `src/changes-subtree.ts:125-159` | 只做 `seq := event.time` 重编号 + 排序 + 尾截断，**不带来源** |
| 事件线类型 | `src/context-types.ts:181-186` | `SidebarSessionEvent { type, seq, time, data }`，无来源字段 |
| 客户端折叠 | `src/client/changes/ops.ts:139-184` | `extractFileOps` 按事件折叠出 `FileOp`，**无来源字段** |
| 会话拓扑 | `src/client/subagent-lineage.ts` | 已有 `treeSessionIds`/`rootAncestor`/`countSubagentDescendants`，**没有嵌套树构造器** |
| 视图 | `src/client/changes/SessionLens.tsx` | 只有类型筛选 chips（全部/写入+编辑/写入/编辑/读取），无范围概念 |
| 标签页持有者 | `src/client/changes/ChangesTab.tsx:540-546` | 给 `SessionLens` 传 `ops`/`loadError`/`onPreview`/`selectedCallId`；meta 持久化模式见 `:371-377`（pendingMetaRef 累积补丁） |
| 词典锁 | `tests/locales.spec.ts:109,118` | 20 份词典 key 集合必须完全相等 |

## 2. 设计

### 2.1 范围定义

| 预设 | 内部值 | 语义 |
|---|---|---|
| 主会话 | `root` | 当前标签页会话（`scope.sessionId`，即事件树起点）自己的操作 |
| 所有子孙会话 | `descendants` | 树里除当前会话外的全部会话的操作 |
| 全部 | `all` | 两者合并（**默认值 = 现状行为**） |
| （弹层树节点） | `` `sid:${id}` `` | 仅那一个会话 |

命名说明：「主会话」指当前 tab 对应的会话。若用户把 tab 开在一个子会话上，`root` 就是那个子会话自己、子孙是它的下级——与宿主 `collectSubtreeIds(headers, sessionId)` 的子树起点一致。

### 2.2 数据层：来源标记

1. `SidebarSessionEvent` 增加可选 `src?: string`（来源会话 id；缺省 = 被请求的会话本身）。
2. `mergeSubtreeEvents` 复制事件时补 `src: part.id`。单日志路径（`src/index.ts:1575-1596`）不动——无 `src` 即主会话，旧宿主兼容。
3. `extractFileOps` 种子 `FileOp` 时带上 `event.src`；`FileOp` 增加 `readonly src?: string`。结果事件结算用 `{ ...op, ...patch }` 展开，`src` 自然存活。
4. 光标（时间刻度 `afterSeq`）、按 `(type, callId)` 去重、1 秒节流、4000 条窗口上限——**全部不变**，`src` 只是搭车的字段。

### 2.3 会话树数据（客户端）

`src/client/subagent-lineage.ts` 末尾新增：

```ts
export interface SessionTreeNode {
  id: string
  /** 会话显示标题（截断交给渲染层）。 */
  title: string
  running: boolean
  children: SessionTreeNode[]
}
/** 以 rootId 为根的 subagent-origin 嵌套树（排除 Side 线程；root 不在 feed 时返回 undefined）。 */
export function sessionTreeOf(byId, rootId): SessionTreeNode | undefined
```

防御：feed 外出现的 `src`（会话已搬移/未入列）不进树，聚合成一条「其他未入列会话」行，操作照常计入「子孙会话」与「全部」。

### 2.4 UI：SessionLens 范围选择器

- **收起态**：类型 chips 行上方加一行：`[▾ 范围：全部 · 126]`（按钮 = 当前范围名 + 该范围操作数）。侧栏窄，三个预设不做成第二排 chips，全部收进弹层。
- **弹层**（点开，浮层带 `--dsw-shadow-lv2`，token-only 配色）：
  1. 三个预设行（单选样式）：主会话 / 所有子孙会话 / 全部，右侧操作计数；
  2. 分隔线；
  3. 会话树：**树里每个会话（含每一个子孙）都各自占一行，逐个可见、逐个可点**——「所有子孙会话」是范围预设，但它涵盖的每个成员必须在树上单独出现，不得只给一条汇总；点击任一节点 = 仅该会话（`sid:` 值）；根行带「主会话」徽标；
  4. （条件出现）「其他未入列会话 · N」聚合行。
- **节点信息条（每行会话条必带的基本信息，2026-12-09 用户修订：至少要有标题）**：
  - **标题**（必有）：`displayTitle`，超长省略号截断，悬停 title 看全名；
  - **运行状态**：运行中（强调色圆点 + 脉冲）/ 已结束（灰点），数据来自会话列表 feed 的 `running`；
  - **操作数与类型分布**：该会话的操作总数 + 编辑/写入/读取分项计数（从 `ops` 按 `src` 过滤统计，与类型筛选同口径）；
  - **最近活动**：该会话最新一条操作的相对时间（取该 `src` 下最大 `op.time` 推导，不依赖 feed 时间戳）；
  - 信息来源只有两处现成数据（feed + ops），**不新增任何接口请求**；
  - 默认全展开；节点总数 > 30 时自动折叠第 2 层以下（折叠态不持久化，重开弹层回到全展开）；
  - 选中反馈：选「主会话」→ 仅根行高亮；选「所有子孙会话」→ 全部子孙行高亮（直观显示该预设覆盖谁）；点某节点 → 仅该节点高亮，预设区显示「仅此会话：<标题>」。
- **op 行来源徽标**：范围为「全部」或「子孙会话」、且该文件的操作来源不止一个会话时，折叠头与 op 行显示短会话标签（取树标题截断）；单一来源范围不显示，避免噪音。
- **与类型筛选的叠加**：范围先过滤 `ops`，类型 chips 的计数跟随当前范围重算（现有 `counts` memo 的输入从 `ops` 改为 `scopedOps`）。文件树构建 `buildSessionTree(groups)` 复用不变——折叠集合按路径键控，跨范围切换天然有效。
- **空态**：「子孙会话」范围为空（无子会话操作）时显示既有 Notice 空态文案（新 key）。

### 2.5 持久化与徽标

- `ChangesMeta` 增加 `sessionScope?: 'root' | 'descendants' | 'all' | `sid:${string}``，默认 `all`；经 `patchMeta` 持久化，重开 tab / 重载后恢复（镜像 `gitCollapsed` 的既有模式）。
- tab 条徽标（`op-counts.ts`）口径不变：仍统计整棵树的全部操作。

## 3. 逐文件修改清单

| # | 文件 | 位置 | 改动 |
|---|---|---|---|
| 1 | `src/context-types.ts` | :181-186 | `SidebarSessionEvent` + `src?: string` |
| 2 | `src/changes-subtree.ts` | :140-146（mergeSubtreeEvents 复制处） | 事件补 `src: part.id` |
| 3 | `src/client/changes/ops.ts` | :15（FileOp）、:150（base 种子） | `FileOp.src?`；种子带 `event.src` |
| 4 | `src/client/subagent-lineage.ts` | 末尾追加 | `SessionTreeNode` + `sessionTreeOf` |
| 5 | `src/client/changes/SessionLens.tsx` | props、顶部、`filteredOps` memo 前、渲染头部 | 范围状态 + 过滤 + 弹层 + 来源徽标 |
| 6 | `src/client/changes/ChangesTab.tsx` | :84（ChangesMeta）、:540-546（传参） | meta 字段；`sessionTree` memo；`initialScope`/`onScopeChange` |
| 7 | `src/client/changes/changes.module.css` | 追加 | 范围行 + 弹层样式（token-only，theme.spec 约束） |
| 8 | `src/client/locales.ts` + 18 份第三方词典 | — | 8 个新 key（见 §5） |
| 9 | 测试 ×4 | — | 见 §6 |

## 4. 兼容与边界

- 旧宿主 / 单日志路径：无 `src` → 一律主会话；「所有子孙会话」预设得到空列表 → 空态文案，不报错。
- 同一文件被主会话和子会话都操作：`groupByFile` 按路径合并为一行；来源徽标区分（§2.4）。
- 子会话在 feed 中未水化：树少一个节点，但操作计数与过滤不受影响（过滤只看 `src` 字符串）。
- **非目标**：本轮提交 / 本轮 diff 两个视角不接范围选择（用户只点名「本轮文件」）；tab 徽标口径不变；`ops-stream.ts` 的增量流（EditorHost 用）不动。

## 5. 文案（i18n，8 个新 key）

| key | zh | en |
|---|---|---|
| `changesScopeLabel` | 范围 | Scope |
| `changesScopeAll` | 全部 | All |
| `changesScopeAllLong` | 全部（主会话+所有子孙会话） | All (main + all sub-sessions) |
| `changesScopeRoot` | 主会话 | Main session |
| `changesScopeDescendants` | 所有子孙会话 | All sub-sessions |
| `changesScopeOnlyOne` | 仅此会话 | Only this session |
| `changesScopeMainBadge` | 主会话 | Main |
| `changesScopeUnknown` | 其他未入列会话 | Other unlisted sessions |
| `changesScopeDescendantsEmpty` | 子会话没有文件操作 | No file operations in sub-sessions |

20 份词典同步（`locales-*.ts`），`tests/locales.spec.ts` 的 key 相等断言守护。

## 6. 测试计划

- `tests/changes-ops.spec.ts`：子树合并事件带 `src=part.id`；单日志路径不带 `src`；`lastSeq` 行为不变。
- ops 折叠（既有 spec 内补 case）：`FileOp.src` 透传、结果结算后存活。
- `tests/changes-tab.spec.tsx`：三种预设过滤正确（含无 `src` 事件归主会话）；弹层渲染预设/树/计数；**树上每个子孙会话各自成行、节点信息条四要素（标题/状态/操作数分布/最近活动）齐全**；树节点点击进入 `sid:` 单会话；选中反馈（预设高亮对应行）；meta 持久化往返；来源徽标显隐；子孙空态。
- `tests/locales.spec.ts`：20 词典 key 相等（既有断言自动守护新 key）。

## 7. 实施顺序（三次委派，均为同步 subagent）

1. **数据层**：#1 + #2 + 宿主 spec（纯算法，可独立验证）。
2. **折叠与拓扑层**：#3 + #4 + 对应 spec。
3. **UI 层**：#5-#8 + 视图 spec；typecheck + 相关 vitest 全绿后收尾。

验收（实施轮执行）：`pnpm typecheck` + 相关 spec；真机 3081 冒烟——切三种预设、树弹层选单会话、刷新后范围恢复、来源徽标显示。部署按项目约定：3080 改完同步安装到 `/app/cache/my/github/DSH-better-sidebar/`；3081 部署到 `/app/cache/tmp/dsh/my/github/DSH-better-sidebar/`。
