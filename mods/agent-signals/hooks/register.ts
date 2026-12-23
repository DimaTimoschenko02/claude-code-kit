// agent-signals: the catcher of agent outcomes. After every main-thread reply, code (no model) reads the transcript
// since its cursor and the agent reports `agent.report` caught meanwhile, finds calls of named agents (an Agent call whose `subagent_type` has a definition file of ours:
// the project's `.claude/agents/<name>.md` or the user's `~/.claude/agents/<name>.md`; built-in and plugin types are
// skipped), and keeps an outcome window per call: the result, then what the main thread did next for up to two more
// turns, or up to the owner's next message. When windows close, ONE Sonnet completion per run reads all of them and
// answers one entry each; code checks the entry's fields and appends it to `<agentsDir>/<agent>/<agent>-journal.md`,
// creating the agent's folder note and journal on its first entry. No call and no closed window: no model call.
//
// Why a completion, not a subagent: a plugin-spawned subagent's hand-back arrives on the main thread as a prompt and
// starts a turn (stop-point measured it) — on every reply, a loop.
//
// The cursor, the open windows and the calls waiting for a background report live in one file per session under
// `~/.claude/state/agent-signals/`, so a restart or a resume goes on where it stopped; `$.state` holds only the
// single-flight claim of the run in flight.

import type { EngineInterface, Register, SessionMessage } from 'claude-code'
import { atom, update } from 'claude-code'
import type { AgentSignalsRun } from '../types'
import type { AgentRef, Fields, OutcomeWindow, Report, SignalsFile, Usage } from './logic'
import {
  CATCHER_MODEL,
  CATCHER_TIMEOUT_MS,
  FIRST_READ,
  MAX_ATTEMPTS,
  advance,
  agentNamesIn,
  basename,
  catcherPrompt,
  checkLinesOf,
  checkSummary,
  costLine,
  dirname,
  entryText,
  expandHome,
  failureReason,
  fallbackFields,
  folderFor,
  foldWorktree,
  hashFrom,
  projectOfAgentsDir,
  siblingRoots,
  isValidName,
  fromLastTurns,
  handedIn,
  journalHead,
  keepReport,
  journalName,
  isOurJournal,
  outcomesName,
  mainProject,
  maxTokensFor,
  mocText,
  noTranscriptError,
  normFile,
  parseCatcherReply,
  pickBatch,
  projectChain,
  settle,
  tildePath,
  toSlash,
  withStop,
  worktreeMain,
} from './logic'

const IDLE: AgentSignalsRun = { startedAt: null, dirty: false, turnSeq: 0, reports: [] }
const RUN = atom({ plugin: 'agent-signals', key: 'run' } as const, IDLE)
/** An older build's state, or none, with every field. */
const normRun = (v: Partial<AgentSignalsRun> | undefined): AgentSignalsRun => ({ ...IDLE, ...v, reports: Array.isArray(v?.reports) ? v.reports : [] })
const change = ($: EngineInterface, fn: (v: AgentSignalsRun) => AgentSignalsRun): Promise<AgentSignalsRun> => update($, RUN, v => fn(normRun(v)))
const COMMAND = 'agent-signals'
/** A claim older than this is a run that died with a reload or a crash: the next reply takes it over. */
const STALE_MS = 300_000
const LOG_MAX = 2_000
/** Pages of 4096 rows one run reads after its cursor before it leaves the rest to the next run. */
const PAGES_MAX = 4

type Options = { agentsDir: string; firstRunTurns: number }

type Config = {
  standDown: string | null
  sid: string
  root: string
  home: string
  agentsDir: string
  statePath: string
  logPath: string
  isWindows: boolean
  firstRunTurns: number
}

let options: Options = { agentsDir: '', firstRunTurns: 1 }
let cached: Promise<Config> | null = null
/** Agent definitions resolved in this module instance, by name; null for a name that is not ours. */
const refs = new Map<string, AgentRef | null>()

function config($: EngineInterface): Promise<Config> {
  if (cached === null) {
    cached = load($)
    cached.catch(() => {
      cached = null
    })
  }
  return cached
}

