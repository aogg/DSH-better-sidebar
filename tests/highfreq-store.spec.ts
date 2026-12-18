/**
 * 高频偏好独立存储（src/highfreq-store.ts）：磁盘行（原子写往返/坏 JSON 回退/
 * CAS 冲突/未知键拒收/merge patch）与一次性迁移（种值 + settings.mutate unset
 * 删键、迁移标记幂等——重复调用绝不产生第二次 settings 写入、文件已有值不覆盖、
 * settings 服务缺席降级、无 mutate 面降级）。磁盘用例走临时目录，ctx 用结构
 * 桩（profileContext.home / loader.entries / logger）。
 */
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HIGHFREQ_STORAGE_FILENAME,
  highfreqFilePathOf,
  highfreqGet,
  highfreqUpdate,
  readHighfreqFile,
  resetHighfreqMigrationForTests,
  resolveHome,
  sanitizeHighfreqDoc,
  writeHighfreqFile,
  type HighfreqDoc,
  type HighfreqSettingsProbe,
} from '../src/highfreq-store.ts'
import type { Context } from '../src/context-types.ts'

/** 结构桩 ctx：只有 profileContext.home / loader / logger 被消费。 */
function fakeCtx(home: string, options: {
  entryId?: string
  logger?: { warn: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn> }
} = {}): Context {
  const fiber = { id: 'test-fiber' }
  const loader = options.entryId === undefined
    ? undefined
    : { entries: () => [{ options: { id: options.entryId, name: 'dsh-better-sidebar' }, fiber }] }
  return {
    profileContext: { home },
    fiber,
    loader,
    logger: options.logger,
  } as unknown as Context

}

/** settings 服务桩：get 回固定 resolved 值，mutate 记录 ops。 */
function fakeSettings(value: unknown): HighfreqSettingsProbe & {
  mutate: ReturnType<typeof vi.fn>
} {
  return {
    get: () => ({ value }),
    mutate: vi.fn(async () => {}),
  }
}

