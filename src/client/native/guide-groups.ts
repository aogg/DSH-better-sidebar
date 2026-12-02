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
 * }
 * ```
 *
 * - `assignments` 只存「偏离默认布局」的显式迁移（组间拖动落组的持久结果）；
 * - `blockOrder` 恒为四个组 id 的排列（缺的组按默认顺序补齐——未来加组时老
 *   数据仍然可读），等于默认顺序时不落盘；
 * - `kindOrders` 只存「被拖动过的组」的完整入口顺序，渲染时按成员过滤、
 *   未登记的 kind 按默认顺序补在后面（注册表增删不会让顺序失配）。
 *
 * 任何一段坏值按段丢弃、整体兜底默认布局，设置通道是开放 map，绝不让坏
 * 数据炸掉起始页：读回的数据只可能比存储少，不会比存储更危险。
 */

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
 * 解析后的持久化状态：三个互相独立的容错段（见文件头）。
 * `blockOrder` 恒为四个组的排列，`kindOrders` 只含登记过的组。
 */
export interface GuideGroupsState {
  assignments: Readonly<Record<string, GuideGroupId>>
  blockOrder: readonly GuideGroupId[]
  kindOrders: Readonly<Record<string, readonly string[]>>
}

/** 默认布局：空迁移表 + 默认块顺序 + 空入口顺序表。 */
export const GUIDE_GROUPS_DEFAULT: GuideGroupsState = {
  assignments: {},
  blockOrder: GUIDE_GROUP_ORDER,
  kindOrders: {},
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

/**
 * 容错解析持久化的分组数据（三段各自容错，整段坏值回默认）。
 * 完全等值默认布局时返回 {@link GUIDE_GROUPS_DEFAULT} 同一引用（调用方可用
 * 引用相等判定「没有数据」）。老数据只有 `{ assignments }` 时其余两段取默认。
 */
export function parseGuideGroups(value: unknown): GuideGroupsState {
  if (!isRecord(value)) return GUIDE_GROUPS_DEFAULT
  const assignments = parseAssignments(value['assignments'])
  const blockOrder = normalizeBlockOrder(value['blockOrder'])
  const kindOrders = parseKindOrders(value['kindOrders'])
  const isDefault = Object.keys(assignments).length === 0
    && blockOrder === GUIDE_GROUP_ORDER
    && Object.keys(kindOrders).length === 0
  return isDefault ? GUIDE_GROUPS_DEFAULT : { assignments, blockOrder, kindOrders }
}

/**
 * 一个 kind 当前的落组：显式迁移优先（值必须是合法组 id），否则查已知 kind
 * 默认表，表里没有（外部插件注册的 tab 类型等）落「更多」。
 */
export function guideGroupOf(state: GuideGroupsState, kind: string): GuideGroupId {
  const assigned = state.assignments[kind]
  if (assigned !== undefined && GUIDE_GROUP_IDS.has(assigned)) return assigned
  return GUIDE_GROUP_DEFAULTS[kind] ?? GUIDE_GROUP_OVERFLOW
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
 * 把一个 kind 迁到目标组（组间拖动落组的纯变换）：落「非默认组」记显式
 * assignment；落回它的默认组则删掉显式条目（存储保持最小，也不阻碍未来
 * 默认布局的调整）。幂等；group 非法时原样返回。只动 `assignments` 段，
 * 块顺序 / 入口顺序段原样带过去。
 */
export function guideAssignKind(state: GuideGroupsState, kind: string, group: GuideGroupId): GuideGroupsState {
  if (!GUIDE_GROUP_IDS.has(group)) return state
  const current = guideGroupOf(state, kind)
  if (current === group) return state
  const next: Record<string, GuideGroupId> = { ...state.assignments }
  const fallback = GUIDE_GROUP_DEFAULTS[kind]
  if (group === fallback) delete next[kind]
  else next[kind] = group
  return { ...state, assignments: next }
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
 * 同时更新 `assignments`（落回默认组即删显式条目）与两组的入口顺序段。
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
 * `toIndex` 位。空块（没成员而不渲染）在顺序里保留位次，因此调用方给的下标
 * 必须换算出完整顺序里的位置。顺序没变时原样返回（引用相等 = 不写盘）。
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

/** 分组数据是否还是默认布局（三段的默认值是空迁移表 + 默认顺序 + 空订单表）。 */
export function guideGroupsIsEmpty(state: GuideGroupsState): boolean {
  return Object.keys(state.assignments).length === 0
    && Object.keys(state.kindOrders).length === 0
    && guideBlockOrder(state) === GUIDE_GROUP_ORDER
}
