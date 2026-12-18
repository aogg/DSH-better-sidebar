/**
 * 高频偏好独立存储（host half）：`rightbarOpenRatio` / `tocPinned` 两个高频
 * 保存字段的持久化，从 settings 缝（每次保存重写 cordis.patch.yml 并触发插件
 * 加载器全量重载）迁到本模块的独立 JSON 文件。
 *
 * 存储落点：`<resolveHome(ctx)>/storages/dsh-better-sidebar-highfreq.json`
 * （resolveHome 仿 dsh-ao-local host/util.js：profileContext.home → $DSH_HOME →
 * ~/.dsh；unit 信封仿 host/first-token.js）。读改写仿同一样板：每请求现读 →
 * 纯函数合并 → 原子写（临时文件 + rename），写链经进程内 promise 串行，防并发
 * 交错读改写破坏 CAS 判定。文件缺失/坏 JSON 时 warn 回退空文档（ENOENT 静默），
 * 与 settings 路由「读不到就用默认值」同一降级口径。
 *
 * RPC（由 src/index.ts 的 handler 表挂接，见 'highfreq.get'/'highfreq.update'）：
 * - 'highfreq.get'    → { value: { rightbarOpenRatio?, tocPinned? }, revision }
 * - 'highfreq.update' → merge patch + expectedRevision CAS；过期抛
 *   SidebarError('highfreq-conflict', …, 409)，与 settings-conflict 同形。
 *
 * 一次性迁移（幂等）：settings 文档的 user 覆盖层仍带这两个键时，把非默认值
 * 种进本文件，然后用 settings.mutate 的 unset 操作删键（settings.update 是
 * sparse merge——undefined 条目被 cloneJsonShaped 丢弃、mergeLayers 不覆盖，
 * 已声明字段删不掉，官方缝里唯一的删键路径就是 mutate unset；键仍在 schema
 * 声明中，路径过 isVolatilePath 检查）。幂等由两层保证：
 *   1. 进程内 once memo（同一进程只跑一次）；
 *   2. 文档内 `settingsMigrated` 标记（重启后读到标记直接跳过，settings 连
 *      describe 都不做——重复启动绝不产生第二次 settings 写入）。
 * 标记只有在「种值已落盘」之后才写，顺序是 先文件后 mutate：mutate 失败只丢
 * 「删键」不丢「值」（下次启动不再重试，键留在 cordis.patch.yml，仅 warn——
 * 值已安全在独立文件里，客户端不再读那两个键）；文件写失败则 mutate 不发生，
 * 标记不落盘，下次启动整段重试。
 * @module dsh-better-sidebar/highfreq-store
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { SIDEBAR_PREFS_NS, RIGHTBAR_RATIO_DEFAULT, clampRightbarRatio } from './prefs-shared.ts'
import { SidebarError } from './wire.ts'
import type { Context } from './context-types.ts'

/** 存储文件名（storages/ 下；仿 ao-local 的命名习惯）。 */
export const HIGHFREQ_STORAGE_FILENAME = 'dsh-better-sidebar-highfreq.json'

/** unit 信封名（与文件名同源；仿 dsh-ao-local-first-token 的习惯）。 */
const HIGHFREQ_UNIT_NAME = 'dsh-better-sidebar-highfreq'

/** unit 信封版本：文档形状变更时递增（当前首版）。 */
const HIGHFREQ_UNIT_VERSION = 1

/**
 * 迁移标记的文档键：true = settings 文档里的旧键已处理过（种值 + mutate unset
 * 已完成或判定无事可做），后续启动直接跳过整段迁移。
 */
const SETTINGS_MIGRATED_KEY = 'settingsMigrated'

/** 高频偏好值集（wire 形状；键缺省 = 该字段回落默认值）。 */
export interface HighfreqValues {
  /** 右栏打开宽度占比（0.15–0.7，见 prefs-shared 的 clamp 契约）。 */
  rightbarOpenRatio?: number
  /** md 大纲固定展开（非 true 不落盘，false 走默认值）。 */
  tocPinned?: boolean
}

/** RPC 应答形状：现值 + CAS 版本号。 */
export interface HighfreqView {
  value: HighfreqValues
  revision: number
}

/** 磁盘文档形状（unit 信封 + 版本号 + 可选迁移标记 + 可选值）。 */
export interface HighfreqDoc {
  unit: { name: string; version: number }
  /** CAS 版本号：每次成功 update/迁移 +1；从 0 起。 */
  revision: number
  /** 一次性迁移标记（见模块头注释）。 */
  settingsMigrated?: boolean
  rightbarOpenRatio?: number
  tocPinned?: boolean
}

