/**
 * The ONE task window: view, edit and create all live here, and every task
 * surface (the board's rows, an agent node's task line, the node detail
 * popover) opens THIS component — pointer targets stay thin, the window owns
 * the behaviour.
 *
 * Shape: the plugin's shared {@link FloatingWindow} — a draggable, resizable,
 * body-portaled card with a title bar and a fixed action row, NOT a popover.
 * A task edit is a sustained interaction (a long markdown description), so it
 * gets the same lifecycle a watched job output gets: it survives clicking
 * elsewhere and only the close button or Escape ends it. Details render as
 * multi-line MARKDOWN; 编辑 switches the same window into multi-line editing,
 * and the footer keeps its actions while the body scrolls.
 * Actions: owner reassignment (Pills, CAS-immediate), edit/save, reopen or
 * complete, and a two-step delete.
 *
 * Host primitives everywhere (Button / Input / Pill / Tag / StateDot) plus the
 * plugin's own `MultilineField` (the host set ships no multi-line input) and
 * the shared `MarkdownText` renderer with the plugin's copy labels.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  Button, IconCheckOutlineRegular, IconEditOutlineRegular,
  IconRefreshOutlineRegular, IconTrashOutlineRegular, Input, MarkdownDelegateProvider, MarkdownText, Pill, StateDot, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Context, SidebarTeamTaskView } from '../context-types.ts'
import { api } from './api.ts'
import { markdownTextProps } from './markdown-labels.tsx'
import { useMarkdownSurface } from './use-markdown-surface.ts'
import { FloatingWindow } from './FloatingWindow.tsx'
import { teamTaskSeq, taskBlocked, taskDotState, taskStatusLabel, taskTone } from './tasks-shared.tsx'
import { markTaskFirstSeen, taskFirstSeen } from './team-task-firstseen.ts'
import type { TeamMemberRow } from './team-projection.ts'
import { formatStampFull, t } from './locales.ts'
import css from './tasks-graph.module.css'

/** The wire code of a stale-revision write (see src/team-routes.ts). */
const CONFLICT_CODE = 'team-conflict'

/** One mutation outcome: success (with the committed view when the route
 *  hands one back — `teams.taskUpdate` always does), or a rejection the
 *  window must report. */
type MutationOutcome =
  | { ok: true; value?: SidebarTeamTaskView }
  | { ok: false; code?: string; message: string }

/**
 * The optimistic override: the status/owner pair this window paints for one
 * task while its own mutation is in flight, plus the revision it claims
 * (predicted base+1 before the response, the committed value after it).
 *
 * It exists so the head badge, the footer's state machine and the owner
 * picker react the moment a button is clicked instead of one round trip
 * later — the board's read path is the Lead Session's projection, which
 * otherwise lands the new state only after the next push. The projection
 * stays the referee: the override retires the moment it delivers this task
 * at or past the override's revision (see the retire effect in TaskWindow),
 * and any rejection clears it outright, so a conflict snaps the badge back
 * together with the conflict note.
 */
interface TaskOverride {
  taskId: string
  /** The revision this override claims (predicted = base + 1). */
  revision: number
  status: SidebarTeamTaskView['status']
  ownerName: string | undefined
}

/** Adopt a committed view as the override (the response's authoritative
 *  revision/status/owner replace whatever the click predicted). */
function overrideOf(view: SidebarTeamTaskView): TaskOverride {
  return { taskId: view.id, revision: view.revision, status: view.status, ownerName: view.ownerName }
}

/**
 * The state each action predicts, before the wire answers:
 * - claim: pending → in_progress (the window's own state machine comment).
 * - complete: in_progress → completed.
 * - reopen: completed → pending (back to the queue, claimable again — the
 *   footer offers claim only on `pending`). If the service reopens to a
 *   different status the committed view corrects the badge one round trip
 *   later; the flip is a prediction, never an authority.
 * - reassign: the picked owner (`''` = the unowned pool), status untouched.
 * Owner fields the service also moves (a claim may hand the task to a
 * member) are NOT predicted — the badge is the thing that must flip; the
 * adopted view settles the owner when the response lands.
 */
