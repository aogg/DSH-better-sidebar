/**
 * 「用户执行日志」（命令页手动触发的 cmd-run 执行记录）：数据面纯逻辑 + 服务
 * 路由（commands.execLog）。与 agent 工具调用的「执行历史」
 * （command-history-extract.ts，读会话事件）互补——用户在命令页点「运行」的
 * 执行宿主日志里没有，落在这里。
 *
 * 存储：插件既有 settings 文档的 `pluginSettings['__cmdExecLog']` blob
 * （`__` 前缀 = 不是 descriptor id 的保留键，与 `__project` 同款），形状
 * `{ version: 1, rows: ExecLogRow[] }`。全局 blob + 每行带 `sessionId` 标注；
 * 写入走本模块的**串行写队列**（promise 链），读改写整体提交——并发 append/
 * update 永不互相覆盖。上限 {@link EXEC_LOG_MAX_ROWS}=200 条、新→旧、超出丢
 * 最旧；`outputTail` 截到 {@link EXEC_LOG_TAIL_MAX_CHARS}=4000 字符并打
 * `truncated` 标记。
 *
 * 路由（/sidebar JSON API 的 `commands.execLog`，`op` 分派）：
 * - `append`：铸 id（服务端），落 `running` 行，回整行；
 * - `update`：按 id 归并终态（status/exitCode/finishedAt/outputTail/truncated）；
 * - `list`：回某 sessionId 的行（新→旧）+ 库里是否发生过淘汰；
 * - `clear`：只清该 sessionId 的用户行（其余会话的历史不动）。
 *
 * 形状收窄全部防御式（normalizeExecLog 逐字段）：一份半损坏的 blob 不应该让
 * 命令页打挂。本模块无 I/O、无框架依赖，宿主路由与测试环境都直接导入（同
 * prompt-history-store.ts 的先例）。
 */

/** 一条用户执行记录（wire 形状；客户端按这些字段实现，勿改名）。 */
export interface ExecLogRow {
  /** 服务端铸造的稳定 id（uuid；update/clear 的定位键）。 */
  id: string
  /** 执行所在的会话（cmd-run tab 的 scope.sessionId）。 */
  sessionId: string
  /** 来源：命令条目 / 脚本卡 / 再次运行（历史或重跑按钮）。 */
  source: 'command' | 'script' | 'rerun' | 'history'
  /** 展示名（命令名 / 脚本名 / tab 标题）。 */
  name: string
  /** 实际注入终端的完整命令行（含 `cd 'dir' && ` 前缀）。 */
  commandline: string
  /** 运行目录（可缺席：命令行带 cd 前缀时才解析得出）。 */
  workdir?: string
  /** 开始时间（epoch ms，append 时铸造）。 */
  startedAt: number
  /** 结束时间（epoch ms；终态 update 时落格）。 */
  finishedAt?: number
  /** 状态：执行中 / 成功 / 失败 / 用户停止。 */
  status: 'running' | 'ok' | 'fail' | 'stopped'
  /** 退出码（exited 且宿主给出时才有）。 */
  exitCode?: number
  /** 输出尾部（≤4000 字符；采集缺席时缺席——视图给占位提示）。 */
  outputTail?: string
  /** outputTail 是否被截断。 */
  truncated?: boolean
}

/** 存储_blob 的形状（settings 文档里 `pluginSettings['__cmdExecLog']` 的值）。 */
export interface ExecLogStore {
  version: 1
  /** 新→旧（append 前插）。 */
  rows: ExecLogRow[]
}

/** 库的总行数上限（新→旧，超出丢最旧；计划书定的 200）。 */
export const EXEC_LOG_MAX_ROWS = 200

/** 单行 outputTail 的字符上限（计划书定的 4000）。 */
export const EXEC_LOG_TAIL_MAX_CHARS = 4000

/** 合法来源集合（normalize 逐字段收窄用）。 */
const SOURCES: readonly ExecLogRow['source'][] = ['command', 'script', 'rerun', 'history']

/** 合法状态集合。 */
const STATUSES: readonly ExecLogRow['status'][] = ['running', 'ok', 'fail', 'stopped']

/** settings 文档里的 blob 键（`__` 前缀保留键，非 descriptor id）。 */
export const EXEC_LOG_SETTINGS_KEY = '__cmdExecLog'

