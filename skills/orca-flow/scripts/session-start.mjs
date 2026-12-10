#!/usr/bin/env node
// Claude Code SessionStart hook: gives a lead its role back when its session resumes or compacts.
// A lead's instructions came once, with its first prompt ("Your role: lead") or when the user made
// it a lead later (recorded with `orca-flow role lead`, see roles.mjs). After a resume or a
// compaction nothing but the compaction summary carried them. On source `resume` and `compact`,
// and on `startup` only for a session with a record, a lead (hookRole in stop-check.mjs, the same
// rule the Stop hook and the sidebar use) gets a short bootstrap as additionalContext: its role and
// the two files to read again. Anyone else (a coordinator, a worker, a chat the user started, a
// cleared record) gets nothing. Not gated by the messageFormat opt-in. On resume and compact it also
// gives the sidebar's skill-reload note to a session a "Reload skills" request names
// (reload-check.mjs): a compaction or a resume is a turn boundary too. Any error: exit 0, no output.
//
// A coordinator's session that resumes (source `resume`: Orca restored it after a restart, or the
// sidebar woke it, each time in a new terminal) takes back the run its earlier terminal coordinated,
// with the same function as `orca-flow resume` (resume.mjs), and is told which in one line. Not on
// `startup`: a new conversation in a coordinator folder is a handover target or a manual split,
// which get their run named and claim it themselves, or a fresh coordinator whose first turn runs
// `orca-flow resume` (roles/coordinator.md). Never while a handover is under way in that folder (its
// target runs run-use itself and must not resume); a finished one's record (phase complete) stays and
// does not count. Bounded: every Orca call shares RESUME_BUDGET_MS,
// inside the hook's 10 s timeout; on any error or timeout no run changes hands and the note says to
// run `orca-flow resume` by hand.
//
// Environment for tests: HOME moves ~ (and ~/orca/coordinators), ORCA_FLOW_DIR moves ~/.orca-flow,
// ORCA_CLI_BIN_DIR moves the orca command, ORCA_FLOW_RESUME_BUDGET_MS shortens the take-back's budget.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { coordinatorDirOf, coordinatorRecords, handoverPending, ownedBySession, resumeNote, takeBackRun } from './resume.mjs'
import { flowDir, recordedRole } from './roles.mjs'
import { firstPromptOf, hookRole, skillOf } from './stop-check.mjs'
import { reloadNote } from './reload-check.mjs'

/** What a lead reads at once, with the skill's files as the agent reaches them (through the link). */
export function leadBootstrap(skill) {
  return [
    'Your role: lead. (Orca Flow restates it each time this session resumes or is compacted.)',
    `Read ${join(skill, 'SKILL.md')} and ${join(skill, 'roles', 'lead.md')} now and follow the lead role.`,
    'Implementation and parallel work go to tracked Orca workers (orca-flow dispatch, or plan start for several tasks), never to native subagents; those are only for read-only lookups (Explore).',
    "Before the first worker on a new fix or workstream whose plan isn't in the user's own words (a bug, a ticket, a handed plan), question the user one question per turn and start workers only after their yes on the plan.",
    'If you were dispatched, worker_done applies to the whole workstream, not to a first deliverable: send it only when the user says the workstream is done or the PR is merged.'
  ].join('\n')
}

/** The hook's answer: the additionalContext output for a lead, else null. */
export function bootstrap(input, { env = process.env, home = homedir(), script = process.argv[1] } = {}) {
  if (!input || typeof input !== 'object' || !env.ORCA_AGENT_PANE) return null
  const source = input.source
  if (source !== 'resume' && source !== 'compact' && source !== 'startup') return null
  const data = flowDir(env, home)
  const session = input.session_id
  // A fresh start carries its role line in its own first prompt; only a record needs restating.
  if (source === 'startup' && recordedRole(data, session) !== 'lead') return null
  const cwd = resolve(input.cwd || process.cwd())
  const role = hookRole({ cwd, home, data, session, first: () => firstPromptOf(input.transcript_path) })
  if (role !== 'lead') return null
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: leadBootstrap(skillOf(script)) } }
}

/** How long the whole take-back may spend on Orca calls (the hook's own timeout is 10 s). */
export const RESUME_BUDGET_MS = 7_000

