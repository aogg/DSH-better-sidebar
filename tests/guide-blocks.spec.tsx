/**
 * guide 分组（宿主 guide 起始页 portal 替换，src/client/native/guide-blocks.tsx）。
 *
 * 宿主 DOM 用假结构模拟（`[data-sidebar-right-guide]` + 罗盘 hero span + 含
 * `[data-slot="sidebar.right.tab.guide.entry"]` 的宿主入口 cell，与
 * start-links.spec 的假宿主同一手法）；service 用最小假体（native-surface.spec
 * 的注册表假体思路：getTabs/isTabEnabled/getTab/subscribe/subscribeState/openTab）。
 * 生产里 `files` 不是注册表描述符——它是 native/index.ts 的 files takeover，
 * 页面身份即 editor 描述符——所以假注册表放 editor 而不放 files，分块的
 * files tile 由 `isTabEnabled('editor')` 合成。钉住这些：注入唯一
 * `data-dsh-guide-blocks` 隐藏样式且宿主入口 cell 仍在 DOM（仅 CSS 隐藏）、
 * portal 挂在 guide 根末尾、quickstart/workbench/atlas/overflow 四组的 tile
 * kind 集合（含合成 terminal tile 与 guide 可见过滤、未知 kind 兜底更多、
 * 空组折叠）、tile 点击路由（已知 kind 走 openStartLink 的 service.openTab
 * 参数、外部 kind 直通、设置 tile 打开插件自己的设置页且不碰宿主设置壳
 * 探测链）、持久化归属数据的读取与坏值
 * 兜底、组间 pointer 拖动落组（鼠标阈值拾起 + 触摸长按拾起、落组高亮、
 * 持久化写入、中断无损、拾起手势吞掉随后的点击）、写失败只记 error 界面
 * 按本地草稿继续、disposer / 宿主替换根 / 根移除的收敛与无残留。
 */
// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act } from 'react-dom/test-utils'
// First import: browser globals before the primitive-carrying sidebar graph loads.
import './browser-globals.ts'
import { createElement } from 'react'
import { setupReactAct } from './test-utils.ts'
import { registerGuideBlocks } from '../src/client/native/guide-blocks.tsx'
import { t } from '../src/client/locales.ts'
import type { CopyKey } from '../src/client/locales.ts'
import type { BetterSidebarService, TabDescriptor } from '../src/client/service.ts'
import type { Context } from '../src/context-types.ts'

setupReactAct()

/**
 * settings 通道的假线材（vi.hoisted 供 mock 工厂引用）：`view` 是
 * settingsGet 的回答（用例可预置 pluginSettings.guideGroups），`updates`
 * 收集 settingsUpdate 的 patch，fail* 让对应调用抛错（写失败契约）。
 *
 * `merge` 是真实 `settings.update` 的语义（dsh-settings 的 mergeLayers：普通
 * 对象递归合并、其余值整体替换）——**缺键 ≠ 删键**。假线材以前做成浅合并
 * （顶层整体替换），正好把「删键删不掉」这个缺陷掩盖掉了；现在按真语义来，
 * 老版删键的写法和残留数据都能在单测里复现。
 */
const wire = vi.hoisted(() => {
  const isPlain = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
  const merge = (under: unknown, over: unknown): unknown => {
    if (!isPlain(under) || !isPlain(over)) return over
    const merged: Record<string, unknown> = { ...under }
    for (const [key, value] of Object.entries(over)) {
      merged[key] = Object.hasOwn(merged, key) ? merge(merged[key], value) : value
    }
    return merged
  }
  return {
    view: { value: {} as unknown, revision: 7 } as { value?: unknown; revision?: number },
    updates: [] as Array<Record<string, unknown>>,
    failGet: false,
    failUpdate: false,
    merge,
  }
})

vi.mock('../src/client/api.ts', () => ({
  api: {
    settingsGet: vi.fn(async () => {
      if (wire.failGet) throw new Error('settings route rejected')
      return wire.view
    }),
    settingsUpdate: vi.fn(async (patch: Record<string, unknown>) => {
      if (wire.failUpdate) throw new Error('settings write failed')
      wire.updates.push(patch)
      wire.view = { value: wire.merge(wire.view.value, patch), revision: 8 }
      return wire.view
    }),
  },
}))

// The mocked settings wire above is the ONLY settings face these cases use
// (settingsGet / settingsUpdate 的假线材由 vi.hoisted 的 wire 驱动)。

// 「设置」tile 必须打开插件自己的设置页（service.openTab），**不得**再走宿主
// 设置壳探测链（settings-entry.ts 的 openSettingsEntry）——这里用取反断言钉住。
vi.mock('../src/client/sidebar/settings-entry.ts', () => ({ openSettingsEntry: vi.fn() }))

import { openSettingsEntry } from '../src/client/sidebar/settings-entry.ts'

beforeAll(() => {
  Object.defineProperty(navigator, 'language', { value: 'en-US', configurable: true })
})

afterEach(() => {
  wire.view = { value: {}, revision: 7 }
  wire.updates.length = 0
  wire.failGet = false
  wire.failUpdate = false
})

/** 每个用例的注册句柄登记处（afterEach 兜底清理，防单用例失败泄漏 portal）。 */
const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) act(() => { dispose() })
  for (const node of document.querySelectorAll('[data-dsh-test-slot]')) node.remove()
  for (const node of document.querySelectorAll('[data-dsh-guide-blocks-host]')) node.remove()
})

/** 假宿主 guide 根：罗盘 hero span + 一个宿主入口 cell（`>div` 内含 guide entry 槽）。 */
function mountGuide(options: { moreCard?: boolean; shellPickerInEntry?: boolean } = {}): { root: HTMLDivElement; entryCell: HTMLDivElement; compass: HTMLSpanElement; moreCard?: HTMLDivElement } {
  const root = document.createElement('div')
  root.setAttribute('data-sidebar-right-guide', '')
  root.setAttribute('data-dsh-test-slot', '')
  const compass = document.createElement('span')
  compass.setAttribute('aria-hidden', 'true')
  compass.textContent = 'compass hero'
  const entryCell = document.createElement('div')
  const entry = document.createElement('div')
  entry.setAttribute('data-slot', 'sidebar.right.tab.guide.entry')
  entry.textContent = 'host guide entry'
  entryCell.appendChild(entry)
  // 终端入口的 Shell 选择器假体（TerminalGuide.tsx:73 同款菜单语义按钮）：
  // 入口胶囊 CSS 隐藏后 DOM 仍在，它的 aria-haspopup 按钮不能算「更多工具」卡。
  if (options.shellPickerInEntry === true) {
    const picker = document.createElement('button')
    picker.type = 'button'
    picker.setAttribute('aria-haspopup', 'menu')
    picker.setAttribute('aria-expanded', 'false')
    picker.setAttribute('data-fake-shell-picker', '')
    picker.textContent = 'Shell'
    entry.appendChild(picker)
  }
  root.append(compass, entryCell)
  // 宿主「更多工具」卡假体：guide 根直连 div 内含唯一 menu 语义按钮
  // （aria-haspopup + aria-expanded，入口胶囊按钮没有这两个属性）。
  let moreCard: HTMLDivElement | undefined
  if (options.moreCard === true) {
    moreCard = document.createElement('div')
    const trigger = document.createElement('button')
    trigger.type = 'button'
    trigger.setAttribute('aria-haspopup', 'menu')
    trigger.setAttribute('aria-expanded', 'false')
    trigger.setAttribute('data-fake-more-trigger', '')
    trigger.textContent = '更多工具'
    moreCard.appendChild(trigger)
    root.appendChild(moreCard)
  }
  document.body.appendChild(root)
  return { root, entryCell, compass, moreCard }
}

/** 函数图标假体（ReactNode 图标会被丢弃，函数图标才渲染——native 注册的 guideIconOf 同款）。 */
const fakeIcon = (name: string) => (size: number) => createElement('i', { 'data-fake-icon': name, size })

/** 描述符假体补上必填的 component（分块只读元数据，组件体不会被渲染）。 */
const tabOf = (descriptor: Omit<TabDescriptor, 'component'>): TabDescriptor => ({ component: () => null, ...descriptor })

/**
 * 最小注册表（顺序即分块内 tile 的 order 排序）：editor 在注册表里但绝不
 * 出自己的 tile；其余 builtin + 一个外部插件 kind（`dsh-context`）。
 */
const BASE_TABS: readonly TabDescriptor[] = [
  tabOf({ id: 'editor', title: 'Editor', description: 'Browse the tree', icon: fakeIcon('editor'), order: 5 }),
  tabOf({ id: 'search', title: 'Search', description: 'Find in files', icon: fakeIcon('search'), order: 20 }),
  tabOf({ id: 'git', title: 'Changes', order: 30 }),
  tabOf({ id: 'subagent', title: 'Tasks', order: 40 }),
  tabOf({ id: 'sidechat', title: 'Side chat', order: 50 }),
  tabOf({ id: 'history', title: 'History', order: 60 }),
  tabOf({ id: 'settings', title: 'Settings', order: 70 }),
  tabOf({ id: 'webview', title: 'Webview pages', order: 80 }),
  tabOf({ id: 'commands', title: 'Commands', order: 90 }),
  tabOf({ id: 'dsh-context', title: 'Context pack', order: 95 }),
]

/** 只含已知 kind 的注册表：没有外部插件 kind →「更多」组零成员（空组场景）。 */
const KNOWN_TABS: readonly TabDescriptor[] = BASE_TABS.filter(tab => tab.id !== 'dsh-context')

interface ServiceOptions {
  tabs?: readonly TabDescriptor[]
  enabled?: Record<string, boolean>
}

/** 假 service：注册表 + 启用开关 + 订阅面 + openTab 取证（collectGuideTiles 只消费这些）。 */
function fakeService(options: ServiceOptions = {}): {
  service: BetterSidebarService
  openTab: ReturnType<typeof vi.fn>
  notify: () => void
  setEnabled: (id: string, value: boolean) => void
} {
  const tabs = options.tabs ?? BASE_TABS
  const enabled: Record<string, boolean> = { ...options.enabled }
  const listeners = new Set<() => void>()
  const openTab = vi.fn()
  const service = {
    getTabs: () => tabs,
    getTab: (id: string) => tabs.find(descriptor => descriptor.id === id),
    isTabEnabled: (id: string) => enabled[id] !== false,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    subscribeState: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    openTab: (input: { type: string }) => { openTab(input) },
  } as unknown as BetterSidebarService
  return {
    service,
    openTab,
    notify: () => { for (const listener of [...listeners]) listener() },
    setEnabled: (id, value) => { enabled[id] = value },
  }
}

interface CtxOptions {
  mounted?: string | undefined
  openTab?: (kind: string, options?: unknown) => void
  /** 宿主注册表差集假体：`guide()` 返回的宿主条目（guide-host-entries.ts 读）。 */
  hostTabs?: Array<{ kind: string; title: () => string; icon?: unknown }>
  /**
   * 宿主「更多工具」假体：`'registered'` = actions slot 在册（标准词典 +
   * pluginNavigation/uiWorkspace 齐备），`'registered-no-nav'` = 在册但无
   * pluginNavigation，省略 = slot 未在册（rc.2 形态，零差异）。
   */
  moreTools?: 'registered' | 'registered-no-nav'
  /** 创建插件的 startSession 间谍（moreTools 在场时可注入断言）。 */
  createSession?: (workspaceId?: unknown, options?: unknown) => void
}

