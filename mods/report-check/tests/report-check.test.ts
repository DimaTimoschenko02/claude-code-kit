// The two doors on the owner's real use: a named agent hands back a stub (auto mode) or ends its turn with one; it is
// sent back once with the reason, its second report goes through, and both land in the log.
import type { AgentInfo, On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

const HOME = '/home/fake'
const ROOT = `${HOME}/proj/shop`
const LOG = `${HOME}/.claude/state/report-check/log.jsonl`
const OPTIONS = { readers: '*reader', rules: 'stub,unchecked' }

type World = { files: Map<string, string>; agents: AgentInfo[] }

function world(on: On): World {
  const w: World = {
    files: new Map([
      [`${ROOT}/.claude/agents/shop-coder.md`, '---\nname: shop-coder\n---\n'],
      [`${ROOT}/.claude/agents/shop-reader.md`, '---\nname: shop-reader\n---\n'],
      [`${HOME}/.claude/agents/mod-builder.md`, '---\nname: mod-builder\n---\n'],
    ]),
    agents: [],
  }
  mock.env(on, { HOME })
  mock.clock(on, { now: Date.UTC(2026, 11, 8, 12, 0) })
  on('session.root', () => ({ value: ROOT }))
  on('session.id', () => ({ value: 'abcd1234-0000-0000-0000-000000000000' }))
  on('agent.list', () => ({ value: w.agents }))
  on('fs.exists', (_$, e) => ({ value: w.files.has(e.path) }))
  on('fs.read', (_$, e) => (w.files.has(e.path) ? { value: w.files.get(e.path) as string } : { deny: 'ENOENT' }))
  on('fs.write', (_$, e) => {
    w.files.set(e.path, e.text)
    return { value: undefined }
  })
  on('process.run', (_$, e) => {
    const path = e.argv[4] ?? ''
    w.files.set(path, `${w.files.get(path) ?? ''}${e.init?.stdin ?? ''}`)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } as never
  })
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('ui.log', () => ({ value: undefined }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: { success: true, message: 'Report delivered to your caller.' } }) as never)
  on('classic.SubagentStop', () => ({}))
  return w
}

const start = ($: Engine) => $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
const spawn = (w: World, id: string, type: string) => w.agents.push({ id, type, description: 'x' } as AgentInfo)
const handBack = ($: Engine, agentId: string, message: string) =>
  $.tool.call({ tool: 'SubagentHandback', tool_use_id: `toolu_${agentId}_${message.length}`, agentId, message } as never) as Promise<{ deny?: string }>
const stop = ($: Engine, agentId: string, type: string, text: string, active = false) =>
  $.classic.SubagentStop({ agent_id: agentId, agent_type: type, agent_transcript_path: '/tmp/x.jsonl', stop_hook_active: active, last_assistant_message: text, background_tasks: [] })
const log = (w: World): Record<string, unknown>[] =>
  (w.files.get(LOG) ?? '').split('\n').filter(l => l !== '').map(l => JSON.parse(l) as Record<string, unknown>)

