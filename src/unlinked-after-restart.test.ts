// After a computer restart (2026-12-09 10:42 CET, the bounti coordinator's run run_535f116edd5c):
// Orca restores every pane with a new terminal handle, its recovery fails each live lead's dispatch,
// and the run stays bound to the coordinator's old, closed terminal. These replay the real shapes:
//   - the coordinator's conversation resumed in a new pane (e65aea05…, term_18f4918d…) while the run
//     is bound to term_f25c19ed…; Relink and Restore from the new terminal were refused
//     (consumer_fenced) until the coordinator took its run back;
//   - a lead whose task settled before the restart (ctx_ff36c18e47bb "Fill Shifts by employee":
//     worker succeeded, stage settled, terminal retained) back in the SAME pane (46326e8c…:6c37a19e…)
//     with a new handle: no longer "Unlinked · task completed", a normal settled row;
//   - a lead failed by recovery (ctx_d48193cf88ec: failed, process_exited, its task ready again): relinked.
import { assert, test } from 'orca/testing'
import { assignCoordinators, loadLineage, samePane } from './coordinators.ts'
import { classifyUnlinked, clearRetaken, keptRelinks, placeAll, relinkDecision, restoreLead, unlinkedCandidates, type DispatchFact, type FoundLead, type LeadLedger, type LeadRecord, type RelinkMemory } from './lost-leads.ts'
import { liveProbes, markStale, withUnlinked } from './worker.ts'
import { clearHeldRestores, emptyUi, render, type RowStatus } from './view.ts'
import type { AgentInfo, AgentSummary, Snapshot, WorkspaceRow } from './protocol.ts'

const RUN = 'run_535f116edd5c'
const OLD_COORD = 'term_f25c19ed-17c2-484e-83c4-03fc86e209cd'
const NEW_COORD = 'term_18f4918d-d6b0-4a83-b84e-e22766e0102f'
const OLD_COORD_PANE = 'c3f4a831-ba90-499b-bf9f-da556412c5f0:051f1304-ce30-40d6-84aa-92869e977152'
const NEW_COORD_PANE = 'e65aea05-4fe4-4812-8373-3d58e6975dec:a97b3314-4ad4-4c2c-9537-d52b6d6d4ca6'
const SETTLED = { dispatchId: 'ctx_ff36c18e47bb', taskId: 'task_6b710ccaf0ba', oldHandle: 'term_7165676d-fc38-484c-ad77-a76c77ed83f4', newHandle: 'term_cbc474c5-4d6e-4d4a-b622-8d6e14e8ae04', pane: '46326e8c-3842-42dd-bb9f-0ba14b0288e5:6c37a19e-e1b6-4565-b957-dd8ee83552f7' }
const FAILED = { dispatchId: 'ctx_d48193cf88ec', taskId: 'task_e50d79982b18', oldHandle: 'term_d48-old', newHandle: 'term_d48-new', pane: 'tab-d48:leaf-d48' }
const SESSION = '3763f0a8-0f2e-47f0-893c-bbdf04fdac3b'
const TODAY = '2026-12-09'

/** `worker-list --run <id> --full` rows as Orca printed them after the restart. */
const fullRow = (w: typeof SETTLED, state: 'succeeded' | 'failed', detail: 'settled' | 'process_exited') => ({
  dispatchId: w.dispatchId, taskId: w.taskId, runId: RUN, workerState: state, dispatchStatus: state === 'succeeded' ? 'completed' : 'failed',
  agentTerminalHandle: w.oldHandle, terminalState: 'retained',
  resource: { ownershipState: 'owned', releaseState: 'retained', retainedReason: 'user_requested' },
  projection: { parent: null, stage: { worker: state, dispatch: state === 'succeeded' ? 'completed' : 'failed', detail } }
})
const term = (handle: string, pane: string) => ({ handle, tabId: pane.split(':')[0], leafId: pane.split(':')[1] })

