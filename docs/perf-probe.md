# 性能诊断埋点（perf-probe）

只读诊断层：记录**耗时 / 计数 / 瞬时值 / 事件点**，用于回答「空闲回收 vs 负载沉默」这类
无法从外部判断的问题。它**不改任何业务行为**：不新增协议字段、不加心跳、不改退避、不改
500ms 定时器周期、不改 refuse 语义；断线/慢的语义完全维持原状，只是把数字记下来。

两个模块（服务端 / 客户端各一份，因为客户端包禁止 `node:*` 依赖）：

- `src/perf-probe.ts` —— 宿主侧单例 `perf`，慢阈值 **50ms**，行前缀 `[dsh-better-sidebar:perf]`
- `src/client/perf-probe.ts` —— 浏览器侧单例 `clientPerf`，慢阈值 **16ms**（一帧），
  行前缀 `[dsh-better-sidebar:perf:client]`

## 1. API

| 方法 | 含义 | 落点 |
| --- | --- | --- |
| `span(name, ms, meta?)` | 一次耗时 | 始终进环形缓冲；`ms >= 阈值` 时**额外**立即写一行 |
| `mark(name, meta?)` | 一个事件点 | 进环形缓冲 |
| `count(name, n = 1)` | 计数器 | 只累加，10s 窗口聚合一次（折叠成 `kind:'count'` 记录 + 一行 `perf.window`） |
| `gauge(name, value)` | 瞬时值（如事件循环延迟、`bufferedAmount` 峰值） | 只保留最新值；10s 窗口聚合一次 |
| `report(name, meta?)` | 事件点 + **立即写一行** | 进环形缓冲并立即输出（断开汇总用它：环形满了也必须看见） |
| `snapshot()` | 读环形缓冲 | 返回记录数组（容量 **500**，只存对象，不存字符串） |

- 环形缓冲只存对象，`JSON.stringify` 只发生在真正写出/读出的时刻。
- 单行格式固定：`{t, kind, name, ms?, meta?, v?}`，`t` 是 `Date.now()`。
- `count`/`gauge` 的聚合线是一条 `kind:'mark'`、`name:'perf.window'` 的记录，
  `meta.counts` / `meta.gauges` 各是「名字 → 窗口总量 / 当前值」；**空闲窗口不输出**
  （没有 count/gauge 调用就不写），所以日志本身不会成为负载。
- 唯一的全局副作用：一个 10s 聚合 `setInterval`（带 `unref?.()`，不会拖住宿主退出）；
  客户端额外有需求指定的 `PerformanceObserver({entryTypes:['longtask']})`。
- 两个模块都不安装任何 `window.*` 全局、不挂事件监听、不写文件。

## 2. 开关

**宿主（服务端）**：环境变量，读一次（进程启动时生效）。

```bash
DSH_SIDEBAR_PERF=0 dsh web      # 整关闭：所有调用第一行 return，零分配
```

默认开启（只有字符串 `'0'` 关闭）。关闭后：不建环形缓冲、不建定时器、不建 Observer，
`span/count/gauge/...` 立即返回，调用点本身的 `perf.enabled` 判断也会跳过 meta 对象的构造。

**客户端（浏览器）**：三选一，模块加载时读一次，改完**刷新页面**才生效。

```js
// 方式一（持久，推荐）：浏览器控制台
localStorage.setItem('dsh-sidebar:perf', '0')   // 关闭
localStorage.removeItem('dsh-sidebar:perf')     // 恢复
// 方式二（本次页面内、插件包加载前）
globalThis.__DSH_SIDEBAR_PERF__ = 0
// 方式三：宿主环境变量（dev/SSR 或 process 可用的环境）
DSH_SIDEBAR_PERF=0
```

服务端与客户端是**两个独立开关**：只想静音客户端日志时，用方式一即可。

## 3. 日志格式与查看方法

### 3.1 即时行

