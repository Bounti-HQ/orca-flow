// A lead whose dispatch Orca reopened in a new terminal lost its keep-open; the sidebar puts it back,
// only for leads, once per dispatch. The chain is the BOU-3971 ("Compleat") lead's, as Orca told it.
import { assert, test } from 'orca/testing'
import { keepLeadsOpen, keepOpenPlan, MAX_LOOKUPS, newKeepState, RETRY_CAP_MS, RETRY_MS, type LiveDispatch } from './keep-leads-open.ts'
import type { LeadLedger, LeadRecord } from './lost-leads.ts'

/** The lead's dispatches, oldest first: the first was kept open (user_requested) and abandoned in the 30 Nov restart; every other one is a reopen of the one before. */
const CHAIN = ['ctx_9f52fe54104f', 'ctx_f0739aeba70a', 'ctx_dcb595f737c2', 'ctx_8f528c01c906', 'ctx_f46248accd6d', 'ctx_ef852e8955eb', 'ctx_fed206c79e37']
const FOLLOW_UP_OF = new Map<string, string | null>(CHAIN.map((id, i) => [id, i ? CHAIN[i - 1] : null]))

const record = (dispatchId: string, over: Partial<LeadRecord> = {}): LeadRecord => ({
  dispatchId, runId: 'run_bou', taskId: `task_${dispatchId}`, coordinator: 'bounti', coordinatorHandle: null, coordinatorPane: null,
  title: 'BOU-3971 Compleat', agentType: 'claude', path: '/w/bou-3971', paneKey: `tab:${dispatchId}`, orcaSession: null, seen: '2026-11-30', ...over
})
/** The ledger as the sidebar wrote it before the restart: only the first dispatch. */
const LEDGER: LeadLedger = { [CHAIN[0]]: record(CHAIN[0]) }

const live = (dispatchId: string, over: Partial<LiveDispatch> = {}): LiveDispatch => ({ dispatchId, keptOpen: false, keepable: true, ...over })
const NOW = Date.parse('2026-12-02T10:00:00Z')

/** Orca's CLI: worker-show answers from `followUpOf`; calls are recorded; `fail` makes a verb throw. */
function fakeOrca(calls: string[][], followUpOf = FOLLOW_UP_OF, fail: { keep?: boolean; show?: boolean } = {}) {
  return async (args: string[]): Promise<any> => {
    calls.push(args)
    const id = args[args.indexOf('--dispatch') + 1]
    if (args[1] === 'worker-show') {
      if (fail.show) throw new Error('worker-show failed')
      return { dispatch: { id, followUpOf: followUpOf.get(id) ?? null } }
    }
    if (args[1] === 'worker-keep-open') {
      if (fail.keep) throw new Error('Orca is busy')
      return { ok: true }
    }
    throw new Error(`unexpected orca ${args.join(' ')}`)
  }
}
const keeps = (calls: string[][]) => calls.filter((c) => c[1] === 'worker-keep-open').map((c) => c[3])

test('Compleat chain: every reopened dispatch, down to the live one, is kept open', () => {
  const state = newKeepState()
  state.followUpOf = new Map(FOLLOW_UP_OF)
  for (const id of CHAIN.slice(1)) assert.deepEqual(keepOpenPlan([live(id)], LEDGER, state, NOW).keep, [id], id)
  // The first one is the ledger's own, retained since it started: nothing to do.
  assert.deepEqual(keepOpenPlan([live(CHAIN[0], { keptOpen: true })], LEDGER, state, NOW), { keep: [], lookup: [], retained: [CHAIN[0]] })
})

test('Compleat chain: the live dispatch is found by following followUpOf with worker-show, then kept once', async () => {
  const calls: string[][] = []
  const state = newKeepState()
  const out = await keepLeadsOpen(fakeOrca(calls), [live(CHAIN[6])], LEDGER, state, NOW)
  assert.deepEqual(out, { kept: [CHAIN[6]], warnings: [] })
  assert.deepEqual(calls.filter((c) => c[1] === 'worker-show').map((c) => c[3]), [CHAIN[6], CHAIN[5], CHAIN[4], CHAIN[3], CHAIN[2], CHAIN[1]])
  assert.deepEqual(calls.at(-1), ['orchestration', 'worker-keep-open', '--dispatch', CHAIN[6]])
  // The next refresh sees nothing to do, and asks Orca nothing.
  calls.length = 0
  assert.deepEqual(await keepLeadsOpen(fakeOrca(calls), [live(CHAIN[6])], LEDGER, state, NOW + 60_000), { kept: [], warnings: [] })
  assert.deepEqual(calls, [])
  // Even when Orca's lineage still says it is not retained (it has not been re-read yet).
  assert.deepEqual(await keepLeadsOpen(fakeOrca(calls), [live(CHAIN[6])], LEDGER, state, NOW + 120_000), { kept: [], warnings: [] })
  assert.deepEqual(calls, [])
})

