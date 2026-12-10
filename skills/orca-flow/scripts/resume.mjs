// A coordinator takes back the run its earlier terminal coordinated: one function for both
// `orca-flow resume` (orca-flow.mjs, typed by the coordinator) and the SessionStart hook
// (session-start.mjs), which runs it on its own when a coordinator's session resumes in a new
// terminal (after a restart Orca restores the conversation in a new pane, and the run stays bound
// to the old, closed terminal until this terminal claims it). Orca only lets a terminal claim a run
// itself (`run-use`, from that terminal), so this runs in the coordinator's own terminal.
//
// No dependencies; `orca` is passed in (a synchronous `orca <args> --json` that returns the result
// or throws), so tests drive it with a fake.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'

/** The handover record a coordinator folder holds (src/handover.ts HANDOVER_FILE): kept after the handover, with phase `complete`. */
export const HANDOVER_FILE = '.orca-flow-handover.json'

/**
 * Whether a handover is still under way in coordinator folder `dir`: its record is there and not
 * `complete` (src/handover.ts keeps a finished record, phase `complete`, until the next handover).
 * A record that cannot be read counts as under way: nothing takes a run while it is unclear.
 */
export function handoverPending(dir, read = readFileSync) {
  let text
  try { text = read(join(dir, HANDOVER_FILE), 'utf8') } catch (e) { return e?.code !== 'ENOENT' }
  try { return JSON.parse(text)?.phase !== 'complete' } catch { return true }
}

/**
 * Pure: of Orca's runs, the ones this coordinator should take back. A run is coordinated from a
 * terminal; when the coordinator slept, that terminal closed. Orca still records the folder a
 * closed terminal ran in, so a run whose closed terminal ran in this folder, and that still has
 * workers, is this coordinator's. Leads Orca abandoned in a restart count: their terminals are
 * retained, and restoring them (the sidebar's Restore) needs this coordinator to hold their run.
 *
 * Which terminal: after a restart Orca keeps the run bound to the old, dead terminal
 * (`coordinator_handle`); when the terminal is closed while Orca runs (a tab closed, a coordinator
 * put to sleep), Orca unbinds the run (`coordinator_handle` null), and `lastHandle(runId)` (the lead
 * ledger's record of it) names the terminal that coordinated it. Runs still bound come first.
 * `owned(handle)`: whether that closed terminal belonged to this session (the hook asks; a
 * coordinator typing `orca-flow resume` decides for itself, so by default every one does).
 */
export function runsToResume({ runs, me, here, live, dirOf, activeWorkers, owned = () => true, lastHandle = () => null }) {
  const handleOf = (r) => r.coordinator_handle || (r.coordinator_handle === null && r.id !== 'run_unbound' ? lastHandle(r.id) : null)
  const mine = runs.filter((r) => {
    const h = handleOf(r)
    return h && h !== me && !live.has(h) && owned(h, r.id) && dirOf(h) === here && activeWorkers(r.id) > 0
  })
  return [...mine.filter((r) => r.coordinator_handle), ...mine.filter((r) => !r.coordinator_handle)]
}

/** Pure: the terminal that last coordinated each run, as the lead ledger (leads.json) recorded it: the most recently seen entry's `coordinatorHandle`. */
export function lastHandles(ledger) {
  const best = new Map()
  for (const e of Object.values(ledger ?? {})) {
    if (!e?.runId || !e.coordinatorHandle) continue
    const had = best.get(e.runId)
    if (!had || String(e.seen ?? '') >= String(had.seen ?? '')) best.set(e.runId, e)
  }
  return (runId) => best.get(runId)?.coordinatorHandle ?? null
}

/**
 * Pure: the folder a run's coordinator terminal ran in. Orca's record of it (`terminal show`) is
 * gone after Orca restarts (the handle is stale), so the coordinator whose recorded session
 * terminals (coordinator.json `sessions`) include it says.
 */
export function dirOfHandle(handle, { shown, coordinators }) {
  const dir = shown?.worktreePath || shown?.worktreeId?.split('::')[1]
  if (dir) return dir
  return memberOfHandle(handle, coordinators)?.dir ?? null
}

