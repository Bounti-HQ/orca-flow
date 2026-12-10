// node --test test/*.test.mjs
// A coordinator resumed in a new pane takes back its run without anyone typing `orca-flow resume`:
// the shared function (resume.mjs takeBackRun) and the SessionStart hook that runs it. The shapes are
// the bounti coordinator's after the 2026-12-09 restart: its conversation 3763f0a8… resumed in a new
// pane (terminal term_18f4918d…) while run_535f116edd5c stayed bound to the closed term_f25c19ed….
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { coordinatorDirOf, handoverPending, ownedBySession, resumeNote, resumeText, takeBackRun } from '../skills/orca-flow/scripts/resume.mjs'
import { coordinatorResume } from '../skills/orca-flow/scripts/session-start.mjs'

const HOOK = fileURLToPath(new URL('../skills/orca-flow/scripts/session-start.mjs', import.meta.url))
const RUN = 'run_535f116edd5c'
const OLD = 'term_f25c19ed-17c2-484e-83c4-03fc86e209cd'
const NEW = 'term_18f4918d-d6b0-4a83-b84e-e22766e0102f'
const SESSION = '3763f0a8-0f2e-47f0-893c-bbdf04fdac3b'
const WS = 'd7573291-9879-4670-a2c1-cc275240ea65::/Users/x/orca/coordinators/bounti'

/** coordinator.json `sessions` as the sidebar records them: this conversation ran OLD, then NEW; another conversation ran term_other. */
const sessions = () => ({ version: 1, current: JSON.stringify([WS, 'session', SESSION]), members: [
  { id: JSON.stringify([WS, 'session', SESSION]), orcaSession: SESSION, terminals: [OLD, 'term_1ac75815', NEW], bindings: [{ terminal: OLD, paneKey: 'c3f4a831:051f1304', orcaSession: SESSION }] },
  { id: JSON.stringify([WS, 'session', 'claude_3fc6a655_de9e_4914_84d3_67f43f3a8e89']), orcaSession: 'claude_3fc6a655_de9e_4914_84d3_67f43f3a8e89', terminals: ['term_other'] }
] })

/** Orca after the restart, as `orca … --json` results: `held` is the run this terminal holds (null: none). */
function orcaState({ held = null, runs = [{ id: RUN, coordinator_handle: OLD, objective: 'bounti' }] } = {}) {
  return {
    held, runs, calls: [],
    terminals: [{ handle: NEW }, { handle: 'term_lead' }],
    workers: { [RUN]: [{ dispatchId: 'ctx_3cf8ff3524bc', terminal: 'term_gone', state: 'abandoned', terminalState: 'retained' }, { dispatchId: 'ctx_ff36c18e47bb', terminal: 'term_lead', state: 'succeeded', terminalState: 'retained' }], run_other: [{ terminal: 'term_x', terminalState: 'retained' }] }
  }
}
/** The same Orca as a synchronous function, as takeBackRun gets it. */
const fakeOrca = (s) => (args) => {
  s.calls.push(args.join(' '))
  const [a, b] = args
  if (b === 'run-current') return { runId: s.held }
  if (a === 'terminal' && b === 'list') return { terminals: s.terminals }
  if (a === 'terminal' && b === 'show') throw new Error('terminal not found')
  if (b === 'run-list') return { runs: s.runs }
  if (b === 'worker-list') return { workers: s.workers[args[3]] ?? [] }
  if (b === 'run-use') { s.held = args[3]; return { runId: args[3] } }
  throw new Error(`unexpected ${args.join(' ')}`)
}

function coordinatorHome() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'coord-resume-'))
  const dir = join(home, 'orca', 'coordinators', 'bounti')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'coordinator.json'), JSON.stringify({ name: 'bounti', repos: ['mono'], sessions: sessions() }))
  return { home, dir }
}

// ---------- the shared function ----------