/** A fake `orca` for loadLineage: the restored panes, the run bound to the closed terminal, and each dispatch's assigned pane. */
function restartedOrca(opts: { coordinator?: string; settledPane?: string } = {}) {
  const calls: string[][] = []
  const run = async (args: string[]) => {
    calls.push(args)
    if (args[0] === 'terminal' && args[1] === 'list') return { terminals: [term(NEW_COORD, NEW_COORD_PANE), term(SETTLED.newHandle, opts.settledPane ?? SETTLED.pane), term(FAILED.newHandle, FAILED.pane)] }
    if (args[1] === 'run-list') return { runs: [{ id: RUN, coordinator_handle: opts.coordinator ?? OLD_COORD }] }
    if (args[1] === 'worker-list') return { workers: [fullRow(SETTLED, 'succeeded', 'settled'), fullRow(FAILED, 'failed', 'process_exited')] }
    if (args[1] === 'worker-show') {
      const id = args[args.indexOf('--dispatch') + 1]
      return { dispatch: { id, assigneePaneKey: id === SETTLED.dispatchId ? SETTLED.pane : FAILED.pane } }
    }
    if (args[0] === 'terminal' && args[1] === 'show') throw new Error('terminal not found')
    throw new Error(`unexpected ${args.join(' ')}`)
  }
  return { run, calls }
}

const summary = (over: Partial<AgentSummary> = {}): AgentSummary => ({
  title: 'Fill Shifts by employee', about: 'BOU-4363.', glance: '', goal: '', since: 'PR opened', needs: { type: 'none', ask: '', options: [] }, effort: 'quick', priority: 'P2', role: 'lead', updatedAt: 1, ...over
})
const agentOf = (paneKey: string, title: string, over: Partial<AgentInfo> = {}): AgentInfo => ({
  paneKey, title, state: 'done', agentType: 'claude', summary: summary({ title }), workingMode: null, coordinator: 'you', leadPane: null, parentPane: null, orcaSession: `s-${paneKey}`, dispatch: null, terminal: null, question: null, live: true, ...over
})
const rowOf = (id: string, agents: AgentInfo[]): WorkspaceRow => ({
  id, name: id, branch: id, repo: 'mono', path: `/w/mono/${id}`, main: false, agents, state: 'done', priority: null, card: null, parentId: null,
  liveTerminals: 1, pinned: false, unread: false, active: false, workspaceStatus: null, lastActivityAt: 0, createdAt: 0, pr: null
})
const coordinators = [{ key: 'bounti', name: 'bounti', repos: ['mono'], about: '', dir: '/c/bounti', workspaceId: null,
  sessions: { version: 1 as const, current: 'm', members: [{ id: 'm', workspaceId: 'ws', orcaSession: SESSION, agentType: 'claude', title: 'bounti', paneKey: NEW_COORD_PANE, terminals: [OLD_COORD, 'term_1ac75815', NEW_COORD], bindings: [{ terminal: NEW_COORD, paneKey: NEW_COORD_PANE, orcaSession: SESSION }] }] } }]
const entry = (w: typeof SETTLED, over: Partial<LeadRecord> = {}): LeadRecord => ({
  dispatchId: w.dispatchId, runId: RUN, taskId: w.taskId, coordinator: 'bounti', coordinatorHandle: OLD_COORD, coordinatorPane: OLD_COORD_PANE,
  title: w === SETTLED ? 'Fill Shifts by employee' : 'Position types', agentType: 'claude', path: `/w/mono/${w === SETTLED ? 'shifts' : 'positions'}`,
  paneKey: w.pane, orcaSession: `s-${w.pane}`, seen: TODAY, conversation: { agent: 'claude', id: `conv-${w.dispatchId}` }, ...over
})
const ledger: LeadLedger = { [SETTLED.dispatchId]: entry(SETTLED), [FAILED.dispatchId]: entry(FAILED) }
const conversationOf = (a: AgentInfo) => ({ agent: 'claude', id: a.paneKey === SETTLED.pane ? `conv-${SETTLED.dispatchId}` : `conv-${FAILED.dispatchId}` })

