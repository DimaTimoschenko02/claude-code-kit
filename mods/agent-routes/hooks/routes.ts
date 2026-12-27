// Pure parts of agent-routes: the routes file, the prompt section, agent definitions and the Agent-call checks.
// No `$` here, so the tests cover it without an engine world.

/** One row of the project's routing table. */
export type Route = {
  work: string
  default: string
  fallback?: string
  agent?: string
  sol?: boolean
  marker?: string
  /** A Sol route whose Claude agent keeps its own model when Codex is at its limit (design work), not Sonnet. */
  keepModelAtLimit?: boolean
}

/**
 * `codexLauncher`: the command the project starts Codex with; a raw `codex exec` is then refused with it.
 * `opusAtLimit`: while Codex is at its limit the project's Sol work goes to Opus, not Sonnet.
 */
export type Routes = { routes: Route[]; notes: string[]; codexLauncher?: string; opusAtLimit?: boolean }

/** A typed agent as its file declares it; `model` is the frontmatter family, null when it inherits. */
export type AgentDef = { name: string; description: string; model: Family | null }

export type Family = 'haiku' | 'sonnet' | 'opus' | 'fable'
const RANK: Record<Family, number> = { haiku: 0, sonnet: 1, opus: 2, fable: 3 }

/** The routes file is the project's own text resent every turn: each cell and the lists stay bounded. */
const CELL_MAX = 300
const ROUTES_MAX = 40
const NOTES_MAX = 20
/** Each agent's line in a deny is cut to this many characters; at most AGENTS_MAX agents are listed. */
export const LINE_MAX = 120
export const AGENTS_MAX = 15

/**
 * Built-in types whose definition names no model of its own (`inherit` or nothing: they run on the parent's), plus
 * the ones whose definition this mod could not read (`claude-code-guide`, `web-fetch`): a call to any of them names
 * its model. `statusline-setup` carries `model: "sonnet"` in the engine and is left out.
 */
const BUILTIN = new Set(['general-purpose', 'explore', 'plan', 'claude', 'claude-code-guide', 'web-fetch', ''])
/** The type that copies the parent's conversation and model by design. */
const FORK = 'fork'
/** Built-in types that do anything: a call naming one of these went past the typed agents. */
const CATCH_ALL = new Set(['general-purpose', 'claude', ''])

/** A reason follows the word: a bare `escalate:` explains nothing and raises nothing. */
const ESCALATE = /\bescalate:[ \t]*\S/i
/** In the prompt only an opening line counts: further down the word is as likely a quote of a rule or a log. */
const ESCALATE_LINE = /^escalate:[ \t]*\S/i

export const GENERAL_RULES = [
  '- Модель Claude-агента — из его frontmatter, в вызове не пиши; поднять — `model: "opus"` в вызове и `escalate: <почему>` в description, вместе (до Sonnet — `model: "sonnet"` так же). `escalate:` читается из description или из первой строки prompt.',
  '- Встроенные (`general-purpose`, `Explore`, `Plan`, `claude`) и агенты без `model:` во frontmatter — с `model: "sonnet"` в вызове (лёгкий поиск — `"haiku"`); Opus — `model: "opus"` в вызове и `escalate: <почему>` в description, вместе: `escalate:` сам модель не меняет.',
  '- `general-purpose` и `claude` — последний вариант: сначала типизированный агент из списка инструмента Agent, чьё описание подходит под работу.',
  '- Codex — всегда `-s danger-full-access`.',
  '- Бриф `codex exec` — с первой строки `role: <роль>`: роль из `.codex/agents/` или агент проекта под эту работу (`pricehub-coder`, `karts-coder`), реализация спеки без своей роли — `sol-coder`.',
]

