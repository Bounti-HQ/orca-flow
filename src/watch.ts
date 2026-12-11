// The sidebar's one file watch over ~/.orca-flow, made so that a watch error never ends the worker.
//
// On macOS a recursive fs.watch is FSEvents. libuv keeps one FSEventStream per event loop for all
// recursive watches (src/unix/fsevents.c): watch() only queues the path and returns, then libuv's
// CoreFoundation thread rebuilds the stream (uv__fsevents_reschedule) and, when FSEventStreamStart
// fails, reports UV_EMFILE to every watch. That is macOS's limit on FSEvents streams (dev servers,
// editors and agents on the machine share it), not this process's open files. The error reaches
// the FSWatcher as an 'error' event (FSWatcher._handle.onchange), after the try/catch around
// watch() has passed; with no listener Node throws it and the worker crashes. During an update the
// old and the new worker both ask for a stream, so this tends to happen right then.
//
// So: every watch error, synchronous or not, closes the watch, polls the folder every few seconds
// instead (the sidebar keeps refreshing), and tries the real watch again later (30 s, doubling to
// 5 minutes). Everything ends with dispose().
import { createHash } from 'node:crypto'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isSpeedFile } from './token-speed.ts'

/** The part of node:fs's FSWatcher this uses. */
export interface Watcher {
  close(): void
  on(event: 'error', listener: (error: Error) => void): unknown
}
export type WatchFn = (path: string, options: { recursive: boolean }, listener: (event: string, name: string | null) => void) => Watcher
export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

export const POLL_MS = 5_000
export const RETRY_MS = 30_000
export const RETRY_MAX_MS = 5 * 60_000

const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>)
}
// A timer of this module never keeps the worker alive on its own.
const unref = (h: unknown) => (h as { unref?: () => void } | null)?.unref?.()

export type WatchMode = 'watching' | 'polling' | 'paused' | 'disposed'

export interface FallbackWatch {
  /** 'polling' while the real watch is down or not yet trusted again. */
  readonly mode: WatchMode
  /** Lets go of the real watch and polls until resume() (an update: the new worker needs the stream). */
  pause(): void
  resume(): void
  dispose(): void
}

/**
 * Watches `path` recursively and calls `onChange` with each changed name. On any watch error: logs
 * (once per outage), closes the watch, calls `poll` at once and every `pollMs`, and tries the watch
 * again after `retryMs`, doubling up to `retryMaxMs`. A watch that outlives `pollMs` without an
 * error is trusted again and polling stops.
 */
export function watchWithFallback(o: {
  path: string
  watch: WatchFn
  onChange: (name: string | null) => void
  poll: () => void
  log: (message: string) => void
  timers?: Timers
  pollMs?: number
  retryMs?: number
  retryMaxMs?: number
}): FallbackWatch {
  const t = o.timers ?? realTimers
  const pollMs = o.pollMs ?? POLL_MS
  const retryMs = o.retryMs ?? RETRY_MS
  const retryMaxMs = o.retryMaxMs ?? RETRY_MAX_MS
  let watcher: Watcher | null = null
  let pollTimer: unknown = null
  let retryTimer: unknown = null
  let trustTimer: unknown = null
  /** Errors since the watch last held; 0 while it holds. */
  let failures = 0
  let paused = false
  let disposed = false

  const poll = () => {
    try { o.poll() } catch {}
  }
  const close = () => {
    const w = watcher
    watcher = null
    try { w?.close() } catch {}
  }
  const clearTimers = () => {
    if (retryTimer !== null) t.clearTimeout(retryTimer)
    if (trustTimer !== null) t.clearTimeout(trustTimer)
    retryTimer = trustTimer = null
  }
  const startPolling = () => {
    if (pollTimer !== null) return
    pollTimer = t.setInterval(poll, pollMs)
    unref(pollTimer)
    // Whatever changed since the watch went down shows now, not at the first tick.
    poll()
  }
  const stopPolling = () => {
    if (pollTimer !== null) t.clearInterval(pollTimer)
    pollTimer = null
  }

  const fail = (from: Watcher | null, e: unknown) => {
    // A late error from a watch already let go of changes nothing.
    if (disposed || paused || (from && from !== watcher)) return
    close()
    clearTimers()
    const delay = Math.min(retryMs * 2 ** failures, retryMaxMs)
    if (failures === 0) {
      const code = (e as { code?: string } | null)?.code
      const message = (e as Error | null)?.message ?? String(e)
      const why = code && !message.startsWith(code) ? `${code}: ${message}` : message
      o.log(`not watching ${o.path} (${why}): polling every ${pollMs / 1000} s, trying the watch again in ${delay / 1000} s`)
    }
    failures++
    startPolling()
    retryTimer = t.setTimeout(() => { retryTimer = null; arm() }, delay)
    unref(retryTimer)
  }

  const arm = () => {
    if (disposed || paused || watcher) return
    let w: Watcher | null = null
    try {
      w = o.watch(o.path, { recursive: true }, (_event, name) => {
        if (!w || w !== watcher) return
        // A throw here would be uncaught in fs's callback, the same crash.
        try { o.onChange(name) } catch {}
      })
      // Emitted on a later tick (libuv's FSEvents thread), so a listener attached now hears it.
      w.on('error', (e) => fail(w, e))
    } catch (e) {
      // A synchronous throw (no such folder, no watch support); `w` may exist if on() threw.
      try { w?.close() } catch {}
      return fail(null, e)
    }
    watcher = w
    if (pollTimer === null) return
    // Polling until this watch has held for a poll interval: the FSEvents error comes within milliseconds.
    trustTimer = t.setTimeout(() => {
      trustTimer = null
      if (watcher !== w) return
      if (failures) o.log(`watching ${o.path} again`)
      failures = 0
      stopPolling()
    }, pollMs)
    unref(trustTimer)
  }

  arm()
  return {
    get mode(): WatchMode {
      return disposed ? 'disposed' : paused ? 'paused' : watcher && trustTimer === null ? 'watching' : 'polling'
    },
    pause() {
      if (disposed || paused) return
      paused = true
      close()
      clearTimers()
      startPolling()
    },
    resume() {
      if (disposed || !paused) return
      paused = false
      failures = 0
      arm()
    },
    dispose() {
      if (disposed) return
      disposed = true
      close()
      clearTimers()
      stopPolling()
    }
  }
}