```
[dsh-better-sidebar:perf] {"t":1765000000000,"kind":"span","name":"git.run","ms":37.42,"meta":{"argv":["rev-parse","--show-toplevel"],"ssh":false,"timeoutMs":30000,"ok":true,"bytes":23}}
[dsh-better-sidebar:perf:client] {"t":1765000000123,"kind":"mark","name":"feed.close","meta":{"closeCode":1006,"reason":"","wasClean":false,"aliveMs":61023,"sinceRecvMs":61020,"sinceSendMs":60012,"subs":6,"active":6,"subscribers":7,"channels":{"session":2,"git":1,"fs-jobs":1,"sidechat":2},"bufferedPeak":0,"failures":0,"retryPending":true}}
```

字段字典：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `t` | number | 记录时刻（`Date.now()`，epoch ms） |
| `kind` | `'span'|'mark'|'count'|'gauge'` | 记录类型 |
| `name` | string | 埋点名（见第 5 节表） |
| `ms` | number? | 仅 `span`：耗时毫秒（两位小数） |
| `v` | number? | 仅 `count`（窗口总量）/ `gauge`（当前值） |
| `meta` | object? | 结构化标签；**只放标签，绝不放文件内容** |

`meta` 常用键：`sessionId`、`channel`、`kind`（帧种类）、`subs`（订阅数）、`frames`、
`bytes`、`events`（事件条数）、`probes`、`cacheHit`、`fresh`、`timedOut`、`argv`（前 3 项）、
`ssh`、`watchers`、`paths`、`roots`、`rows`、`dirs`、`entries`、`aliveMs`、`closeCode`、
`sinceRecvMs`、`sinceSendMs`、`bufferedPeak`。

### 3.2 聚合窗口行（每 10s 最多一行）

```
[dsh-better-sidebar:perf] {"t":…,"kind":"mark","name":"perf.window","meta":{"counts":{"session.frame.ops":12,"feed.frame.session":12},"gauges":{"git.inflight":0,"loop.lag":3}}}
```

`loop.lag` = 这一 tick 比标称 10s 晚了多少毫秒（事件循环饱和信号），只出现在**有活动的**
窗口里。

### 3.3 调试路由（服务端环形缓冲）

```
GET /sidebar/perf        （同源 / loopback，fence 与其它 /sidebar 路由一致；只读）
```

```bash
curl -s http://127.0.0.1:3080/sidebar/perf | jq .
# → { "enabled": true, "thresholdMs": 50, "capacity": 500, "serverTime": …, "records": [ … ] }
```

返回内容只来自 `perf.snapshot()`：耗时、计数、瞬时值、channel/sessionId/路径类标签，
**不读任何文件、不返回文件内容、不接受参数、不产生写操作**。POST 返回 405，跨站返回 403。

### 3.4 客户端环形缓冲

客户端 `snapshot()` 是模块导出（`clientPerf.snapshot()`），但**没有**挂到 `window` 上
（本任务禁止除定时器/Observer 之外的全局副作用）。因此客户端现场数据以**控制台即时行**
为准：慢于 16ms 的 span、`feed.close` 断开汇总、每 10s 的 `perf.window`。需要长期留档时
在控制台打开 preserve log 或录制 Performance 面板。

## 4. 怎么读：先看什么

给后续 AI 审查的建议顺序（从「最像 P0」到「补充证据」）：

1. **客户端 `feed.close`（P0）** —— 一次断开一行。先看 `aliveMs`、`sinceRecvMs`、
   `sinceSendMs`、`subs`、`channels`：
   - `sinceRecvMs ≈ aliveMs` 或 `-1`（从未收到帧）→ 连接开出来就没数据，或长时间空闲后被
     断开：**空闲回收**方向的证据。
   - `sinceRecvMs` 很小（几十 ms～几秒）→ 断前还在持续收帧：**负载沉默**方向的证据
     （服务端/代理在数据流中把连接断掉，或客户端主线程被卡住后一并断开）。
   - `channels` 多、`subs` 大 → 重连时重放成本高（对照 `feed.replay`）。
2. **服务端 `ws.feed.close`** —— 与客户端同一时刻的摘要对照：`aliveMs`、`subs`、`opens`、
   `openMs`、`reason`、`code`。两端 `aliveMs` 接近 → 连接真的活到那一刻；只有客户端有
   close、服务端没有 → 传输层/代理一侧的问题。
