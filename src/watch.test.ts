// 0.2.131's worker crashed three times in 9 s on "EMFILE: too many open files, watch" from
// FSWatcher._handle.onchange: macOS refused the FSEvents stream after watch() had returned, and the
// 'error' event had no listener. A watch error now falls back to polling and retries the watch.
import { assert, test } from 'orca/testing'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stamps, wakes, watchWithFallback, type Timers, type Watcher, type WatchFn } from './watch.ts'

/** Timers on a hand-moved clock. */
function clock() {
  let now = 0
  let next = 1
  const pending = new Map<number, { at: number; fn: () => void; every: number | null }>()
  const timers: Timers = {
    setTimeout: (fn, ms) => (pending.set(next, { at: now + ms, fn, every: null }), next++),
    clearTimeout: (h) => void pending.delete(h as number),
    setInterval: (fn, ms) => (pending.set(next, { at: now + ms, fn, every: ms }), next++),
    clearInterval: (h) => void pending.delete(h as number)
  }
  const advance = (ms: number) => {
    const end = now + ms
    for (;;) {
      const due = [...pending.entries()].filter(([, p]) => p.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      const [id, p] = due
      now = p.at
      if (p.every === null) pending.delete(id)
      else p.at += p.every
      p.fn()
    }
    now = end
  }
  return { timers, advance, pending: () => pending.size }
}

type Fake = Watcher & { closed: boolean; emit(name: string | null): void; fail(e: unknown): void; listeners: number }
/** A watch whose watchers are recorded; `throwNext` makes the next call throw synchronously. */
function watches() {
  const made: Fake[] = []
  let throwNext: unknown = null
  const watch: WatchFn = (_path, options, listener) => {
    assert.equal(options.recursive, true)
    if (throwNext) { const e = throwNext; throwNext = null; throw e }
    const errors: ((e: Error) => void)[] = []
    const w: Fake = {
      closed: false,
      listeners: 0,
      close() { w.closed = true },
      on(_event, l) { errors.push(l); w.listeners++; return w },
      emit: (name) => listener('change', name),
      // Like an EventEmitter's 'error': thrown when nobody listens.
      fail(e) { if (!errors.length) throw e; for (const l of errors) l(e as Error) }
    }
    made.push(w)
    return w
  }
  return { watch, made, throwNext: (e: unknown) => { throwNext = e } }
}

const emfile = () => Object.assign(new Error('EMFILE: too many open files, watch'), { code: 'EMFILE', errno: -24, syscall: 'watch' })
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function setup(opts: { pollMs?: number; retryMs?: number; retryMaxMs?: number } = {}) {
  const c = clock()
  const w = watches()
  const changes: (string | null)[] = []
  const logs: string[] = []
  let polls = 0
  const watch = watchWithFallback({ path: '/data', watch: w.watch, onChange: (n) => changes.push(n), poll: () => void polls++, log: (m) => logs.push(m), timers: c.timers, ...opts })
  return { ...c, ...w, watch, changes, logs, polls: () => polls }
}

test('an EMFILE emitted after watch() returned closes the watch, polls, and a retry re-arms the watch', async () => {
  const s = setup()
  const first = s.made[0]
  assert.equal(s.watch.mode, 'watching')
  assert.equal(first.listeners, 1, "an 'error' listener is on the watcher")
  first.emit('cards/a.json')
  assert.deepEqual(s.changes, ['cards/a.json'])

  // The error comes on a later tick, as libuv's FSEvents thread delivers it.
  let thrown: unknown = null
  setTimeout(() => { try { first.fail(emfile()) } catch (e) { thrown = e } }, 0)
  await tick()
  assert.equal(thrown, null, 'nothing throws')
  assert.equal(first.closed, true)
  assert.equal(s.watch.mode, 'polling')
  assert.equal(s.logs.length, 1)
  assert.match(s.logs[0], /not watching \/data \(EMFILE: too many open files, watch\): polling every 5 s, trying the watch again in 30 s/)
  // Polls at once (what changed while the watch went down), then every 5 s.
  assert.equal(s.polls(), 1)
  s.advance(5_000)
  assert.equal(s.polls(), 2)
  s.advance(20_000)
  assert.equal(s.polls(), 6)
  assert.equal(s.made.length, 1)

  // 30 s: the watch is tried again; polling goes on until it has held for one poll interval.
  s.advance(5_000)
  assert.equal(s.made.length, 2)
  const second = s.made[1]
  assert.equal(second.listeners, 1)
  assert.equal(s.watch.mode, 'polling')
  s.advance(5_000)
  assert.equal(s.watch.mode, 'watching')
  assert.match(s.logs.at(-1)!, /watching \/data again/)
  const polls = s.polls()
  s.advance(60_000)
  assert.equal(s.polls(), polls, 'polling stopped')
  assert.equal(s.pending(), 0)

  // Only the live watch reports changes.
  first.emit('cards/old.json')
  second.emit('cards/b.json')
  assert.deepEqual(s.changes, ['cards/a.json', 'cards/b.json'])

  s.watch.dispose()
  assert.equal(second.closed, true)
  assert.equal(s.watch.mode, 'disposed')
})

test('a watch that keeps failing backs off from 30 s to 5 minutes, logs once, and keeps polling', () => {
  const s = setup()
  const retries: number[] = []
  let at = 0
  s.made[0].fail(emfile())
  for (let i = 0; i < 7; i++) {
    const before = s.made.length
    let waited = 0
    while (s.made.length === before) { s.advance(1_000); waited += 1_000 }
    at += waited
    retries.push(waited / 1_000)
    s.made.at(-1)!.fail(emfile())
  }
  assert.deepEqual(retries, [30, 60, 120, 240, 300, 300, 300])
  assert.equal(s.logs.length, 1)
  assert.equal(s.polls(), 1 + at / 5_000)
  assert.ok(s.made.every((w) => w.closed))
  s.watch.dispose()
  assert.equal(s.pending(), 0)
})

test('a synchronous throw from watch() falls back to polling and is retried', () => {
  const c = clock()
  const w = watches()
  w.throwNext(Object.assign(new Error('ENOENT: no such file or directory, watch'), { code: 'ENOENT' }))
  const logs: string[] = []
  let polls = 0
  const watch = watchWithFallback({ path: '/data', watch: w.watch, onChange: () => {}, poll: () => void polls++, log: (m) => logs.push(m), timers: c.timers })
  assert.equal(w.made.length, 0)
  assert.equal(watch.mode, 'polling')
  assert.match(logs[0], /not watching \/data \(ENOENT: /)
  assert.equal(polls, 1)
  c.advance(30_000)
  assert.equal(polls, 7)
  assert.equal(w.made.length, 1)
  c.advance(5_000)
  assert.equal(watch.mode, 'watching')
  watch.dispose()
  assert.equal(w.made[0].closed, true)
  assert.equal(c.pending(), 0)
})

test('dispose while polling clears the poll and the retry; a late error does nothing', () => {
  const s = setup()
  s.made[0].fail(emfile())
  assert.ok(s.pending() >= 2)
  s.watch.dispose()
  assert.equal(s.pending(), 0)
  const polls = s.polls()
  s.advance(10 * 60_000)
  assert.equal(s.polls(), polls)
  assert.equal(s.made.length, 1)
  // An error from a watcher already closed is heard (no crash) and ignored.
  s.made[0].fail(emfile())
  assert.equal(s.pending(), 0)
  assert.equal(s.logs.length, 1)
})

test('dispose during the trust window closes the re-armed watch', () => {
  const s = setup()
  s.made[0].fail(emfile())
  s.advance(30_000)
  assert.equal(s.made.length, 2)
  s.watch.dispose()
  assert.equal(s.made[1].closed, true)
  assert.equal(s.pending(), 0)
})

test('pause lets go of the watch for an update and polls; resume watches again', () => {
  const s = setup()
  s.watch.pause()
  assert.equal(s.made[0].closed, true)
  assert.equal(s.watch.mode, 'paused')
  assert.equal(s.polls(), 1)
  s.advance(10 * 60_000)
  assert.equal(s.made.length, 1, 'no retry while paused')
  assert.equal(s.polls(), 1 + 120)
  // An error from the released watch changes nothing.
  s.made[0].fail(emfile())
  assert.equal(s.logs.length, 0)
  s.watch.resume()
  assert.equal(s.made.length, 2)
  s.advance(5_000)
  assert.equal(s.watch.mode, 'watching')
  assert.equal(s.logs.length, 0, 'a pause is no outage')
  s.watch.resume()
  assert.equal(s.made.length, 2, 'resume when not paused does nothing')
  s.watch.dispose()
  assert.equal(s.pending(), 0)
})

test('a poll or a change that throws does not end the watch', () => {
  const c = clock()
  const w = watches()
  const watch = watchWithFallback({ path: '/data', watch: w.watch, onChange: () => { throw new Error('x') }, poll: () => { throw new Error('y') }, log: () => {}, timers: c.timers })
  w.made[0].emit('a')
  w.made[0].fail(emfile())
  c.advance(5_000)
  assert.equal(watch.mode, 'polling')
  watch.dispose()
})

test('wakes: goals alone, the snapshot, or nothing', () => {
  assert.equal(wakes('goals/g1.json'), 'goals')
  assert.equal(wakes('goals\\g1.json'), 'goals')
  assert.equal(wakes('goals/g1.json.tmp'), null)
  assert.equal(wakes('cards/x.json'), 'snapshot')
  assert.equal(wakes('agents/a_b.json'), 'snapshot')
  assert.equal(wakes('roles.json'), 'snapshot')
  assert.equal(wakes('goals'), 'snapshot')
  assert.equal(wakes(null), 'snapshot')
  for (const quiet of ['token-speed.json', 'token-speed-cursor.json', '.token-speed.json.tmp', 'usage/2026-12.jsonl', 'usage', 'dev/flow/src/worker.ts', 'dev', 'update/exit', 'goals-preview.4bQ2Cm/goals/a.json'])
    assert.equal(wakes(quiet), null, quiet)
  assert.equal(wakes('developer.json'), 'snapshot')
})

test('stamps change with a card or a goal, not with what wakes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'watch-'))
  try {
    for (const d of ['cards', 'goals', 'usage', 'dev/flow']) mkdirSync(join(dir, d), { recursive: true })
    writeFileSync(join(dir, 'cards', 'a.json'), '{}')
    writeFileSync(join(dir, 'goals', 'g.json'), '{}')
    const a = stamps(dir)
    writeFileSync(join(dir, 'usage', '2026-12.jsonl'), 'x')
    writeFileSync(join(dir, 'dev', 'flow', 'x.ts'), 'x')
    writeFileSync(join(dir, 'token-speed.json'), 'x')
    assert.deepEqual(stamps(dir), a)
    writeFileSync(join(dir, 'cards', 'a.json'), '{"x":1}')
    const b = stamps(dir)
    assert.notEqual(b.snapshot, a.snapshot)
    assert.equal(b.goals, a.goals)
    writeFileSync(join(dir, 'goals', 'h.json'), '{}')
    const c = stamps(dir)
    assert.notEqual(c.goals, b.goals)
    assert.equal(c.snapshot, b.snapshot)
    rmSync(join(dir, 'cards', 'a.json'))
    assert.notEqual(stamps(dir).snapshot, c.snapshot)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