test('a coordinator resumed in a new pane takes back the run its closed terminal held (one run-use, from its own terminal)', () => {
  const { home, dir } = coordinatorHome()
  const s = orcaState()
  const coordinators = [{ dir, sessions: sessions() }]
  const out = takeBackRun({ orca: fakeOrca(s), me: NEW, here: dir, coordinators, owned: (h) => ownedBySession(h, SESSION, coordinators) })
  assert.equal(out.status, 'resumed')
  assert.equal(out.run.id, RUN)
  assert.equal(out.lost, 1, 'the lead Orca abandoned in the restart is counted')
  assert.deepEqual(s.calls.filter((c) => c.includes('run-use')), [`orchestration run-use --id ${RUN}`])
  assert.match(resumeNote(out), new RegExp(`took back run ${RUN} \\(bounti\\).*1 of its leads were closed`))
  assert.match(resumeText(out), new RegExp(`Resumed coordinating:\\n  ${RUN}  bounti \\(2 workers\\)`))
  assert.ok(home)
})

test('already bound: nothing else is read and nothing changes hands', () => {
  const s = orcaState({ held: 'run_held' })
  const out = takeBackRun({ orca: fakeOrca(s), me: NEW, here: '/c/bounti', coordinators: [] })
  assert.deepEqual(out, { status: 'bound', runId: 'run_held' })
  assert.deepEqual(s.calls, ['orchestration run-current'])
  assert.equal(resumeText(out), 'Already coordinating run_held.')
})

test("a run another conversation of this coordinator held is not taken by the hook; typed by hand, it still is", () => {
  const { dir } = coordinatorHome()
  const coordinators = [{ dir, sessions: sessions() }]
  const runs = [{ id: 'run_other', coordinator_handle: 'term_other', objective: 'other' }]
  assert.equal(ownedBySession('term_other', SESSION, coordinators), false)
  assert.equal(ownedBySession('term_other', '3fc6a655-de9e-4914-84d3-67f43f3a8e89', coordinators), true, "Orca's claude_<id> spelling matches the provider id")
  assert.equal(ownedBySession(OLD, SESSION, coordinators), true)
  assert.equal(ownedBySession('term_unrecorded', SESSION, coordinators), false, 'a terminal no member recorded, with no ledger record: not taken by the hook')
  assert.equal(ownedBySession('term_unrecorded', SESSION, coordinators, { dir, runId: 'run_x', ledger: { c: { runId: 'run_x', coordinator: 'bounti' } } }), true, 'unless the lead ledger files its run under this coordinator')
  assert.equal(ownedBySession('term_unrecorded', SESSION, coordinators, { dir, runId: 'run_x', ledger: { c: { runId: 'run_x', coordinator: 'errand' } } }), false)
  assert.equal(ownedBySession(OLD, SESSION, coordinators, { dir: '/c/elsewhere' }), false, "a terminal recorded under another coordinator's folder")
  const hook = orcaState({ runs })
  assert.equal(takeBackRun({ orca: fakeOrca(hook), me: NEW, here: dir, coordinators, owned: (h) => ownedBySession(h, SESSION, coordinators) }).status, 'none')
  assert.ok(!hook.calls.some((c) => c.includes('run-use')))
  const typed = orcaState({ runs })
  assert.equal(takeBackRun({ orca: fakeOrca(typed), me: NEW, here: dir, coordinators }).status, 'resumed')
})

test('the hook acts only for a resumed coordinator session in its folder, from an Orca terminal, with no handover pending', () => {
  const { home, dir } = coordinatorHome()
  const env = { ORCA_TERMINAL_HANDLE: NEW, ORCA_AGENT_PANE: 'e65aea05:a97b3314' }
  const input = (over = {}) => ({ session_id: SESSION, cwd: dir, source: 'resume', ...over })
  const run = (inp, e = env) => { const s = orcaState(); const note = coordinatorResume(inp, { env: e, home, orca: fakeOrca(s) }); return { note, s } }
  for (const source of ['startup', 'compact', 'clear']) {
    const { note, s } = run(input({ source }))
    assert.equal(note, null, `nothing on ${source}`)
    assert.deepEqual(s.calls, [])
  }
  assert.equal(run(input(), {}).note, null, 'not in an Orca terminal')
  assert.equal(run(input({ cwd: home })).note, null, 'not a coordinator folder')
  writeFileSync(join(dir, '.orca-flow-handover.json'), JSON.stringify({ version: 1, phase: 'adopting' }))
  const pending = run(input())
  assert.equal(pending.note, null, 'a pending handover: its target runs run-use itself')
  assert.deepEqual(pending.s.calls, [], 'Orca is not even asked')
  const { note, s } = (() => { const r = coordinatorHome(); const st = orcaState(); return { note: coordinatorResume(input({ cwd: join(r.dir, 'notes') }), { env, home: r.home, orca: fakeOrca(st) }), s: st } })()
  assert.equal(note, null, 'a folder that does not exist is not a coordinator')
  assert.deepEqual(s.calls, [])
  assert.equal(coordinatorDirOf(join(dir, '..', '..'), join(home, 'orca', 'coordinators')), null)
})