describe('高频偏好独立存储（磁盘行）', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-highfreq-'))
    resetHighfreqMigrationForTests()
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('resolveHome/highfreqFilePathOf：profileContext.home 优先，storages/ 下固定文件名', () => {
    expect(resolveHome(fakeCtx('/home/x/.dsh'))).toBe('/home/x/.dsh')
    expect(highfreqFilePathOf(fakeCtx('/home/x/.dsh'))).toBe(join('/home/x/.dsh', 'storages', HIGHFREQ_STORAGE_FILENAME))
    // home 缺席时按 resolveHome 链兜底（$DSH_HOME → ~/.dsh），与 ao-local 同序。
    const envHome = process.env.DSH_HOME !== undefined && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
    expect(resolveHome(fakeCtx(''))).toBe(envHome)
  })

  it('sanitizeHighfreqDoc：垃圾输入回空文档（revision 0），合法字段保留', () => {
    expect(sanitizeHighfreqDoc('garbage')).toEqual({ unit: { name: 'dsh-better-sidebar-highfreq', version: 1 }, revision: 0 })
    expect(sanitizeHighfreqDoc(null)).toEqual({ unit: { name: 'dsh-better-sidebar-highfreq', version: 1 }, revision: 0 })
    const doc = sanitizeHighfreqDoc({ revision: 7, rightbarOpenRatio: 2.5, tocPinned: 'yes', settingsMigrated: true })
    expect(doc.revision).toBe(7)
    expect(doc.rightbarOpenRatio).toBe(0.7) // clamp 到声明区间
    expect(doc.tocPinned).toBeUndefined()
    expect(doc.settingsMigrated).toBe(true)
  })

  it('write+read 原子往返：unit 信封、缩进落盘、坏 JSON 回空文档', async () => {
    const file = join(dir, 'storages', HIGHFREQ_STORAGE_FILENAME)
    const doc: HighfreqDoc = { unit: { name: 'dsh-better-sidebar-highfreq', version: 1 }, revision: 3, rightbarOpenRatio: 0.414, tocPinned: true }
    await writeHighfreqFile(file, doc)
    const onDisk = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    expect(onDisk.unit).toEqual({ name: 'dsh-better-sidebar-highfreq', version: 1 })
    expect(onDisk.rightbarOpenRatio).toBe(0.414)
    expect(await readHighfreqFile(file)).toEqual(doc)
    // 原子写（tmp + rename）不留临时文件。
    expect(await readdir(join(dir, 'storages'))).toEqual([HIGHFREQ_STORAGE_FILENAME])
    await writeFile(file, '{broken', 'utf8')
    expect(await readHighfreqFile(file)).toEqual({ unit: { name: 'dsh-better-sidebar-highfreq', version: 1 }, revision: 0 })
  })

  it('highfreqUpdate：merge patch、CAS 命中推进 revision、缺省键回落', async () => {
    const ctx = fakeCtx(dir)
    await highfreqUpdate(ctx, () => undefined, { patch: { tocPinned: true } })
    const view = await highfreqGet(ctx, () => undefined, {})
    expect(view).toEqual({ value: { tocPinned: true }, revision: 1 })
    await highfreqUpdate(ctx, () => undefined, { patch: { rightbarOpenRatio: 0.5 }, expectedRevision: 1 })
    expect(await highfreqGet(ctx, () => undefined, {})).toEqual({ value: { rightbarOpenRatio: 0.5, tocPinned: true }, revision: 2 })
  })

  it('highfreqUpdate：CAS 过期抛 highfreq-conflict（与 settings-conflict 同形 409）', async () => {
    const ctx = fakeCtx(dir)
    await highfreqUpdate(ctx, () => undefined, { patch: { tocPinned: true } })
    await expect(highfreqUpdate(ctx, () => undefined, { patch: { tocPinned: false }, expectedRevision: 99 }))
      .rejects.toMatchObject({ code: 'highfreq-conflict', status: 409 })
  })

  it('highfreqUpdate：非对象 patch / 未知键 / 非法值抛 bad-request，落盘不受影响', async () => {
    const ctx = fakeCtx(dir)
    await expect(highfreqUpdate(ctx, () => undefined, { patch: 'no' })).rejects.toMatchObject({ code: 'bad-request' })
    await expect(highfreqUpdate(ctx, () => undefined, { patch: { evil: 1 } })).rejects.toMatchObject({ code: 'bad-request' })
    await expect(highfreqUpdate(ctx, () => undefined, { patch: { rightbarOpenRatio: 'wide' } })).rejects.toMatchObject({ code: 'bad-request' })
    await expect(highfreqUpdate(ctx, () => undefined, { patch: { tocPinned: 1 } })).rejects.toMatchObject({ code: 'bad-request' })
    expect(await highfreqGet(ctx, () => undefined, {})).toEqual({ value: {}, revision: 0 })
  })

  it('highfreqUpdate：tocPinned false 落盘为键不存在（读回默认），文档不留垃圾', async () => {
    const ctx = fakeCtx(dir)
    await highfreqUpdate(ctx, () => undefined, { patch: { tocPinned: true } })
    await highfreqUpdate(ctx, () => undefined, { patch: { tocPinned: false } })
    const view = await highfreqGet(ctx, () => undefined, {})
    expect(view.value).toEqual({})
    const doc = await readHighfreqFile(highfreqFilePathOf(ctx))
    expect(doc.tocPinned).toBeUndefined()
  })
})