function optimisticOf(
  action: 'claim' | 'complete' | 'reopen' | 'reassign',
  task: SidebarTeamTaskView,
  owner?: string,
): TaskOverride {
  return {
    taskId: task.id,
    revision: task.revision + 1,
    status: action === 'claim'
      ? 'in_progress'
      : action === 'complete'
        ? 'completed'
        : action === 'reopen' ? 'pending' : task.status,
    ownerName: action === 'reassign' ? (owner === '' ? undefined : owner) : task.ownerName,
  }
}

/**
 * The plugin's own multi-line input: the host primitive set ships no
 * textarea, so this is OUR component (token-styled, drag-exempt) and every
 * multi-line edit in the page goes through it.
 */
export function MultilineField(props: {
  value: string
  label: string
  placeholder?: string
  rows?: number
  onChange?(next: string): void
}): ReactNode {
  return (
    <textarea
      className={css.taskTextarea}
      value={props.value}
      rows={props.rows ?? 7}
      placeholder={props.placeholder}
      aria-label={props.label}
      data-window-no-drag
      onChange={(event) => { props.onChange?.(event.target.value) }}
    />
  )
}

/** The owner picker (Pills; CAS-immediate, so it is never a draft field). */
function OwnerPicker(props: {
  members: readonly TeamMemberRow[]
  owner: string | undefined
  disabled: boolean
  onPick(owner: string): void
}): ReactNode {
  return (
    <div className={css.taskOwnerRow} role="group" aria-label={t('teamTaskOwner')}>
      <Pill
        className={clsx(css.taskOwnerPill, props.owner === undefined && css.taskOwnerPillActive)}
        active={props.owner === undefined}
        disabled={props.disabled}
        onClick={() => { props.onPick('') }}
      >
        {t('teamTaskUnowned')}
      </Pill>
      {props.members.map(member => (
        <Pill
          key={member.id}
          className={clsx(css.taskOwnerPill, props.owner === member.name && css.taskOwnerPillActive)}
          active={props.owner === member.name}
          disabled={props.disabled}
          onClick={() => { props.onPick(member.name) }}
        >
          {member.name}
        </Pill>
      ))}
    </div>
  )
}

/**
 * The read-only body: the owner line and the markdown description. The status
 * and the owner NAME live in the window's own head row (see `TaskWindow`); this
 * body carries the editable owner picker beside the prose it belongs to.
 *
 * The description is a markdown SURFACE like every other one the plugin draws:
 * heading slugs, in-note anchor jumps and `.md` link claiming. It renders no
 * file of its own, so a relative link target resolves against the session cwd
 * (`sessionId` is the team root the window was opened for).
 */