/** 最小 ctx 假体：sidebarRight（mounted + openTab），无快捷键目录（静态键帽回退）。 */
function makeCtx(options: CtxOptions = {}): Context {
  const sidebarRight = {
    mounted: {
      getSnapshot: (): string | undefined => options.mounted,
      subscribe: (_fn: () => void) => () => {},
    },
    ...(options.openTab !== undefined ? { openTab: options.openTab } : {}),
  }
  // 宿主注册表 face（guide-host-entries.ts 的数据源）：只给 `guide()`（订阅
  // 面缺席即「不可订阅」分支，重渲染由用例手动 service.notify / 重新注册驱动）。
  const sidebarRightTabs = options.hostTabs === undefined
    ? undefined
    : { guide: (): unknown[] => options.hostTabs!.map(entry => ({ id: `${entry.kind}:entry`, order: 100, ...entry })) }
  // 宿主「更多工具」face（guide-more-tools.ts 的数据源）：entriesOfSlot 按
  // 假体回答在册数；词典/导航/工作区服务按假体给真形（tile 动作可真实触发）。
  const slots = options.moreTools === undefined
    ? undefined
    : {
      entriesOfSlot: (key: string) => (key === 'sidebar.right.tab.guide.actions' ? [{}] : []),
      subscribe: (_key: string, _fn: () => void) => () => {},
    }
  const locale = options.moreTools === undefined
    ? undefined
    : { bind: (ns: string) => (key: string) => {
        if (ns !== 'entryCustomization') return key
        return { install: '浏览更多插件', create: '创建你的插件', 'createPrompt.rightbar': '创建一个带右侧栏入口的 DSH 插件。' }[key] ?? key
      } }
  const pluginNavigation = options.moreTools === 'registered' ? { openList: options.openTab ?? (() => {}) } : undefined
  const uiWorkspace = options.moreTools !== undefined
    ? { startSession: options.createSession ?? (() => {}) }
    : undefined
  return {
    get: (name: string) => {
      if (name === 'sidebarRight') return sidebarRight
      if (name === 'sidebarRightTabs') return sidebarRightTabs
      if (name === 'slots') return slots
      if (name === 'locale') return locale
      if (name === 'pluginNavigation') return pluginNavigation
      if (name === 'uiWorkspace') return uiWorkspace
      return undefined
    },
  } as unknown as Context
}

/**
 * MutationObserver 回调跑在微任务里；性能 pass 之后 sync 再被 rAF 合并推到
 * 下一动画帧——先冲微任务、再推进一帧、末尾一个宏任务兜底 setTimeout 回退
 * （无 rAF 的环境），把「变更 → 同步 → 渲染」冲完（strip-add-button.spec 的
 * flushDebounce 同款两步）。
 */
async function flush(): Promise<void> {
  await act(async () => {
    if (typeof requestAnimationFrame === 'function') {
      await new Promise<void>(resolve => { requestAnimationFrame(() => { resolve() }) })
    }
    await new Promise(resolve => { setTimeout(resolve, 0) })
  })
}

