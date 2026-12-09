// Restore after a computer restart when Orca refuses the follow-up with worker_unverifiable.
// The real case (2026-12-09 10:42 CET, the bounti coordinator's run run_535f116edd5c): leads
// ctx_b2beb73812e8, ctx_2995e69e239d and ctx_3cf8ff3524bc were failed at boot by Orca's recovery
// ("The assigned worker terminal is no longer live after orchestration recovery"), their terminal
// resources owned/retained/user_requested with a pre-reboot process incarnation; mail to them from the
// bounti coordinator, which holds the run, is refused: worker_unverifiable. The machine booted at
// 09:42:01Z, Orca failed the dispatch at 09:42:51Z (50 s AFTER the boot), and it was started on
// 2026-11-30 (`worker-show --full` of ctx_b2beb73812e8). So the start is what a reboot is read from.
import { assert, test } from 'orca/testing'
import {
  classifyUnlinked, failureReason, factOf, findLostLeads, markResumedUnlinked, orcaTime, ownRestored, parseBoottime, rebootedSince, refusedAfterReboot, relinkDecision, relinkLead, restartCandidates,
  restoreByResume, restoreLead, resumedUnlinkedNote, startedAtOf, unlinkedCandidates, unlinkedWords, type DispatchFact, type LeadLedger, type LeadRecord, type LiveProbe, type ShownWorker
} from './lost-leads.ts'
import { unlinkedMark } from './view.ts'
import type { LostLead, RestoreOutcome } from './protocol.ts'

const REFUSAL = "Orca cannot tell whether Dispatch ctx_b2beb73812e8's worker still runs (its process is unverifiable), so it starts no second one. Send again once worker-show reads it, or start a new worker if it stays unreadable. No effects were applied."
const unverifiable = () => Object.assign(new Error(REFUSAL), { code: 'worker_unverifiable' })
const BOOT = parseBoottime('{ sec = 1796809321, usec = 118918 } Wed Dec  9 10:42:01 2026')!
const CONVERSATION = { agent: 'claude', id: '698b3bb8-42d0-4a8c-ba79-576db9a51691' }
const WORKTREE = 'd7573291-9879-4670-a2c1-cc275240ea65::/Users/cagatay/orca/coordinators/bounti'

/** worker-show --full of ctx_b2beb73812e8, the fields this reads. */
const SHOWN: ShownWorker = {
  dispatch: { id: 'ctx_b2beb73812e8', runId: 'run_535f116edd5c', taskId: 'task_e951c0726948', followUpOf: 'ctx_a2b1f05b1c5e', status: 'failed', lastFailure: 'The assigned worker terminal is no longer live after orchestration recovery.', creatorDispatchId: null,
    dispatchedAt: '2026-11-30 10:48:03', createdAt: '2026-11-30 10:48:03', completedAt: '2026-12-09T09:42:51.464Z' },
  worker: { state: 'abandoned', stage: 'terminal_missing', lastError: 'The assigned worker terminal is no longer live after orchestration recovery.', updatedAt: '2026-12-09T09:42:51.473Z', createdAt: '2026-11-30 10:48:03', worktreeId: WORKTREE, startOptions: { agent: 'claude' } }
}
const lead = (over: Partial<LostLead> = {}): LostLead => ({
  dispatchId: 'ctx_b2beb73812e8', runId: 'run_535f116edd5c', taskId: 'task_e951c0726948', coordinator: 'bounti', title: 'Breitner print and planning builds', agentType: 'claude', worktreeId: WORKTREE,
  path: '/Users/cagatay/orca/coordinators/bounti', repo: 'bounti', lostAt: Date.parse('2026-12-09T09:42:51.473Z'), sender: 'term_18f4918d', startedAt: startedAtOf(SHOWN)!, ...over
})

function orca(receipt: unknown, calls: string[][], fail: Record<string, Error> = {}) {
  return async (args: string[]): Promise<any> => {
    calls.push(args)
    if (fail[args[1]]) throw fail[args[1]]
    return args[1] === 'send' ? receipt : { ok: true }
  }
}

// ---------- the refusal is its own outcome ----------

