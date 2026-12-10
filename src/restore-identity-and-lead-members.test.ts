// 0.2.127 live, 2026-12-10 10:30Z, Restore all on the four bounti leads (real records).
//
// 1. Three leads came back but were reported "Couldn't restore": their plain resume was refused as
//    "The resumed terminal now runs claude in another conversation". Their worktrees have an Orca
//    identity, so the sidebar's row for each is `identity:wt2:local:…` (fromPs), while the resume was
//    asked for the lead's worktreeId `54d0690a-…::/Users/cagatay/orca/workspaces/mono/…`: one folder,
//    two ids, and resumeExact compared the ids. The fourth (ctx_b2beb73812e8) runs in the bounti
//    coordinator folder, which has no identity: its ids matched, and it came back "Restored, not linked".
// 2. That fourth lead, back without a dispatch in the coordinator's own folder, was then listed as a
//    session to pick (sessionChoices only excluded agents with a dispatch or a parent) and became the
//    bounti coordinator's main conversation ("Breitner print feedback", Orca session 258233b5…).
import { assert, test } from 'orca/testing'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { associateSession, ResumeRunningError, ResumeUnverifiedError, resumeExact, sameWorkspace, sessionChoices, withoutLeads, type ResumeBinding, type ResumeIo } from './coordinator-sessions.ts'
import { leadOfMember, recordedLead, restoreByResume, type LeadLedger } from './lost-leads.ts'
import { fromPs, healLeadMembers, markRecordedLeads, resumeLostLeadWith, type PsAgent } from './worker.ts'
import type { AgentInfo, Coordinator, CoordinatorMember, CoordinatorSessions, LostLead, WorkspaceRow } from './protocol.ts'

const MONO = '54d0690a-7615-451a-8a76-8fad845ae9a9'
/** Each lead: its worktreeId (what Restore resumes in), the sidebar's row id for it, its conversation, and what Orca returned. */
const LEADS = [
  { dispatchId: 'ctx_3cf8ff3524bc', path: '/Users/cagatay/orca/workspaces/mono/position-types-in-pickers', row: 'identity:wt2:local:7521be9a-8360-40ce-b0f8-21152c4d0758', session: 'a0e9b955-a025-46b3-a9e6-d5a3d0ca0712', terminal: 'term_627e9a28-bd33-46ba-b314-a19cc7511c24', orcaSession: 'd1193a1b-4056-424e-b9c6-5560b51e6704', pane: '9147f72a-0000-4000-8000-000000000001:leaf' },
  { dispatchId: 'ctx_2c3f65a6708b', path: '/Users/cagatay/orca/workspaces/mono/shift-planning-assistance-research', row: 'identity:wt2:local:46bc57f5-b6f4-4367-ac46-0a26aca28cec', session: '2143c2b0-2dfb-4338-b37c-3e6e1f23f869', terminal: 'term_0630dfe4-5c6e-48e0-9a9e-0c6b2058253f', orcaSession: 'bd315637-eb79-4989-97f0-fe7a51c8e3e0', pane: 'e2054de6-0000-4000-8000-000000000002:leaf' },
  { dispatchId: 'ctx_75c983377c07', path: '/Users/cagatay/orca/workspaces/mono/one-off-scripts-runner-plan', row: 'identity:wt2:local:9db7367c-cda3-49f0-b2da-76c5e4664c47', session: '7dedc27d-8939-464a-8e01-96d8143decc1', terminal: 'term_c6081a9c-84b4-4ec4-a08d-d03fe7ad422a', orcaSession: '1c70c58e-bc0c-4c37-8753-5749bf39b927', pane: '803592e8-0000-4000-8000-000000000003:leaf' }
]

const agent = (over: Partial<AgentInfo>): AgentInfo => ({ paneKey: 'p', workingMode: null, coordinator: 'bounti', leadPane: null, parentPane: null, orcaSession: null, dispatch: null, terminal: null, question: null, state: 'done', title: 't', task: null, agentType: 'claude', live: true, summary: null, ...over } as AgentInfo)

