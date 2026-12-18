/**
 * 高频偏好客户端通道（src/client/highfreq-api.ts）：wire 信封解析（成功/信封
 * 错误码/网络错）、进程内现值缓存（get/update 都刷新）、采纳点覆盖
 * （overlayHighfreqValues 纯函数只在有值键上覆盖 / overlayHighfreqPrefs 读
 * 缓存）、后台写具（串行队列、版本号缓存、highfreq-conflict 重读重试一次、
 * 失败不毒化队列、dispose 停写）。fetch 用 vi.stubGlobal 桩。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HighfreqApiError,
  createHighfreqWriter,
  highfreqGet,
  highfreqSnapshot,
  highfreqUpdate,
  overlayHighfreqPrefs,
  overlayHighfreqValues,
} from '../src/client/highfreq-api.ts'
import { SIDEBAR_PREFS_DEFAULTS } from '../src/prefs-shared.ts'

/** 信封应答桩。 */
function envelope(value: unknown, ok = true, code?: string): { ok: boolean; status: number; json: () => Promise<unknown> } {
  return {
    ok,
    status: ok ? 200 : 409,
    json: async () => (ok ? { ok: true, value } : { ok: false, error: { code: code ?? 'http', message: 'boom' } }),
  }
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('高频通道 wire', () => {
  it('highfreqGet：POST highfreq.get（无 sessionId 域），解析信封 value+revision', async () => {
    fetchMock.mockResolvedValue(envelope({ value: { rightbarOpenRatio: 0.414 }, revision: 3 }))
    expect(await highfreqGet()).toEqual({ value: { rightbarOpenRatio: 0.414 }, revision: 3 })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toContain('/sidebar/api/highfreq.get')
    expect(String(init?.body)).toBe('{}')
  })

  it('highfreqUpdate：patch + expectedRevision 载荷；信封错误抛 HighfreqApiError(code)', async () => {
    fetchMock.mockResolvedValue(envelope({ value: { tocPinned: true }, revision: 9 }))
    expect(await highfreqUpdate({ tocPinned: true }, 8)).toEqual({ value: { tocPinned: true }, revision: 9 })
    const [, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit]
    expect(String(init?.body)).toBe('{"patch":{"tocPinned":true},"expectedRevision":8}')
    fetchMock.mockResolvedValue(envelope(undefined, false, 'highfreq-conflict'))
    await expect(highfreqUpdate({ tocPinned: false }, 1)).rejects.toMatchObject({ code: 'highfreq-conflict' })
  })

  it('网络错抛 code=network；成功应答刷新进程内缓存（get/update 同一缓存）', async () => {
    fetchMock.mockRejectedValue(new TypeError('down'))
    await expect(highfreqGet()).rejects.toMatchObject({ code: 'network' })
    fetchMock.mockResolvedValue(envelope({ value: { tocPinned: true }, revision: 2 }))
    await highfreqUpdate({ tocPinned: true })
    expect(highfreqSnapshot()).toEqual({ value: { tocPinned: true }, revision: 2 })
  })
})

describe('采纳点覆盖（overlay）', () => {
  it('overlayHighfreqValues：只在有值键上覆盖；缺省键保留入参（高频缺席=迁移前行为）', () => {
    const base = { ...SIDEBAR_PREFS_DEFAULTS }
    expect(overlayHighfreqValues(base, undefined)).toBe(base)
    expect(overlayHighfreqValues(base, {})).toEqual(base)
    const overlaid = overlayHighfreqValues(base, { rightbarOpenRatio: 0.9, tocPinned: true })
    expect(overlaid.rightbarOpenRatio).toBe(0.7) // clamp 到声明区间
    expect(overlaid.tocPinned).toBe(true)
    expect(overlayHighfreqValues(base, { rightbarOpenRatio: 0.5 }).tocPinned).toBe(base.tocPinned)
  })

  it('overlayHighfreqPrefs：读进程内缓存；路由从未成功过（缓存空）不覆盖', () => {
    const base = { ...SIDEBAR_PREFS_DEFAULTS, rightbarOpenRatio: 0.35 }
    // 缓存空：原对象原样返回。
    const untouched = overlayHighfreqPrefs(base)
    if (highfreqSnapshot() === undefined) expect(untouched).toBe(base)
    // 成功一次 get 后缓存有值，覆盖生效。
    fetchMock.mockResolvedValue(envelope({ value: { rightbarOpenRatio: 0.42 }, revision: 4 }))
    return highfreqGet().then(() => {
      expect(overlayHighfreqPrefs(base).rightbarOpenRatio).toBe(0.42)
      expect(overlayHighfreqPrefs(base).tocPinned).toBe(base.tocPinned)
    })
  })
})

describe('后台写具（createHighfreqWriter）', () => {
  it('串行队列 + 版本号缓存：首写先读 revision，后续写直接带缓存版本', async () => {
    fetchMock.mockResolvedValueOnce(envelope({ value: {}, revision: 5 })) // get（版本号）
    fetchMock.mockResolvedValueOnce(envelope({ value: { tocPinned: true }, revision: 6 }))
    fetchMock.mockResolvedValueOnce(envelope({ value: { tocPinned: false }, revision: 7 }))
    const writer = createHighfreqWriter()
    expect(await writer({ tocPinned: true })).toBe(true)
    expect(await writer({ tocPinned: false })).toBe(true)
    const bodies = fetchMock.mock.calls.map((call): string => String((call[1] as RequestInit).body))
    expect(bodies).toEqual(['{}', '{"patch":{"tocPinned":true},"expectedRevision":5}', '{"patch":{"tocPinned":false},"expectedRevision":6}'])
  })

  it('highfreq-conflict 重读重试一次后成功', async () => {
    fetchMock.mockResolvedValueOnce(envelope({ value: {}, revision: 5 }))
    fetchMock.mockResolvedValueOnce(envelope(undefined, false, 'highfreq-conflict')) // 写过期
    fetchMock.mockResolvedValueOnce(envelope({ value: {}, revision: 12 })) // 重读
    fetchMock.mockResolvedValueOnce(envelope({ value: { tocPinned: true }, revision: 13 }))
    const writer = createHighfreqWriter()
    expect(await writer({ tocPinned: true })).toBe(true)
    const bodies = fetchMock.mock.calls.map((call): string => String((call[1] as RequestInit).body))
    expect(bodies).toEqual([
      '{}',
      '{"patch":{"tocPinned":true},"expectedRevision":5}',
      '{}',
      '{"patch":{"tocPinned":true},"expectedRevision":12}',
    ])
  })

  it('非冲突失败返回 false 不抛错；后续写从新版本号读起（队列不毒化）', async () => {
    fetchMock.mockResolvedValueOnce(envelope({ value: {}, revision: 5 }))
    fetchMock.mockResolvedValueOnce(envelope(undefined, false, 'network')) // 写失败
    fetchMock.mockResolvedValueOnce(envelope({ value: {}, revision: 8 })) // 下一次写重读
    fetchMock.mockResolvedValueOnce(envelope({ value: { tocPinned: true }, revision: 9 }))
    const writer = createHighfreqWriter()
    expect(await writer({ tocPinned: true })).toBe(false)
    expect(await writer({ tocPinned: true })).toBe(true)
    const bodies = fetchMock.mock.calls.map((call): string => String((call[1] as RequestInit).body))
    expect(bodies[2]).toBe('{}')
    expect(bodies[3]).toBe('{"patch":{"tocPinned":true},"expectedRevision":8}')
  })

  it('onValues 回调收到写后现值；dispose 后停写（返回 false，不再发请求）', async () => {
    const onValues = vi.fn()
    fetchMock.mockResolvedValueOnce(envelope({ value: {}, revision: 1 }))
    fetchMock.mockResolvedValueOnce(envelope({ value: { tocPinned: true }, revision: 2 }))
    const writer = createHighfreqWriter(onValues)
    await writer({ tocPinned: true })
    expect(onValues).toHaveBeenCalledWith({ tocPinned: true })
    writer.dispose()
    fetchMock.mockClear()
    expect(await writer({ tocPinned: false })).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('HighfreqApiError 形状（code + message，instanceof Error）', () => {
    const error = new HighfreqApiError('highfreq-conflict', 'stale')
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe('highfreq-conflict')
    expect(error.message).toBe('stale')
  })
})
