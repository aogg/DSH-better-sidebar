/**
 * Guide 起始页分组的纯逻辑层（src/client/native/guide-blocks.tsx 的组清单、
 * kind→组归属映射、块/入口顺序与容错解析）——不碰 api/DOM，vitest 直测
 * （tests/guide-groups.spec.ts）。分组的手机桌面语义：高频入口置顶的
 * 「常用」组、按用途聚类的主题组（「工坊」「万象」），以及一切插件不认识的
 * 入口（未知 kind / 外部插件注册的 tab 类型 / 未归入任何已知组的）兜底收进的
 * 「更多」组。
 *
 * 存储位置在设置通道的 `pluginSettings['guideGroups']`（`pluginSettings`
 * 子树对新键免校验——顶层未声明字段会被 dsh-settings 拒，先例见
 * workspace-groups.ts 的 `workspaceGroups`）。数据形态（*段* 为单位容错）：
 *
 * ```ts
 * {
 *   assignments: { kind: groupId },        // 老版只有这一段：组间迁移
 *   blockOrder: ['atlas', 'quickstart', …], // 新版：四个分组块的渲染顺序
 *   kindOrders: { groupId: ['terminal', …] }, // 新版：组内入口顺序
 *   blockStyles: { quickstart: 'grid3', … }, // 大文件夹：用户显式选过的样式
 * }
 * ```
 *
 * 四段各自的含义：
 *
 * - `assignments`：groups 的显式归属（`{ kind: groupId }`）；
 * - `blockOrder`：四个分组块的渲染顺序（恒为四组排列，缺的组按默认顺序补齐）；
 * - `kindOrders`：组内入口顺序（只对「当前属于该组的 kind」生效，未登记的
 *   kind 按默认顺序补在后面——注册表增删不会让顺序失配）；
 * - `blockStyles`：文件夹网格样式（assignments 模式：只存用户显式选过的组，
 *   缺条目 = `list` 现状默认——没动过的组不写任何记录，升级后零变化）。
 *   样式目录与预览规划见 ./guide-folder-styles.ts。
 *
 * **写入语义：`settings.update` 是深合并，不是覆盖，缺一个键 ≠ 删掉这个键**
 * （服务端已有的键会原样留下）。所以这里的任何落盘都**不依赖删键**
 * （{@link guidePersistPayload}）：
 *
 * - 归属段里出现过的每个 kind 都写「它当前的归属组」这个显式值——拖回默认组就
 *   写 `assignments[kind] = 默认组`（{@link guideAssignKind}），而不是删条目。
 *   深合并于是只用新标量盖掉旧标量，不会残留一条和顺序段打架的旧归属；
 * - `blockOrder` 每次都写完整四组排列（默认顺序也写），旧值/坏值被整体盖掉；
 * - `kindOrders` 每次把**四个组**都写出来（没登记过的组写空数组），并先把每个
 *   组的顺序段按「这个 kind 现在是否真的属于这一组」过滤：老版落盘会省掉空数组，
 *   深合并于是把旧数组留在服务端，过滤后它不会被当成「这个 kind 属于这里」的
 *   证据，也不会再被写回去；
 * - `blockStyles` 走 **assignments 模式**：只写用户显式改过的组（缺条目 =
 *   `list` 现状默认，渲染侧回落），**绝不补默认条目**——没动过的组不写任何
 *   记录，升级后开始页零变化。
 *
 * 读侧的兜底见 {@link guideGroupMembers}：不论存储里怎么冲突，**同一个 kind
 * 只渲染一次**；归属冲突时 `kindOrders` 优先于 `assignments`——顺序段是最后
 * 一次拖动的忠实记录，归属段可能是老版的残留（老版把「拖回默认组」做成删键，
 * 深合并把它留在服务端）。两层合起来：写入侧不再产生残留，读取侧即便碰上残留
 * 也只落一次、且落在最后一次拖动的那个组。
 *
 * 任何一段坏值按段丢弃、整体兜底默认布局，设置通道是开放 map，绝不让坏
 * 数据炸掉起始页：读回的数据只可能比存储少，不会比存储更危险。
 */