/**
 * 迁移要用的 settings 服务面（src/index.ts 的 SidebarSettingsFace 的结构子集）。
 * 只声明 get：值迁移读 resolved 值；mutate 不进类型（镜像面刻意窄），调用处
 * 做结构化探测（见 ensureSettingsKeysUnset）。
 */
export interface HighfreqSettingsProbe {
  get(): { value?: unknown; revision?: number }
}

/** RPC 挂接方传入的 logger 子集（全部可选，测试桩可不带）。 */
type HighfreqLogger = { warn?: (...args: unknown[]) => void; info?: (...args: unknown[]) => void }

// ── 纯函数：路径解析 / 文档清洗 ─────────────────────────────────────────────

/**
 * 解析 DSH home（仿 ao-local resolveHome 的默认解析链，无 storageHome 覆盖槽）：
 * profileContext.home → $DSH_HOME → ~/.dsh。
 * @param ctx - 宿主插件上下文（profileContext 可缺席，如裸测试桩）。
 * @returns DSH 主目录绝对路径。
 */
export function resolveHome(ctx: Pick<Context, 'profileContext'>): string {
  const fromProfile = typeof ctx?.profileContext?.home === 'string' && ctx.profileContext.home !== ''
    ? ctx.profileContext.home
    : undefined
  if (fromProfile !== undefined) return fromProfile
  const fromEnv = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : undefined
  if (fromEnv !== undefined) return fromEnv
  return join(homedir(), '.dsh')
}

/** 高频偏好文件落点：`<resolveHome(ctx)>/storages/dsh-better-sidebar-highfreq.json`。 */
export function highfreqFilePathOf(ctx: Pick<Context, 'profileContext'>): string {
  return join(resolveHome(ctx), 'storages', HIGHFREQ_STORAGE_FILENAME)
}

/**
 * 占比规范化：有限数字 → clamp 到声明区间 → 四舍五入到 0.001（与客户端回写
 * 同一精度；非有限一律丢弃，由调用方按「键不存在」处理）。
 */
function canonicalRatioOf(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.round(clampRightbarRatio(value) * 1000) / 1000
}

/**
 * 磁盘/线上载荷清洗（纯函数）：垃圾输入逐字段丢弃绝不抛错，`unit`/`revision`
 * 缺失或非法补默认——文件半途损坏时读路径回退成「空但有版本号」的文档，客户端
 * 按键缺省回落默认值，UI 行为不变。
 * @param raw - 任意解析结果。
 * @returns 合法文档（总是完整形状）。
 */
export function sanitizeHighfreqDoc(raw: unknown): HighfreqDoc {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { unit: { name: HIGHFREQ_UNIT_NAME, version: HIGHFREQ_UNIT_VERSION }, revision: 0 }
  }
  const record = raw as Record<string, unknown>
  const revision = typeof record.revision === 'number' && Number.isSafeInteger(record.revision) && record.revision >= 0
    ? record.revision
    : 0
  const doc: HighfreqDoc = { unit: { name: HIGHFREQ_UNIT_NAME, version: HIGHFREQ_UNIT_VERSION }, revision }
  if (record[SETTINGS_MIGRATED_KEY] === true) doc[SETTINGS_MIGRATED_KEY] = true
  const ratio = canonicalRatioOf(record.rightbarOpenRatio)
  if (ratio !== undefined) doc.rightbarOpenRatio = ratio
  if (record.tocPinned === true) doc.tocPinned = true
  return doc
}

/** 文档 → wire 值集：只带存在的键（缺省键由客户端回落默认值）。 */
export function highfreqValuesOf(doc: HighfreqDoc): HighfreqValues {
  const value: HighfreqValues = {}
  if (doc.rightbarOpenRatio !== undefined) value.rightbarOpenRatio = doc.rightbarOpenRatio
  if (doc.tocPinned === true) value.tocPinned = true
  return value
}

// ── 磁盘读写 + 写链串行 ─────────────────────────────────────────────────────

/** 进程内写链：read-modify-write 串行化（防并发 update/迁移交错破坏 CAS）。 */
let highfreqWriteChain: Promise<unknown> = Promise.resolve()