3. **`ws.feed.open` / `feed.replay`** —— 重连风暴的成本：`opens` 累计、`openMs` 累计、
   `feed.replay` 的 `entries/subscribers` 与耗时。缓慢的 open 会让重放变成一串串行成本。
4. **`session.resolveCwd` / `session.cwd` / `worktree.*` / `git.run`** —— tool/call 突发时
   每个会话的 `fresh` 扫描链：`worktree.root.cacheHit=true` 说明命中了 3s TTL；`fresh` 的
   请求必然 `cacheHit=false`，接着看 `worktree.scan.probes`、`worktree.gitTop.ms`、
   `git.run.ms`。`git.inflight` gauge 长期 >1 说明 git 在排队。
5. **`session.resolvePhase` / `session.phase`** —— `events` 是这次全量
   `snapshotEvents()` 的条数，`ms` 与 `events` 一起涨就是「日志越长 phase 越慢」。
6. **`session.fanout` / `session.history.frame`** —— 订阅数 × 会话数的乘积，以及 history
   帧是否越过 64 KiB（`session.history.frame` 是即时行，出现即说明单帧已经很大）。
7. **`git.notice` / `fs.list` / `search.*` / `sidechat.census`** —— 后台扫描类成本。
8. **客户端 `feed.dispatch` / `session.dispatch` / `git.dispatch` / `fsJobs.dispatch` /
   `store.notify` / `*render` / `dock.measure` / `longtask` / `loop.lag`** —— 主线程是否
   被自己的 fan-out/渲染吃满。

### 4.1 「空闲回收 vs 负载沉默」判定表

| 现象 | 空闲回收 | 负载沉默 |
| --- | --- | --- |
| 客户端 `feed.close.sinceRecvMs` | ≈ `aliveMs`，或 `-1`（未收过帧） | 很小（断前仍在收帧） |
| 客户端 `feed.close.sinceSendMs` | 可能很早（重放后就再没发过） | 也可能很小（还在发 sub/watch） |
| 客户端 `feed.close.bufferedPeak` | 0（无积压） | 可能 >0（发送侧积压） |
| 服务端 `ws.feed.close.aliveMs` 与客户端接近 | 是 | 是 |
| `ws.feed.subs` / `subscribers` | 小 | 大（多会话、多 channel） |
| `loop.lag` | 低 | 高（主线程/事件循环饱和） |
| `git.run` / `session.resolveCwd` / `session.fanout` 的 `ms` 尾部 | 正常 | 长尾/成串 |
| `perf.window` 计数 | 窗口计数接近 0（无帧） | `feed.frame.*`、`session.frame.*` 持续 |

补充判据：**服务端在连接存活期间是否持续 fan-out**。如果客户端 `feed.close` 的
`sinceRecvMs` 很大、同时服务端 `session.fanout` 在对应时间段仍在产生 span，而
`git.run`/`worktree.scan` 并不慢 —— 说明「有事件但帧没到客户端」，重点转查
`session-push.ts` 的订阅键/args 与 fan-out 路由，而不是网络。

## 5. 埋点 → 怀疑点对照表

行号以本文件提交时的源码为准（`grep -n "perf\.\|clientPerf\." <file>` 可复核）。

### 服务端

