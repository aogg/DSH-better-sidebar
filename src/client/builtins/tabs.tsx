/**
 * The built-in tab descriptors: the plugin registers its own pages
 * (editor / git — the unified changes tab / subagent / sidechat / terminal-bottom /
 * settings / diff) through
 * the same {@link BetterSidebarService} external plugins use — eating its
 * own dogfood. The editor IS the files window (the old standalone explorer
 * merged into it).
 *
 * DSH 0.1.6-alpha.2 ships its own right-Sidebar terminal and browser tab
 * types, so this plugin contributes neither: the host's `terminal` kind owns
 * interactive shells outright, and the host's `browser` kind (delegated to
 * from the chat's http(s) links) owns embedded pages. See
 * docs/plans/2026-09-21-dsh-0.1.6-alpha.2-adaptation.md.
 *
 * `terminal-bottom` (#774) is the one type that is NOT a host tab: it is the
 * plugin's own bottom workbench terminal, driving the host's session-scoped
 * terminal service through a self-drawn xterm. It declares `bottomOnly` so it
 * can never become a second right-Sidebar terminal capsule beside the host's
 * own. See docs/plans/2026-10-05-bottom-terminal-tab.md.
 *
 * `settings` is the sidebar's OWN settings page: its guide registration puts a
 * 「设置」door on the right column's start page (the host guide), and picking it
 * opens the Side card preferences as a real page — the same section the hero
 * start page's settings panel mounts, on the same store.
 *
 * `webview` + `webview-page`（v0.28.x「webview网页」）are the configured-web-page
 * pair: `webview` is the single config page (the hero pill's door, list + form
 * over the global/workspace page entries), and `webview-page` is the HIDDEN
 * sandboxed-iframe tab one entry opens (one tab per page id, minted from the
 * one-shot seed in webview-open.ts; dedupeKey = page id so reopening focuses).
 *
 * `commands` + `cmd-run`（v0.28.x「命令」）are the same shape for runnable
 * things: `commands` is the single config page (commands + script rules +
 * the variable toolbar/prompt), and `cmd-run` is the HIDDEN execution tab one
 * run mints (id `cmd:<uuid>`, deliberately NO dedupeKey — every run is a new
 * tab; seed from commands-open.ts, xterm rides the terminal chunk).
 */
import { IconCodeOutlineRegular, IconPanelLeftOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  changesTabIcon, filesTabIcon, historyTabIcon, searchTabIcon, settingsTabIcon, sidechatTabIcon, tasksTabIcon, terminalTabIcon,
  webviewPageTabIcon, webviewTabIcon,
} from './tab-icons.tsx'
import { t } from '../locales.ts'
import { openSidebarFile } from '../sidebar-file.ts'
import { consumeSearchSeed } from '../search-seed.ts'
import { SearchView } from '../SearchView.tsx'
import { LazyEditorHost } from '../files-lazy.tsx'
import { OpenWithSettings } from '../open-with-settings.tsx'
import { CommitModelSettings } from '../changes/CommitModelSettings.tsx'
import { opCountOf } from '../changes/op-counts.ts'
import { LazyChangesTab, LazyDiffTab } from '../changes-lazy.tsx'
import { SettingsPage } from '../SettingsPage.tsx'
import { LazySubagentView } from '../tasks-lazy.tsx'
import { consumeSidechatSeed, sidechatThreadIdOf } from '../sidechat-thread.ts'
import { LazySideChatView } from '../sidechat-lazy.tsx'
import { isSidechatFloating } from '../sidechat-windows.ts'
import { HistoryView } from '../HistoryView.tsx'
import { LazyTerminalBottom } from '../terminal-lazy.tsx'
import { CWD_FIELD, INSTANCE_FIELD, closeBottomTerminal, consumeBottomTerminalCwd, webTerminals } from '../terminal-client.ts'
import {
  TERMINAL_HISTORY_MAX, TERMINAL_HISTORY_MIN, TERMINAL_HISTORY_SETTING_KEY,
} from '../../prefs-shared.ts'
import { api } from '../api.ts'
import { WebviewPagesSettings } from '../WebviewPagesSettings.tsx'
import { WebviewPageView } from '../WebviewPageView.tsx'
import { consumeWebviewOpen } from '../webview-open.ts'
import { webviewPageIdOfTab, webviewTabIdOf } from '../webview-pages.ts'
import { CommandsPageView } from '../CommandsPageView.tsx'
import { LazyCmdRun } from '../cmd-run-lazy.tsx'
import { closeCmdRunTerminal, consumeCmdRun } from '../commands-open.ts'
import { CMD_RUN_TAB_TYPE } from '../../commands-config.ts'
import { commandsTabIcon } from './tab-icons.tsx'
import type { Context } from '../../context-types.ts'
import type { TabDescriptor } from '../service.ts'

