// report-check: a named subagent's final report is checked before its caller gets it. A report that breaks a rule
// (detect.ts) sends the agent back once per call with the reason; the second report always goes through. When the second
// report still breaks a rule, its caller gets a note naming the gap on top of the report (`agent.report`, both doors):
// a reader's «не проверял» left after the bounce used to reach the caller unmarked and pass as a finished report. Every
// check is a line in ~/.claude/state/report-check/log.jsonl, kept as learning data: what was sent back, whether the
// second report fixed it, and whether the note went out.
//
// Three doors, all proven live on this build:
// - `tool.call` on SubagentHandback (auto mode): `{ deny }` refuses the hand-back, nothing reaches the caller, the agent
//   reads the reason and goes on.
// - `classic.SubagentStop` (a turn that ended with text): `{ block }` makes the agent go on. After a hand-back the stop
//   carries no report and a block does nothing, so it is skipped.
// - `classic.Stop` of a session that runs as a named agent (`claude -p --agent <name>`): only a missing section (`slots`)
//   blocks, once per session; there is no caller to carry a note to.
// The note rides on `agent.report`, which every report of both doors passes before its caller reads it; the second
// report's log rows wait for it there, so they say whether the note was delivered.

import type { EngineInterface, Register } from 'claude-code'
import { atom, update } from 'claude-code'
import type { LogRow, PendingNote, ReportCheckRuns } from '../types'
import type { Finding, Rule, Slot, Via } from './detect'
import { findings, findSlot, findUnchecked, findStub, matchesAny, noteText, parseSlots, reasonText } from './detect'

const COMMAND = 'report-check'
const HANDBACK = 'SubagentHandback'
const KEEP = 50
/** A note whose report never came by (a run that ended outside our view) is logged undelivered after this long. */
const STALE_MS = 30 * 60_000

type Options = { readers: string; rules: Rule[]; slots: Slot[] }
let options: Options = { readers: '*reader', rules: ['stub', 'unchecked'], slots: [] }

const slotOf = (agent: string): Slot | undefined => options.slots.find(s => matchesAny(agent, s.agent))
/** Whether any rule applies to the agent at all: nothing is checked or logged for the rest. */
const isChecked = (agent: string): boolean => options.rules.length > 0 || slotOf(agent) !== undefined

const EMPTY: ReportCheckRuns = { bounced: {}, handedBack: [], notes: {} }
const RUNS_REF = { plugin: 'report-check', key: 'runs' } as const
const RUNS = atom(RUNS_REF, EMPTY)
const norm = (v: Partial<ReportCheckRuns> | undefined): ReportCheckRuns => ({
  bounced: v?.bounced !== undefined && typeof v.bounced === 'object' ? v.bounced : {},
  handedBack: Array.isArray(v?.handedBack) ? v.handedBack : [],
  notes: v?.notes !== undefined && typeof v.notes === 'object' ? v.notes : {},
})
const change = ($: EngineInterface, fn: (v: ReportCheckRuns) => ReportCheckRuns): Promise<ReportCheckRuns> => update($, RUNS, v => fn(norm(v)))

/** The newest KEEP entries of a record keyed by agent id. */
const bounded = <T extends { at: number }>(r: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(r).sort((a, b) => a[1].at - b[1].at).slice(-KEEP))

// --- where things are --------------------------------------------------------------------------------------------------

type Where = { home: string; root: string; sid: string; logPath: string; isWindows: boolean }
let where: Where | null = null

const toSlash = (p: string): string => p.replace(/\\/g, '/')

async function locate($: EngineInterface): Promise<Where> {
  if (where !== null) return where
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
  where = { home, root: toSlash(rootRaw).replace(/\/+$/, ''), sid, logPath: `${home}/.claude/state/report-check/log.jsonl`, isWindows: osEnv === 'Windows_NT' }
  return where
}

/** Named = defined by a file: `.claude/agents/<name>.md` in the session's folder or a parent up to home, or the user's. */
const named = new Map<string, boolean>()
async function isNamed($: EngineInterface, name: string): Promise<boolean> {
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name)) return false
  const known = named.get(name)
  if (known !== undefined) return known
  const w = await locate($)
  const dirs: string[] = []
  for (let d = w.root; d !== '' && d !== '/'; d = d.slice(0, d.lastIndexOf('/'))) {
    dirs.push(d)
    if (d === w.home) break
  }
  if (!dirs.includes(w.home)) dirs.push(w.home)
  let found = false
  for (const d of dirs) if (await $.fs.exists(`${d}/.claude/agents/${name}.md`).catch(() => false)) found = true
  named.set(name, found)
  return found
}

