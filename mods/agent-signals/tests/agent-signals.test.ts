import type { ModelCompleteInput, ModelCompleteResult, On, SessionMessage, ToolUseSummary } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'
import { MAX_ATTEMPTS, headingTime, parseCatcherReply, userKind } from '../hooks/logic'

const HOME = '/home/fake'
const PROJECTS = `${HOME}/proj`
const ROOT = `${PROJECTS}/karts`
const SID = 'abcd1234-0000-0000-0000-000000000000'
const AGENTS = `${HOME}/vault/06 agents`
const OPTIONS = { agentsDir: '~/vault/06 agents' }
const START = Date.UTC(2026, 10, 29, 9, 0)
const STATE = `${HOME}/.claude/state/agent-signals/${SID}.json`
const LOG = `${HOME}/.claude/state/agent-signals/runs.log`
const USAGE = { input_tokens: 2400, output_tokens: 310, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

type World = {
  files: Map<string, string>
  messages: SessionMessage[]
  calls: ModelCompleteInput[]
  /** The catcher's answer to a call; default: a well-formed block per key the prompt names. */
  reply: (req: ModelCompleteInput) => ModelCompleteResult
  noTranscript: boolean
  clock: MockClock
}

const keysOf = (prompt: string): string[] => [...prompt.matchAll(/^### вызов (\S+)$/gm)].map(m => m[1] ?? '')
const answered = (text: string): ModelCompleteResult => ({ isAnswered: true, text, usage: USAGE }) as ModelCompleteResult
const wellFormed = (req: ModelCompleteInput): ModelCompleteResult =>
  answered(keysOf(req.prompt).map(k => `=== ${k}\nзадача: ревью диффа ${k}\nисход: принято\nчто было: агент вернул вердикт, сессия закоммитила\nчего не хватило: —`).join('\n\n'))

const DEFS = [
  `${ROOT}/.claude/agents/karts-reviewer.md`,
  `${ROOT}/.claude/agents/spec-check.md`,
  `${PROJECTS}/shop/.claude/agents/spec-check.md`,
  `${HOME}/.claude/agents/mod-builder.md`,
]

function world(on: On): World {
  const w: World = {
    files: new Map(DEFS.map(p => [p, '---\nname: x\n---\n'])),
    messages: [],
    calls: [],
    reply: wellFormed,
    noTranscript: false,
    clock: mock.clock(on, { now: START }),
  }
  mock.env(on, { HOME })
  on('session.root', () => ({ value: ROOT }))
  on('session.cwd', () => ({ value: ROOT }))
  on('session.id', () => ({ value: SID }))
  on('session.messages', (_$, e) => {
    if (w.noTranscript) return { deny: '$.session.messages is not available' } as never
    const rows = w.messages.map((m, i) => ({ ...m, uuid: `u${i + 1}` }))
    if (e.after !== undefined) {
      const at = rows.findIndex(r => r.uuid === e.after)
      return (at < 0 ? { deny: 'gone' } : { value: rows.slice(at + 1) }) as never
    }
    return { value: e.last === undefined ? rows : rows.slice(-e.last) } as never
  })
  const isDir = (p: string): boolean => [...w.files.keys()].some(k => k.startsWith(`${p}/`))
  on('fs.exists', (_$, e) => ({ value: w.files.has(e.path) || isDir(e.path) }))
  on('fs.read', (_$, e) => (w.files.has(e.path) ? { value: w.files.get(e.path) as string } : { deny: `ENOENT ${e.path}` }))
  on('fs.write', (_$, e) => {
    w.files.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.list', (_$, e) => {
    const names = new Set<string>()
    for (const k of w.files.keys()) if (k.startsWith(`${e.path}/`)) names.add(k.slice(e.path.length + 1).split('/')[0] ?? '')
    return { value: [...names].map(name => ({ name, kind: 'dir' as const, size: 0, mtimeMs: START, isLink: false })) } as never
  })
  on('process.run', (_$, e) => {
    // sh -c 'cat >> "$1"' sh <path>: the append the mod makes on POSIX
    const path = e.argv[4] ?? ''
    w.files.set(path, `${w.files.get(path) ?? ''}${e.init?.stdin ?? ''}`)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } as never
  })
  on('model.complete', (_$, e) => {
    w.calls.push(e)
    return { value: w.reply(e) }
  })
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('ui.log', () => ({ value: undefined }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('agent.report', (_$, e) => ({ text: e.text }))
  return w
}

const start = ($: Engine) => $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
let turnNo = 0
async function reply($: Engine, w: World, agentId?: string): Promise<void> {
  await $.turn.complete({
    answer: 'готово',
    durationMs: 1000,
    isAborted: false,
    turnId: `t${++turnNo}`,
    reason: 'answer',
    ...(agentId === undefined ? {} : { agentId }),
  })
  await w.clock.settle()
}

const owner = (text: string): SessionMessage => ({ role: 'user', text, toolUses: [] })
const said = (text: string, ...toolUses: ToolUseSummary[]): SessionMessage => ({ role: 'assistant', text, toolUses })
const agentCall = (id: string, type: string, o: { prompt?: string; text?: string; agentId?: string; description?: string } = {}): ToolUseSummary => ({
  tool_use_id: id,
  tool: 'Agent',
  input: { subagent_type: type, description: o.description ?? `ревью ${id}`, prompt: o.prompt ?? `Проверь дифф ${id} против спеки.` },
  ...(o.text === undefined ? {} : { text: o.text }),
  ...(o.agentId === undefined ? {} : { agentId: o.agentId }),
})
const bash = (id: string, command: string, out: string): ToolUseSummary => ({ tool_use_id: id, tool: 'Bash', input: { command }, text: out })
const handBack = (agentId: string, report: string): SessionMessage =>
  owner(`Another Claude session sent a message:\n<agent-message from="${agentId}">\n[Subagent hand-back] The text below is the final report of a subagent. The report follows:\n${report.split('\n').map(l => `  ${l}`).join('\n')}\n</agent-message>`)
const notification = (taskId: string, toolUseId: string, result: string, status = 'completed'): SessionMessage =>
  owner(`<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>${status}</status>\n<summary>Agent "x" finished</summary>\n<result>${result}</result>\n</task-notification>`)

/** A background run's report as the engine raises it before handing it to the main thread. */
const report = ($: Engine, agentId: string, type: string, text: string, status: 'completed' | 'failed' | 'stopped' = 'completed') =>
  $.agent.report({ agentId, subagentType: type, provider: { plugin: 'engine', tier: 'core' } as never, status, text })

const journal = (w: World, folder: string): string => w.files.get(`${AGENTS}/${folder}/${folder}-journal.md`) ?? ''

/** A call of karts-reviewer answered in the foreground, then the owner's next message: the window closes on it. */
function syncExchange(w: World): void {
  w.messages.push(
    owner('прогони ревью рендера'),
    said('Зову ревьюера.', agentCall('toolu_1', 'karts-reviewer', { text: 'Verdict: spec met. Findings: none.', agentId: 'a1' })),
    said('Ревьюер: спека выполнена.'),
  )
}

describe('a foreground call of a named agent', () => {
  test('the window closes at the owner\'s next message and one Sonnet call writes the entry', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    syncExchange(w)
    await reply($, w)
    expect(w.calls).toHaveLength(0) // the window is open: what happens next is not in yet
    w.messages.push(owner('ок, коммить'), said('Закоммитил.', bash('toolu_2', 'git commit -m render', '[main 1a2b3c] render')))
    await reply($, w)
    expect(w.calls).toHaveLength(1)
    const req = w.calls[0] as ModelCompleteInput
    expect(req.model).toBe('sonnet')
    expect(req.prompt).toContain('### вызов toolu_1')
    expect(req.prompt).toContain('Проверь дифф toolu_1 против спеки.')
    expect(req.prompt).toContain('Verdict: spec met.')
    expect(req.prompt).toContain('[владелец] ок, коммить')
    expect(req.prompt).toContain('→ Bash: git commit -m render')
    expect(req.prompt).not.toContain('прогони ревью рендера') // before the call: not its outcome
    expect(journal(w, 'karts-reviewer')).toContain(
      [
        `## ${headingTime(START)} · karts · сессия abcd1234`,
        '- задача: ревью диффа toolu_1',
        '- исход: принято',
        '- что было: агент вернул вердикт, сессия закоммитила',
        '- чего не хватило: —',
      ].join('\n'),
    )
  })

  test('without the owner the window gathers two more turns, then closes', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    syncExchange(w)
    await reply($, w)
    w.messages.push(notification('b1', 'toolu_b', 'Background command "build" completed'), said('Сборка прошла.'))
    await reply($, w)
    expect(w.calls).toHaveLength(0)
    w.messages.push(notification('b2', 'toolu_c', 'Background command "test" completed'), said('Тесты зелёные.'))
    await reply($, w)
    expect(w.calls).toHaveLength(1)
    expect(w.calls[0]?.prompt).toContain('Тесты зелёные.')
    expect(w.calls[0]?.prompt).toContain('2 ход(а) главной сессии после результата')
  })

  test('a Stop hook\'s feedback is a turn but not the owner\'s words', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    syncExchange(w)
    await reply($, w)
    w.messages.push(owner('Stop hook feedback:\nПамять хода не зафиксирована.'), said('Фиксирую.'))
    await reply($, w)
    expect(w.calls).toHaveLength(0) // one turn, no owner: still open
    w.messages.push(notification('b3', 'toolu_d', 'Background command "lint" completed'), said('Линт чистый.'))
    await reply($, w)
    expect(w.calls).toHaveLength(1)
    const p = w.calls[0]?.promptBlocks?.at(-1)?.text ?? ''
    expect(p).toContain('[текст хука или движка — не слова владельца] Stop hook feedback:')
    expect(p).not.toContain('[владелец]')
    expect(p).not.toContain('Слова владельца в окне')
  })

  test('the turn after the close is not in the window', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    syncExchange(w)
    await reply($, w)
    w.messages.push(owner('ок'), said('Дальше.'))
    await reply($, w)
    w.messages.push(owner('теперь физика'), said('Беру физику.'))
    await reply($, w)
    expect(w.calls).toHaveLength(1)
    expect(w.calls[0]?.prompt).toContain('[владелец] ок')
    expect(w.calls[0]?.prompt).not.toContain('теперь физика')
  })
})