/** Stable no-op callbacks for the optional explorer props (module-level so a
 *  descriptor render never hands the mounted page a new identity). */
const NOOP_TOGGLE_DIR = (): void => { /* no-op */ }
const NOOP_REFERENCE_FILE = (): void => { /* no-op */ }

/** The 13 built-in tab descriptors (the host owns the right-Sidebar terminal and browser). */
export function builtinTabs(ctx: Context): readonly TabDescriptor[] {
  return [
    {
      id: 'editor',
      description: () => t('guideDescFiles'),
      // The single files window: an editor tab with no path IS the file
      // explorer (empty hint + docked tree); with a path it previews/edits
      // the file. Visible in the + menu in the explorer's old slot.
      title: () => t('files'),
      icon: filesTabIcon,
      order: 10,
      hidden: false,
      dedupeKey: (tab) => tab.path,
      // Declarative settings: the file-open behavior picker (in-place switch
      // vs per-path windows) renders as an iconed select row under the
      // editor card's gear in the Side card settings page; the exclude-pattern
      // rows (VS Code files.exclude style) sit below it, and the "open with"
      // configuration (SSH host + custom editors) is the custom panel BELOW
      // those rows — the settings seam renders rows first, custom panel after.
      // The workspace-fence switch is GONE: there is no containment to toggle.
      settings: {
        toggles: [{
          key: 'editorExplorer',
          type: 'select',
          title: () => t('editorExplorer'),
          desc: () => t('editorExplorerDesc'),
          options: [
            {
              value: true,
              icon: (size: number) => <IconPanelLeftOutlineRegular size={size} />,
              title: () => t('editorExplorerMerged'),
              desc: () => t('editorExplorerMergedDesc'),
            },
            {
              value: false,
              icon: (size: number) => <IconCodeOutlineRegular size={size} />,
              title: () => t('editorExplorerSplit'),
              desc: () => t('editorExplorerSplitDesc'),
            },
          ],
        }, {
          key: 'explorerExclude',
          type: 'patterns',
          title: () => t('explorerExclude'),
          desc: () => t('explorerExcludeDesc'),
          patternsPlaceholder: t('explorerExcludePlaceholder'),
        }, {
          // The tree's TortoiseGit-style status badges (green ✓ overlay on a
          // tracked clean path, the colored ! / ✕ / + vocabulary otherwise).
          // One plain boolean, default on; off restores the plain tree.
          key: 'explorerGitBadges',
          title: () => t('settingsExplorerGitBadgesTitle'),
          desc: () => t('settingsExplorerGitBadgesDesc'),
        }],
        // Plugin-owned rows (values live in `pluginSettings['editor']`): the
        // plugin's own open-with targets are shown only when the host reports
        // no local application, unless the user asks for both side by side.
        pluginToggles: [{
          key: 'openWithPluginTargets',
          title: () => t('settingsOpenWithPluginTitle'),
          desc: () => t('settingsOpenWithPluginDesc'),
        }],
        render: ({ pluginSettings, updatePluginSetting }) => (
          <OpenWithSettings pluginSettings={pluginSettings} updatePluginSetting={updatePluginSetting} />
        ),
      },
      // The window itself lives in the `files` lazy chunk (FileTree +
      // TreePanel + the tree stack are the plugin's heaviest page): the
      // descriptor stays here, the page arrives on first render. The host tab
      // keeps it mounted afterwards (keepMounted), so the chunk is fetched at
      // most once per page load.
      component: (props) => (
        <LazyEditorHost
          ctx={props.ctx}
          store={props.store}
          scope={props.scope}
          tab={props.tab}
          visible={props.visible}
          expanded={props.expanded ?? []}
          revealed={props.revealed ?? []}
          onToggleDir={props.onToggleDir ?? NOOP_TOGGLE_DIR}
          onReferenceFile={props.onReferenceFile ?? NOOP_REFERENCE_FILE}
        />
      ),
    },
    {
      // 「搜索」(Find in Files): the PhpStorm-style CONTENT search as its own
      // page — the tree panel's folded content-search section moved here
      // wholesale and grew line-level results (docs/plans/2026-10-21
      // -find-in-files-page.md). Slotted between the files window (10) and
      // the changes tab (20).
      //
      // Multiple instances on purpose: every open MINTS a fresh
      // `search:<uuid>` tab (no dedupeKey/single — the service never dedupes
      // a createTab kind without one), so pills, the + menu and the tree's
      // 「添加到搜索中」 redirect each land their own page. The one-shot seed
      // (search-seed.ts — a createTab kind never sees the open's seed meta)
      // prefills the minted tab's include/exclude chips; everything else
      // starts at the defaults (= the v1 case-insensitive literal match).
      // State rides `tab.meta` (query/toggles/chips persist with the layout;
      // results re-run on mount — see SearchView).
      id: 'search',
      title: () => t('search'),
      description: () => t('guideDescSearch'),
      icon: searchTabIcon,
      order: 15,
      createTab: () => {
        const seed = consumeSearchSeed()
        return {
          tab: {
            id: `search:${crypto.randomUUID()}`,
            type: 'search',
            title: t('search'),
            meta: {
              query: '',
              caseSensitive: false,
              wholeWord: false,
              regex: false,
              include: seed?.target === 'include' ? [seed.chip] : [],
              exclude: seed?.target === 'exclude' ? [seed.chip] : [],
            },
          },
        }
      },
      component: ({ ctx, store, scope, tab, visible }) => (
        <SearchView ctx={ctx} store={store} scope={scope} tab={tab} visible={visible} />
      ),
    },
    {
      // The unified changes tab (id kept as 'git' so persisted layouts keep
      // resolving): the Git lens is the former source-control panel; the
      // session lens is the former file-trace tab (PR #471). Both preview
      // through one shared diff stack. The badge reads the op-count cache
      // the tab's event poll publishes (the client ctx exposes no event
      // log, and the git status needs a fetch — both stay out of the badge).
      id: 'git',
      title: () => t('changes'),
      description: () => t('guideDescGit'),
      icon: changesTabIcon,
      order: 20,
      single: true,
      // Custom settings panel (not a declarative toggle row): the pinned
      // commit-message model is picked from the DISCOVERED catalog, so the
      // option list only exists at render time.
      settings: {
        render: CommitModelSettings,
      },
      badge: (_ctx, scope) => {
        const count = opCountOf(scope.sessionId)
        return count === undefined || count === 0 ? null : count
      },
      // The page itself lives in the `changes` lazy chunk; only the badge
      // (opCountOf, a shared page-global map) stays in the core bundle.
      component: (props) => (
        <LazyChangesTab
          {...props}
          onOpenFile={(path) => { openSidebarFile(props.ctx, props.scope.sessionId, path) }}
        />
      ),
    },
    {
      id: 'subagent',
      title: () => t('subagent'),
      description: () => t('guideDescSubagent'),
      icon: tasksTabIcon,
      order: 30,
      single: true,
      // Declarative settings: the auto-open switches render under this row in
      // the Side card settings page (the Tasks page's related settings).
      settings: {
        toggles: [{
          key: 'autoOpenSubagent',
          title: () => t('settingsSubagentTitle'),
          desc: () => t('settingsSubagentDesc'),
        }, {
          key: 'autoOpenJobs',
          title: () => t('settingsJobsTitle'),
          desc: () => t('settingsJobsDesc'),
        }, {
          key: 'tasksViewMode',
          type: 'select',
          title: () => t('settingsViewModeTitle'),
          desc: () => t('settingsViewModeDesc'),
          options: [
            {
              value: 'graph',
              title: () => t('settingsViewModeGraph'),
              desc: () => t('settingsViewModeGraphDesc'),
            },
            {
              value: 'tree',
              title: () => t('settingsViewModeTree'),
              desc: () => t('settingsViewModeTreeDesc'),
            },
          ],
        }],
      },
      // The page lives in the `tasks` lazy chunk; the descriptor keeps only
      // the props mapping.
      component: (props) => (
        <LazySubagentView
          sessionId={props.scope.sessionId}
          ctx={props.ctx}
          store={props.store}
          active={props.visible}
          onOpenChild={(address) => { props.onSubagentJump?.(address.childSessionId) }}
        />
      ),
    },
    {
      id: 'sidechat',
      title: () => t('sideChat'),
      description: () => t('guideDescSidechat'),
      icon: sidechatTabIcon,
      order: 35,
      // Codex-style: EVERY side conversation is its own tab. A plain open
      // mints a fresh tab flagged `autoCreate` (the view creates the EMPTY
      // thread on mount); a thread switch from the header menu parks the
      // target id for a deterministic `sidechat:<threadId>` reattach tab.
      createTab: () => {
        const threadId = consumeSidechatSeed()
        if (threadId !== undefined) {
          return {
            tab: {
              id: `sidechat:${threadId}`,
              type: 'sidechat',
              title: t('sideChat'),
              meta: { threadId },
            },
          }
        }
        return {
          tab: {
            id: `sidechat:new-${crypto.randomUUID()}`,
            type: 'sidechat',
            title: t('sideChatUntitled'),
            meta: { autoCreate: true },
          },
        }
      },
      // One tab per thread: an already-open thread focuses instead of
      // duplicating; unbound fresh tabs never dedupe (each mints its own).
      dedupeKey: (tab) => sidechatThreadIdOf(tab),
      // Closing the tab releases the thread's live agent; the session and
      // its history stay persisted (reopen from any thread's header menu).
      // A thread that is currently POPPED OUT keeps its agent: the floating
      // window is still a live surface for it, so a tab close must not kill
      // the conversation the window is showing.
      onClose: (tab) => {
        const threadId = sidechatThreadIdOf(tab)
        if (threadId !== undefined && !isSidechatFloating(threadId)) {
          void api.sidechatDispose(threadId).catch(() => {})
        }
      },
      // The page lives in the `sidechat` lazy chunk (the floating-window layer
      // mounts the same stub; the thread seed it parks lives in
      // sidechat-thread.ts so this descriptor's createTab still sees it).
      component: (props) => (
        <LazySideChatView ctx={props.ctx} scope={props.scope} tab={props.tab} visible={props.visible} />
      ),
    },
    {
      // 「历史发送」(the start page's prompt-history door): the hero pill's
      // openTab({ type: 'history' }) lands here — one shared page listing
      // the prompts the user has sent across sessions, grouped by session.
      // Records come from the history.list route backed by the plugin's
      // persistent per-project store; live appends and the seed-scan state
      // arrive over the session-push socket (no polling). Comments, tags and
      // related groups persist server-side too (see
      // src/prompt-history-routes.ts).
      id: 'history',
      title: () => t('historySent'),
      description: () => t('guideDescHistory'),
      icon: historyTabIcon,
      // Between the side chat (35) and the bottom terminal (40): a tool
      // page, but a visible door on the guide and in the + menu.
      order: 38,
      single: true,
      // ctx feeds the record-jump host bridge (uiWorkspace.openSession — the
      // same ConversationNavigation face SubagentView's openConversation uses).
      component: ({ ctx, scope, visible }) => (
        <HistoryView ctx={ctx} visible={visible} sessionId={scope.sessionId} />
      ),
    },
    {
      // 「webview网页」配置页：hero 胶囊（start-links.tsx 的 kind: 'webview'）
      // 的落点，单实例（single）——与 history 同一形态。列出「全局 + 当前
      // 工作区」合并后的网页配置（每条带来源徽章），新增/编辑/删除与固定
      // 打开开关都在页内完成；读写走 plugin-settings.ts 的串行写队列
      // （全局 blob `pluginSettings['webview'].pages`，工作区 blob
      // `pluginSettings['__project'][cwd].webviewPages`，纯逻辑见
      // webview-pages.ts）。
      id: 'webview',
      title: () => t('webviewPages'),
      description: () => t('guideDescWebview'),
      icon: webviewTabIcon,
      // Between history (38) and the bottom terminal (40): a tool page with a
      // visible door on the guide and in the + menu.
      order: 39,
      single: true,
      component: ({ ctx, store, scope }) => (
        <WebviewPagesSettings ctx={ctx} store={store} scope={scope} />
      ),
    },
    {
      // 网页 tab（openMode='tab' 的落点）：一条配置一个 tab。hidden——只由
      // 配置页/固定打开铸造，不进 + 菜单（没有 URL 可言的裸入口只会开出空白
      // 页）；createTab 消费 webview-open.ts 的一次性 seed（无 seed 拒绝铸，
      // 见返回 null 的契约），tab id 固定为 `webview:<pageId>`，dedupeKey =
      // pageId 保证同一页重复「打开」聚焦已开 tab 而不是再铸一个。URL/标题
      // 的即时跟随由正文组件按现行配置驱动（WebviewPageView 头注释）。
      id: 'webview-page',
      title: () => t('webviewPages'),
      icon: webviewPageTabIcon,
      // 隐藏类型不进 + 菜单，order 只影响 native guide（同样不出现）与排序兜底。
      order: -1,
      hidden: true,
      createTab: () => {
        const seed = consumeWebviewOpen()
        // 无 seed 的铸 tab 请求（宿主直开这个 kind 等）一律拒绝——没有地址
        // 的网页 tab 只能是空白页。
        if (seed === undefined) return null
        return {
          tab: {
            id: webviewTabIdOf(seed.pageId),
            type: 'webview-page',
            title: seed.name,
            meta: { pageId: seed.pageId, url: seed.url, name: seed.name },
          },
        }
      },
      dedupeKey: (tab) => webviewPageIdOfTab(tab),
      component: ({ ctx, store, scope, tab }) => (
        <WebviewPageView ctx={ctx} store={store} scope={scope} tab={tab} />
      ),
    },
    {
      // 「命令」配置页：hero 胶囊（start-links.tsx 的 kind: 'commands'）的
      // 落点，单实例（single）——与 webview 同一形态。命令与脚本规则的
      // 列表/表单/变量工具栏/变量弹窗都在页内（CommandsPageView）；运行
      // 铸 cmd-run 执行 tab。全局 blob `pluginSettings['commands']`
      // （commands/rules 两键），工作区 blob
      // `pluginSettings['__project'][cwd]` 下 commands / commandRules
      // （纯逻辑见 src/commands-config.ts）。
      id: 'commands',
      title: () => t('commandsPage'),
      description: () => t('guideDescCommands'),
      icon: commandsTabIcon,
      // Right after the webview config page (39): the next tool-page door on
      // the guide and in the + menu; the bottom terminal slots below it.
      order: 40,
      single: true,
      component: ({ ctx, store, scope }) => (
        <CommandsPageView ctx={ctx} store={store} scope={scope} />
      ),
    },
    {
      // 命令执行 tab（「命令」页运行按钮的落点）：hidden——只由配置页铸造，
      // 不进 + 菜单（裸入口没有可运行的命令）。createTab 消费 commands-open.ts
      // 的一次性 seed（无 seed 拒绝铸）；tab id `cmd:<uuid>`，刻意不设
      // dedupeKey——每次点击都是新 tab（用户明确要求），多个运行互不共进程
      // （contentId 按实例进命名空间，见 commands-open.ts 的 cmdRunContentId）。
      // 服务缺席宿主终端时 available 门控 + 配置页运行按钮禁用。
      id: 'cmd-run',
      title: () => t('commandsPage'),
      icon: commandsTabIcon,
      // 隐藏类型不进 + 菜单，order 只影响排序兜底。
      order: -1,
      hidden: true,
      available: (ctx) => webTerminals(ctx) !== undefined,
      createTab: () => {
        const seed = consumeCmdRun()
        // 无 seed 的铸 tab 请求一律拒绝——没有命令行的执行 tab 只能是空壳。
        if (seed === undefined) return null
        return {
          tab: {
            id: `cmd:${crypto.randomUUID()}`,
            type: CMD_RUN_TAB_TYPE,
            title: seed.title,
            meta: {
              commandline: seed.commandline,
              title: seed.title,
              ...(seed.sourceKey !== undefined ? { sourceKey: seed.sourceKey } : {}),
              ...(seed.interactionPoints !== undefined ? { interactionPoints: seed.interactionPoints } : {}),
            },
          },
        }
      },
      // Unmounting the view leaves the process alive (the host's "a view
      // survives DOM unmount" contract) — closing the TAB is what ends it.
      onClose: (tab, scope) => {
        const sessionId: string | undefined = scope?.sessionId
        if (sessionId === undefined || sessionId === '') return
        closeCmdRunTerminal(ctx, tab, sessionId)
      },
      component: LazyCmdRun,
    },
    {
      // The bottom workbench's terminal (#774). NOT the host's right-Sidebar
      // terminal: the plugin owns no PTY, this page is a self-drawn xterm
      // driven by the host's session-scoped terminal service
      // (src/client/terminal-client.ts), and the two terminals are separate
      // processes on purpose. `bottomOnly` is what keeps this type out of the
      // host's guide — a second "Terminal" capsule there would be the
      // shadowing the mount lane pins as absent.
      id: 'terminal-bottom',
      title: () => t('terminal'),
      description: () => t('guideDescTerminal'),
      icon: terminalTabIcon,
      // Below the four host-facing pages (10..35), history (38), the webview
      // (39) and the commands config page (40): a secondary tool, but a
      // visible menu row.
      order: 41,
      bottomOnly: true,
      // Multiple bottom terminals per session workbench (#774 follow-up).
      // Dropping the old `single: true` is the whole point: each open now
      // MINTS its own tab (unique id + `meta.terminalInstance`), so the +
      // menu stacks as many live shells as the host grants slots for, and
      // two tabs never share one host process (terminal-client.ts keys the
      // host binding by instance+run).
      //
      // A mint may also carry a start directory (the file tree's 「打开终端」,
      // parked by `requestBottomTerminalAt` immediately before its openTab —
      // the same one-shot seed the side chat's thread bootstrap uses, since a
      // createTab kind never sees the seed's own `meta`). The view spends the
      // field once the shell is writable (TerminalView.tsx) and drops it, so
      // a reload never re-runs the `cd`.
      createTab: () => {
        const startCwd = consumeBottomTerminalCwd()
        return {
          tab: {
            id: `terminal-bottom:${crypto.randomUUID()}`,
            type: 'terminal-bottom',
            title: t('terminal'),
            meta: {
              [INSTANCE_FIELD]: crypto.randomUUID(),
              ...(startCwd === undefined ? {} : { [CWD_FIELD]: startCwd }),
            },
          },
        }
      },
      // The service is probed, never injected (it is absent on deployments
      // without the host terminal controller): a missing service shows a
      // disabled menu row instead of a terminal that cannot start.
      available: (ctx) => webTerminals(ctx) !== undefined,
      // 「执行命令历史」的保留条数（plugin-owned 全局设置：设置页的终端卡片
      // 齿轮弹窗里的数字行，写入 pluginSettings['terminal-bottom']）。数值行
      // 的夹取在提交处按 min/max 完成；读取侧的默认值兜底在
      // prefs-shared.ts 的 terminalHistoryLimitOf（缺省=100）。
      settings: {
        pluginToggles: [{
          key: TERMINAL_HISTORY_SETTING_KEY,
          title: () => t('settingsTerminalHistoryLimitTitle'),
          desc: () => t('settingsTerminalHistoryLimitDesc'),
          type: 'number',
          min: TERMINAL_HISTORY_MIN,
          max: TERMINAL_HISTORY_MAX,
          placeholder: '100',
        }],
      },
      // The bottom terminal never declares a title override: the tab strip
      // reads the descriptor's own title.
      component: LazyTerminalBottom,
      // Unmounting the view deliberately leaves the shell running (the host's
      // "a view survives DOM unmount" contract, and what makes a reload
      // reattach), so closing the TAB is the only thing that ends the process
      // — without it every closed bottom terminal would hold one of the host's
      // per-session terminal slots forever.
      onClose: (tab, scope) => {
        // Every close path resolves a scope (the type makes it required), so
        // this guard should be unreachable. It returns instead of substituting
        // `''` for a missing one because an empty session id is the ONE option
        // that is worse than doing nothing: the host would look the terminal up
        // in a session that does not exist, no-op, and leave the shell running
        // — invisibly holding a per-session terminal slot for the page's life.
        const sessionId: string | undefined = scope?.sessionId
        if (sessionId === undefined || sessionId === '') return
        closeBottomTerminal(ctx, tab, sessionId)
      },
    },
    {
      id: 'settings',
      // The sidebar's OWN settings page (the 侧边栏开始页's「设置」door): the
      // guide's「设置」tile opens this page through
      // `service.openTab({ type: 'settings' })` (guide-blocks.tsx keeps this
      // kind OUT of its hero-link map for exactly that reason — the host
      // settings shell is not what that door means), and the hero start page's
      //「设置」pill keeps its own in-hero panel; both mount the same
      // SideCardSection on the same store.
      title: () => t('startSettings'),
      description: () => t('guideDescSettings'),
      icon: settingsTabIcon,
      // Below the four host-facing pages and the bottom terminal (10..40): a
      // tool, but a visible door on the guide and in the + menu.
      order: 50,
      single: true,
      component: ({ ctx, store }) => (
        <SettingsPage ctx={ctx} store={store} />
      ),
    },
    {
      id: 'diff',
      title: () => t('changes'),
      icon: changesTabIcon,
      order: -1,
      hidden: true,
      dedupeKey: (tab) => tab.id,
      // Same chunk as the changes page it opens from.
      component: ({ scope, tab }) => (
        tab.diff === undefined ? null
          : <LazyDiffTab sessionId={scope.sessionId} cwd={scope.cwd} diff={tab.diff} />
      ),
    },
  ]
}