/** 空库（blob 缺席 / 损坏时的降级形态）。 */
export function emptyExecLogStore(): ExecLogStore {
  return { version: 1, rows: [] }
}

/** 规范化一个有限数字（NaN/Infinity/负数 → undefined）。 */
function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** 收窄一行：形状不符的字段丢默认值，致命字段（id/sessionId/status）不符整行丢弃。 */
function normalizeRow(value: unknown): ExecLogRow | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || record.id === '') return undefined
  if (typeof record.sessionId !== 'string' || record.sessionId === '') return undefined
  if (typeof record.commandline !== 'string') return undefined
  const source = SOURCES.find(candidate => candidate === record.source)
  if (source === undefined) return undefined
  const status = STATUSES.find(candidate => candidate === record.status)
  if (status === undefined) return undefined
  const startedAt = finiteNumber(record.startedAt)
  if (startedAt === undefined) return undefined
  return {
    id: record.id,
    sessionId: record.sessionId,
    source,
    // name 只是展示名（垃圾 → 空串，视图退命令行首行）；commandline 才是行
    // 的核心（非字符串整行丢弃，见上面的致命字段检查）。
    name: typeof record.name === 'string' ? record.name.slice(0, 200) : '',
    commandline: record.commandline.slice(0, 8000),
    ...(typeof record.workdir === 'string' && record.workdir !== '' ? { workdir: record.workdir } : {}),
    startedAt,
    ...(finiteNumber(record.finishedAt) !== undefined ? { finishedAt: finiteNumber(record.finishedAt) } : {}),
    status,
    ...(finiteNumber(record.exitCode) !== undefined ? { exitCode: Math.trunc(record.exitCode as number) } : {}),
    ...(typeof record.outputTail === 'string' && record.outputTail !== ''
      ? { outputTail: record.outputTail.slice(0, EXEC_LOG_TAIL_MAX_CHARS) }
      : {}),
    ...(record.truncated === true ? { truncated: true } : {}),
  }
}

/**
 * 把磁盘/设置文档里读到的任意 JSON 收敛成合法库：逐字段防御，坏行丢弃，
 * 超限行数丢最旧（老库超限时静默收敛到上限）。
 */
export function normalizeExecLog(raw: unknown): ExecLogStore {
  const rowsValue = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as { rows?: unknown }).rows
    : undefined
  if (!Array.isArray(rowsValue)) return emptyExecLogStore()
  const rows: ExecLogRow[] = []
  for (const item of rowsValue) {
    const row = normalizeRow(item)
    if (row !== undefined) rows.push(row)
    if (rows.length >= EXEC_LOG_MAX_ROWS) break
  }
  return { version: 1, rows }
}

/** wire 侧 append 的输入（id/startedAt 由服务端铸造，客户端不带）。 */
export interface ExecLogAppendInput {
  sessionId: string
  source: ExecLogRow['source']
  name: string
  commandline: string
  workdir?: string
  outputTail?: string
  truncated?: boolean
}

/** wire 侧 update 的输入：id 定位，终态字段按给者归并（不给的字段不动）。 */
export interface ExecLogUpdateInput {
  id: string
  status?: ExecLogRow['status']
  exitCode?: number | null
  finishedAt?: number | null
  outputTail?: string | null
  truncated?: boolean | null
}

/** 一个归并进库的写操作（wire 形状；op 分派的载荷）。 */
export type ExecLogOp =
  | ({ op: 'append' } & ExecLogAppendInput)
  | ({ op: 'update' } & ExecLogUpdateInput)
  | { op: 'list'; sessionId: string }
  | { op: 'clear'; sessionId: string }

/**
 * 把一个写操作归并进库（纯函数，返回新库不改入参）。append 铸 id 与
 * startedAt（由调用方传入，保持确定性可单测）；update 只落显式给出的终态
 * 字段（exitCode/finishedAt/outputTail 传 null 表示明确清空，缺席表示不动）；
 * clear 只移除该 sessionId 的行。绝不让日志写入把调用方打挂：未知 id / 空值
 * 按原样返回。
 */
