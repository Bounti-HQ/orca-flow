// The 2026-12-10 reboot (kern.boottime 1796895054, 10:30:54 CET), replayed from its real records.
//
// Restore all on the bounti coordinator's four lost leads said "Couldn't restore" with Orca's
// worker_unverifiable words. Orca 1.4.291's runtime passes only allowlisted codes through to its CLI
// (rpc-response.ts mapRuntimeError); worker_unverifiable is not on that list, so the CLI answered
// `{ code: 'runtime_error', message: "Orca cannot tell whether Dispatch ctx_…'s worker still runs …",
// data: { effectsApplied: false } }`, and 0.2.126 read only `code === 'worker_unverifiable'`: the
// refusal fell through to `failed`, and the reboot fallback never ran. The background relink of
// ctx_9dcf0adb48ee hit the same refusal and was kept as code `failed` (relinks.json), so its row read
// "Unlinked · relink failed" instead of "Orca can't relink yet".
//
// The bounti coordinator's conversation (Orca session 3763f0a8…, Claude 7759804f…) then ran in three
// panes: Orca Flow resumed it once (plugin audit: agent.resume 09:32:38.230Z → term_77538676, a new
// tab), while Orca still kept it in two tabs saved from before the reboot (c3f4a831 and e65aea05),
// which it reopened itself when they were shown (daemon: session-created 09:36:20 for their
// pre-reboot PTYs @@84068495 and @@b39c2256; no plugin call).
import { assert, test } from 'orca/testing'
import { failureReason, orcaRefusal, parseBoottime, relinkLead, restoreByResume, restoreLead, resumeSkipped, startedAtOf, unlinkedWords, type Conversation, type ShownWorker } from './lost-leads.ts'
import { HELD_WAIT_MS, openNow, wakeCoordinator, wakePlan, type WakeIo } from './coordinator-sessions.ts'
import { fromPs, restoreLogLine, startLogLine, type PsAgent } from './worker.ts'
import type { CoordinatorSessions, LostLead } from './protocol.ts'

const BOOT = parseBoottime('{ sec = 1796895054, usec = 0 } Thu Dec 10 10:30:54 2026')!
const refusal = (id: string) => `Orca cannot tell whether Dispatch ${id}'s worker still runs (its process is unverifiable), so it starts no second one. Send again once worker-show reads it, or start a new worker if it stays unreadable. No effects were applied.`
/** The error orcaRunner builds from Orca 1.4.291's CLI answer to mail for a pre-reboot dispatch. */
const cliRefusal = (id: string) => Object.assign(new Error(refusal(id)), { code: 'runtime_error', data: { effectsApplied: false } })

// ---------- the refusal is read whatever code the CLI gives it ----------

test('orcaRefusal: worker_unverifiable by its code, its data code, or Orca’s words (the CLI says runtime_error)', () => {
  assert.equal(orcaRefusal(cliRefusal('ctx_b2beb73812e8')), 'worker_unverifiable', 'the real 1.4.291 shape')
  assert.equal(orcaRefusal({ code: 'worker_unverifiable', message: '' }), 'worker_unverifiable')
  assert.equal(orcaRefusal({ code: 'runtime_error', message: 'x', data: { code: 'worker_unverifiable' } }), 'worker_unverifiable')
  assert.equal(orcaRefusal({ code: 'runtime_error', message: "Dispatch ctx_1's process is unverifiable" }), 'worker_unverifiable')
  assert.equal(orcaRefusal({ code: 'runtime_error', message: "The workspace Dispatch ctx_1's worker ran in was removed; start a new worker with worker-start. No effects were applied." }), 'worker_workspace_gone')
  assert.equal(orcaRefusal({ code: 'consumer_fenced', message: 'x' }), 'consumer_fenced')
  assert.equal(orcaRefusal({ code: 'runtime_error', message: 'boom' }), 'runtime_error', 'anything else keeps its code')
  assert.equal(orcaRefusal(null), null)
})