test("a lead or worker resumed in its coordinator's own folder never takes the coordinator's run", () => {
  const { home, dir } = coordinatorHome()
  const env = { ORCA_TERMINAL_HANDLE: NEW }
  const transcript = (first) => { const p = join(home, `${Math.random()}.jsonl`); writeFileSync(p, JSON.stringify({ type: 'user', message: { role: 'user', content: first } }) + '\n'); return p }
  for (const first of ['You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nYour task ID is: task_1', 'Your role: lead. Own the restart fix.']) {
    const s = orcaState()
    assert.equal(coordinatorResume({ session_id: 'lead-session', cwd: dir, source: 'resume', transcript_path: transcript(first) }, { env, home, orca: fakeOrca(s) }), null, first.slice(0, 40))
    assert.deepEqual(s.calls, [])
  }
  const s = orcaState()
  assert.match(coordinatorResume({ session_id: SESSION, cwd: dir, source: 'resume', transcript_path: transcript('You are the bounti coordinator.') }, { env, home, orca: fakeOrca(s) }), /took back run/)
})

test('the hook never fails the session: an Orca error is one line that says to run orca-flow resume', () => {
  const { home, dir } = coordinatorHome()
  const note = coordinatorResume({ session_id: SESSION, cwd: dir, source: 'resume' }, { env: { ORCA_TERMINAL_HANDLE: NEW }, home, orca: () => { throw new Error('orca is not running') } })
  assert.match(note, /could not check this terminal's run at resume \(orca is not running\): run `orca-flow resume` once/)
})

// ---------- the hook as Claude Code runs it ----------

/** A fake `orca` command for the spawned hook: answers from a state file and logs each call. */
function fakeBin(state, { sleep = 0, me = NEW } = {}) {
  const bin = mkdtempSync(join(realpathSync(tmpdir()), 'fake-orca-'))
  const file = join(bin, 'state.json')
  writeFileSync(file, JSON.stringify(state))
  writeFileSync(join(bin, 'orca'), `#!${process.execPath}
const fs = require('node:fs')
const file = ${JSON.stringify(file)}
const s = JSON.parse(fs.readFileSync(file, 'utf8'))
const args = process.argv.slice(2).filter((a) => a !== '--json')
fs.appendFileSync(${JSON.stringify(join(bin, 'calls.log'))}, args.join(' ') + '\\n')
if (${sleep}) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${sleep})
const ok = (result) => { console.log(JSON.stringify({ ok: true, result })); process.exit(0) }
const [a, b] = args
if (process.env.ORCA_TERMINAL_HANDLE !== ${JSON.stringify(me)}) { console.log(JSON.stringify({ ok: false, error: { message: 'wrong terminal' } })); process.exit(1) }
if (b === 'run-current') ok({ runId: s.held })
if (a === 'terminal' && b === 'list') ok({ terminals: s.terminals })
if (b === 'run-list') ok({ runs: s.runs })
if (b === 'worker-list') ok({ workers: s.workers[args[3]] || [] })
if (b === 'run-use') { s.held = args[3]; fs.writeFileSync(file, JSON.stringify(s)); ok({ runId: args[3] }) }
console.log(JSON.stringify({ ok: false, error: { message: 'not found' } })); process.exit(1)
`, { mode: 0o755 })
  return { bin, held: () => JSON.parse(readFileSync(file, 'utf8')).held, calls: () => existsSync(join(bin, 'calls.log')) ? readFileSync(join(bin, 'calls.log'), 'utf8').trim().split('\n') : [] }
}

function hook(home, bin, input, extra = {}) {
  const started = Date.now()
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, ORCA_CLI_BIN_DIR: bin, ORCA_TERMINAL_HANDLE: NEW, ORCA_AGENT_PANE: 'e65aea05:a97b3314', ...extra } })
  return { status: r.status, stderr: r.stderr, out: r.stdout ? JSON.parse(r.stdout) : null, ms: Date.now() - started }
}