test('a lead the ledger names directly, by links or restoredAs, needs no lookup', () => {
  const ledger: LeadLedger = {
    old: record('old', { restoredAs: 'ctx_new', links: ['old', 'ctx_new'] }),
    ctx_new: record('ctx_new', { links: ['old', 'ctx_new'] }),
    ctx_third: record('ctx_x', { links: ['ctx_x', 'ctx_third'] })
  }
  const plan = keepOpenPlan([live('ctx_new'), live('ctx_third')], ledger, newKeepState(), NOW)
  assert.deepEqual(plan, { keep: ['ctx_new', 'ctx_third'], lookup: [], retained: [] })
})

test('never a worker that is no lead: not kept, and its follow-up chain read once', async () => {
  const calls: string[][] = []
  const state = newKeepState()
  const workers = [live('ctx_worker'), live('ctx_helper'), live('ctx_followup_of_worker')]
  const followUpOf = new Map<string, string | null>([['ctx_followup_of_worker', 'ctx_worker']])
  const out = await keepLeadsOpen(fakeOrca(calls, followUpOf), workers, LEDGER, state, NOW)
  assert.deepEqual(out, { kept: [], warnings: [] })
  assert.deepEqual(keeps(calls), [])
  const shows = calls.length
  await keepLeadsOpen(fakeOrca(calls, followUpOf), workers, LEDGER, state, NOW + 60_000)
  assert.equal(calls.length, shows, 'the answers are remembered: no second worker-show')
})

test('a follow-up whose chain loops is no lead', () => {
  const state = newKeepState()
  state.followUpOf = new Map([['a', 'b'], ['b', 'a']])
  assert.deepEqual(keepOpenPlan([live('a')], LEDGER, state, NOW), { keep: [], lookup: [], retained: [] })
})

test('a dispatch already retained is left alone, and its later release is not undone', async () => {
  const calls: string[][] = []
  const state = newKeepState()
  assert.deepEqual(await keepLeadsOpen(fakeOrca(calls), [live(CHAIN[0], { keptOpen: true })], LEDGER, state, NOW), { kept: [], warnings: [] })
  assert.deepEqual(calls, [])
  // The user ran worker-release on it: not retained any more, same dispatch, terminal still there for a moment.
  assert.deepEqual(await keepLeadsOpen(fakeOrca(calls), [live(CHAIN[0])], LEDGER, state, NOW + 60_000), { kept: [], warnings: [] })
  assert.deepEqual(calls, [])
})

test('a lead whose release was asked for, or whose terminal is not Orca\'s, is not keepable', () => {
  const state = newKeepState()
  state.followUpOf = new Map(FOLLOW_UP_OF)
  assert.deepEqual(keepOpenPlan([live(CHAIN[3], { keepable: false }), live(CHAIN[4], { keepable: undefined })], LEDGER, state, NOW), { keep: [], lookup: [], retained: [] })
})

test('a failed keep-open is a warning, retried after a growing wait, not every refresh', async () => {
  const calls: string[][] = []
  const state = newKeepState()
  state.followUpOf = new Map(FOLLOW_UP_OF)
  const dispatch = live(CHAIN[2])
  let out = await keepLeadsOpen(fakeOrca(calls, FOLLOW_UP_OF, { keep: true }), [dispatch], LEDGER, state, NOW)
  assert.deepEqual(out, { kept: [], warnings: [`Could not keep ${CHAIN[2]} open: Orca is busy`] })
  assert.equal(keeps(calls).length, 1)
  // Refreshes inside the wait ask nothing.
  out = await keepLeadsOpen(fakeOrca(calls, FOLLOW_UP_OF, { keep: true }), [dispatch], LEDGER, state, NOW + RETRY_MS - 1)
  assert.deepEqual(out, { kept: [], warnings: [] })
  assert.equal(keeps(calls).length, 1)
  // After it: tried again, fails again, and the wait doubles.
  out = await keepLeadsOpen(fakeOrca(calls, FOLLOW_UP_OF, { keep: true }), [dispatch], LEDGER, state, NOW + RETRY_MS)
  assert.equal(out.warnings.length, 1)
  assert.equal(keeps(calls).length, 2)
  assert.deepEqual(keepOpenPlan([dispatch], LEDGER, state, NOW + RETRY_MS + 2 * RETRY_MS - 1).keep, [])
  assert.deepEqual(keepOpenPlan([dispatch], LEDGER, state, NOW + RETRY_MS + 2 * RETRY_MS).keep, [CHAIN[2]])
  // It works at last, and is never asked again.
  out = await keepLeadsOpen(fakeOrca(calls), [dispatch], LEDGER, state, NOW + 10 * RETRY_MS)
  assert.deepEqual(out, { kept: [CHAIN[2]], warnings: [] })
  assert.equal(keeps(calls).length, 3)
  await keepLeadsOpen(fakeOrca(calls), [dispatch], LEDGER, state, NOW + 100 * RETRY_MS)
  assert.equal(keeps(calls).length, 3)
})