/** `orca <args> --json`, synchronous, within what is left of `deadline`; the result, or a throw. */
export function orcaWithin(deadline, env = process.env, now = Date.now) {
  const bin = [env.ORCA_CLI_BIN_DIR && join(env.ORCA_CLI_BIN_DIR, 'orca'), '/Applications/Orca.app/Contents/Resources/bin/orca'].find((p) => p && existsSync(p)) ?? 'orca'
  return (args) => {
    const left = deadline - now()
    if (left < 250) throw new Error('out of time')
    const parsed = JSON.parse(execFileSync(bin, [...args, '--json'], { encoding: 'utf8', env, maxBuffer: 32 * 1024 * 1024, timeout: left, stdio: ['ignore', 'pipe', 'ignore'] }))
    if (!parsed.ok) throw new Error(parsed.error?.message ?? `orca ${args.join(' ')} failed`)
    return parsed.result
  }
}

/** Orca's dispatch preamble, or a lead's role line: a session started as someone's worker or lead. */
const DISPATCHED = /You are a dispatched worker|Your task ID is:|your role: lead\b/i

/** Pure but for reading its transcript and the role store: whether this session was dispatched (a worker or lead), not a coordinator. */
export function dispatched(input, env = process.env, home = homedir()) {
  if (recordedRole(flowDir(env, home), input?.session_id) === 'lead') return true
  return DISPATCHED.test(firstPromptOf(input?.transcript_path) ?? '')
}

/**
 * A resumed coordinator session takes back its run (takeBackRun): only on source `resume`, in a
 * coordinator folder (~/orca/coordinators/<name>), from an Orca terminal, with no handover pending
 * there, not a lead or worker that runs in that folder (dispatched), and only a run whose closed
 * terminal was this conversation's (ownedBySession). Returns the
 * line for the coordinator, or null when this is not such a session.
 */
export function coordinatorResume(input, { env = process.env, home = homedir(), orca } = {}) {
  if (input?.source !== 'resume' || !env.ORCA_TERMINAL_HANDLE) return null
  const root = join(home, 'orca', 'coordinators')
  const dir = coordinatorDirOf(input.cwd || process.cwd(), root)
  // A finished handover's record stays (phase complete): only one still under way stops the take-back.
  if (!dir || !existsSync(join(dir, 'coordinator.json')) || handoverPending(dir)) return null
  // A lead or worker can run in its coordinator's own folder: it is not the coordinator.
  if (dispatched(input, env, home)) return null
  try {
    const coordinators = coordinatorRecords(root)
    let ledger = {}
    try { ledger = JSON.parse(readFileSync(join(flowDir(env, home), 'leads.json'), 'utf8')) } catch {}
    const out = takeBackRun({
      ledger,
      orca: orca ?? orcaWithin(Date.now() + (Number(env.ORCA_FLOW_RESUME_BUDGET_MS) || RESUME_BUDGET_MS), env), me: env.ORCA_TERMINAL_HANDLE, here: dir, coordinators,
      owned: (handle, runId) => ownedBySession(handle, input.session_id, coordinators, { dir, runId, ledger })
    })
    return resumeNote(out)
  } catch (e) {
    return `Orca Flow could not check this terminal's run at resume (${e.message}): run \`orca-flow resume\` once.`
  }
}

/** Every note this hook gives, in one output: a lead's bootstrap, a resumed coordinator's run and, on resume or compact, the skill-reload note. */
export function startNotes(input, options = {}) {
  let lead = null
  let reload = null
  let run = null
  try { lead = bootstrap(input, options)?.hookSpecificOutput.additionalContext ?? null } catch {}
  try { run = coordinatorResume(input, options) } catch {}
  if (input?.source === 'resume' || input?.source === 'compact') try { reload = reloadNote(input, 'SessionStart', options) } catch {}
  const text = [lead, run, reload].filter(Boolean).join('\n\n')
  return text ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } } : null
}

async function main() {
  try {
    let raw = ''
    for await (const chunk of process.stdin) raw += chunk
    const out = startNotes(JSON.parse(raw))
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`)
  } catch {}
}

// Run as the hook, not when a test imports it. Never exit non-zero: Claude Code would show the error.
if (process.argv[1]?.endsWith('session-start.mjs')) {
  process.exitCode = 0
  await main()
}