/**
 * What a change at `name` (relative to ~/.orca-flow) wakes: the goals list alone, the whole
 * snapshot, or nothing. Nothing: the Token speed and usage files (rewritten every sample), the
 * development copy of the plugin (dev/, scripts/dev.sh load), the update's result files (update/,
 * the updater polls them itself), goals preview fixtures, and a goal's temporary file. A change
 * without a name (FSEvents can drop it) refreshes, to be safe.
 */
export function wakes(name: string | null): 'goals' | 'snapshot' | null {
  if (!name) return 'snapshot'
  const n = name.replace(/\\/g, '/')
  if (/^goals\//.test(n)) return n.endsWith('.tmp') ? null : 'goals'
  if (isSpeedFile(n) || /^(?:dev|update)(?:\/|$)/.test(n) || /^goals-preview\./.test(n)) return null
  return 'snapshot'
}

export interface Stamps {
  goals: string
  snapshot: string
}
interface StampIo {
  readdir: (path: string) => { name: string; isDirectory(): boolean; isFile(): boolean }[]
  stat: (path: string) => { size: number; mtimeMs: number }
}
const realIo: StampIo = { readdir: (p) => readdirSync(p, { withFileTypes: true }), stat: statSync }

/**
 * The polling's view of `dir`: one hash for the goals and one for the rest, over each file's
 * path, size and mtime, skipping what `wakes` says wakes nothing (dev/ alone is a whole copy of the
 * plugin). ~1,200 stats on this Mac's ~/.orca-flow; symlinks are not followed.
 */
export function stamps(dir: string, io: StampIo = realIo): Stamps {
  const lines = { goals: [] as string[], snapshot: [] as string[] }
  const walk = (rel: string, depth: number) => {
    let entries: ReturnType<StampIo['readdir']>
    try { entries = io.readdir(rel ? join(dir, rel) : dir) } catch { return }
    for (const e of entries) {
      const name = rel ? `${rel}/${e.name}` : e.name
      const kind = wakes(name)
      if (!kind) continue
      if (e.isDirectory()) {
        lines[kind].push(`${name}/`)
        if (depth < 8) walk(name, depth + 1)
      } else if (e.isFile()) {
        try {
          const s = io.stat(join(dir, name))
          lines[kind].push(`${name}\t${s.size}\t${s.mtimeMs}`)
        } catch {}
      }
    }
  }
  walk('', 0)
  const hash = (l: string[]) => createHash('sha256').update(l.sort().join('\n')).digest('hex')
  return { goals: hash(lines.goals), snapshot: hash(lines.snapshot) }
}