import { FOLDER_STYLE_DEFAULT, isFolderStyleId, type FolderStyleId } from './guide-folder-styles.ts'

/** 固定的组 id（即 `data-dsh-guide-block` 的取值）。 */
export type GuideGroupId = 'quickstart' | 'workbench' | 'atlas' | 'overflow'

/** 组默认渲染顺序（块拖动落盘后不回默认顺序；数组本身是「默认」口径）。 */
export const GUIDE_GROUP_ORDER: readonly GuideGroupId[] = ['quickstart', 'workbench', 'atlas', 'overflow']

/** 「更多」组 id：未知 kind 与一切未归入已知组的入口的落点。 */
export const GUIDE_GROUP_OVERFLOW: GuideGroupId = 'overflow'

/** 全部合法组 id 集合（组顺序 / assignment / 订单段共用白名单）。 */
const GUIDE_GROUP_IDS: ReadonlySet<string> = new Set(GUIDE_GROUP_ORDER)

/**
 * 已知 kind 的默认归属（不含 assignment 时的落组）。terminal 是宿主拥有的
 * 合成 tile（guide-blocks.tsx 合成），同样进表——它是最高频入口，归「常用」。
 * 表里没有的 kind（外部插件注册的 tab 类型等）一律落「更多」。
 */
export const GUIDE_GROUP_DEFAULTS: Readonly<Record<string, GuideGroupId>> = {
  files: 'quickstart',
  search: 'quickstart',
  terminal: 'quickstart',
  git: 'workbench',
  subagent: 'workbench',
  commands: 'workbench',
  sidechat: 'atlas',
  history: 'atlas',
  webview: 'atlas',
  settings: 'atlas',
}

/** 设置通道里承载分组数据的 descriptor 键（pluginSettings 子树，volatile 免校验）。 */
export const GUIDE_GROUPS_SETTING_KEY = 'guideGroups'

/**
 * 解析后的持久化状态：四个互相独立的容错段（见文件头）。
 * `blockOrder` 恒为四个组的排列，`kindOrders` 只含登记过的组；
 * `blockStyles` 只含用户显式改过样式的组（缺条目 = `list` 现状）。
 */
export interface GuideGroupsState {
  assignments: Readonly<Record<string, GuideGroupId>>
  blockOrder: readonly GuideGroupId[]
  kindOrders: Readonly<Record<string, readonly string[]>>
  /** 用户显式选过的文件夹样式（键=组 id；缺条目 = `list` 现状默认）。 */
  blockStyles: Readonly<Record<string, FolderStyleId>>
}

/** 默认布局：空迁移表 + 默认块顺序 + 空入口顺序表 + 空样式表。 */
export const GUIDE_GROUPS_DEFAULT: GuideGroupsState = {
  assignments: {},
  blockOrder: GUIDE_GROUP_ORDER,
  kindOrders: {},
  blockStyles: {},
}

/**
 * 一份落盘负载（`pluginSettings.guideGroups` 的完整值，见
 * {@link guidePersistPayload}）：前三段都写全、第四段只写显式条目，任何一段都不靠「缺键」表达默认。
 */
export interface GuidePersistPayload {
  assignments: Record<string, GuideGroupId>
  blockOrder: GuideGroupId[]
  kindOrders: Record<string, string[]>
  /** 用户显式改过的文件夹样式（assignments 模式：缺条目 = `list` 现状）。 */
  blockStyles: Record<string, FolderStyleId>
}

/** 普通对象判定（null / 数组 / 原始值都不是「段」）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 块顺序归一化：只留合法且不重复的组 id，缺的组按默认顺序补在后面。
 * 结果恒为四个组的排列；输入非法（非数组）时给默认顺序。
 */
export function normalizeBlockOrder(value: unknown): readonly GuideGroupId[] {
  if (!Array.isArray(value)) return GUIDE_GROUP_ORDER
  const picked: GuideGroupId[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !GUIDE_GROUP_IDS.has(item)) continue
    const id = item as GuideGroupId
    if (!picked.includes(id)) picked.push(id)
  }
  for (const id of GUIDE_GROUP_ORDER) {
    if (!picked.includes(id)) picked.push(id)
  }
  if (picked.every((id, index) => id === GUIDE_GROUP_ORDER[index])) return GUIDE_GROUP_ORDER
  return picked
}

