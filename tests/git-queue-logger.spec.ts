/**
 * Regression spec for the git queue's log sink (host crash of 2026-11-27).
 *
 * `applyGitQueueConfig` used to hand the queue a sink that tore `info`/`warn`
 * OFF the logger (`logger?.warn`) and called the detached reference. cordis's
 * `LoggerService` implements those levels as `function (...args) { return
 * this()[type](...args) }` (`@deepseek-ai/cordis/lib/index.js`), so the
 * detached call threw `TypeError: this is not a function` — and the throw
 * landed inside the queue's completion continuation (`git-queue.ts`
 * `startSlot`'s `.then`, the `waitedMs > 0 || durationMs >= SLOW_LOG_MS`
 * branch), rejecting the queue's own settle chain and killing the whole host
 * process ("dsh: fatal load failure"). The same shape sat one line below, on
 * the "git queue concurrency = %d" line.
 *
 * The fake logger below reproduces that shape faithfully (callable service +
 * level methods that go through `this()`), so these cases fail on the old code
 * and pass on the fix.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyGitQueueConfig, type SidebarSettingsFace } from '../src/index.ts'
import { configureGitQueue, gitQueueKey, gitQueueStats, runInGitQueue } from '../src/git-queue.ts'

interface LogCall {
  level: 'info' | 'warn'
  format: string
  args: unknown[]
}

/** The named-logger facade cordis's `LoggerService()` returns. */
interface NamedLogger {
  info: (format: string, ...args: unknown[]) => void
  warn: (format: string, ...args: unknown[]) => void
}

/** A callable service whose level methods reach the facade through `this()`. */
type CordisStyleLoggerService = NamedLogger & ((this: unknown) => NamedLogger)

/**
 * Build the cordis logger shape: the service object is CALLABLE (`service()`
 * returns the named facade) and every level method is
 * `function (...args) { return this()[type](...args) }`. Tearing a method off
 * this object leaves `this` undefined, which is precisely the crash.
 */
function makeCordisStyleLogger(): { service: CordisStyleLoggerService; calls: LogCall[] } {
  const calls: LogCall[] = []
  const named: NamedLogger = {
    info: (format, ...args) => { calls.push({ level: 'info', format, args }) },
    warn: (format, ...args) => { calls.push({ level: 'warn', format, args }) },
  }
  const service = function (this: unknown): NamedLogger {
    return named
  } as CordisStyleLoggerService
  // `...args: unknown[]` is not a tuple, so it cannot be spread straight into
  // the facade's `(format, ...args)` signature (TS2556). The level method is
  // still reached THROUGH `this()` — that indirection is the whole point of
  // the fake — so only the referenced arity is widened, the spread stays.
  service.info = function (this: unknown, ...args: unknown[]): void {
    const self = this as CordisStyleLoggerService
    const emit = self().info as unknown as (...spread: unknown[]) => void
    emit(...args)
  }
  service.warn = function (this: unknown, ...args: unknown[]): void {
    const self = this as CordisStyleLoggerService
    const emit = self().warn as unknown as (...spread: unknown[]) => void
    emit(...args)
  }
  return { service, calls }
}

/** Minimal settings face: only `get()` is read by `applyGitQueueConfig`. */
function settingsWithGit(pluginGit: Record<string, unknown>): () => SidebarSettingsFace {
  const face = {
    get: () => ({ value: { pluginSettings: { git: pluginGit } }, revision: 1 }),
    externalDisable: () => false,
    update: async () => ({ value: undefined, revision: 2 }),
  }
  return () => face as unknown as SidebarSettingsFace
}

/** Two distinct queue keys, so the second job really WAITS behind the first —
 *  the `waitedMs > 0` branch is the one that used to reach the broken sink. */
async function runOneQueuedPair(): Promise<[number, number]> {
  const first = runInGitQueue(gitQueueKey('status', ['/queue-spec/a']), async () => {
    await new Promise<void>((done) => { setTimeout(done, 20) })
    return 1
  })
  const second = runInGitQueue(gitQueueKey('status', ['/queue-spec/b']), async () => 2)
  return Promise.all([first, second])
}

let consoleError: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  configureGitQueue({ maxConcurrent: 1, slotTimeoutMs: 120_000 })
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  consoleError.mockRestore()
  configureGitQueue({ maxConcurrent: 1, slotTimeoutMs: 120_000 })
})

describe('git queue log sink keeps the logger receiver', () => {
  it('reproduces the original crash: a detached level method throws TypeError', () => {
    // Positive control — without this the passing cases below could just mean
    // the fake is not cordis-shaped enough to catch the bug.
    const { service } = makeCordisStyleLogger()
    const detachedWarn = service.warn as unknown as (...spread: unknown[]) => void
    expect(() => { detachedWarn('%s', 'x') }).toThrow(TypeError)
  })

  it('delivers the slow/queued line through a cordis-style logger and settles both jobs', async () => {
    const { service, calls } = makeCordisStyleLogger()
    applyGitQueueConfig(() => undefined, service)

    await expect(runOneQueuedPair()).resolves.toEqual([1, 2])

    // The waited-behind job logged through the queue's sink...
    const gitLines = calls.filter(call => call.level === 'info' && String(call.args[0]).includes('git queue:'))
    expect(gitLines.length).toBeGreaterThan(0)
    expect(gitLines[0]?.format).toBe('%s')
    // ...and the logger never had to be reached through stderr.
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('logs the applied concurrency line the same way (receiver kept, %d filled)', () => {
    const { service, calls } = makeCordisStyleLogger()
    expect(() => { applyGitQueueConfig(settingsWithGit({ maxConcurrent: 3 }), service) }).not.toThrow()

    const concurrency = calls.filter(call => call.format === 'dsh-better-sidebar: git queue concurrency = %d')
    expect(concurrency).toHaveLength(1)
    expect(concurrency[0]?.args[0]).toBe(3)
    expect(gitQueueStats().maxConcurrent).toBe(3)
  })

  it('logs a slot timeout (warn level) through the same sink without throwing', async () => {
    const { service, calls } = makeCordisStyleLogger()
    configureGitQueue({ maxConcurrent: 1, slotTimeoutMs: 1_000 })
    applyGitQueueConfig(() => undefined, service)

    await expect(
      runInGitQueue(gitQueueKey('status', ['/queue-spec/never']), () => new Promise<never>(() => {})),
    ).rejects.toThrow(/gave up after/)

    const timeouts = calls.filter(call => call.level === 'warn' && String(call.args[0]).includes('timed out'))
    expect(timeouts).toHaveLength(1)
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('stays harmless with no logger at all', async () => {
    applyGitQueueConfig(() => undefined)

    await expect(runOneQueuedPair()).resolves.toEqual([1, 2])

    expect(consoleError).not.toHaveBeenCalled()
  })

  it('swallows a throwing logger method: reported on stderr, the job still settles', async () => {
    applyGitQueueConfig(() => undefined, {
      info: () => { throw new Error('logger exploded') },
      warn: () => { throw new Error('logger exploded') },
    })

    await expect(runOneQueuedPair()).resolves.toEqual([1, 2])

    expect(consoleError).toHaveBeenCalled()
    const [first] = consoleError.mock.calls[0] as unknown[]
    expect(String(first)).toContain('[dsh-better-sidebar] git queue log line dropped')
  })
})