/** The rows after the restart: the settled lead and the failed one, each live in its restored pane. */
function rowsAfter(lineage: Awaited<ReturnType<typeof loadLineage>>) {
  return assignCoordinators([rowOf('shifts', [agentOf(SETTLED.pane, 'Fill Shifts by employee')]), rowOf('positions', [agentOf(FAILED.pane, 'Position types')])], coordinators, lineage)
}

// ---------- C: a lead in its assigned pane keeps its dispatch ----------

test("pane keys: Orca's equivalence is the same leaf", () => {
  assert.ok(samePane(SETTLED.pane, SETTLED.pane))
  assert.ok(samePane(`other-tab:${SETTLED.pane.split(':')[1]}`, SETTLED.pane), 'a restored pane in another tab keeps its leaf')
  assert.ok(!samePane('46326e8c:other-leaf', SETTLED.pane))
  assert.ok(!samePane(null, SETTLED.pane))
})

test('after a restart, a lead whose task settled before it, back in its pane with a new handle, keeps its settled dispatch: no Unlinked badge, Remove offered', async () => {
  const { run, calls } = restartedOrca()
  const lineage = await loadLineage(run, 1_000_000, true)
  assert.equal(lineage.dispatchOf?.get(SETTLED.pane), 'settled', 'matched by the pane its dispatch was assigned to')
  assert.equal(lineage.dispatchIdOf?.get(SETTLED.pane), SETTLED.dispatchId)
  assert.deepEqual({ ...lineage.attemptOf?.get(SETTLED.pane) }, { dispatchId: SETTLED.dispatchId, runId: RUN, taskId: SETTLED.taskId, keptOpen: true, keepable: false, parentTask: null })
  assert.ok(!lineage.attemptOf?.has(FAILED.pane), 'a dispatch failed by recovery is not matched by pane: that lead is relinked')
  const shows = calls.filter((c) => c[1] === 'worker-show').map((c) => c[3])
  assert.deepEqual(shows, [SETTLED.dispatchId], 'only the settled dispatch with a gone handle is looked up')
  await loadLineage(run, 1_000_000, true)
  assert.equal(calls.filter((c) => c[1] === 'worker-show').length, 1, 'the assigned pane is read once')

  const rows = rowsAfter(lineage)
  const settled = rows[0].agents[0]
  assert.equal(settled.dispatch, 'settled')
  assert.equal(settled.terminal, SETTLED.newHandle)
  const candidates = unlinkedCandidates(liveProbes(rows, lineage.attemptOf, conversationOf), ledger, lineage.attemptOf)
  assert.deepEqual(candidates.map((c) => c.entry.dispatchId), [FAILED.dispatchId], 'the settled lead is no unlinked candidate; the failed one is')

  const snap: Snapshot = { rows: [rows[0]], source: 'cli', capacity: null, ready: true, coordinators: [{ key: 'bounti', name: 'bounti', repos: ['mono'], workspaceId: null, session: null }] }
  const { main } = render(snap, emptyUi())
  assert.ok(!main.includes('Unlinked'), 'no Unlinked badge')
  assert.match(main, /<button class="act" data-remove="shifts" data-target="agent:[^"]+">remove<\/button>/, 'Remove worktree still offered, as before the restart')
})

test('the same lead before this change: matched by handle only, it became "Unlinked · task completed"', async () => {
  // What the sidebar showed this morning, for contrast: no dispatch on its pane, so classifyUnlinked judged its settled task.
  const fact: DispatchFact = { state: 'succeeded', stage: 'settled', status: 'completed', assignee: SETTLED.oldHandle, taskId: SETTLED.taskId, runId: RUN, lastError: null, latestOfTask: SETTLED.dispatchId }
  const probe = liveProbes([rowOf('shifts', [agentOf(SETTLED.pane, 'Fill Shifts by employee', { coordinator: 'bounti', terminal: SETTLED.newHandle })])], new Map(), conversationOf)
  const [u] = classifyUnlinked(unlinkedCandidates(probe, ledger, new Map()), { facts: new Map([[SETTLED.dispatchId, fact]]), tasks: new Map([[RUN, [{ id: SETTLED.taskId, status: 'completed' }]]]), live: new Map([[NEW_COORD, NEW_COORD_PANE], [SETTLED.newHandle, SETTLED.pane]]), runs: [{ id: RUN, terminal: OLD_COORD }], ledger, coordinators, memory: new Map(), nameOf: () => 'bounti' })
  assert.equal(u.unlinked.label, 'Unlinked · task completed')
})

