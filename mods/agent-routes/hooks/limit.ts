// Codex limit check, pure parts: an Agent call raised to Opus/Fable "because Codex is at its limit" is checked
// against the newest rate-limit reading Codex itself wrote, not against what the session remembers.
// No `$` here; register.ts reads the rollout tails and hands the text in.

import { family, hasEscalate, statedReason, type AgentCall, type AgentDef, type Decision, type Family, type Route, type Routes } from './routes'

/** One `rate_limits` reading of the weekly Codex window, as a rollout's token_count event carries it. */
export type Reading = { at: number; used: number; resetsAt: number | null; reached: boolean }
/** A run that ended on `usage_limit_exceeded`: its time, its error line (one line, bounded) and the reset it names. */
export type LimitError = { at: number; message: string; resetsAt: number | null }

export type CodexState =
  | { kind: 'available'; reading: Reading; resetPassed: boolean }
  | { kind: 'limited'; reading: Reading | null; error: LimitError | null }
  | { kind: 'unknown' }

/** What an Agent call that cites a Codex limit is: its type, the model it would run on, its Sol route if any. */
export type Trigger = { type: string; family: Family | null; own: Family | null; route: Route | null }

/** Bytes read from the end of a rollout first; then once more, further back. Measured: the last reading sits <40 KB from the end. */
export const TAIL_BYTES = 64 * 1024
export const TAIL_MORE_BYTES = 1024 * 1024
/** Rollout files read per check, newest by mtime first, and the newest day folders they are taken from. */
export const FILES_MAX = 5
export const DAYS_MAX = 3

const SOURCE = 'agent-routes (a mod the owner installed)'

const L = '(?<![\\p{L}\\p{N}_])'
const R = '(?![\\p{L}\\p{N}_])'
const SUBJECT = `${L}(?:codex|sol|кодекс|сол)${R}`
const LIMIT_ALL = '(?:quota|limit|лимит|квот|usage|исчерп|rate.?limit)'
// A prompt says «usage» about many things; there only a limit word counts.
const LIMIT_PROMPT = '(?:quota|limit|лимит|квот|исчерп)'
const near = (lim: string) => new RegExp(`${SUBJECT}[^\\n]{0,60}?${lim}|${lim}[^\\n]{0,60}?${SUBJECT}`, 'iu')
const IN_DESCRIPTION = near(LIMIT_ALL)
const IN_PROMPT = near(LIMIT_PROMPT)
/** A prompt is scanned up to this many characters: the reason for a raise sits near its top. */
const PROMPT_SCAN = 200_000

/** The reasons the routes give for Opus after a Sol run: these raises are not about the limit. */
const ROUTE_REASON = /красн\S*\s+вердикт|red verdict|без сдвига|без прогресса|no progress|without progress/i

export const mentionsLimit = (description: string | undefined) => IN_DESCRIPTION.test(description ?? '')
export const promptMentionsLimit = (prompt: string | undefined) => IN_PROMPT.test((prompt ?? '').slice(0, PROMPT_SCAN))

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A role the project routes to Claude by default (its route's default starts with the agent's name), not as Codex's stand-in. */
function claudeDefault(type: string, routes: Routes | null): boolean {
  if (!routes || type === '') return false
  const head = new RegExp('^`' + escapeRe(type) + '`')
  return routes.routes.some(r => r.sol !== true && head.test(r.default.trim()))
}

/**
 * Whether the call is a raise justified by a Codex limit: it runs on Opus or Fable (its `model`, else its
 * frontmatter) or carries `escalate:`, and its stated reason (description, `escalate:` line of the prompt) cites a Codex/Sol limit — or its prompt does, unless the
 * project routes this role to Claude anyway (a reviewer's prompt may quote such text). A route's own reason for Opus
 * (red verdict after the auto-round, two runs without progress) is left alone. Cheap: two regex tests, no reads.
 */