test('restoreLead and relinkLead: worker_unverifiable is its own outcome code, with Orca’s words', async () => {
  const calls: string[][] = []
  const restored = await restoreLead(orca(null, calls, { send: unverifiable() }), lead(), 'term_18f4918d', 'bounti')
  assert.equal(restored.ok, false)
  assert.equal(restored.code, 'unverifiable')
  assert.equal(restored.error, REFUSAL)
  assert.equal(calls.length, 1, 'nothing else was sent: no keep-open, no task update')
  const relinked = await relinkLead(orca(null, [], { send: unverifiable() }), { dispatchId: 'ctx_b2beb73812e8', runId: 'run_535f116edd5c', taskId: 't', coordinator: 'bounti', agentType: 'claude', terminal: 'term_new' }, 'term_18f4918d', 'bounti')
  assert.equal(relinked.code, 'unverifiable')
  assert.equal(relinked.error, REFUSAL)
  const other = await restoreLead(orca(null, [], { send: Object.assign(new Error('boom'), { code: 'something_else' }) }), lead(), 'term_18f4918d')
  assert.equal(other.code, 'failed', 'any other refusal is unchanged')
})

// ---------- did the machine reboot after the dispatch started ----------

test('boot time: kern.boottime parsed; Orca’s zoneless and ISO timestamps read as UTC', () => {
  assert.equal(BOOT, Date.parse('2026-12-09T09:42:01.118Z'))
  assert.equal(parseBoottime(null), null)
  assert.equal(parseBoottime('garbage'), null)
  assert.equal(orcaTime('2026-11-30 10:48:03'), Date.parse('2026-11-30T10:48:03Z'))
  assert.equal(orcaTime('2026-12-09T09:42:51.464Z'), Date.parse('2026-12-09T09:42:51.464Z'))
  assert.equal(orcaTime('2026-12-09T11:42:51+02:00'), Date.parse('2026-12-09T09:42:51Z'))
  assert.equal(orcaTime('nope'), null)
  assert.equal(orcaTime(undefined), null)
})

test('rebootedSince: the real shape (started before the boot, failed 50 s after it) is a reboot; a dispatch started after the boot is not', () => {
  const real = { startedAt: startedAtOf(SHOWN), endedAt: factOf(SHOWN)!.endedAt }
  assert.equal(real.endedAt! > BOOT, true, 'Orca failed it after the boot: the end cannot be what is compared')
  assert.equal(rebootedSince(BOOT, real), true, 'the worker started on 2026-11-30, before the boot')
  assert.equal(rebootedSince(BOOT, { startedAt: BOOT + 60_000, endedAt: BOOT + 3_600_000 }), false, 'boot older than the dispatch: not a reboot')
  assert.equal(rebootedSince(BOOT, { startedAt: BOOT - 1000, endedAt: BOOT + 1000 }), true)
  assert.equal(rebootedSince(BOOT, { startedAt: null, endedAt: BOOT - 1000 }), true, 'no start known: ended before the boot')
  assert.equal(rebootedSince(BOOT, { startedAt: null, endedAt: BOOT + 1000 }), false)
  assert.equal(rebootedSince(BOOT, {}), false, 'nothing known: not a reboot')
  assert.equal(rebootedSince(null, real), false, 'boot time unreadable: not a reboot')
})

test('startedAt and the fact: read from worker-show, carried on the dispatch fact', () => {
  assert.equal(startedAtOf(SHOWN), Date.parse('2026-11-30T10:48:03Z'))
  assert.equal(startedAtOf({ worker: { createdAt: '2026-11-30 10:48:03' } }), Date.parse('2026-11-30T10:48:03Z'))
  assert.equal(startedAtOf({}), null)
  const fact = factOf(SHOWN)!
  assert.equal(fact.startedAt, Date.parse('2026-11-30T10:48:03Z'))
  assert.equal(fact.endedAt, Date.parse('2026-12-09T09:42:51.464Z'))
})