| 埋点名 | 文件:行 | 记录内容 | 对应怀疑点 |
| --- | --- | --- | --- |
| `ws.feed.open` | `src/ws-feed.ts:394` | span：`channel`、`hasSessionId` | 每连接逐条 `handler.open` 成本；重连一次性重放 N 条订阅 |
| `ws.feed.open.count` | `src/ws-feed.ts:395` | count | open 调用总量（配合 `openMs` 看均值/累计） |
| `ws.feed.close` | `src/ws-feed.ts:414` | report：`aliveMs`、`subs`、`opens`、`openMs`、`reason`、`code` | 连接存活/断开原因；P0 两端对照 |
| `ws.feed.message.error` | `src/ws-feed.ts:433` | report：错误消息 | message handler 的异常（本次同步加的 try/catch） |
| `ws.feed.inbound` / `ws.feed.message` | `src/ws-feed.ts:441-442` | count / span(`subs`,`bytes`) | 控制帧处理成本 |
| `ws.feed.subs` | `src/ws-feed.ts:446` | gauge：当前连接订阅数 | 每连接订阅数膨胀 |
| `session.resolveCwd` | `src/index.ts:2706` | span：`sessionId`、`fresh:true`、`cacheHit:false` | 每次 tool/call 突发、每个会话一次 `fresh` 解析 |
| `session.resolvePhase` | `src/index.ts:2693` | span：`sessionId`、`blank` | 相位解析往返 |
| `session.phase` | `src/index.ts:915` | span：`sessionId`、`events`、`blank` | `snapshotEvents()` 全量扫描；`events` 与 `ms` 同涨即此疑点 |
| `session.cwd` | `src/index.ts:929` | span：`sessionId`、`fresh`、`cacheHit`、`remote` | 同上（HTTP 路径） |
| `fs.trees` | `src/index.ts:998` | span：`dirs`、`entries`、`failed` | 批量列树（目录数 × 条目数） |
| `http.perf.read` | `src/index.ts:2511` | count | 调试路由被读取次数 |
| `git.run` | `src/git.ts:568`（成功）/`:575`（失败） | span：`argv` 前 3、`ssh`、`timeoutMs`、`ok`、`timedOut`、`bytes` | 所有 git spawn 的耗时与超时 |
| `git.inflight` | `src/git.ts:555/567/573` | gauge：并发 git 数 | 并发排队（`rev-parse` 无缓存） |
| `session.fanout` | `src/session-push.ts:298/310` | span：`event`、`subs`、`notified` | 事件 fanout 按订阅数遍历 |
| `session.history.fanout` / `session.historySeed.fanout` | `src/session-push.ts:347/360` | span：`records`/`subs`、`seeding` | history 广播成本 |
| `session.history.batches` / `session.history.batch.records` | `src/session-push.ts:345-346` | count | 每个 batch 的记录条数（与订阅数无关，广播前口径） |
| `session.history.frame` | `src/session-push.ts:502` | report：`records`、`bytes`（>64 KiB 才记） | **history 帧无体积上限**（单帧数百 KB） |
| `session.history.frames` / `session.history.bytes` / `session.history.records` | `src/session-push.ts:504-506` | count | 小 history 帧的帧数 / 字节 / 记录条数（按 socket 计，10s 窗口） |
| `session.frame.<kind>` | `src/session-push.ts:662` | count（按帧种类） | 各帧类型的发送速率 |
| `git.notice` | `src/git-push.ts:375` | span：`worktree`、`watchers`、`frames`、`paths`、`pathsDropped` | git 通知 fanout 与路径列表溢出 |
| `worktree.gitTop` | `src/active-worktree.ts:89/93/96` | span：`ok`/`notDir`/`failed` | `git rev-parse --show-toplevel` 单次成本 |
| `worktree.scan` | `src/active-worktree.ts:260` | span：`events`、`probes`、`found` | 事件回扫 + probe 次数 |
| `worktree.root` | `src/active-worktree.ts:298` | span：`sessionId`、`fresh`、`cacheHit`、`events` | 3s TTL 缓存命中率；`fresh` 必然 miss |
| `fs.list` | `src/fs-tree.ts:171` | span：`dirs:1`、`entries`、`truncated`、`cacheHit` | 目录读取/缓存命中 |
| `search.engine` | `src/search-engines.ts:557` | span：`engine`、`dirs:1`、`matches`、`truncated` | 名字搜索扫描 |
| `search.engineArgv` | `src/search-engines.ts:601` | span：`engine`、`lines`、`truncated` | 内容搜索 rg 扫描 |
| `sidechat.census` | `src/sidechat-push.ts:431` | span：`roots`、`rows`、`degraded`、`pushed` | sidechat threads 全量枚举 |

### 客户端