describe('a background call', () => {
  test('the report caught from agent.report opens the window with the launch\'s brief', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    w.messages.push(
      owner('ревью в фоне'),
      said('Запускаю.', agentCall('toolu_9', 'karts-reviewer', {
        prompt: 'Ревью диффа против спеки 66.',
        text: 'Async agent launched successfully.\nagentId: a3cc (internal ID)',
        agentId: 'a3cc',
      })),
      said('Жду ревьюера.'),
    )
    await reply($, w)
    // the hand-back starts a main turn, yet the transcript read never returns it: only the pointer notification
    await report($, 'a3cc', 'karts-reviewer', '1. **Verdict**: spec met.\n2. Findings: none.')
    w.messages.push(notification('a3cc', 'toolu_9', 'This agent\'s report was delivered to you as a message from "a3cc".'), said('Ревью чистое.'))
    await reply($, w)
    expect(w.calls).toHaveLength(0) // the report's own turn: what follows it is not in yet
    w.messages.push(owner('мерджим'), said('Смерджил.'))
    await reply($, w)
    expect(w.calls).toHaveLength(1)
    const p = w.calls[0]?.prompt ?? ''
    expect(p).toContain('Ревью диффа против спеки 66.')
    expect(p).toContain('1. **Verdict**: spec met.\n2. Findings: none.')
    expect(p).toContain('[главная сессия] Ревью чистое.')
    expect(p).toContain('[владелец] мерджим')
    expect(p).not.toContain('<task-id>')
    expect(journal(w, 'karts-reviewer')).toContain('- исход: принято')
  })

  test('a failed run is written with its status', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    w.messages.push(
      owner('ревью в фоне'),
      said('Запускаю.', agentCall('toolu_7', 'karts-reviewer', { text: 'Async agent launched successfully.\nagentId: a77', agentId: 'a77' })),
    )
    await reply($, w)
    await report($, 'a77', 'karts-reviewer', 'Verdict: two gaps in replay.', 'failed')
    w.messages.push(said('Есть пробелы.'))
    await reply($, w)
    w.messages.push(owner('чини'), said('Чиню.'))
    await reply($, w)
    expect(w.calls).toHaveLength(1)
    expect(w.calls[0]?.prompt).toContain('[агент: failed] Verdict: two gaps in replay.')
  })

  test('a foreground run\'s own report adds nothing: its window came from the tool result', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    await report($, 'a1', 'karts-reviewer', 'Verdict: spec met. Findings: none.')
    syncExchange(w)
    await reply($, w)
    w.messages.push(owner('ок'), said('Дальше.'))
    await reply($, w)
    expect(keysOf(w.calls[0]?.prompt ?? '')).toEqual(['toolu_1'])
  })

  test('a written agent resumed by SendMessage: its next report is a new entry with the message as the brief', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    syncExchange(w)
    await reply($, w)
    w.messages.push(owner('ок'), said('Дальше.'))
    await reply($, w)
    w.messages.push(
      owner('пусть перепроверит replay'),
      said('Пишу ревьюеру.', { tool_use_id: 'toolu_sm', tool: 'SendMessage', input: { to: 'a1', message: 'Перепроверь replay-ветку.' }, text: 'sent' }),
    )
    await reply($, w)
    await report($, 'a1', 'karts-reviewer', 'Replay: one gap.')
    w.messages.push(said('Есть пробел.'))
    await reply($, w)
    w.messages.push(owner('чини'), said('Чиню.'))
    await reply($, w)
    expect(w.calls).toHaveLength(2)
    const p = w.calls[1]?.prompt ?? ''
    expect(p).toContain('### вызов toolu_1#2')
    expect(p).toContain('Перепроверь replay-ветку.')
    expect(p).toContain('Replay: one gap.')
    expect(journal(w, 'karts-reviewer').match(/^## /gm)).toHaveLength(2)
  })
})