async function load($: EngineInterface): Promise<Config> {
  const [rootRaw, sid, homeEnv, profileEnv, osEnv] = await Promise.all([
    $.session.root(),
    $.session.id(),
    $.env.get('HOME'),
    $.env.get('USERPROFILE'),
    $.env.get('OS'),
  ])
  const homeRaw = homeEnv ?? profileEnv
  if (homeRaw === undefined || homeRaw === '') throw new Error('neither HOME nor USERPROFILE is set')
  const home = toSlash(homeRaw).replace(/\/+$/, '')
  const stateDir = `${home}/.claude/state/agent-signals`
  const agentsDir = options.agentsDir.trim() === '' ? '' : expandHome(options.agentsDir.trim(), home).replace(/\/+$/, '')
  return {
    standDown: agentsDir === '' ? 'no agentsDir option: nowhere to write the journals' : null,
    sid,
    root: toSlash(rootRaw),
    home,
    agentsDir,
    statePath: `${stateDir}/${sid}.json`,
    logPath: `${stateDir}/runs.log`,
    isWindows: osEnv === 'Windows_NT',
    firstRunTurns: options.firstRunTurns,
  }
}

// --- agent definitions -----------------------------------------------------------------------------------------------

/** Where a path lands, every symlink followed; the path itself when it cannot be resolved. */
async function realOf($: EngineInterface, path: string): Promise<string> {
  const st = await $.fs.stat(path, { resolve: true }).catch(() => null)
  return toSlash(st?.realPath ?? path)
}

/**
 * The repository a folder with a `.git` of its own is a checkout of: itself, or the main checkout of a worktree, wherever
 * on the disk it stands. Null for a folder without `.git` (a bare copy) and for a worktree whose main checkout is gone.
 */
async function repoOf($: EngineInterface, dir: string): Promise<string | null> {
  const git = await $.fs.stat(`${dir}/.git`).catch(() => null)
  if (git === null) return null
  if (git.kind !== 'file') return dir
  const main = worktreeMain(await $.fs.read(`${dir}/.git`).catch(() => ''), dir)
  if (main === null) return dir
  return (await $.fs.exists(`${main}/.git`)) ? realOf($, main) : null
}

/** The nearest checkout a path is in: its folder and its repository (`repoOf`); null outside any. */
async function checkoutOf($: EngineInterface, path: string): Promise<{ dir: string; repo: string } | null> {
  for (let dir = path; dir !== '/' && dir !== ''; dir = dirname(dir)) {
    if (!(await $.fs.exists(`${dir}/.git`))) continue
    const repo = await repoOf($, dir)
    return repo === null ? null : { dir, repo }
  }
  return null
}

/** The session's project: its root; from a worktree, or a folder inside one, the main checkout. */
async function sessionProject($: EngineInterface, root: string): Promise<string> {
  const main = mainProject(root)
  if (main !== root) return main
  const at = await checkoutOf($, root)
  return at === null || at.repo === at.dir ? root : at.repo
}

/** A definition's identity: its real file, a worktree's copy folded into the main checkout's file when that exists. */
async function canonicalDef($: EngineInterface, path: string): Promise<string> {
  const real = await realOf($, path)
  let main = foldWorktree(real)
  if (main === real) {
    const at = await checkoutOf($, dirname(real))
    if (at !== null) main = `${at.repo}${real.slice(at.dir.length)}`
  }
  if (main === real) return real
  return (await $.fs.exists(main)) ? realOf($, main) : real
}

/**
 * The definition of `name` this session sees (its project's, nearest first, then the user's); null when none.
 * One agent is one real file: a symlinked `.claude` and a worktree's copy are the main checkout's agent. Its folder
 * gets the project's prefix only when another repository, or the user, defines the same name in a different real file: a
 * copy of a repository without `.git` is nobody's project, on either side of the pair. The prefix is the project that
 * holds the agents folder (a definition that is itself a link into a shared kit keeps the project that links it).
 */
async function resolveAgent($: EngineInterface, c: Config, name: string): Promise<AgentRef | null> {
  const hit = refs.get(name)
  if (hit !== undefined) return hit
  const project = basename(await sessionProject($, c.root))
  let found: AgentRef | null = null
  for (const dir of projectChain(c.root, c.home)) {
    const def = `${dir}/.claude/agents/${name}.md`
    if (!(await $.fs.exists(def))) continue
    const real = await canonicalDef($, def)
    const holder = projectOfAgentsDir(await realOf($, `${dir}/.claude/agents`))
    const repo = await repoOf($, holder)
    const collides = await definedElsewhere($, c, name, repo, real)
    found = { name, folder: folderFor(name, repo ?? holder, collides), project, definition: tildePath(real, c.home) }
    break
  }
  if (found === null) {
    const def = `${c.home}/.claude/agents/${name}.md`
    if (await $.fs.exists(def)) found = { name, folder: name, project, definition: tildePath(await canonicalDef($, def), c.home) }
  }
  refs.set(name, found)
  return found
}