| 埋点名 | 文件:行 | 记录内容 | 对应怀疑点 |
| --- | --- | --- | --- |
| `feed.close` | `src/client/feed-hub.ts:414` | report：`closeCode`、`reason`、`wasClean`、`aliveMs`、`sinceRecvMs`、`sinceSendMs`、`subs`、`active`、`subscribers`、`channels`、`bufferedPeak`、`failures` | **P0**：空闲回收 vs 负载沉默 |
| `feed.replay` | `src/client/feed-hub.ts:337` | span：`entries`、`subscribers`、`channels`、`recovered` | onopen 重放全部订阅 |
| `feed.firstFrame` | `src/client/feed-hub.ts:396` | span：open→首帧延迟 | 重连后首帧慢（服务端重放/序列化成本） |
| `feed.dispatch` | `src/client/feed-hub.ts:384` | span：`channel`、`bytes` | 每帧解析+分发耗时 |
| `feed.frame.<channel>` / `feed.bytes.<channel>` | `src/client/feed-hub.ts:389-390` | count（10s 窗口） | 每 channel 帧数/字节数 |
| `feed.buffered` | `src/client/feed-hub.ts:264` | gauge：`bufferedAmount` 运行峰值 | 发送侧积压（客户端也是慢端） |
| `feed.sent` | `src/client/feed-hub.ts:265` | count | 控制帧发送量 |
| `session.dispatch` / `session.frame.dropped` | `src/client/session-push.ts:166/160` | span(`kind`) / count | session 帧到达→分发耗时 |
| `git.dispatch` / `git.frame.invalid` | `src/client/git-push.ts:116/105` | span(`paths`) / count | git 失效帧分发 |
| `fsJobs.dispatch` / `fsJobs.frame.invalid` | `src/client/fs-jobs-push.ts:129/104` | span(`kind`) / count | fs-jobs 帧分发 |
| `store.notify` / `store.listeners` | `src/client/state.ts:1263-1264` | count / gauge | store 通知次数与订阅者数 |
| `fileTree.render` | `src/client/FileTree.tsx:841` | span：渲染→提交 | 文件树渲染成本 |
| `gitLens.render` | `src/client/changes/GitLens.tsx:453` | span：渲染→提交 | changes 页渲染成本 |
| `dock.measure` / `dock.measure.calls` | `src/client/sidebar/dock-fallback.tsx:134-135` | span(`fallback`) / count | `measure()` 的命中测试成本（500ms 周期不变） |
| `longtask` / `longtask.count` | `src/client/perf-probe.ts`（`observeLongTasks`，由 `src/client/index.tsx:78` 装配） | span(>50ms) / count | 主线程长任务 |
| `client.apply` | `src/client/index.tsx:79` | mark | 客户端插件装载时刻（与日志时间线对齐） |
| `perf.window` / `loop.lag` | 两个 probe 的 10s 定时器 | mark（counts/gauges 聚合）/ gauge | 事件循环延迟、窗口速率 |

## 6. 口径说明（为什么这样量）

- **渲染耗时**：`FileTree` / `GitLens` 采用「组件函数入口 → 提交阶段 `useEffect`」的跨度，
  而不是只包函数体。原因：树/列表的成本主要在子节点的 render 与 React commit 阶段，
  只包函数体会系统性低报。代价是这个数字包含 commit（比纯 render 大），口径已在埋点名
  `*.render` 的注释里写明；同一埋点横向比较（改前/改后、会话多/少）仍然有效。
- **history 字节**：只有 `history` 帧做 `JSON.stringify` 取长度（其它帧是常量形状，
  永远远小于 64 KiB，做序列化只增加开销）。`>64 KiB` 走 `report`（即时行），否则进
  `session.history.bytes` 计数。
- **cacheHit**：`session.resolveCwd` 的 `fresh:true` 由构造保证跳过 3s TTL，所以那里的
  `cacheHit:false` 是**推导值**；真实命中信息在 `worktree.root` 的 `cacheHit`。
- **客户端帧数/字节**：统一由 `feed-hub` 按 channel 计数（`feed.frame.*` / `feed.bytes.*`），
  三个 push 模块只记「分发耗时」，避免同一帧被计两次。
- **无 `meta` 时的分配**：所有热点调用点都先判 `perf.enabled` 再构造 `meta` 字面量；
  关闭时连计时用的 `performance.now()` 也不调用（个别入口例外，如 `git.run` 只读一次
  布尔值）。

## 7. 开销评估

**关闭（`DSH_SIDEBAR_PERF=0`，或客户端 storage/global 置 0）**

