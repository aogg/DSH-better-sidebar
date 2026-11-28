/**
 * Lazy chunk entry: the SIDE CHAT page (the thread transcript, composer, model
 * picker and its push wiring). Built as `lib/client-sidechat.js` and fetched
 * on first render of a `sidechat` tab or of a popped-out side-chat window
 * (see chunk-loader.ts / sidechat-lazy.tsx).
 *
 * The bindings the CORE bundle also needs (the tab's thread id and the one-shot
 * reopen seed) live in ../sidechat-thread.ts and the popped-out-window registry
 * in ../sidechat-windows.ts — both page-global (shared-state.ts), so this
 * bundle inlining its own copy of those modules keeps ONE store per page.
 *
 * Never import this module from the core bundle.
 */
export { SideChatView } from '../SideChatView.tsx'