test('findLostLeads carries when the lead’s worker was started (the retained, restart-abandoned real shape)', async () => {
  const listed = { dispatchId: 'ctx_b2beb73812e8', taskId: 'task_e951c0726948', runId: 'run_535f116edd5c', workerState: 'abandoned', projection: { stage: { detail: 'terminal_missing' } },
    resource: { ownershipState: 'owned', retainedReason: 'user_requested', releaseState: 'retained', worktreeId: WORKTREE, endpointId: 'b17f7d6c' } }
  assert.equal(restartCandidates([listed], {}).length, 1)
  const run = async (args: string[]): Promise<any> => {
    if (args[1] === 'run-list') return { runs: [{ id: 'run_535f116edd5c' }] }
    if (args[1] === 'worker-list') return args.includes('--terminal-state') ? { workers: [listed] } : { workers: [] }
    if (args[1] === 'worker-show') return SHOWN
    if (args[1] === 'task-list') return { tasks: [{ id: 'task_e951c0726948', title: 'Breitner', status: 'ready' }] }
    if (args[1] === 'dispatch-show') return { dispatch: { id: 'ctx_b2beb73812e8' } }
    throw new Error(`unexpected ${args.join(' ')}`)
  }
  const [found] = await findLostLeads(run, {}, new Map(), Date.parse('2026-12-09T10:00:00Z'), () => true)
  assert.equal(found.dispatchId, 'ctx_b2beb73812e8')
  assert.equal(found.startedAt, Date.parse('2026-11-30T10:48:03Z'))
  assert.equal(refusedAfterReboot({ code: 'unverifiable' }, BOOT, { startedAt: found.startedAt, endedAt: found.lostAt }), true)
})

test('refusedAfterReboot: only the unverifiable refusal, and only after a reboot', () => {
  const real = { startedAt: Date.parse('2026-11-30T10:48:03Z'), endedAt: Date.parse('2026-12-09T09:42:51Z') }
  assert.equal(refusedAfterReboot({ code: 'unverifiable' }, BOOT, real), true)
  assert.equal(refusedAfterReboot({ code: 'unbound' }, BOOT, real), false)
  assert.equal(refusedAfterReboot({ code: 'failed' }, BOOT, real), false)
  assert.equal(refusedAfterReboot({ code: 'unverifiable' }, BOOT, { startedAt: BOOT + 1000 }), false, 'not after a reboot: Orca’s refusal stands')
})

// ---------- Restore falls back to plain resume ----------

const refused = (): RestoreOutcome => ({ dispatchId: 'ctx_b2beb73812e8', ok: false, code: 'unverifiable', error: REFUSAL })
const resumed = { terminal: 'term_new', pane: 'tab-new:leaf-new', orcaSession: 'orca-session-new' }

test('restoreByResume: after a reboot the lead’s own conversation is resumed in its worktree and counted restored, not failed', async () => {
  const seen: unknown[] = []
  const { outcome, resumed: got } = await restoreByResume(lead(), refused(), { boot: BOOT, conversation: CONVERSATION, coordinatorName: 'bounti', resume: async (t) => { seen.push(t); return resumed } })
  assert.deepEqual(seen, [{ workspaceId: WORKTREE, agent: 'claude', sessionId: CONVERSATION.id }], 'agent.resume with the saved resume id, in its own worktree')
  assert.equal(outcome.ok, true, 'Restore all counts it as restored: ok, no error, no code')
  assert.equal(outcome.code, undefined)
  assert.equal(outcome.error, undefined)
  assert.equal(outcome.restored, undefined, 'no follow-up dispatch exists: it runs unlinked')
  assert.equal(outcome.note, resumedUnlinkedNote('bounti'))
  assert.match(outcome.note!, /without its coordinator link: Orca could not reopen it after the restart/)
  assert.deepEqual(got, { ...resumed, conversation: CONVERSATION })
  // Restore all: three leads, all restored without a link, is no failed outcome.
  const all = await Promise.all(['ctx_b2beb73812e8', 'ctx_2995e69e239d', 'ctx_3cf8ff3524bc'].map((id) => restoreByResume(lead({ dispatchId: id }), { ...refused(), dispatchId: id }, { boot: BOOT, conversation: CONVERSATION, coordinatorName: 'bounti', resume: async () => resumed })))
  assert.equal(all.filter((r) => !r.outcome.ok).length, 0)
  assert.equal(all.filter((r) => r.outcome.note).length, 3)
})

