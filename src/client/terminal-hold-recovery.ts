/**
 * DSH 0.3.0-rc.1 宿主终端「窗口 hold 释放」竞态的自恢复（cmd-run 执行 tab 与
 * terminal-bottom 共用；仅终端 chunk 引用，core bundle 不增大）。
 *
 * 根因（宿主源码 dsh-api-terminal-controller 0.3.0-rc.1）：
 * - 0.3 起每个 `view()` 都带 `retain` 闭包——视图挂上输出流之前必须先建立一条
 *   「窗口 hold」流（`remote.retain`），宿主用它做「无人值守终端」的保留判定；
 * - `ClientTerminals.reconcileHolds()` 只保留 `openTabs` 里登记的 hold，而
 *   `openTabs` 由宿主自己的 sidebar-terminal 包喂（`retainTabs(openTabs.filter(
 *   kind === 'terminal'))`）——本插件的 cmd-run / terminal-bottom 是插件自建
 *   kind，永远不会出现在那份名单里；
 * - 于是每一次侧边栏布局提交（任何 tab 开/关/导航）都会触发 `retainTabs` →
 *   `reconcileHolds()`，把插件终端的 hold 释放掉。释放落在「hold 已建、retain
 *   首帧未到」的窗口里时，`hold.ready()` 以 `Terminal window hold released`
 *   拒绝，视图 `fail()`：phase='failed'、writable=false——命令行永远注入不进
 *   去（「配置了无法执行」的 0.3 现场根因）。即使侥幸过了首帧，hold 也永久
 *   丢失，宿主会在终端空闲 2h 后按保留策略回收进程。
 *
 * 修复（插件侧唯一可动的杠杆）：这种失败视图没有 `issue`（普通 Error，不是
 * `terminal/view` RemoteError），且终端本体还活着（已 create、仍在 inventory）——
 * `refresh()` 会走 inventory 重新 adopt 同一进程、重建 hold、重连输出流。本模块
 * 对该形状的失败做**有界自动重试**（默认 3 次；成功或非该形状失败即停），让
 * 布局提交风暴里的那一次释放不再吃掉整次执行。重试次数按视图记忆：模型换新
 * （重新运行 bump 世代）时自然重置。
 */
import { useEffect, useRef } from 'react'
import type { HostTerminalView, HostTerminalViewState } from './terminal-client.ts'

/** 自动重试上限：hold 释放由布局提交触发，风暴里连续失败超过 3 次说明宿主
 *  行为超出本模块的假设，继续重试只会空转——停手让错误原样可见。 */
export const HOLD_RECOVERY_MAX_RETRIES = 3

/** 宿主 `TerminalWindowHold.dispose()` 固定抛出的文案（0.3.0-rc.1 源码逐字）。 */
const HOLD_RELEASED_TEXT = 'window hold released'

/**
 * 是否为「窗口 hold 被释放」的失败形状：phase='failed'、无产品 issue（宿主的
 * terminal/view RemoteError 都带 issue，普通 Error 才没有）、错误文案命中宿主
 * 固定消息。三条同时成立才认——网络错误走 carrier-failure 分支是
 * 'disconnected'，不会进来；其他普通失败（create 被拒等）不该被误重试。
 */
export function isHoldReleaseFailure(state: HostTerminalViewState | undefined): boolean {
  if (state === undefined || state.phase !== 'failed') return false
  if (state.issue !== undefined) return false
  return typeof state.error === 'string' && state.error.includes(HOLD_RELEASED_TEXT)
}

/**
 * 「窗口 hold 释放」失败的有界自恢复：命中失败形状时调 `model.refresh()`——
 * 已创建的终端从 inventory 重新 adopt（进程复用，不重开），hold 重建后重连。
 * 重试计数按 hook 实例（即当前挂载的这个视图）记忆；模型身份变化（「重新
 * 运行」换 contentId）时调用方重新挂载本 hook，计数天然归零。
 */
export function useTerminalHoldRecovery(model: HostTerminalView | undefined, state: HostTerminalViewState | undefined): void {
  const retries = useRef(0)
  useEffect(() => {
    if (model === undefined) return
    // 恢复成功（连上/拿到输出）即把预算清零：下一次布局提交风暴重新计——
    // 这不是「每次失败 3 次终身配额」，而是「每一轮风暴至多救 3 次」。
    if (state?.phase === 'connected') {
      retries.current = 0
      return
    }
    if (!isHoldReleaseFailure(state)) return
    if (retries.current >= HOLD_RECOVERY_MAX_RETRIES) return
    retries.current += 1
    // refresh 是幂等的恢复入口：creation/loading 在途时它直接早退，不会叠加。
    void model.refresh().catch(() => {
      // refresh 内部已把失败写回视图状态（phase/error），这里无需再处理：
      // 下一次状态发布若仍是 hold 释放形状，本 effect 会继续（有界）重试。
    })
  }, [model, state])
}