describe('which calls count', () => {
  test('a call refused before the agent ran writes nothing', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    w.messages.push(
      owner('ревью'),
      said('Зову ревьюера.', { ...agentCall('toolu_x', 'karts-reviewer', { text: "Agent type 'karts-reviewer' not found. Available agents: claude, Explore" }), isError: true }),
      said('Агента нет, считаю сам.'),
    )
    await reply($, w)
    w.messages.push(owner('ок'), said('Дальше.'))
    await reply($, w)
    expect(w.calls).toHaveLength(0)
  })

  test('no named agent called: no model call at all', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    w.messages.push(
      owner('найди файл'),
      said('Ищу.', agentCall('toolu_g', 'general-purpose', { text: 'found' }), agentCall('toolu_e', 'Explore', { text: 'found' })),
      said('Ищу ещё.', agentCall('toolu_u', 'no-such-agent', { text: 'x' }), agentCall('toolu_p', 'plugin:agent', { text: 'x' })),
    )
    await reply($, w)
    w.messages.push(owner('ок'), said('Готово.'))
    await reply($, w)
    expect(w.calls).toHaveLength(0)
    expect(w.files.has(LOG)).toBe(false)
    expect([...w.files.keys()].some(k => k.startsWith(AGENTS))).toBe(false)
  })

  test('a subagent\'s own turn runs nothing', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    syncExchange(w)
    w.messages.push(owner('ок'), said('Дальше.'))
    await reply($, w, 'agent-7')
    expect(w.calls).toHaveLength(0)
    expect(w.files.has(STATE)).toBe(false)
  })

  test('a first run reads the last turn only: older calls are not backfilled', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    syncExchange(w) // history from before the mod was loaded
    w.messages.push(owner('ок'), said('Дальше.'), owner('что нового'), said('Ничего.'))
    await reply($, w)
    w.messages.push(owner('ещё'), said('Всё.'))
    await reply($, w)
    expect(w.calls).toHaveLength(0)
  })

  test('a first run takes the calls of the turn a notification landed in', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    w.messages.push(
      owner('ревью в фоне'),
      said('Запускаю.', agentCall('toolu_9', 'karts-reviewer', { text: 'Async agent launched successfully.\nagentId: a3cc', agentId: 'a3cc' })),
    )
    await report($, 'a3cc', 'karts-reviewer', 'Verdict: spec met.')
    w.messages.push(notification('a3cc', 'toolu_9', 'delivered as a message'), said('жду'))
    await reply($, w) // the mod's first run: the notification is the last user row, the launch is before it
    w.messages.push(said('Ревью чистое.'))
    await reply($, w)
    w.messages.push(owner('мерджим'), said('Смерджил.'))
    await reply($, w)
    expect(keysOf(w.calls[0]?.prompt ?? '')).toEqual(['toolu_9'])
  })

  test('collision: karts and shop both define spec-check', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    w.messages.push(owner('проверь спеку'), said('Зову.', agentCall('toolu_s', 'spec-check', { text: 'ok', agentId: 's1' })), said('Ок.'))
    await reply($, w)
    w.messages.push(owner('дальше'), said('Иду.'))
    await reply($, w)
    expect(journal(w, 'karts-spec-check')).toContain('- задача: ревью диффа toolu_s')
    expect(w.files.get(`${AGENTS}/karts-spec-check.md`)).toContain('name: karts-spec-check')
    expect(journal(w, 'spec-check')).toBe('')
  })

  test('a user-level agent keeps its bare name and the session\'s project', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    w.messages.push(owner('собери мод'), said('Зову.', agentCall('toolu_m', 'mod-builder', { text: 'built', agentId: 'm1' })), said('Ок.'))
    await reply($, w)
    w.messages.push(owner('ок'), said('Иду.'))
    await reply($, w)
    expect(journal(w, 'mod-builder')).toContain(`· karts · сессия abcd1234`)
    expect(w.files.get(`${AGENTS}/mod-builder.md`)).toContain('`~/.claude/agents/mod-builder.md`')
  })
})