/** The resume as Orca answered it: agent.resume took the worktreeId; the binding read the identity row, whole. */
function io(l: (typeof LEADS)[number], bound: (b: Extract<ResumeBinding, { status: 'bound' }>) => ResumeBinding = (b) => b): ResumeIo & { asked: unknown[] } {
  const asked: unknown[] = []
  return {
    asked,
    resume: async (input) => { asked.push(input); return { terminalId: l.terminal } },
    binding: async () => bound({ status: 'bound', workspaceId: l.row, workspacePath: l.path, agent: agent({ paneKey: l.pane, terminal: l.terminal, orcaSession: l.orcaSession, coordinator: 'you' }) })
  }
}

// ---------- 1. one folder, two ids ----------

test('sameWorkspace: Orca’s worktreeId and the sidebar’s identity row of one folder are the same workspace', () => {
  const l = LEADS[0]
  assert.equal(sameWorkspace(`${MONO}::${l.path}`, { workspaceId: l.row, workspacePath: l.path }), true)
  assert.equal(sameWorkspace(`${MONO}::${l.path}`, { workspaceId: l.row, workspacePath: `${l.path}/` }), true)
  assert.equal(sameWorkspace(`${MONO}::${l.path}`, { workspaceId: LEADS[1].row, workspacePath: LEADS[1].path }), false, 'another worktree is another workspace')
  assert.equal(sameWorkspace(`${MONO}::${l.path}`, { workspaceId: l.row }), false, 'no path to compare: the ids decide')
  const folder = 'd7573291-9879-4670-a2c1-cc275240ea65::/Users/cagatay/orca/coordinators/bounti'
  assert.equal(sameWorkspace(folder, { workspaceId: folder }), true, 'a folder workspace (no identity) as before')
})

test('the three mono leads: their plain resume binds, so Restore says “Restored, not linked”, not “Couldn’t restore”', async () => {
  for (const l of LEADS) {
    const resume = io(l)
    const lead: LostLead = { dispatchId: l.dispatchId, runId: 'run_535f116edd5c', taskId: 't', coordinator: 'bounti', title: l.path, agentType: 'claude', worktreeId: `${MONO}::${l.path}`, path: l.path, repo: 'mono', lostAt: Date.parse('2026-12-09T13:57:19Z'), sender: 'term_7a80c140', startedAt: Date.parse('2026-12-08T14:00:02Z') }
    const tried = await restoreByResume(lead, { dispatchId: l.dispatchId, ok: false, code: 'unverifiable', error: 'refused' }, {
      boot: Date.parse('2026-12-10T09:30:54Z'), conversation: { agent: 'claude', id: l.session }, coordinatorName: 'bounti', resume: (t) => resumeLostLeadWith(t, resume)
    })
    assert.equal(tried.outcome.ok, true, l.dispatchId)
    assert.ok(tried.outcome.note, 'restored without its link, said so')
    assert.deepEqual(tried.resumed && { terminal: tried.resumed.terminal, pane: tried.resumed.pane, orcaSession: tried.resumed.orcaSession }, { terminal: l.terminal, pane: l.pane, orcaSession: l.orcaSession }, 'so recordResumedUnlinked writes its new pane and session')
    assert.deepEqual(resume.asked, [{ workspaceId: `${MONO}::${l.path}`, agent: 'claude', sessionId: l.session }])
  }
})

test('a binding read before Orca listed it whole is still starting, in its own terminal: restored, not a failure', async () => {
  const l = LEADS[0]
  for (const half of [{ orcaSession: null }, { agentType: null }, { terminal: null }]) {
    const resume = io(l, (b) => ({ ...b, agent: { ...b.agent, ...half } as AgentInfo }))
    await assert.rejects(resumeExact({ workspaceId: `${MONO}::${l.path}`, agent: 'claude', sessionId: l.session }, resume), (e) => e instanceof ResumeRunningError && e.launch.terminalId === l.terminal)
    const back = await resumeLostLeadWith({ workspaceId: `${MONO}::${l.path}`, agent: 'claude', sessionId: l.session }, resume)
    assert.deepEqual(back, { terminal: l.terminal, pane: null, orcaSession: null, starting: true })
  }
})

test('only a binding that positively shows another workspace or agent fails, naming the launched terminal', async () => {
  const l = LEADS[0]
  const other = io(l, (b) => ({ ...b, workspaceId: LEADS[1].row, workspacePath: LEADS[1].path }))
  await assert.rejects(resumeLostLeadWith({ workspaceId: `${MONO}::${l.path}`, agent: 'claude', sessionId: l.session }, other), (e) => e instanceof ResumeUnverifiedError && e.terminal === l.terminal)
  const codex = io(l, (b) => ({ ...b, agent: { ...b.agent, agentType: 'codex' } }))
  await assert.rejects(resumeLostLeadWith({ workspaceId: `${MONO}::${l.path}`, agent: 'claude', sessionId: l.session }, codex), (e) => e instanceof ResumeUnverifiedError && /runs codex/.test(e.message))
})