export function applyExecLogOp(
  store: ExecLogStore,
  op: ExecLogOp,
  mint: { id: string; now: number },
): ExecLogStore {
  if (op.op === 'append') {
    if (typeof op.sessionId !== 'string' || op.sessionId === '') return store
    if (typeof op.commandline !== 'string' || op.commandline === '') return store
    const source = SOURCES.find(candidate => candidate === op.source)
    if (source === undefined) return store
    const tail = typeof op.outputTail === 'string' && op.outputTail !== ''
      ? op.outputTail.slice(0, EXEC_LOG_TAIL_MAX_CHARS)
      : undefined
    const row: ExecLogRow = {
      id: mint.id,
      sessionId: op.sessionId,
      source,
      name: (typeof op.name === 'string' ? op.name : '').slice(0, 200),
      commandline: op.commandline.slice(0, 8000),
      ...(typeof op.workdir === 'string' && op.workdir !== '' ? { workdir: op.workdir } : {}),
      startedAt: mint.now,
      status: 'running',
      ...(tail !== undefined ? { outputTail: tail, ...(op.truncated === true ? { truncated: true } : {}) } : {}),
    }
    // 新→旧：append 前插；超限丢最旧（数组尾）。
    const rows = [row, ...store.rows].slice(0, EXEC_LOG_MAX_ROWS)
    return { version: 1, rows }
  }
  if (op.op === 'update') {
    if (typeof op.id !== 'string' || op.id === '') return store
    const index = store.rows.findIndex(row => row.id === op.id)
    if (index === -1) return store
    const current = store.rows[index]!
    const status = STATUSES.find(candidate => candidate === op.status)
    // null = 明确清空该字段（终态行不该再带着旧 tail 之类）；缺席 = 不动。
    const cleared = (value: unknown): boolean => value === null
    const tailValue = typeof op.outputTail === 'string' && op.outputTail !== ''
      ? { outputTail: op.outputTail.slice(0, EXEC_LOG_TAIL_MAX_CHARS) }
      : {}
    const exitValue = cleared(op.exitCode)
      ? {}
      : finiteNumber(op.exitCode) !== undefined
        ? { exitCode: Math.trunc(op.exitCode as number) }
        : {}
    const finishedValue = cleared(op.finishedAt)
      ? {}
      : finiteNumber(op.finishedAt) !== undefined
        ? { finishedAt: finiteNumber(op.finishedAt) }
        : {}
    const next: ExecLogRow = {
      ...current,
      ...(status !== undefined ? { status } : {}),
      ...exitValue,
      ...finishedValue,
      ...tailValue,
      ...(op.truncated === null
        ? {}
        : op.truncated === true
          ? { truncated: true }
          : op.truncated === false
            ? { truncated: undefined }
            : {}),
    }
    const rows = [...store.rows]
    rows[index] = next
    return { version: 1, rows }
  }
  if (op.op === 'clear') {
    if (typeof op.sessionId !== 'string' || op.sessionId === '') return store
    const rows = store.rows.filter(row => row.sessionId !== op.sessionId)
    if (rows.length === store.rows.length) return store
    return { version: 1, rows }
  }
  return store
}

/** list 的出参：该会话的行（新→旧）+ 库里是否发生过上限淘汰。 */
export interface ExecLogListResult {
  rows: ExecLogRow[]
  /** 库当前已到上限（再 append 会丢最旧）。 */
  capped: boolean
}

/** list：过滤 sessionId（新→旧序保持库序）。 */
export function execLogListOf(store: ExecLogStore, sessionId: string): ExecLogListResult {
  const rows = store.rows.filter(row => row.sessionId === sessionId)
  return { rows, capped: store.rows.length >= EXEC_LOG_MAX_ROWS }
}

/** 本模块消费的 settings 面（getSettings/updateSettings 的最小形状）。 */
export interface ExecLogSettingsFace {
  get(): { value?: unknown; revision?: number }
  update(patch: Record<string, unknown>, expectedRevision?: number): Promise<{ value?: unknown; revision?: number }>
}

/** settings 文档值里取 pluginSettings 开放图（形状不符按空图处理）。 */
function pluginSettingsOf(value: unknown): Record<string, unknown> {
  const record = value !== null && typeof value === 'object' ? (value as { pluginSettings?: unknown }) : undefined
  const map = record?.pluginSettings
  return map !== null && typeof map === 'object' && !Array.isArray(map)
    ? map as Record<string, unknown>
    : {}
}