test('end to end: Orca resumes the coordinator in a new pane, the hook takes back its run, and run-current names it with no one typing resume', () => {
  const { home, dir } = coordinatorHome()
  const orca = fakeBin(orcaState())
  const r = hook(home, orca.bin, { session_id: SESSION, cwd: dir, hook_event_name: 'SessionStart', source: 'resume' })
  assert.equal(r.status, 0)
  assert.equal(r.stderr, '')
  assert.equal(orca.held(), RUN, 'run-current now names the run')
  assert.equal(r.out.hookSpecificOutput.hookEventName, 'SessionStart')
  assert.match(r.out.hookSpecificOutput.additionalContext, new RegExp(`^Orca Flow: this terminal took back run ${RUN}`))
  // Resumed again (a second wake): already bound, nothing changes hands.
  const again = hook(home, orca.bin, { session_id: SESSION, cwd: dir, hook_event_name: 'SessionStart', source: 'resume' })
  assert.match(again.out.hookSpecificOutput.additionalContext, new RegExp(`this terminal coordinates ${RUN}; nothing to take back`))
  assert.equal(orca.calls().filter((c) => c.startsWith('orchestration run-use')).length, 1)
})

test('the hook asks Orca nothing about terminals of other coordinators or unknown ones', () => {
  const { dir } = coordinatorHome()
  const coordinators = [{ dir, sessions: sessions() }, { dir: '/c/errand', sessions: { members: [{ id: 'e', orcaSession: 'errand-session', terminals: ['term_errand'] }] } }]
  const runs = [{ id: 'run_errand', coordinator_handle: 'term_errand' }, { id: 'run_peer', coordinator_handle: 'peer:peerconv_1' }, { id: 'run_gone', coordinator_handle: 'term_unknown' }, { id: RUN, coordinator_handle: OLD, objective: 'bounti' }]
  const s = orcaState({ runs })
  const out = takeBackRun({ orca: fakeOrca(s), me: NEW, here: dir, coordinators, owned: (h, runId) => ownedBySession(h, SESSION, coordinators, { dir, runId, ledger: {} }) })
  assert.equal(out.run.id, RUN)
  assert.deepEqual(s.calls.filter((c) => c.startsWith('terminal show')), [], 'no terminal show at all: the member record says where OLD ran')
  assert.deepEqual(s.calls.filter((c) => c.includes('worker-list')), [`orchestration worker-list --run ${RUN}`])
})