// ---------- 2. a lead is never the coordinator's main conversation ----------

const WS = 'd7573291-9879-4670-a2c1-cc275240ea65::/Users/cagatay/orca/coordinators/bounti'
const DIR = '/Users/cagatay/orca/coordinators/bounti'
/** ~/.orca-flow/leads.json's entry for the Breitner lead after its plain resume (markResumedUnlinked). */
const LEDGER: LeadLedger = {
  ctx_b2beb73812e8: { dispatchId: 'ctx_b2beb73812e8', runId: 'run_535f116edd5c', taskId: 'task_e951c0726948', coordinator: 'bounti', coordinatorHandle: null, coordinatorPane: null, title: 'Breitner print and planning builds', agentType: 'claude', path: DIR, paneKey: '56aa04f9-91e7-4dd1-9000-000000000000:leaf', orcaSession: '258233b5-2c5d-48ce-a11e-e998b3aa88d7', seen: '2026-12-10', conversation: { agent: 'claude', id: '698b3bb8-42d0-4a8c-ba79-576db9a51691' } }
}
/** coordinator.json's two claude members after 10:31Z: DES-340 (the user's) and the Breitner lead, current. */
const DES340: CoordinatorMember = { id: JSON.stringify([WS, 'session', '3763f0a8-0f2e-47f0-893c-bbdf04fdac3b']), workspaceId: WS, workspacePath: DIR, orcaSession: '3763f0a8-0f2e-47f0-893c-bbdf04fdac3b', agentType: 'claude', title: 'Bounti project coordination', paneKey: '4bc1ca47-2cfd-4d24-aadb-2aff9323d88c:4f78caaf-b9bf-4db2-9b59-116595574ccf', resumeSessionId: '7759804f-928a-4716-970c-84bd8965ab0f', terminals: ['term_f25c19ed', 'term_1ac75815', 'term_18f4918d', 'term_77538676'] }
const BREITNER: CoordinatorMember = { id: JSON.stringify([WS, 'session', '258233b5-2c5d-48ce-a11e-e998b3aa88d7']), workspaceId: WS, workspacePath: DIR, orcaSession: '258233b5-2c5d-48ce-a11e-e998b3aa88d7', agentType: 'claude', title: 'Breitner print feedback', paneKey: '56aa04f9-91e7-4dd1-9000-000000000000:leaf', resumeSessionId: '698b3bb8-42d0-4a8c-ba79-576db9a51691', terminals: ['term_4ccdf9e6-10c4-4275-9ff5-9367da30f469'] }
const SESSIONS: CoordinatorSessions = { version: 1, current: BREITNER.id, members: [DES340, BREITNER] }

test('recordedLead and leadOfMember: by provider conversation or Orca session, never by a pane alone', () => {
  assert.equal(leadOfMember(BREITNER, LEDGER)?.dispatchId, 'ctx_b2beb73812e8')
  assert.equal(leadOfMember({ ...BREITNER, resumeSessionId: null }, LEDGER)?.dispatchId, 'ctx_b2beb73812e8', 'by its Orca session')
  assert.equal(leadOfMember(DES340, LEDGER), null, 'the user’s coordinator conversation is no lead')
  assert.equal(recordedLead({ conversation: null, orcaSession: null }, LEDGER), null)
  assert.equal(recordedLead({ conversation: { agent: 'codex', id: '698b3bb8-42d0-4a8c-ba79-576db9a51691' } }, LEDGER), null, 'another provider’s id is another conversation')
})

