/**
 * The task window's OPTIMISTIC state flips (claim / complete / reopen /
 * reassign): the badge and the owner line react the moment a button is
 * clicked — the board's projection otherwise lands the new state only after
 * the next push, and the whole round trip read as "nothing happened".
 *
 * Contracts pinned here:
 * - the flip paints SYNCHRONOUSLY with the click, before the wire answers;
 * - a rejected mutation (the common shape is the stale-revision conflict)
 *   snaps the painted state back and raises the conflict note;
 * - success ADOPTS the committed view the route hands back, so a fast
 *   follow-up action CASes against the ADOPTED revision — not the stale
 *   projected one, which would turn that click into a guaranteed conflict;
 * - when the projection delivers the committed revision, rendering returns
 *   to the board's data (no stale flip-back, no stuck override);
 * - delete keeps its request-ordered two-step behaviour (out of the flip
 *   scope by design).
 */
// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { TaskWindow } from '../src/client/TaskWindow.tsx'
import type { Context, SidebarTeamTaskView } from '../src/context-types.ts'

import { setupReactAct } from './test-utils.ts'
setupReactAct()

// vitest follows the OS locale; pin en-US so the copy assertions are English.
beforeAll(() => {
  Object.defineProperty(window.navigator, 'language', { value: 'en-US', configurable: true })
})

const { teamsTaskUpdate } = vi.hoisted(() => ({
  teamsTaskUpdate: vi.fn<(rootId: string, req: Record<string, unknown>) => Promise<unknown>>(),
}))

vi.mock('../src/client/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client/api.ts')>()
  return { ...actual, api: { ...actual.api, teamsTaskUpdate } }
})

/** One board row as the projection hands it over. */
function taskView(over: Partial<SidebarTeamTaskView>): SidebarTeamTaskView {
  return {
    id: 't1',
    revision: 1,
    subject: 'First',
    description: 'body',
    status: 'pending',
    blockedBy: [],
    writeScopes: [],
    ready: true,
    writeScopeWarnings: [],
    ...over,
  }
}

/** A mutation the test resolves by hand: the click's synchronous effects can
 *  be asserted while the request is still "on the wire". */
function deferred(): { promise: Promise<unknown>; resolve(value: unknown): void } {
  let resolve!: (value: unknown) => void
  const promise = new Promise<unknown>(res => { resolve = res })
  return { promise, resolve }
}

let container: HTMLDivElement
let root: Root

/** Render — or RE-render in place — the one window, as the caller's popover
 *  state does when the projection pushes an updated row. */
async function render(task: SidebarTeamTaskView): Promise<void> {
  await act(async () => {
    root.render(createElement(TaskWindow, {
      rootId: 'root-1',
      task,
      members: [{ id: 'm1', name: 'alice', role: 'teammate', phase: 'active', status: 'idle', diagnostics: [] }],
      ctx: {} as Context,
      onClose: () => {},
    }))
  })
}

/** One footer button by its copy (the window is body-portaled). */
function button(label: string): HTMLElement {
  const found = [...document.querySelectorAll<HTMLElement>('button')]
    .find(el => el.textContent?.trim() === label)
  if (found === undefined) throw new Error(`button not found: ${label}`)
  return found
}

/** How many elements carry EXACTLY this text (leaf labels and aggregated
 *  containers differ, so counting is collision-free). */
function countText(label: string): number {
  return [...document.querySelectorAll<HTMLElement>('button, span, div')]
    .filter(el => el.textContent?.trim() === label).length
}

function hasText(label: string): boolean {
  return countText(label) > 0
}

/** Flush the pending microtasks (the mocked route's resolution) through
 *  React's act boundary. */
async function settle(): Promise<void> {
  await act(async () => {})
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  document.body.innerHTML = ''
  teamsTaskUpdate.mockReset()
})