test('a restored pane in a new tab still matches by its leaf', async () => {
  const moved = `fresh-tab:${SETTLED.pane.split(':')[1]}`
  const lineage = await loadLineage(restartedOrca({ settledPane: moved }).run, 1_000_000, true)
  assert.equal(lineage.dispatchOf?.get(moved), 'settled')
})

// ---------- the dead lead still relinks; B: once its coordinator takes the run back, at once ----------

const failedFact: DispatchFact = { state: 'failed', stage: 'process_exited', status: 'failed', assignee: FAILED.oldHandle, taskId: FAILED.taskId, runId: RUN, lastError: 'The assigned worker terminal is no longer live after orchestration recovery.', latestOfTask: FAILED.dispatchId }

function classifyFailed(runTerminal: string, memory: Map<string, RelinkMemory>, facts = new Map<string, DispatchFact | null>([[FAILED.dispatchId, failedFact]])) {
  const live = new Map([[NEW_COORD, NEW_COORD_PANE], [SETTLED.newHandle, SETTLED.pane], [FAILED.newHandle, FAILED.pane]])
  const probes = liveProbes([rowOf('positions', [agentOf(FAILED.pane, 'Position types', { coordinator: 'bounti', terminal: FAILED.newHandle })])], new Map(), conversationOf)
  return classifyUnlinked(unlinkedCandidates(probes, ledger, new Map()), { facts, tasks: new Map([[RUN, [{ id: FAILED.taskId, status: 'ready' }]]]), live, runs: [{ id: RUN, terminal: runTerminal }], ledger, coordinators, memory, nameOf: () => 'bounti', now: 10_000_000 })
}

test('a lead failed by recovery is still relinked, from the coordinator terminal; refused while the run sits on the closed one', () => {
  const [u] = classifyFailed(OLD_COORD, new Map())
  assert.equal(u.link, 'dead')
  assert.equal(u.movedOn, null, 'its task is ready again: nothing moved on')
  assert.equal(u.sender, NEW_COORD, "the live terminal of the coordinator session that ran the run")
  assert.deepEqual(u.decision, { relink: true })
})

test('B: a "run lost" wait ends as soon as the run is on a live coordinator terminal again, and the lead relinks at once', () => {
  const memory = new Map<string, RelinkMemory>([[`claude:conv-${FAILED.dispatchId}`, { failures: 1, at: 9_990_000, sender: NEW_COORD, code: 'consumer_fenced', error: 'bounti does not hold this lead\'s run', runId: RUN, runHandle: OLD_COORD }]])
  const [fenced] = classifyFailed(OLD_COORD, memory)
  assert.equal(fenced.unlinked.label, 'Unlinked · run lost')
  assert.deepEqual(clearRetaken(memory, [{ id: RUN, terminal: OLD_COORD }], new Map([[NEW_COORD, NEW_COORD_PANE]])), [], 'still on the closed terminal: the wait stays')
  assert.deepEqual(clearRetaken(memory, [{ id: RUN, terminal: 'term_elsewhere' }], new Map([[NEW_COORD, NEW_COORD_PANE]])), [], 'moved to a terminal that is not live: the wait stays')
  assert.deepEqual(clearRetaken(memory, [{ id: RUN, terminal: NEW_COORD }], new Map([[NEW_COORD, NEW_COORD_PANE]])), [`claude:conv-${FAILED.dispatchId}`])
  const [again] = classifyFailed(NEW_COORD, memory)
  assert.deepEqual(again.decision, { relink: true }, 'relinked now, not after relinkBackoffMs')
  assert.equal(again.sender, NEW_COORD)
  // Other failures keep their wait: only "run lost" is about the run.
  const other = new Map<string, RelinkMemory>([['k', { failures: 1, at: 9_990_000, sender: NEW_COORD, code: 'failed', error: 'x', runId: RUN, runHandle: OLD_COORD }]])
  assert.deepEqual(clearRetaken(other, [{ id: RUN, terminal: NEW_COORD }], new Map([[NEW_COORD, NEW_COORD_PANE]])), [])
  assert.deepEqual(relinkDecision({ running: true, idle: true, link: 'dead', movedOn: null, sender: NEW_COORD, memory: other.get('k') }, 10_000_000), { relink: false, reason: 'failed' })
})