test('restoreByResume: not after a reboot, without a saved conversation, or for another refusal, the refusal stands and nothing is resumed', async () => {
  let resumes = 0
  const ctx = { boot: BOOT, conversation: CONVERSATION as typeof CONVERSATION | null, coordinatorName: 'bounti', resume: async () => { resumes++; return resumed } }
  const notRebooted = await restoreByResume(lead({ startedAt: BOOT + 60_000 }), refused(), ctx)
  assert.deepEqual(notRebooted.outcome, refused(), 'today’s behaviour and words')
  assert.equal(notRebooted.resumed, undefined)
  assert.deepEqual((await restoreByResume(lead(), refused(), { ...ctx, conversation: null })).outcome, refused(), 'no resume id saved: nothing to resume by')
  assert.deepEqual((await restoreByResume(lead(), refused(), { ...ctx, conversation: { agent: 'codex', id: 'x' } })).outcome, refused(), 'another agent’s conversation is never resumed as this one')
  assert.deepEqual((await restoreByResume(lead(), refused(), { ...ctx, boot: null })).outcome, refused(), 'boot time unreadable')
  const unbound: RestoreOutcome = { dispatchId: 'ctx_b2beb73812e8', ok: false, code: 'unbound', error: 'x' }
  assert.deepEqual((await restoreByResume(lead(), unbound, ctx)).outcome, unbound)
  assert.equal(resumes, 0)
})

test('restoreByResume: a resume that does not work is a failure that says both', async () => {
  const { outcome, resumed: got } = await restoreByResume(lead(), refused(), { boot: BOOT, conversation: CONVERSATION, coordinatorName: 'bounti', resume: async () => { throw new Error('Claude saved no conversation') } })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'failed')
  assert.match(outcome.error!, /Orca refused to reopen it with its coordinator link, and resuming its conversation on its own did not work either: Claude saved no conversation/)
  assert.equal(got, undefined)
})

test('a lead that came back by plain resume is recorded in the ledger and owners, so it shows under its coordinator at once', () => {
  const entry: LeadRecord = { dispatchId: 'ctx_b2beb73812e8', runId: 'run_535f116edd5c', taskId: 'task_e951c0726948', coordinator: 'bounti', coordinatorHandle: 'term_f25c19ed', coordinatorPane: null, title: 'Breitner print and planning builds', agentType: 'claude', path: '/Users/cagatay/orca/coordinators/bounti', paneKey: 'old:pane', orcaSession: 'old-session', seen: '2026-12-02', conversation: CONVERSATION }
  const next = markResumedUnlinked({ [entry.dispatchId]: entry }, lead(), { ...resumed, conversation: CONVERSATION }, '2026-12-09')
  assert.deepEqual(next[entry.dispatchId], { ...entry, paneKey: 'tab-new:leaf-new', orcaSession: 'orca-session-new', seen: '2026-12-09' })
  assert.equal(next[entry.dispatchId].restoredAs, undefined, 'no follow-up dispatch: its relink continues it later')
  const bare = markResumedUnlinked({}, lead(), { pane: null, orcaSession: null, conversation: CONVERSATION }, '2026-12-09')
  assert.equal(bare.ctx_b2beb73812e8.coordinator, 'bounti', 'a lead never seen live still gets an entry')
  assert.deepEqual(bare.ctx_b2beb73812e8.conversation, CONVERSATION)
  const owners = ownRestored({}, 'bounti', [resumed.pane, resumed.orcaSession], '2026-12-09')
  assert.equal(owners['tab-new:leaf-new'].coordinator, 'bounti')
  assert.equal(owners['orca-session-new'].coordinator, 'bounti')
})

// ---------- the unlinked lead's own reason ----------

const memory = (over: Partial<Parameters<typeof relinkDecision>[0]['memory'] & object> = {}) => ({ failures: 1, at: 1_000_000, sender: 'term_18f4918d', code: 'unverifiable', error: REFUSAL, ...over })
const decide = (m: ReturnType<typeof memory> | null, now: number, sender: string | null = 'term_18f4918d') => relinkDecision({ running: true, idle: true, link: 'dead', movedOn: null, sender, memory: m }, now)

