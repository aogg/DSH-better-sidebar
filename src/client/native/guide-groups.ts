/**
 * Guide 起始页分组的纯逻辑层（src/client/native/guide-blocks.tsx 的组清单、
 * kind→组归属映射与容错解析）——不碰 api/DOM，vitest 直测
 * （tests/guide-groups.spec.ts）。分组的手机桌面语义：高频入口置顶的
 * 「常用」组、按用途聚类的主题组（「工坊」「万象」），以及一切插件不认识的
 * 入口（未知 kind / 外部插件注册的 tab 类型 / 未归入任何已知组的）兜底收进的
 * 「更多」组。
 *
 * 存储位置在设置通道的 `pluginSettings['guideGroups']`（`pluginSettings`
 * 子树对新键免校验——顶层未声明字段会被 dsh-settings 拒，先例见
 * workspace-groups.ts 的 `workspaceGroups`）。数据形态
 * `{ assignments: { kind: groupId } }`：只存「偏离默认布局」的显式迁移
 * （组间拖动落组的持久结果）；组清单本身是固定的四个组 id（顺序见
 * {@link GUIDE_GROUP_ORDER}），不随存储变化——刷新/重启后按同一清单渲染。
 * 任何一段坏值按段丢弃、整体兜底默认布局，设置通道是开放 map，绝不让坏
 * 数据炸掉起始页。
 */

/** 固定的组 id（即 `data-dsh-guide-block` 的取值，渲染顺序同数组顺序）。 */
export type GuideGroupId = 'quickstart' | 'workbench' | 'atlas' | 'overflow'

/** 组渲染顺序（「更多」永远最后——手机桌面文件夹栏的兜底位）。 */
export const GUIDE_GROUP_ORDER: readonly GuideGroupId[] = ['quickstart', 'workbench', 'atlas', 'overflow']

/** 「更多」组 id：未知 kind 与一切未归入已知组的入口的落点。 */
export const GUIDE_GROUP_OVERFLOW: GuideGroupId = 'overflow'

/** 全部合法组 id 集合（assignment 值的白名单）。 */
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

/** 设置通道里承载归属映射的 descriptor 键（pluginSettings 子树，volatile 免校验）。 */
export const GUIDE_GROUPS_SETTING_KEY = 'guideGroups'

/** 解析后的持久化状态：kind → 组 id 的显式迁移表（只含偏离默认布局的条目）。 */
export interface GuideGroupsState {
  assignments: Readonly<Record<string, GuideGroupId>>
}

/** 默认布局：空迁移表（每个已知 kind 落默认组，未知 kind 落「更多」）。 */
export const GUIDE_GROUPS_DEFAULT: GuideGroupsState = { assignments: {} }

/**
 * 容错解析持久化的归属数据（接受 `{ assignments: {...} }` 包裹）。任何一段
 * 坏值（整体非对象、assignments 非对象、键空、值不是合法组 id）按段丢弃、
 * 整体兜底空表——读回的数据只可能比存储少，绝不会炸掉渲染。
 */
export function parseGuideGroups(value: unknown): GuideGroupsState {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return GUIDE_GROUPS_DEFAULT
  const raw = (value as { assignments?: unknown }).assignments
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return GUIDE_GROUPS_DEFAULT
  const assignments: Record<string, GuideGroupId> = {}
  for (const [kind, group] of Object.entries(raw as Record<string, unknown>)) {
    if (kind === '' || typeof group !== 'string' || !GUIDE_GROUP_IDS.has(group)) continue
    assignments[kind] = group as GuideGroupId
  }
  return { assignments }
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
 * 把一个 kind 迁到目标组（组间拖动落组的纯变换）：落「非默认组」记显式
 * assignment；落回它的默认组则删掉显式条目（存储保持最小，也不阻碍未来
 * 默认布局的调整）。幂等；group 非法时原样返回。
 */
export function guideAssignKind(state: GuideGroupsState, kind: string, group: GuideGroupId): GuideGroupsState {
  if (!GUIDE_GROUP_IDS.has(group)) return state
  const current = guideGroupOf(state, kind)
  if (current === group) return state
  const next: Record<string, GuideGroupId> = { ...state.assignments }
  const fallback = GUIDE_GROUP_DEFAULTS[kind]
  if (group === fallback) delete next[kind]
  else next[kind] = group
  return { assignments: next }
}

/** 迁移表是否有内容（空表不值得占用一次 settings 写）。 */
export function guideGroupsIsEmpty(state: GuideGroupsState): boolean {
  return Object.keys(state.assignments).length === 0
}
