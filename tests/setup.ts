/**
 * Vitest global setup.
 *
 * Node ≥ 22 defines a `localStorage` accessor on globalThis that resolves to
 * `undefined` unless the process was started with `--localstorage-file`
 * ("localStorage is not available because --localstorage-file was not
 * provided"). Because that key already exists, the jsdom environment's
 * global population never installs the document's own store, so a test
 * calling the bare global `localStorage` throws "Cannot read properties of
 * undefined" even though jsdom has a working one.
 *
 * Bridge the two: point the global at the jsdom window's Storage. The jsdom
 * environment exposes its instance as `globalThis.jsdom`; node-only suites
 * (no jsdom global) keep Node's accessor untouched.
 */
const jsdomWindow = (globalThis as { jsdom?: { window?: Window } }).jsdom?.window
const storage = jsdomWindow?.localStorage ?? (typeof window === 'undefined' ? undefined : window.localStorage)
if (storage !== undefined) {
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  })
}

/**
 * jsdom 缺失 API 兜底（DSH 0.3.0-rc.1 编译基线适配）：0.3 的 client-ui 包
 * 源码（vitest 经 vitest.config.ts 的 `/client` alias 加载的就是源码）在
 * 组件里使用 `ResizeObserver`，插件源码的树面板平滑滚动使用
 * `scrollTo`——jsdom 两者都不提供。旧基线（0.2.0-rc.2 构建产物）没有这两
 * 条路径，所以此前不需要。只在缺失时补最小桩（记录性 no-op），存在则不碰。
 */
// 显式模块化：本文件无其它 import/export，不带 `export {}` 会被 tsc 视为
// 全局脚本，顶层声明与其他非模块测试文件（如它们的 `const g`）撞名。
export {}

const setupGlobals = globalThis as Record<string, unknown>
if (typeof setupGlobals.ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  setupGlobals.ResizeObserver = ResizeObserverStub
}
if (typeof setupGlobals.MutationObserver === 'undefined') {
  // chunk-artifact 的 node 环境：0.3 primitives 源码在 chunk 工厂实例化
  // 路径上引用 MutationObserver（jsdom 环境自带、node 没有），materialize
  // 不需要真实 DOM 事件，最小桩即可。
  class MutationObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
    takeRecords(): unknown[] { return [] }
  }
  setupGlobals.MutationObserver = MutationObserverStub
}
if (typeof setupGlobals.Element !== 'undefined' && typeof (setupGlobals.Element as { prototype: Record<string, unknown> }).prototype.scrollTo === 'undefined') {
  ;(setupGlobals.Element as { prototype: Record<string, unknown> }).prototype.scrollTo = (): void => {}
}
