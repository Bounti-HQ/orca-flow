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
import { coordinatorDirOf, ownedBySession, resumeNote, resumeText, takeBackRun } from '../skills/orca-flow/scripts/resume.mjs'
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
  assert.equal(ownedBySession('term_unrecorded', SESSION, coordinators), true, 'a terminal no member recorded: the folder rule, as orca-flow resume')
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

test('the hook never fails the session: an Orca error is one line that says to run orca-flow resume', () => {
  const { home, dir } = coordinatorHome()
  const note = coordinatorResume({ session_id: SESSION, cwd: dir, source: 'resume' }, { env: { ORCA_TERMINAL_HANDLE: NEW }, home, orca: () => { throw new Error('orca is not running') } })
  assert.match(note, /could not check this terminal's run at resume \(orca is not running\): run `orca-flow resume` once/)
})

// ---------- the hook as Claude Code runs it ----------

/** A fake `orca` command for the spawned hook: answers from a state file and logs each call. */
function fakeBin(state, { sleep = 0 } = {}) {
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
if (process.env.ORCA_TERMINAL_HANDLE !== ${JSON.stringify(NEW)}) { console.log(JSON.stringify({ ok: false, error: { message: 'wrong terminal' } })); process.exit(1) }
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