// --- the log ----------------------------------------------------------------------------------------------------------

type LogLine = LogRow

async function append($: EngineInterface, rows: LogLine[]): Promise<void> {
  if (rows.length === 0) return
  const w = await locate($)
  const text = rows.map(r => JSON.stringify(r)).join('\n') + '\n'
  if (w.isWindows) {
    const old = (await $.fs.exists(w.logPath)) ? await $.fs.read(w.logPath) : ''
    await $.fs.write(w.logPath, old + text)
    return
  }
  const r = await $.process.run(['sh', '-c', 'mkdir -p "$(dirname "$1")" && cat >> "$1"', 'sh', w.logPath], { stdin: text, timeoutMs: 10_000 })
  if (r.exitCode !== 0) throw new Error(`log append failed: ${r.stderr.slice(0, 200)}`)
}

/** The second report's rows once its note went out (or could not): `noted` on each rule that still holds. */
const marked = (rows: readonly LogRow[], noted: boolean): LogRow[] => rows.map(r => (r.fixed === false ? { ...r, noted } : r))

/** Takes the pending notes `pick` chooses out of the state and logs them undelivered. */
async function dropNotes($: EngineInterface, pick: (id: string, n: PendingNote) => boolean): Promise<void> {
  let gone: PendingNote[] = []
  await change($, v => {
    gone = []
    const keep: Record<string, PendingNote> = {}
    for (const [id, n] of Object.entries(v.notes)) {
      if (pick(id, n)) gone.push(n)
      else keep[id] = n
    }
    return gone.length === 0 ? v : { ...v, notes: keep }
  })
  await append($, gone.flatMap(n => marked(n.rows, false)))
}

// --- one check --------------------------------------------------------------------------------------------------------

/** `isMain`: the session itself runs as the agent; its section alone is checked, and no caller waits for a note. */
type Seen = { agent: string; agentId: string; text: string; via: Via; mayBounce: boolean; bgShells?: number; isMain?: boolean }

/** Checks one report; answers the reason to send it back with, or null to let it through. */
async function check($: EngineInterface, s: Seen): Promise<string | null> {
  const w = await locate($)
  const ts = new Date(await $.clock.now()).toISOString()
  const base = { ts, session: w.sid, agent: s.agent, agentId: s.agentId, via: s.via, len: s.text.length, ...(s.bgShells === undefined ? {} : { bgShells: s.bgShells }) }
  const runs = await change($, v => v)
  const before = runs.bounced[s.agentId]
  const isReader = matchesAny(s.agent, options.readers)
  const slot = slotOf(s.agent)
  const again: Record<Rule, () => Finding | null> = {
    stub: () => findStub(s.text, s.via),
    unchecked: () => findUnchecked(s.text),
    slot: () => (slot === undefined ? null : findSlot(s.text, slot)),
  }
  if (before !== undefined) {
    // the second report: never sent back; logged with whether each rule it broke still holds
    const seen = before.rules.map(rule => ({ rule, f: again[rule]() }))
    const rows: LogLine[] = seen.map(({ rule, f }) => ({ ...base, phase: 'second', rule, kind: f?.kind ?? null, bounced: false, fixed: f === null, ...(f === null ? {} : { lines: f.lines }) }))
    const still = seen.flatMap(({ f }): Finding[] => (f === null ? [] : [f]))
    const at = await $.clock.now()
    await change($, v => {
      const { [s.agentId]: _gone, ...rest } = v.bounced
      // a rule that still holds: the rows wait for the report to reach its caller with the note (agent.report)
      const notes = still.length === 0 || s.isMain === true ? v.notes : bounded({ ...v.notes, [s.agentId]: { text: noteText(still), rows, at } })
      return { ...v, bounced: rest, notes }
    })
    if (still.length === 0 || s.isMain === true) await append($, marked(rows, false))
    await dropNotes($, (id, n) => id !== s.agentId && at - n.at > STALE_MS)
    return null
  }
  const found = findings(s.text, { via: s.via, rules: s.isMain === true ? [] : options.rules, isReader, ...(slot === undefined ? {} : { slot }) })
  const bounce = found.length > 0 && s.mayBounce
  if (bounce) {
    const at = await $.clock.now()
    await change($, v => ({ ...v, bounced: bounded({ ...v.bounced, [s.agentId]: { rules: found.map(f => f.rule), via: s.via, at } }) }))
  }
  await append(
    $,
    found.length === 0
      ? [{ ...base, phase: 'first', rule: null, kind: null, bounced: false }]
      : found.map(f => ({ ...base, phase: 'first' as const, rule: f.rule, kind: f.kind, bounced: bounce, lines: f.lines })),
  )
  return bounce ? reasonText(found, s.via) : null
}