- 每次调用第一行 `return`：无对象分配、无字符串拼接、无定时器、无 Observer；
- 调用点的 `meta` 字面量与 `performance.now()` 都被 `enabled` 判断跳过；
- 环形缓冲不分配（`new Array` 只在 enabled 分支）。

**开启（默认）**

- `span`/`mark`：一次对象分配 + 环形写入（容量 500，O(1) 覆盖），慢的才多一次
  `JSON.stringify` + `console.warn`；
- `count`/`gauge`：一次 Map 写入；每 10s 最多一条聚合线 + O(k) 条环形记录（k = 名字数）；
- `history` 帧：每次发送多一次 `JSON.stringify`（仅该帧种类，已知是全链路唯一无上限的帧）；
- git：每命令两个 gauge 写 + 一次 span；渲染：每提交一次 `performance.now()` 差值与一次
  span；
- 两个定时器都对进程/页面生命周期无影响（`unref?.()`）。

## 8. 未覆盖项与原因

1. **客户端环形缓冲没有调试入口**：不挂 `window.__dshSidebarPerf`、不加 `/sidebar/perf`
   的客户端上报。原因：任务是只读埋点，且明确禁止除定时器/Observer 之外的全局副作用；
   新增一个上报通道等于新增一条协议，超出范围。客户端现场看控制台即时行。
2. **`/sidebar/perf` 只返回宿主缓冲**：客户端数据无法被它读到（同上）。
3. **没有逐文件/逐帧日志**：按要求只包最外层入口（目录、扫描、fanout），单个文件与
   单帧内部不做记录；需要时靠 span 的 `entries`/`bytes`/`matches` 判断规模。
4. **`runGitLocal` / `runGitRemote` 不再单独计时**：两者是 `runGit` 的私有分支，统一入口
   `git.run` 已覆盖全部调用，并用 `ssh` 元数据区分（再包一层只增加重复记录）。
5. **`resolvePhase` 的「事件条数」记录在 `session.phase` 上**：分辨率闭包拿到的是路由
   返回的 `{blank}`，不重复调用 `snapshotEvents()`（那会额外加一次全量扫描）。因此事件
   条数与 `session.phase` 的耗时在同一条 span 里，`session.resolvePhase` 记录往返总耗时。
6. **`feed-hub` 的「每连接订阅数」在摘要里是断开那一刻的值**，不是历史峰值；峰值型数据
   用 `feed.replay.entries` 与 `ws.feed.subs` 观察。
7. **不统计 WebSocket 传输层字节**（`ws` 的 `bufferedAmount` 是客户端发送侧，服务端发送
   队列大小未暴露）；服务端只能看自身的 fanout 与帧构造成本。

## 9. 测试状态与已知历史失败

新增一个 `GET /sidebar/perf` 路由后，两处**穷举路由清单**的断言必须同步：已在
`tests/boot-context.spec.ts` 的 `EXPECTED_ROUTES` 与 `tests/smoke.spec.ts` 的 expected
list 里各补一行 `/sidebar/perf`（只加这一项，未放宽任何断言）。新增
`tests/perf-probe.spec.ts` 钉住探针自身契约（关闭即空操作、环形缓冲上限、慢 span 即时行、
10s 窗口聚合一行、客户端无 `PerformanceObserver` 时静默降级）。

`tests/feed-release.spec.ts` 有 3 个用例在本次改动**之前**就已失败：提交 `7309e23`
把跨工作区「立即释放」分支用 `WORKSPACE_RELEASE_DISABLED = true` 临时关闭，但 spec 仍按
开启态断言。本次未触碰 `src/client/feed-release.ts`（`git diff` 不包含该文件），也未修改
该 spec。另有若干与环境/时序相关的历史用例（`changes-ops`、`editor-git-gutter`、
`editor-turn-refresh`、`file-tree-git-status`、`ui-kit`）在未改动的 `HEAD` 上以同一数量
失败，与本改动无关。

相关 spec（`ws-feed`、`session-push`、`session-push-client`、`feed-hub`、`dock-fallback`、
`active-worktree`、`git-push-hub`、`fs-tree`、`search-engines`、`sidechat-push`、`state`、
`boot-context`、`smoke`）全部通过。