/**
 * `commands.execLog` 路由处理器（src/index.ts 合入 api 记录）：读改写走同一条
 * **串行写队列**（promise 链），与客户端 plugin-settings 队列同款契约——并发
 * append/update 永不读旧写丢。settings 服务缺席（极简部署）时读返回空库、写
 * 抛错——调用方（客户端上报）静默降级，不阻塞执行主流程。
 */
export function createExecLogApi(settings: () => ExecLogSettingsFace | undefined): {
  execLog(payload: unknown): Promise<ExecLogListResult | ExecLogRow>
} {
  // 串行写队列：链上每环读最新文档→归并→整体提交。失败向上抛给 wire 层，
  // 但队列本身永远续链（一条失败不能堵死后续写入）。
  let queue: Promise<unknown> = Promise.resolve()
  const mutate = (op: ExecLogOp & ({ op: 'append' } | { op: 'update' } | { op: 'clear' })): Promise<ExecLogStore> => {
    const run = queue.then(async (): Promise<ExecLogStore> => {
      const face = settings()
      if (face === undefined) throw new Error('the settings service is not mounted in this deployment')
      const current = normalizeExecLog(pluginSettingsOf(face.get().value)[EXEC_LOG_SETTINGS_KEY])
      const mint = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        now: Date.now(),
      }
      const next = applyExecLogOp(current, op, mint)
      // 只回写本插件自己的 blob 键：patch 携带完整 pluginSettings 开放图
      // （settings.update 的 patch 语义 = 按键合并/替换，见客户端同款用法）。
      await face.update({ pluginSettings: { ...pluginSettingsOf(face.get().value), [EXEC_LOG_SETTINGS_KEY]: next } })
      return next
    })
    queue = run.then(() => undefined, () => undefined)
    return run
  }
  return {
    async execLog(payload: unknown): Promise<ExecLogListResult | ExecLogRow> {
      const record = payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
      const sessionId = typeof record.sessionId === 'string' ? record.sessionId : ''
      const opValue = record.op
      if (opValue === 'list') {
        const face = settings()
        if (face === undefined) return { rows: [], capped: false }
        return execLogListOf(normalizeExecLog(pluginSettingsOf(face.get().value)[EXEC_LOG_SETTINGS_KEY]), sessionId)
      }
      if (opValue === 'append') {
        const source = record.source
        if (typeof source !== 'string' || !SOURCES.includes(source as ExecLogRow['source'])) {
          throw new Error('execLog append requires source')
        }
        if (typeof record.commandline !== 'string' || record.commandline === '') {
          throw new Error('execLog append requires commandline')
        }
        const next = await mutate({
          op: 'append',
          sessionId,
          source: source as ExecLogRow['source'],
          name: typeof record.name === 'string' ? record.name : '',
          commandline: record.commandline,
          ...(typeof record.workdir === 'string' ? { workdir: record.workdir } : {}),
          ...(typeof record.outputTail === 'string' ? { outputTail: record.outputTail } : {}),
          ...(record.truncated === true ? { truncated: true } : {}),
        })
        // 回整行（客户端拿 id 做后续 update 的定位键）：就是最新一行。
        return next.rows[0]!
      }
      if (opValue === 'update') {
        if (typeof record.id !== 'string' || record.id === '') throw new Error('execLog update requires id')
        await mutate({
          op: 'update',
          id: record.id,
          ...(record.status !== undefined ? { status: record.status as ExecLogRow['status'] } : {}),
          ...(record.exitCode !== undefined ? { exitCode: record.exitCode as number | null } : {}),
          ...(record.finishedAt !== undefined ? { finishedAt: record.finishedAt as number | null } : {}),
          ...(record.outputTail !== undefined ? { outputTail: record.outputTail as string | null } : {}),
          ...(record.truncated !== undefined ? { truncated: record.truncated as boolean | null } : {}),
        })
        return { rows: [], capped: false }
      }
      if (opValue === 'clear') {
        await mutate({ op: 'clear', sessionId })
        return { rows: [], capped: false }
      }
      throw new Error('execLog requires op: append | update | list | clear')
    },
  }
}
