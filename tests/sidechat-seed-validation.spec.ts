/**
 * Seed-validator integration test: the seed built by {@link buildSidechatInheritance}
 * must be accepted by the REAL dsh-session validator.
 *
 * Regression: the seed copy originally stripped the event envelope's
 * `surfaceOp` marker, and the real validator rejects surface-eligible events
 * (user/message, assistant/message, tool/result) without it — the live host
 * surfaced it as "invalid seed event at index N: ... requires a surfaceOp
 * marker" during real thread creation. This test runs the ACTUAL validator,
 * not a mock, so the class of bug cannot silently return.
 *
 * DSH 0.3.0-rc.1 migration: the root export turned `Session` into a type-only
 * export and moved the real construction-time validation to the standalone
 * `checkSessionLog` (the entry the session store drives), so the 0.2.x
 * `Session.create(id, seed)` value call is gone from this package. The
 * {@link constructedSession} facade below reproduces the construction
 * semantics these cases pin — a seeded fork header, the validator, and the
 * SAME `needsInheritedSeedMarker` rule 0.2.x construction applied to append
 * the child's own end-seed tag — over the 0.3 primitives, keeping every
 * assertion on the REAL validator's behaviour.
 */
import { describe, expect, it } from 'vitest'
import { buildSessionHeader, checkSessionLog, needsInheritedSeedMarker, SESSION_FORMAT_VERSION, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { snapshotSubagentDescriptor } from '@deepseek-ai/dsh-subagent'
import type { SidebarSessionEvent } from '../src/context-types.ts'
import { buildSidechatInheritance } from '../src/sidechat-core.ts'

/** One live-style event with the surface marker message events carry, and
 *  the REAL message shapes the validator demands (id/role/source/content;
 *  a tool/result carries the first-class role-'tool' message 0.1.7 writes —
 *  v4 refuses the retired role-'user' + `tool-result` wrapper). */
function ev(type: string, seq: number, data: Record<string, unknown>): SidebarSessionEvent {
  const event: SidebarSessionEvent = { type, seq, time: seq * 1000, data }
  if (type === 'user/message' || type === 'assistant/message' || type === 'tool/result') {
    return { ...event, surfaceOp: 'append' } as SidebarSessionEvent
  }
  return event
}

function userMessage(text: string): Record<string, unknown> {
  return { id: `m-${text}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

function assistantMessage(text: string): Record<string, unknown> {
  return {
    id: `m-${text}`,
    role: 'assistant',
    content: [{ type: 'text', text }],
    source: { kind: 'model', provider: 'test', model: 'model-x' },
  }
}

/** The 0.1.7 tool/result message: first-class tool role, result blocks and
 *  `isError` at the message's own top level (dsh-llm's createToolResultMessage). */
function toolResultMessage(callId: string, text: string, isError = false): Record<string, unknown> {
  return {
    id: `m-${callId}`,
    role: 'tool',
    source: { kind: 'tool', callId },
    toolCallId: callId,
    content: [{ type: 'text', text }],
    isError,
  }
}

/** The retired 0.1.6 shape: a role-'user' message wrapping the result in one
 *  `tool-result` content block. Historical logs still carry it, but the v4
 *  seed validator refuses it — the plugin's own readers must still read it. */
function legacyToolResultMessage(callId: string, text: string, isError = false): Record<string, unknown> {
  return {
    id: `m-${callId}`,
    role: 'user',
    source: { kind: 'tool', callId },
    content: [{ type: 'tool-result', toolCallId: callId, isError, content: [{ type: 'text', text }] }],
  }
}

/** One pending inbox message (the shape `agent/inbox/spliced.inserted` carries). */
const pendingMessage = (id: string, kind: string, text: string) => ({
  id,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind },
})

/** The two log slices the facade exposes (the Session faces these cases read). */
interface ConstructedSession {
  /** The accepted log, construction marker included. */
  snapshotEvents(): readonly SidebarSessionEvent[]
  /** The log after the fork-inherited cut (0.2.x `ownEvents()` semantics). */
  ownEvents(): readonly SidebarSessionEvent[]
}

/**
 * The REAL validator driven the way session construction drives it — the
 * 0.3.0-rc.1 stand-in for 0.2.x's `Session.create(id, seed)`:
 *
 * - `marked` (the production shape, default): the routes pass a seeded header
 *   plus `inheritedEventCount = seed.length`, the whole plugin seed becomes
 *   the inherited prefix, and the SAME `needsInheritedSeedMarker` rule
 *   0.2.x construction applied appends the child's own
 *   `session/end-seed { inherited: true }` tag at the cut.
 * - `unmarked` (the root-cause shape the fork-marker cases contrast against):
 *   an unseeded header with no cut — the 0.3 validator refuses the literal
 *   0.2.x combination (a seeded header with a zero cut:
 *   "seeded session constructor seed must equal its inherited prefix or mark
 *   its inherited cut"), and the construction-time marker append is a
 *   `isSeeded`-gated rule, so the unmarked fold here sees exactly the seed
 *   events — one marker fewer than the 0.2.x class produced, which is a
 *   construction detail these cases never pinned (they pin the inbox fold).
 */
function constructedSession(
  id: string,
  seed: readonly SidebarSessionEvent[],
  options: { unmarked?: boolean } = {},
): ConstructedSession {
  const header = options.unmarked === true
    ? buildSessionHeader(id as SessionId, {})
    : buildSessionHeader(id as SessionId, { isSeeded: true })
  const inheritedEventCount = options.unmarked === true
    ? SessionLogOffset(0)
    : SessionLogOffset(seed.length)
  // The REAL validator: this throws when an envelope field was stripped (the
  // reported regression), the turn balance is off, or the cut contradicts
  // the header — the exact failure class a live thread creation reports.
  // `as unknown as`: the 0.3 validator returns the TYPED event union (data
  // carries no string index signature), while the plugin's
  // SidebarSessionEvent keeps the loose Record face — the payload identity is
  // unchanged, only the typing looseness differs.
  const result = checkSessionLog(id as SessionId, header, seed as never, inheritedEventCount, 'snapshot')
  const events = [...result.events] as unknown as SidebarSessionEvent[]
  // Construction's marker rule (identical function the 0.2.x class applied;
  // exported standalone since 0.2.2-rc.2 and still present on 0.3.0-rc.1).
  if (needsInheritedSeedMarker(result.header, events as never, result.inheritedEventCount)) {
    events.push({
      type: 'session/end-seed',
      seq: events.length,
      time: Date.now(),
      data: { inherited: true },
    } as SidebarSessionEvent)
  }
  return {
    snapshotEvents: () => [...events],
    ownEvents: () => events.slice(Number(result.inheritedEventCount)),
  }
}

/** Real loop order: inbox insert → turn/start → claim deletion → step/start
 *  → user/message. One completed, fully claimed turn (seq 0-7). */
const completedTurnLog = (): SidebarSessionEvent[] => [
  ev('agent/inbox/spliced', 0, { target: 'next-turn', start: 0, inserted: [pendingMessage('m-q', 'user', 'q')] }),
  ev('turn/start', 1, { turn: 1 }),
  ev('agent/inbox/spliced', 2, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
  ev('step/start', 3, { turn: 1, step: 1 }),
  ev('user/message', 4, pendingMessage('m-q', 'user', 'q')),
  ev('assistant/message', 5, { turn: 1, step: 1, message: assistantMessage('a'), stream: [] }),
  ev('step/end', 6, { turn: 1, step: 1 }),
  ev('turn/end', 7, { turn: 1, reason: { kind: 'completed' } }),
]

/** Mid-turn with an UNCLAIMED tool-result context in next-step (seq 15). */
const midTurnLog = (): SidebarSessionEvent[] => [
  ...completedTurnLog(),
  ev('agent/inbox/spliced', 8, { target: 'next-turn', start: 0, inserted: [pendingMessage('m-q2', 'user', 'q2')] }),
  ev('turn/start', 9, { turn: 2 }),
  ev('agent/inbox/spliced', 10, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
  ev('step/start', 11, { turn: 2, step: 1 }),
  ev('user/message', 12, pendingMessage('m-q2', 'user', 'q2')),
  ev('tool/call', 13, { turn: 2, step: 1, callId: 'c1', name: 'bash', arguments: '{}' }),
  ev('tool/result', 14, { turn: 2, step: 1, message: toolResultMessage('c1', 'ok') }),
  ev('agent/inbox/spliced', 15, {
    target: 'next-step',
    start: 0,
    inserted: [pendingMessage('m-ctx', 'tool', 'tool bash finished: exit 0 ... now continue the plan')],
  }),
]

/** A parent log with a completed turn, a pending question, and an open
 *  in-progress turn (the exact shape a mid-stream thread creation sees).
 *  DSH 0.1.5 logs nothing for the in-flight step: its deltas are
 *  process-local `agent/assistant-stream` frames, not session events. */
function parentLog(): SidebarSessionEvent[] {
  return [
    ev('user/message', 0, userMessage('first question')),
    ev('turn/start', 1, { turn: 1 }),
    ev('step/start', 2, { turn: 1, step: 1 }),
    ev('assistant/message', 3, { turn: 1, step: 1, message: assistantMessage('first answer'), stream: [] }),
    ev('step/end', 4, { turn: 1, step: 1 }),
    ev('turn/end', 5, { turn: 1, reason: { kind: 'completed' } }),
    ev('user/message', 6, userMessage('pending question')),
    ev('turn/start', 7, { turn: 2 }),
    ev('step/start', 8, { turn: 2, step: 1 }),
  ]
}

describe('sidechat seed against the real dsh-session validator', () => {
  it('accepts a seed with a completed turn + pending user message + synthetically closed open turn', () => {
    const { seed, snapshot } = buildSidechatInheritance(parentLog())
    expect(snapshot).toBeNull()
    const child = constructedSession('session-validator-test', seed)
    const types = child.snapshotEvents().map(event => event.type)
    expect(types).toEqual([
      'user/message', 'turn/start', 'step/start', 'assistant/message', 'step/end', 'turn/end',
      'user/message', 'turn/start', 'step/start', 'step/end', 'turn/end',
      'session/end-seed',
    ])
    // The synthetic close is honest: the frozen turn ends interrupted.
    const turnEnd = child.snapshotEvents().findLast(event => event.type === 'turn/end')
    expect(turnEnd?.data).toEqual({ turn: 2, reason: { kind: 'interrupted' } })
  })

  it('accepts a dangling-tool-call fallback seed (cut before the open turn)', () => {
    const log = [
      ...parentLog().slice(0, 7),
      ev('turn/start', 7, { turn: 2 }),
      ev('step/start', 8, { turn: 2, step: 1 }),
      ev('tool/call', 9, { turn: 2, step: 1, callId: 'c1', name: 'bash', arguments: '{"cmd":"sleep"}' }),
    ]
    const { seed, snapshot } = buildSidechatInheritance(log)
    expect(snapshot).not.toBeNull()
    const child = constructedSession('session-validator-fallback', seed)
    expect(child.snapshotEvents().map(event => event.type).at(-1)).toBe('session/end-seed')
  })

  it('refuses the retired 0.1.6 tool-result wrapper (why every fixture uses the tool-role message)', () => {
    const legacy = [
      ev('user/message', 0, userMessage('q')),
      ev('turn/start', 1, { turn: 1 }),
      ev('step/start', 2, { turn: 1, step: 1 }),
      ev('tool/call', 3, { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' }),
      ev('tool/result', 4, { turn: 1, step: 1, message: legacyToolResultMessage('c1', 'ok') }),
      ev('turn/end', 5, { turn: 1, reason: { kind: 'completed' } }),
    ]
    // Session format v4 made tool results first-class role-'tool' messages;
    // a seed still carrying the wrapper cannot be adopted at all.
    expect(() => constructedSession('session-validator-legacy', legacy))
      .toThrow(/message must have role "tool"/)
  })

  it('still READS a legacy 0.1.6-shaped tool result when building the snapshot (compat)', () => {
    // Historical logs keep the wrapper shape forever, so the plugin's own
    // readers must keep reading it even though the validator refuses it.
    const log = [
      ev('user/message', 0, userMessage('q')),
      ev('turn/start', 1, { turn: 1 }),
      ev('step/start', 2, { turn: 1, step: 1 }),
      ev('tool/call', 3, { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }),
      ev('tool/result', 4, { turn: 1, step: 1, message: legacyToolResultMessage('c1', 'legacy ok') }),
      // A second call with no result yet: the open turn cannot be closed
      // honestly, so the inheritance falls back to the snapshot — where the
      // legacy-shaped result above must still surface.
      ev('tool/call', 5, { turn: 1, step: 1, callId: 'c2', name: 'bash', arguments: '{"cmd":"sleep"}' }),
    ]
    const { snapshot } = buildSidechatInheritance(log)
    expect(snapshot).not.toBeNull()
    expect(snapshot).toContain('Result: legacy ok')
  })

  it('accepts the durable subagent descriptor the routes append to the seed', () => {
    // Regression guard for the catalog-corrupt fix: a cold thread WITHOUT a
    // descriptor renders as a 'corrupt' diagnostic in the host subagents.list.
    // The descriptor is a log-only event appended INSIDE the seed (before the
    // end-seed marker); the real validator must accept the combined seed.
    // DSH 0.3.0-rc.1: `ContinuableSubagentDescriptorInput` narrowed to
    // mode/provider/label — the composition fields this case never read are
    // simply gone from the input type.
    const { seed } = buildSidechatInheritance(parentLog())
    const descriptor = snapshotSubagentDescriptor({
      mode: 'continuable',
      provider: 'sidechat',
      label: 'Side: test',
    })
    const withDescriptor = [
      ...seed,
      { type: 'subagent/descriptor', seq: seed.length, time: Date.now(), data: descriptor },
    ]
    const child = constructedSession('session-validator-descriptor', withDescriptor as unknown as readonly SidebarSessionEvent[])
    const types = child.snapshotEvents().map(event => event.type)
    expect(types.at(-2)).toBe('subagent/descriptor')
    expect(types.at(-1)).toBe('session/end-seed')
  })
})

describe('sidechat seed fork markers vs the reconstructed inbox', () => {
  /**
   * Regression: the thread-create call originally passed `seed` WITHOUT the
   * fork-marker pair (`meta.isSeeded: true` + `inheritedEventCount`). A seed
   * without them is REPLAY history, not an inherited prefix, so the child's
   * ownEvents() includes the whole seed and its inbox fold replays the
   * parent's `agent/inbox/spliced` events — inheriting whatever input sat
   * UNCLAIMED in the parent at the click moment (a queued follow-up, or a
   * tool-result context spliced into next-step between step boundaries of a
   * long-running turn). The first side prompt then claimed and SENT that stale
   * message before the boundary + question.
   *
   * The fold below is the standard inbox projection's rule
   * (`inboxProjectionDefinition` in `@deepseek-ai/dsh-agent-loop`,
   * which 0.1.5 does not re-export from the package root): pending input is
   * reconstructed from the session's OWN splice events, so the
   * `inheritedEventCount` the marker pair supplies is exactly what keeps the
   * inherited prefix out of it.
   */
  /** The loose pending-list shape the fold needs (a local mirror of the
   *  inbox projection's observable state — the 0.3 `InboxState` type carries
   *  typed lists, and this fold deliberately stays payload-agnostic). */
  type InboxFoldState = { 'next-turn': unknown[]; 'next-step': unknown[] }
  const inboxOver = (session: ConstructedSession): { nextTurn: number; nextStep: number } => {
    let state: InboxFoldState = { 'next-turn': [], 'next-step': [] }
    for (const event of session.ownEvents()) {
      if (event.type !== 'agent/inbox/spliced') continue
      const splice = event.data as unknown as {
        target: 'next-turn' | 'next-step'
        start: number
        removedCount?: number
        inserted: unknown[]
      }
      const list = state[splice.target]
      state = {
        ...state,
        [splice.target]: list.toSpliced(splice.start, splice.removedCount ?? 0, ...splice.inserted),
      }
    }
    return { nextTurn: state['next-turn'].length, nextStep: state['next-step'].length }
  }

  it('inherits the parent\'s UNCLAIMED next-step tool context without the fork markers (root cause)', () => {
    // Parent mid-turn (user queue empty): the bash tool returned and spliced
    // its follow-up context into next-step; the next step boundary has not
    // claimed it yet. The reported long-context scenario.
    const { seed } = buildSidechatInheritance(midTurnLog())
    // OLD call shape (seed only): the whole seed counts as own events and the
    // phantom context is inherited as pending input.
    const unmarked = constructedSession('session-inbox-unmarked', seed, { unmarked: true })
    expect(unmarked.ownEvents().length).toBe(seed.length)
    expect(inboxOver(unmarked)).toEqual({ nextTurn: 0, nextStep: 1 })
  })

  it('inherits the parent\'s QUEUED follow-up (next-turn) without the fork markers', () => {
    const queued = pendingMessage('m-queued', 'user', 'queued second message')
    const log: SidebarSessionEvent[] = [
      ...completedTurnLog(),
      ev('agent/inbox/spliced', 8, { target: 'next-turn', start: 0, inserted: [queued] }),
    ]
    const { seed } = buildSidechatInheritance(log)
    const unmarked = constructedSession('session-inbox-unmarked-turn', seed, { unmarked: true })
    expect(inboxOver(unmarked)).toEqual({ nextTurn: 1, nextStep: 0 })
  })

  it('the fork-marker pair (isSeeded + inheritedEventCount) empties the ownEvents()-based fold', () => {
    // Same mid-turn log as the root-cause case, plus the descriptor the
    // routes append — exactly what sidechat.start passes to agents.create.
    // NOTE: this pins the marker pair's ownEvents() cut only — necessary but
    // NOT sufficient for the RUNTIME inbox, which folds the full log (see the
    // removed projection-registry section below for why that half now lives
    // with the host). The route's post-create clear() fence stays either way.
    const { seed } = buildSidechatInheritance(midTurnLog())
    const withDescriptor = [
      ...seed,
      {
        type: 'subagent/descriptor',
        seq: seed.length,
        time: Date.now(),
        data: snapshotSubagentDescriptor({ mode: 'continuable', provider: 'sidechat', label: 'Side: test' }),
      } as unknown as SidebarSessionEvent,
    ]
    const marked = constructedSession('session-inbox-marked', withDescriptor)
    // Only the end-seed marker is own; the transcript cut is unchanged.
    expect(marked.ownEvents().map(event => event.type)).toEqual(['session/end-seed'])
    expect(marked.snapshotEvents().map(event => event.type).at(-1)).toBe('session/end-seed')
    expect(inboxOver(marked)).toEqual({ nextTurn: 0, nextStep: 0 })
  })
})

/**
 * REMOVED with the DSH 0.3.0-rc.1 adaptation — "sidechat seed vs the REAL
 * projection registry (the runtime inbox path)".
 *
 * Why: that section drove the REAL `SessionProjectionRegistry` against a
 * 0.2.x runtime `Session` object to pin the rc.2 projection hole (the live
 * inbox folds `snapshotEvents()` — the FULL log, inherited prefix included —
 * so the route must clear() the inbox post-create). On 0.3 the projection
 * FOLD moved into the session store: the registry now registers definitions
 * onto `sessionData` and reads pre-computed states off the store's views
 * (`view.getState`), so driving the real registry requires the store package
 * (`@deepseek-ai/dsh-session-store` / `dsh-session-data`) — a devDependency
 * this adaptation deliberately does NOT add (the plugin has no code-level
 * need for it; the upstream-new-feature packages stay out per the
 * adaptation's dependency policy). The fold behaviour itself is the host
 * store's contract, tested on the host's own surface.
 *
 * What the plugin keeps regardless of host line: the route's post-create
 * inbox.clear() fence (harmless on a host that folds inherited events,
 * load-bearing on one that does) — the marker-pair case above still pins the
 * ownEvents()-based half of that contract.
 */
