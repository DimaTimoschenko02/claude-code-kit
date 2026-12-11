import type { ModelCompleteInput, ModelCompleteResult, On, SessionMessage, ToolCallResult } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import { expandHome, isOwnerPrompt, lastTurnText, offer, parseFinished, parsePrepared, take } from '../hooks/logic'

const HOME = '/home/fake'
const ROOT = '/home/fake/pprojects/karts'
const LIB = `${HOME}/mind/.claude/lib/note-recall.mjs`
const OPTIONS = { options: { lib: '~/mind/.claude/lib/note-recall.mjs' } }
const VAULT = `${HOME}/mind`

/** The owner's real ask in the karts project: a ramp question whose answer three notes already hold. */
const ASK = 'на трамплине карт опять проваливается в стену, почему?'
const RAMP = '01 projects/smash-karts-web/terrain/ramp-crest-vs-walls'
const KICKER = '01 projects/smash-karts-web/terrain/kicker-shape'
const SLAB = '01 projects/smash-karts-web/physics/hidden-slab-fall'

type Run = { command: string; input: Record<string, unknown> }

type World = {
  runs: Run[]
  calls: ModelCompleteInput[]
  /** What Haiku answers; `hold` keeps the reply until the test lets it go. */
  reply: () => ModelCompleteResult
  hold: Promise<void> | null
  /** Paths the next pick names. */
  picks: string[][]
  /** The folder maps to no project: `prepare` answers null. */
  noProject: boolean
  prompts: { text: string; context: readonly string[] }[]
  /** The transcript the pick reads its last turn from. */
  rows: SessionMessage[] | null
  clock: MockClock
}

const USAGE = { input_tokens: 40, output_tokens: 30, cache_read_input_tokens: 47_000, cache_creation_input_tokens: 0 }

function world(on: On): World {
  const w: World = {
    runs: [],
    calls: [],
    reply: () => ({ isAnswered: true, text: `${RAMP}\n${KICKER}`, usage: USAGE }) as ModelCompleteResult,
    hold: null,
    picks: [],
    noProject: false,
    prompts: [],
    rows: [],
    clock: mock.clock(on, { now: 1_000_000 }),
  }
  mock.env(on, { HOME })
  on('session.cwd', () => ({ value: ROOT }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.messages', () => (w.rows === null ? { deny: 'not available' } : { value: w.rows }) as never)
  on('ui.log', () => ({ value: undefined }))
  on('process.run', (_$, e) => {
    const command = String(e.argv[2] ?? '')
    const input = JSON.parse(String(e.init?.stdin ?? '{}')) as Record<string, unknown>
    w.runs.push({ command, input })
    const done = (stdout: string) =>
      ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }) as const
    if (e.argv[0] !== 'node' || e.argv[1] !== LIB) return { value: { exitCode: 1, stdout: '', stderr: 'no', isStdoutTruncated: false, isStderrTruncated: false } }
    if (command === 'prepare') {
      if (w.noProject) return done('null')
      return done(
        JSON.stringify({
          project: 'smash-karts-web',
          system: 'pick notes',
          blocks: [{ text: 'CATALOG', cache: true }, { text: `Owner message: «${String(input.prompt)}»` }],
          entries: [{ path: RAMP, description: 'ramp' }],
          catalogMs: 160,
          hash: 'h1',
        }),
      )
    }
    if (command === 'finish') {
      const paths = w.picks.shift() ?? []
      const text = paths.length === 0 ? null : `Заметки памяти проекта:\n${paths.map(p => `- ${VAULT}/${p}.md`).join('\n')}`
      return done(JSON.stringify({ id: `pick-${w.runs.length}`, picks: paths.map(path => ({ path })), text }))
    }
    return done('{}')
  })
  on('model.complete', async (_$, e) => {
    w.calls.push(e)
    if (w.hold !== null) await w.hold
    return { value: w.reply() }
  })
  on('prompt.submit', (_$, e) => {
    w.prompts.push({ text: e.text, context: e.context ?? [] })
    return { text: e.text, ...(e.context === undefined ? {} : { context: e.context }) }
  })
  on('tool.call', () => ({ result: 'ok' }) as never)
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  return w
}

const ctx = (r: ToolCallResult): string => (r.context ?? []).join('\n')
const read = ($: Engine, agentId?: string) =>
  $.tool.call({ tool: 'Read', file_path: `${ROOT}/src/a.ts`, ...(agentId === undefined ? {} : { agentId }) } as never)
const say = ($: Engine, text: string, kind = 'composer', extra: Record<string, unknown> = {}) =>
  $.prompt.submit({ text, wait: false, origin: { kind } as never, ...extra } as never)