// --- /report-check ----------------------------------------------------------------------------------------------------

async function commandText($: EngineInterface): Promise<string> {
  const w = await locate($)
  const shown = w.logPath.startsWith(`${w.home}/`) ? `~${w.logPath.slice(w.home.length)}` : w.logPath
  const head = [
    `Проверка отчётов: правила ${options.rules.length === 0 ? 'выключены' : options.rules.join(', ')}; ридеры: ${options.readers}`,
    ...options.slots.map(s => `Обязательный раздел: ${s.agent} — ${s.headings.map(h => `«${h}»`).join(' / ')}`),
    `Журнал проверок (строка на правило, JSONL): ${shown}`,
  ]
  if (!(await $.fs.exists(w.logPath))) return [...head, 'Проверок ещё не было.'].join('\n')
  const rows = (await $.fs.read(w.logPath))
    .split('\n')
    .filter(l => l.trim() !== '')
    .map(l => {
      try {
        return JSON.parse(l) as LogLine
      } catch {
        return null
      }
    })
    .filter((r): r is LogLine => r !== null)
  const first = rows.filter(r => r.phase === 'first')
  const reports = new Set(first.map(r => `${r.agentId} ${r.ts}`)).size
  const per = (rule: Rule): string => {
    const sent = first.filter(r => r.rule === rule && r.bounced).length
    const second = rows.filter(r => r.phase === 'second' && r.rule === rule)
    return `${rule}: вернул ${sent}, второй отчёт исправил ${second.filter(r => r.fixed).length} из ${second.length}`
  }
  const last = first.filter(r => r.bounced).slice(-3).map(r => `  ${r.ts} ${r.agent} ${r.rule}/${r.kind}: ${(r.lines ?? [])[0] ?? ''}`)
  return [...head, `Проверено отчётов: ${reports}`, per('stub'), per('unchecked'), ...(options.slots.length > 0 ? [per('slot')] : []), ...(last.length > 0 ? ['Последние возвраты:', ...last] : [])].join('\n')
}

// --- hooks ------------------------------------------------------------------------------------------------------------

const parseRules = (v: unknown): Rule[] =>
  (typeof v === 'string' ? v : 'stub,unchecked')
    .split(',')
    .map(s => s.trim())
    .filter((s): s is Rule => s === 'stub' || s === 'unchecked')