/** The bounti folder's row: the DES-340 pane and the Breitner lead's pane, both live and undispatched. */
function folderRow(): WorkspaceRow[] {
  const agents: PsAgent[] = [
    { paneKey: DES340.paneKey, address: 'term_77538676', orcaSessionId: DES340.orcaSession!, agentType: 'claude', state: 'done', conversationName: 'DES-340 super admin visibility and permissions', hasLivePty: true },
    { paneKey: BREITNER.paneKey, address: 'term_4ccdf9e6-10c4-4275-9ff5-9367da30f469', orcaSessionId: BREITNER.orcaSession!, agentType: 'claude', state: 'done', conversationName: 'Breitner print feedback', hasLivePty: true }
  ]
  const rows = fromPs([{ worktreeId: WS, path: DIR, displayName: 'bounti', repo: 'bounti', liveTerminalCount: 2, agents }], { cards: {}, summaries: {} }, new Map([[DIR, WS]]))
  for (const a of rows[0].agents) a.terminal = a.paneKey === DES340.paneKey ? 'term_77538676' : 'term_4ccdf9e6-10c4-4275-9ff5-9367da30f469'
  return rows.map((r) => ({ ...r, folderOf: 'bounti' }))
}
const coordinator = (sessions: CoordinatorSessions): Coordinator => ({ key: 'bounti', name: 'bounti', repos: [], workspaceId: WS, sessions } as Coordinator)

test('the Sessions picker never offers the lead, and associating it is refused', () => {
  const unmarked = folderRow()
  assert.equal(sessionChoices(coordinator({ version: 1, current: DES340.id, members: [DES340] }), unmarked).length, 2, 'before: the lead was offered as a main conversation')
  const rows = markRecordedLeads(unmarked, LEDGER)
  const lead = rows[0].agents.find((a) => a.paneKey === BREITNER.paneKey)!
  assert.equal(lead.lead, 'ctx_b2beb73812e8')
  assert.equal(rows[0].agents.find((a) => a.paneKey === DES340.paneKey)!.lead, undefined)
  const choices = sessionChoices(coordinator({ version: 1, current: DES340.id, members: [DES340] }), rows)
  assert.deepEqual(choices.map((c) => c.orcaSession), [DES340.orcaSession], 'only the coordinator’s own conversation; the count follows')
  assert.throws(() => associateSession({ version: 1, current: null, members: [] }, rows[0], lead), /is a lead/)
  assert.throws(() => associateSession({ version: 1, current: null, members: [] }, rows[0], { ...lead, lead: undefined, unlinked: { reason: 'orca_unverifiable', label: 'x', detail: 'y' } } as AgentInfo), /is a lead/)
})

test('withoutLeads: the lead member goes; it was current, so no main conversation is elected in its place', () => {
  const { sessions, dropped } = withoutLeads(SESSIONS, (m) => !!leadOfMember(m, LEDGER))
  assert.deepEqual(dropped.map((m) => m.id), [BREITNER.id])
  assert.deepEqual(sessions.members.map((m) => m.id), [DES340.id])
  assert.equal(sessions.current, null)
  const kept = withoutLeads({ ...SESSIONS, current: DES340.id }, (m) => !!leadOfMember(m, LEDGER)).sessions
  assert.equal(kept.current, DES340.id, 'a current that is no lead stays')
  assert.equal(withoutLeads({ version: 1, current: DES340.id, members: [DES340] }, () => false).dropped.length, 0)
})

test('healLeadMembers repairs coordinator.json on the next refresh and says what to do', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flow-heal-'))
  try {
    const file = join(dir, 'coordinator.json')
    writeFileSync(file, JSON.stringify({ name: 'bounti', repos: [], sessions: SESSIONS }, null, 2))
    const lines: string[] = []
    const [healed] = healLeadMembers([{ key: 'bounti', name: 'bounti', repos: [], dir, about: '', sessions: SESSIONS } as never], LEDGER, (l) => lines.push(l))
    const disk = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(disk.sessions.members.map((m: CoordinatorMember) => m.id), [DES340.id])
    assert.equal(disk.sessions.current, null)
    assert.equal(disk.name, 'bounti', 'nothing else in the file changes')
    assert.deepEqual(healed.sessions?.members.map((m) => m.id), [DES340.id])
    assert.match(healed.sessionNotice ?? '', /Pick the main conversation in Sessions/)
    assert.match(lines.join('\n'), /ctx_b2beb73812e8's conversation, not the coordinator's.*main conversation/)
    const again = healLeadMembers([{ key: 'bounti', name: 'bounti', repos: [], dir, about: '', sessions: disk.sessions } as never], LEDGER)
    assert.equal(again[0].sessionNotice, undefined, 'healed once; nothing more to do')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