/**
 * Another real file defines `name`: the user's own, or another repository's beside this one or beside any of its parents.
 * A neighbour counts by the folder that really holds its `.claude/agents`: a repository, and not this one's worktree.
 */
async function definedElsewhere($: EngineInterface, c: Config, name: string, repo: string | null, real: string): Promise<boolean> {
  const user = `${c.home}/.claude/agents/${name}.md`
  if ((await $.fs.exists(user)) && (await canonicalDef($, user)) !== real) return true
  if (repo === null) return false
  for (const parent of siblingRoots(repo, c.home)) {
    const entries = await $.fs.list(parent).catch(() => [])
    for (const e of entries) {
      if ((e.kind === 'file' && !e.isLink) || e.name.startsWith('.')) continue
      const def = `${parent}/${e.name}/.claude/agents/${name}.md`
      if (!(await $.fs.exists(def))) continue
      const other = await repoOf($, projectOfAgentsDir(await realOf($, `${parent}/${e.name}/.claude/agents`)))
      if (other === null || other === repo) continue
      if ((await canonicalDef($, def)) !== real) return true
    }
  }
  return false
}

/** The definition's last commit now (`git log -1 --format=%h -- <file>` beside the real file); `вне git` on any failure. */
async function definitionHash($: EngineInterface, c: Config, definition: string): Promise<string> {
  const path = expandHome(definition, c.home)
  try {
    const r = await $.process.run(['git', '-C', dirname(path), 'log', '-1', '--format=%h', '--', basename(path)], { timeoutMs: 5_000 })
    return hashFrom(r.exitCode, r.stdout)
  } catch {
    return 'вне git'
  }
}

// --- the state file --------------------------------------------------------------------------------------------------

async function readFile($: EngineInterface, c: Config): Promise<SignalsFile> {
  if (!(await $.fs.exists(c.statePath))) return normFile(null)
  try {
    return normFile(JSON.parse(await $.fs.read(c.statePath)))
  } catch {
    return normFile(null)
  }
}

const saveFile = ($: EngineInterface, c: Config, s: SignalsFile): Promise<void> => $.fs.write(c.statePath, `${JSON.stringify(s)}\n`)

/** The rows since the cursor; a first run (or a cursor the transcript lost) reads the newest turns only. */
async function freshRows($: EngineInterface, c: Config, s: SignalsFile): Promise<readonly SessionMessage[]> {
  if (s.cursor !== null) {
    const rows: SessionMessage[] = []
    let after = s.cursor
    for (let page = 0; page < PAGES_MAX; page++) {
      const got = await $.session.messages({ after })
      if ('deny' in got && noTranscriptError(got.deny)) throw new Error(got.deny)
      if ('deny' in got) return rows.length > 0 ? rows : fromLastTurns(await lastRows($), 1)
      rows.push(...got)
      const last = got.at(-1)?.uuid
      if (got.length < 4096 || last === undefined) break
      after = last
    }
    return rows
  }
  return fromLastTurns(await lastRows($), Math.max(1, Math.floor(c.firstRunTurns)))
}

async function lastRows($: EngineInterface): Promise<readonly SessionMessage[]> {
  const got = await $.session.messages({ last: FIRST_READ })
  if ('deny' in got && noTranscriptError(got.deny)) throw new Error(got.deny)
  return 'deny' in got ? [] : got
}

// --- journals ----------------------------------------------------------------------------------------------------------

/** The agent's folder note and journal, made on its first entry; the journal's path. */
async function ensureNotes($: EngineInterface, c: Config, a: AgentRef, now: number): Promise<string> {
  const moc = `${c.agentsDir}/${a.folder}.md`
  const own = `${c.agentsDir}/${a.folder}/${journalName(a.folder)}.md`
  if (!(await $.fs.exists(moc))) await $.fs.write(moc, mocText(a, now))
  if (!(await $.fs.exists(own))) {
    await $.fs.write(own, journalHead(a, now))
    return own
  }
  if (isOurJournal(await $.fs.read(own))) return own
  // the agent keeps a journal of its own under that name: outcomes go beside it
  const beside = `${c.agentsDir}/${a.folder}/${outcomesName(a.folder)}.md`
  if (!(await $.fs.exists(beside))) await $.fs.write(beside, journalHead(a, now))
  return beside
}