export const register: Register = (on, opts) => {
  options = {
    readers: typeof opts.readers === 'string' && opts.readers.trim() !== '' ? opts.readers : '*reader',
    rules: parseRules(opts.rules),
    slots: parseSlots(typeof opts.slots === 'string' ? opts.slots : ''),
  }

  on('session.start', async ($, e, next) => {
    where = null
    named.clear()
    const r = await next(e)
    await $.command
      .register({ name: COMMAND, description: 'Проверка отчётов агентов: что вернула и исправил ли второй отчёт', immediate: true })
      .catch(err => $.ui.log(`report-check: /${COMMAND} not registered: ${String(err)}`, { to: 'debug' }))
    return r
  })

  on('command.run', { command: COMMAND }, async ($, _e, _next) => {
    try {
      return { text: await commandText($) }
    } catch (err) {
      return { text: `report-check: журнал не прочитан — ${String(err).slice(0, 160)}` }
    }
  })

  // Every tool call passes here: anything but a subagent's hand-back leaves at the first line.
  on('tool.call', async ($, e, next) => {
    if (String(e.tool) !== HANDBACK || e.agentId === undefined) return next(e)
    const agentId = e.agentId
    try {
      const agent = (await $.agent.list()).find(a => a.id === agentId)?.type ?? ''
      if (!isChecked(agent) || !(await isNamed($, agent))) return next(e)
      const text = String((e as unknown as { message?: unknown }).message ?? '')
      const reason = await check($, { agent, agentId, text, via: 'handback', mayBounce: true })
      if (reason !== null) return { deny: reason }
      await change($, v => ({ ...v, handedBack: [...v.handedBack.filter(id => id !== agentId), agentId].slice(-KEEP) }))
    } catch (err) {
      $.ui.log(`report-check: hand-back not checked: ${String(err)}`, { to: 'debug' })
    }
    return next(e)
  })

  // Every report of every agent passes here once, before its caller reads it: only a run with a note waiting is touched.
  on('agent.report', async ($, e, next) => {
    const r = await next(e)
    try {
      let note: PendingNote | undefined
      await change($, v => {
        note = v.notes[e.agentId]
        if (note === undefined) return v
        const { [e.agentId]: _gone, ...rest } = v.notes
        return { ...v, notes: rest }
      })
      const pending = note as PendingNote | undefined
      if (pending === undefined) return r
      const delivered = r.consumed === undefined && r.text.trim() !== ''
      const out = delivered ? { ...r, text: `${pending.text}\n\n---\n\n${r.text}` } : r
      await append($, marked(pending.rows, delivered)).catch(err => $.ui.log(`report-check: log not written: ${String(err)}`, { to: 'debug' }))
      return out
    } catch (err) {
      $.ui.log(`report-check: report not annotated: ${String(err)}`, { to: 'debug' })
      return r
    }
  })

  // A note whose report never came by goes to the log undelivered rather than vanish with the session.
  on('session.end', async ($, e, next) => {
    await dropNotes($, () => true).catch(err => $.ui.log(`report-check: pending notes not logged: ${String(err)}`, { to: 'debug' }))
    return next(e)
  })

  on('classic.SubagentStop', async ($, e, next) => {
    const text = e.last_assistant_message ?? ''
    if (text.trim() === '' || !isChecked(e.agent_type)) return next(e)
    try {
      const runs = await change($, v => v)
      // the stop after a hand-back carries no report, and a block there does nothing
      if (runs.handedBack.includes(e.agent_id)) return next(e)
      if (!(await isNamed($, e.agent_type))) return next(e)
      const bgShells = (e.background_tasks ?? []).filter(t => t.type === 'shell').length
      // a stop that is already the answer to a block nobody of ours made: checked and logged, never sent back
      const mayBounce = !e.stop_hook_active || runs.bounced[e.agent_id] !== undefined
      const reason = await check($, { agent: e.agent_type, agentId: e.agent_id, text, via: 'stop', mayBounce, bgShells })
      if (reason !== null) return { block: reason }
    } catch (err) {
      $.ui.log(`report-check: stop not checked: ${String(err)}`, { to: 'debug' })
    }
    return next(e)
  })

  // `claude -p --agent <name>`: the session is the agent, so no hand-back and no SubagentStop carries its report.
  on('classic.Stop', async ($, e, next) => {
    const agent = e.agent_type ?? ''
    const text = e.last_assistant_message ?? ''
    // a turn that waits for its background work is not the report yet
    if (agent === '' || slotOf(agent) === undefined || text.trim() === '' || (e.background_tasks ?? []).length > 0) return next(e)
    try {
      const { sid } = await locate($)
      const runs = await change($, v => v)
      if (runs.handedBack.includes(sid) || !(await isNamed($, agent))) return next(e)
      const mayBounce = !e.stop_hook_active || runs.bounced[sid] !== undefined
      const reason = await check($, { agent, agentId: sid, text, via: 'stop', mayBounce, isMain: true })
      if (reason !== null) return { block: reason }
      await change($, v => ({ ...v, handedBack: [...v.handedBack, sid].slice(-KEEP) }))
    } catch (err) {
      $.ui.log(`report-check: main stop not checked: ${String(err)}`, { to: 'debug' })
    }
    return next(e)
  })
}
