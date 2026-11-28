/**
 * Lazy chunk entry: the FILES window — the editor tab host plus the file tree
 * and its docked tree panel (the plugin's heaviest page: FileTree.tsx alone is
 * ~150KB of source, and its subtree carries the tree mutations, upload queue
 * and the paste-progress driver). Built as `lib/client-files.js` and fetched
 * on first render of an `editor` tab (see chunk-loader.ts / files-lazy.tsx).
 *
 * Never import this module from the core bundle: `builtins/tabs.tsx` reaches
 * the page through the lazy stub so startup ships only the descriptor.
 *
 * The text editor itself is NOT here — it is the separate `editor` chunk
 * (CodeMirror + languages), mounted through the viewer registry, so opening a
 * file fetches both (this page first, then the editor library on first text
 * render).
 */
export { EditorHost } from '../EditorHost.tsx'