test('restoreLead and relinkLead read the real CLI refusal as unverifiable, with Orca’s words', async () => {
  const lead: LostLead = { dispatchId: 'ctx_b2beb73812e8', runId: 'run_535f116edd5c', taskId: 'task_e951c0726948', coordinator: 'bounti', title: 'Breitner', agentType: 'claude', worktreeId: 'w', path: null, repo: 'bounti', lostAt: 0, sender: 'term_7a80c140' }
  const calls: string[][] = []
  const run = async (args: string[]) => { calls.push(args); throw cliRefusal('ctx_b2beb73812e8') }
  const o = await restoreLead(run, lead, 'term_7a80c140', 'bounti')
  assert.equal(o.code, 'unverifiable')
  assert.equal(o.error, refusal('ctx_b2beb73812e8'))
  assert.equal(calls.length, 1, 'nothing else was sent')
  const r = await relinkLead(async () => { throw cliRefusal('ctx_9dcf0adb48ee') }, { dispatchId: 'ctx_9dcf0adb48ee', runId: 'run_535f116edd5c', taskId: 't', coordinator: 'bounti', agentType: 'claude', terminal: 'term_873c042b' }, 'term_7a80c140', 'bounti')
  assert.equal(r.code, 'unverifiable')
  const gone = await restoreLead(async () => { throw Object.assign(new Error("The workspace Dispatch ctx_1's worker ran in was removed; start a new worker with worker-start. No effects were applied."), { code: 'runtime_error' }) }, lead, 'term_7a80c140')
  assert.equal(gone.code, 'workspace')
})

test('the Unlinked row of ctx_9dcf0adb48ee: its saved relink memory (code failed, Orca’s words) reads as Orca can’t relink yet', () => {
  // ~/.orca-flow/relinks.json as 0.2.126 left it.
  const kept = { failures: 2, at: 1796896015455, sender: 'term_7a80c140-82d4-4e0b-bb15-b307ba338950', code: 'failed', error: refusal('ctx_9dcf0adb48ee'), runId: 'run_535f116edd5c', runHandle: 'term_7a80c140-82d4-4e0b-bb15-b307ba338950' }
  assert.equal(kept.sender, kept.runHandle, 'it was sent from the terminal that holds the run: the three panes did not pick a wrong sender')
  assert.equal(failureReason(kept.code, kept.error), 'orca_unverifiable')
  assert.equal(unlinkedWords(failureReason(kept.code, kept.error), { coordinator: 'bounti' }).label, "Unlinked · Orca can't relink yet")
  assert.equal(failureReason('unverifiable'), 'orca_unverifiable')
  assert.equal(failureReason('failed', 'Orca did not bind a new dispatch'), 'failed')
  assert.equal(failureReason('consumer_fenced'), 'fenced')
})

// ---------- the four bounti leads all take the reboot fallback ----------

