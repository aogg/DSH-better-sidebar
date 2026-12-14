/**
 * Unit tests for the host-registry difference set (guide-blocks「更多」块的第
 * 二个数据源，src/client/native/guide-host-entries.ts)：宿主注册表里插件
 * registry 没有的 guide 入口——收集、registry 优先去重、打开路径、降级面。
 *
 * 数据面是宿主的公开服务（`ctx.get('sidebarRightTabs')` + `guide()`），支持线
 * 上的三个基线版本（0.2.0-rc.2 / 0.2.2-rc.5 / 0.3.0-rc.1）同形；打开走
 * `ctx.get('sidebarRight')` 的 `openTab(kind)`——宿主 GuideBody 自己的 open
 * 同源，插件终端 tile 已在用。
 */
// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { collectHostGuideTiles, openHostGuideKind, subscribeHostGuide } from '../src/client/native/guide-host-entries.ts'
import { guideGroupMembers } from '../src/client/native/guide-groups.ts'
import type { Context } from '../src/context-types.ts'

/** 宿主一条 guide 条目的最小构造器（形状镜像 SidebarRightGuideBox）。 */
function box(kind: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `${kind}:entry`,
    order: 100,
    kind,
    title: () => `${kind} 标题`,
    icon: (props: { size: number }) => createElement('svg', { width: props.size }),
    ...over,
  }
}

/** 带 sidebarRightTabs/sidebarRight 服务的 fake ctx（其余服务缺席）。 */
function ctxWith(services: Record<string, unknown>): Context {
  return { get: (name: string) => services[name] } as unknown as Context
}

/** 在屏会话 + openTab 间谍的宿主控制器。 */
function controllerSpy() {
  const openTab = vi.fn()
  return {
    openTab,
    face: { mounted: { getSnapshot: (): string | undefined => 'sess-1' }, openTab },
  }
}

describe('collectHostGuideTiles', () => {
  it('collects registry-foreign kinds with adapted labels and icons', () => {
    const ctx = ctxWith({
      sidebarRightTabs: { guide: () => [box('browser'), box('schedule')] },
    })
    const tiles = collectHostGuideTiles(ctx, new Set(['terminal', 'files']))
    expect(tiles.map(tile => tile.kind)).toEqual(['browser', 'schedule'])
    expect(tiles[0]?.label()).toBe('browser 标题')
    // 图标：函数组件适配为 size 函数，渲染出宿主字形元素。
    expect(typeof tiles[0]?.icon).toBe('function')
    expect(tiles[0]?.icon?.(20)).not.toBeNull()
    // 说明缺席时不出字段（tile 无悬停提示）。
    expect(tiles[0]?.description).toBeUndefined()
  })

  it('keeps registry kinds out (registry wins, never a duplicate)', () => {
    const ctx = ctxWith({
      sidebarRightTabs: { guide: () => [box('terminal'), box('files'), box('browser')] },
    })
    const tiles = collectHostGuideTiles(ctx, new Set(['terminal', 'files']))
    expect(tiles.map(tile => tile.kind)).toEqual(['browser'])
  })

  it('carries the host description as a fresh evaluator', () => {
    const ctx = ctxWith({
      sidebarRightTabs: { guide: () => [box('browser', { description: () => '打开浏览器页' })] },
    })
    expect(collectHostGuideTiles(ctx, new Set())[0]?.description?.()).toBe('打开浏览器页')
  })

  it('degrades to empty when the service is absent or mis-shaped (旧宿主零差异)', () => {
    const known = new Set(['terminal'])
    expect(collectHostGuideTiles(ctxWith({}), known)).toEqual([])
    expect(collectHostGuideTiles(ctxWith({ sidebarRightTabs: {} }), known)).toEqual([])
    expect(collectHostGuideTiles(ctxWith({ sidebarRightTabs: { guide: 'nope' } }), known)).toEqual([])
  })

  it('degrades to empty when guide() throws', () => {
    const ctx = ctxWith({
      sidebarRightTabs: { guide: () => { throw new Error('hmr reload window') } },
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(collectHostGuideTiles(ctx, new Set(['terminal']))).toEqual([])
    } finally {
      warn.mockRestore()
    }
  })

  it('skips malformed entries and duplicate kinds, keeps the rest', () => {
    const ctx = ctxWith({
      sidebarRightTabs: {
        guide: () => [
          box('browser'),
          // 同 kind 第二份（宿主允许 fallback+builtin 同 kind 共存）：只认第一份。
          box('browser', { id: 'browser:other' }),
          // title 不是函数：该条跳过并记日志，其余不受影响。
          box('schedule', { title: 'not callable' }),
          box('forge'),
        ],
      },
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const tiles = collectHostGuideTiles(ctx, new Set())
      expect(tiles.map(tile => tile.kind)).toEqual(['browser', 'forge'])
    } finally {
      warn.mockRestore()
    }
  })
})

describe('openHostGuideKind', () => {
  it('opens through sidebarRight.openTab with the host kind', () => {
    const { face, openTab } = controllerSpy()
    const ctx = ctxWith({ sidebarRight: face })
    openHostGuideKind(ctx, 'browser')
    expect(openTab).toHaveBeenCalledWith('browser', {})
  })

  it('is a no-op without a mounted session (宿主命令面会 throw 的守卫)', () => {
    const { face, openTab } = controllerSpy()
    face.mounted.getSnapshot = (): string | undefined => undefined
    const ctx = ctxWith({ sidebarRight: face })
    expect(() => openHostGuideKind(ctx, 'browser')).not.toThrow()
    expect(openTab).not.toHaveBeenCalled()
  })

  it('warns instead of throwing when the open face is unavailable', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const ctx = ctxWith({ sidebarRight: { mounted: { getSnapshot: () => 'sess-1' } } })
      expect(() => openHostGuideKind(ctx, 'browser')).not.toThrow()
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('subscribeHostGuide', () => {
  it('subscribes through the registry face and returns the disposer', () => {
    const unsubscribe = vi.fn()
    const listener = vi.fn()
    const fnCalls: Array<() => void> = []
    const ctx = ctxWith({
      sidebarRightTabs: { subscribe: (fn: () => void) => { fnCalls.push(fn); return unsubscribe } },
    })
    const dispose = subscribeHostGuide(ctx as never, listener)
    expect(typeof dispose).toBe('function')
    fnCalls[0]?.()
    expect(listener).toHaveBeenCalled()
    dispose?.()
    expect(unsubscribe).toHaveBeenCalled()
  })

  it('returns undefined when the face has no subscribe (可缺省)', () => {
    expect(subscribeHostGuide(ctxWith({}), () => {})).toBeUndefined()
  })
})

describe('difference-set kinds land in the overflow group (天然落组)', () => {
  it('a host kind outside GUIDE_GROUP_DEFAULTS falls to overflow, not the defaults table', () => {
    // 差集 kind 不写默认表：guideGroupOf 对表外 kind 天然落「更多」。
    const members = guideGroupMembers(
      { assignments: {}, blockOrder: ['quickstart', 'workbench', 'atlas', 'overflow'], kindOrders: {}, blockStyles: {} },
      ['terminal', 'search', 'browser', 'schedule'],
    )
    expect(members.overflow).toEqual(['browser', 'schedule'])
    expect(members.quickstart).toEqual(['terminal', 'search'])
    // 拖拽换组对差集 kind 同样生效（纯逻辑层对任意 kind 字符串一视同仁）。
  })
})