test('end to end: a slow Orca cannot hold the session: the hook gives up within its budget, exits 0 and changes nothing', () => {
  const { home, dir } = coordinatorHome()
  const orca = fakeBin(orcaState(), { sleep: 3000 })
  const r = hook(home, orca.bin, { session_id: SESSION, cwd: dir, hook_event_name: 'SessionStart', source: 'resume' }, { ORCA_FLOW_RESUME_BUDGET_MS: '1000' })
  assert.equal(r.status, 0)
  assert.ok(r.ms < 2500, `took ${r.ms} ms`)
  assert.equal(orca.held(), null)
  assert.match(r.out.hookSpecificOutput.additionalContext, /could not check this terminal's run at resume.*run `orca-flow resume` once/)
})

test('end to end: during a pending handover the hook does nothing at all', () => {
  const { home, dir } = coordinatorHome()
  writeFileSync(join(dir, '.orca-flow-handover.json'), '{}')
  const orca = fakeBin(orcaState())
  const r = hook(home, orca.bin, { session_id: SESSION, cwd: dir, hook_event_name: 'SessionStart', source: 'resume' })
  assert.equal(r.status, 0)
  assert.equal(r.out, null)
  assert.deepEqual(orca.calls(), [])
})

test('a tab closed while Orca runs: Orca unbinds the run, and the lead ledger names the terminal that coordinated it', () => {
  // Live on Orca 1.4.291: closing the coordinator terminal (or its process dying) left run_1e954a75b625 with coordinator_handle null.
  const { dir } = coordinatorHome()
  const coordinators = [{ dir, sessions: sessions() }]
  const ledger = {
    ctx_a: { runId: 'run_closed', coordinatorHandle: 'term_1ac75815', seen: '2026-12-08' },
    ctx_b: { runId: 'run_closed', coordinatorHandle: OLD, seen: '2026-12-09' },
    ctx_c: { runId: 'run_theirs', coordinatorHandle: 'term_other', seen: '2026-12-09' }
  }
  const runs = [{ id: 'run_unbound', coordinator_handle: null }, { id: 'run_theirs', coordinator_handle: null, objective: 'theirs' }, { id: 'run_closed', coordinator_handle: null, objective: 'closed' }, { id: RUN, coordinator_handle: OLD, objective: 'bounti' }]
  const s = orcaState({ runs })
  s.workers.run_closed = [{ terminal: 'term_lead', terminalState: 'retained' }]
  s.workers.run_theirs = [{ terminal: 'term_x', terminalState: 'retained' }]
  const owned = (h) => ownedBySession(h, SESSION, coordinators)
  const out = takeBackRun({ orca: fakeOrca(s), me: NEW, here: dir, coordinators, owned, ledger })
  assert.equal(out.run.id, RUN, 'a run still bound to the dead terminal comes first')
  assert.deepEqual(out.others.map((r) => r.id), ['run_closed'], "the unbound run of this conversation is next; another conversation's is not offered")
  const unboundOnly = orcaState({ runs: runs.filter((r) => r.id !== RUN) })
  unboundOnly.workers.run_closed = s.workers.run_closed
  const taken = takeBackRun({ orca: fakeOrca(unboundOnly), me: NEW, here: dir, coordinators, owned, ledger })
  assert.equal(taken.run.id, 'run_closed')
  assert.ok(unboundOnly.calls.includes('orchestration run-use --id run_closed'))
  const none = orcaState({ runs: runs.filter((r) => r.id !== RUN) })
  assert.equal(takeBackRun({ orca: fakeOrca(none), me: NEW, here: dir, coordinators, owned, ledger: {} }).status, 'none', 'no ledger record: an unbound run is never guessed')
})

// ---------- 2026-12-10 reboot: a finished handover's record stopped every take-back ----------
// Both coordinator folders kept the record of their 2026-11-24 handover (phase complete, adopted
// moved); the hook read any record as a handover under way and returned before asking Orca. So the
// orca-flow coordinator, resumed by Orca in term_18b9bbbd at 09:37:18Z, never took back
// run_c6f68aa34a71 (held by its dead term_63509aba), and bounti's run came back only when its
// coordinator ran `orca-flow resume` by hand (09:33:03Z), as orca-flow's did on 12-09.

test('handoverPending: only a record still under way counts; a finished one stays and does not', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'handover-'))
  assert.equal(handoverPending(dir), false, 'no record')
  const write = (v) => writeFileSync(join(dir, '.orca-flow-handover.json'), typeof v === 'string' ? v : JSON.stringify(v))
  write({ version: 1, phase: 'complete', adopted: 'moved' })
  assert.equal(handoverPending(dir), false)
  for (const phase of ['prepared', 'launching', 'delivered', 'adopting']) { write({ version: 1, phase }); assert.equal(handoverPending(dir), true, phase) }
  write('{}'); assert.equal(handoverPending(dir), true, 'no phase: unclear, so under way')
  write('{"version":1,"pha'); assert.equal(handoverPending(dir), true, 'unreadable: under way')
  assert.equal(handoverPending(dir, () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) }), true)
})

