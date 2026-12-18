/**
 * 「命令」页运行能力的统一门控（CommandsPageView 与 CommandHistoryView 共用）。
 *
 * 旧实现把两个探测折叠成一个布尔 `canRun`，失败时按钮只带一个笼统的悬停
 * title——「点了没反应」却看不出为什么。本模块把失败**原因**分成两类并给出
 * 各自的文案 key，按钮 title、aria-label 与页内提示行共用同一份结论：
 *
 * - `terminals`：宿主终端服务缺席（`ctx.webTerminals` 探测不过）——0.2/0.3
 *   无终端控制器的部署都会走到这里；
 * - `tabDisabled`：执行页类型（cmd-run）已在侧边卡设置里被用户停用
 *   （`tabsEnabled['cmd-run'] === false`）。
 *
 * 纯探测逻辑、无 React：两个视图与测试都直接消费。
 */
import { CMD_RUN_TAB_TYPE } from '../commands-config.ts'
import type { Context } from '../context-types.ts'
import { webTerminals } from './terminal-client.ts'

/** openTab 服务里本模块真正用到的最小面（minimal mock 友好）。 */
interface RunGateOpenService {
  isTabEnabled(id: string): boolean
}

/** 探测 ctx 上的服务（minimal mock / 服务缺席 → undefined）。 */
function serviceOf(ctx: Context): RunGateOpenService | undefined {
  try {
    const service = ctx.get('betterSidebar') as RunGateOpenService | undefined
    return typeof service?.isTabEnabled === 'function' ? service : undefined
  } catch {
    return undefined
  }
}

/** 门控结论：ok=true 可运行；否则带一类明确原因（视图据此出可见文案）。 */
export type CommandsRunGate =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'terminals' | 'tabDisabled' }

/** 一次「能否运行」的完整结论（探测顺序与旧 canRun 一致：先终端能力再开关）。 */
export function commandsRunGateOf(ctx: Context): CommandsRunGate {
  if (webTerminals(ctx) === undefined) return { ok: false, reason: 'terminals' }
  if (serviceOf(ctx)?.isTabEnabled(CMD_RUN_TAB_TYPE) !== true) return { ok: false, reason: 'tabDisabled' }
  return { ok: true }
}

/** 失败结论对应的可见文案 key（title / 行内提示共用；zh 源见 locales.ts）。 */
export function commandsRunGateTextKey(gate: CommandsRunGate & { readonly ok: false }): 'commandsRunUnavailableTerminals' | 'commandsRunUnavailableTabDisabled' {
  return gate.reason === 'terminals' ? 'commandsRunUnavailableTerminals' : 'commandsRunUnavailableTabDisabled'
}