/** 一段 assignments 的容错解析（坏值/坏条目逐条丢弃，空表即默认）。 */
function parseAssignments(value: unknown): Record<string, GuideGroupId> {
  const assignments: Record<string, GuideGroupId> = {}
  if (!isRecord(value)) return assignments
  for (const [kind, group] of Object.entries(value)) {
    if (kind === '' || typeof group !== 'string' || !GUIDE_GROUP_IDS.has(group)) continue
    assignments[kind] = group as GuideGroupId
  }
  return assignments
}

/** 一段 kindOrders 的容错解析（组 id / 数组 / 空串逐条丢弃，空表即默认）。 */
function parseKindOrders(value: unknown): Record<string, readonly string[]> {
  const orders: Record<string, readonly string[]> = {}
  if (!isRecord(value)) return orders
  for (const [group, list] of Object.entries(value)) {
    if (!GUIDE_GROUP_IDS.has(group) || !Array.isArray(list)) continue
    const kinds: string[] = []
    for (const kind of list) {
      if (typeof kind !== 'string' || kind === '' || kinds.includes(kind)) continue
      kinds.push(kind)
    }
    if (kinds.length > 0) orders[group] = kinds
  }
  return orders
}

/** 一段 blockStyles 的容错解析（键=组 id、值=样式白名单；坏条目逐条丢弃）。 */
function parseBlockStyles(value: unknown): Record<string, FolderStyleId> {
  const styles: Record<string, FolderStyleId> = {}
  if (!isRecord(value)) return styles
  for (const [groupId, style] of Object.entries(value)) {
    // 组 id 必须是合法组（渲染层只对四个组取样式），样式必须是白名单 id。
    if (!GUIDE_GROUP_IDS.has(groupId) || !isFolderStyleId(style)) continue
    styles[groupId] = style
  }
  return styles
}

/**
 * 一个组当前生效的样式（`blockStyles` 缺条目/缺段/值非法一律回落现状默认
 * `list`——用户硬要求：没动过的组不写任何样式记录，升级后零变化）。
 */
export function resolveFolderStyle(state: GuideGroupsState, groupId: GuideGroupId): FolderStyleId {
  return isFolderStyleId(state.blockStyles[groupId]) ? state.blockStyles[groupId]! : FOLDER_STYLE_DEFAULT
}

/**
 * 用户给一个组选样式（样式切换菜单的纯变换）：**总是写显式值**——选回默认
 * `list` 也写显式 `list`（同 `guideAssignKind` 的既有约定：深合并下缺键删不
 * 掉旧值，显式标量覆盖才不留残留）。组/样式非法时原样返回；值与存储一致时
 * 原样返回（引用相等 = 不写盘）。
 */
export function guideAssignStyle(state: GuideGroupsState, groupId: GuideGroupId, style: FolderStyleId): GuideGroupsState {
  if (!GUIDE_GROUP_IDS.has(groupId) || !isFolderStyleId(style)) return state
  const stored = isFolderStyleId(state.blockStyles[groupId]) ? state.blockStyles[groupId] : undefined
  if (stored === style) return state
  return { ...state, blockStyles: { ...state.blockStyles, [groupId]: style } }
}

/**
 * 容错解析持久化的分组数据（四段各自容错，整段坏值回默认）。
 * 完全等值默认布局时返回 {@link GUIDE_GROUPS_DEFAULT} 同一引用（调用方可用
 * 引用相等判定「没有数据」）。老数据只有 `{ assignments }` 时其余三段取默认。
 */
export function parseGuideGroups(value: unknown): GuideGroupsState {
  if (!isRecord(value)) return GUIDE_GROUPS_DEFAULT
  const assignments = parseAssignments(value['assignments'])
  const blockOrder = normalizeBlockOrder(value['blockOrder'])
  const kindOrders = parseKindOrders(value['kindOrders'])
  const blockStyles = parseBlockStyles(value['blockStyles'])
  const isDefault = Object.keys(assignments).length === 0
    && blockOrder === GUIDE_GROUP_ORDER
    && Object.keys(kindOrders).length === 0
    && Object.keys(blockStyles).length === 0
  return isDefault ? GUIDE_GROUPS_DEFAULT : { assignments, blockOrder, kindOrders, blockStyles }
}

