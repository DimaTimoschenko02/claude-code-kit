import type { On, SessionAppendInput } from 'claude-code'
import { describe, expect, mock, test, type Engine } from 'claude-code/testing'
import { applyLinks, findRefs, refsOf } from '../hooks/rewrite'

const SHEET_URL = 'http://devbox:8090/tools/out/b45/volcano/sheet.png'
const JOB_URL = 'http://devbox:8788/f/AbCdEfGhIjKlMnOpQrStUv/x.png'
const ABS_URL = 'http://devbox:8788/f/ZyXwVuTsRqPoNmLkJiHgFe/shot.png'

/** What the linker answers for each spelling; anything else has no link. */
const LINKS: Record<string, string> = {
  'tools/out/b45/volcano/sheet.png': SHEET_URL,
  '$CLAUDE_JOB_DIR/tmp/x.png': JOB_URL,
  '/home/fake/projects/game/tools/out/shot.png': ABS_URL,
  'file:///home/fake/projects/game/tools/out/shot.png': ABS_URL,
}

type World = { runs: string[][]; envs: (Record<string, string> | undefined)[]; fail: boolean; tools: unknown[] }

function world(on: On, opts: { fail?: boolean } = {}): World {
  const w: World = { runs: [], envs: [], fail: opts.fail ?? false, tools: [] }
  mock.env(on, { CLAUDE_JOB_DIR: '/home/fake/.claude/jobs/abc' })
  on('session.cwd', () => ({ value: '/home/fake/projects/game' }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('process.run', (_$, e) => {
    w.runs.push([...e.argv])
    w.envs.push(e.init?.env)
    if (w.fail) return { value: { exitCode: 1, stdout: '', stderr: 'boom', isStdoutTruncated: false, isStderrTruncated: false } }
    const inputs = e.argv.slice(e.argv.indexOf('--') + 1)
    const results = inputs.map((input) => (LINKS[input] ? { input, url: LINKS[input] } : { input, reason: 'no such file' }))
    return { value: { exitCode: 0, stdout: JSON.stringify({ results }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', (_$, e) => {
    w.tools.push(e)
    return { result: { ok: true } }
  })
  return w
}

const reply = (text: string, agentId?: string): SessionAppendInput => ({
  message: { type: 'assistant', role: 'assistant', content: [{ type: 'text', text }] },
  door: 'response',
  origin: { kind: 'model', model: 'claude-test' },
  uuid: `u-${Math.abs(hash(text + (agentId ?? '')))}`,
  ...(agentId ? { agentId } : {}),
})
const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7)

async function stored($: Engine, on: On, text: string, agentId?: string): Promise<string> {
  const r = await $.session.append(reply(text, agentId))
  const block = r.message?.content[0]
  return block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''
}

describe('rewrite', () => {
  const links = new Map(Object.entries(LINKS))

  test('the owner\'s cases: a repo path in code, a job tmp file, a bare absolute path, a file:// link', () => {
    const text = [
      'Лист вулкана: `tools/out/b45/volcano/sheet.png`.',
      'Черновик — $CLAUDE_JOB_DIR/tmp/x.png, глянь.',
      'Кадр /home/fake/projects/game/tools/out/shot.png',
      'Или [кадр](file:///home/fake/projects/game/tools/out/shot.png).',
    ].join('\n')
    expect(applyLinks(text, links)).toBe(
      [
        `Лист вулкана: [\`tools/out/b45/volcano/sheet.png\`](${SHEET_URL}).`,
        `Черновик — [$CLAUDE_JOB_DIR/tmp/x.png](${JOB_URL}), глянь.`,
        `Кадр [/home/fake/projects/game/tools/out/shot.png](${ABS_URL})`,
        `Или [кадр](${ABS_URL}).`,
      ].join('\n'),
    )
  })

  test('code fences, web addresses, existing links and other types stay as written; a second pass changes nothing', () => {
    const text = [
      '```bash',
      'open tools/out/b45/volcano/sheet.png',
      '```',
      `Уже ссылка: [\`tools/out/b45/volcano/sheet.png\`](${SHEET_URL}) и ${SHEET_URL}`,
      'Конфиг `tools/out/b45/volcano/sheet.json`, команда `npx tsx tools/shot.ts --out tools/out/b45/volcano/sheet.png`',
    ].join('\n')
    expect(applyLinks(text, links)).toBe(text)
    const once = applyLinks('**tools/out/b45/volcano/sheet.png** и (tools/out/b45/volcano/sheet.png)', links)
    expect(once).toBe(`**[tools/out/b45/volcano/sheet.png](${SHEET_URL})** и ([tools/out/b45/volcano/sheet.png](${SHEET_URL}))`)
    expect(applyLinks(once, links)).toBe(once)
    expect(refsOf(['отчёт в .pdf или .png, файл `.png`'])).toEqual([])
  })

  test('every spelling found is one the rewrite replaces, and only once per text', () => {
    const text = 'a `tools/out/b45/volcano/sheet.png` b tools/out/b45/volcano/sheet.png c ~/x/y.webm d <file:///tmp/a.mp4>'
    expect(refsOf([text])).toEqual(['tools/out/b45/volcano/sheet.png', '~/x/y.webm', 'file:///tmp/a.mp4'])
    for (const ref of findRefs(text)) {
      const out = applyLinks(text, new Map([[ref.path, 'http://h:1/f/t/n']]))
      expect(out).not.toBe(text)
    }
  })

  test('a long reply is scanned in linear time, every line holding a candidate', () => {
    const text = ('слово `код` [a](b) '.repeat(500) + 'tools/out/b45/volcano/sheet.png\n').repeat(50)
    const t0 = Date.now()
    expect(refsOf([text])).toEqual(['tools/out/b45/volcano/sheet.png'])
    expect(applyLinks(text, links).split(SHEET_URL)).toHaveLength(51)
    expect(Date.now() - t0).toBeLessThan(1500) // ≈465 KB: a catastrophic backtrack would take minutes
  })
})

describe('a reply block', () => {
  test('is stored with the links; the linker gets the session folder and the job dir', async ($, on) => {
    const w = world(on)
    const out = await stored($, on, 'Готово: `tools/out/b45/volcano/sheet.png` и $CLAUDE_JOB_DIR/tmp/x.png')
    expect(out).toBe(`Готово: [\`tools/out/b45/volcano/sheet.png\`](${SHEET_URL}) и [$CLAUDE_JOB_DIR/tmp/x.png](${JOB_URL})`)
    expect(w.runs).toHaveLength(1)
    expect(w.runs[0]).toContain('/home/fake/projects/game')
    expect(w.envs[0]).toEqual({ CLAUDE_JOB_DIR: '/home/fake/.claude/jobs/abc' })
  })

  test('with no file in it runs nothing; a subagent\'s block is left alone', async ($, on) => {
    const w = world(on)
    expect(await stored($, on, 'Просто текст без файлов.')).toBe('Просто текст без файлов.')
    expect(await stored($, on, 'agent: tools/out/b45/volcano/sheet.png', 'a1')).toBe('agent: tools/out/b45/volcano/sheet.png')
    expect(w.runs).toHaveLength(0)
  })

  test('a failing linker stores the block as written', async ($, on) => {
    world(on, { fail: true })
    expect(await stored($, on, 'см. tools/out/b45/volcano/sheet.png')).toBe('см. tools/out/b45/volcano/sheet.png')
  })
})

describe('tools', () => {
  test('SendUserFile runs and hands the model the links, a refused file with its reason', async ($, on) => {
    world(on)
    const r = await $.tool.call({ tool: 'SendUserFile', files: ['tools/out/b45/volcano/sheet.png', '/home/fake/secret.txt'], status: 'normal' })
    const context = ('context' in r ? r.context : undefined) ?? []
    expect(context).toHaveLength(1)
    expect(context[0]).toContain(`- tools/out/b45/volcano/sheet.png: ${SHEET_URL}`)
    expect(context[0]).toContain('- /home/fake/secret.txt: no link (no such file)')
    expect(context[0]).toContain('file-links (a mod the owner installed)')
  })

  test('SendUserMessage goes out with the links in its message', async ($, on) => {
    const w = world(on)
    await $.tool.call({ tool: 'SendUserMessage', message: 'Лист: `tools/out/b45/volcano/sheet.png`' })
    expect(w.tools).toHaveLength(1)
    expect((w.tools[0] as { message: string }).message).toBe(`Лист: [\`tools/out/b45/volcano/sheet.png\`](${SHEET_URL})`)
  })

  test('/file-link prints each link or why there is none', async ($, on) => {
    world(on)
    await $.session.start({ cwd: '/home/fake/projects/game', surface: 'terminal', isInteractive: true })
    const r = await $.command.run({ command: 'file-link', args: 'tools/out/b45/volcano/sheet.png nope.png', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } } as never)
    expect((r as { text: string }).text).toBe(`tools/out/b45/volcano/sheet.png → ${SHEET_URL}\nnope.png: no link — no such file`)
  })
})