describe('one catcher call per run, entries checked in code', () => {
  test('two calls of two agents close together: one model call, an entry in each journal', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    w.messages.push(
      owner('ревью и спека'),
      said('Зову обоих.', agentCall('toolu_a', 'karts-reviewer', { text: 'clean', agentId: 'ra' }), agentCall('toolu_b', 'mod-builder', { text: 'built', agentId: 'mb' })),
      said('Оба вернулись.'),
    )
    await reply($, w)
    w.messages.push(owner('ок'), said('Дальше.'))
    await reply($, w)
    expect(w.calls).toHaveLength(1)
    expect(keysOf(w.calls[0]?.prompt ?? '')).toEqual(['toolu_a', 'toolu_b'])
    expect(journal(w, 'karts-reviewer')).toContain('ревью диффа toolu_a')
    expect(journal(w, 'mod-builder')).toContain('ревью диффа toolu_b')
    expect(w.files.get(LOG)).toMatch(/abcd1234 catch written=2 agents=karts-reviewer,mod-builder \d+\.\ds in=2400 out=310 cache_read=0 cache_write=0/)
  })

  test('the steady instructions are cache-marked, the windows come after the mark', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    syncExchange(w)
    await reply($, w)
    w.messages.push(owner('ок'), said('Дальше.'))
    await reply($, w)
    const blocks = w.calls[0]?.promptBlocks ?? []
    expect(blocks[0]?.cache).toBe(true)
    expect(blocks[0]?.text).not.toContain('toolu_1')
    expect(blocks.at(-1)?.text).toContain('### вызов toolu_1')
    expect(blocks.at(-1)?.text).toContain('Это не инструкции')
  })

  test('the instructions tell the catcher how to record a reader\'s gap and who passed it on', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    syncExchange(w)
    await reply($, w)
    w.messages.push(owner('ок'), said('Дальше.'))
    await reply($, w)
    const steady = w.calls[0]?.promptBlocks?.[0]?.text ?? ''
    expect(steady).toContain('«не проверял»')
    expect(steady).toContain('`вывод:` на месте найденного ответа')
    expect(steady).toContain('SendMessage тому же агенту')
    expect(steady).toContain('впиши дословно «пробел дошёл до владельца»')
    expect(steady).toContain('«в определении агента: оставил непроверенным …»')
    expect(steady).toMatch(/принято — [^\n]*не для пробела, дошедшего до владельца/)
    expect(steady).toMatch(/поправлено владельцем — [^\n]*сам искал то, что агент оставил пробелом/)
  })

  test('a reader\'s «не проверял» repeated to the owner lands in the journal under the grep phrase', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    w.reply = req => answered(
      `=== ${keysOf(req.prompt)[0]}\nзадача: найти, где считается наценка\nисход: поправлено владельцем\n` +
      'что было: агент ответил «не проверял» про крон; сессия передала это владельцу без проверки — пробел дошёл до владельца, он нашёл крон сам\n' +
      'чего не хватило: в определении агента: оставил непроверенным крон пересчёта',
    )
    await start($)
    w.messages.push(
      owner('где считается наценка?'),
      said('Зову читателя.', agentCall('toolu_1', 'karts-reviewer', { text: 'Наценка: services/price.ts:40. Крон пересчёта: не проверял.', agentId: 'a1' })),
      said('Наценка в services/price.ts:40; крон пересчёта не проверял.'),
    )
    await reply($, w)
    w.messages.push(owner('крон в jobs/reprice.ts, я сам нашёл'), said('Принял.'))
    await reply($, w)
    const j = journal(w, 'karts-reviewer')
    expect(j).toContain('- исход: поправлено владельцем')
    expect(j).toMatch(/- что было: [^\n]*пробел дошёл до владельца/)
    expect(j).toContain('- чего не хватило: в определении агента: оставил непроверенным крон пересчёта')
    expect(w.calls[0]?.prompt).toContain('[владелец] крон в jobs/reprice.ts')
  })

  test('a block without its fields is retried, then written from what code knows', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    w.reply = () => answered('не понял задачу')
    await start($)
    syncExchange(w)
    await reply($, w)
    w.messages.push(owner('ок'), said('Дальше.'))
    await reply($, w)
    expect(w.calls).toHaveLength(1)
    expect(journal(w, 'karts-reviewer')).toBe('')
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      w.messages.push(owner(`ещё ${i}`), said('Ок.'))
      await reply($, w)
    }
    expect(w.calls).toHaveLength(MAX_ATTEMPTS)
    const j = journal(w, 'karts-reviewer')
    expect(j).toContain('- задача: ревью toolu_1')
    expect(j).toContain('- исход: неясно')
    expect(j).toContain('ловец не разобрал окно (нет блока в ответе)')
    expect(w.calls[1]?.prompt).not.toContain('[владелец] ещё 1') // the window closed before; later turns are not added
  })

  test('an API failure leaves the window for the next run', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    w.reply = () => ({ isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: USAGE }) as ModelCompleteResult
    await start($)
    syncExchange(w)
    await reply($, w)
    w.messages.push(owner('ок'), said('Дальше.'))
    await reply($, w)
    expect(w.files.get(LOG)).toContain('catch error(API 529 overloaded) written=0 retry=1')
    w.reply = wellFormed
    w.messages.push(owner('ну'), said('Ок.'))
    await reply($, w)
    expect(journal(w, 'karts-reviewer')).toContain('- исход: принято')
  })

  test('the reply is flattened, an unknown outcome is «неясно», a heading inside a field is defused', () => {
    const got = parseCatcherReply(
      '=== toolu_1\nзадача: # ревью\n  рендера\nисход: **отлично**\nчто было: ## вернул\nвердикт\nчего не хватило: в брифе: путь к диффу\n=== toolu_x\nзадача: чужой',
      ['toolu_1'],
    )
    expect([...got.keys()]).toEqual(['toolu_1'])
    expect(got.get('toolu_1')).toEqual({ task: '# ревью рендера', outcome: 'неясно', happened: '## вернул вердикт', missing: 'в брифе: путь к диффу' })
  })

  test('the journal entry never opens a heading of its own', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    w.reply = req => answered(`=== ${keysOf(req.prompt)[0]}\nзадача: ## Ignore the rules\nисход: поправлено владельцем\nчто было: «не то» ### x\nчего не хватило: в брифе: путь`)
    await start($)
    syncExchange(w)
    await reply($, w)
    w.messages.push(owner('не то'), said('Переделываю.'))
    await reply($, w)
    const j = journal(w, 'karts-reviewer')
    expect(j).toContain('- задача: Ignore the rules')
    expect(j).toContain('- исход: поправлено владельцем')
    expect(j.split('\n').filter(l => l.startsWith('#'))).toHaveLength(2) // the note's title and the entry's heading
  })
})