/**
 * 把一次读改写任务串进写链（内部工具）：任务抛错不传染后续任务（链上吞掉），
 * 返回值/异常透传给调用方。
 */
function serializeHighfreqWrite<T>(task: () => Promise<T>): Promise<T> {
  const next = highfreqWriteChain.then(task, task)
  highfreqWriteChain = next.catch(() => undefined)
  return next
}

/**
 * 读取文档：文件不存在（ENOENT）静默回空文档；坏 JSON / 其余读错误 warn 回空
 * 文档——高频偏好丢不得进程，但更丢不得可用性，降级口径与 settings 路由一致。
 */
export async function readHighfreqFile(file: string, logger?: HighfreqLogger): Promise<HighfreqDoc> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'ENOENT') {
      logger?.warn?.('dsh-better-sidebar: 高频偏好存储文件读取失败，回退空文档 (file=%s)', file, error)
    }
    return { unit: { name: HIGHFREQ_UNIT_NAME, version: HIGHFREQ_UNIT_VERSION }, revision: 0 }
  }
  try {
    return sanitizeHighfreqDoc(JSON.parse(text))
  } catch (error) {
    logger?.warn?.('dsh-better-sidebar: 高频偏好存储文件不是合法 JSON，回退空文档 (file=%s)', file, error)
    return { unit: { name: HIGHFREQ_UNIT_NAME, version: HIGHFREQ_UNIT_VERSION }, revision: 0 }
  }
}

/**
 * 原子写入：storages 目录 mkdir -p + 临时文件 + rename（半途失败不留下部分写）；
 * 缩进与尾换行仿 ao-local 的落盘习惯。
 */
export async function writeHighfreqFile(file: string, doc: HighfreqDoc): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const tempFile = `${file}.${randomUUID()}.tmp`
  await writeFile(tempFile, `${JSON.stringify(doc, null, '\t')}\n`, 'utf8')
  await rename(tempFile, file)
}

// ── 一次性迁移（幂等） ───────────────────────────────────────────────────────

/** settings.mutate 的结构探测面（镜像类型刻意不带 mutate；运行时按存在性降级）。 */
interface SettingsMutateFace {
  mutate?(ns: string, ops: ReadonlyArray<{ op: 'unset'; path: readonly string[] }>, expectedRevision?: number): Promise<void>
}

/**
 * 本插件 Loader 行的 entry id（settings 表单以行 id 寻址，行 id 是挂载选择而非
 * 包属性——同 src/index.ts ownEntryId 的判定：包名 + fiber 身份，enabled 同名行
 * 兜底）。本模块不能 import index.ts（组合根），故在包名常量上自持一份。
 * @param ctx - 宿主插件上下文。
 * @returns 行 id；loader 不可用 / 找不到行时 undefined（迁移降级，只种值不删键）。
 */
function ownEntryIdOf(ctx: Context): string | undefined {
  let fallback: string | undefined
  try {
    for (const entry of ctx.loader.entries()) {
      const id = entry.options.id
      if (entry.options.name !== SIDEBAR_PREFS_NS || typeof id !== 'string' || id === '') continue
      if (entry.fiber === ctx.fiber) return id
      if (entry.disabled !== true && fallback === undefined) fallback = id
    }
  } catch (error) {
    // loader 不暴露 entries：迁移降级（不删键），不抛——调用方决定是否记日志。
    (ctx.logger as unknown as HighfreqLogger | undefined)?.warn?.('dsh-better-sidebar: loader entries 不可读，迁移跳过删键', error)
    return undefined
  }
  return fallback
}

/**
 * settings.mutate unset 两个旧键（内部工具）：settings.update 是 sparse merge
 * （undefined 条目在 cloneJsonShaped 被丢弃、mergeLayers 不覆盖），删不掉已声明
 * 字段；mutate unset 是官方缝里唯一的删键路径，且路径在 schema 声明内（字段保持
 * 声明，见 config.ts 注释），过 isVolatilePath 检查。服务缺 mutate 面（旧宿主）
 * 时 warn 降级——键留在 cordis.patch.yml，值已安全在独立文件。
 */