test('relink memory survives a plugin restart: settled attempts within the longest wait are kept, in-flight ones are not', () => {
  const kept = keptRelinks([
    ['fenced', { failures: 1, at: 10_000_000, sender: NEW_COORD, code: 'consumer_fenced', error: 'x', runId: RUN, runHandle: OLD_COORD }],
    ['flying', { failures: 0, at: 0, sender: null, code: '', error: '', inFlight: true }],
    ['old', { failures: 3, at: 10_000_000 - 3 * 3_600_000, sender: NEW_COORD, code: 'failed', error: 'x' }]
  ], 10_000_000 + 60_000)
  assert.deepEqual(Object.keys(kept), ['fenced'])
})

// ---------- D: no linked/Unlinked flip across a relink attempt ----------

test('D: across a relink attempt the row keeps a label until Orca is read again; it never looks linked in between', () => {
  const key = `claude:conv-${FAILED.dispatchId}`
  const facts = new Map<string, { fact: DispatchFact | null; at: number }>([[FAILED.dispatchId, { fact: failedFact, at: 9_000_000 }]])
  const memory = new Map<string, RelinkMemory>()
  const factsNow = () => new Map([...facts].map(([id, f]) => [id, f.fact]))
  const labelNow = () => {
    const [u] = classifyFailed(OLD_COORD, memory, factsNow())
    return u ? withUnlinked([rowOf('positions', [agentOf(FAILED.pane, 'Position types', { coordinator: 'bounti', terminal: FAILED.newHandle })])], [u])[0].agents[0].unlinked?.label ?? 'linked' : 'linked'
  }
  const labels = [labelNow()]
  memory.set(key, { failures: 0, at: 0, sender: null, code: '', error: '', inFlight: true })
  labels.push(labelNow())
  // Orca refuses (consumer_fenced): the attempt ends, its fact is marked stale for a re-read, not dropped.
  memory.set(key, { failures: 1, at: 9_999_000, sender: NEW_COORD, code: 'consumer_fenced', error: 'refused', runId: RUN, runHandle: OLD_COORD })
  markStale(facts, FAILED.dispatchId)
  assert.equal(facts.get(FAILED.dispatchId)?.at, 0, 'read again at the next refresh')
  labels.push(labelNow())
  // The re-read returns the same fact.
  facts.set(FAILED.dispatchId, { fact: failedFact, at: 10_000_000 })
  labels.push(labelNow())
  assert.deepEqual(labels, ['Relinking…', 'Relinking…', 'Unlinked · run lost', 'Unlinked · run lost'])
  assert.ok(!labels.includes('linked'))
})

// ---------- Restore after a restart ----------

const lostFound = (): FoundLead => ({ dispatchId: 'ctx_3cf8ff3524bc', runId: RUN, taskId: 'task_2ec2db9f3b68', title: 'Add Position types to the other target pickers', agentType: 'claude', worktreeId: 'ws::/w/mono/position-types', path: '/w/mono/position-types', lostAt: 1, cause: 'restart', paneKey: 'gone-tab:gone-leaf', orcaSession: 's-gone' })
/** Orca's `send` to a dead dispatch: refused unless it comes from the run's coordinator terminal. */
function restoreOrca(runTerminal: () => string) {
  const sent: string[] = []
  const run = async (args: string[]) => {
    if (args[1] === 'send') {
      const from = args[args.indexOf('--from') + 1]
      if (from !== runTerminal()) throw Object.assign(new Error('consumer is fenced for this run'), { code: 'consumer_fenced' })
      sent.push(from)
      return { dispatchId: 'ctx_restored', taskId: 'task_restored', terminal: 'term_restored', delivery: 'reopened', state: 'ready' }
    }
    if (args[1] === 'worker-keep-open' || args[1] === 'task-update') return {}
    throw new Error(`unexpected ${args.join(' ')}`)
  }
  return { run, sent }
}