/** Pure: the coordinator member (coordinator.json `sessions.members`) whose recorded terminals include `handle`, with its coordinator's folder. */
export function memberOfHandle(handle, coordinators) {
  for (const c of coordinators ?? []) {
    const m = c.sessions?.members?.find((m) => m.terminals?.includes(handle) || m.bindings?.some((b) => b.terminal === handle))
    if (m) return { dir: c.dir, member: m }
  }
  return null
}

/** Pure: one spelling for a conversation id: Orca's `claude_<uuid with _>` and the provider's `<uuid>` compare equal. */
const normalId = (id) => String(id).replace(/^(claude|codex|gemini|agy)_/, '').replaceAll('_', '-').toLowerCase()

/** Pure: the ids a member's conversation is known by: its own id's session part (`["<workspace>","session","<id>"]`), Orca's session ids and the provider's resume id. */
function idsOfMember(m) {
  let own = null
  try { const parsed = JSON.parse(m.id); own = Array.isArray(parsed) ? parsed[parsed.length - 1] : null } catch {}
  return [own, m.orcaSession, m.resumeSessionId, ...(m.bindings ?? []).map((b) => b.orcaSession)].filter((id) => typeof id === 'string' && id).map(normalId)
}

/**
 * Pure: whether a closed coordinator terminal belonged to the conversation `session` (the provider's
 * session id the hook is given) of the coordinator in `dir`, decided without asking Orca. A terminal
 * a member of this coordinator recorded is this conversation's only when that member is it; one
 * recorded under another coordinator never is. One no member recorded is this coordinator's when the
 * lead ledger files its run under this coordinator (its folder name), as the sidebar recorded it.
 */
export function ownedBySession(handle, session, coordinators, { dir = null, runId = null, ledger = {} } = {}) {
  const found = memberOfHandle(handle, coordinators)
  if (found) return (!dir || found.dir === dir) && !!session && idsOfMember(found.member).includes(normalId(session))
  if (!dir || !runId) return false
  const key = basename(dir)
  return Object.values(ledger ?? {}).some((e) => e?.runId === runId && e.coordinator === key)
}

/** Pure: a run's workers Orca abandoned in a restart: their terminal was gone when it came back, and is still retained for them. */
export const lostWorkers = (workers) => workers.filter((w) => w.state === 'abandoned' && w.terminalState === 'retained')

/**
 * Takes back, for terminal `me`, the run its coordinator's earlier terminal coordinated: nothing
 * when `me` already holds a run (one run per terminal; run-use would release it), else the newest
 * run whose closed coordinator terminal ran in `here` (and, with `owned`, belonged to this session)
 * and still has workers; `ledger` (leads.json) names that terminal for a run Orca unbound when it
 * closed. Returns what happened:
 *   { status: 'bound', runId }                        already coordinating a run: nothing changed
 *   { status: 'none' }                                nothing to take back
 *   { status: 'resumed', run, lost, others }          took back `run` ({ id, objective, workers });
 *                                                     `lost`: its leads Orca closed in a restart;
 *                                                     `others`: further runs, for other terminals
 * Throws when Orca cannot say whether `me` holds a run, or a call fails.
 */