test('end to end, real records: the orca-flow coordinator resumed by Orca takes back run_c6f68aa34a71 despite its finished handover record', () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'coord-resume-'))
  const dir = join(home, 'orca', 'coordinators', 'orca-flow')
  mkdirSync(dir, { recursive: true })
  const ws = 'c769cefa-3aef-4db4-b5b7-64941038b3c9::' + dir
  const me = 'term_18b9bbbd-9c25-406e-a4ae-e0fa959340aa', dead = 'term_63509aba-54aa-4bd0-adda-c9d6d70fa80d', run = 'run_c6f68aa34a71'
  const member = { id: JSON.stringify([ws, 'session', '41542e22-d2ac-4c18-8530-4393f29ad333']), orcaSession: '41542e22-d2ac-4c18-8530-4393f29ad333', agentType: 'claude', resumeSessionId: 'baa28b3b-e718-4f88-b298-1d931f21fef1',
    terminals: ['term_02c1e722-e907-4918-8905-6473a811ae9d', 'term_1806655a-a5e0-4461-89a7-e0cf0c4fc75f', dead, me] }
  const codex = { id: JSON.stringify([ws, 'session', 'codex_7cd599c0_dc38_4039_b2f6_e4f0e1ff8a70']), orcaSession: 'codex_7cd599c0_dc38_4039_b2f6_e4f0e1ff8a70', agentType: 'codex', terminals: ['term_0d5978c8-c551-4181-a7b5-6649265ec58d', 'term_f69eeebc-efb3-4fda-89de-683b1534b023'] }
  writeFileSync(join(dir, 'coordinator.json'), JSON.stringify({ name: 'orca-flow', repos: ['orca-flow'], sessions: { version: 1, current: member.id, members: [codex, member] } }))
  writeFileSync(join(dir, '.orca-flow-handover.json'), JSON.stringify({ version: 1, source: codex.id, provider: 'claude', dir, phase: 'complete', runs: [{ id: run, coordinator_handle: 'term_f69eeebc-efb3-4fda-89de-683b1534b023' }], adopted: 'moved' }))
  const orca = fakeBin({ held: null, calls: [], terminals: [{ handle: me }], runs: [{ id: run, coordinator_handle: dead, objective: 'Fix sidebar section padding and alignment' }, { id: 'run_a61882dbc9b2', coordinator_handle: 'term_0d5978c8-c551-4181-a7b5-6649265ec58d' }],
    workers: { [run]: [{ dispatchId: 'ctx_lead', terminal: 'term_gone', state: 'abandoned', terminalState: 'retained' }] } }, { me })
  const r = hook(home, orca.bin, { session_id: 'baa28b3b-e718-4f88-b298-1d931f21fef1', cwd: dir, hook_event_name: 'SessionStart', source: 'resume' }, { ORCA_TERMINAL_HANDLE: me })
  assert.equal(r.status, 0)
  assert.equal(orca.held(), run, 'run-current now names it: Restore no longer says the coordinator lost its run')
  assert.deepEqual(orca.calls().filter((c) => c.startsWith('orchestration run-use')), [`orchestration run-use --id ${run}`])
  assert.match(r.out.hookSpecificOutput.additionalContext, new RegExp(`took back run ${run}`))
  // While a handover is under way in that folder, the same resume still does nothing.
  writeFileSync(join(dir, '.orca-flow-handover.json'), JSON.stringify({ version: 1, dir, phase: 'adopting', runs: [] }))
  const during = fakeBin({ held: null, calls: [], terminals: [{ handle: me }], runs: [{ id: run, coordinator_handle: dead }], workers: {} }, { me })
  assert.equal(hook(home, during.bin, { session_id: 'baa28b3b-e718-4f88-b298-1d931f21fef1', cwd: dir, hook_event_name: 'SessionStart', source: 'resume' }, { ORCA_TERMINAL_HANDLE: me }).out, null)
  assert.deepEqual(during.calls(), [])
})