function click(node: Element): void {
  act(() => { node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
}

/** portal 内容里的 tile kind 序（选择器限定 div，避免撞上 head 里同名的 style 标签）。 */
function tileKindsOf(block: string): string[] {
  return [...document.querySelectorAll(`div[data-dsh-guide-blocks] section[data-dsh-guide-block="${block}"] [data-dsh-guide-tile]`)]
    .map(node => node.getAttribute('data-dsh-guide-tile') ?? '')
}

function clickTile(kind: string): void {
  const node = document.querySelector(`div[data-dsh-guide-blocks] [data-dsh-guide-tile="${kind}"]`)
  if (node === null) throw new Error(`missing guide tile: ${kind}`)
  click(node)
}

/** portal 里分组块的渲染顺序（DOM 顺序 = guideBlockOrder，含空块）。 */
function blockIdsOf(): string[] {
  return [...document.querySelectorAll('div[data-dsh-guide-blocks] section[data-dsh-guide-block]')]
    .map(node => node.getAttribute('data-dsh-guide-block') ?? '')
}

describe('guide 分块（宿主 guide 起始页 portal 替换）', () => {
  it('注册后注入唯一 data-dsh-guide-blocks 隐藏样式，portal 挂在 guide 根末尾，宿主入口 cell 仍在 DOM（仅 CSS 隐藏）', async () => {
    const { root, entryCell, compass } = mountGuide()
    const { service } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    // 唯一的标记样式标签：内容是注入的那条隐藏规则（宿主钩子 + display: none）。
    const styles = document.head.querySelectorAll('style[data-dsh-guide-blocks]')
    expect(styles).toHaveLength(1)
    expect(styles[0]!.textContent).toContain('display: none')
    expect(styles[0]!.textContent).toContain('[data-sidebar-right-guide]')
    expect(styles[0]!.textContent).toContain("sidebar.right.tab.guide.entry")
    // portal 内容挂在 guide 根末尾：宿主 div（data-dsh-guide-blocks-host）是根的
    // 最后一个子节点，React 分块容器是它的孩子。
    const portal = root.querySelector('div[data-dsh-guide-blocks]')
    expect(portal, '分块容器必须存在').not.toBeNull()
    expect(portal!.parentElement?.getAttribute('data-dsh-guide-blocks-host')).toBe('')
    expect(portal!.parentElement?.parentElement).toBe(root)
    expect(root.lastElementChild).toBe(portal!.parentElement)
    // 宿主自己的内容原样保留（CSS 隐藏而非 DOM 移除）：入口 cell 与罗盘 hero 都在。
    expect(root.contains(entryCell), '宿主入口 cell 必须仍在 DOM').toBe(true)
    expect(root.contains(compass), '罗盘 hero 必须保留').toBe(true)
    expect(document.querySelectorAll('div[data-dsh-guide-blocks]')).toHaveLength(1)
  })

  it('四个分组与 tile kind 集合：quickstart(合成terminal+files/search)、workbench(git/subagent/commands)、atlas(sidechat/history/settings/webview)、overflow(dsh-context)', async () => {
    mountGuide()
    const { service } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    const blocks = [...document.querySelectorAll('div[data-dsh-guide-blocks] section[data-dsh-guide-block]')]
    // 组名与新 locale 键（en-US 快照）：全新组名，绝不沿用旧三块口径。
    expect(blocks.map(node => node.getAttribute('data-dsh-guide-block'))).toEqual(['quickstart', 'workbench', 'atlas', 'overflow'])
    expect(blocks[0]!.textContent).toContain(t('guideGroupQuickstart'))
    expect(blocks[1]!.textContent).toContain(t('guideGroupWorkbench'))
    expect(blocks[2]!.textContent).toContain(t('guideGroupAtlas'))
    expect(blocks[3]!.textContent).toContain(t('guideGroupOverflow'))
    expect(blocks[0]!.textContent).toContain('Quick start')
    expect(blocks[1]!.textContent).toContain('Workbench')
    expect(blocks[2]!.textContent).toContain('Atlas')
    expect(blocks[3]!.textContent).toContain('Overflow')
    // kind 集合与 order 排序（guide order 升序；合成 terminal tile 在 quickstart 组首位）。
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'files', 'search'])
    expect(tileKindsOf('workbench')).toEqual(['git', 'subagent', 'commands'])
    expect(tileKindsOf('atlas')).toEqual(['sidechat', 'history', 'settings', 'webview'])
    // 外部插件 kind（dsh-context）默认落「更多」组。
    expect(tileKindsOf('overflow')).toEqual(['dsh-context'])
    // editor 描述符不出自己的 tile：它的页面身份就是 files takeover。
    expect(document.querySelector('div[data-dsh-guide-blocks] [data-dsh-guide-tile="editor"]')).toBeNull()
    // 合成 terminal tile 存在，且无快捷键目录时回退静态 Ctrl+` 键帽。
    const terminal = document.querySelector('div[data-dsh-guide-blocks] [data-dsh-guide-tile="terminal"]')
    expect(terminal, '合成终端 tile 必须存在').not.toBeNull()
    expect(terminal!.textContent).toContain('Ctrl')
    expect(terminal!.textContent).toContain('`')
    // files tile 复用 editor 描述符的 guide 说明文案（悬停提示，与 native 注册同一行）。
    expect(document.querySelector('div[data-dsh-guide-blocks] [data-dsh-guide-tile="files"]')?.getAttribute('title')).toBe('Browse the tree')
  })

  it('tile 点击路由：已知 kind 走 openStartLink 的 service.openTab 参数，外部 kind 直通，「设置」打开插件自己的设置页', async () => {
    mountGuide()
    const { service, openTab } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1' }), service) })
    disposers.push(dispose)
    await flush()
    // 与 start-links.tsx 的 openStartLink 一一对应（files → path-less editor）。
    clickTile('files')
    expect(openTab).toHaveBeenLastCalledWith({ type: 'editor' })
    clickTile('search')
    expect(openTab).toHaveBeenLastCalledWith({ type: 'search' })
    clickTile('git')
    expect(openTab).toHaveBeenLastCalledWith({ type: 'git' })
    clickTile('subagent')
    expect(openTab).toHaveBeenLastCalledWith({ type: 'subagent' })
    clickTile('sidechat')
    expect(openTab).toHaveBeenLastCalledWith({ type: 'sidechat' })
    clickTile('history')
    expect(openTab).toHaveBeenLastCalledWith({ type: 'history' })
    clickTile('webview')
    expect(openTab).toHaveBeenLastCalledWith({ type: 'webview' })
    clickTile('commands')
    expect(openTab).toHaveBeenLastCalledWith({ type: 'commands' })
    // 外部/未知 kind：不经 openStartLink 映射，原样直通 service.openTab。
    clickTile('dsh-context')
    expect(openTab).toHaveBeenLastCalledWith({ type: 'dsh-context' })
    expect(openTab).toHaveBeenCalledTimes(9)
    // 「设置」tile 打开插件自己的设置页（settings 描述符 → SettingsPage /
    // SideCardSection），不再走宿主设置壳探测链（settings-entry 的
    // openSettingsEntry 一次都不该被调，宿主壳不是这个入口的含义）。
    clickTile('settings')
    expect(openTab).toHaveBeenLastCalledWith({ type: 'settings' })
    expect(openTab).toHaveBeenCalledTimes(10)
    expect(openSettingsEntry).not.toHaveBeenCalled()
  })

  it('合成终端 tile：无在屏会话点击 no-op（不抛错），有在屏会话走宿主 sidebarRight.openTab("terminal")', async () => {
    mountGuide()
    const { service, openTab } = fakeService()
    const hostOpenTab = vi.fn()
    let dispose1: () => void = () => {}
    act(() => { dispose1 = registerGuideBlocks(makeCtx({ openTab: hostOpenTab }), service) })
    disposers.push(dispose1)
    await flush()
    // mounted 缺席（guide 页可以没有在屏会话）：宿主命令面按契约会 throw，先门控。
    expect(() => { clickTile('terminal') }).not.toThrow()
    expect(hostOpenTab).not.toHaveBeenCalled()
    // service.openTab 也不该被碰（terminal 不是插件注册表 kind）。
    expect(openTab).not.toHaveBeenCalled()
    act(() => { dispose1() })
    // 有在屏会话：结构化探测 ctx.sidebarRight.openTab('terminal', {})。
    let dispose2: () => void = () => {}
    act(() => { dispose2 = registerGuideBlocks(makeCtx({ mounted: 's1', openTab: hostOpenTab }), service) })
    disposers.push(dispose2)
    await flush()
    clickTile('terminal')
    expect(hostOpenTab).toHaveBeenCalledWith('terminal', {})
  })

  it('宿主注册表差集入口：registry 没有的 kind 进「更多」块（排在自有入口之后），点击走宿主 openTab', async () => {
    mountGuide()
    const { service } = fakeService()
    const hostOpenTab = vi.fn()
    let dispose: () => void = () => {}
    act(() => {
      dispose = registerGuideBlocks(
        makeCtx({
          mounted: 's1',
          openTab: hostOpenTab,
          hostTabs: [{ kind: 'browser', title: () => 'Browser' }, { kind: 'schedule', title: () => 'Schedule' }],
        }),
        service,
      )
    })
    disposers.push(dispose)
    await flush()
    // 差集 kind 不在 GUIDE_GROUP_DEFAULTS：天然落「更多」，且排在插件未知 kind
    // （dsh-context）之后——差集是「晚到的客人」，缺省顺序口径稳定。
    expect(tileKindsOf('overflow')).toEqual(['dsh-context', 'browser', 'schedule'])
    // 有在屏会话：点击走宿主 sidebarRight.openTab(kind, {})（打开路径真实可用）。
    clickTile('browser')
    expect(hostOpenTab).toHaveBeenCalledWith('browser', {})
    // 快捷键宿主差集条目不落任何已知组（quickstart 等组不受影响）。
    expect(tileKindsOf('quickstart')).not.toContain('browser')
  })

  it('宿主差集与 registry 同 kind：以 registry 为准，绝不出两份', async () => {
    mountGuide()
    const { service } = fakeService()
    let dispose: () => void = () => {}
    act(() => {
      dispose = registerGuideBlocks(
        // terminal/files 已被插件合成 tile 覆盖（默认组在 quickstart）；
        // dsh-context 是插件 registry 的外部 kind——宿主同名条目全部被跳过。
        makeCtx({
          hostTabs: [{ kind: 'terminal', title: () => 'Host terminal' }, { kind: 'files', title: () => 'Host files' }, { kind: 'dsh-context', title: () => 'Host context' }],
        }),
        service,
      )
    })
    disposers.push(dispose)
    await flush()
    const overflow = tileKindsOf('overflow')
    // registry 优先：同名 kind 各只出现一次，且 tile 是插件的（不是宿主的）。
    expect(overflow.filter(kind => kind === 'dsh-context')).toEqual(['dsh-context'])
    expect(tileKindsOf('quickstart').filter(kind => kind === 'terminal')).toEqual(['terminal'])
    expect(tileKindsOf('quickstart').filter(kind => kind === 'files')).toEqual(['files'])
    // 合成 terminal tile 的文案仍是插件的（静态 Ctrl+` 键帽在），不是宿主那条。
    expect(document.querySelector('div[data-dsh-guide-blocks] [data-dsh-guide-tile="terminal"]')?.textContent).not.toContain('Host terminal')
  })

  it('宿主注册表缺席（旧宿主/更早版本）：无差集入口，「更多」块维持现状零差异', async () => {
    mountGuide()
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    // makeCtx 不给 sidebarRightTabs → 收集器降级空差集：更多块空态不变。
    expect(tileKindsOf('overflow')).toEqual([])
    expect(document.querySelector('div[data-dsh-guide-blocks] [data-dsh-guide-empty="overflow"]')).not.toBeNull()
  })

  it('宿主「更多工具」合并：「更多」块出单条入口，宿主卡被打标记隐藏，点入口弹二级菜单', async () => {
    const { moreCard } = mountGuide({ moreCard: true })
    const { service } = fakeService({ tabs: KNOWN_TABS })
    const hostOpenList = vi.fn()
    let dispose: () => void = () => {}
    act(() => {
      dispose = registerGuideBlocks(
        makeCtx({ mounted: 's1', openTab: hostOpenList, moreTools: 'registered' }),
        service,
      )
    })
    disposers.push(dispose)
    await flush()
    // 「更多」块只有一条「更多工具」入口（不再是两行平铺），空态消失。
    expect(tileKindsOf('overflow')).toEqual(['more-tools'])
    expect(document.querySelector('div[data-dsh-guide-blocks] [data-dsh-guide-empty="overflow"]')).toBeNull()
    // 宿主卡被标记隐藏（注入 CSS 按 data-dsh-guide-more-merged 隐藏），节点仍在 DOM。
    expect(moreCard?.getAttribute('data-dsh-guide-more-merged')).toBe('')
    // 点入口：二级菜单 portal 到 body，两行与宿主卡一致（插件浏览/创建插件）。
    clickTile('more-tools')
    const menu = document.body.querySelector('[role="menu"]')
    expect(menu, '二级菜单必须打开').not.toBeNull()
    expect(menu?.textContent).toContain('浏览更多插件')
    expect(menu?.textContent).toContain('创建你的插件')
    // 点「插件浏览」行：执行宿主真实动作（假体里 openList 即 openTab 间谍）并关闭菜单。
    const browseRow = [...(menu?.querySelectorAll('button') ?? [])].find(node => node.textContent?.includes('浏览更多插件'))
    expect(browseRow, '菜单里必须有插件浏览行').not.toBeNull()
    act(() => { browseRow!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    await flush()
    expect(hostOpenList).toHaveBeenCalledTimes(1)
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
  })

  it('宿主「更多工具」二级菜单门控：无 pluginNavigation 只剩「创建插件」行；点击带预设与提示词', async () => {
    mountGuide({ moreCard: true })
    const { service } = fakeService({ tabs: KNOWN_TABS })
    const startSession = vi.fn()
    let dispose: () => void = () => {}
    act(() => {
      dispose = registerGuideBlocks(
        makeCtx({ mounted: 's1', moreTools: 'registered-no-nav', createSession: startSession }),
        service,
      )
    })
    disposers.push(dispose)
    await flush()
    expect(tileKindsOf('overflow')).toEqual(['more-tools'])
    clickTile('more-tools')
    const menu = document.body.querySelector('[role="menu"]')
    expect(menu, '二级菜单必须打开').not.toBeNull()
    expect(menu?.textContent).not.toContain('浏览更多插件')
    expect(menu?.textContent).toContain('创建你的插件')
    const createRow = [...(menu?.querySelectorAll('button') ?? [])].find(node => node.textContent?.includes('创建你的插件'))
    expect(createRow, '菜单里必须有创建插件行').not.toBeNull()
    act(() => { createRow!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    await flush()
    expect(startSession).toHaveBeenCalledWith(undefined, {
      agentPreset: 'cordis',
      prompt: '创建一个带右侧栏入口的 DSH 插件。',
      whenDraftExists: 'append',
    })
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
  })

  it('合并未激活（slot 未在册，rc.2 形态）：即使宿主卡形节点存在也不打标记、不出入口（零差异）', async () => {
    const { moreCard } = mountGuide({ moreCard: true })
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    expect(tileKindsOf('overflow')).toEqual([])
    expect(moreCard?.hasAttribute('data-dsh-guide-more-merged')).toBe(false)
  })

  it('停用（dispose）后还原：宿主卡的合并标记被摘掉', async () => {
    const { moreCard } = mountGuide({ moreCard: true })
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => {
      dispose = registerGuideBlocks(makeCtx({ mounted: 's1', moreTools: 'registered' }), service)
    })
    await flush()
    expect(moreCard?.getAttribute('data-dsh-guide-more-merged')).toBe('')
    act(() => { dispose() })
    expect(moreCard?.hasAttribute('data-dsh-guide-more-merged')).toBe(false)
  })

  it('宿主卡晚于 portal 出现（首次 sync 无卡 → 稳态早退后的 observer 批补上标记）', async () => {
    // 用户现场路径：第一次 sync 建立 portal 时宿主卡（GuideMoreMenu）还没提交
    // 到 DOM；修复后稳态早退前每次 sync 都重评估，卡片出现的那批 mutation
    // 必须被追上标记。
    const { root } = mountGuide()
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1', moreTools: 'registered' }), service) })
    disposers.push(dispose)
    await flush()
    expect(document.querySelector('div[data-dsh-guide-blocks] [data-dsh-guide-tile="more-tools"]')).not.toBeNull()
    // 卡此时不存在：无标记。
    expect(root.querySelector('[data-dsh-guide-more-merged]')).toBeNull()
    // 宿主 React 此刻才把卡提交进 guide 根（真实 DOM 变更驱动下一批 sync）。
    act(() => {
      const card = document.createElement('div')
      const trigger = document.createElement('button')
      trigger.setAttribute('aria-haspopup', 'menu')
      trigger.setAttribute('aria-expanded', 'false')
      card.appendChild(trigger)
      root.appendChild(card)
    })
    await flush()
    expect(root.querySelector('[data-dsh-guide-more-merged]')).not.toBeNull()
  })

  it('入口胶囊内的菜单按钮（终端 Shell 选择器）不算「更多工具」卡：唯一性不被破坏', async () => {
    const { moreCard } = mountGuide({ moreCard: true, shellPickerInEntry: true })
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => {
      dispose = registerGuideBlocks(makeCtx({ mounted: 's1', moreTools: 'registered' }), service)
    })
    disposers.push(dispose)
    await flush()
    // 两个 aria-haspopup 按钮（卡 + Shell 选择器），但 Shell 在入口胶囊内被
    // 结构排除 → 卡仍被识别并标记。
    expect(moreCard?.getAttribute('data-dsh-guide-more-merged')).toBe('')
    expect(tileKindsOf('overflow')).toEqual(['more-tools'])
  })

  it('多候选（两个卡形触发器都不在胶囊内）：零动作不标记，后续还原', async () => {
    const { root, moreCard } = mountGuide({ moreCard: true })
    // 第二个卡形触发器（直连子 div，非胶囊、非插件容器）→ 唯一性失败。
    act(() => {
      const twin = document.createElement('div')
      const twinTrigger = document.createElement('button')
      twinTrigger.setAttribute('aria-haspopup', 'menu')
      twinTrigger.setAttribute('aria-expanded', 'false')
      twin.appendChild(twinTrigger)
      root.appendChild(twin)
    })
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1', moreTools: 'registered' }), service) })
    disposers.push(dispose)
    await flush()
    // 识别不唯一：零动作（不标记、不隐藏）。
    expect(moreCard?.hasAttribute('data-dsh-guide-more-merged')).toBe(false)
    expect(root.querySelector('[data-dsh-guide-more-merged]')).toBeNull()
  })

  it('稳态零写入：收敛后重复 sync 不再重写宿主卡属性（防 mutation 自激）', async () => {
    const { root, moreCard } = mountGuide({ moreCard: true })
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1', moreTools: 'registered' }), service) })
    disposers.push(dispose)
    await flush()
    expect(moreCard?.getAttribute('data-dsh-guide-more-merged')).toBe('')
    // 真实路径验证：观察宿主卡的标记属性，再喂几批无关 mutation（每批都会
    // 走 sync，含稳态早退前的重评估）——收敛后必须零属性写入。
    const attributeWrites: Array<{ attributeName: string | null }> = []
    const watcher = new MutationObserver(records => {
      for (const record of records) if (record.type === 'attributes') attributeWrites.push({ attributeName: record.attributeName })
    })
    watcher.observe(moreCard!, { attributes: true, attributeFilter: ['data-dsh-guide-more-merged'] })
    try {
      for (let round = 0; round < 3; round += 1) {
        act(() => {
          const noise = document.createElement('span')
          noise.textContent = `noise ${round}`
          root.appendChild(noise)
        })
        await flush()
      }
      expect(attributeWrites).toEqual([])
      expect(moreCard?.getAttribute('data-dsh-guide-more-merged')).toBe('')
    } finally {
      watcher.disconnect()
    }
  })

  it('guide 可见过滤：禁用/bottomOnly/hidden/editor 不出 tile，注册表翻转后同一 portal 内实时跟随', async () => {
    mountGuide()
    const { service, notify, setEnabled } = fakeService({
      tabs: [
        ...BASE_TABS,
        tabOf({ id: 'dock-page', title: 'Dock', bottomOnly: true }),
        tabOf({ id: 'ghost-page', title: 'Ghost', hidden: true }),
      ],
      enabled: { git: false },
    })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    expect(document.querySelector('div[data-dsh-guide-blocks] [data-dsh-guide-tile="git"]'), '禁用类型不出 tile').toBeNull()
    expect(document.querySelector('div[data-dsh-guide-blocks] [data-dsh-guide-tile="dock-page"]'), 'bottomOnly 不出 guide tile').toBeNull()
    expect(document.querySelector('div[data-dsh-guide-blocks] [data-dsh-guide-tile="ghost-page"]'), 'hidden 不出 guide tile').toBeNull()
    expect(document.querySelector('div[data-dsh-guide-blocks] [data-dsh-guide-tile="files"]'), 'editor 未禁用时 files takeover 仍在').not.toBeNull()
    const portalBefore = document.querySelector('div[data-dsh-guide-blocks]')
    // 侧边卡片开关翻转（registry + state 两条订阅都触发 bump）：git tile 回来，
    // 且 portal 根不重建（注册表脉冲不换 DOM 身份）。
    act(() => { setEnabled('git', true); notify() })
    await flush()
    expect(document.querySelector('div[data-dsh-guide-blocks] [data-dsh-guide-tile="git"]')).not.toBeNull()
    expect(document.querySelector('div[data-dsh-guide-blocks]')).toBe(portalBefore)
    act(() => { setEnabled('editor', false); notify() })
    await flush()
    // editor 禁用 → files takeover 一并消失（files 跟随 editor 开关）。
    expect(document.querySelector('div[data-dsh-guide-blocks] [data-dsh-guide-tile="files"]')).toBeNull()
  })

  it('disposer：portal 与样式标签移除；重复 register/dispose 无残留', async () => {
    mountGuide()
    const { service } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    await flush()
    expect(document.querySelectorAll('div[data-dsh-guide-blocks]')).toHaveLength(1)
    expect(document.querySelectorAll('style[data-dsh-guide-blocks]')).toHaveLength(1)
    expect(document.querySelectorAll('[data-dsh-guide-tile]').length).toBeGreaterThan(0)
    act(() => { dispose() })
    expect(document.querySelector('div[data-dsh-guide-blocks]')).toBeNull()
    expect(document.head.querySelector('style[data-dsh-guide-blocks]')).toBeNull()
    expect(document.querySelectorAll('[data-dsh-guide-tile]')).toHaveLength(0)
    // 同一 guide 根再注册一轮：照常注入与渲染，再清理后仍无残留。
    let dispose2: () => void = () => {}
    act(() => { dispose2 = registerGuideBlocks(makeCtx(), service) })
    await flush()
    expect(document.querySelectorAll('div[data-dsh-guide-blocks]')).toHaveLength(1)
    expect(document.querySelectorAll('style[data-dsh-guide-blocks]')).toHaveLength(1)
    expect(document.querySelectorAll('[data-dsh-guide-tile]').length).toBeGreaterThan(0)
    act(() => { dispose2() })
    expect(document.querySelector('div[data-dsh-guide-blocks]')).toBeNull()
    expect(document.head.querySelector('style[data-dsh-guide-blocks]')).toBeNull()
  })

  it('guide 根从 DOM 移除：observer 冲刷后 portal 与样式标签收敛（最后一个 guide 消失）', async () => {
    const { root } = mountGuide()
    const { service } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    expect(document.querySelectorAll('div[data-dsh-guide-blocks]')).toHaveLength(1)
    act(() => { root.remove() })
    await flush()
    expect(document.querySelector('div[data-dsh-guide-blocks]')).toBeNull()
    expect(document.querySelector('[data-dsh-guide-blocks-host]')).toBeNull()
    expect(document.head.querySelector('style[data-dsh-guide-blocks]')).toBeNull()
    expect(document.querySelectorAll('[data-dsh-guide-tile]')).toHaveLength(0)
  })

  it('宿主替换 guide 根：旧 portal 卸载，新根末尾挂新 portal，样式标签始终唯一', async () => {
    const { root: oldRoot } = mountGuide()
    const { service } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    expect(oldRoot.querySelector('div[data-dsh-guide-blocks]')).not.toBeNull()
    // SPA 导航式替换：新 guide 根顶替旧根（identity 键的 portal 表逐根换血）。
    const { root: newRoot } = mountGuide()
    act(() => { oldRoot.remove() })
    await flush()
    expect(oldRoot.querySelector('div[data-dsh-guide-blocks]'), '旧 portal 必须卸载').toBeNull()
    expect(newRoot.querySelector('div[data-dsh-guide-blocks]'), '新根末尾挂新 portal').not.toBeNull()
    expect(newRoot.lastElementChild?.getAttribute('data-dsh-guide-blocks-host')).toBe('')
    expect(document.querySelectorAll('style[data-dsh-guide-blocks]')).toHaveLength(1)
    expect(document.querySelectorAll('[data-dsh-guide-tile]').length).toBeGreaterThan(0)
  })
})

/**
 * 组间拖动迁移与持久化归属（pluginSettings.guideGroups）。pointer 手势用
 * 派发事件模拟：down（tile 上，记录起点）→ move（target = 目标块，命中高亮）
 * → up（落组）。jsdom 无布局，hit-test 走 e.target.closest 的派发 target，
 * 与生产鼠标不捕获时的自然命中同一语义。
 */
describe('guide 分组（组间拖动迁移 + 持久化）', () => {
  /** 构造 pointer 事件（PointerEvent 优先，jsdom 缺构造器时 MouseEvent 补属性兜底）。 */
  function pointerEvent(type: string, init: { pointerType?: string; clientX?: number; clientY?: number; pointerId?: number } = {}): Event {
    if (typeof PointerEvent === 'function') {
      return new PointerEvent(type, {
        bubbles: true, cancelable: true, button: 0, buttons: 1,
        pointerId: init.pointerId ?? 1, pointerType: init.pointerType ?? 'mouse',
        clientX: init.clientX ?? 0, clientY: init.clientY ?? 0,
      })
    }
    const event = new MouseEvent(type, {
      bubbles: true, cancelable: true, button: 0, buttons: 1,
      clientX: init.clientX ?? 0, clientY: init.clientY ?? 0,
    })
    Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 })
    Object.defineProperty(event, 'pointerType', { value: init.pointerType ?? 'mouse' })
    return event
  }

  /** 冲刷 persist 队列与读回的微任务（mock 全部立即 resolve，几轮足够）。 */
  async function flushMicrotasks(): Promise<void> {
    await act(async () => {
      for (let round = 0; round < 12; round += 1) await Promise.resolve()
    })
  }

  function tileEl(kind: string): Element {
    const node = document.querySelector(`div[data-dsh-guide-blocks] [data-dsh-guide-tile="${kind}"]`)
    if (node === null) throw new Error(`missing guide tile: ${kind}`)
    return node
  }

  function blockEl(group: string): HTMLElement {
    const node = document.querySelector(`div[data-dsh-guide-blocks] section[data-dsh-guide-block="${group}"]`)
    if (node === null) throw new Error(`missing guide block: ${group}`)
    return node as HTMLElement
  }


  /** 块标题（块拖动把手）。 */
  function blockTitleEl(group: string): HTMLElement {
    const node = document.querySelector(`div[data-dsh-guide-blocks] [data-dsh-guide-block-title="${group}"]`)
    if (node === null) throw new Error(`missing guide block title: ${group}`)
    return node as HTMLElement
  }

  /** 块的当前渲染顺序（DOM 顺序 = guideBlockOrder 的过滤结果）。 */
  function blockIdOrder(): string[] {
    return [...document.querySelectorAll('div[data-dsh-guide-blocks] section[data-dsh-guide-block]')]
      .map(node => node.getAttribute('data-dsh-guide-block') ?? '')
  }

  /** jsdom 没有布局：给元素桩一个矩形，落点「之前/之后」才有确定语义。 */
  function stubRect(el: Element, rect: { top: number; bottom: number; left: number; right: number }): void {
    const value = {
      ...rect,
      width: rect.right - rect.left,
      height: rect.bottom - rect.top,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    } as unknown as DOMRect
    Object.defineProperty(el, 'getBoundingClientRect', { value: () => value, configurable: true })
  }

  /** 块拖动：按住块标题 → 鼠标阈值拾起 → 移到参照块（桩矩形决定前/后）→ 松手。 */
  function dragBlockGesture(from: string, hover: string, side: 'before' | 'after', release: 'up' | 'cancel' = 'up'): void {
    act(() => { blockTitleEl(from).dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10 })) })
    act(() => { document.body.dispatchEvent(pointerEvent('pointermove', { clientX: 40, clientY: 40 })) })
    const hoverEl = blockEl(hover)
    stubRect(hoverEl, side === 'after' ? { top: 0, bottom: 100, left: 0, right: 100 } : { top: 100, bottom: 200, left: 0, right: 100 })
    const clientY = side === 'after' ? 90 : 50
    act(() => { hoverEl.dispatchEvent(pointerEvent('pointermove', { clientX: 50, clientY })) })
    if (release === 'cancel') {
      act(() => { document.body.dispatchEvent(pointerEvent('pointercancel')) })
      return
    }
    act(() => { hoverEl.dispatchEvent(pointerEvent('pointerup', { clientX: 50, clientY })) })
  }

  /** 入口拖动到另一个入口的前/后（桩矩形决定前/后，落点下标由 DOM 顺序得出）。 */
  function dragTileToTile(kind: string, anchorKind: string, side: 'before' | 'after'): void {
    act(() => { tileEl(kind).dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10 })) })
    act(() => { document.body.dispatchEvent(pointerEvent('pointermove', { clientX: 40, clientY: 40 })) })
    const anchor = tileEl(anchorKind)
    stubRect(anchor, { top: 100, bottom: 146, left: 0, right: 200 })
    const clientY = side === 'after' ? 140 : 110
    act(() => { anchor.dispatchEvent(pointerEvent('pointermove', { clientX: 60, clientY })) })
    act(() => { anchor.dispatchEvent(pointerEvent('pointerup', { clientX: 60, clientY })) })
  }

  /** 鼠标拖动手势：down（拾起前）→ move（超阈值拾起）→ move 到落点（目标组
   *  高亮）→ up 落组（落组以松手位置命中的组为准——生产语义「松手落组」）。
   *  targetGroup=null 即落点在任何组之外（body 上松手）。 */
  function dragGesture(kind: string, targetGroup: string | null): void {
    const tile = tileEl(kind)
    act(() => { tile.dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10 })) })
    act(() => { document.body.dispatchEvent(pointerEvent('pointermove', { clientX: 40, clientY: 40 })) })
    const landTarget: EventTarget = targetGroup === null ? document.body : blockEl(targetGroup)
    act(() => { landTarget.dispatchEvent(pointerEvent('pointermove', { clientX: 55, clientY: 55 })) })
    act(() => { landTarget.dispatchEvent(pointerEvent('pointerup', { clientX: 60, clientY: 60 })) })
  }

  it('持久化归属读取：assignments 把 git 换到 atlas、files 落 overflow，渲染跟随；非法组值按段丢弃走默认', async () => {
    wire.view = { value: { pluginSettings: { guideGroups: { assignments: { git: 'atlas', files: 'overflow' } } } }, revision: 7 }
    const { root: firstRoot } = mountGuide()
    const { service } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    expect(tileKindsOf('atlas')).toEqual(['git', 'sidechat', 'history', 'settings', 'webview'])
    expect(tileKindsOf('overflow')).toEqual(['files', 'dsh-context'])
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'search'])
    expect(tileKindsOf('workbench')).toEqual(['subagent', 'commands'])
    act(() => { dispose(); firstRoot.remove() })
    // 非法组值（nope 不在组清单）按段丢弃：git 回默认工坊组，其余条目仍生效。
    wire.view = { value: { pluginSettings: { guideGroups: { assignments: { git: 'nope', files: 'overflow' } } } }, revision: 7 }
    const { root: secondRoot } = mountGuide()
    let dispose2: () => void = () => {}
    act(() => { dispose2 = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose2)
    await flush()
    expect(tileKindsOf('workbench')).toEqual(['git', 'subagent', 'commands'])
    expect(tileKindsOf('overflow')).toEqual(['files', 'dsh-context'])
    // 整体坏值（guideGroups 非对象）兜底默认布局。
    act(() => { dispose2(); secondRoot.remove() })
    wire.view = { value: { pluginSettings: { guideGroups: 'garbage' } }, revision: 7 }
    mountGuide()
    let dispose3: () => void = () => {}
    act(() => { dispose3 = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose3)
    await flush()
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'files', 'search'])
    expect(tileKindsOf('workbench')).toEqual(['git', 'subagent', 'commands'])
  })

  it('settingsGet 失败静默默认布局（起始页绝不等待更绝不依赖设置通道）', async () => {
    wire.failGet = true
    mountGuide()
    const { service } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'files', 'search'])
    expect(tileKindsOf('overflow')).toEqual(['dsh-context'])
  })

  it('四个分组块恒渲染：空「更多」块保留块与标题、块内出空态提示，其余非空组没有空态', async () => {
    mountGuide()
    // 注册表只含已知 kind（无外部插件）：overflow 组零成员，但块必须照常渲染。
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    expect(blockIdsOf()).toEqual(['quickstart', 'workbench', 'atlas', 'overflow'])
    const overflow = blockEl('overflow')
    // 空块：块的 data 钩子 / 标题把手 / 组名都在，且带空态类（CSS 给最小命中宽度）。
    expect(overflow.className).toContain('blockEmpty')
    // 标题把手文本 = 组名 + 行尾样式切换按钮的当前样式名（两者都在标题行内）。
    expect(overflow.querySelector('[data-dsh-guide-block-title="overflow"]')?.textContent).toContain(t('guideGroupOverflow'))
    expect(overflow.querySelector('[data-dsh-guide-block-title="overflow"]')?.textContent).toContain(t('folderStyleList'))
    expect(overflow.querySelector('[data-dsh-guide-block-title="overflow"] [aria-haspopup="menu"]')).not.toBeNull()
    expect(overflow.textContent).toContain(t('guideGroupOverflow'))
    const emptyHint = overflow.querySelector('[data-dsh-guide-empty="overflow"]')
    expect(emptyHint, '空块必须有空态提示').not.toBeNull()
    expect(emptyHint!.textContent).toBe(t('guideEmptyGroup'))
    expect(tileKindsOf('overflow')).toEqual([])
    // 有成员的组不显示空态提示。
    for (const group of ['quickstart', 'workbench', 'atlas']) {
      expect(blockEl(group).querySelector('[data-dsh-guide-empty]'), `${group} 不是空组`).toBeNull()
      expect(blockEl(group).className).not.toContain('blockEmpty')
    }
  })

  it('空「更多」块作为拖动落点：命中 data-dsh-guide-block、落点高亮生效，松手落组后空态消失并持久化', async () => {
    const { root } = mountGuide()
    const { service, openTab } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    expect(tileKindsOf('overflow')).toEqual([])
    // 拾起 files，指针移到空块上：空块识别为落点组并高亮。
    act(() => { tileEl('files').dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10 })) })
    act(() => { document.body.dispatchEvent(pointerEvent('pointermove', { clientX: 40, clientY: 40 })) })
    act(() => { blockEl('overflow').dispatchEvent(pointerEvent('pointermove', { clientX: 60, clientY: 60 })) })
    expect(blockEl('overflow').className).toContain('blockDropTarget')
    // 松手在空态提示上（空块的子节点）：closest 命中块 → 落组。
    const hint = blockEl('overflow').querySelector('[data-dsh-guide-empty="overflow"]')
    expect(hint).not.toBeNull()
    act(() => { hint!.dispatchEvent(pointerEvent('pointerup', { clientX: 60, clientY: 60 })) })
    await flushMicrotasks()
    expect(blockEl('overflow').className).not.toContain('blockDropTarget')
    // 落组成功：入口出现在空组内，空态提示撤下；源组不再有它。
    expect(tileKindsOf('overflow')).toEqual(['files'])
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'search'])
    expect(blockEl('overflow').querySelector('[data-dsh-guide-empty]'), '非空后空态提示必须消失').toBeNull()
    expect(openTab).not.toHaveBeenCalled()
    const patch = wire.updates.at(-1)!['pluginSettings'] as {
      guideGroups?: { assignments?: Record<string, string>; kindOrders?: Record<string, string[]> }
    }
    expect(patch['guideGroups']?.['assignments']).toEqual({ files: 'overflow' })
    expect(patch['guideGroups']?.['kindOrders']?.['overflow']).toEqual(['files'])
    expect(patch['guideGroups']?.['kindOrders']?.['quickstart']).toEqual(['terminal', 'search'])
    // 刷新等价：读回持久化数据，入口仍在原本为空的「更多」组。
    act(() => { dispose(); root.remove() })
    mountGuide()
    let dispose2: () => void = () => {}
    act(() => { dispose2 = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose2)
    await flush()
    expect(tileKindsOf('overflow')).toEqual(['files'])
  })

  it('空组变非空后正常显示：注册表新增未知 kind → 空态消失、入口渲染；移除后回到空态', async () => {
    mountGuide()
    const tabs: TabDescriptor[] = [...KNOWN_TABS]
    const { service, notify } = fakeService({ tabs })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    expect(blockEl('overflow').querySelector('[data-dsh-guide-empty="overflow"]')).not.toBeNull()
    // 外部插件注册一个未知 kind（默认落「更多」）：空态让位给入口。
    tabs.push(tabOf({ id: 'dsh-context', title: 'Context pack', order: 95 }))
    act(() => { notify() })
    await flush()
    expect(tileKindsOf('overflow')).toEqual(['dsh-context'])
    expect(blockEl('overflow').querySelector('[data-dsh-guide-empty]')).toBeNull()
    expect(blockEl('overflow').className).not.toContain('blockEmpty')
    // 注册表再把它移除：组重新变空，空态提示回来（四块布局始终不变）。
    tabs.splice(tabs.findIndex(tab => tab.id === 'dsh-context'), 1)
    act(() => { notify() })
    await flush()
    expect(tileKindsOf('overflow')).toEqual([])
    expect(blockEl('overflow').querySelector('[data-dsh-guide-empty="overflow"]')).not.toBeNull()
    expect(blockIdsOf()).toEqual(['quickstart', 'workbench', 'atlas', 'overflow'])
  })

  it('空块本身可拖动排序：空「更多」块标题是把手，拖到最前并持久化，刷新后顺序保持', async () => {
    const { root } = mountGuide()
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    expect(blockIdsOf()).toEqual(['quickstart', 'workbench', 'atlas', 'overflow'])
    dragBlockGesture('overflow', 'quickstart', 'before')
    await flushMicrotasks()
    expect(blockIdsOf()).toEqual(['overflow', 'quickstart', 'workbench', 'atlas'])
    const patch = wire.updates.at(-1)!['pluginSettings'] as { guideGroups?: { blockOrder?: string[] } }
    expect(patch['guideGroups']?.['blockOrder']).toEqual(['overflow', 'quickstart', 'workbench', 'atlas'])
    // 刷新等价：空块的新位次从持久化读回。
    act(() => { dispose(); root.remove() })
    mountGuide()
    let dispose2: () => void = () => {}
    act(() => { dispose2 = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose2)
    await flush()
    expect(blockIdsOf()).toEqual(['overflow', 'quickstart', 'workbench', 'atlas'])
  })

  it('鼠标拖动落组：阈值拾起 → 目标组高亮 → 松手落组，DOM 换组且 patch 持久化 pluginSettings.guideGroups', async () => {
    const { root } = mountGuide()
    const { service, openTab } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    expect(tileKindsOf('quickstart')).toContain('files')
    // 拾起后拖动中：tile 进入半透明拖动态，落点组高亮（CSS module hash 类名含语义名）。
    const tile = tileEl('files')
    act(() => { tile.dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10 })) })
    act(() => { document.body.dispatchEvent(pointerEvent('pointermove', { clientX: 40, clientY: 40 })) })
    expect(tile.className).toContain('tileDragging')
    act(() => { blockEl('atlas').dispatchEvent(pointerEvent('pointermove', { clientX: 55, clientY: 55 })) })
    expect(blockEl('atlas').className).toContain('blockDropTarget')
    expect(blockEl('workbench').className).not.toContain('blockDropTarget')
    act(() => { blockEl('atlas').dispatchEvent(pointerEvent('pointerup', { clientX: 60, clientY: 60 })) })
    await flushMicrotasks()
    // 松手后拖动态与高亮全部撤下。
    expect(tileEl('files').className).not.toContain('tileDragging')
    expect(blockEl('atlas').className).not.toContain('blockDropTarget')
    // DOM 换组：files 出现在 atlas 组，quickstart 不再有它。
    expect(tileKindsOf('atlas')).toContain('files')
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'search'])
    // 持久化 patch 形状：pluginSettings.guideGroups.assignments 只记偏离默认的条目。
    expect(wire.updates).toHaveLength(1)
    const patch = wire.updates[0]!['pluginSettings'] as { guideGroups?: { assignments?: Record<string, string> } }
    expect(patch['guideGroups']?.['assignments']).toEqual({ files: 'atlas' })
    // 落组不是点击：openTab 一次都不该被碰。
    expect(openTab).not.toHaveBeenCalled()
    // 「刷新/重启后保持」：同一 wire 文档重新挂载，落组结果读回即渲染。
    act(() => { dispose(); root.remove() })
    mountGuide()
    let dispose2: () => void = () => {}
    act(() => { dispose2 = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose2)
    await flush()
    expect(tileKindsOf('atlas')).toContain('files')
  })

  it('拖动落点在任何组之外：无损回原组（无写入、无高亮残留），且这次手势吞掉随后的点击', async () => {
    mountGuide()
    const { service, openTab } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1' }), service) })
    disposers.push(dispose)
    await flush()
    dragGesture('files', null)
    await flushMicrotasks()
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'files', 'search'])
    expect(wire.updates).toHaveLength(0)
    // 拾起过（即便落空）的手势吞掉紧随的 click：files 不打开。
    act(() => { tileEl('files').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    expect(openTab).not.toHaveBeenCalled()
  })

  it('pointercancel 中断：无损回原组（本来就没落组，无任何写入）', async () => {
    mountGuide()
    const { service } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    const tile = tileEl('git')
    act(() => { tile.dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10 })) })
    act(() => { document.body.dispatchEvent(pointerEvent('pointermove', { clientX: 40, clientY: 40 })) })
    act(() => { document.body.dispatchEvent(pointerEvent('pointercancel')) })
    await flushMicrotasks()
    expect(tileKindsOf('workbench')).toEqual(['git', 'subagent', 'commands'])
    expect(wire.updates).toHaveLength(0)
  })

  it('触摸语义：拾起前的移动让位给滚动（会话取消、click 正常打开）；长按拾起后拖动落组', async () => {
    vi.useFakeTimers()
    try {
      mountGuide()
      const { service, openTab } = fakeService()
      let dispose: () => void = () => {}
      act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1' }), service) })
      disposers.push(dispose)
      const tile = tileEl('search')
      // 拾起前移动（未到长按时长）：手势让位滚动，会话取消。
      act(() => { tile.dispatchEvent(pointerEvent('pointerdown', { pointerType: 'touch', clientX: 10, clientY: 10 })) })
      act(() => { document.body.dispatchEvent(pointerEvent('pointermove', { pointerType: 'touch', clientX: 30, clientY: 12 })) })
      expect(tileKindsOf('quickstart')).toEqual(['terminal', 'files', 'search'])
      // click 正常打开（未拾起的手势不吞点击）。
      act(() => { tile.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
      expect(openTab).toHaveBeenLastCalledWith({ type: 'search' })
      // 长按 260ms 拾起，移动命中 atlas，松手落组。
      act(() => { tile.dispatchEvent(pointerEvent('pointerdown', { pointerType: 'touch', clientX: 10, clientY: 10 })) })
      act(() => { vi.advanceTimersByTime(300) })
      act(() => { blockEl('atlas').dispatchEvent(pointerEvent('pointermove', { pointerType: 'touch', clientX: 60, clientY: 60 })) })
      act(() => { blockEl('atlas').dispatchEvent(pointerEvent('pointerup', { pointerType: 'touch', clientX: 60, clientY: 60 })) })
      expect(tileKindsOf('atlas')).toContain('search')
      await flushMicrotasks()
      expect(wire.updates).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('写失败只记 error、界面按本地草稿继续（下次落组从新读开始）', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      mountGuide()
      const { service } = fakeService()
      let dispose: () => void = () => {}
      act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
      disposers.push(dispose)
      await flush()
      wire.failUpdate = true
      dragGesture('git', 'atlas')
      await flushMicrotasks()
      // 界面保持本地乐观草稿：git 已在 atlas。
      expect(tileKindsOf('atlas')).toContain('git')
      expect(wire.updates).toHaveLength(0)
      expect(errorSpy).toHaveBeenCalled()
      // 写恢复后再次落组：队列从新读开始，照常持久化（累积合并进同一 map）。
      wire.failUpdate = false
      dragGesture('files', 'workbench')
      await flushMicrotasks()
      expect(wire.updates).toHaveLength(1)
      const patch = wire.updates[0]!['pluginSettings'] as { guideGroups?: { assignments?: Record<string, string> } }
      // guideGroups 是整体替换（读回最新文档后合并），两次落组都在其中。
      expect(patch['guideGroups']?.['assignments']).toEqual(expect.objectContaining({ git: 'atlas', files: 'workbench' }))
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('会话内连续落组：第二次落组基于最新 assignments（拖了又拖不丢第一次的结果）', async () => {
    mountGuide()
    const { service } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    dragGesture('files', 'atlas')
    dragGesture('search', 'workbench')
    await flushMicrotasks()
    // 投到块本体（没命中具体入口）= 追加到该组末尾：第一落组的位置保留，
    // 第二次落组基于最新 assignments 再追加（不再按注册表 order 重排）。
    expect(tileKindsOf('atlas')).toEqual(['sidechat', 'history', 'settings', 'webview', 'files'])
    expect(tileKindsOf('workbench')).toEqual(['git', 'subagent', 'commands', 'search'])
    const patch = wire.updates.at(-1)!['pluginSettings'] as { guideGroups?: { assignments?: Record<string, string> } }
    expect(patch['guideGroups']?.['assignments']).toEqual({ files: 'atlas', search: 'workbench' })
  })

/**
 * 块顺序拖动 / 组内入口排序 / 跨组精确插入 / 坏数据回退。手势语义与上面同款
 * （pointerdown → 超阈值拾起 → move 出指示线 → up 落位），只是落点从「块本体」
 * 细化到「某个具体入口的前/后」。jsdom 无布局，落点前/后由桩矩形决定。
 */
describe('guide 分组（块顺序 + 组内入口顺序拖动 + 坏数据回退）', () => {
  it('块拖动：标题是把手（不与入口拖动冲突），拖动中块半透明 + 参照块前侧指示线，松手换序并持久化，刷新后保持', async () => {
    const { root } = mountGuide()
    const { service, openTab } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1' }), service) })
    disposers.push(dispose)
    await flush()
    expect(blockIdOrder()).toEqual(['quickstart', 'workbench', 'atlas', 'overflow'])
    // 拖动中：被拖块半透明，参照块拿到「插入到它之前」的指示线。
    act(() => { blockTitleEl('workbench').dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10 })) })
    act(() => { document.body.dispatchEvent(pointerEvent('pointermove', { clientX: 40, clientY: 40 })) })
    expect(blockEl('workbench').className).toContain('blockDragging')
    stubRect(blockEl('quickstart'), { top: 100, bottom: 200, left: 0, right: 100 })
    act(() => { blockEl('quickstart').dispatchEvent(pointerEvent('pointermove', { clientX: 50, clientY: 50 })) })
    expect(blockEl('quickstart').className).toContain('blockDropBefore')
    expect(blockEl('quickstart').className).not.toContain('blockDropAfter')
    expect(blockEl('workbench').className).toContain('blockDragging')
    act(() => { blockEl('quickstart').dispatchEvent(pointerEvent('pointerup', { clientX: 50, clientY: 50 })) })
    await flushMicrotasks()
    expect(blockEl('workbench').className).not.toContain('blockDragging')
    expect(blockEl('quickstart').className).not.toContain('blockDropBefore')
    // workbench 挪到最前：DOM 顺序即持久化顺序。
    expect(blockIdOrder()).toEqual(['workbench', 'quickstart', 'atlas', 'overflow'])
    // 块拖动不改归属与组内顺序（三段各自独立）。三段每次都写全（深合并里缺键
    // 删不掉旧值）：顺序段四个组都给，没登记的组是空数组。
    const patch = wire.updates.at(-1)!['pluginSettings'] as {
      guideGroups?: { assignments?: Record<string, string>; blockOrder?: string[]; kindOrders?: unknown }
    }
    expect(patch['guideGroups']?.['blockOrder']).toEqual(['workbench', 'quickstart', 'atlas', 'overflow'])
    expect(patch['guideGroups']?.['assignments']).toEqual({})
    expect(patch['guideGroups']?.['kindOrders']).toEqual({ quickstart: [], workbench: [], atlas: [], overflow: [] })
    // 拾起过的手势吞掉随后的点击：松手不算打开任何入口。
    act(() => { tileEl('git').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    expect(openTab).not.toHaveBeenCalled()
    // 「刷新 / 重启后保持」：同一 wire 文档重新挂载，块顺序读回即渲染。
    act(() => { dispose(); root.remove() })
    mountGuide()
    let dispose2: () => void = () => {}
    act(() => { dispose2 = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose2)
    await flush()
    expect(blockIdOrder()).toEqual(['workbench', 'quickstart', 'atlas', 'overflow'])
  })

  it('组内入口排序：拖到同组另一个入口之后，顺序与 kindOrders 一起持久化', async () => {
    mountGuide()
    const { service } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'files', 'search'])
    dragTileToTile('search', 'terminal', 'after')
    await flushMicrotasks()
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'search', 'files'])
    expect(wire.updates).toHaveLength(1)
    const patch = wire.updates[0]!['pluginSettings'] as {
      guideGroups?: { assignments?: Record<string, string>; blockOrder?: string[]; kindOrders?: Record<string, string[]> }
    }
    // 三段都写全（深合并里缺键删不掉旧值）：没拖过的组给空数组、默认块顺序也写。
    expect(patch['guideGroups']?.['kindOrders'])
      .toEqual({ quickstart: ['terminal', 'search', 'files'], workbench: [], atlas: [], overflow: [] })
    expect(patch['guideGroups']?.['assignments']).toEqual({})
    expect(patch['guideGroups']?.['blockOrder']).toEqual(['quickstart', 'workbench', 'atlas', 'overflow'])
    // 同组拖回原位是白动：不产生新写入。
    dragTileToTile('files', 'search', 'after')
    await flushMicrotasks()
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'search', 'files'])
    expect(wire.updates).toHaveLength(1)
  })

  it('组内向下拖动落位与指示线一致：丢到 files 之下 → terminal 紧贴 files 之后（不多下移一位）', async () => {
    mountGuide()
    const { service } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'files', 'search'])
    // 指示线画在 files 之下：落位必须是 files 之后、search 之前。
    dragTileToTile('terminal', 'files', 'after')
    await flushMicrotasks()
    expect(tileKindsOf('quickstart')).toEqual(['files', 'terminal', 'search'])
    const patch = wire.updates[0]!['pluginSettings'] as {
      guideGroups?: { kindOrders?: Record<string, string[]> }
    }
    expect(patch['guideGroups']?.['kindOrders'])
      .toEqual({ quickstart: ['files', 'terminal', 'search'], workbench: [], atlas: [], overflow: [] })
  })

  it('跨组插入到目标入口之前（不再只追加到组尾）：两组顺序段 + 归属一起更新，刷新后精确还原', async () => {
    const { root } = mountGuide()
    const { service } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    expect(tileKindsOf('atlas')).toEqual(['sidechat', 'history', 'settings', 'webview'])
    dragTileToTile('files', 'history', 'before')
    await flushMicrotasks()
    expect(tileKindsOf('atlas')).toEqual(['sidechat', 'files', 'history', 'settings', 'webview'])
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'search'])
    const patch = wire.updates[0]!['pluginSettings'] as {
      guideGroups?: { assignments?: Record<string, string>; kindOrders?: Record<string, string[]> }
    }
    expect(patch['guideGroups']?.['assignments']).toEqual({ files: 'atlas' })
    expect(patch['guideGroups']?.['kindOrders']?.['atlas'])
      .toEqual(['sidechat', 'files', 'history', 'settings', 'webview'])
    expect(patch['guideGroups']?.['kindOrders']?.['quickstart']).toEqual(['terminal', 'search'])
    // 重新挂载（刷新等价）：插入位置与组内顺序都从持久化读回。
    act(() => { dispose(); root.remove() })
    mountGuide()
    let dispose2: () => void = () => {}
    act(() => { dispose2 = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose2)
    await flush()
    expect(tileKindsOf('atlas')).toEqual(['sidechat', 'files', 'history', 'settings', 'webview'])
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'search'])
  })

  it('坏数据回退：块顺序 / 组内顺序 / 归属任一段坏值按段丢弃回默认，坏数据不炸开始页', async () => {
    wire.view = {
      value: {
        pluginSettings: {
          guideGroups: {
            assignments: { git: 'nope' },
            blockOrder: ['atlas', 42, 'nope'],
            kindOrders: { atlas: 'nope', 'bad-group': ['git'], workbench: ['commands'] },
          },
        },
      },
      revision: 7,
    }
    mountGuide()
    const { service, openTab } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1' }), service) })
    disposers.push(dispose)
    await flush()
    // 块顺序段只丢非法项（atlas 提到最前、其余按默认补齐）；归属坏值丢弃 → git 回工坊；
    // 组内顺序段保留合法条目（workbench 里 commands 提前）。
    expect(blockIdOrder()).toEqual(['atlas', 'quickstart', 'workbench', 'overflow'])
    expect(tileKindsOf('workbench')).toEqual(['commands', 'git', 'subagent'])
    // 仍然可点（页面没被坏数据炸掉）。
    clickTile('git')
    expect(openTab).toHaveBeenLastCalledWith({ type: 'git' })
    // 整段坏值（非对象）回默认布局。
    act(() => { dispose() })
    for (const node of document.querySelectorAll('[data-dsh-test-slot]')) node.remove()
    wire.view = { value: { pluginSettings: { guideGroups: { blockOrder: 'garbage', kindOrders: 7, assignments: [] } } }, revision: 7 }
    mountGuide()
    let dispose2: () => void = () => {}
    act(() => { dispose2 = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose2)
    await flush()
    expect(blockIdOrder()).toEqual(['quickstart', 'workbench', 'atlas', 'overflow'])
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'files', 'search'])
  })

  it('块拖动被 pointercancel 中断：无写入、顺序回原样、无半透明/指示线残留', async () => {
    mountGuide()
    const { service } = fakeService()
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    dragBlockGesture('atlas', 'quickstart', 'before', 'cancel')
    await flushMicrotasks()
    expect(blockIdOrder()).toEqual(['quickstart', 'workbench', 'atlas', 'overflow'])
    expect(wire.updates).toHaveLength(0)
    expect(blockEl('atlas').className).not.toContain('blockDragging')
    expect(blockEl('quickstart').className).not.toContain('blockDropBefore')
    // 松手在无效区域（块之外）：同样不写入。
    act(() => { blockTitleEl('atlas').dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10 })) })
    act(() => { document.body.dispatchEvent(pointerEvent('pointermove', { clientX: 40, clientY: 40 })) })
    act(() => { document.body.dispatchEvent(pointerEvent('pointerup', { clientX: 40, clientY: 40 })) })
    await flushMicrotasks()
    expect(blockIdOrder()).toEqual(['quickstart', 'workbench', 'atlas', 'overflow'])
    expect(wire.updates).toHaveLength(0)
  })

  it('宿主差集 kind 拖入其他组（持久化语义沿用）：落组 + 显式归属写入，刷新后归属仍在', async () => {
    mountGuide()
    const { service, notify } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => {
      dispose = registerGuideBlocks(
        makeCtx({ hostTabs: [{ kind: 'browser', title: () => 'Browser' }] }),
        service,
      )
    })
    disposers.push(dispose)
    await flush()
    // 差集 kind 缺省落「更多」（KNOWN_TABS 无外部 kind → 组内只有 browser）。
    expect(tileKindsOf('overflow')).toEqual(['browser'])
    // 鼠标拖 browser 到 quickstart 块（阈值拾起 + 块上松手落组）。
    const tile = tileEl('browser')
    act(() => { tile.dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10 })) })
    act(() => { document.body.dispatchEvent(pointerEvent('pointermove', { clientX: 40, clientY: 40 })) })
    const target = blockEl('quickstart')
    stubRect(target, { top: 0, bottom: 200, left: 0, right: 400 })
    act(() => { target.dispatchEvent(pointerEvent('pointermove', { clientX: 60, clientY: 100 })) })
    act(() => { target.dispatchEvent(pointerEvent('pointerup', { clientX: 60, clientY: 100 })) })
    await flushMicrotasks()
    expect(tileKindsOf('quickstart')).toContain('browser')
    expect(tileKindsOf('overflow')).not.toContain('browser')
    // 持久化带显式归属（拖回默认组也写显式值的同一条契约）。
    const lastPatch = wire.updates.at(-1)?.['pluginSettings'] as { guideGroups?: { assignments?: Record<string, string> } } | undefined
    expect(lastPatch?.guideGroups?.assignments?.browser).toBe('quickstart')
    // 注册表再通知（宿主条目仍在）后归属不变——kindOrders/assignments 裁决。
    act(() => { notify() })
    await flush()
    expect(tileKindsOf('quickstart')).toContain('browser')
  })

  /**
   * 「拖回默认组」的端到端回归（e2e 缺陷，2026-12）：`settings.update` 是深合并，
   * 老版把「拖回默认组」做成删键——服务端那条旧归属删不掉，读回来与新的组内顺序
   * 打架，同一个入口在两套数据里各有一套归属。假线材现在按真语义深合并（见
   * 文件头 wire），所以这两条用例能真正复现当时的现场。
   */
  describe('guide 分组（拖回默认组后的持久化：残留数据只渲染一次）', () => {
    /** portal 里某个 kind 的 tile 节点数（跨全部块统计——重复渲染时 > 1）。 */
    function tileNodes(kind: string): Element[] {
      return [...document.querySelectorAll(`div[data-dsh-guide-blocks] [data-dsh-guide-tile="${kind}"]`)]
    }

    /** 服务端文档里的 guideGroups（深合并后的真值）。 */
    function persistedGroups(): {
      assignments?: Record<string, string>
      kindOrders?: Record<string, string[]>
    } {
      const value = wire.view.value as { pluginSettings?: { guideGroups?: Record<string, unknown> } } | undefined
      return (value?.pluginSettings?.guideGroups ?? {}) as {
        assignments?: Record<string, string>
        kindOrders?: Record<string, string[]>
      }
    }

    it('服务端残留旧 assignment（指万象）+ 新 kindOrders（记工坊）：命令只渲染一次，且在工坊', async () => {
      wire.view = {
        value: {
          pluginSettings: {
            guideGroups: {
              assignments: { commands: 'atlas' },
              kindOrders: {
                workbench: ['git', 'subagent', 'commands'],
                atlas: ['sidechat', 'history', 'webview', 'settings'],
              },
            },
          },
        },
        revision: 7,
      }
      mountGuide()
      const { service } = fakeService()
      let dispose: () => void = () => {}
      act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
      disposers.push(dispose)
      await flush()
      // 两段数据打架时顺序段（最后一次拖动的记录）优先：只在工坊出现一次。
      expect(tileNodes('commands')).toHaveLength(1)
      expect(tileKindsOf('workbench')).toEqual(['git', 'subagent', 'commands'])
      expect(tileKindsOf('atlas')).not.toContain('commands')
    })

    it('拖到万象 → 刷新 → 拖回工坊任务管理下缘 → 刷新：命令只渲染一次且在工坊，服务端不残留旧归属', async () => {
      // 根元素随「刷新」换新（旧根必须摘掉，否则两个 guide 根各挂一个 portal）。
      let root = mountGuide().root
      const { service } = fakeService()
      let dispose: () => void = () => {}
      act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
      disposers.push(dispose)
      await flush()
      expect(tileKindsOf('workbench')).toEqual(['git', 'subagent', 'commands'])

      // 1) 拖到「万象」的「历史发送」上缘（history 之前）。
      dragTileToTile('commands', 'history', 'before')
      await flushMicrotasks()
      expect(tileKindsOf('atlas')).toContain('commands')
      expect(tileKindsOf('workbench')).not.toContain('commands')
      expect(persistedGroups().assignments?.['commands']).toBe('atlas')

      // 2) 刷新等价：卸载重挂，读回同一份服务端文档（深合并之后）。
      const remount = async (): Promise<void> => {
        act(() => { dispose(); root.remove() })
        root = mountGuide().root
        let next: () => void = () => {}
        act(() => { next = registerGuideBlocks(makeCtx(), service) })
        disposers.push(next)
        dispose = next
        await flush()
      }
      await remount()
      expect(tileKindsOf('atlas')).toContain('commands')

      // 3) 拖回「工坊」的「任务管理」下缘（subagent 之后）。
      dragTileToTile('commands', 'subagent', 'after')
      await flushMicrotasks()
      expect(tileKindsOf('workbench')).toEqual(['git', 'subagent', 'commands'])
      expect(tileKindsOf('atlas')).not.toContain('commands')
      // 关键：拖回默认组写的是显式默认值，深合并把它盖到服务端——没有残留。
      expect(persistedGroups().assignments?.['commands']).toBe('workbench')

      // 4) 再刷新：同一个入口只渲染一次，且只在工坊。
      await remount()
      expect(tileNodes('commands')).toHaveLength(1)
      expect(tileKindsOf('workbench')).toEqual(['git', 'subagent', 'commands'])
      expect(tileKindsOf('atlas')).not.toContain('commands')
    })
  })
})
})