describe('高频偏好一次性迁移（幂等）', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-highfreq-migrate-'))
    resetHighfreqMigrationForTests()
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('首次 get：settings 旧值种进文件 + mutate unset 删键；再 get 不再产生第二次 settings 写入', async () => {
    const ctx = fakeCtx(dir, { entryId: 'better-sidebar' })
    const settings = fakeSettings({ rightbarOpenRatio: 0.414, tocPinned: true })
    expect(await highfreqGet(ctx, () => settings, {})).toEqual({ value: { rightbarOpenRatio: 0.414, tocPinned: true }, revision: 1 })
    expect(settings.mutate).toHaveBeenCalledTimes(1)
    expect(settings.mutate.mock.calls[0]?.[0]).toBe('better-sidebar')
    expect(settings.mutate.mock.calls[0]?.[1]).toEqual([
      { op: 'unset', path: ['tocPinned'] },
      { op: 'unset', path: ['rightbarOpenRatio'] },
    ])
    // 幂等核心：标记已设 → 后续调用（模拟重复启动）连 settings.get 都不再触，
    // mutate 绝不二次调用。
    settings.get = vi.fn(() => ({ value: {} }))
    expect(await highfreqGet(ctx, () => settings, {})).toEqual({ value: { rightbarOpenRatio: 0.414, tocPinned: true }, revision: 1 })
    expect(settings.mutate).toHaveBeenCalledTimes(1)
  })

  it('settings 旧值等于默认值时不种键（文档最小化），但删键照做、标记照设', async () => {
    const ctx = fakeCtx(dir, { entryId: 'better-sidebar' })
    const settings = fakeSettings({ rightbarOpenRatio: 0.35, tocPinned: false })
    expect(await highfreqGet(ctx, () => settings, {})).toEqual({ value: {}, revision: 1 })
    expect(settings.mutate).toHaveBeenCalledTimes(1)
    const doc = await readHighfreqFile(highfreqFilePathOf(ctx))
    expect(doc.settingsMigrated).toBe(true)
    expect(doc.rightbarOpenRatio).toBeUndefined()
  })

  it('文件已有该键时不覆盖（高频文件是权威源），删键照做', async () => {
    const ctx = fakeCtx(dir, { entryId: 'better-sidebar' })
    await writeHighfreqFile(highfreqFilePathOf(ctx), {
      unit: { name: 'dsh-better-sidebar-highfreq', version: 1 },
      revision: 5,
      rightbarOpenRatio: 0.6,
    })
    const settings = fakeSettings({ rightbarOpenRatio: 0.414, tocPinned: true })
    expect(await highfreqGet(ctx, () => settings, {})).toEqual({ value: { rightbarOpenRatio: 0.6, tocPinned: true }, revision: 6 })
    expect(settings.mutate).toHaveBeenCalledTimes(1)
  })

  it('settings 服务缺席：不迁移不设标记（下次启动重试），get 回空值', async () => {
    const ctx = fakeCtx(dir, { entryId: 'better-sidebar' })
    expect(await highfreqGet(ctx, () => undefined, {})).toEqual({ value: {}, revision: 0 })
    const doc = await readHighfreqFile(highfreqFilePathOf(ctx))
    expect(doc.settingsMigrated).toBeUndefined()
  })

  it('settings 无 mutate 面：值已种、标记已设、只 warn 不抛（键留在文档，值已安全）', async () => {
    const logger = { warn: vi.fn(), info: vi.fn() }
    const ctx = fakeCtx(dir, { entryId: 'better-sidebar', logger })
    const settings: HighfreqSettingsProbe = { get: () => ({ value: { tocPinned: true } }) }
    expect(await highfreqGet(ctx, () => settings, {})).toEqual({ value: { tocPinned: true }, revision: 1 })
    const doc = await readHighfreqFile(highfreqFilePathOf(ctx))
    expect(doc.settingsMigrated).toBe(true)
    expect(logger.warn).toHaveBeenCalled()
  })

  it('loader 找不到行（无 entryId 桩）：删键降级，种值/标记照常', async () => {
    const ctx = fakeCtx(dir)
    const settings = fakeSettings({ rightbarOpenRatio: 0.414 })
    expect(await highfreqGet(ctx, () => settings, {})).toEqual({ value: { rightbarOpenRatio: 0.414 }, revision: 1 })
    expect(settings.mutate).not.toHaveBeenCalled()
    const doc = await readHighfreqFile(highfreqFilePathOf(ctx))
    expect(doc.settingsMigrated).toBe(true)
  })

  it('update 也走迁移前置（get 前的 update 先完成迁移）', async () => {
    const ctx = fakeCtx(dir, { entryId: 'better-sidebar' })
    const settings = fakeSettings({ tocPinned: true })
    await highfreqUpdate(ctx, () => settings, { patch: { rightbarOpenRatio: 0.5 } })
    // 迁移先跑（种 tocPinned），update 后写 ratio。
    expect(await highfreqGet(ctx, () => settings, {})).toEqual({ value: { rightbarOpenRatio: 0.5, tocPinned: true }, revision: 2 })
    expect(settings.mutate).toHaveBeenCalledTimes(1)
  })
})
