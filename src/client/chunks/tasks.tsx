/**
 * Lazy chunk entry: the TASKS page (the subagent/task viewer — its graph and
 * tree projections, the per-task cards and the popovers). Built as
 * `lib/client-tasks.js` and fetched on first render of a `subagent` tab
 * (see chunk-loader.ts / tasks-lazy.tsx).
 *
 * The page carries SubagentView + TasksGraph + TasksTree + the layout/tween
 * helpers they own. Never import this module from the core bundle: the core
 * descriptor reaches it through the lazy stub, and the tab-strip badge/auto-open
 * surfaces keep their own (pure-function) imports from subagent-jobs.ts.
 */
export { SubagentView } from '../SubagentView.tsx'