describe('guide 大文件夹（网格样式：切换 + 渲染 + 持久化）', () => {
  /** 打开某块的样式切换菜单并选一项。 */
  async function switchStyle(groupId: string, styleLabel: string): Promise<void> {
    const switchBtn = document.querySelector(`[data-dsh-guide-block="${groupId}"] [aria-haspopup="menu"][aria-label="${t('folderStyleSwitch')}"]`)
    if (switchBtn === null) throw new Error(`missing style switch on ${groupId}`)
    click(switchBtn)
    const menu = document.body.querySelector('[role="menu"]')
    if (menu === null) throw new Error('style menu did not open')
    const row = [...menu.querySelectorAll('button')].find(node => node.textContent === styleLabel)
    if (row === undefined) throw new Error(`missing style row: ${styleLabel}`)
    click(row)
    await flush()
  }

  it('默认 list（零差异）：块内仍是现状列表行，未动过的组不落盘任何样式记录', async () => {
    mountGuide()
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1' }), service) })
    disposers.push(dispose)
    await flush()
    // 现状列表行（blockGrid + tile 按钮家族），而非网格。
    expect(document.querySelector('div[data-dsh-guide-blocks] section[data-dsh-guide-block="quickstart"] [class*="blockGrid"]')).not.toBeNull()
    expect(document.querySelector('div[data-dsh-guide-blocks] section[data-dsh-guide-block="quickstart"] [data-dsh-guide-tile="search"]')).not.toBeNull()
    // 未动过的组：没有任何样式落盘。
    expect(wire.updates).toHaveLength(0)
  })

  it('样式切换菜单：当前样式打勾，选择后九宫格生效并落盘该组样式', async () => {
    mountGuide()
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1' }), service) })
    disposers.push(dispose)
    await flush()
    await switchStyle('quickstart', t('folderStyleGrid3'))
    // 九宫格渲染：quickstart 块内 search/files 变成图标格（data-dsh-guide-tile 锚不变）。
    const quickstartGrid = document.querySelector('div[data-dsh-guide-blocks] section[data-dsh-guide-block="quickstart"] [class*="folderGrid"]')
    expect(quickstartGrid, '九宫格网格必须渲染').not.toBeNull()
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'files', 'search'])
    // 搜索格是仅图标格：全名走 title 悬停（已决）。
    expect(document.querySelector('[data-dsh-guide-tile="search"]')?.getAttribute('title')).toBe('Search')
    // 落盘：只有动过的组有样式记录（assignments 模式）。
    const lastPatch = wire.updates.at(-1)?.['pluginSettings'] as { guideGroups?: { blockStyles?: Record<string, string> } } | undefined
    expect(lastPatch?.guideGroups?.blockStyles).toEqual({ quickstart: 'grid3' })
    // 再开一次菜单：菜单列出样式名（当前样式行为由 selectedId 决定，DOM 断言
    // 以菜单在册与两行样式名为准）。
    click(document.querySelector(`[data-dsh-guide-block="quickstart"] [aria-haspopup="menu"][aria-label="${t('folderStyleSwitch')}"]`)!)
    const menu = document.body.querySelector('[role="menu"]')
    expect(menu, '样式菜单必须再次打开').not.toBeNull()
    expect(menu?.textContent).toContain(t('folderStyleList'))
    expect(menu?.textContent).toContain(t('folderStyleGrid3'))
    click(document.body)
    await flush()
  })

  it('九宫格格点击直达（穿透点击）：search 格点击走 openStartLink 的 service.openTab', async () => {
    mountGuide()
    const { service, openTab } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1' }), service) })
    disposers.push(dispose)
    await flush()
    await switchStyle('quickstart', t('folderStyleGrid3'))
    clickTile('search')
    expect(openTab).toHaveBeenCalledWith({ type: 'search' })
  })

  it('更多工具菜单 tile 在九宫格里仍是一条入口：点击弹二级菜单（行为不变）', async () => {
    mountGuide({ moreCard: true })
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1', moreTools: 'registered' }), service) })
    disposers.push(dispose)
    await flush()
    await switchStyle('overflow', t('folderStyleGrid3'))
    // 更多工具菜单 tile 在九宫格里也仅是一个图标格（icon = 四格 artwork）。
    expect(tileKindsOf('overflow')).toEqual(['more-tools'])
    clickTile('more-tools')
    const menu = document.body.querySelector('[role="menu"]')
    expect(menu, '二级菜单必须打开').not.toBeNull()
    expect(menu?.textContent).toContain('浏览更多插件')
    click(document.body)
    await flush()
  })

  it('样式切换刷新后保持（持久化读回渲染网格）', async () => {
    mountGuide()
    const { service } = fakeService({ tabs: KNOWN_TABS })
    wire.view = { value: { pluginSettings: { guideGroups: { blockStyles: { quickstart: 'grid3' } } } }, revision: 7 }
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx(), service) })
    disposers.push(dispose)
    await flush()
    expect(document.querySelector('div[data-dsh-guide-blocks] section[data-dsh-guide-block="quickstart"] [class*="folderGrid"]')).not.toBeNull()
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'files', 'search'])
  })
})

