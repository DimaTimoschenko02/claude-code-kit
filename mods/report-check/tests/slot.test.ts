// A named agent's report must carry a section: the spec check that says nothing of who else writes a value goes back
// once. The demand stood in the agent's definition as prose, and 5 of 9 specs passed as clean still had the race.
import type { AgentInfo, On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import { findings, hasSection, noteText, parseSlots, reasonText } from '../hooks/detect'

const HOME = '/home/fake'
const ROOT = `${HOME}/proj/shop`
const LOG = `${HOME}/.claude/state/report-check/log.jsonl`
const SID = 'abcd1234-0000-0000-0000-000000000000'
// the owner's settings name two rules only: the section is demanded all the same
const OPTIONS = { readers: '*reader', rules: 'stub,unchecked' }
const HEADINGS = ['Писатели и замки', 'Writers and locks']

const BARE = 'блокеров: 0 — можно отдавать\n\n1. **Вопросы** — нет.\n2. **Противоречит коду** — нет.'
const FULL = `${BARE}\n\n6. **Писатели и замки**\n\n| значение | кто ещё пишет | замок | повтор |\n|---|---|---|---|\n| остаток | синк | одна транзакция | ничего |`

function world(on: On): { files: Map<string, string>; agents: AgentInfo[] } {
  const files = new Map([
    [`${ROOT}/.claude/agents/spec-builder-check.md`, '---\nname: spec-builder-check\n---\n'],
    [`${ROOT}/.claude/agents/shop-coder.md`, '---\nname: shop-coder\n---\n'],
  ])
  const agents: AgentInfo[] = []
  mock.env(on, { HOME })
  mock.clock(on, { now: Date.UTC(2026, 11, 30, 12, 0) })
  on('session.root', () => ({ value: ROOT }))
  on('session.id', () => ({ value: SID }))
  on('agent.list', () => ({ value: agents }))
  on('fs.exists', (_$, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_$, e) => (files.has(e.path) ? { value: files.get(e.path) as string } : { deny: 'ENOENT' }))
  on('process.run', (_$, e) => {
    const path = e.argv[4] ?? ''
    files.set(path, `${files.get(path) ?? ''}${e.init?.stdin ?? ''}`)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } as never
  })
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('ui.log', () => ({ value: undefined }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: { success: true, message: 'Report delivered to your caller.' } }) as never)
  on('classic.SubagentStop', () => ({}))
  on('classic.Stop', () => ({}))
  on('agent.report', (_$, e) => ({ text: e.text, review: 'off' as const }))
  return { files, agents }
}

const start = ($: Engine) => $.session.start({ cwd: ROOT, surface: null, isInteractive: false })
const handBack = ($: Engine, agentId: string, message: string) =>
  $.tool.call({ tool: 'SubagentHandback', tool_use_id: `toolu_${agentId}_${message.length}`, agentId, message } as never) as Promise<{ deny?: string }>
const subagentStop = async ($: Engine, type: string, text: string, active = false): Promise<string | undefined> =>
  ((await $.classic.SubagentStop({ agent_id: 's1', agent_type: type, agent_transcript_path: '/tmp/x.jsonl', stop_hook_active: active, last_assistant_message: text, background_tasks: [] })) as { block?: string }).block
/** The end of a turn of the session itself: `claude -p --agent <type>` names its agent here. */
const mainStop = async ($: Engine, type: string | undefined, text: string, o: { active?: boolean; tasks?: unknown[] } = {}): Promise<string | undefined> =>
  ((await $.classic.Stop({ ...(type === undefined ? {} : { agent_type: type }), stop_hook_active: o.active ?? false, last_assistant_message: text, background_tasks: o.tasks ?? [] } as never)) as { block?: string }).block
const log = (files: Map<string, string>): Record<string, unknown>[] =>
  (files.get(LOG) ?? '').split('\n').filter(l => l !== '').map(l => JSON.parse(l) as Record<string, unknown>)

describe('the heading', () => {
  for (const line of ['## Писатели и замки', '#### 6. ПИСАТЕЛИ И ЗАМКИ', '6. **Writers and locks** — nothing the spec acts on.', '**Писатели и замки:** действий по прочитанному нет.', '- **Писатели и замки**', 'Писатели и замки', '## Раздел 6: Writers and locks', '## «Писатели и замки»'])
    test(`found: ${line}`, () => expect(hasSection(`блокеров: 0\n\n${line}\nтекст`, HEADINGS)).toBe(true))
  for (const line of ['Спека не говорит про писатели и замки, это блокер.', '```\n## Писатели и замки\n```', '> ## Писатели и замки', '## Писатели', '| Писатели и замки | нет |'])
    test(`not a heading: ${line.slice(0, 40)}`, () => expect(hasSection(line, HEADINGS)).toBe(false))

  test('options: one agent per line, headings by «|», what goes under it after «=»', () => {
    expect(parseSlots('a-check: Итог | Summary = одна строка\nb-*: Риски')).toEqual([
      { agent: 'a-check', headings: ['Итог', 'Summary'], hint: 'одна строка' },
      { agent: 'b-*', headings: ['Риски'], hint: '' },
    ])
    expect(parseSlots('')).toEqual([])
    expect(parseSlots('no colon here')).toEqual([])
  })

  test('a stub is reported as a stub only, with the stub rule on or off', () => {
    const slot = parseSlots('x: Итог')[0]
    const by = (rules: ('stub' | 'unchecked')[]) => findings('Жду завершения.', { via: 'stop', rules, isReader: false, ...(slot === undefined ? {} : { slot }) }).map(f => f.rule)
    expect(by(['stub'])).toEqual(['stub'])
    expect(by([])).toEqual([])
  })

  test('the reason and the note name the heading', () => {
    const slot = parseSlots('x: Итог | Summary = одна строка на пункт')[0]
    const found = findings('Готово.', { via: 'stop', rules: [], isReader: false, ...(slot === undefined ? {} : { slot }) })
    expect(reasonText(found, 'stop')).toContain('нет обязательного раздела «Итог» (или «Summary»')
    expect(reasonText(found, 'stop')).toContain('одна строка на пункт')
    expect(noteText(found)).toContain('в отчёте нет раздела «Итог»')
  })
})