function TaskViewBody(props: {
  task: SidebarTeamTaskView
  teammates: readonly TeamMemberRow[]
  busy: boolean
  ctx: Context
  sessionId: string
  onReassign(owner: string): void
}): ReactNode {
  const { task } = props
  const surface = useMarkdownSurface({ ctx: props.ctx, sessionId: props.sessionId })
  const body = task.description.trim()
  /**
   * The read-only creation line: the seq off the host's `task-N` id, the time
   * off this browser's first-seen record (the host's task view carries no
   * creation time). No record → the seq alone, with the unknown-time note in
   * the title instead of an invented stamp.
   */
  const seq = teamTaskSeq(task.id)
  const firstSeen = taskFirstSeen(props.sessionId, task.id)
  const createdTitle = seq === undefined
    ? undefined
    : firstSeen === undefined
      ? `${t('createdSeqLabel')} #${seq} · ${t('createdAtUnknownNote')}`
      : `${t('createdSeqLabel')} #${seq} · ${t('createdAtLabel')} ${formatStampFull(firstSeen)}`
  return (
    <>
      <div className={css.jobPopMeta}>
        <span className={css.popKey}>{t('teamTaskOwner')}</span>
        <span className={css.jobPopValue}>{task.ownerName ?? t('teamTaskUnowned')}</span>
        {seq !== undefined && (
          <>
            <span className={css.popKey}>{t('teamTaskCreated')}</span>
            <span className={css.jobPopValue} title={createdTitle}>
              {firstSeen === undefined ? `#${seq}` : `#${seq} · ${formatStampFull(firstSeen)}`}
            </span>
          </>
        )}
        {task.blockedBy.length > 0 && (
          <>
            <span className={css.popKey}>{t('teamTaskBlockedBy')}</span>
            <span className={css.jobPopValue}>{task.blockedBy.join(' · ')}</span>
          </>
        )}
      </div>
      <div className={css.taskMarkdown} data-task-description ref={surface.surfaceRef}>
        {body === ''
          ? <div className={css.popHint}>{t('teamTaskNoDescription')}</div>
          : (
            <MarkdownDelegateProvider openFile={surface.openFile}>
              <MarkdownText
                {...markdownTextProps(surface.rewrite(body), {
                  copyLabel: t('copy'),
                  copiedLabel: t('copied'),
                  codeLabel: t('codeBlockTitle'),
                  wrapLabel: t('codeBlockWrap'),
                  unwrapLabel: t('codeBlockUnwrap'),
                })}
              />
            </MarkdownDelegateProvider>
          )}
      </div>
      <div className={css.taskField}>
        <span className={css.taskLabel}>{t('teamTaskOwner')}</span>
        <OwnerPicker
          members={props.teammates}
          owner={task.ownerName}
          disabled={props.busy}
          onPick={props.onReassign}
        />
      </div>
    </>
  )
}

/**
 * The editing body: subject (host Input) + description (our multi-line field).
 *
 * A BLANK subject is the form's only invalid state. Save stays disabled until
 * it is filled, so the state must also be REPORTED — otherwise clearing the
 * field greys the button with no reason given. The input carries
 * `aria-invalid` and points at the hint below it, which reuses the subject's
 * own placeholder copy (no new i18n key): it reads as the field's rule, and it
 * appears only once the reader has been in the field.
 */
function TaskEditBody(props: {
  subject: string
  description: string
  invalid: boolean
  onSubject(next: string): void
  onDescription(next: string): void
}): ReactNode {
  const subjectHintId = useId()
  return (
    <div className={css.taskForm} data-window-no-drag>
      <label className={css.taskField}>
        <span className={css.taskLabel}>{t('teamTaskSubject')}</span>
        <Input
          className={css.taskInput}
          value={props.subject}
          placeholder={t('teamTaskSubjectPlaceholder')}
          aria-label={t('teamTaskSubject')}
          aria-invalid={props.invalid ? true : undefined}
          aria-describedby={props.invalid ? subjectHintId : undefined}
          onChange={(event) => { props.onSubject(event.target.value) }}
        />
        {props.invalid && (
          <span id={subjectHintId} className={css.popHint}>
            {t('teamTaskSubjectPlaceholder')}
          </span>
        )}
      </label>
      <label className={css.taskField}>
        <span className={css.taskLabel}>{t('teamTaskDescription')}</span>
        <MultilineField
          value={props.description}
          label={t('teamTaskDescription')}
          placeholder={t('teamTaskDescriptionPlaceholder')}
          onChange={props.onDescription}
        />
      </label>
    </div>
  )
}

export interface TaskWindowProps {
  rootId: string
  /** The task under view/edit; undefined = create mode. */
  task: SidebarTeamTaskView | undefined
  members: readonly TeamMemberRow[]
  /** Client context: the description's markdown surface opens a claimed `.md`
   *  link through the plugin's own file path. */
  ctx: Context
  /** Where the window first appears (the row that opened it). */
  anchor?: HTMLElement | null
  /** Close the window (the caller's popover state). */
  onClose(): void
}

/**
 * The ONE task window: the plugin's floating shell wrapping the view/edit body
 * and the action row, so reading, writing and the mutation state all stay in
 * one component.
 */