/** `worker-show --full` of each lead (the fields read), and its ~/.orca-flow/leads.json entry's agent and conversation. */
const REAL: { shown: ShownWorker; agentType: string; conversation: Conversation; title: string }[] = [
  { title: 'Breitner print and planning builds', agentType: 'claude', conversation: { agent: 'claude', id: '698b3bb8-42d0-4a8c-ba79-576db9a51691' }, shown: {
    dispatch: { id: 'ctx_b2beb73812e8', runId: 'run_535f116edd5c', taskId: 'task_e951c0726948', followUpOf: 'ctx_a2b1f05b1c5e', status: 'failed', dispatchedAt: '2026-11-30 10:48:03', createdAt: '2026-11-30 10:48:03', completedAt: '2026-12-09T09:42:51.464Z' },
    worker: { state: 'abandoned', stage: 'terminal_missing', updatedAt: '2026-12-09T09:42:51.473Z', createdAt: '2026-11-30 10:48:03', worktreeId: 'd7573291-9879-4670-a2c1-cc275240ea65::/Users/cagatay/orca/coordinators/bounti', startOptions: { agent: 'claude' } } } },
  { title: 'Position types in pickers', agentType: 'claude', conversation: { agent: 'claude', id: 'a0e9b955-a025-46b3-a9e6-d5a3d0ca0712' }, shown: {
    dispatch: { id: 'ctx_3cf8ff3524bc', runId: 'run_535f116edd5c', taskId: 'task_2ec2db9f3b68', followUpOf: null, status: 'failed', dispatchedAt: '2026-12-08 14:00:02', createdAt: '2026-12-08 14:00:02', completedAt: '2026-12-09T09:42:51.487Z' },
    worker: { state: 'abandoned', stage: 'terminal_missing', updatedAt: '2026-12-09T09:42:51.488Z', createdAt: '2026-12-08 14:00:02', worktreeId: '54d0690a-7615-451a-8a76-8fad845ae9a9::/Users/cagatay/orca/workspaces/mono/position-types-in-pickers', startOptions: { agent: 'claude' } } } },
  // Its worker-show names no agent: the ledger's does (findLostLeads: startOptions.agent ?? ledger).
  { title: 'Shift planning competitor analysis', agentType: 'claude', conversation: { agent: 'claude', id: '2143c2b0-2dfb-4338-b37c-3e6e1f23f869' }, shown: {
    dispatch: { id: 'ctx_2c3f65a6708b', runId: 'run_535f116edd5c', taskId: 'task_a7156e777a97', followUpOf: 'ctx_802c870e632f', status: 'failed', dispatchedAt: '2026-12-09 13:56:55', createdAt: '2026-12-09 13:56:55', completedAt: '2026-12-09T13:57:19.455Z' },
    worker: { state: 'failed', stage: 'process_exited', updatedAt: '2026-12-09T13:57:19.456Z', createdAt: '2026-12-09 13:56:55', worktreeId: '54d0690a-7615-451a-8a76-8fad845ae9a9::/Users/cagatay/orca/workspaces/mono/shift-planning-assistance-research', startOptions: { agent: null } } } },
  // Failed by Orca's recovery 42 s AFTER the boot: the start is what a reboot is read from.
  { title: 'Auditable one-off script runner', agentType: 'claude', conversation: { agent: 'claude', id: '7dedc27d-8939-464a-8e01-96d8143decc1' }, shown: {
    dispatch: { id: 'ctx_75c983377c07', runId: 'run_535f116edd5c', taskId: 'task_9622f0ef8c0e', followUpOf: null, status: 'failed', dispatchedAt: '2026-12-09 10:05:20', createdAt: '2026-12-09 10:05:20', completedAt: '2026-12-10T09:31:36.903Z' },
    worker: { state: 'abandoned', stage: 'terminal_missing', updatedAt: '2026-12-10T09:31:36.908Z', createdAt: '2026-12-09 10:05:20', worktreeId: '54d0690a-7615-451a-8a76-8fad845ae9a9::/Users/cagatay/orca/workspaces/mono/one-off-scripts-runner-plan', startOptions: { agent: 'claude' } } } }
]

/** A lost lead as findLostLeads builds it from these records. */
const leadOf = ({ shown, agentType, title }: (typeof REAL)[number]): LostLead => {
  const worktreeId = shown.worker!.worktreeId!
  return { dispatchId: shown.dispatch!.id!, runId: shown.dispatch!.runId!, taskId: shown.dispatch!.taskId!, coordinator: 'bounti', title, agentType: shown.worker!.startOptions?.agent ?? agentType, worktreeId, path: worktreeId.split('::')[1], repo: 'bounti', lostAt: Date.parse(shown.worker!.updatedAt!), sender: 'term_7a80c140-82d4-4e0b-bb15-b307ba338950', startedAt: startedAtOf(shown)! }
}

test('every one of the four bounti leads takes the plain-resume fallback after Orca’s refusal', async () => {
  for (const real of REAL) {
    const lead = leadOf(real)
    const refused = await restoreLead(async () => { throw cliRefusal(lead.dispatchId) }, lead, lead.sender!, 'bounti')
    assert.equal(refused.code, 'unverifiable', lead.dispatchId)
    assert.equal(resumeSkipped(lead, refused, { boot: BOOT, conversation: real.conversation }), null, `${lead.dispatchId} meets every condition`)
    const resumed: { workspaceId: string; agent: string; sessionId: string }[] = []
    const tried = await restoreByResume(lead, refused, { boot: BOOT, conversation: real.conversation, coordinatorName: 'bounti', resume: async (t) => { resumed.push(t); return { terminal: 'term_new', pane: 'tab:leaf', orcaSession: 's' } } })
    assert.equal(tried.outcome.ok, true, lead.dispatchId)
    assert.equal(tried.skipped, undefined)
    assert.deepEqual(resumed, [{ workspaceId: lead.worktreeId, agent: 'claude', sessionId: real.conversation.id }])
  }
})