/** New entries at the bottom. POSIX appends in one write (no lost entry when two sessions write one journal). */
async function appendEntries($: EngineInterface, c: Config, path: string, text: string): Promise<void> {
  if (c.isWindows) {
    const old = await $.fs.read(path)
    await $.fs.write(path, `${old.replace(/\n*$/, '\n')}\n${text}\n`)
    return
  }
  const r = await $.process.run(['sh', '-c', 'cat >> "$1"', 'sh', path], { stdin: `\n${text}\n`, timeoutMs: 10_000 })
  if (r.exitCode !== 0) throw new Error(`append failed: ${r.stderr.slice(0, 120)}`)
}

async function logLine($: EngineInterface, c: Config, line: string): Promise<void> {
  $.ui.log(`agent-signals: ${line}`, { to: 'debug' })
  try {
    const stamp = new Date(await $.clock.now()).toISOString()
    const old = (await $.fs.exists(c.logPath)) ? await $.fs.read(c.logPath) : ''
    const lines = old === '' ? [] : old.replace(/\n$/, '').split('\n')
    lines.push(`${stamp} ${c.sid.slice(0, 8)} ${line}`)
    await $.fs.write(c.logPath, `${lines.slice(-LOG_MAX).join('\n')}\n`)
  } catch {
    // the log is for measuring; the journals never depend on it
  }
}

// --- one run -----------------------------------------------------------------------------------------------------------

/** report-check's log, at most its newest bytes: a bounce of these runs is recent. */
const CHECK_LOG_TAIL = 1_048_576