export function TaskWindow(props: TaskWindowProps): ReactNode {
  const { rootId, task, members, ctx, onClose } = props
  const creating = task === undefined
  const [editing, setEditing] = useState(creating)
  const [subject, setSubject] = useState(task?.subject ?? '')
  const [description, setDescription] = useState(task?.description ?? '')
  /** The reader has been in the subject field (see TaskEditBody's contract). */
  const [subjectTouched, setSubjectTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | undefined>(undefined)
  const [armedDelete, setArmedDelete] = useState(false)

  // Re-seed the draft when the caller swaps the subject task: the projection
  // hands us fresh revisions, and unsaved text must not leak across tasks.
  // Keyed by id on purpose — a same-id revision bump must NOT clobber the
  // reader's in-flight edit (the seed rides a render-time ref so the effect
  // depends on the id alone).
  const seedRef = useRef({
    subject: task?.subject ?? '',
    description: task?.description ?? '',
    creating: task === undefined,
  })
  seedRef.current = {
    subject: task?.subject ?? '',
    description: task?.description ?? '',
    creating: task === undefined,
  }
  useEffect(() => {
    const seed = seedRef.current
    setSubject(seed.subject)
    setDescription(seed.description)
    setSubjectTouched(false)
    setEditing(seed.creating)
    // An armed "confirm delete" is the first half of a two-step aimed at THIS
    // task. Carried into the next one it makes that reader's first click the
    // delete itself.
    setArmedDelete(false)
  }, [task?.id])

  const teammates = members.filter(member => member.role === 'teammate')

  /** The optimistic override (see {@link TaskOverride}): set the instant a
   *  flip-capable mutation is clicked, adopted to the committed view when the
   *  route answers ok, cleared on any rejection. Null = the projection speaks. */
  const [override, setOverride] = useState<TaskOverride | null>(null)
  /**
   * The task the window renders: the override while it is NEWER than the
   * board's projection (in flight, or committed but not yet pushed), else the
   * projection itself. Everything downstream — the head badge, the footer's
   * state machine, the owner picker AND every CAS `expectedRevision` below —
   * reads this, so a fast follow-up action CASes against the committed
   * revision even before the projection has caught up (CASing the stale
   * projected revision would turn the very next click into a conflict).
   */
  const taskView = override !== null && task !== undefined
    && task.id === override.taskId && task.revision < override.revision
    ? { ...task, revision: override.revision, status: override.status, ownerName: override.ownerName }
    : task
  // The override's lifetime: the projection is the referee. Once it delivers
  // THIS task at or past the override's revision the real data takes over; a
  // subject swap or create mode drops it outright.
  useEffect(() => {
    if (override === null) return
    if (task === undefined || task.id !== override.taskId || task.revision >= override.revision) setOverride(null)
  }, [override, task])

  /** Run one CAS mutation with the shared busy/conflict handling. `flip` is
   *  the optimistic prediction (claim/complete/reopen/reassign): it paints
   *  the badge BEFORE the request leaves and rolls back with the note when
   *  the route refuses. */
  const mutate = async (
    action: () => Promise<MutationOutcome>,
    options: { close?: boolean; flip?: TaskOverride } = {},
  ): Promise<void> => {
    if (busy) return
    setBusy(true)
    setNote(undefined)
    if (options.flip !== undefined) setOverride(options.flip)
    try {
      const result = await action()
      if (result.ok) {
        // Success adopts the committed view the route hands back — the
        // authoritative revision/status/owner replaces the prediction, and
        // the projection confirms it when its push lands (the retire effect
        // then hands rendering back to the board's data).
        if (result.value !== undefined) setOverride(overrideOf(result.value))
        if (options.close === true) onClose()
        else setEditing(false)
        // No refresh call: the board is read off the Lead Session's
        // projection, so a committed revision lands in this window's props
        // by itself.
      } else {
        // Rejected (a stale-revision conflict is the common shape): the
        // prediction snaps back to the projection's state and the note says
        // why — the conflict wording, not a generic failure.
        setOverride(null)
        setNote(result.code === CONFLICT_CODE
          ? t('teamTaskConflict')
          : t('teamTaskError', { message: result.message }))
      }
    } catch (error) {
      // `writeTask` turns every WIRE failure into a result above; this arm is
      // for a programming error or a caller bug, which must not turn into an
      // unhandled rejection inside a click handler. The prediction rolls back
      // like any other rejection.
      setOverride(null)
      setNote(t('teamTaskError', { message: error instanceof Error ? error.message : String(error) }))
    } finally {
      setBusy(false)
    }
  }

  /** Save the draft (create closes the window; edit returns to the view).
   *  The edit arm CASes against `taskView.revision` — with an override active
   *  (a just-committed flip the projection has not echoed yet) that is the
   *  committed revision, not the stale projected one. */
  const save = (): void => {
    const nextSubject = subject.trim()
    if (nextSubject === '') return
    void mutate(() => (creating
      ? api.teamsTaskCreate(rootId, { subject: nextSubject, description: description.trim() })
        .then((result) => {
          // This browser authored the task: pin its first-seen record to NOW
          // (overwriting any poll's later observation), so the window's
          // 创建 line reads the true creation moment.
          if (result.ok) markTaskFirstSeen(rootId, result.value.id)
          return result
        })
      : api.teamsTaskUpdate(rootId, {
        taskId: task.id,
        // `taskView ?? task`: with an override active this is the committed
        // revision; without one it IS task.revision (task is defined here —
        // the `creating` alias is false — so the fallback never fires).
        expectedRevision: (taskView ?? task).revision,
        action: 'edit',
        subject: nextSubject,
        description: description.trim(),
      })), { close: creating })
  }

  /** Reassign the task (or return it to the unowned pool). The owner pill
   *  flips immediately (the flip) and rolls back with the note on a refusal. */
  const reassign = (owner: string): void => {
    if (taskView === undefined || busy) return
    void mutate(() => api.teamsTaskUpdate(rootId, {
      taskId: taskView.id,
      expectedRevision: taskView.revision,
      action: 'reassign',
      ...(owner === '' ? {} : { owner }),
    }), { flip: optimisticOf('reassign', taskView, owner) })
  }

  return (
    <FloatingWindow
      title={creating ? t('taskWindowCreate') : t('taskWindowDetail')}
      onClose={onClose}
      initialSize={{ width: 460, height: 360 }}
      minSize={{ width: 320, height: 240 }}
      anchor={props.anchor}
      // The description (or the editor) owns the window's slack: enlarging it
      // gives the CONTENT more room instead of leaving a gap under it.
      bodyLayout="fill"
      footer={(
        // The action row is the shell's FOOTER, so it never scrolls away from
        // the body it acts on. One state owner: `busy` and `armedDelete` are
        // the mutation state above, not a second copy.
        <div className={css.jobPopActions}>
          {editing
            ? (
              <>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<IconCheckOutlineRegular size={12} />}
                  disabled={busy || subject.trim() === ''}
                  onClick={save}
                >
                  {creating ? t('teamTaskCreate') : t('teamTaskSave')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    if (creating) onClose()
                    else if (task !== undefined) {
                      setSubject(task.subject)
                      setDescription(task.description)
                      setSubjectTouched(false)
                      setEditing(false)
                    }
                  }}
                >
                  {t('teamTaskCancel')}
                </Button>
              </>
            )
            : taskView === undefined ? null : (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  icon={<IconEditOutlineRegular size={12} />}
                  onClick={() => { setEditing(true) }}
                >
                  {t('teamTaskEdit')}
                </Button>
                {/*
                  The board's state machine, in the window: pending → claim →
                  in_progress → complete → completed → reopen. 0.1.7's service
                  REJECTS `complete` on a queued task ("only an in-progress
                  task can complete"), so the primary action has to follow the
                  transition rather than promise one that cannot happen. One
                  primary per window: it is the affirmative change, so 编辑
                  stays a plain outline and 删除 keeps the danger ink.
                  Every flip-capable click ALSO paints its predicted state
                  immediately (the `flip`): the badge turns while the request
                  is still on the wire, and a refusal snaps it back together
                  with the note. Delete stays request-ordered (it closes the
                  window on success and the two-step arming is its feedback).
                */}
                {taskView.status === 'completed'
                  ? (
                    <Button
                      variant="primary"
                      size="sm"
                      icon={<IconRefreshOutlineRegular size={12} />}
                      disabled={busy}
                      onClick={() => void mutate(() => api.teamsTaskUpdate(rootId, {
                        taskId: taskView.id, expectedRevision: taskView.revision, action: 'reopen',
                      }), { flip: optimisticOf('reopen', taskView) })}
                    >
                      {t('teamTaskReopen')}
                    </Button>
                  )
                  : taskView.status === 'pending'
                    ? (
                      <Button
                        variant="primary"
                        size="sm"
                        icon={<IconCheckOutlineRegular size={12} />}
                        // Claiming is refused while a blocker is open
                        // (`TEAM_TASK_BLOCKED`); the Tag beside the subject
                        // already says why, so the button just says "not yet".
                        disabled={busy || taskBlocked(taskView)}
                        title={taskBlocked(taskView) ? t('teamTaskBlocked') : undefined}
                        onClick={() => void mutate(() => api.teamsTaskUpdate(rootId, {
                          taskId: taskView.id, expectedRevision: taskView.revision, action: 'claim',
                        }), { flip: optimisticOf('claim', taskView) })}
                      >
                        {t('teamTaskClaim')}
                      </Button>
                    )
                    : (
                      <Button
                        variant="primary"
                        size="sm"
                        icon={<IconCheckOutlineRegular size={12} />}
                        disabled={busy}
                        onClick={() => void mutate(() => api.teamsTaskUpdate(rootId, {
                          taskId: taskView.id, expectedRevision: taskView.revision, action: 'complete',
                        }), { flip: optimisticOf('complete', taskView) })}
                      >
                        {t('teamTaskComplete')}
                      </Button>
                    )}
                <Button
                  variant="outline"
                  size="sm"
                  className={clsx(css.taskDanger, armedDelete && css.taskDangerArmed)}
                  icon={<IconTrashOutlineRegular size={12} />}
                  disabled={busy}
                  onClick={() => {
                    if (!armedDelete) { setArmedDelete(true); return }
                    setArmedDelete(false)
                    void mutate(() => api.teamsTaskUpdate(rootId, {
                      taskId: taskView.id, expectedRevision: taskView.revision, action: 'delete',
                    }), { close: true })
                  }}
                >
                  {armedDelete ? t('teamTaskDeleteConfirm') : t('teamTaskDelete')}
                </Button>
              </>
            )}
        </div>
      )}
    >
      <div className={css.taskBody}>
      <div className={css.taskHeadRow}>
        {taskView !== undefined && <StateDot size={6} state={taskDotState(taskView)} />}
        <span className={css.popTitle} title={taskView?.subject ?? subject}>
          {taskView === undefined ? t('taskWindowCreate') : taskView.subject}
        </span>
        {taskView !== undefined && (
          <Tag tone={taskTone(taskView)}>{taskStatusLabel(taskView)}</Tag>
        )}
      </div>

      {editing || taskView === undefined
        ? (
          <TaskEditBody
            subject={subject}
            description={description}
            invalid={subjectTouched && subject.trim() === ''}
            onSubject={(next) => { setSubjectTouched(true); setSubject(next) }}
            onDescription={setDescription}
          />
        )
        : (
          <TaskViewBody
            task={taskView}
            teammates={teammates}
            busy={busy}
            ctx={ctx}
            sessionId={rootId}
            onReassign={reassign}
          />
        )}

      {note !== undefined && <div className={css.teamNote}>{note}</div>}
      </div>
    </FloatingWindow>
  )
}
