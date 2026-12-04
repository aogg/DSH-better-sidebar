# 开始页「设置」入口指向插件设置页 + 全局设置新增任务管理自动打开开关

日期：2026-12-04　状态：已实现（客户端）

> 两条用户需求：① 侧边栏开始页分组块里的「设置」要打开**本插件自己的设置页**
> （与新会话底部那排插件胶囊里的「设置」一致）；② 在本插件设置页的「全局设置」
> 里给「任务管理自动打开」加一个开关（与任务管理卡片齿轮弹窗里的同名开关是同一
> 份偏好，两处联动）。

## 1. 背景与现状

- 插件设置页是 `settings` tab 描述符（`src/client/builtins/tabs.tsx`）→
  `SettingsPage` → `SideCardSection`；新会话主区底部胶囊的「设置」在 store 存在时
  打开页内 `StartSettingsPanel`（同一 SideCardSection、同一 store），这是需求 ①
  的参考行为。
- 右侧栏开始页的入口分组由 `src/client/native/guide-blocks.tsx` portal 替换宿主
  原生列表。它把已知 kind 映射到 `start-links.tsx` 的 `openStartLink`，其中
  `settings` 落到 `openSettingsEntry(ctx)`——那走的是**宿主设置壳**探测链
  （合成 `settings.open` 快捷键 + 点侧边卡片分区行），不是插件设置页。
- 「任务管理自动打开」偏好已存在：`prefs.autoOpenSubagent`（`src/prefs-shared.ts`、
  `src/client/prefs.ts`、`src/config.ts`，默认 true），消费点是
  `src/client/sidebar/use-host-feeds.ts`；当前唯一 UI 在 `subagent`（任务管理）
  卡片齿轮弹窗的声明式 toggles 里。

## 2. 已定决策（实现不得偏离）

1. **guide 的 `settings` tile 打开插件设置页**：把 `settings` 从
   `guide-blocks.tsx` 的 `START_LINK_KIND_OF` 里**移除**（不是改映射值），让它落回
   tile 的直通分支 `service.openTab({ type: 'settings' })`。理由：
   - 该分支本来就是「没有 hero 行映射的 kind 直通 service」，`settings` 正是
     「hero 行语义（宿主设置壳）与本页语义（插件设置页）不同」的唯一分歧点；
   - `openStartLink('settings')` 的旧行为必须**原样保留**：开始页「设置」胶囊在
     store 缺席时走它，设置卡片头的「打开宿主设置」按钮也走 `openSettingsEntry`；
   - 无活动会话时 `service.openTab` 内部静默返回（与其它 openTab tile 同一
     no-op 语义），禁用该类型时由 service 内部拒绝并 console.warn。
2. **不新增行为逻辑**：全局设置开关与弹窗开关写同一个 `prefs.autoOpenSubagent`、
   走同一条 `applyPref({ autoOpenSubagent })` → `settings.update` 串行写队列；
   同一 store（`SidebarStore`）即天然双向同步，刷新后一致。
3. **不新增 locale key**：标题/说明复用 `settingsSubagentTitle` /
   `settingsSubagentDesc`；「有新后台任务时自动激活」是另一个偏好
   （`autoOpenJobs`），仍然只在弹窗里，不铺到全局设置。
4. 行位置：`全局设置 → 常规` 分组内、「新会话自动打开」radio 行之后；样式沿用该
   分组既有 `row / rowText / title / desc / Switch` 写法，行锚
   `data-dsh-auto-open-subagent` 供测试选择。

## 3. 测试契约

- `tests/guide-blocks.spec.tsx`：设置 tile 点击断言 `service.openTab({ type:
  'settings' })`，且 mock 的 `openSettingsEntry` 零调用（不再碰宿主设置壳探测链）。
- `tests/side-card-rightbar-settings.spec.tsx`：全局设置里渲染该行（默认开）；
  点击写入 `{ autoOpenSubagent: false }`，再点写回 `true`（revision 从 7 → 8）。
- `tests/side-card-section.spec.tsx`：常规组/全局复选框计数随新增行 +1，并钉住
  任务管理弹窗文案复用、后台任务开关仍只在弹窗。
- 无 locale 新增 → `tests/locales.spec.ts` 无需改动。

## 4. 风险与边界

- 纯客户端改动，无需重启 DSH；客户端插件 bundle 的 revision 按请求重算，刷新页面
  即可取到新 bundle。
- `guide-blocks.tsx` 的注释是该文件的重要契约文档（映射理由、no-op 语义、宿主
  设置壳探测链归属），改映射必须同步注释，避免后来者把 `settings` 加回映射。