/**
 * 顺序段里把 `kind` 收进自己名单的组（按 {@link GUIDE_GROUP_ORDER} 顺序）。
 * 这是「这个 kind 在哪一组」的第二份证据：正常写入下它与归属段一致；
 * 老版残留（删键被深合并留下）时两者会打架，靠它把归属纠回最后一次拖动。
 */
function claimedGroups(state: GuideGroupsState, kind: string): GuideGroupId[] {
  const claims: GuideGroupId[] = []
  for (const group of GUIDE_GROUP_ORDER) {
    if (state.kindOrders[group]?.includes(kind) === true) claims.push(group)
  }
  return claims
}

/**
 * 一个 kind 当前的落组——两段证据的裁决（**每个 kind 恒得一个组**）：
 *
 * 1. 顺序段只把它记在一个组（正常写入的情形）→ **就用那个组**：顺序段是最后
 *    一次拖动的忠实记录，而归属段可能是老版「拖回默认组=删键」被深合并留下的
 *    残留（残留指回旧组，与顺序段打架）；
 * 2. 顺序段把它记在多个组（更老的残留）→ 归属段若指向其中之一就用归属段，否则
 *    取 {@link GUIDE_GROUP_ORDER} 里第一个（确定、可复现）；
 * 3. 顺序段没有它 → 归属段（值必须是合法组 id），再退到已知 kind 默认表，表里
 *    没有（外部插件注册的 tab 类型等）落「更多」。
 *
 * 返回值恒是单个组，所以渲染层再怎么算也只会把它放进一个组。
 */
export function guideGroupOf(state: GuideGroupsState, kind: string): GuideGroupId {
  const assigned = state.assignments[kind]
  const valid = assigned !== undefined && GUIDE_GROUP_IDS.has(assigned) ? assigned : undefined
  const claims = claimedGroups(state, kind)
  if (claims.length === 1) return claims[0]!
  if (valid !== undefined && claims.includes(valid)) return valid
  if (claims.length > 0) return claims[0]!
  return valid ?? GUIDE_GROUP_DEFAULTS[kind] ?? GUIDE_GROUP_OVERFLOW
}

/**
 * 分组成员表：把调用方给的 kind 清单分发进四个组，**同一个 kind 只进一个组、
 * 只出现一次**（清单里重复的 kind 也只认第一个）。渲染层用它的结果当唯一成员
 * 事实，因此再坏的持久化数据也不会让同一入口渲染两次。
 */
export function guideGroupMembers(
  state: GuideGroupsState,
  kinds: readonly string[],
): Record<GuideGroupId, string[]> {
  const members: Record<GuideGroupId, string[]> = { quickstart: [], workbench: [], atlas: [], overflow: [] }
  const seen = new Set<string>()
  for (const kind of kinds) {
    if (kind === '' || seen.has(kind)) continue
    seen.add(kind)
    members[guideGroupOf(state, kind)].push(kind)
  }
  return members
}

/**
 * 块的渲染顺序（归一的排列）。手造的 state 也不会漏组——归一化是幂等的。
 */
export function guideBlockOrder(state: GuideGroupsState): readonly GuideGroupId[] {
  return normalizeBlockOrder(state.blockOrder)
}

/**
 * 一个组的入口渲染顺序：先按登记过的顺序取「仍在组内」的 kind，再把没登记
 * 的（新出现的 / 迁移进来的）按调用方给的默认顺序补在后面。成员集合以
 * `kinds` 为唯一事实——登记表里已不属于该组的条目自动失效。
 */