test('Restore after a restart: refused while the coordinator lost its run, offered again and succeeding at once after it takes the run back', async () => {
  const restoredLedger: LeadLedger = { [lostFound().dispatchId]: entry(FAILED, { dispatchId: lostFound().dispatchId, taskId: lostFound().taskId }) }
  const live = new Map([[NEW_COORD, NEW_COORD_PANE]])
  let runTerminal = OLD_COORD
  const ctx = () => ({ ledger: restoredLedger, owners: {}, coordinators, runs: [{ id: RUN, terminal: runTerminal }], live })
  const before = placeAll([lostFound()], ctx())[0]
  assert.equal(before.sender, NEW_COORD, 'a sender is offered: the coordinator session is live')
  assert.equal(before.runHeld, undefined, 'but Orca still has the run on the closed terminal')
  const orca = restoreOrca(() => runTerminal)
  const refused = await restoreLead(orca.run, before, before.sender!, 'bounti')
  assert.equal(refused.code, 'unbound')

  // The panel: the row and Restore all show the refusal, remembered until the run is held.
  const status = new Map<string, RowStatus>([
    [`agent:lost:${before.dispatchId}`, { text: 'Coordinator lost its run', tone: 'bad', untilHeld: [before.dispatchId] }],
    ['restore:bounti', { text: 'Not all restored', tone: 'bad', untilHeld: [before.dispatchId] }],
    ['agent:lost:other', { text: 'No room', tone: 'bad' }]
  ])
  assert.equal(clearHeldRestores(status, [before]), false, 'nothing changes while the run is lost')
  assert.equal(status.size, 3)

  // The coordinator's session hook takes the run back (run-use from NEW_COORD).
  runTerminal = NEW_COORD
  const after = placeAll([lostFound()], ctx())[0]
  assert.equal(after.runHeld, true)
  assert.equal(clearHeldRestores(status, [after]), true)
  assert.deepEqual([...status.keys()], ['agent:lost:other'], 'Restore is offered again at once; an unrelated failure stays')
  const snap: Snapshot = { rows: [], source: 'cli', capacity: null, ready: true, coordinators: [{ key: 'bounti', name: 'bounti', repos: ['mono'], workspaceId: null, session: null }], lostLeads: [after] }
  assert.match(render(snap, { ...emptyUi(), status }).main, /Asleep · Restore/)
  const restored = await restoreLead(orca.run, after, after.sender!, 'bounti')
  assert.equal(restored.ok, true)
  assert.deepEqual(orca.sent, [NEW_COORD])
})

test('D: after a plugin restart, before Orca is read, a lead whose last relink failed keeps its label (from the kept memory)', () => {
  const memory = new Map(Object.entries(keptRelinks([[`claude:conv-${FAILED.dispatchId}`, { failures: 1, at: 9_999_000, sender: NEW_COORD, code: 'consumer_fenced', error: 'refused', runId: RUN, runHandle: OLD_COORD }]], 10_000_000)))
  const [u] = classifyFailed(OLD_COORD, memory, new Map())
  assert.equal(u.unlinked.label, 'Unlinked · run lost', 'not shown as linked while facts load')
  assert.deepEqual(u.decision, { relink: false, reason: 'fenced' }, 'and nothing is mailed until Orca is read')
  assert.equal(classifyFailed(OLD_COORD, new Map(), new Map()).length, 0, 'with no memory, an unread candidate waits for its facts, as before')
})