async function ensureSettingsKeysUnset(ctx: Context, settings: HighfreqSettingsProbe): Promise<void> {
  const ns = ownEntryIdOf(ctx)
  if (ns === undefined) {
    (ctx.logger as unknown as HighfreqLogger | undefined)?.warn?.('dsh-better-sidebar: 找不到本插件 Loader 行 (ns=undefined)，迁移跳过删键')
    return
  }
  const mutate = (settings as unknown as SettingsMutateFace).mutate
  if (typeof mutate !== 'function') {
    (ctx.logger as unknown as HighfreqLogger | undefined)?.warn?.('dsh-better-sidebar: settings 服务无 mutate 面 (ns=%s)，旧键暂不删除', ns)
    return
  }
  // 只 unset 这两个路径；其余字段不受影响（mutate 按 path 逐点操作）。
  await mutate.call(settings, ns, [
    { op: 'unset', path: ['tocPinned'] },
    { op: 'unset', path: ['rightbarOpenRatio'] },
  ])
}

/**
 * 一次性迁移主体：settings 文档 resolved 值里仍有的非默认旧值 → 种进独立文件
 * （只填文件缺失的键，绝不覆盖已存在的高频值）→ 落盘（含迁移标记）→ mutate
 * unset 删键。settings 服务缺席 = 整段跳过（不设标记，下次启动重试）。
 */
async function migrateHighfreqPrefsFromSettings(ctx: Context, getSettings: () => HighfreqSettingsProbe | undefined): Promise<void> {
  const settings = getSettings()
  const logger = ctx.logger as unknown as HighfreqLogger | undefined
  // settings 服务缺席（降级部署/启动窗口）：本次不迁移也不设标记，值仍在
  // settings 文档里，下次启动（服务在场时）重试。
  if (settings === undefined) return
  const file = highfreqFilePathOf(ctx)
  // 写链内完成 种值判定+落盘：与并发 highfreq.update 互不交错。
  await serializeHighfreqWrite(async () => {
    // ////////////////  准备数据  start  ////////////////////////////////////
    const doc = await readHighfreqFile(file)
    // 迁移标记在：settings 连读都不读（重复启动零 settings 写入的直接保证）。
    if (doc[SETTINGS_MIGRATED_KEY] === true) return
    const view = settings.get()
    const resolved = view.value !== null && typeof view.value === 'object'
      ? view.value as Record<string, unknown>
      : {}
    // ////////////////  准备数据  end  //////////////////////////////////////
    // ////////////////  核心逻辑（种值判定 + 落盘）  start  ///////////////////
    const next: HighfreqDoc = { ...doc, [SETTINGS_MIGRATED_KEY]: true, revision: doc.revision + 1 }
    // 只种「非默认」旧值（与默认同值种不种结果一致，跳过可少写无意义键）；
    // 文件已有该键时不覆盖——高频文件是迁移后的权威源。
    const ratio = canonicalRatioOf(resolved.rightbarOpenRatio)
    if (doc.rightbarOpenRatio === undefined && ratio !== undefined && ratio !== RIGHTBAR_RATIO_DEFAULT) {
      next.rightbarOpenRatio = ratio
    }
    if (doc.tocPinned === undefined && resolved.tocPinned === true) {
      next.tocPinned = true
    }
    // 先落盘后删键：删键成功而落盘失败会造成值丢失（值源已删）；反之删键失败
    // 只是键留在 cordis.patch.yml（值已安全，客户端不再读那两个键）。
    await writeHighfreqFile(file, next)
    // ////////////////  核心逻辑  end  //////////////////////////////////////
    // ////////////////  逻辑后（settings 删键）  start  //////////////////////
    await ensureSettingsKeysUnset(ctx, settings)
    // ////////////////  逻辑后  end  ////////////////////////////////////////
    logger?.info?.(
      'dsh-better-sidebar: 高频偏好迁移完成 (file=%s, ratioSeed=%s, pinSeed=%s)',
      file,
      String(next.rightbarOpenRatio ?? 'skipped'),
      String(next.tocPinned ?? 'skipped'),
    )
  })
}

/** 进程内迁移 memo：同一进程只跑一次（并发 get/update 共享同一段迁移）。 */
let migrationMemo: Promise<void> | null = null

/**
 * 确保迁移已尝试（进程内一次）：失败只 warn 不上抛——迁移失败不能阻塞高频
 * 读写（值仍在 settings 文档里，标记未设，下次启动自动重试）。
 */
function ensureMigrated(ctx: Context, getSettings: () => HighfreqSettingsProbe | undefined): Promise<void> {
  if (migrationMemo === null) {
    const logger = ctx.logger as unknown as HighfreqLogger | undefined
    migrationMemo = migrateHighfreqPrefsFromSettings(ctx, getSettings).catch((error: unknown) => {
      logger?.warn?.('dsh-better-sidebar: 高频偏好迁移失败（下次启动重试）', error)
    })
  }
  return migrationMemo
}