export function guideOrderedKinds(
  state: GuideGroupsState,
  group: GuideGroupId,
  kinds: readonly string[],
): string[] {
  const stored = state.kindOrders[group]
  const members = new Set(kinds)
  const ordered: string[] = []
  const seen = new Set<string>()
  if (stored !== undefined) {
    for (const kind of stored) {
      if (!members.has(kind) || seen.has(kind)) continue
      ordered.push(kind)
      seen.add(kind)
    }
  }
  for (const kind of kinds) {
    if (seen.has(kind)) continue
    ordered.push(kind)
    seen.add(kind)
  }
  return ordered
}

/**
 * 把一个 kind 迁到目标组（组间拖动落组的纯变换）：**总是写显式归属**——落回
 * 默认组也写 `assignments[kind] = 默认组`，绝不删键。原因见文件头：`settings.update`
 * 是深合并，删键在服务端等于「什么都不做」，旧归属会留下来和顺序段打架，读回来
 * 时同一个入口就有两套归属。写显式值则只是用新标量盖掉旧标量，服务端不会残留。
 *
 * 已经在目标组时：存储里的显式条目与它不一致（老版残留）就顺手纠正成目标组
 * （返回新对象 = 真的写一次盘），否则原样返回（引用相等 = 白动不写盘）。
 * group 非法时原样返回；只动 `assignments` 段，块顺序 / 入口顺序段原样带过去。
 */
export function guideAssignKind(state: GuideGroupsState, kind: string, group: GuideGroupId): GuideGroupsState {
  if (!GUIDE_GROUP_IDS.has(group)) return state
  const current = guideGroupOf(state, kind)
  if (current === group) {
    const stored = state.assignments[kind]
    if (stored === undefined || stored === group) return state
    return { ...state, assignments: { ...state.assignments, [kind]: group } }
  }
  return { ...state, assignments: { ...state.assignments, [kind]: group } }
}

/**
 * 落盘负载（`pluginSettings.guideGroups` 的值）——把显式状态整体表达清楚，
 * 让 `settings.update` 的深合并无论服务端原来是什么都能收敛到本地真值：
 *
 * - `assignments`：归属段里出现过的每个 kind 都写「它当前的归属组」（按
 *   {@link guideGroupOf} 裁决后的显式值）。旧版残留的归属因此被新标量盖掉，
 *   不会被继续写回；从没出现过的 kind 不写（存储保持最小）。
 * - `blockOrder`：完整四组排列，默认顺序也写（旧值/坏值被整体盖掉）。
 * - `kindOrders`：**四个组都给**，没登记过的组给空数组（缺键删不掉旧数组）；
 *   每个组的顺序段先按「这个 kind 现在是否真的属于这一组」过滤，老版残留的
 *   重复名单不会被当成归属证据再写回去。
 */
export function guidePersistPayload(state: GuideGroupsState): GuidePersistPayload {
  const assignments: Record<string, GuideGroupId> = {}
  for (const kind of Object.keys(state.assignments).sort()) {
    assignments[kind] = guideGroupOf(state, kind)
  }
  const kindOrders: Record<string, string[]> = {}
  for (const group of GUIDE_GROUP_ORDER) {
    kindOrders[group] = (state.kindOrders[group] ?? []).filter(kind => guideGroupOf(state, kind) === group)
  }
  // 样式段走 assignments 模式（用户硬要求：没动过的组不写任何样式记录，
  // 升级后开始页零变化）：只写用户显式改过的组，**不补默认条目**。存储条目
  // 在解析段已按白名单过滤，这里只透传显式值。
  const blockStyles: Record<string, FolderStyleId> = {}
  for (const group of Object.keys(state.blockStyles).sort()) {
    blockStyles[group] = resolveFolderStyle(state, group as GuideGroupId)
  }
  return { assignments, blockOrder: [...guideBlockOrder(state)], kindOrders, blockStyles }
}

/** 两个 kind 数组内容是否相同（判「这次拖动是不是白动」）。 */
function sameKinds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  return a.every((kind, index) => kind === b[index])
}

/** 写回一段组内顺序：空表删条目（存储不留空数组）。 */
function writeOrder(orders: Record<string, readonly string[]>, group: GuideGroupId, list: readonly string[]): void {
  if (list.length === 0) delete orders[group]
  else orders[group] = [...list]
}