describe('a pick per owner message, delivered at the first tool call', () => {
  test('the prompt goes on at once; Haiku picks in the background; the next main tool call carries the notes, once', OPTIONS, async ($, on) => {
    const w = world(on)
    let release = () => {}
    w.hold = new Promise(r => (release = r))
    w.picks.push([RAMP, KICKER])
    await say($, ASK)
    // the prompt reached the engine unchanged while the model is still thinking
    expect(w.prompts).toEqual([{ text: ASK, context: [] }])
    await w.clock.settle()
    expect(w.calls).toHaveLength(1)
    expect(ctx(await read($))).toBe('') // not ready yet: the call goes on without it
    release()
    await w.clock.settle()
    const call = w.calls[0]
    expect(call?.model).toBe('haiku')
    expect(call?.system).toBe('pick notes')
    expect(w.runs.find(r => r.command === 'prepare')?.input).toEqual({ cwd: ROOT, prompt: ASK, before: '', skip: [] })
    const finish = w.runs.find(r => r.command === 'finish')?.input
    expect(finish?.reply).toBe(`${RAMP}\n${KICKER}`)
    expect(finish?.usage).toEqual({ input: 40, output: 30, cacheRead: 47_000, cacheWrite: 0 })
    expect(finish?.session).toBe('sess-1')
    const first = ctx(await read($))
    expect(first).toContain(`${VAULT}/${RAMP}.md`)
    expect(first).toContain(`${VAULT}/${KICKER}.md`)
    expect(ctx(await read($))).toBe('')
    await w.clock.settle()
    expect(w.runs.find(r => r.command === 'delivered')?.input).toMatchObject({ via: 'tool', session: 'sess-1' })
  })

  test('the catalog is asked to leave out notes already given; a pick of only given notes is dropped', OPTIONS, async ($, on) => {
    const w = world(on)
    w.picks.push([RAMP], [RAMP])
    await say($, ASK)
    await w.clock.settle()
    expect(ctx(await read($))).toContain(RAMP)
    await say($, 'а на кикере то же?')
    await w.clock.settle()
    expect(w.runs.filter(r => r.command === 'prepare')[1]?.input.skip).toEqual([RAMP])
    expect(ctx(await read($))).toBe('')
  })

  test('a turn with no tool call: the pick goes with the next prompt', OPTIONS, async ($, on) => {
    const w = world(on)
    w.picks.push([SLAB], [])
    await say($, ASK)
    await w.clock.settle()
    await say($, 'ок, и что дальше?')
    expect(w.prompts[1]?.context.join('\n')).toContain(`${VAULT}/${SLAB}.md`)
    await w.clock.settle()
    expect(w.runs.find(r => r.command === 'delivered')?.input).toMatchObject({ via: 'prompt' })
  })

  test('a newer prompt\'s pick replaces an older one still waiting; an older one landing late does not', OPTIONS, async ($, on) => {
    const w = world(on)
    let release = () => {}
    w.hold = new Promise(r => (release = r))
    w.picks.push([RAMP], [SLAB])
    await say($, ASK)
    await w.clock.settle()
    w.hold = null
    // the second prompt delivers nothing (none ready) and starts its own pick, which lands first
    w.picks.reverse()
    await say($, 'стоп, а скрытая плита?')
    await w.clock.settle()
    release()
    await w.clock.settle()
    const text = ctx(await read($))
    expect(text).toContain(SLAB)
    expect(text).not.toContain(RAMP)
  })
})

describe('a short «мы же решили» is read with the turn it answers', () => {
  test('the pick gets the session\'s last turn: its texts since the owner\'s previous message, not the tool output', OPTIONS, async ($, on) => {
    const w = world(on)
    const msg = (role: 'user' | 'assistant', text: string, extra: Partial<SessionMessage> = {}): SessionMessage => ({ role, text, toolUses: [], ...extra })
    w.rows = [
      msg('user', 'что дальше по днищу?'),
      msg('assistant', 'Два пути.', { toolUses: [{ tool_use_id: 't1', tool: 'Bash', input: {}, text: 'TOOL OUTPUT' }] as never }),
      msg('user', '', { toolResults: [{ tool_use_id: 't1', text: 'TOOL OUTPUT', isError: false }] as never }),
      msg('assistant', '1. Твёрдое днище. 2. Сначала сравнить с движком Rapier. Жду ответа, 1 или 2.'),
      msg('user', 'но мы же уже сравнивали с движком, ты забыл?'),
    ]
    await say($, 'но мы же уже сравнивали с движком, ты забыл?')
    await w.clock.settle()
    expect(w.runs.find(r => r.command === 'prepare')?.input.before).toBe('Два пути.\n1. Твёрдое днище. 2. Сначала сравнить с движком Rapier. Жду ответа, 1 или 2.')
  })

  test('no transcript for plugins: the pick goes on from the message alone', OPTIONS, async ($, on) => {
    const w = world(on)
    w.rows = null
    w.picks.push([RAMP])
    await say($, ASK)
    await w.clock.settle()
    expect(w.runs.find(r => r.command === 'prepare')?.input.before).toBe('')
    expect(ctx(await read($))).toContain(RAMP)
  })
})

