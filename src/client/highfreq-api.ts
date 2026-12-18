/**
 * 高频偏好独立存储（client half）：`rightbarOpenRatio` / `tocPinned` 两个高频
 * 字段的新持久化通道（宿主侧见 src/highfreq-store.ts）。api.ts 的 call() 是
 * 模块私有且本次任务硬约束「api.ts 一行不许改」，因此这里按同一 wire 契约最小
 * 复刻 POST：同 hostRouteUrl 前缀、同 `{ok, value|error}` 信封、同错误形状，
 * 错误码 'highfreq-conflict' 与 settings-conflict 同语义（过期重读重试一次）。
 *
 * 本模块同时维护「最近一次高频视图」的进程内缓存：迁移完成后 settings 文档不再
 * 携带这两个键，任何 parsePrefs(settings 值) 的采纳点都会把两个字段冲回默认值，
 * 采纳时必须经 {@link overlayHighfreqPrefs} 用本缓存的现值盖回（读失败不缓存、
 * 不覆盖——保持上一份真值）。
 */
import { clampRightbarRatio, type SidebarPrefs } from '../prefs-shared.ts'
import { hostRouteUrl } from './host-route-url.ts'

/** 高频偏好补丁（'highfreq.update' 的 patch 形状）。 */
export interface HighfreqPatch {
  /** 右栏打开宽度占比（客户端已 clamp；宿主再 clamp 一道）。 */
  rightbarOpenRatio?: number
  /** md 大纲固定展开。 */
  tocPinned?: boolean
}

/** 高频偏好现值（wire 形状；键缺省 = 回落默认值）。 */
export interface HighfreqValues {
  rightbarOpenRatio?: number
  tocPinned?: boolean
}

/** 'highfreq.get'/'highfreq.update' 的应答形状（value + CAS 版本号）。 */
export interface HighfreqView {
  value: HighfreqValues
  revision?: number
}

/** 一次高频路由失败（信封 error.code 原样带回，调用方按 code 分流）。 */
export class HighfreqApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/**
 * 与 api.ts 的 call() 同契约的 POST（同一 URL 前缀 + 同一信封解析）：非 2xx、
 * 坏 body、非 `{ok:true, value}` 一律抛 {@link HighfreqApiError}。
 */
async function callHighfreq<T>(method: string, payload: Record<string, unknown>): Promise<T> {
  let response: Response
  try {
    response = await fetch(hostRouteUrl(`sidebar/api/${method}`).href, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } catch (error) {
    throw new HighfreqApiError('network', error instanceof Error ? error.message : String(error))
  }
  const parsed: { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } } | null
    = await response.json().catch(() => null)
  if (!response.ok || parsed === null || parsed.ok !== true || parsed.value === undefined) {
    throw new HighfreqApiError(
      parsed?.error?.code ?? 'http',
      parsed?.error?.message ?? `HTTP ${response.status}`,
    )
  }
  return parsed.value as T
}

/** 读高频偏好现值（含迁移后的种值；宿主路由 'highfreq.get'）。 */
export async function highfreqGet(): Promise<HighfreqView> {
  return rememberHighfreqView(await callHighfreq<HighfreqView>('highfreq.get', {}))
}

/** merge patch 写高频偏好（CAS；过期抛 code='highfreq-conflict'）。 */
export async function highfreqUpdate(patch: HighfreqPatch, expectedRevision?: number): Promise<HighfreqView> {
  return rememberHighfreqView(await callHighfreq<HighfreqView>('highfreq.update', {
    patch,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  }))
}

// ── 进程内现值缓存 + 采纳点覆盖 ─────────────────────────────────────────────

/** 最近一次成功 get/update 的高频视图（模块级单缓存；一次页面装载共享一份）。 */
let latestView: HighfreqView | undefined

/** 记录并透传一次成功应答（get/update 共用）。 */
function rememberHighfreqView(view: HighfreqView): HighfreqView {
  latestView = {
    value: {
      ...(typeof view.value?.rightbarOpenRatio === 'number' ? { rightbarOpenRatio: view.value.rightbarOpenRatio } : {}),
      ...(view.value?.tocPinned === true ? { tocPinned: true } : {}),
    },
    revision: view.revision,
  }
  return view
}

/** 最近一次高频视图的只读快照（尚未成功读过时 undefined）。 */
export function highfreqSnapshot(): HighfreqView | undefined {
  return latestView
}

/**
 * 用高频现值覆盖一份 prefs 的两个迁移字段（只在缓存确有该键时覆盖；缺省键保留
 * 入参值——高频通道缺席（旧宿主/路由失败）时调用方行为与迁移前完全一致）。
 */
export function overlayHighfreqValues(prefs: SidebarPrefs, values: HighfreqValues | undefined): SidebarPrefs {
  if (values === undefined) return prefs
  return {
    ...prefs,
    ...(typeof values.rightbarOpenRatio === 'number'
      ? { rightbarOpenRatio: clampRightbarRatio(values.rightbarOpenRatio) }
      : {}),
    ...(values.tocPinned === true ? { tocPinned: true } : {}),
  }
}

/**
 * 用进程内缓存覆盖（parsePrefs(settings 值) 采纳点的标准收尾——迁移后 settings
 * 文档不再带这两个键，不经此覆盖会把它们冲回默认值）。
 */
export function overlayHighfreqPrefs(prefs: SidebarPrefs): SidebarPrefs {
  return overlayHighfreqValues(prefs, latestView?.value)
}

// ── 后台写具（createPrefsWriter 的高频通道镜像） ────────────────────────────

/**
 * 高频偏好的后台写入器（镜像 client/prefs.ts createPrefsWriter 的结构）：串行
 * 队列 + 缓存版本号 + 冲突重读重试一次；从不抛错——失败应答 `false`，下一次
 * 写从新版本号读起。模块级消费方按工厂规则各自创建（无模块级单例）。
 * @param onValues - 写成功后的现值回调（want 同步收敛本地状态时用；可省）。
 */
export interface HighfreqWriter {
  /** Queue one patch; resolves `true` when the storage took it. */
  (patch: HighfreqPatch): Promise<boolean>
  /** Drop the cached revision (the caller's subscription is going away). */
  dispose(): void
}

export function createHighfreqWriter(onValues?: (values: HighfreqValues) => void): HighfreqWriter {
  let revision: number | undefined
  let queue: Promise<unknown> = Promise.resolve()
  let disposed = false
  const write = async (patch: HighfreqPatch): Promise<boolean> => {
    if (disposed) return false
    try {
      // 首写（或缓存作废后的重试）先读版本号——只在需要时多一次往返。
      if (revision === undefined) {
        revision = (await highfreqGet()).revision
      }
      const view = await highfreqUpdate({ ...patch }, revision)
      revision = view.revision
      onValues?.(view.value)
      return true
    } catch (error) {
      // 版本冲突是唯一可恢复形状：重读重试一次（另一写者改过存储）。
      revision = undefined
      if (error instanceof HighfreqApiError && error.code === 'highfreq-conflict') {
        return write(patch)
      }
      return false
    }
  }
  const writer = (patch: HighfreqPatch): Promise<boolean> => {
    const run = queue.then(() => write(patch))
    // 单次失败不得毒化队列（后续写仍要跑）。
    queue = run.then(() => undefined, () => undefined)
    return run
  }
  return Object.assign(writer, {
    dispose: (): void => { disposed = true },
  })
}

