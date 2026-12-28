import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { codexState, limitDecision, limitTrigger, limitUntil, parseTail, retryAt, UNDATED_MS, when, type CodexState, type Trigger } from '../hooks/limit'
import { parseRoutes, type AgentDef, type Routes } from '../hooks/routes'

const HOME = '/home/fake'
const ROOT = '/home/fake/game'
const CODEX = `${HOME}/.codex`
const DAY = `${CODEX}/sessions/2026/12/03`
const JOURNAL = `${HOME}/.claude/state/agent-routes/decisions.jsonl`
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0)
const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000)

const md = (name: string, model: string) => `---\nname: ${name}\ndescription: ${name} agent.\nmodel: ${model}\n---\nbody\n`

const ROUTES = JSON.stringify({
  routes: [
    {
      work: 'Код по численной спеке',
      default: 'Sol: `bash .claude/bin/sol-coder.sh <спека> <имя> <out-dir> [часть]`',
      fallback: 'красный вердикт после авто-раунда → `karts-coder`, `model: opus` + `escalate:`; Sol в лимите → `karts-coder` с `[sonnet-coder]`',
      agent: 'karts-coder',
      sol: true,
      marker: '[sonnet-coder]',
    },
    {
      work: 'Проверка спеки строителем',
      default: 'Sol: `bash .claude/bin/sol-run.sh <task.md> <out-dir> --role spec-builder-check`',
      agent: 'spec-builder-check',
      sol: true,
      marker: '[claude-check]',
    },
    {
      work: 'Численная спека физики',
      default: 'Sol: `bash .claude/bin/sol-physicist.sh <task.md> <out-dir>`',
      fallback: '`karts-physicist` (Opus) с `[opus-compare]` в промпте',
      agent: 'karts-physicist',
      sol: true,
      marker: '[opus-compare]',
      keepModelAtLimit: true,
    },
    { work: 'Ревью диффа против спеки', default: '`karts-reviewer` (Opus)' },
  ],
})

const AGENTS: Record<string, string> = {
  [`${ROOT}/.claude/agent-routes.json`]: ROUTES,
  [`${ROOT}/.claude/agents/karts-coder.md`]: md('karts-coder', 'sonnet'),
  [`${ROOT}/.claude/agents/spec-builder-check.md`]: md('spec-builder-check', 'sonnet'),
  [`${ROOT}/.claude/agents/karts-reviewer.md`]: md('karts-reviewer', 'opus'),
  [`${ROOT}/.claude/agents/karts-physicist.md`]: md('karts-physicist', 'opus'),
}

/** A token_count line as Codex writes it (shape copied from a real rollout). */
const reading = (ts: string, used: number, resetsIso: string, limitId = 'codex') =>
  JSON.stringify({
    timestamp: ts,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 1 } },
      rate_limits: {
        limit_id: limitId,
        limit_name: null,
        primary: limitId === 'codex' ? { used_percent: used, window_minutes: 10080, resets_at: sec(resetsIso) } : null,
        secondary: null,
        plan_type: 'prolite',
        rate_limit_reached_type: null,
      },
    },
  })
const limitError = (ts: string) =>
  JSON.stringify({
    timestamp: ts,
    type: 'event_msg',
    payload: {
      type: 'task_complete',
      error: { message: 'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 3rd, 2026 11:03 PM.', codex_error_info: 'usage_limit_exceeded' },
    },
  })
/** A big command output before the reading: the tail read starts inside it. */
const padding = JSON.stringify({ timestamp: '2026-12-03T09:00:00Z', type: 'response_item', payload: { output: 'x'.repeat(100_000) } })
const rollout = (...lines: string[]) => [padding, ...lines].join('\n') + '\n'

type World = { files: Map<string, string>; mtimes: Map<string, number>; calls: Record<string, unknown>[]; reads: string[]; ranges: number[] }