describe('a report without its section', () => {
  test('hand-back: sent back once with the heading and what goes under it; the fixed report goes through', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    w.agents.push({ id: 'a1', type: 'spec-builder-check', description: 'x' } as AgentInfo)
    const deny = (await handBack($, 'a1', BARE)).deny
    expect(deny).toContain('«Писатели и замки» (или «Writers and locks»')
    for (const part of ['кто ещё его пишет', 'замок или снимок', 'старая вкладка', 'одна строка почему']) expect(deny).toContain(part)
    expect((await handBack($, 'a1', FULL)).deny).toBeUndefined()
    expect(log(w.files).map(r => [r.phase, r.rule, r.kind, r.bounced, r.fixed])).toEqual([
      ['first', 'slot', 'slot', true, undefined],
      ['second', 'slot', null, false, true],
    ])
    expect(log(w.files)[0]?.lines).toEqual(['«Писатели и замки» / «Writers and locks»'])
  })

  test('still missing in the second report: it goes through and its caller reads the note first', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    expect(await subagentStop($, 'spec-builder-check', BARE)).toContain('Писатели и замки')
    expect(await subagentStop($, 'spec-builder-check', BARE, true)).toBeUndefined()
    const got = (await $.agent.report({ agentId: 's1', subagentType: 'spec-builder-check', provider: { plugin: 'engine', tier: 'core' } as never, status: 'completed', text: BARE })).text ?? ''
    expect(got.slice(0, got.indexOf('---'))).toContain('в отчёте нет раздела «Писатели и замки»')
    expect(got.endsWith(BARE)).toBe(true)
    expect(log(w.files).at(-1)).toMatchObject({ phase: 'second', rule: 'slot', fixed: false, noted: true })
  })

  test('a report with the section, and any other agent without it, pass', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    w.agents.push({ id: 'a1', type: 'spec-builder-check', description: 'x' } as AgentInfo, { id: 'c1', type: 'shop-coder', description: 'x' } as AgentInfo)
    expect((await handBack($, 'a1', FULL)).deny).toBeUndefined()
    expect((await handBack($, 'c1', BARE)).deny).toBeUndefined()
    expect(log(w.files).map(r => r.rule)).toEqual([null, null])
  })

  test('slots empty: no section is demanded', { options: { ...OPTIONS, slots: '' } }, async ($, on) => {
    world(on)
    await start($)
    expect(await subagentStop($, 'spec-builder-check', BARE)).toBeUndefined()
  })
})

describe('the agent as the session itself (claude -p --agent)', () => {
  test('its turn-end is blocked once; the answer goes through, and later turns are left alone', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    expect(await mainStop($, 'spec-builder-check', BARE)).toContain('Писатели и замки')
    expect(await mainStop($, 'spec-builder-check', BARE, { active: true })).toBeUndefined()
    expect(await mainStop($, 'spec-builder-check', BARE)).toBeUndefined()
    expect(log(w.files).map(r => [r.agent, r.agentId, r.via, r.phase, r.bounced, r.fixed, r.noted])).toEqual([
      ['spec-builder-check', SID, 'stop', 'first', true, undefined, undefined],
      ['spec-builder-check', SID, 'stop', 'second', false, false, false],
    ])
  })

  test('the section is there: not blocked', { options: OPTIONS }, async ($, on) => {
    world(on)
    await start($)
    expect(await mainStop($, 'spec-builder-check', FULL)).toBeUndefined()
  })

  test('an ordinary session, another agent, a turn that waits for its background work: not checked, not logged', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    expect(await mainStop($, undefined, BARE)).toBeUndefined()
    expect(await mainStop($, 'shop-coder', 'Жду завершения.')).toBeUndefined()
    expect(await mainStop($, 'spec-builder-check', BARE, { tasks: [{ id: 'b1', type: 'shell', status: 'running', description: 'x' }] })).toBeUndefined()
    expect(log(w.files)).toEqual([])
  })
})
