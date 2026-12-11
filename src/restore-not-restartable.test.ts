// Restore of a lead whose newest dispatch is a relink follow-up into a terminal Orca did not start.
// The real case: 'Shift planning competitor analysis' of the bounti coordinator. Its first dispatch
// ctx_802c870e632f (2026-12-01) ran in an Orca-started terminal and Orca saved its conversation
// (worker_terminal_resources.resume_session: claude 2143c2b0-…). On 2026-12-09 the sidebar relinked it
// in the terminal it had been resumed in: ctx_2c3f65a6708b, followUpOf ctx_802c870e632f, its resource
// ownership `external` with no resume_session. That terminal was closed (operator_close, 13:56). Mail
// to ctx_2c3f65a6708b is refused with worker_not_restartable ("has no worker Orca started that it can
// continue"), which the CLI passes as runtime_error with Orca's words. Mail to ctx_802c870e632f does
// not help: Orca follows a dispatch's follow-ups forward from the one mailed
// (worker-follow-up-plan.ts resolveWorkerLineageFacts), so it lands on ctx_2c3f65a6708b and its
// session-less resource again. Plain resume of the ledger's conversation is the way back.
import { assert, test } from 'orca/testing'
import { failureReason, orcaRefusal, plainResumeApplies, relinkLead, restoreByResume, restoreLead, resumedUnlinkedNote, resumeSkipped, unlinkedWords } from './lost-leads.ts'
import type { LostLead } from './protocol.ts'

const REFUSAL = 'Dispatch ctx_2c3f65a6708b has no worker Orca started that it can continue; start a new worker with worker-start. No effects were applied.'
/** As the CLI hands it over: the code is not on Orca's allowlist, so it says runtime_error. */
const refused = () => Object.assign(new Error(REFUSAL), { code: 'runtime_error', data: { effectsApplied: false } })
const WORKTREE = '54d0690a-7615-451a-8a76-8fad845ae9a9::/Users/cagatay/orca/workspaces/mono/shift-planning-assistance-research'
const CONVERSATION = { agent: 'claude', id: '2143c2b0-2dfb-4338-b37c-3e6e1f23f869' }
const lead = (over: Partial<LostLead> = {}): LostLead => ({
  dispatchId: 'ctx_2c3f65a6708b', runId: 'run_535f116edd5c', taskId: 'task_a7156e777a97', coordinator: 'bounti', title: 'Shift planning competitor analysis', agentType: 'claude', worktreeId: WORKTREE,
  path: '/Users/cagatay/orca/workspaces/mono/shift-planning-assistance-research', repo: 'mono', lostAt: Date.parse('2026-12-09T13:56:57Z'), sender: 'term_7a80c140', startedAt: Date.parse('2026-12-09T10:00:00Z'), ...over
})
const failing = (calls: string[][]) => async (args: string[]): Promise<any> => { calls.push(args); throw refused() }

test('orcaRefusal reads worker_not_restartable by Orca’s words when the CLI says runtime_error', () => {
  assert.equal(orcaRefusal(refused()), 'worker_not_restartable')
  assert.equal(orcaRefusal({ code: 'worker_not_restartable', message: 'x' }), 'worker_not_restartable')
})

test('restoreLead and relinkLead: the refusal is its own outcome, with Orca’s words, and nothing else is sent', async () => {
  const calls: string[][] = []
  const o = await restoreLead(failing(calls), lead(), 'term_7a80c140', 'bounti')
  assert.equal(o.code, 'not_restartable')
  assert.equal(o.error, REFUSAL)
  assert.equal(calls.length, 1, 'one send: no keep-open, no task update, and no mail to an earlier dispatch (Orca would land on the same follow-up)')
  const r = await relinkLead(failing([]), { dispatchId: 'ctx_2c3f65a6708b', runId: 'run_535f116edd5c', taskId: 't', coordinator: 'bounti', agentType: 'claude', terminal: 'term_new' }, 'term_7a80c140', 'bounti')
  assert.equal(r.code, 'not_restartable')
})

test('plain resume applies to not_restartable with no reboot at all; unverifiable still needs one', () => {
  assert.equal(plainResumeApplies({ code: 'not_restartable' }, null, {}), true)
  assert.equal(plainResumeApplies({ code: 'unverifiable' }, null, { startedAt: 1 }), false)
  assert.equal(plainResumeApplies({ code: 'failed' }, Date.now(), { startedAt: 1 }), false)
  assert.equal(resumeSkipped(lead(), { code: 'not_restartable' }, { boot: null, conversation: CONVERSATION }), null)
  assert.equal(resumeSkipped(lead(), { code: 'not_restartable' }, { boot: null, conversation: null }), 'no conversation recorded in the ledger')
  assert.match(resumeSkipped(lead(), { code: 'failed' }, { boot: null, conversation: CONVERSATION })!, /code failed/)
})

test('restoreByResume brings the real lead back by its ledger conversation in its worktree, restored and not linked', async () => {
  const asked: unknown[] = []
  const o = await restoreLead(failing([]), lead(), 'term_7a80c140', 'bounti')
  const tried = await restoreByResume(lead(), o, {
    boot: null, conversation: CONVERSATION, coordinatorName: 'bounti',
    resume: async (t) => { asked.push(t); return { terminal: 'term_back', pane: 'tab:leaf', orcaSession: 'orca-s' } }
  })
  assert.deepEqual(asked, [{ workspaceId: WORKTREE, agent: 'claude', sessionId: CONVERSATION.id }])
  assert.equal(tried.outcome.ok, true)
  assert.equal(tried.outcome.note, resumedUnlinkedNote('bounti', 'not_restartable'))
  assert.match(tried.outcome.note!, /Orca keeps no conversation for its last dispatch/)
  assert.ok(!/after the restart/.test(tried.outcome.note!), 'not told as a reboot')
  assert.equal(tried.resumed?.terminal, 'term_back')
})

test('its relink keeps failing the same way: the row says why, not “relink failed”', () => {
  assert.equal(failureReason('not_restartable'), 'orca_no_session')
  assert.equal(failureReason('failed', REFUSAL), 'orca_no_session', 'memory saved with Orca’s words reads the same')
  const words = unlinkedWords('orca_no_session', { coordinator: 'bounti' })
  assert.equal(words.label, "Unlinked · Orca can't relink")
  assert.match(words.detail, /relink into a terminal Orca did not start/)
  assert.equal(failureReason('unverifiable'), 'orca_unverifiable', 'the reboot reason is unchanged')
})