test('relink after the refusal: its own reason, retried on the normal backoff, and by a new sender at once', () => {
  assert.equal(failureReason('unverifiable'), 'orca_unverifiable')
  assert.equal(failureReason('consumer_fenced'), 'fenced')
  assert.equal(failureReason('failed'), 'failed')
  assert.deepEqual(decide(memory(), 1_000_000 + 30_000), { relink: false, reason: 'orca_unverifiable' }, 'within the first minute')
  assert.deepEqual(decide(memory({ failures: 2 }), 1_000_000 + 4 * 60_000), { relink: false, reason: 'orca_unverifiable' }, 'then five minutes')
  assert.deepEqual(decide(memory(), 1_000_000 + 60_000), { relink: true }, 'after the wait it tries again: it relinks itself once Orca accepts it')
  assert.deepEqual(decide(memory(), 1_000_000 + 1000, 'term_other'), { relink: true }, 'another coordinator terminal tries at once')
})

test('the row says Orca cannot relink it yet, and an Orca update fixes it; no Reattach', () => {
  const words = unlinkedWords('orca_unverifiable', { coordinator: 'bounti', error: REFUSAL })
  assert.equal(words.label, "Unlinked · Orca can't relink yet")
  assert.match(words.detail, /lost its coordinator link/)
  assert.match(words.detail, /An Orca update fixes it/)
  assert.match(words.detail, /keeps trying/)
  const record: LeadRecord = { dispatchId: 'ctx_b2beb73812e8', runId: 'run_535f116edd5c', taskId: 'task_e951c0726948', coordinator: 'bounti', coordinatorHandle: 'term_f25c19ed', coordinatorPane: null, title: 'Breitner', agentType: 'claude', path: '/w', paneKey: 'tab-new:leaf-new', orcaSession: 'orca-session-new', seen: '2026-12-09', conversation: CONVERSATION }
  const ledger: LeadLedger = { [record.dispatchId]: record }
  const probe: LiveProbe = { paneKey: 'tab-new:leaf-new', terminal: 'term_new', orcaSession: 'orca-session-new', agentType: 'claude', conversation: CONVERSATION, state: 'done', coordinator: 'bounti', title: 'Breitner' }
  const candidates = unlinkedCandidates([probe], ledger, new Map())
  const fact: DispatchFact = { state: 'abandoned', stage: 'terminal_missing', status: 'failed', assignee: 'term_e49174575e8f2dd2e2d1f2558c3328ff', taskId: 'task_e951c0726948', runId: 'run_535f116edd5c', lastError: null, latestOfTask: 'ctx_b2beb73812e8' }
  const key = candidates[0].key
  const at = Date.now()
  const ctx = (m: Map<string, ReturnType<typeof memory>>) => ({ facts: new Map([[record.dispatchId, fact]]), tasks: new Map([['run_535f116edd5c', [{ id: 'task_e951c0726948', status: 'ready' }]]]), live: new Map([['term_18f4918d', 'tab:coord'], ['term_new', 'tab-new:leaf-new']]), runs: [{ id: 'run_535f116edd5c', terminal: 'term_18f4918d' }], ledger, coordinators: [], memory: m, nameOf: () => 'bounti', now: at })
  const [u] = classifyUnlinked(candidates, ctx(new Map([[key, memory({ at })]])))
  assert.equal(u.unlinked.reason, 'orca_unverifiable')
  assert.equal(u.unlinked.label, "Unlinked · Orca can't relink yet")
  assert.equal(u.unlinked.reattach, undefined, 'no Reattach: its task did not move on, and Reattach would hit the same refusal')
  assert.match(unlinkedMark(u.unlinked), /Orca can(?:'|&#39;)t relink yet/, 'the sidebar draws it, warning, with the whole of it on hover')
  assert.match(unlinkedMark(u.unlinked), /class="rstatus unlinked warn"/)
  // Not read yet (the plugin just restarted): the remembered refusal keeps its words.
  const [early] = classifyUnlinked(candidates, { ...ctx(new Map([[key, memory({ at })]])), facts: new Map() })
  assert.equal(early.unlinked.reason, 'orca_unverifiable')
  // Without a refusal on record it relinks, as before.
  assert.equal(classifyUnlinked(candidates, ctx(new Map()))[0].unlinked.reason, 'relinking')
})