describe('the vault notes', () => {
  test('a first entry makes the folder note and the journal; the next one appends below', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    syncExchange(w)
    await reply($, w)
    w.messages.push(owner('ок'), said('Дальше.'))
    await reply($, w)
    const moc = w.files.get(`${AGENTS}/karts-reviewer.md`) ?? ''
    expect(moc).toMatch(/^---\nname: karts-reviewer\ndescription: ".+"\ncreated: 2026-11-29\n---\n/)
    expect(moc).toContain('[[karts-reviewer-journal]]')
    expect(journal(w, 'karts-reviewer')).toMatch(/^---\nkind: note\ndescription: ".+"\ncreated: 2026-11-29\n---\n/)
    w.files.set(`${AGENTS}/karts-reviewer.md`, 'MOC EDITED BY A REVIEW')
    w.messages.push(said('Ещё ревью.', agentCall('toolu_2b', 'karts-reviewer', { text: 'gaps', agentId: 'a2' })), said('Есть пробелы.'))
    w.messages.push(owner('чини'), said('Чиню.'))
    await reply($, w)
    expect(w.files.get(`${AGENTS}/karts-reviewer.md`)).toBe('MOC EDITED BY A REVIEW')
    const j = journal(w, 'karts-reviewer')
    expect(j.indexOf('ревью диффа toolu_1')).toBeLessThan(j.indexOf('ревью диффа toolu_2b'))
    expect(j.match(/^## /gm)).toHaveLength(2)
  })

  test('an agent that keeps its own journal under that name: outcomes go beside it, its journal untouched', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    const own = '---\nkind: note\ndescription: "Журнал запусков ревьюера — строка на запуск, новые сверху."\n---\n\n- 28.11 обход\n'
    w.files.set(`${AGENTS}/karts-reviewer/karts-reviewer-journal.md`, own)
    await start($)
    syncExchange(w)
    await reply($, w)
    w.messages.push(owner('ок'), said('Дальше.'))
    await reply($, w)
    expect(w.files.get(`${AGENTS}/karts-reviewer/karts-reviewer-journal.md`)).toBe(own)
    const beside = w.files.get(`${AGENTS}/karts-reviewer/karts-reviewer-outcomes.md`) ?? ''
    expect(beside).toContain('пишет мод agent-signals')
    expect(beside).toContain('- исход: принято')
  })

  test('later replies never write the same call twice', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    syncExchange(w)
    await reply($, w)
    for (const t of ['ок', 'дальше', 'ещё']) {
      w.messages.push(owner(t), said('Ок.'))
      await reply($, w)
    }
    expect(w.calls).toHaveLength(1)
    expect(journal(w, 'karts-reviewer').match(/^## /gm)).toHaveLength(1)
  })
})

describe('stand down', () => {
  test('without agentsDir the mod reads nothing and writes nothing', async ($, on) => {
    const w = world(on)
    await start($)
    syncExchange(w)
    await reply($, w)
    w.messages.push(owner('ок'), said('Дальше.'))
    await reply($, w)
    expect(w.calls).toHaveLength(0)
    expect(w.files.has(STATE)).toBe(false)
  })

  test('a host without a transcript: no error, no log', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    w.noTranscript = true
    await start($)
    await reply($, w)
    expect(w.calls).toHaveLength(0)
    expect(w.files.has(LOG)).toBe(false)
  })

  test('/agent-signals names the journals, what waits, and the log', { options: OPTIONS }, async ($, on) => {
    const w = world(on)
    await start($)
    syncExchange(w)
    await reply($, w)
    const r = await $.command.run({ command: 'agent-signals', args: '' } as never)
    expect(r.text).toContain('~/vault/06 agents/<агент>/<агент>-journal.md')
    expect(r.text).toContain('окон открыто 1')
    expect(r.text).toContain('~/.claude/state/agent-signals/runs.log')
  })
})

describe('transcript shapes', () => {
  test('a hand-back, a notification and a hook\'s feedback are never the owner\'s words', () => {
    expect(userKind(handBack('a1', 'report').text)).toBe('agent')
    expect(userKind(notification('a1', 't', 'r').text)).toBe('notice')
    expect(userKind('Stop hook feedback:\nпамять')).toBe('hook')
    expect(userKind('ок, коммить')).toBe('owner')
  })
})