/** One line, bounded: newlines and runs of spaces folded, a table pipe escaped. */
function cell(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim()
  const cut = one.length > CELL_MAX ? `${one.slice(0, CELL_MAX - 1)}…` : one
  return cut.replace(/\|/g, '\\|')
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
const isOptText = (v: unknown): boolean => v === undefined || isText(v)

/** Parses `.claude/agent-routes.json`. Any shape error makes the whole file invalid: the error says where. */
export function parseRoutes(text: string): Routes | { error: string } {
  let raw: unknown
  try {
    raw = JSON.parse(text.replace(/^﻿/, ''))
  } catch (err) {
    return { error: `not JSON: ${String(err).slice(0, 120)}` }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { error: 'top level is not an object' }
  const obj = raw as Record<string, unknown>
  const list = obj.routes ?? []
  if (!Array.isArray(list)) return { error: '`routes` is not an array' }
  const routes: Route[] = []
  for (const [i, r] of list.entries()) {
    if (typeof r !== 'object' || r === null) return { error: `routes[${i}] is not an object` }
    const o = r as Record<string, unknown>
    if (!isText(o.work) || !isText(o.default)) return { error: `routes[${i}] needs \`work\` and \`default\`` }
    if (!isOptText(o.fallback) || !isOptText(o.agent) || !isOptText(o.marker)) {
      return { error: `routes[${i}]: \`fallback\`, \`agent\`, \`marker\` must be text` }
    }
    if (o.sol !== undefined && typeof o.sol !== 'boolean') return { error: `routes[${i}].sol is not a boolean` }
    if (o.sol === true && o.agent === undefined) return { error: `routes[${i}]: \`sol\` needs \`agent\`` }
    if (o.keepModelAtLimit !== undefined && typeof o.keepModelAtLimit !== 'boolean') {
      return { error: `routes[${i}].keepModelAtLimit is not a boolean` }
    }
    routes.push({
      work: o.work,
      default: o.default,
      ...(o.fallback === undefined ? {} : { fallback: o.fallback as string }),
      ...(o.agent === undefined ? {} : { agent: (o.agent as string).trim() }),
      ...(o.sol === undefined ? {} : { sol: o.sol }),
      ...(o.marker === undefined ? {} : { marker: o.marker as string }),
      ...(o.keepModelAtLimit === undefined ? {} : { keepModelAtLimit: o.keepModelAtLimit }),
    })
  }
  const notes = obj.notes ?? []
  if (!Array.isArray(notes) || !notes.every(isText)) return { error: '`notes` is not a list of text' }
  if (!isOptText(obj.codexLauncher)) return { error: '`codexLauncher` is not text' }
  if (obj.opusAtLimit !== undefined && typeof obj.opusAtLimit !== 'boolean') return { error: '`opusAtLimit` is not a boolean' }
  return {
    routes: routes.slice(0, ROUTES_MAX),
    notes: (notes as string[]).slice(0, NOTES_MAX),
    ...(obj.codexLauncher === undefined ? {} : { codexLauncher: (obj.codexLauncher as string).trim() }),
    ...(obj.opusAtLimit === undefined ? {} : { opusAtLimit: obj.opusAtLimit }),
  }
}

/** The system-prompt section: the general rules always, the project's table and notes when its file is valid. */
export function promptSection(routes: Routes | null): string {
  const out = ['# Агенты и Codex (мод agent-routes)', '', ...GENERAL_RULES]
  if (routes !== null && (routes.routes.length > 0 || routes.notes.length > 0)) {
    out.push('', 'Маршруты этого проекта (`.claude/agent-routes.json`):')
    if (routes.routes.length > 0) {
      out.push('', '| Работа | По умолчанию | Не вышло |', '| --- | --- | --- |')
      for (const r of routes.routes) out.push(`| ${cell(r.work)} | ${cell(r.default)} | ${r.fallback ? cell(r.fallback) : '—'} |`)
    }
    if (routes.notes.length > 0) out.push('', ...routes.notes.map(n => `- ${cell(n).replace(/\\\|/g, '|')}`))
  }
  return out.join('\n')
}

/** The model family a model id or alias names (`claude-opus-5-5` → opus), null for anything else. */
export function family(model: unknown): Family | null {
  const m = String(model ?? '').toLowerCase()
  return (Object.keys(RANK) as Family[]).find(f => m.includes(f)) ?? null
}

/** Flattens to one line and drops the quotes YAML may wrap a scalar in. */
function flat(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim()
  const quoted = /^(["'])(.*)\1$/.exec(one)
  return (quoted ? quoted[2]! : one).replace(/\\"/g, '"').trim()
}

/**
 * Reads `name`, `description` and `model` from an agent file's frontmatter (plain, quoted or block scalars). Null
 * when the file has no frontmatter. The model is read too, for the model check.
 */
export function parseAgent(text: string, fallbackName: string): AgentDef | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text.replace(/^﻿/, ''))
  if (!m) return null
  const lines = m[1]!.split(/\r?\n/)
  const read = (key: string): string | undefined => {
    const i = lines.findIndex(l => l.startsWith(`${key}:`))
    if (i < 0) return undefined
    const head = lines[i]!.slice(key.length + 1).trim()
    if (head !== '' && !/^[>|][+-]?$/.test(head)) return flat(head)
    const body: string[] = []
    for (const l of lines.slice(i + 1)) {
      if (!/^\s/.test(l) && l.trim() !== '') break
      body.push(l)
    }
    return flat(body.join(' '))
  }
  const name = read('name') || fallbackName
  return { name, description: read('description') ?? '', model: family(read('model')) }
}

/** The first sentence, cut at a word to LINE_MAX characters with an ellipsis. */
export function shortLine(description: string): string {
  const end = /[.!?](?=\s+[A-ZА-ЯЁЄІЇ«"`(]|\s*$)/.exec(description)
  const first = end ? description.slice(0, end.index + 1) : description
  if (first.length <= LINE_MAX) return first
  const cut = first.slice(0, LINE_MAX - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > LINE_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:—-]+$/, '')}…`
}

/** Nearest definitions first: a later one of the same name is shadowed, as the engine resolves it. */
export function mergeAgents(...lists: AgentDef[][]): AgentDef[] {
  const seen = new Set<string>()
  const out: AgentDef[] = []
  for (const a of lists.flat()) {
    if (seen.has(a.name)) continue
    seen.add(a.name)
    out.push(a)
  }
  return out
}

const typeOf = (t: string | undefined) => (t ?? '').trim()
export const isCatchAll = (t: string | undefined) => CATCH_ALL.has(typeOf(t).toLowerCase())
export const isBuiltin = (t: string | undefined) => BUILTIN.has(typeOf(t).toLowerCase())
/** Plugin agents (`plugin:agent`) and odd names are not ours to judge. */
const isForeign = (t: string | undefined) => /[:/\\]/.test(typeOf(t))
const promptEscalation = (prompt: string | undefined): string => {
  const first = (prompt ?? '').trimStart().split('\n', 1)[0]!.trim()
  return ESCALATE_LINE.test(first) ? first : ''
}

/** What the call says about itself: its description, plus the prompt's opening line when that line is `escalate:`. */
export const statedReason = (call: AgentCall): string =>
  [call.description ?? '', promptEscalation(call.prompt)].filter(s => s !== '').join('\n')

export const hasEscalate = (call: AgentCall) => ESCALATE.test(statedReason(call))

/** The part of an Agent call the checks read. */
export type AgentCall = { subagent_type?: string; description?: string; prompt?: string; model?: string }

export type Check = 'sol-route' | 'catch-all' | 'model-typed' | 'model-builtin' | 'model-inherit' | 'subscription' | 'codex-limit'

/**
 * `deny` refuses the call: it would do harm as sent (the parent's model, a stronger model than its own, work the
 * project routes away from Claude). `hint` lets it run and adds `text` to its result for the next call to follow.
 */
export type Decision =
  | { kind: 'pass' }
  | { kind: 'deny'; check: Check; reason: string }
  | { kind: 'hint'; check: Check; text: string }

const SOURCE = 'agent-routes (a mod the owner installed)'

function solReason(r: Route): string {
  const claude = r.marker
    ? `тот же вызов с \`escalate: <почему>\` в description или первой строкой prompt, либо ${r.marker} в промпте`
    : 'тот же вызов с `escalate: <почему>` в description или первой строкой prompt'
  return [
    `${SOURCE}: \`${r.agent}\` для работы «${cell(r.work)}» по умолчанию идёт не так — ${cell(r.default)}.`,
    r.fallback ? `Не вышло — ${cell(r.fallback)}.` : '',
    `Claude вместо этого — ${claude}.`,
  ]
    .filter(s => s !== '')
    .join(' ')
}

/** The catch-all advice, read with the call's result: the call runs, the next one can pick a typed agent. */
function catchAllHint(type: string, agents: AgentDef[]): string {
  const shown = agents.slice(0, AGENTS_MAX)
  return [
    `${SOURCE}: \`${type || 'general-purpose'}\` запущен; он — последний вариант. Следующая похожая работа — типизированному агенту, если описание подходит:`,
    ...shown.map(a => `- ${a.name} — ${a.description ? shortLine(a.description) : '(без описания)'}`),
    ...(agents.length > shown.length ? [`- …и ещё ${agents.length - shown.length}`] : []),
    'Модель типизированного — из его frontmatter, `model` в вызове не пиши; встроенный — с `model: "sonnet"`, Opus — `model: "opus"` в вызове и `escalate: <почему>` в description или первой строкой prompt.',
  ].join('\n')
}

/**
 * The call would run on the parent's model: it names no `model`, and its type's definition names none either — a
 * built-in that inherits, or a typed agent whose frontmatter has no `model:` (or `inherit`). Unknown and plugin
 * types are not judged. Denied with `escalate:` too: escalation picks a stronger model, it never lets the parent's in.
 */
function inheritDenial(call: AgentCall, type: string, agents: AgentDef[]): Decision | null {
  if ((call.model ?? '').trim() !== '') return null
  const own = agents.find(a => a.name === type)
  const escalated = hasEscalate(call)
  const pick = escalated ? '`model: "opus"`' : '`model: "sonnet"` (лёгкий поиск — `"haiku"`)'
  if (own === undefined && isBuiltin(type)) {
    const opus = escalated ? '' : '; нужен Opus — `model: "opus"` в вызове и `escalate: <почему>` в description или первой строкой prompt'
    return {
      kind: 'deny',
      check: 'model-inherit',
      reason: `${SOURCE}: \`${type || 'general-purpose'}\` без \`model\` унаследовал бы модель родительской сессии, а агент её никогда не наследует. Повтори тот же вызов с ${pick}${opus}.`,
    }
  }
  if (own === undefined || own.model !== null) return null
  return {
    kind: 'deny',
    check: 'model-inherit',
    reason: `${SOURCE}: у \`${type}\` во frontmatter нет \`model:\`, без \`model\` в вызове он унаследовал бы модель родительской сессии. Повтори тот же вызов с ${pick} и допиши \`model:\` в файл агента.`,
  }
}

/**
 * The checks on one Agent call, in order: Sol route, model, catch-all. Only the first two refuse; a catch-all call
 * that passes them runs with the typed agents as a hint. `claim(key)` answers true the first time `key` is seen in
 * the session, so the hint comes once a session; it is asked only when a hint would follow.
 */
export function decideAgent(call: AgentCall, routes: Routes | null, agents: AgentDef[], claim: (key: string) => boolean, preferSol = true): Decision {
  const type = typeOf(call.subagent_type)
  if (type.toLowerCase() === FORK) return { kind: 'pass' }
  const inherit = inheritDenial(call, type, agents)
  if (hasEscalate(call)) return inherit ?? { kind: 'pass' }

  const sol = routes?.routes.find(r => r.sol === true && r.agent === type && type !== '')
  if (preferSol && sol && !(sol.marker && (call.prompt ?? '').includes(sol.marker))) {
    return { kind: 'deny', check: 'sol-route', reason: solReason(sol) }
  }

  const want = family(call.model)
  // A project agent of a built-in's name shadows it, as the engine resolves it: its frontmatter rules.
  const builtin = isBuiltin(type) && !agents.some(a => a.name === type)
  const model = modelDenial(call, type, agents, want, builtin, inherit)
  if (model) return model
  if (isCatchAll(type) && agents.length > 0 && claim('catch-all')) {
    return { kind: 'hint', check: 'catch-all', text: catchAllHint(type, agents) }
  }
  return { kind: 'pass' }
}

/** The model checks: the parent's model, a built-in above Sonnet, a typed agent above its frontmatter. */
function modelDenial(call: AgentCall, type: string, agents: AgentDef[], want: Family | null, builtin: boolean, inherit: Decision | null): Decision | null {
  if (inherit) return inherit
  if (builtin) {
    if (want !== null && RANK[want] <= RANK.sonnet) return null
    const was = want === null ? 'модель не указана, унаследовал бы родительскую' : `указан ${call.model}`
    return {
      kind: 'deny',
      check: 'model-builtin',
      reason: `${SOURCE}: \`${type || 'general-purpose'}\` — ${was}. Встроенные идут на Sonnet: повтори тот же вызов с \`model: "sonnet"\`; нужен Opus — \`model: "opus"\` в вызове и \`escalate: <почему>\` в description или первой строкой prompt.`,
    }
  }
  if (want === null || isForeign(type)) return null
  const own = agents.find(a => a.name === type)?.model ?? null
  if (own === null || RANK[want] <= RANK[own]) return null
  return {
    kind: 'deny',
    check: 'model-typed',
    reason: `${SOURCE}: \`${type}\` идёт на модели из своего frontmatter \`${own}\`, вызов может её только понизить. Повтори тот же вызов без \`model\`; нужна \`${call.model}\` — оставь \`model: "${call.model}"\` в вызове и добавь \`escalate: <почему>\` в description или первой строкой prompt.`,
  }
}

/** One decision as a journal line. */
export function journalLine(entry: {
  ts: string
  session: string
  cwd: string
  check: string
  subagent_type: string | null
  action: string
  description: string
}): string {
  const description = entry.description.replace(/\s+/g, ' ').trim().slice(0, 80)
  return `${JSON.stringify({ ...entry, description })}\n`
}

/** The journal with one line added, its oldest lines dropped past `cap` bytes so it never nears the 4 MiB read limit. */
export function appendBounded(old: string, line: string, cap = 2 * 1024 * 1024): string {
  const text = old + line
  if (text.length <= cap) return text
  const tail = text.slice(text.length - Math.floor(cap / 2))
  return tail.slice(tail.indexOf('\n') + 1)
}

/** Decisions per check since `sinceMs`, from the journal's text; a line that does not parse is skipped. */
export function countByCheck(text: string, sinceMs: number): Map<string, number> {
  const counts = new Map<string, number>()
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const e = JSON.parse(line) as { ts?: string; check?: string; action?: string }
      const at = Date.parse(e.ts ?? '')
      if (!Number.isFinite(at) || at < sinceMs || !e.check) continue
      const key = `${e.check} (${e.action ?? '?'})`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    } catch {
      // a torn line from a concurrent writer
    }
  }
  return counts
}

/** Every directory from `dir` up to the root, nearest first. */
export function ancestors(dir: string): string[] {
  const path = dir.replace(/\\/g, '/').replace(/\/+$/, '')
  const out: string[] = []
  let d = path === '' ? '/' : path
  for (let guard = 0; guard < 64; guard += 1) {
    out.push(d)
    const cut = d.lastIndexOf('/')
    if (cut < 0) break
    const parent = cut === 0 ? '/' : d.slice(0, cut)
    const next = /^[A-Za-z]:$/.test(parent) ? `${parent}/` : parent
    if (next === d || d === '/' || /^[A-Za-z]:\/$/.test(d)) break
    d = next
  }
  return out
}

/** `dir` + `.claude/<rest>`, slashed, no double slash at a drive root. */
export const under = (dir: string, rest: string) => `${dir.replace(/\/+$/, '')}/.claude/${rest}`