/** By window key, the line report-check's log gives each window of the batch; empty when the log is absent. */
async function reportChecks($: EngineInterface, c: Config, batch: readonly OutcomeWindow[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const ids = new Set(batch.map(w => w.agentId).filter((id): id is string => id !== null))
  if (ids.size === 0) return out
  try {
    const path = `${c.home}/.claude/state/report-check/log.jsonl`
    if (!(await $.fs.exists(path))) return out
    const size = (await $.fs.stat(path)).size
    const text = size <= CHECK_LOG_TAIL ? await $.fs.read(path) : (await $.fs.read(path, { offset: size - CHECK_LOG_TAIL, length: CHECK_LOG_TAIL })).replace(/^[^\n]*\n/, '')
    const lines = checkLinesOf(text, ids)
    for (const w of batch) {
      const line = checkSummary(lines, w.agentId, w.stop !== undefined)
      if (line !== undefined) out.set(w.key, line)
    }
  } catch (err) {
    $.ui.log(`agent-signals: report-check log not read: ${String(err)}`, { to: 'debug' })
  }
  return out
}

/** A stopped run's report with what the agent had handed in before the stop; any other report as it is. */
async function withHandedIn($: EngineInterface, r: Report): Promise<Report> {
  if (r.status !== 'stopped') return r
  const rows = await $.session.messages({ agentId: r.agentId }).catch(() => [])
  const handed = 'deny' in rows ? null : handedIn(rows)
  return handed === null ? r : { ...r, handed }
}

async function runOnce($: EngineInterface, c: Config): Promise<void> {
  // The reports first, then the rows: the call a report answers is in the transcript by the time it is read.
  const taken = { reports: [] as Report[], turnSeq: 0 }
  await change($, v => {
    taken.reports = v.reports
    taken.turnSeq = v.turnSeq
    return { ...v, reports: [] }
  })
  const before = await readFile($, c)
  const rows = await freshRows($, c, before)
  const names = agentNamesIn(rows, before.seen)
  const known = new Map<string, AgentRef>()
  for (const n of names) {
    const ref = await resolveAgent($, c, n)
    // the hash as the call is taken: a definition edited after the run must not be credited with it
    if (ref !== null) known.set(n, { ...ref, hash: await definitionHash($, c, ref.definition) })
  }
  const reports = await Promise.all(taken.reports.map(r => withHandedIn($, r)))
  const t0 = await $.clock.now()
  // A restart counts turns from 0 again: then every turn this process ended is new.
  const delta = taken.turnSeq >= before.turnSeq ? taken.turnSeq - before.turnSeq : taken.turnSeq
  let s = advance(before, rows, { refs: known, now: t0, turnSeq: taken.turnSeq, delta, reports })
  s = { ...s, cursor: rows.at(-1)?.uuid ?? s.cursor }
  const closed = s.windows.filter(w => w.closed)
  if (closed.length === 0) {
    await saveFile($, c, s)
    return
  }
  // Saved before the model call: a run that dies in it leaves the windows for the next one.
  await saveFile($, c, s)

  // windows an older build saved carry no hash: theirs is taken now
  const batch: OutcomeWindow[] = []
  for (const w of pickBatch(closed))
    batch.push(w.agent.hash !== undefined ? w : { ...w, agent: { ...w.agent, hash: await definitionHash($, c, w.agent.definition) } })
  const checks = await reportChecks($, c, batch)
  const r = await $.model.complete({
    model: CATCHER_MODEL,
    system: 'Ты пишешь записи журнала исходов агентов строго в заданной форме.',
    prompt: catcherPrompt(batch, checks),
    maxTokens: maxTokensFor(batch.length),
    effort: 'low',
    timeoutMs: CATCHER_TIMEOUT_MS,
  })
  const now = await $.clock.now()
  const error = r.isAnswered ? null : failureReason(r)
  const parsed = r.isAnswered ? parseCatcherReply(r.text, batch.map(w => w.key)) : new Map<string, Fields>()

  const toWrite: { w: OutcomeWindow; f: Fields }[] = []
  let fallback = 0
  const retry = new Set<string>()
  for (const w of batch) {
    const f = parsed.get(w.key)
    if (f !== undefined) toWrite.push({ w, f })
    else if (w.attempts + 1 >= MAX_ATTEMPTS) {
      toWrite.push({ w, f: fallbackFields(w, error ?? 'нет блока в ответе') })
      fallback++
    } else retry.add(w.key)
  }

  // One append per journal, entries in call order.
  const byFolder = new Map<string, { a: AgentRef; texts: string[]; ws: OutcomeWindow[] }>()
  for (const { w, f } of toWrite) {
    const g = byFolder.get(w.agent.folder) ?? { a: w.agent, texts: [], ws: [] }
    g.texts.push(entryText(w, withStop(w, f), w.seenAt > 0 ? w.seenAt : now, c.sid))
    g.ws.push(w)
    byFolder.set(w.agent.folder, g)
  }
  const written: OutcomeWindow[] = []
  let writeError: string | null = null
  for (const g of byFolder.values()) {
    try {
      const journal = await ensureNotes($, c, g.a, now)
      await appendEntries($, c, journal, g.texts.join('\n\n'))
      written.push(...g.ws)
    } catch (err) {
      // The windows stay: the next run writes them (a failed write never counts as an attempt).
      writeError = `запись: ${String(err).slice(0, 80)}`
    }
  }
  s = settle(s, written)
  s = { ...s, windows: s.windows.map(w => (retry.has(w.key) ? { ...w, attempts: w.attempts + 1 } : w)) }
  await saveFile($, c, s)
  const usage: Usage | null = r.usage ?? null
  await logLine($, c, costLine({
    written: written.length,
    agents: [...new Set(batch.map(w => w.agent.folder))],
    fallback,
    retry: retry.size,
    ms: now - t0,
    usage,
    error: error ?? writeError,
  }))
}

/** The background slot: run, then once more for every reply that came meanwhile (never two at once). */
async function backgroundLoop($: EngineInterface): Promise<void> {
  for (;;) {
    let c: Config | null = null
    try {
      c = await config($)
      await runOnce($, c)
    } catch (err) {
      if (noTranscriptError(err)) {
        // An SDK or headless host keeps no transcript for plugins: nothing to catch from. Not a failure.
        await change($, v => ({ ...v, startedAt: null, dirty: false, reports: [] })).catch(() => null)
        return
      }
      if (c !== null) await logLine($, c, `catch error(сбой: ${String(err).slice(0, 100)})`)
    }
    const out = { again: false }
    const released = await change($, v => {
      out.again = v.dirty
      return v.dirty ? { ...v, dirty: false } : { ...v, startedAt: null }
    }).catch(() => null)
    if (released === null || !out.again) return
  }
}

async function commandText($: EngineInterface): Promise<string> {
  const c = await config($)
  if (c.standDown !== null) return `Ловец агентов спит: ${c.standDown}. Задай опцию agentsDir мода agent-signals.`
  const s = await readFile($, c)
  const lines = [
    `Ловец агентов: журналы в ${tildePath(c.agentsDir, c.home)}/<агент>/<агент>-journal.md`,
    `Эта сессия: окон открыто ${s.windows.filter(w => !w.closed).length}, ждут записи ${s.windows.filter(w => w.closed).length}, фоновых вызовов ждут отчёта ${s.pending.length}.`,
  ]
  for (const w of s.windows) lines.push(`- ${w.agent.folder}: ${w.description || w.key} — ${w.closed ? 'ждёт записи' : `ходов после результата ${w.turns}`}`)
  for (const p of s.pending) lines.push(`- ${p.agent.folder}: ${p.description || p.key} — ждёт отчёта`)
  const log = (await $.fs.exists(c.logPath)) ? await $.fs.read(c.logPath) : ''
  const last = log.trimEnd().split('\n').filter(l => l.includes(' catch ')).at(-1)
  lines.push(`Журнал прогонов (строка на прогон, токены): ${tildePath(c.logPath, c.home)}`)
  if (last !== undefined) lines.push(`Последний: ${last}`)
  return lines.join('\n')
}

export const register: Register = (on, opts) => {
  options = {
    agentsDir: typeof opts.agentsDir === 'string' ? opts.agentsDir : '',
    firstRunTurns: typeof opts.firstRunTurns === 'number' && opts.firstRunTurns >= 1 ? opts.firstRunTurns : 1,
  }

  on('session.start', async ($, e, next) => {
    cached = null
    refs.clear()
    const r = await next(e)
    try {
      const c = await config($)
      // A run claimed by the instance before a reload died with it.
      await change($, v => ({ ...v, startedAt: null, dirty: false }))
      await $.command
        .register({ name: COMMAND, description: 'Ловец исходов агентов: где журналы, что ждёт записи, цена прогона', immediate: true })
        .catch(err => $.ui.log(`agent-signals: /${COMMAND} not registered: ${String(err)}`, { to: 'debug' }))
      if (c.standDown !== null) $.ui.log(`agent-signals stands down: ${c.standDown}`, { to: 'debug' })
    } catch {
      // nothing to set up is worth failing a session start
    }
    return r
  })

  on('command.run', { command: 'agent-signals' }, async ($, e, next) => {
    try {
      return { text: await commandText($) }
    } catch (err) {
      return { text: `Ловец агентов: не прочитал состояние — ${String(err).slice(0, 120)}` }
    }
  })

  // A background agent's report reaches the main thread as a hand-back the transcript read never returns: it is kept
  // here, as it passes, for the next run. Rare (one per agent run), so cheap enough to note every one.
  on('agent.report', async ($, e, next) => {
    const r = await next(e)
    if (e.parentAgentId !== undefined || !isValidName(e.subagentType)) return r
    try {
      const c = await config($)
      if (c.standDown !== null) return r
      const report: Report = { agentId: e.agentId, type: e.subagentType, status: e.status, text: e.text, at: 0 }
      await change($, v => ({ ...v, reports: keepReport(v.reports, { ...report, at: v.turnSeq }) }))
    } catch (err) {
      $.ui.log(`agent-signals: report not kept: ${String(err)}`, { to: 'debug' })
    }
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId !== undefined) return r
    try {
      const c = await config($)
      if (c.standDown !== null) return r
      const now = await $.clock.now()
      const out = { claimed: false }
      await change($, v => {
        const turnSeq = v.turnSeq + 1
        if (v.startedAt === null || now - v.startedAt > STALE_MS) {
          out.claimed = true
          return { ...v, turnSeq, startedAt: now, dirty: false }
        }
        return { ...v, turnSeq, dirty: true }
      })
      // A timer, not this dispatch: the run outlives the turn's hooks and never holds the next prompt.
      if (out.claimed) $.clock.after(0, () => void backgroundLoop($))
    } catch (err) {
      $.ui.log(`agent-signals: no run after the reply: ${String(err)}`, { to: 'debug' })
    }
    return r
  })
}