function world(on: On, codex: Record<string, { text: string; mtime: number }>): World {
  const w: World = { files: new Map(Object.entries(AGENTS)), mtimes: new Map(), calls: [], reads: [], ranges: [] }
  for (const [p, f] of Object.entries(codex)) {
    w.files.set(p, f.text)
    w.mtimes.set(p, f.mtime)
  }
  mock.env(on, { HOME })
  mock.clock(on, { now: NOW })
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.cwd', () => ({ value: ROOT }))
  on('session.root', () => ({ value: ROOT }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('fs.list', (_$, e) => {
    const dir = e.path.replace(/\/+$/, '')
    const children = new Map<string, boolean>()
    for (const p of w.files.keys()) {
      if (!p.startsWith(`${dir}/`)) continue
      const rest = p.slice(dir.length + 1)
      const name = rest.split('/')[0]!
      children.set(name, children.get(name) === true || rest.includes('/'))
    }
    if (children.size === 0) return { deny: 'ENOENT' }
    return {
      value: [...children].map(([name, isDir]) => ({
        name,
        kind: isDir ? ('dir' as const) : ('file' as const),
        size: isDir ? 0 : w.files.get(`${dir}/${name}`)!.length,
        mtimeMs: isDir ? 0 : w.mtimes.get(`${dir}/${name}`) ?? 0,
        isLink: false,
      })),
    }
  })
  on('fs.read', (_$, e) => {
    w.reads.push(e.path)
    const text = w.files.get(e.path)
    if (text === undefined) return { deny: 'ENOENT' }
    const from = e.offset ?? 0
    if (e.path.startsWith(CODEX)) w.ranges.push(e.length ?? text.length - from)
    return { value: e.length === undefined ? text.slice(from) : text.slice(from, from + e.length) }
  })
  on('fs.write', (_$, e) => {
    w.files.set(e.path, e.text)
    return { value: undefined }
  })
  on('tool.call', (_$, e) => {
    w.calls.push({ ...e })
    return { result: 'ok' } as never
  })
  return w
}

const start = ($: Engine) => $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
const agent = ($: Engine, input: { subagent_type?: string; description: string; prompt?: string; model?: 'sonnet' | 'opus' | 'haiku' | 'fable' }) =>
  $.tool.call({ tool: 'Agent', prompt: 'do it', ...input })
const journal = (w: World) => (w.files.get(JOURNAL) ?? '').split('\n').filter(l => l !== '').map(l => JSON.parse(l) as Record<string, unknown>)
const codexReads = (w: World) => w.reads.filter(p => p.startsWith(CODEX))

const FUTURE = '2026-12-10T07:38:33Z'
const LIMIT_UNTIL = '2026-12-03T22:03:35Z'
/** The 02.12 call: Opus coder, reason remembered from an old Codex error. */
const STALE = { subagent_type: 'karts-coder', model: 'opus' as const, description: 'escalate: Codex out of quota until 03.12 23:03' }

// ---- Codex has room: the raise is refused, the work goes to Sol ----

test('Codex at 2%: an Opus coder raised "because of the Codex limit" is refused with the reading and the Sol route', async ($, on) => {
  const w = world(on, {
    [`${DAY}/rollout-a.jsonl`]: { text: rollout(reading('2026-12-03T11:19:45Z', 2, FUTURE), reading('2026-12-03T11:20:00Z', 0, FUTURE, 'premium')), mtime: NOW - 60_000 },
  })
  await start($)
  const r = await agent($, STALE)
  expect(r.deny).toContain('Codex не в лимите')
  expect(r.deny).toContain(`2% недельного окна от ${when(Date.parse('2026-12-03T11:19:45Z'))}`)
  expect(r.deny).toContain('sol-coder.sh')
  expect(w.calls.length).toBe(0)
  expect(journal(w).map(j => [j.check, j.action])).toEqual([['codex-limit', 'deny']])
  // A Sonnet checker escalated for the same stale reason goes to Sol too (the 03.12 spec-builder-check call).
  const check = await agent($, { subagent_type: 'spec-builder-check', description: 'escalate: Codex limited until 23:03' })
  expect(check.deny).toContain('sol-run.sh')
})

test('the newest reading by time wins across files, and only the tail of each rollout is read', async ($, on) => {
  const w = world(on, {
    [`${CODEX}/sessions/2026/12/01/rollout-old.jsonl`]: { text: rollout(reading('2026-12-01T20:00:00Z', 100, LIMIT_UNTIL)), mtime: NOW - 2 * 86_400_000 },
    [`${CODEX}/sessions/2026/12/02/rollout-reset.jsonl`]: { text: rollout(reading('2026-12-02T09:50:00Z', 10, FUTURE)), mtime: NOW - 86_400_000 },
    // Newest by mtime, but only a premium line: no reading of the codex window in it.
    [`${DAY}/rollout-premium.jsonl`]: { text: rollout(reading('2026-12-03T11:00:00Z', 0, FUTURE, 'premium')), mtime: NOW - 1000 },
  })
  await start($)
  const r = await agent($, STALE)
  expect(r.deny).toContain('10% недельного окна')
  // Each file's last 64 KB, never a whole file; the premium-only one once more, further back.
  expect(codexReads(w).length).toBe(4)
  expect(w.ranges.every(n => n <= 64 * 1024)).toBe(true)
})

// ---- Codex really at its limit: Sonnet, not Opus ----

test('Codex at 100% until a future reset: Opus coder refused with the Sonnet call; the Sonnet call runs', async ($, on) => {
  const w = world(on, {
    [`${DAY}/rollout-limit.jsonl`]: { text: rollout(reading('2026-12-03T10:00:00Z', 100, LIMIT_UNTIL)), mtime: NOW - 60_000 },
  })
  await start($)
  const r = await agent($, STALE)
  expect(r.deny).toContain(`Codex в лимите до ${when(Date.parse(LIMIT_UNTIL))}`)
  expect(r.deny).toContain('`model: "sonnet"` и [sonnet-coder] в промпте')
  expect(w.calls.length).toBe(0)

  const ok = await agent($, { ...STALE, model: 'sonnet', prompt: '[sonnet-coder] do it' })
  expect(ok.deny).toBeUndefined()
  expect(w.calls.length).toBe(1)

  const gp = await agent($, { subagent_type: 'general-purpose', model: 'opus', description: 'escalate: Sol hit the usage limit' })
  expect(gp.deny).toContain('`model: "sonnet"`')
  const gpSonnet = await agent($, { subagent_type: 'general-purpose', model: 'sonnet', description: 'escalate: Sol hit the usage limit' })
  expect(gpSonnet.deny).toBeUndefined()
  expect(w.calls.length).toBe(2)
})

// The owner's call (03.12): physics is design work and keeps Opus when Sol is at its limit.
const PHYSICS = { subagent_type: 'karts-physicist', description: 'escalate: Sol at its usage limit, physics spec', prompt: '[opus-compare] spec' }

test('a keepModelAtLimit route: its Opus agent runs when Codex is at its limit, never above its own model', async ($, on) => {
  const w = world(on, {
    [`${DAY}/rollout-limit.jsonl`]: { text: rollout(reading('2026-12-03T10:00:00Z', 100, LIMIT_UNTIL)), mtime: NOW - 60_000 },
  })
  await start($)
  expect((await agent($, PHYSICS)).deny).toBeUndefined()
  expect((await agent($, { ...PHYSICS, model: 'opus' })).deny).toBeUndefined()
  expect(w.calls.length).toBe(2)
  // Fable is above the physicist's own Opus: refused with the Sonnet call as for any other role.
  expect((await agent($, { ...PHYSICS, model: 'fable' })).deny).toContain('`model: "sonnet"`')
  // A coder on the same limit still goes to Sonnet.
  expect((await agent($, STALE)).deny).toContain('[sonnet-coder]')
})

test('a keepModelAtLimit route while Codex has room: the Opus physicist is refused, the work goes to Sol', async ($, on) => {
  const w = world(on, {
    [`${DAY}/rollout-a.jsonl`]: { text: rollout(reading('2026-12-03T11:19:45Z', 2, FUTURE)), mtime: NOW - 60_000 },
  })
  await start($)
  const r = await agent($, PHYSICS)
  expect(r.deny).toContain('Codex не в лимите')
  expect(r.deny).toContain('sol-physicist.sh')
  expect(w.calls.length).toBe(0)
})

test('a run that ended on usage_limit_exceeded after its reading counts as the limit, quoted in the refusal', async ($, on) => {
  world(on, {
    [`${DAY}/rollout-err.jsonl`]: {
      text: rollout(reading('2026-12-03T10:00:00Z', 99, LIMIT_UNTIL), limitError('2026-12-03T10:00:01Z')),
      mtime: NOW - 60_000,
    },
  })
  await start($)
  const r = await agent($, STALE)
  expect(r.deny).toContain('Codex в лимите')
  expect(r.deny).toContain('hit your usage limit')
  expect(r.deny).toContain('`model: "sonnet"`')
})

test('Codex at 100% but its resets_at already passed: treated as available', async ($, on) => {
  world(on, {
    [`${DAY}/rollout-limit.jsonl`]: { text: rollout(reading('2026-12-02T20:00:00Z', 100, '2026-12-03T08:00:00Z')), mtime: NOW - 3_600_000 },
  })
  await start($)
  const r = await agent($, STALE)
  expect(r.deny).toContain('Codex не в лимите')
  expect(r.deny).toContain(`окно сброшено ${when(Date.parse('2026-12-03T08:00:00Z'))}`)
})

test('no Codex readings on the machine: the Opus raise is still refused with Sonnet, nothing claimed as available', async ($, on) => {
  world(on, {})
  await start($)
  const r = await agent($, STALE)
  expect(r.deny).toContain('замеров Codex на этой машине нет')
  expect(r.deny).toContain('`model: "sonnet"`')
})

// ---- opusAtLimit: the project's stand-in for Sol is Opus ----

/** The same project with `opusAtLimit` set, or with no routes at all (a project of built-in agents only). */
const withOpus = (w: World, value: boolean, routes: unknown[] = JSON.parse(ROUTES).routes) =>
  w.files.set(`${ROOT}/.claude/agent-routes.json`, JSON.stringify({ routes, opusAtLimit: value }))
const LIMITED = () => ({
  [`${DAY}/rollout-limit.jsonl`]: { text: rollout(reading('2026-12-03T10:00:00Z', 100, LIMIT_UNTIL)), mtime: NOW - 60_000 },
})
const GP = { subagent_type: 'general-purpose', description: 'escalate: Sol hit the usage limit' }

test('opusAtLimit, Codex at its limit: a built-in and a coder run on Opus and Sonnet, Fable is sent to Opus', async ($, on) => {
  const w = world(on, LIMITED())
  withOpus(w, true)
  await start($)
  expect((await agent($, { ...GP, model: 'opus' })).deny).toBeUndefined()
  expect((await agent($, STALE)).deny).toBeUndefined()
  expect((await agent($, { ...GP, model: 'sonnet' })).deny).toBeUndefined()
  expect(w.calls.length).toBe(3)

  const fable = await agent($, { ...GP, model: 'fable' })
  expect(fable.deny).toContain(`Codex в лимите до ${when(Date.parse(LIMIT_UNTIL))}`)
  expect(fable.deny).toContain('`model: "opus"`')
  expect(fable.deny).not.toMatch(/sonnet/i)
  expect((await agent($, { ...STALE, model: 'fable' })).deny).not.toMatch(/sonnet/i)
  expect(w.calls.length).toBe(3)
})

test('opusAtLimit, no Codex reading: Opus runs, Fable is still refused; a project without routes is enough', async ($, on) => {
  const w = world(on, {})
  withOpus(w, true, [])
  await start($)
  expect((await agent($, { ...GP, model: 'opus' })).deny).toBeUndefined()
  const fable = await agent($, { ...GP, model: 'fable' })
  expect(fable.deny).toContain('замеров Codex на этой машине нет')
  expect(fable.deny).toContain('`model: "opus"`')
})

test('opusAtLimit, a Fable call without escalate: the call the refusal asks for then runs', async ($, on) => {
  const w = world(on, LIMITED())
  withOpus(w, true)
  await start($)
  const r = await agent($, { subagent_type: 'karts-coder', model: 'fable', description: 'part 2, Codex limit' })
  expect(r.deny).toContain('`model: "opus"` и `escalate: <почему>` в description')
  expect((await agent($, { subagent_type: 'karts-coder', model: 'opus', description: 'escalate: part 2, Codex limit' })).deny).toBeUndefined()
  expect(w.calls.length).toBe(1)
})

test('opusAtLimit, Codex has room: Opus is still refused and sent to Sol, the fallback named is Opus', async ($, on) => {
  const w = world(on, {
    [`${DAY}/rollout-a.jsonl`]: { text: rollout(reading('2026-12-03T11:19:45Z', 2, FUTURE)), mtime: NOW - 60_000 },
  })
  withOpus(w, true)
  await start($)
  const r = await agent($, STALE)
  expect(r.deny).toContain('Codex не в лимите')
  expect(r.deny).toContain('sol-coder.sh')
  expect(r.deny).toContain('этот вызов пройдёт на Opus.')
  expect(r.deny).not.toContain('на Sonnet')
  expect(w.calls.length).toBe(0)
})

test('opusAtLimit false: Opus and Fable are refused with the Sonnet call, Sonnet runs', async ($, on) => {
  const w = world(on, LIMITED())
  withOpus(w, false)
  await start($)
  for (const model of ['opus', 'fable'] as const) expect((await agent($, { ...GP, model })).deny).toContain('`model: "sonnet"`')
  expect((await agent($, { ...GP, model: 'sonnet' })).deny).toBeUndefined()
  expect(w.calls.length).toBe(1)
})

test('limitDecision: the texts without the field are the ones other projects rely on, word for word', () => {
  const at = Date.parse('2026-12-03T10:00:00Z')
  const until = Date.parse(LIMIT_UNTIL)
  const limited: CodexState = { kind: 'limited', reading: { at, used: 100, resetsAt: until, reached: false }, error: null }
  const room: CodexState = { kind: 'available', reading: { at, used: 2, resetsAt: until, reached: false }, resetPassed: false }
  const t = (family: 'opus' | 'fable'): Trigger => ({ type: 'general-purpose', family, own: null, route: null })
  const src = 'agent-routes (a mod the owner installed)'
  for (const args of [[], [false]] as [boolean?][]) {
    for (const [family, name] of [['opus', 'Opus'], ['fable', 'Fable']] as const) {
      expect(limitDecision(t(family), limited, ...args)).toEqual({
        kind: 'deny',
        check: 'codex-limit',
        reason: `${src}: Codex в лимите до ${when(until)} (замер 100% от ${when(at)}), но лимит Codex — не причина для ${name}: работа Sol идёт на Sonnet. Повтори тот же вызов с \`model: "sonnet"\`. Opus — только по причинам из маршрутов: красный вердикт после авто-раунда или два прогона без сдвига.`,
      })
    }
    expect(limitDecision(t('opus'), room, ...args)).toEqual({
      kind: 'deny',
      check: 'codex-limit',
      reason: `${src}: Codex не в лимите — последний замер из его прогонов 2% недельного окна от ${when(at)}. Лимит, запомненный из прошлой ошибки, устарел: отдай работу Sol по маршруту \`.claude/agent-routes.json\`. Упадёт прогон Sol по лимиту — он сам запишет новый замер, и этот вызов пройдёт на Sonnet.`,
    })
  }
  // A keepModelAtLimit route whose agent is on Fable by its own file keeps it under either value.
  const design: Trigger = { type: 'designer', family: 'fable', own: 'fable', route: { work: 'w', default: 'd', agent: 'designer', sol: true, keepModelAtLimit: true } }
  for (const v of [true, false]) expect(limitDecision(design, limited, v)).toEqual({ kind: 'pass' })
})

// ---- untouched ----

test('no Codex limit in the call: untouched, and Codex files are never read', async ($, on) => {
  const w = world(on, {
    [`${DAY}/rollout-a.jsonl`]: { text: rollout(reading('2026-12-03T11:19:45Z', 2, FUTURE)), mtime: NOW - 60_000 },
  })
  await start($)
  const red = await agent($, { subagent_type: 'karts-coder', model: 'opus', description: 'escalate: red verdict after the auto-round' })
  expect(red.deny).toBeUndefined()
  // Route reason named alongside a Codex word: the route's own reason wins.
  const both = await agent($, { subagent_type: 'karts-coder', model: 'opus', description: 'escalate: красный вердикт после авто-раунда, Sol limit тоже' })
  expect(both.deny).toBeUndefined()
  const review = await agent($, { subagent_type: 'karts-reviewer', description: 'review the diff', prompt: 'The spec says Sol hit the usage limit twice; review the diff.' })
  expect(review.deny).toBeUndefined()
  const sonnet = await agent($, { subagent_type: 'karts-coder', description: 'code part 2', prompt: '[sonnet-coder] Codex limit reached earlier' })
  expect(sonnet.deny).toBeUndefined()
  expect(w.calls.length).toBe(4)
  expect(codexReads(w)).toEqual([])
})

// ---- pure parts ----

const routesOf = (text: string): Routes => {
  const r = parseRoutes(text)
  if ('error' in r) throw new Error(r.error)
  return r
}
const DEFS: AgentDef[] = [
  { name: 'karts-coder', description: '', model: 'sonnet' },
  { name: 'karts-reviewer', description: '', model: 'opus' },
  { name: 'pricehub-coder', description: '', model: 'opus' },
]

test('trigger: Opus by frontmatter counts; a Claude-default role ignores a prompt mention but not its description', () => {
  const routes = routesOf(ROUTES)
  expect(limitTrigger({ subagent_type: 'pricehub-coder', description: 'back part 3', prompt: 'Codex is out of quota, write it yourself' }, routes, DEFS)?.family).toBe('opus')
  expect(limitTrigger({ subagent_type: 'karts-reviewer', description: 'review', prompt: 'Sol лимит исчерпан' }, routes, DEFS)).toBeNull()
  expect(limitTrigger({ subagent_type: 'karts-reviewer', description: 'escalate: Codex лимит', prompt: '' }, routes, DEFS)).not.toBeNull()
  // A word only containing the subject is not it.
  expect(limitTrigger({ subagent_type: 'general-purpose', model: 'opus', description: 'escalate: solid limit check' }, routes, DEFS)).toBeNull()
  expect(limitTrigger({ subagent_type: 'fork', model: 'opus', description: 'Codex limit' }, routes, DEFS)).toBeNull()
})

test('parseTail: a command output quoting "rate_limits" is no reading; the cut first line is dropped', () => {
  const fake = JSON.stringify({ timestamp: '2026-12-03T11:00:00Z', type: 'response_item', payload: { output: '"rate_limits":{"primary":{"used_percent":100}}' } })
  const real = reading('2026-12-03T10:00:00Z', 7, FUTURE)
  expect(parseTail([fake, real].join('\n'), false).readings.map(r => r.used)).toEqual([7])
  expect(parseTail([real.slice(40), real].join('\n'), true).readings.length).toBe(1)
  const state = codexState(parseTail(real, false).readings, [], NOW)
  expect(state.kind).toBe('available')
})

test('a Codex-limit reason on the prompt opening escalate: line is checked like one in the description', () => {
  const prompt = 'escalate: Codex out of quota\nreview the diff'
  expect(limitTrigger({ subagent_type: 'karts-reviewer', description: 'review', prompt }, routesOf(ROUTES), DEFS)).not.toBeNull()
  expect(limitTrigger({ subagent_type: 'karts-coder', model: 'opus', description: 'part 2', prompt: 'escalate: red verdict after the auto-round\nSol limit earlier' }, routesOf(ROUTES), DEFS)).toBeNull()
})

test('an error alone is a limit only until the reset its message names', () => {
  const [error] = parseTail(limitError('2026-12-03T10:00:00Z'), false).errors
  const reset = new Date(2026, 11, 3, 23, 3).getTime()
  expect(error!.resetsAt).toBe(reset)
  const limited = codexState([], [error!], reset - 1)
  expect(limited.kind).toBe('limited')
  expect(limitUntil(limited)).toBe(reset)
  expect(codexState([], [error!], reset)).toMatchObject({ kind: 'available', resetPassed: true })
  expect(retryAt('You’ve hit your usage limit.')).toBe(null)
  // No end named anywhere: believed for two hours, by every reader of this measurement alike.
  const undated = { ...error!, resetsAt: null }
  const believed = codexState([], [undated], undated.at + UNDATED_MS - 1)
  expect(believed.kind).toBe('limited')
  expect(limitUntil(believed)).toBe(null)
  expect(codexState([], [undated], undated.at + UNDATED_MS).kind).toBe('available')
})