describe('TaskWindow optimistic flips', () => {
  it('flips the badge to In progress the moment Claim is clicked, before the wire answers', async () => {
    const call = deferred()
    teamsTaskUpdate.mockReturnValue(call.promise)
    await render(taskView({ status: 'pending', ready: true }))
    expect(hasText('Pending')).toBe(true)

    act(() => { button('Claim').click() })

    // Synchronous with the click — no awaiting the API here.
    expect(hasText('In progress')).toBe(true)
    expect(hasText('Pending')).toBe(false)
    expect(teamsTaskUpdate).toHaveBeenCalledWith('root-1', { taskId: 't1', expectedRevision: 1, action: 'claim' })

    // The route commits: the adopted view keeps the same badge.
    call.resolve({ ok: true, value: taskView({ status: 'in_progress', revision: 2 }) })
    await settle()
    expect(hasText('In progress')).toBe(true)
    expect(hasText('The task changed elsewhere; refreshed')).toBe(false)
  })

  it('snaps the badge back with the conflict note when the claim is rejected', async () => {
    const call = deferred()
    teamsTaskUpdate.mockReturnValue(call.promise)
    await render(taskView({ status: 'pending', ready: true }))
    act(() => { button('Claim').click() })
    expect(hasText('In progress')).toBe(true)

    call.resolve({ ok: false, code: 'team-conflict', message: 'TEAM_TASK_STALE_REVISION' })
    await settle()
    expect(hasText('Pending')).toBe(true)
    expect(hasText('In progress')).toBe(false)
    expect(hasText('The task changed elsewhere; refreshed')).toBe(true)
  })

  it('rolls a rejected reassign back to the projected owner', async () => {
    const call = deferred()
    teamsTaskUpdate.mockReturnValue(call.promise)
    // ownerName: undefined → the owner meta line reads Unclaimed; the pill
    // row always lists alice, so exactly ONE 'alice' element before the flip.
    await render(taskView({ status: 'in_progress', ownerName: undefined }))
    expect(countText('alice')).toBe(1)

    act(() => { button('alice').click() })
    // The owner line flipped instantly (pill + meta line now both say alice).
    expect(countText('alice')).toBe(2)
    expect(teamsTaskUpdate).toHaveBeenCalledWith('root-1', { taskId: 't1', expectedRevision: 1, action: 'reassign', owner: 'alice' })

    call.resolve({ ok: false, code: 'team-error', message: 'not a member' })
    await settle()
    expect(countText('alice')).toBe(1)
    expect(hasText('Operation failed: not a member')).toBe(true)
  })

  it('flips to Completed on Complete, and Reopen predicts back to Pending', async () => {
    const complete = deferred()
    teamsTaskUpdate.mockReturnValueOnce(complete.promise)
    await render(taskView({ status: 'in_progress' }))
    act(() => { button('Complete').click() })
    expect(hasText('Completed')).toBe(true)
    complete.resolve({ ok: true, value: taskView({ status: 'completed', revision: 2 }) })
    await settle()

    const reopen = deferred()
    teamsTaskUpdate.mockReturnValueOnce(reopen.promise)
    act(() => { button('Reopen').click() })
    expect(hasText('Pending')).toBe(true)
    expect(teamsTaskUpdate).toHaveBeenLastCalledWith('root-1', { taskId: 't1', expectedRevision: 2, action: 'reopen' })
    reopen.resolve({ ok: true, value: taskView({ status: 'pending', revision: 3 }) })
    await settle()
    expect(hasText('Pending')).toBe(true)
  })

  it('CASes a follow-up action against the ADOPTED revision, not the stale projection', async () => {
    // The claim commits revision 2 but the props STILL carry revision 1 (the
    // projection has not pushed yet) — the very next click must not CAS the
    // stale revision into a guaranteed conflict.
    const call = deferred()
    teamsTaskUpdate.mockReturnValueOnce(call.promise)
    await render(taskView({ status: 'pending', ready: true }))
    act(() => { button('Claim').click() })
    call.resolve({ ok: true, value: taskView({ status: 'in_progress', revision: 2 }) })
    await settle()
    // Props unchanged (still revision 1) — re-render the SAME stale row, as
    // a slow projection would.
    await render(taskView({ status: 'pending', ready: true }))

    const follow = deferred()
    teamsTaskUpdate.mockReturnValueOnce(follow.promise)
    act(() => { button('Complete').click() })
    expect(teamsTaskUpdate).toHaveBeenLastCalledWith('root-1', { taskId: 't1', expectedRevision: 2, action: 'complete' })
    follow.resolve({ ok: true, value: taskView({ status: 'completed', revision: 3 }) })
    await settle()
    expect(hasText('Completed')).toBe(true)
  })

  it('hands rendering back to the projection once it delivers the committed revision', async () => {
    const call = deferred()
    teamsTaskUpdate.mockReturnValueOnce(call.promise)
    await render(taskView({ status: 'pending', ready: true }))
    act(() => { button('Claim').click() })
    call.resolve({ ok: true, value: taskView({ status: 'in_progress', revision: 2, ownerName: 'alice' }) })
    await settle()

    // The projection pushes the committed row: the override retires and the
    // board's own data drives the badge (same visual state — no flip-back).
    await render(taskView({ status: 'in_progress', revision: 2, ownerName: 'alice' }))
    expect(hasText('In progress')).toBe(true)
    expect(countText('alice')).toBe(2)
  })

  it('keeps delete request-ordered: no flip, CAS at the visible revision', async () => {
    const call = deferred()
    teamsTaskUpdate.mockReturnValueOnce(call.promise)
    await render(taskView({ status: 'in_progress' }))
    act(() => { button('Delete').click() })
    act(() => { button('Confirm delete').click() })
    // Delete never flips a badge (the two-step arming is its feedback) —
    // the request went out with the projected revision.
    expect(hasText('In progress')).toBe(true)
    expect(teamsTaskUpdate).toHaveBeenCalledWith('root-1', { taskId: 't1', expectedRevision: 1, action: 'delete' })
    call.resolve({ ok: true, value: taskView({ status: 'deleted', revision: 2 }) })
    await settle()
  })
})