describe('only the owner\'s own prompts, only the main thread', () => {
  test('a notification, a peer, a command, a hidden prompt start no pick', OPTIONS, async ($, on) => {
    const w = world(on)
    await say($, 'agent finished', 'task-notification')
    await say($, 'from a peer', 'peer')
    await say($, '/stop-point', 'composer', { command: 'stop-point' })
    await say($, 'meta', 'composer', { isMeta: true })
    await w.clock.settle()
    expect(w.runs).toEqual([])
    expect(w.calls).toEqual([])
  })

  test('the phone counts as the owner', OPTIONS, async ($, on) => {
    const w = world(on)
    await say($, ASK, 'bridge')
    await w.clock.settle()
    expect(w.calls).toHaveLength(1)
  })

  test('a subagent\'s tool call carries nothing; the main one after it does', OPTIONS, async ($, on) => {
    const w = world(on)
    w.picks.push([RAMP])
    await say($, ASK)
    await w.clock.settle()
    expect(ctx(await read($, 'agent-1'))).toBe('')
    expect(ctx(await read($))).toContain(RAMP)
  })

  test('without the module path the mod does nothing', async ($, on) => {
    const w = world(on)
    await say($, ASK)
    await w.clock.settle()
    expect(w.runs).toEqual([])
    expect(ctx(await read($))).toBe('')
  })
})

describe('failures cost the pick, never the prompt', () => {
  test('Haiku down: nothing delivered, the failure logged through finish', OPTIONS, async ($, on) => {
    const w = world(on)
    w.reply = () => ({ isAnswered: false, reason: 'api-error', status: 529, message: 'overloaded' }) as never
    await say($, ASK)
    await w.clock.settle()
    expect(w.runs.find(r => r.command === 'finish')?.input.error).toBe('api-error')
    expect(ctx(await read($))).toBe('')
    expect(w.prompts).toHaveLength(1)
  })

  test('no project for this folder: prepare answers null and no model call is made', OPTIONS, async ($, on) => {
    const w = world(on)
    w.noProject = true
    await say($, ASK)
    await w.clock.settle()
    expect(w.calls).toEqual([])
  })
})

describe('pure parts', () => {
  test('owner prompts', () => {
    const base = { text: 'x', origin: { kind: 'composer' } } as never
    expect(isOwnerPrompt(base)).toBe(true)
    expect(isOwnerPrompt({ text: '  ', origin: { kind: 'composer' } } as never)).toBe(false)
    expect(isOwnerPrompt({ text: 'x', origin: { kind: 'sdk' } } as never)).toBe(false)
  })

  test('the last turn stops at the owner\'s previous message', () => {
    const rows: SessionMessage[] = [
      { role: 'assistant', text: 'old turn', toolUses: [] },
      { role: 'user', text: 'previous ask', toolUses: [] },
      { role: 'assistant', text: 'new turn', toolUses: [] },
    ]
    expect(lastTurnText(rows, 'next ask')).toBe('new turn')
    expect(lastTurnText([], 'x')).toBe('')
  })

  test('home expansion', () => {
    expect(expandHome('~/m.mjs', HOME)).toBe(`${HOME}/m.mjs`)
    expect(expandHome('~/m.mjs', undefined)).toBe('')
    expect(expandHome('/abs/m.mjs', undefined)).toBe('/abs/m.mjs')
  })

  test('another process\'s output is checked before use', () => {
    expect(parsePrepared('null')).toBeNull()
    expect(parsePrepared('not json')).toBeNull()
    expect(parsePrepared(JSON.stringify({ project: 'p', system: 's', hash: 'h', blocks: [{ x: 1 }], entries: [{ path: 'a' }] }))).toBeNull()
    expect(parseFinished(JSON.stringify({ id: 'a', picks: [], text: null }))).toEqual({ id: 'a', paths: [], text: null })
  })

  test('offer and take', () => {
    const s0 = { seq: 2, pending: null, delivered: [RAMP] }
    expect(offer(s0, { id: 'a', seq: 2, text: 't', paths: [RAMP] })).toBe(s0)
    const s1 = offer(s0, { id: 'b', seq: 2, text: 't', paths: [RAMP, SLAB] })
    expect(offer(s1, { id: 'c', seq: 1, text: 'old', paths: [KICKER] }).pending?.id).toBe('b')
    const t = take(s1)
    expect(t.pending?.id).toBe('b')
    expect(t.state.delivered).toEqual([RAMP, SLAB])
    expect(t.state.pending).toBeNull()
  })
})