describe('a hand-back (auto mode)', () => {
  test('a stub is refused once with the reason; the result handed back next goes through; the log has both', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    spawn(w, 'a1', 'shop-coder')
    const first = await handBack($, 'a1', 'interim: waiting')
    expect(first.deny).toContain('report-check (проверка отчётов агентов, её поставил владелец')
    expect(first.deny).toContain('отчёт не доставлен вызывающему')
    const second = await handBack($, 'a1', 'Готово: 3 файла, тесты зелёные (`pnpm test` 41 pass).')
    expect(second.deny).toBeUndefined()
    expect(log(w).map(r => [r.agent, r.via, r.phase, r.rule, r.kind, r.bounced, r.fixed])).toEqual([
      ['shop-coder', 'handback', 'first', 'stub', 'wait', true, undefined],
      ['shop-coder', 'handback', 'second', 'stub', null, false, true],
    ])
    expect(log(w)[0]?.lines).toEqual(['interim: waiting'])
  })

  test('a second stub goes through too, logged as not fixed: once per call', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    spawn(w, 'a1', 'shop-coder')
    expect((await handBack($, 'a1', 'Жду завершения.')).deny).toBeDefined()
    expect((await handBack($, 'a1', 'Жду уведомления.')).deny).toBeUndefined()
    expect(log(w).at(-1)).toMatchObject({ phase: 'second', rule: 'stub', fixed: false, kind: 'wait' })
  })

  test('a reader\'s unchecked places are listed in the reason; a coder with the same text passes', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    spawn(w, 'r1', 'shop-reader')
    spawn(w, 'c1', 'shop-coder')
    const text = 'Наценка считается в `price.ts:40`.\n- Крон пересчёта не проверял.'
    expect((await handBack($, 'r1', text)).deny).toContain('- - Крон пересчёта не проверял.')
    expect((await handBack($, 'c1', text)).deny).toBeUndefined()
    expect(log(w).map(r => [r.agent, r.rule, r.bounced])).toEqual([
      ['shop-reader', 'unchecked', true],
      ['shop-coder', null, false],
    ])
  })

  test('a built-in or unnamed agent is not checked and not logged', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    spawn(w, 'g1', 'general-purpose')
    spawn(w, 'p1', 'some-plugin:agent')
    expect((await handBack($, 'g1', 'interim: waiting')).deny).toBeUndefined()
    expect((await handBack($, 'p1', 'interim: waiting')).deny).toBeUndefined()
    expect(log(w)).toEqual([])
  })

  test('a user-level agent counts as named', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    spawn(w, 'm1', 'mod-builder')
    expect((await handBack($, 'm1', 'Waiting for the live run to finish.')).deny).toBeDefined()
  })

  test('the main thread and other tools pass untouched', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    expect((await handBack($, undefined as never, 'interim: waiting')).deny).toBeUndefined()
    expect(((await $.tool.call({ tool: 'Bash', tool_use_id: 't', command: 'echo interim', agentId: 'a1' } as never)) as { deny?: string }).deny).toBeUndefined()
    expect(log(w)).toEqual([])
  })
})

describe('a turn that ends with text (SubagentStop)', () => {
  test('a waiting turn-end is blocked once; the stop that answers it goes through and is logged as second', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    const r = (await stop($, 's1', 'shop-coder', 'Still running; waiting for the monitor.')) as { block?: string }
    expect(r.block).toContain('отчёт возвращён тебе')
    expect(r.block).toContain('Потом верни отчёт целиком.')
    const again = (await stop($, 's1', 'shop-coder', 'Готово, тесты зелёные.', true)) as { block?: string }
    expect(again.block).toBeUndefined()
    expect(log(w).map(l => [l.via, l.phase, l.bounced, l.fixed])).toEqual([
      ['stop', 'first', true, undefined],
      ['stop', 'second', false, true],
    ])
  })

  test('the stop after a hand-back carries no report: skipped', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    spawn(w, 'a1', 'shop-coder')
    await handBack($, 'a1', 'Готово: всё зелёное.')
    expect(((await stop($, 'a1', 'shop-coder', 'Жду завершения.')) as { block?: string }).block).toBeUndefined()
    expect(log(w).length).toBe(1)
  })

  test('a stop already answering someone else\'s block is checked and logged but not sent back', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    expect(((await stop($, 's2', 'shop-coder', 'Жду завершения.', true)) as { block?: string }).block).toBeUndefined()
    expect(log(w)[0]).toMatchObject({ rule: 'stub', bounced: false, phase: 'first' })
  })

  test('an empty last message is no report', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    expect(((await stop($, 's3', 'shop-coder', '')) as { block?: string }).block).toBeUndefined()
    expect(log(w)).toEqual([])
  })
})

describe('options and the command', () => {
  test('rules off: nothing checked', { options: { readers: '*reader', rules: '' } }, async ($, on) => {
    const w = world(on)
    await start($)
    spawn(w, 'a1', 'shop-coder')
    expect((await handBack($, 'a1', 'interim: waiting')).deny).toBeUndefined()
    expect(log(w)).toEqual([])
  })

  test('/report-check counts what was sent back and what the second report fixed', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    spawn(w, 'a1', 'shop-coder')
    await handBack($, 'a1', 'interim: waiting')
    await handBack($, 'a1', 'Готово.')
    const out = (await $.command.run({ command: 'report-check', args: '' } as never)) as { text?: string }
    expect(out.text).toContain('Проверка отчётов: правила stub, unchecked')
    expect(out.text).toContain('~/.claude/state/report-check/log.jsonl')
    expect(out.text).toContain('stub: вернул 1, второй отчёт исправил 1 из 1')
    expect(out.text).toContain('shop-coder stub/wait: interim: waiting')
  })
})