/** 把插入下标夹到合法范围（负数 / 超长 / 非整数都收进来）。 */
function clampIndex(index: number, length: number): number {
  if (!Number.isFinite(index)) return length
  return Math.max(0, Math.min(Math.trunc(index), length))
}

/**
 * 组内 / 组间拖动落位（入口顺序 + 归属一起算的纯变换）：
 * - `kind`：被拖入口的 kind；
 * - `target`：落点组；
 * - `index`：落点在目标组**渲染列表**里的下标（列表口径含被拖项，由调用方按
 *   DOM 顺序给出；被拖项原本排在落点之前时，摘下它会让下标前移一位，插回前
 *   先 `index -= 1` 修正，再夹回范围）；
 * - `lists`：各组的当前渲染顺序（{@link guideOrderedKinds} 的结果）。
 *
 * 落回原组原位置、或目标组非法时原样返回（引用相等 = 没有写入）。跨组时
 * 同时更新 `assignments`（总是落显式归属，见 {@link guideAssignKind}）与两组
 * 的入口顺序段。
 */
export function guidePlaceKind(
  state: GuideGroupsState,
  kind: string,
  target: GuideGroupId,
  index: number,
  lists: Readonly<Record<string, readonly string[]>>,
): GuideGroupsState {
  if (!GUIDE_GROUP_IDS.has(target)) return state
  const source = guideGroupOf(state, kind)
  const sameGroup = source === target
  const sourceList = [...(lists[source] ?? [])].filter(candidate => candidate !== kind)
  // 落点下标是「摘除前」的渲染列表口径（列表里仍含被拖项）。被拖项原本就排在
  // 落点之前时，先摘掉它会让落点下标整体前移一位——插回前必须减 1（与
  // guideMoveBlock 的 `if (fromIndex < to) to -= 1` 同一条修正）；跨组时目标
  // 列表里没有它（源组是另一个数组），下标不用动。
  const targetBefore = [...(lists[target] ?? [])]
  const removedAt = targetBefore.indexOf(kind)
  const insertAt = removedAt >= 0 && removedAt < index ? index - 1 : index
  const targetList = sameGroup ? [...sourceList] : targetBefore.filter(candidate => candidate !== kind)
  targetList.splice(clampIndex(insertAt, targetList.length), 0, kind)
  const sourceUnchanged = sameGroup || sameKinds(lists[source] ?? [], sourceList)
  const targetUnchanged = sameKinds(lists[target] ?? [], targetList)
  const assigned = guideAssignKind(state, kind, target)
  if (assigned === state && sourceUnchanged && targetUnchanged) return state
  const kindOrders: Record<string, readonly string[]> = { ...state.kindOrders }
  if (!sameGroup) writeOrder(kindOrders, source, sourceList)
  writeOrder(kindOrders, target, targetList)
  return { ...assigned, kindOrders }
}

/**
 * 分组块换位（块拖动落位的纯变换）：`from` 挪到「摘掉自己之后」的第
 * `toIndex` 位。空组（没成员但恒渲染空块）在顺序里同样保留位次，因此调用方给
 * 的下标必须换算出完整顺序里的位置。顺序没变时原样返回（引用相等 = 不写盘）。
 */
export function guideMoveBlock(state: GuideGroupsState, from: GuideGroupId, toIndex: number): GuideGroupsState {
  const order = [...guideBlockOrder(state)]
  const fromIndex = order.indexOf(from)
  if (fromIndex < 0) return state
  order.splice(fromIndex, 1)
  order.splice(clampIndex(toIndex, order.length), 0, from)
  const before = guideBlockOrder(state)
  if (order.length === before.length && order.every((id, index) => id === before[index])) return state
  return { ...state, blockOrder: order }
}

/** 分组数据是否还是默认布局（各段的默认值是空迁移表 + 默认顺序 + 空订单表 + 空样式表）。 */
export function guideGroupsIsEmpty(state: GuideGroupsState): boolean {
  return Object.keys(state.assignments).length === 0
    && Object.keys(state.kindOrders).length === 0
    && Object.keys(state.blockStyles).length === 0
    && guideBlockOrder(state) === GUIDE_GROUP_ORDER
}