describe('guide 大文件夹（展开浮层：标题单击展开 + 穿透点击 + 手势仲裁沿用）', () => {
  /** 构造 pointer 事件（与组间拖动 describe 同一手法的本地副本）。 */
  function pointerEvent(type: string, init: { clientX?: number; clientY?: number } = {}): Event {
    if (typeof PointerEvent === 'function') {
      return new PointerEvent(type, {
        bubbles: true, cancelable: true, button: 0, buttons: 1,
        pointerId: 1, pointerType: 'mouse', clientX: init.clientX ?? 0, clientY: init.clientY ?? 0,
      })
    }
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: init.clientX ?? 0, clientY: init.clientY ?? 0 })
    Object.defineProperty(event, 'pointerId', { value: 1 })
    Object.defineProperty(event, 'pointerType', { value: 'mouse' })
    return event
  }

  /** 打开某块的样式切换菜单并选一项（本地副本，见 P0 describe 的同名函数）。 */
  async function switchStyle(groupId: string, styleLabel: string): Promise<void> {
    const switchBtn = document.querySelector(`[data-dsh-guide-block="${groupId}"] [aria-haspopup="menu"][aria-label="${t('folderStyleSwitch')}"]`)
    if (switchBtn === null) throw new Error(`missing style switch on ${groupId}`)
    click(switchBtn)
    const menu = document.body.querySelector('[role="menu"]')
    if (menu === null) throw new Error('style menu did not open')
    const row = [...menu.querySelectorAll('button')].find(node => node.textContent === styleLabel)
    if (row === undefined) throw new Error(`missing style row: ${styleLabel}`)
    click(row)
    await flush()
  }

  /** 块标题元素。 */
  function blockTitleEl(group: string): HTMLElement {
    const node = document.querySelector(`div[data-dsh-guide-blocks] [data-dsh-guide-block-title="${group}"]`)
    if (node === null) throw new Error(`missing guide block title: ${group}`)
    return node as HTMLElement
  }

  it('标题单击展开浮层（grid3）：浮层全量成员带全名；浮层内单击直达并关闭浮层', async () => {
    mountGuide()
    const { service, openTab } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1' }), service) })
    disposers.push(dispose)
    await flush()
    await switchStyle('quickstart', t('folderStyleGrid3'))
    // 标题短按（非拖）= 展开（已拍板）：浮层出现，全量成员带全名标签。
    click(blockTitleEl('quickstart'))
    let cells = [...document.querySelectorAll('[data-dsh-guide-overlay-tile]')]
    expect(cells.map(node => node.getAttribute('data-dsh-guide-overlay-tile'))).toEqual(['terminal', 'files', 'search'])
    expect(cells[0]!.getAttribute('aria-label')).toBe('New terminal')
    // 浮层内单击直达（穿透点击同语义）：search 格 → openStartLink 的 openTab，且浮层关闭。
    click(document.querySelector('[data-dsh-guide-overlay-tile="search"]')!)
    expect(openTab).toHaveBeenCalledWith({ type: 'search' })
    expect(document.querySelector('[data-dsh-guide-overlay-tile]')).toBeNull()
    // 再开一次验证浮层可重复打开。
    click(blockTitleEl('quickstart'))
    cells = [...document.querySelectorAll('[data-dsh-guide-overlay-tile]')]
    expect(cells).toHaveLength(3)
    // Esc 关闭（Modal 层）。
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(document.querySelector('[data-dsh-guide-overlay-tile]')).toBeNull()
  })

  it('样式切换按钮点击只开样式菜单，不展开浮层', async () => {
    mountGuide()
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1' }), service) })
    disposers.push(dispose)
    await flush()
    click(document.querySelector(`[data-dsh-guide-block="quickstart"] [aria-haspopup="menu"][aria-label="${t('folderStyleSwitch')}"]`)!)
    expect(document.body.querySelector('[role="menu"]'), '样式菜单必须打开').not.toBeNull()
    expect(document.querySelector('[data-dsh-guide-overlay-tile]'), '浮层不得误开').toBeNull()
    // Esc 关菜单（Menu 自带 Esc；外点关闭走 pointerdown 语义，click 不触发）。
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    await flush()
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
    expect(document.querySelector('[data-dsh-guide-overlay-tile]')).toBeNull()
  })

  it('拖拽拾起后的标题点击被吞掉（260ms/8px 仲裁沿用）：不展开浮层', async () => {
    mountGuide()
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1' }), service) })
    disposers.push(dispose)
    await flush()
    await switchStyle('quickstart', t('folderStyleGrid3'))
    // 鼠标阈值拾起（位移 > 8px）→ 松手：swallow 窗口吞掉随后的 click。
    act(() => { blockTitleEl('quickstart').dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10 })) })
    act(() => { document.body.dispatchEvent(pointerEvent('pointermove', { clientX: 40, clientY: 40 })) })
    act(() => { document.body.dispatchEvent(pointerEvent('pointerup', { clientX: 40, clientY: 40 })) })
    act(() => { blockTitleEl('quickstart').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    expect(document.querySelector('[data-dsh-guide-overlay-tile]'), '拖完松手的点击不得展开浮层').toBeNull()
    // swallow 窗口过期后的标题点击恢复正常展开。
    await flush()
    await new Promise(resolve => { setTimeout(resolve, 650) })
    click(blockTitleEl('quickstart'))
    expect(document.querySelector('[data-dsh-guide-overlay-tile]'), '窗口外的标题点击必须展开').not.toBeNull()
  })

  it('空块网格化呈现（P2）：空块切网格样式仍有「暂无入口」提示（锚不变，仍是拖动落点）', async () => {
    mountGuide()
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1' }), service) })
    disposers.push(dispose)
    await flush()
    await switchStyle('overflow', t('folderStyleGrid3'))
    // overflow 块空：网格容器内保留现有提示与 data 锚（块照旧可当落点）。
    const hint = document.querySelector('div[data-dsh-guide-blocks] section[data-dsh-guide-block="overflow"] [data-dsh-guide-empty="overflow"]')
    expect(hint, '网格样式下空块必须保留空态提示').not.toBeNull()
    expect(hint!.textContent).toContain(t('guideEmptyGroup'))
    expect(hint!.closest('[class*="folderGrid"]'), '提示应挂在网格容器内').not.toBeNull()
  })

  it('样式菜单六项齐备（P2）：含「自动」；选择 auto 后内联列数生效', async () => {
    mountGuide()
    const { service } = fakeService({ tabs: KNOWN_TABS })
    let dispose: () => void = () => {}
    act(() => { dispose = registerGuideBlocks(makeCtx({ mounted: 's1' }), service) })
    disposers.push(dispose)
    await flush()
    click(document.querySelector(`[data-dsh-guide-block="quickstart"] [aria-haspopup="menu"][aria-label="${t('folderStyleSwitch')}"]`)!)
    const menu = document.body.querySelector('[role="menu"]')
    expect(menu, '样式菜单必须打开').not.toBeNull()
    const styleKeys: readonly CopyKey[] = ['folderStyleList', 'folderStyleGrid2', 'folderStyleGrid3', 'folderStyleHero', 'folderStyleRow', 'folderStyleAuto']
    for (const key of styleKeys) {
      expect(menu!.textContent).toContain(t(key))
    }
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    await flush()
    // 选 auto：quickstart 3 成员 → 3 列网格（内联列数由 planFolderGrid 规划）。
    await switchStyle('quickstart', t('folderStyleAuto'))
    const grid = document.querySelector<HTMLElement>('div[data-dsh-guide-blocks] section[data-dsh-guide-block="quickstart"] [class*="folderGrid"]')
    expect(grid, 'auto 必须渲染网格').not.toBeNull()
    expect(grid!.style.gridTemplateColumns).toBe('repeat(3, minmax(0, 1fr))')
    expect(tileKindsOf('quickstart')).toEqual(['terminal', 'files', 'search'])
  })
})