test('the wait is capped', () => {
  const state = newKeepState()
  state.followUpOf = new Map(FOLLOW_UP_OF)
  state.retry.set(`keep:${CHAIN[1]}`, { at: NOW, failures: 30 })
  assert.deepEqual(keepOpenPlan([live(CHAIN[1])], LEDGER, state, NOW + RETRY_CAP_MS - 1).keep, [])
  assert.deepEqual(keepOpenPlan([live(CHAIN[1])], LEDGER, state, NOW + RETRY_CAP_MS).keep, [CHAIN[1]])
})

test('a worker-show that fails is a warning too, and waits before the next try', async () => {
  const calls: string[][] = []
  const state = newKeepState()
  const out = await keepLeadsOpen(fakeOrca(calls, FOLLOW_UP_OF, { show: true }), [live(CHAIN[6])], LEDGER, state, NOW)
  assert.deepEqual(out, { kept: [], warnings: [`Could not tell whether ${CHAIN[6]} follows up a lead: worker-show failed`] })
  assert.deepEqual(keeps(calls), [])
  const again = await keepLeadsOpen(fakeOrca(calls, FOLLOW_UP_OF, { show: true }), [live(CHAIN[6])], LEDGER, state, NOW + 1_000)
  assert.deepEqual(again, { kept: [], warnings: [] })
  assert.equal(calls.length, 1)
  assert.deepEqual(await keepLeadsOpen(fakeOrca(calls), [live(CHAIN[6])], LEDGER, state, NOW + RETRY_MS), { kept: [CHAIN[6]], warnings: [] })
})

test('a chain longer than a pass may read is finished by the next pass', async () => {
  const long = ['lead0', ...Array.from({ length: MAX_LOOKUPS + 3 }, (_, i) => `f${i + 1}`)]
  const followUpOf = new Map<string, string | null>(long.map((id, i) => [id, i ? long[i - 1] : null]))
  const ledger: LeadLedger = { lead0: record('lead0') }
  const calls: string[][] = []
  const state = newKeepState()
  const tip = live(long.at(-1)!)
  assert.deepEqual(await keepLeadsOpen(fakeOrca(calls, followUpOf), [tip], ledger, state, NOW), { kept: [], warnings: [] })
  assert.equal(calls.length, MAX_LOOKUPS)
  assert.deepEqual(await keepLeadsOpen(fakeOrca(calls, followUpOf), [tip], ledger, state, NOW + 60_000), { kept: [tip.dispatchId], warnings: [] })
})

test('it only ever runs worker-show and worker-keep-open', async () => {
  const calls: string[][] = []
  await keepLeadsOpen(fakeOrca(calls), CHAIN.map((id) => live(id)), LEDGER, newKeepState(), NOW)
  assert.deepEqual([...new Set(calls.map((c) => c[1]))].sort(), ['worker-keep-open', 'worker-show'])
  assert.equal(keeps(calls).length, CHAIN.length)
})

test('the lineage marks a live dispatch keepable only when its terminal is Orca\'s, unretained, with no release asked for', async () => {
  const { loadLineage } = await import('./coordinators.ts')
  const row = (n: string, resource: object | null, terminalState = 'active') => ({ dispatchId: `ctx_${n}`, taskId: `task_${n}`, agentTerminalHandle: `term_${n}`, workerState: 'ready', terminalState, resource, projection: { parent: null } })
  const own = { ownershipState: 'owned', releaseState: 'not_requested', retainedReason: null }
  const workers = [
    row('reopened', own),
    row('retained', { ...own, releaseState: 'retained', retainedReason: 'user_requested' }, 'retained'),
    row('releasing', { ...own, releaseState: 'requested' }),
    row('external', { ownershipState: 'external', releaseState: 'not_requested', retainedReason: 'external_terminal' }, 'retained'),
    row('noresource', null)
  ]
  const run = async (args: string[]) => {
    if (args[0] === 'terminal' && args[1] === 'list') return { terminals: workers.map((w, i) => ({ handle: w.agentTerminalHandle, tabId: 'p', leafId: `l${i}` })).concat([{ handle: 'term_coord', tabId: 'p', leafId: 'coord' }]) }
    if (args[1] === 'run-list') return { runs: [{ id: 'run_1', coordinator_handle: 'term_coord' }] }
    if (args[1] === 'worker-list') return { workers }
    throw new Error(`unexpected ${args.join(' ')}`)
  }
  const lineage = await loadLineage(run, 1_000_000, true)
  const byDispatch = Object.fromEntries([...lineage.attemptOf!.values()].map((a) => [a.dispatchId, [a.keptOpen, a.keepable]]))
  assert.deepEqual(byDispatch, { ctx_reopened: [false, true], ctx_retained: [true, false], ctx_releasing: [false, false], ctx_external: [false, false], ctx_noresource: [false, false] })
})