/**
 * Test-only reset: drops the migration memo so a spec starts from the
 * pristine process state (the storage FILE lives in a fresh tmpdir per
 * test; only this in-process memo carries across). Not used by production
 * code — same posture as md-toc-pin's reset helper.
 */
export function resetHighfreqMigrationForTests(): void {
  migrationMemo = null
}

// ── RPC 处理器（src/index.ts 两行挂接的落点） ────────────────────────────────

/**
 * 'highfreq.get' 处理器：先确保迁移已尝试（幂等），再回现值 + 版本号。
 * @param ctx - 宿主插件上下文（存储路径 / loader / logger）。
 * @param getSettings - settings 服务面惰性取值（迁移用；可返回 undefined）。
 * @param _payload - 无参数（保留形参位与 settings.get 对齐）。
 * @returns { value, revision }。
 */
export async function highfreqGet(
  ctx: Context,
  getSettings: () => HighfreqSettingsProbe | undefined,
  _payload: unknown,
): Promise<HighfreqView> {
  await ensureMigrated(ctx, getSettings)
  const doc = await serializeHighfreqWrite(() => readHighfreqFile(highfreqFilePathOf(ctx), ctx.logger))
  return { value: highfreqValuesOf(doc), revision: doc.revision }
}

/**
 * 'highfreq.update' 处理器：merge patch + expectedRevision CAS，串行写链内
 * 完成 读→校验→合并→落盘。冲突抛 SidebarError('highfreq-conflict')（与
 * settings-conflict 同形，HTTP 409）；载荷形状不对抛 bad-request。
 * @returns 写后的 { value, revision }。
 */
export async function highfreqUpdate(
  ctx: Context,
  getSettings: () => HighfreqSettingsProbe | undefined,
  payload: unknown,
): Promise<HighfreqView> {
  await ensureMigrated(ctx, getSettings)
  // ////////////////  校验参数  start  //////////////////////////////////////
  const record = payload as { patch?: unknown; expectedRevision?: unknown } | null
  const patch = record?.patch
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new SidebarError('bad-request', 'patch must be a plain object')
  }
  const expectedRevision = typeof record?.expectedRevision === 'number' ? record.expectedRevision : undefined
  const source = patch as Record<string, unknown>
  for (const key of Object.keys(source)) {
    if (key !== 'rightbarOpenRatio' && key !== 'tocPinned') {
      // 与 settings 缝同一立场：schema 未声明的字段拒收（客户端只发已知键）。
      throw new SidebarError('bad-request', `unknown highfreq pref field "${key}"`)
    }
  }
  const ratio = 'rightbarOpenRatio' in source ? canonicalRatioOf(source.rightbarOpenRatio) : undefined
  if ('rightbarOpenRatio' in source && ratio === undefined) {
    throw new SidebarError('bad-request', '"rightbarOpenRatio" must be a finite number')
  }
  const pin = 'tocPinned' in source ? (source.tocPinned === true) : undefined
  if ('tocPinned' in source && typeof source.tocPinned !== 'boolean') {
    throw new SidebarError('bad-request', '"tocPinned" must be a boolean')
  }
  // ////////////////  校验参数  end  ////////////////////////////////////////
  // ////////////////  核心逻辑（读改写串行）  start  /////////////////////////
  const file = highfreqFilePathOf(ctx)
  return await serializeHighfreqWrite(async () => {
    const doc = await readHighfreqFile(file, ctx.logger)
    if (expectedRevision !== undefined && doc.revision !== expectedRevision) {
      throw new SidebarError(
        'highfreq-conflict',
        `highfreq prefs changed since it was read (expected revision ${String(expectedRevision)}, now ${String(doc.revision)})`,
        409,
      )
    }
    const next: HighfreqDoc = { ...doc, revision: doc.revision + 1 }
    if (ratio !== undefined) next.rightbarOpenRatio = ratio
    if (pin !== undefined) {
      // false 落盘为「键不存在」：默认值不占文档空间（读路径回落同一结果）。
      if (pin) next.tocPinned = true
      else delete next.tocPinned
    }
    await writeHighfreqFile(file, next)
    return { value: highfreqValuesOf(next), revision: next.revision }
  })
  // ////////////////  核心逻辑  end  ////////////////////////////////////////
}