export function takeBackRun({ orca, me, here, coordinators = [], owned, ledger = {}, exists = existsSync, realpath = realpathSync }) {
  if (!me) throw new Error('run this from your coordinator session in Orca')
  const bound = () => {
    const current = orca(['orchestration', 'run-current'])
    if (current?.runId === null) return null
    if (typeof current?.runId !== 'string' || !current.runId) throw new Error('Orca could not verify this coordinator terminal has no bound run.')
    return current.runId
  }
  const held = bound()
  if (held) return { status: 'bound', runId: held }
  const tryOrca = (args) => {
    try { return orca(args) } catch { return null }
  }
  const live = new Set((orca(['terminal', 'list']).terminals ?? []).map((t) => t.handle))
  const workers = new Map()
  const listed = (run) => {
    if (!workers.has(run)) workers.set(run, tryOrca(['orchestration', 'worker-list', '--run', run])?.workers ?? [])
    return workers.get(run)
  }
  const activeWorkers = (run) => listed(run).filter((w) => w.terminal && w.terminalState !== 'released').length
  // A terminal a coordinator member recorded ran in that coordinator's folder: no need to ask Orca.
  const dirs = new Map()
  const dirOf = (handle) => {
    if (!dirs.has(handle)) {
      const dir = memberOfHandle(handle, coordinators)?.dir ?? dirOfHandle(handle, { shown: tryOrca(['terminal', 'show', '--terminal', handle])?.terminal, coordinators })
      dirs.set(handle, dir && exists(dir) ? realpath(dir) : dir)
    }
    return dirs.get(handle)
  }
  // run-list is newest first. `run-use` keeps only the Run it names, so a terminal takes back one:
  // the newest that still has workers. Any others are listed so they can go to other terminals.
  const [take, ...others] = runsToResume({ runs: orca(['orchestration', 'run-list', '--limit', '30', '--full']).runs ?? [], me, here, live, dirOf, activeWorkers, lastHandle: lastHandles(ledger), ...(owned ? { owned } : {}) })
  if (!take) return { status: 'none' }
  const again = bound()
  if (again) return { status: 'bound', runId: again }
  orca(['orchestration', 'run-use', '--id', take.id])
  const describe = (r) => ({ id: r.id, objective: r.objective ?? '', workers: activeWorkers(r.id) })
  return { status: 'resumed', run: describe(take), lost: lostWorkers(listed(take.id)).length, others: others.map(describe) }
}

/** Pure: what `orca-flow resume` prints for a result of takeBackRun. */
export function resumeText(out) {
  if (out.status === 'bound') return `Already coordinating ${out.runId}.`
  if (out.status === 'none') return 'Nothing to resume.'
  const line = (r) => `  ${r.id}  ${r.objective} (${r.workers} worker${r.workers > 1 ? 's' : ''})`
  const lines = [`Resumed coordinating:\n${line(out.run)}`]
  if (out.lost) lines.push(`${out.lost} of its workers were closed when Orca restarted. Leads among them show asleep under this coordinator in the Orca Flow sidebar: click one (or Restore all) to bring it back on its own conversation.`)
  if (out.others.length) lines.push(`For each additional run, use a separate unbound coordinator terminal and run \`orca orchestration run-use --id <id>\` there:\n${out.others.map(line).join('\n')}`)
  return lines.join('\n')
}

/** Pure: the hook's one line for the coordinator: which run this terminal took back, or none. */
export function resumeNote(out) {
  if (out.status === 'bound') return `Orca Flow: this terminal coordinates ${out.runId}; nothing to take back.`
  if (out.status === 'none') return 'Orca Flow: no earlier run to take back for this terminal.'
  const lost = out.lost ? ` ${out.lost} of its leads were closed when Orca restarted: the sidebar relinks running ones and offers Restore for the rest.` : ''
  const others = out.others.length ? ` Other runs of yours with a closed coordinator: ${out.others.map((r) => r.id).join(', ')} (each needs its own unbound terminal and \`orca orchestration run-use --id <id>\`).` : ''
  return `Orca Flow: this terminal took back run ${out.run.id} (${out.run.objective}) from your earlier, closed terminal, so its leads report here again; no need to run \`orca-flow resume\`.${lost}${others}`
}

/** The coordinator folder (`<root>/<name>`) that `cwd` is in, or null. Both are resolved through links. */
export function coordinatorDirOf(cwd, root) {
  let real
  let base
  try { real = realpathSync(resolve(cwd)); base = realpathSync(root) } catch { return null }
  const rel = relative(base, real)
  if (!rel || rel.startsWith('..') || rel.startsWith(sep)) return null
  return join(base, rel.split(sep)[0])
}

/** The coordinator folders under `root` with their recorded sessions: what dirOfHandle and ownedBySession read. */
export function coordinatorRecords(root) {
  let names = []
  try { names = readdirSync(root) } catch { return [] }
  const out = []
  for (const name of names) {
    const dir = join(root, name)
    try { out.push({ dir, sessions: JSON.parse(readFileSync(join(dir, 'coordinator.json'), 'utf8')).sessions }) } catch {}
  }
  return out
}