test('resumeSkipped names the condition that failed', () => {
  const real = REAL[0]
  const lead = leadOf(real)
  const refused = { code: 'unverifiable' as const }
  assert.match(resumeSkipped(lead, { code: 'failed' }, { boot: BOOT, conversation: real.conversation })!, /not Orca's unverifiable or not-restartable refusal \(code failed\)/)
  assert.equal(resumeSkipped(lead, refused, { boot: null, conversation: real.conversation }), 'boot time unknown')
  assert.match(resumeSkipped({ ...lead, startedAt: BOOT + 1000, lostAt: BOOT + 2000 }, refused, { boot: BOOT, conversation: real.conversation })!, /^no reboot since its start\/end/)
  assert.equal(resumeSkipped(lead, refused, { boot: BOOT, conversation: null }), 'no conversation recorded in the ledger')
  assert.match(resumeSkipped(lead, refused, { boot: BOOT, conversation: { agent: 'codex', id: 'x' } })!, /^agent mismatch \(lead claude, conversation codex\)/)
  assert.equal(resumeSkipped({ ...lead, worktreeId: '' }, refused, { boot: BOOT, conversation: real.conversation }), 'no worktreeId')
})

test('the log says each Restore outcome, and which copy of Orca Flow runs', async () => {
  assert.equal(restoreLogLine({ dispatchId: 'ctx_b2beb73812e8', ok: false, code: 'unverifiable', error: 'Orca said no' }, 'fallback skipped: no worktreeId'), 'restore ctx_b2beb73812e8: refused (unverifiable); fallback skipped: no worktreeId: Orca said no')
  assert.equal(restoreLogLine({ dispatchId: 'ctx_1', ok: true, note: 'unlinked' }, 'fallback ran after unverifiable: resumed in term_x'), 'restore ctx_1: ok, unlinked; fallback ran after unverifiable: resumed in term_x')
  assert.equal(restoreLogLine({ dispatchId: 'ctx_2', ok: true, restored: { dispatchId: 'ctx_3', taskId: 't', terminal: 'x', delivery: 'reopened' } }), 'restore ctx_2: ok as ctx_3')
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'flow-start-'))
  try {
    writeFileSync(join(dir, 'orca-plugin.json'), JSON.stringify({ version: '9.9.9' }))
    assert.equal(startLogLine(dir, true), `Orca Flow 9.9.9 started from ${dir}`)
    assert.equal(startLogLine(null, false), 'Orca Flow unknown started from an unknown folder (not an installed copy)')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ---------- the bounti coordinator, opened once ----------

const WS = 'd7573291-9879-4670-a2c1-cc275240ea65::/Users/cagatay/orca/coordinators/bounti'
const DIR = '/Users/cagatay/orca/coordinators/bounti'
const SESSION = '3763f0a8-0f2e-47f0-893c-bbdf04fdac3b'
const TAB_OLD = 'c3f4a831-ba90-499b-bf9f-da556412c5f0:051f1304-ce30-40d6-84aa-92869e977152'
const TAB_DEC9 = 'e65aea05-4fe4-4812-8373-3d58e6975dec:a97b3314-4ad4-4c2c-9537-d52b6d6d4ca6'
const TAB_FLOW = '4bc1ca47-2cfd-4d24-aadb-2aff9323d88c:4f78caaf-b9bf-4db2-9b59-116595574ccf'

/** The member in ~/orca/coordinators/bounti/coordinator.json before the reboot (its two saved tabs). */
const sessions = (): CoordinatorSessions => {
  const id = JSON.stringify([WS, 'session', SESSION])
  return { version: 1, current: id, members: [{ id, workspaceId: WS, workspacePath: DIR, orcaSession: SESSION, agentType: 'claude', title: 'Bounti project coordination', paneKey: TAB_DEC9, resumeSessionId: '7759804f-928a-4716-970c-84bd8965ab0f',
    bindings: [{ terminal: 'term_f25c19ed-17c2-484e-83c4-03fc86e209cd', paneKey: TAB_OLD, orcaSession: SESSION }, { terminal: 'term_18f4918d-d6b0-4a83-b84e-e22766e0102f', paneKey: TAB_DEC9, orcaSession: SESSION }],
    terminals: ['term_f25c19ed-17c2-484e-83c4-03fc86e209cd', 'term_18f4918d-d6b0-4a83-b84e-e22766e0102f'] }] }
}
const agent = (paneKey: string, live: boolean): PsAgent => ({ paneKey, orcaSessionId: SESSION, agentType: 'claude', state: 'done', conversationName: 'DES-340 super admin visibility and permissions', ...(live ? { hasLivePty: true } : {}) })
const rowsOf = (agents: PsAgent[], terminals: Record<string, string>) => {
  const rows = fromPs([{ worktreeId: WS, path: DIR, displayName: 'bounti', repo: 'bounti', liveTerminalCount: Object.keys(terminals).length, agents }], { cards: {}, summaries: {} }, new Map([[DIR, WS]]))
  for (const a of rows[0].agents) a.terminal = terminals[a.paneKey] ?? null
  return rows
}
const coordinator = { sessions: sessions() }

test('09:32:38Z: its two pre-reboot tabs are saved but not reopened yet: the click shows them, it does not resume a third copy', async () => {
  const rows = rowsOf([agent(TAB_OLD, false), agent(TAB_DEC9, false)], {})
  assert.equal(wakePlan(coordinator, rows, 0).kind, 'held')
  const calls = { resume: 0, fresh: 0, shown: [] as string[] }
  const io: WakeIo = {
    open: async () => true, save: () => {}, fresh: async () => { calls.fresh++; return { ok: true } },
    resume: async () => { calls.resume++; return { terminalId: 'term_77538676-5beb-4310-9c2b-67d1ab212037' } },
    binding: async () => ({ status: 'running', terminal: 'term_77538676' }),
    openWorkspace: async (ws) => { calls.shown.push(ws); return true }, held: { since: null, now: Date.parse('2026-12-10T09:32:38Z') }, hold: () => {}
  }
  const r = await wakeCoordinator(coordinator, rows, 0, io)
  assert.equal(r.ok, true)
  assert.equal(r.kind, 'starting')
  assert.deepEqual(calls, { resume: 0, fresh: 0, shown: [WS] })
  assert.match(openNow(coordinator.sessions.members[0], rows)!, /^Orca still keeps it in a tab of its own/, 'the Sessions menu’s Resume waits for Orca too')
  assert.equal(openNow(coordinator.sessions.members[0], rows, { since: 0, now: HELD_WAIT_MS }), null, 'once Orca had its minute, Resume may run')
})

test('after 09:36:55Z: three live panes of one conversation: nothing is launched, the person picks the pane', async () => {
  const rows = rowsOf([agent(TAB_OLD, true), agent(TAB_DEC9, true), agent(TAB_FLOW, true)], { [TAB_OLD]: 'term_6bc29d68', [TAB_DEC9]: 'term_7a80c140', [TAB_FLOW]: 'term_77538676' })
  const plan = wakePlan(coordinator, rows, 0)
  assert.deepEqual(plan, { kind: 'choose', reason: 'The main conversation is open in multiple panes. Open the pane you want in Orca.' })
  assert.match(openNow(coordinator.sessions.members[0], rows)!, /more than one pane/, 'the Sessions menu’s Resume refuses too')
  const one = rowsOf([agent(TAB_DEC9, true)], { [TAB_DEC9]: 'term_7a80c140' })
  assert.equal(wakePlan(coordinator, one, 0, false, { since: 0, now: HELD_WAIT_MS * 10 }).kind, 'open', 'one live pane is opened, however long it was held')
  assert.equal(openNow(coordinator.sessions.members[0], rowsOf([], {})), null, 'no pane at all: Resume may run')
})