export function limitTrigger(call: AgentCall, routes: Routes | null, agents: AgentDef[]): Trigger | null {
  const type = (call.subagent_type ?? '').trim()
  if (type.toLowerCase() === 'fork') return null
  const own = agents.find(a => a.name === type)
  const fam = family(call.model) ?? own?.model ?? null
  const reason = statedReason(call)
  const raised = fam === 'opus' || fam === 'fable' || hasEscalate(call)
  if (!raised || ROUTE_REASON.test(reason)) return null
  const cited = mentionsLimit(reason) || (!claudeDefault(type, routes) && promptMentionsLimit(call.prompt))
  if (!cited) return null
  const route = routes?.routes.find(r => r.sol === true && r.agent === type && type !== '') ?? null
  return { type, family: fam, own: own?.model ?? null, route }
}

const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/** The time in «try again at Dec 27th, 2026 5:05 AM», which Codex prints in the machine's local time; null without one. */
export function retryAt(message: string): number | null {
  const m = /try again at ([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th)?, (\d{4}) (\d{1,2}:\d{2} [AP]M)/.exec(message)
  const at = m ? Date.parse(`${m[1]} ${m[2]}, ${m[3]} ${m[4]}`) : NaN
  return Number.isFinite(at) ? at : null
}

/**
 * Readings and limit errors in one block of a rollout's tail. `partial` drops the first line, cut by the read.
 * Only a line holding the marker is parsed, and only the structural place counts: a command output quoting
 * `"rate_limits"` is not a reading.
 */
export function parseTail(text: string, partial: boolean): { readings: Reading[]; errors: LimitError[] } {
  const lines = text.split('\n')
  if (partial) lines.shift()
  const readings: Reading[] = []
  const errors: LimitError[] = []
  for (const line of lines) {
    const hasRate = line.includes('"rate_limits"')
    const hasError = line.includes('usage_limit_exceeded')
    if (!hasRate && !hasError) continue
    let o: { timestamp?: unknown; payload?: Record<string, unknown> }
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    const at = Date.parse(String(o?.timestamp ?? ''))
    const p = o?.payload
    if (!Number.isFinite(at) || typeof p !== 'object' || p === null) continue
    const rl = p.rate_limits as Record<string, unknown> | undefined
    const primary = rl?.primary as Record<string, unknown> | null | undefined
    if (rl && primary && typeof primary.used_percent === 'number') {
      const resets = typeof primary.resets_at === 'number' ? primary.resets_at * 1000 : null
      readings.push({ at, used: primary.used_percent, resetsAt: resets, reached: rl.rate_limit_reached_type != null })
    }
    const err = p.error as Record<string, unknown> | undefined
    if (err?.codex_error_info === 'usage_limit_exceeded') {
      const message = oneLine(String(err.message ?? 'usage limit'), 200)
      errors.push({ at, message, resetsAt: retryAt(message) })
    }
  }
  return { readings, errors }
}

const newest = <T extends { at: number }>(xs: T[]): T | null => xs.reduce<T | null>((a, x) => (a === null || x.at > a.at ? x : a), null)

/**
 * The state the newest evidence gives. A reading at 100% (or marked reached) is a limit until its `resets_at`; once
 * that has passed, Codex counts as available. A run that ended on a limit error after the newest reading is a limit until
 * the reset its message names, else the reading's: an error with no reading beside it would otherwise never end.
 */
export function codexState(readings: Reading[], errors: LimitError[], now: number): CodexState {
  const r = newest(readings)
  const e = newest(errors)
  const resetPassed = (x: Reading | null) => x !== null && x.resetsAt !== null && x.resetsAt <= now
  if (e && (!r || e.at > r.at)) {
    if (e.resetsAt !== null && e.resetsAt <= now) {
      return { kind: 'available', reading: { at: e.at, used: 100, resetsAt: e.resetsAt, reached: true }, resetPassed: true }
    }
    if (e.resetsAt !== null) return { kind: 'limited', reading: r, error: e }
    return resetPassed(r) ? { kind: 'available', reading: r!, resetPassed: true } : { kind: 'limited', reading: r, error: e }
  }
  if (!r) return { kind: 'unknown' }
  if (r.used >= 100 || r.reached) {
    return resetPassed(r) ? { kind: 'available', reading: r, resetPassed: true } : { kind: 'limited', reading: r, error: null }
  }
  return { kind: 'available', reading: r, resetPassed: false }
}

const pad = (n: number) => String(n).padStart(2, '0')
/** `03.12 23:03` in the engine's local time. */
export function when(ms: number): string {
  const d = new Date(ms)
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const pct = (n: number) => `${Math.round(n * 10) / 10}%`
const cell = (s: string) => oneLine(s, 300)

/** When a limit ends, as far as the evidence says; null when it names no time. */
export function limitUntil(state: CodexState): number | null {
  if (state.kind !== 'limited') return null
  const r = state.reading
  return state.error?.resetsAt ?? (r && (r.used >= 100 || r.reached) ? r.resetsAt : null)
}

/**
 * The decision for a triggered call. Codex available → deny, route to Sol. Codex at its limit (or no reading on this
 * machine) → a call on Opus/Fable is denied with the Sonnet call to make; one already on Sonnet or Haiku runs.
 * `opusAtLimit` (the project's own field) makes Opus the stand-in: an Opus call runs too, Fable is denied with the
 * Opus call to make.
 */
export function limitDecision(t: Trigger, state: CodexState, opusAtLimit = false): Decision {
  if (state.kind === 'available') {
    const r = state.reading
    const seen = state.resetPassed && r.resetsAt !== null
      ? `последний замер из его прогонов ${pct(r.used)} от ${when(r.at)}, но окно сброшено ${when(r.resetsAt)}`
      : `последний замер из его прогонов ${pct(r.used)} недельного окна от ${when(r.at)}`
    const route = t.route ? `: ${cell(t.route.default)}` : ''
    return {
      kind: 'deny',
      check: 'codex-limit',
      reason: [
        `${SOURCE}: Codex не в лимите — ${seen}.`,
        `Лимит, запомненный из прошлой ошибки, устарел: отдай работу Sol по маршруту \`.claude/agent-routes.json\`${route}.`,
        `Упадёт прогон Sol по лимиту — он сам запишет новый замер, и этот вызов пройдёт на ${opusAtLimit ? 'Opus' : 'Sonnet'}.`,
      ].join(' '),
    }
  }
  if (t.family !== 'opus' && t.family !== 'fable') return { kind: 'pass' }
  if (opusAtLimit && t.family === 'opus') return { kind: 'pass' }
  // A route marked keepModelAtLimit (design work such as a physics spec) keeps its agent's own model, never above it.
  if (t.route?.keepModelAtLimit && (t.family === t.own || (t.family === 'opus' && t.own === 'fable'))) return { kind: 'pass' }
  const r = state.kind === 'limited' ? state.reading : null
  const err = state.kind === 'limited' ? state.error : null
  const ends = limitUntil(state)
  const until = ends !== null ? ` до ${when(ends)}` : ''
  const why = state.kind === 'unknown'
    ? 'замеров Codex на этой машине нет'
    : err ? `прогон ${when(err.at)} упал: «${err.message}»` : `замер ${pct(r!.used)} от ${when(r!.at)}`
  if (opusAtLimit) {
    // `escalate:` is named because the checks after this one refuse a built-in or a Sonnet agent on Opus without it;
    // with it no route marker is needed.
    return {
      kind: 'deny',
      check: 'codex-limit',
      reason: [
        `${SOURCE}: Codex в лимите${until} (${why}), но лимит Codex — не причина для Fable: работа Sol в этом проекте идёт на Opus.`,
        'Повтори тот же вызов с `model: "opus"` и `escalate: <почему>` в description или первой строкой prompt.',
      ].join(' '),
    }
  }
  const marker = t.route?.marker ? ` и ${t.route.marker} в промпте` : ''
  return {
    kind: 'deny',
    check: 'codex-limit',
    reason: [
      `${SOURCE}: Codex в лимите${until} (${why}), но лимит Codex — не причина для ${t.family === 'fable' ? 'Fable' : 'Opus'}: работа Sol идёт на Sonnet.`,
      `Повтори тот же вызов с \`model: "sonnet"\`${marker}.`,
      'Opus — только по причинам из маршрутов: красный вердикт после авто-раунда или два прогона без сдвига.',
    ].join(' '),
  }
}
