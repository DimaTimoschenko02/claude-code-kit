import { describe, expect, test } from 'claude-code/testing'

import { briefSource, codexFix, hasRoleLine, resolveBriefPath, codexReason, launcherReason, launchesCodexExec, newestOf, parseCatalog } from '../hooks/codex'
import { countByCheck, decideAgent, GENERAL_RULES, parseAgent, parseRoutes, promptSection, shortLine, type AgentDef, type Decision, type Routes } from '../hooks/routes'

const KARTS = JSON.stringify({
  routes: [
    {
      work: 'Код по численной спеке',
      default: 'Sol: `bash .claude/bin/sol-coder.sh <спека> <имя> <out-dir> [часть]`',
      fallback: 'красный вердикт → `karts-coder` + `escalate: <почему>`',
      agent: 'karts-coder',
      sol: true,
      marker: '[sonnet-coder]',
    },
    { work: 'Ревью диффа', default: '`karts-reviewer`' },
  ],
  notes: ['Ревью — не больше двух раундов на шаг'],
})

const routesOf = (text: string): Routes => {
  const r = parseRoutes(text)
  if ('error' in r) throw new Error(r.error)
  return r
}
const always = () => true

// ---- routes file and prompt section ----

test('the section always carries the three general rules; with a file, the table and notes follow', () => {
  const bare = promptSection(null)
  expect(bare).toContain('Модель Claude-агента — из его frontmatter')
  expect(bare).toContain("`general-purpose`, `Explore`, `Plan`, `claude`")
  expect(bare).toContain('Codex — всегда `-s danger-full-access`')
  expect(bare).not.toContain('| Работа |')

  const full = promptSection(routesOf(KARTS))
  expect(full.startsWith(bare)).toBe(true)
  expect(full).toContain('| Работа | По умолчанию | Не вышло |')
  expect(full).toContain('| Код по численной спеке | Sol: `bash .claude/bin/sol-coder.sh <спека> <имя> <out-dir> [часть]` | красный вердикт → `karts-coder` + `escalate: <почему>` |')
  expect(full).toContain('| Ревью диффа | `karts-reviewer` | — |')
  expect(full).toContain('\n- Ревью — не больше двух раундов на шаг')
})

test('a cell is one line, its pipes escaped, and bounded', () => {
  const s = promptSection(routesOf(JSON.stringify({ routes: [{ work: 'a | b\nc', default: 'x'.repeat(500) }] })))
  const row = s.split('\n').find(l => l.startsWith('| a'))!
  expect(row).toContain('| a \\| b c |')
  expect(row.length).toBeLessThan(400)
})

test('an invalid file is refused whole with the reason', () => {
  const bad = [
    'nope',
    '[]',
    '{"routes":{}}',
    '{"routes":[{"work":"x"}]}',
    '{"routes":[{"work":"x","default":"y","sol":true}]}',
    '{"routes":[{"work":"x","default":"y","sol":"yes","agent":"a"}]}',
    '{"routes":[{"work":"x","default":"y","marker":3}]}',
    '{"routes":[],"notes":"one"}',
  ]
  for (const text of bad) expect('error' in parseRoutes(text)).toBe(true)
  expect(parseRoutes('\uFEFF{"notes":["a"]}')).toEqual({ routes: [], notes: ['a'] })
})

// ---- agent files ----

test('frontmatter only, not body; quoted, block and CRLF scalars', () => {
  expect(parseAgent('---\nname: a\n---\nmodel: opus\n', 'a')?.model).toBe(null)
  expect(parseAgent('---\r\nmodel: "sonnet"\r\n---\r\n', 'x')).toEqual({ name: 'x', description: '', model: 'sonnet' })
  expect(parseAgent('---\nname: r\ndescription: >\n  Reviews the diff.\n  Second.\nmodel: claude-opus-5-5\n---', 'f')).toEqual({
    name: 'r',
    description: 'Reviews the diff. Second.',
    model: 'opus',
  })
  expect(parseAgent('no frontmatter', 'x')).toBe(null)
})

test('an agent line is its first sentence, cut at a word to 120 chars', () => {
  expect(shortLine('Checks a spec. Then more.')).toBe('Checks a spec.')
  const long = shortLine(`${'word '.repeat(60)}end.`)
  expect(long.length).toBeLessThanOrEqual(120)
  expect(long.endsWith('…')).toBe(true)
})

// ---- the Agent checks as pure decisions ----

const AGENTS: AgentDef[] = [
  { name: 'karts-coder', description: 'Writes code from a numeric spec.', model: 'sonnet' },
  { name: 'checker', description: 'Checks a spec.', model: 'sonnet' },
  { name: 'free', description: 'Inherits.', model: null },
]

test('every text that names escalate: for Opus names model: "opus" with it, and that pair is what the check lets through', () => {
  const pair = (text: string) => {
    expect(text).toContain('`model: "opus"` в вызове')
    expect(text).toContain('`escalate: <почему>` в description')
  }
  for (const rule of GENERAL_RULES.filter(l => l.includes('escalate'))) pair(rule)
  const call = (over: object) => decideAgent({ subagent_type: 'general-purpose', description: 'review the diff', ...over }, null, AGENTS, () => true)
  const text = (d: Decision) => (d.kind === 'deny' ? d.reason : d.kind === 'hint' ? d.text : '')
  // Opus without escalate:, no model at all, and the hint of a call that ran on Sonnet.
  for (const d of [call({ model: 'opus' }), call({}), call({ model: 'sonnet' })]) pair(text(d))
  const typed = AGENTS.find(a => a.model === 'sonnet')!
  const raise = text(call({ subagent_type: typed.name, model: 'opus' }))
  expect(raise).toContain('оставь `model: "opus"` в вызове и добавь `escalate: <почему>` в description')
  // The check itself did not move: escalate: alone is refused and named the missing half, the pair runs.
  const alone = call({ description: 'escalate: review' })
  expect(alone.kind).toBe('deny')
  expect(text(alone)).toContain('с `model: "opus"`')
  expect(call({ description: 'escalate: review', model: 'opus' }).kind).toBe('pass')
})

test('escalate: is a word in the description, any case; it passes every check', () => {
  const r = routesOf(KARTS)
  expect(decideAgent({ subagent_type: 'karts-coder', description: 'ESCALATE: Sol red twice', model: 'opus' }, r, AGENTS, always).kind).toBe('pass')
  expect(decideAgent({ subagent_type: 'general-purpose', description: 'escalate: needs Opus', model: 'opus' }, r, AGENTS, always).kind).toBe('pass')
  expect(decideAgent({ subagent_type: 'karts-coder', description: 'deescalate: no' }, r, AGENTS, always).kind).toBe('deny')
})

test('a model check reads the frontmatter rank: only a raise is denied', () => {
  const d = (subagent_type: string, model?: string) => decideAgent({ subagent_type, description: 'd', ...(model ? { model } : {}) }, null, AGENTS, always).kind
  expect(d('checker', 'opus')).toBe('deny')
  expect(d('checker', 'fable')).toBe('deny')
  expect(d('checker', 'sonnet')).toBe('pass')
  expect(d('checker', 'haiku')).toBe('pass')
  expect(d('checker')).toBe('pass')
  expect(d('free', 'opus')).toBe('pass')
  expect(d('unknown-agent', 'opus')).toBe('pass')
  expect(d('feature-dev:code-reviewer', 'opus')).toBe('pass')
})

test('no agent inherits the parent model: built-ins and frontmatter-less agents without model are denied, escalate: too', () => {
  const d = (subagent_type: string | undefined, description = 'd', model?: string) =>
    decideAgent({ ...(subagent_type === undefined ? {} : { subagent_type }), description, ...(model ? { model } : {}) }, null, AGENTS, () => false)
  for (const type of ['Plan', 'Explore', 'general-purpose', 'claude', 'claude-code-guide', 'web-fetch', undefined]) {
    const r = d(type)
    expect(r.kind).toBe('deny')
    if (r.kind === 'deny') {
      expect(r.check).toBe('model-inherit')
      expect(r.reason).toContain('model: "sonnet"')
    }
  }
  const free = d('free')
  expect(free.kind === 'deny' && free.check === 'model-inherit' && free.reason.includes('допиши `model:`')).toBe(true)
  const escalated = d('Plan', 'escalate: deep design')
  expect(escalated.kind === 'deny' && escalated.reason.includes('model: "opus"')).toBe(true)
  expect(d('free', 'escalate: hard').kind).toBe('deny')
  expect(d('Plan', 'p', 'sonnet').kind).toBe('pass')
  expect(d('free', 'p', 'haiku').kind).toBe('pass')
  expect(d('Plan', 'escalate: deep design', 'opus').kind).toBe('pass')
  expect(d('fork').kind).toBe('pass')
  expect(d('statusline-setup').kind).toBe('pass')
  expect(d('checker').kind).toBe('pass')
  expect(d('unknown-agent').kind).toBe('pass')
  expect(d('feature-dev:code-reviewer').kind).toBe('pass')
})

test('a catch-all call that passes the model checks is a hint, never a deny; claim gates it', () => {
  const asked: string[] = []
  const once = (k: string) => (asked.push(k), asked.length === 1)
  for (const type of ['general-purpose', 'claude', undefined]) {
    const call = { ...(type === undefined ? {} : { subagent_type: type }), description: 'sweep', model: 'sonnet' }
    expect(['hint', 'pass']).toContain(decideAgent(call, null, AGENTS, once).kind)
  }
  expect(asked).toEqual(['catch-all', 'catch-all', 'catch-all'])
  const first = decideAgent({ subagent_type: 'general-purpose', description: 'x', model: 'haiku' }, null, AGENTS, always)
  expect(first.kind === 'hint' && first.check === 'catch-all' && first.text.includes('- checker — Checks a spec.')).toBe(true)
  expect(decideAgent({ subagent_type: 'general-purpose', description: 'x', model: 'sonnet' }, null, [], always).kind).toBe('pass')
  expect(decideAgent({ subagent_type: 'general-purpose', description: 'x', model: 'opus' }, null, AGENTS, always).kind).toBe('deny')
})

test('the prompt section says a catch-all is the last resort, without a project table too', () => {
  expect(promptSection(null)).toContain('`general-purpose` и `claude` — последний вариант')
})

test('a typed agent named like a built-in follows its own frontmatter', () => {
  const own: AgentDef[] = [{ name: 'Plan', description: 'Project planner.', model: 'opus' }]
  expect(decideAgent({ subagent_type: 'Plan', description: 'p' }, null, own, () => false).kind).toBe('pass')
})

test('the journal count keeps the window and skips torn lines', () => {
  const t = (iso: string, check: string) => JSON.stringify({ ts: iso, check, action: 'deny' })
  const text = [t('2026-11-06T10:00:00Z', 'catch-all'), t('2026-11-06T11:00:00Z', 'catch-all'), t('2026-10-01T00:00:00Z', 'sol-route'), '{"ts":"2026-11', ''].join('\n')
  expect([...countByCheck(text, Date.parse('2026-10-31T00:00:00Z'))]).toEqual([['catch-all (deny)', 2]])
})

// ---- codex sandbox ----

const fix = (c: string) => codexFix(c)

test('codex exec launches without full access are caught and fixed', () => {
  const cases: [string, string][] = [
    ['codex exec -s workspace-write "fix it"', 'codex exec -s danger-full-access "fix it"'],
    ['codex exec --sandbox read-only -m gpt-5 "p"', 'codex exec -s danger-full-access -m gpt-5 "p"'],
    ['codex exec --sandbox=read-only "p"', 'codex exec -s danger-full-access "p"'],
    ['codex exec --full-auto "p"', 'codex exec -s danger-full-access "p"'],
    ['codex exec "p"', 'codex exec -s danger-full-access "p"'],
    ['codex exec -c sandbox_mode=workspace-write "p"', 'codex exec -s danger-full-access "p"'],
    [`codex exec -c 'sandbox_mode="read-only"' "p"`, 'codex exec -s danger-full-access "p"'],
    ['codex exec resume --last "go on"', 'codex exec -s danger-full-access resume --last "go on"'],
    ['cd /home/fake/game && codex exec -s workspace-write "p" 2>&1 | tail -5', 'cd /home/fake/game && codex exec -s danger-full-access "p" 2>&1 | tail -5'],
    ['(codex exec "p")', '(codex exec -s danger-full-access "p")'],
    ['ls; OPENAI_X=1 nohup codex exec "p" &', 'ls; OPENAI_X=1 nohup codex exec -s danger-full-access "p" &'],
    ['git status || codex -m o3 exec "p"', 'git status || codex -m o3 exec -s danger-full-access "p"'],
    ['C:/tools/codex.cmd exec "p"', 'C:/tools/codex.cmd exec -s danger-full-access "p"'],
    ['codex exec - <<EOF\nuse -s read-only here\nEOF', 'codex exec -s danger-full-access - <<EOF\nuse -s read-only here\nEOF'],
  ]
  for (const [command, fixed] of cases) expect([command, fix(command)?.fixed]).toEqual([command, fixed])
  expect(fix('codex exec --full-auto -s workspace-write "p"')?.problems[0]).toContain('--full-auto')
})

test('full access, non-launches and text about codex pass', () => {
  const ok = [
    'codex exec -s danger-full-access "p"',
    'codex exec --sandbox danger-full-access "p"',
    'codex exec -c sandbox_mode="danger-full-access" "p"',
    'codex exec --dangerously-bypass-approvals-and-sandbox "p"',
    'codex login',
    'codex --version',
    'grep -rn "codex exec -s workspace-write" .claude',
    'echo "codex exec --full-auto" > run.sh',
    "cat > run.sh <<'EOF'\ncodex exec -s workspace-write \"p\"\nEOF",
    'bash .claude/bin/sol-coder.sh docs/specs/07-spec.md coder out/07',
    'git commit -m "codex exec now runs; with -s read-only"',
    '# codex exec "p"\nls',
    'cat <<<"codex exec -s read-only"',
    'rg codex | head',
  ]
  for (const command of ok) expect([command, fix(command)]).toEqual([command, null])
})

test('codex exec that only prints help is not a launch, wherever it stands', () => {
  const prints = [
    'codex exec --help',
    'codex exec -h',
    'codex exec resume --help 2>&1 | head -30',
    'cd /tmp && (codex exec resume --help 2>&1 | head -40); codex --version 2>&1',
    'codex exec help',
    'codex exec --version',
    'codex exec -m gpt-6.1-sol --help',
    "bash -c 'codex exec --help | head'",
    'x="$(codex exec --help)"',
  ]
  for (const c of prints) expect([c, fix(c), launchesCodexExec(c), mfix(c)]).toEqual([c, null, false, null])
  // The same words as a value, a file name or the prompt's own text leave a real launch.
  for (const c of ['codex exec "explain what --help prints"', 'codex exec -- --help', 'codex exec "p" > --help', 'codex exec -o --help "p"', 'codex exec --help; codex exec "p"']) {
    expect([c, launchesCodexExec(c), fix(c) === null]).toEqual([c, true, false])
  }
})

test('codex exec inside a quoted string is text, also in a substitution inside double quotes', () => {
  const text = [
    "grep -rnE 'exec resume|codex exec' bin",
    'grep -rn "foo; codex exec -s read-only" bin | head',
    'n="$(grep -cE "resume|codex exec" run.sh)"',
    'echo "found: $(grep -E "a && codex exec b" f | wc -l)"',
    'n="`grep -c \'x; codex exec\' f`"',
    `bash -c 'grep -E "a|codex exec" f'`,
    `bash -c "grep -E 'a|codex exec' f"`,
    `git commit -m "$(cat <<'EOF'\nDon't refuse (x\ncodex exec "p"\nEOF\n)"`,
    'bash run.sh "codex exec p"',
    'node -e "run(\'codex exec p\')"',
    'echo "\\`codex exec\\` needs a flag; \\$(codex exec p)"',
  ]
  for (const c of text) expect([c, fix(c), launchesCodexExec(c)]).toEqual([c, null, false])
})

test('a real launch is caught and fixed in place in a subshell, a substitution and bash -c', () => {
  const S = '-s danger-full-access'
  const cases: [string, string][] = [
    ['true && codex exec "p"', `true && codex exec ${S} "p"`],
    ['true; codex exec "p"', `true; codex exec ${S} "p"`],
    ['grep "codex exec" f && codex exec "p"', `grep "codex exec" f && codex exec ${S} "p"`],
    ['(cd wt && codex exec "p")', `(cd wt && codex exec ${S} "p")`],
    ['out=$(codex exec "p")', `out=$(codex exec ${S} "p")`],
    ['out="$(codex exec "fix the drift")"; echo "$out"', `out="$(codex exec ${S} "fix the drift")"; echo "$out"`],
    ['echo "a `codex exec p` b"', `echo "a \`codex exec ${S} p\` b"`],
    [`bash -c 'codex exec "p"'`, `bash -c 'codex exec ${S} "p"'`],
    ['bash -c "codex exec \\"p q\\""', `bash -c "codex exec ${S} \\"p q\\""`],
    [`cd wt && nohup bash -lc 'cd x && codex exec --full-auto "p"' > log 2>&1 &`, `cd wt && nohup bash -lc 'cd x && codex exec ${S} "p"' > log 2>&1 &`],
    [`sh -eu -o pipefail -c 'codex exec -s read-only p'`, `sh -eu -o pipefail -c 'codex exec ${S} p'`],
    // The mode is spliced in from outside the single quotes: the quotes stay paired.
    [`bash -c 'codex exec -s '"read-only"' p'`, `bash -c 'codex exec ${S}'""' p'`],
    [`bash -c "codex exec -c \\"sandbox_mode=read-only\\" p"`, `bash -c "codex exec ${S} p"`],
    [`bash -c "bash -c 'codex exec p'"`, `bash -c "bash -c 'codex exec ${S} p'"`],
    ['bash -c "x=$(codex exec p)"', `bash -c "x=$(codex exec ${S} p)"`],
  ]
  for (const [command, fixed] of cases) {
    expect([command, fix(command)?.fixed]).toEqual([command, fixed])
    expect([command, fix(fixed), launchesCodexExec(command)]).toEqual([command, null, true])
  }
  expect(mfix(`bash -c 'codex exec ${S} -m "gpt-6.1-sol" p'`)?.fixed).toBe(`bash -c 'codex exec ${S} -m gpt-6.2-sol p'`)
})

test('every fixed command passes the check itself', () => {
  const launches = ['codex exec "p"', 'codex exec --full-auto -s read-only "p"', 'a && codex e "p" && codex exec --sandbox=read-only "q"']
  for (const c of launches) {
    const f = fix(c)
    expect(f).not.toBe(null)
    expect(fix(f!.fixed)).toBe(null)
  }
})

test('the deny gives the rule, the problem and the fixed command; a huge command is cut', () => {
  const r = codexReason({ problems: ['без флага sandbox'], models: [], fixed: 'codex exec -s danger-full-access "p"' })
  expect(r).toContain('всегда с полным доступом')
  expect(r).not.toContain('новейшей модели')
  expect(r).toContain('без флага sandbox')
  expect(r).toContain('```bash\ncodex exec -s danger-full-access "p"\n```')
  expect(codexReason({ problems: ['x'], models: [], fixed: 'y'.repeat(9000) }).length).toBeLessThan(4500)
})

// ---- codex model: the newest of its family in the Codex catalog ----

// The catalog as Codex keeps it: hidden slugs, a preview and an unparseable name never count.
const CATALOG_JSON = JSON.stringify({
  fetched_at: '2026-11-20T08:00:00Z',
  models: [
    { slug: 'gpt-6.2-sol', visibility: 'list' },
    { slug: 'gpt-6.2-astra', visibility: 'list' },
    { slug: 'gpt-6.1-terra', visibility: 'list' },
    { slug: 'gpt-reserve', visibility: 'hide' },
    { slug: 'gpt-6.1-sol', visibility: 'list' },
    { slug: 'gpt-6-astra', visibility: 'list' },
    { slug: 'gpt-6-luna', visibility: 'list' },
    { slug: 'gpt-5.6-luna', visibility: 'list' },
    { slug: 'gpt-7-sol-preview', visibility: 'list' },
    { slug: 'gpt-9-sol', visibility: 'hide' },
    { slug: 'codex-auto-review', visibility: 'hide' },
  ],
})
const CAT = parseCatalog(CATALOG_JSON)!
const FULL = '-s danger-full-access'
const mfix = (c: string) => codexFix(c, CAT)

test('the catalog: visible slugs only; the newest of a family is numeric, previews and hidden ones never win', () => {
  expect(CAT).not.toContain('gpt-reserve')
  expect(CAT).not.toContain('gpt-9-sol')
  expect(newestOf(CAT, 'sol')).toBe('gpt-6.2-sol')
  expect(newestOf(CAT, 'astra')).toBe('gpt-6.2-astra')
  expect(newestOf(CAT, 'luna')).toBe('gpt-6-luna')
  expect(newestOf(CAT, 'nova')).toBe(null)
  expect(newestOf(['gpt-6.2-sol', 'gpt-6.10-sol', 'gpt-6-sol'], 'sol')).toBe('gpt-6.10-sol')
  for (const bad of ['', 'nope', '{"models":{}}', '[]']) expect([bad, parseCatalog(bad)]).toEqual([bad, null])
  expect(parseCatalog('﻿{"models":[{"slug":"gpt-6-sol","visibility":"list"},null,{"visibility":"list"}]}')).toEqual(['gpt-6-sol'])
})

test('no model: the newest sol is added after exec', () => {
  const f = mfix(`codex exec ${FULL} "fix the drift"`)!
  expect(f.fixed).toBe(`codex exec -m gpt-6.2-sol ${FULL} "fix the drift"`)
  expect(f.problems).toEqual([])
  expect(f.models[0]).toContain('модель не задана')
  expect(f.models[0]).toContain('`-m gpt-6.2-sol`')
})

test('an old pinned model goes to the newest of the SAME family, whatever flag spelling names it', () => {
  const cases: [string, string][] = [
    [`codex exec ${FULL} -m gpt-6.1-sol "p"`, `codex exec ${FULL} -m gpt-6.2-sol "p"`],
    [`codex exec ${FULL} -m gpt-6-astra "p"`, `codex exec ${FULL} -m gpt-6.2-astra "p"`],
    [`codex exec ${FULL} --model gpt-5.6-luna "p"`, `codex exec ${FULL} --model gpt-6-luna "p"`],
    [`codex exec ${FULL} --model=gpt-6-astra "p"`, `codex exec ${FULL} --model=gpt-6.2-astra "p"`],
    [`codex exec ${FULL} -m=gpt-6.1-sol "p"`, `codex exec ${FULL} -m=gpt-6.2-sol "p"`],
    [`codex exec ${FULL} -mgpt-6.1-sol "p"`, `codex exec ${FULL} -mgpt-6.2-sol "p"`],
    [`codex exec ${FULL} -m "gpt-6.1-sol" "p"`, `codex exec ${FULL} -m gpt-6.2-sol "p"`],
    [`codex -m gpt-6.1-sol exec ${FULL} "p"`, `codex -m gpt-6.2-sol exec ${FULL} "p"`],
    [`codex exec ${FULL} "p" -m gpt-6-sol`, `codex exec ${FULL} "p" -m gpt-6.2-sol`],
  ]
  for (const [command, fixed] of cases) expect([command, mfix(command)?.fixed]).toEqual([command, fixed])
  expect(mfix(`codex exec ${FULL} -m gpt-6-astra "p"`)!.models[0]).toBe('`gpt-6-astra` устарела → `gpt-6.2-astra`, новейшая astra в каталоге Codex')
})

test('left alone: the current model, a newer one, an unknown slug or family, a model chosen by profile, -c model= or a local provider', () => {
  const ok = [
    `codex exec ${FULL} -m gpt-6.2-sol "p"`,
    `codex exec ${FULL} -m gpt-6.2-astra "p"`,
    `codex exec ${FULL} -m gpt-6.1-terra "p"`,
    `codex exec ${FULL} -m gpt-6.3-sol "p"`,
    `codex exec ${FULL} -m gpt-7-sol-preview "p"`,
    `codex exec ${FULL} -m gpt-5 "p"`,
    `codex exec ${FULL} -m o3 "p"`,
    `codex exec ${FULL} -m gpt-6-nova "p"`,
    `codex exec ${FULL} -m "$MODEL" "p"`,
    `codex exec ${FULL} -p fast "p"`,
    `codex exec ${FULL} --profile=fast "p"`,
    `codex -p fast exec ${FULL} "p"`,
    `codex exec ${FULL} -c model=gpt-6.1-sol "p"`,
    `codex exec ${FULL} -c 'model="gpt-6-astra"' "p"`,
    `codex exec ${FULL} --config=model=gpt-6-sol "p"`,
    `codex exec ${FULL} --oss "p"`,
    `codex exec ${FULL} --local-provider ollama "p"`,
  ]
  for (const command of ok) expect([command, mfix(command)]).toEqual([command, null])
  // After `--` a `-m` is prompt text, and `-c model_reasoning_effort=` is not the model: the model is still missing.
  expect(mfix(`codex exec ${FULL} -- -m gpt-6-sol`)?.fixed).toBe(`codex exec -m gpt-6.2-sol ${FULL} -- -m gpt-6-sol`)
  expect(mfix(`codex exec ${FULL} -c model_reasoning_effort=high "p"`)?.fixed).toBe(`codex exec -m gpt-6.2-sol ${FULL} -c model_reasoning_effort=high "p"`)
})

test('no catalog, or one without the family: the model is not checked, only the sandbox', () => {
  expect(codexFix(`codex exec ${FULL} -m gpt-6.1-sol "p"`, null)).toBe(null)
  expect(codexFix(`codex exec ${FULL} "p"`, null)).toBe(null)
  expect(codexFix('codex exec -m gpt-6.1-sol "p"', null)).toEqual({
    problems: ['без флага sandbox'],
    models: [],
    fixed: `codex exec ${FULL} -m gpt-6.1-sol "p"`,
  })
  expect(codexFix(`codex exec ${FULL} "p"`, ['gpt-6.2-astra'])).toBe(null)
  expect(codexFix(`codex exec ${FULL} "p"`, [])).toBe(null)
})

test('sandbox and model wrong together: one fixed command carries both fixes', () => {
  const cases: [string, string][] = [
    ['codex exec "p"', `codex exec ${FULL} -m gpt-6.2-sol "p"`],
    ['codex exec --full-auto -m gpt-6.1-sol "p"', `codex exec ${FULL} -m gpt-6.2-sol "p"`],
    ['codex exec -s workspace-write -m gpt-6-astra "p"', `codex exec ${FULL} -m gpt-6.2-astra "p"`],
    [
      'cd /home/fake/game && codex exec -s read-only "a" && codex e -m gpt-6-sol "b" | tail -3',
      `cd /home/fake/game && codex exec ${FULL} -m gpt-6.2-sol "a" && codex e ${FULL} -m gpt-6.2-sol "b" | tail -3`,
    ],
  ]
  for (const [command, fixed] of cases) expect([command, mfix(command)?.fixed]).toEqual([command, fixed])
  const f = mfix('codex exec "p"')!
  expect(f.problems).toEqual(['без флага sandbox'])
  expect(f.models.length).toBe(1)
  const r = codexReason(f)
  expect(r).toContain(`всегда с полным доступом \`${FULL}\` и на новейшей модели своего семейства из каталога Codex`)
  expect(r).toContain('без флага sandbox; модель не задана')
  expect(r).toContain(`\`\`\`bash\ncodex exec ${FULL} -m gpt-6.2-sol "p"\n\`\`\``)
  expect(codexReason({ problems: [], models: ['m'], fixed: 'x' })).not.toContain('полным доступом')
})

test('codex exec resume: the model goes in after exec like the sandbox; an old one is replaced', () => {
  expect(mfix('codex exec resume --last "go on"')?.fixed).toBe(`codex exec ${FULL} -m gpt-6.2-sol resume --last "go on"`)
  expect(mfix(`codex exec ${FULL} resume --last -m gpt-6.1-sol "go on"`)?.fixed).toBe(`codex exec ${FULL} resume --last -m gpt-6.2-sol "go on"`)
  expect(mfix(`codex exec ${FULL} -m gpt-6.2-sol resume --last "go on"`)).toBe(null)
})

test('every model-fixed command passes the check itself, and text about codex stays untouched', () => {
  for (const c of ['codex exec "p"', 'codex exec -m gpt-6-astra --full-auto "p"', 'a && codex e "p" && codex -m gpt-6.1-sol exec -s read-only "q"', 'codex exec resume --last']) {
    const f = mfix(c)
    expect(f).not.toBe(null)
    expect([c, mfix(f!.fixed)]).toEqual([c, null])
  }
  for (const c of ['grep -rn "codex exec -m gpt-6.1-sol" .claude', "cat > run.sh <<'EOF'\ncodex exec -m gpt-6-sol \"p\"\nEOF", 'codex --version', 'codex -m gpt-6.1-sol']) {
    expect([c, mfix(c)]).toEqual([c, null])
  }
})

// ---- the project's own Codex launcher ----

test('codexLauncher is optional text, kept trimmed only when present', () => {
  expect(parseRoutes('{"routes":[],"codexLauncher":"  bin/codex-run --cd <wt>  "}')).toEqual({ routes: [], notes: [], codexLauncher: 'bin/codex-run --cd <wt>' })
  expect('error' in parseRoutes('{"routes":[],"codexLauncher":3}')).toBe(true)
  expect(parseRoutes('{"routes":[]}')).toEqual({ routes: [], notes: [] })
})

test('a raw codex exec is a launch; text about it and the launcher itself are not', () => {
  for (const c of ['codex exec -s danger-full-access - < prompt.md', 'cd wt && codex e "p"', 'C:/tools/codex.cmd exec "p"']) {
    expect([c, launchesCodexExec(c)]).toEqual([c, true])
  }
  for (const c of ['bin/codex-run --cd wt --prompt p.md --out x', 'grep "codex exec" .claude', 'codex --version', "cat > p.md <<'EOF'\ncodex exec x\nEOF"]) {
    expect([c, launchesCodexExec(c)]).toEqual([c, false])
  }
  expect(launcherReason('bin/codex-run --cd <wt>')).toContain('```bash\nbin/codex-run --cd <wt>\n```')
})

test('keepModelAtLimit is an optional boolean on a route, kept only when present', () => {
  const one = (extra: Record<string, unknown>) =>
    parseRoutes(JSON.stringify({ routes: [{ work: 'w', default: 'd', agent: 'a', sol: true, ...extra }] }))
  expect(one({ keepModelAtLimit: true })).toEqual({ routes: [{ work: 'w', default: 'd', agent: 'a', sol: true, keepModelAtLimit: true }], notes: [] })
  expect('error' in one({ keepModelAtLimit: 'yes' })).toBe(true)
  expect(one({})).toEqual({ routes: [{ work: 'w', default: 'd', agent: 'a', sol: true }], notes: [] })
})

test('opusAtLimit is an optional top-level boolean, kept only when present', () => {
  expect(parseRoutes('{"routes":[],"opusAtLimit":true}')).toEqual({ routes: [], notes: [], opusAtLimit: true })
  expect(parseRoutes('{"routes":[],"opusAtLimit":false}')).toEqual({ routes: [], notes: [], opusAtLimit: false })
  expect(parseRoutes('{"routes":[],"opusAtLimit":"yes"}')).toEqual({ error: '`opusAtLimit` is not a boolean' })
  expect(parseRoutes('{"routes":[],"opusAtLimit":null}')).toEqual({ error: '`opusAtLimit` is not a boolean' })
})

// ---- codex exec: the brief's role line ----

describe('briefSource: where a codex exec brief is, and whether the command shows it without a role', () => {
  const BRIEF = 'Implement docs/specs/07.md section 3 and run the gate.'
  test('an inline brief or a heredoc without a role line', () => {
    expect(briefSource(`codex exec -s danger-full-access "${BRIEF}"`)).toEqual({ kind: 'inline', lacks: true })
    expect(briefSource(`cd /home/fake/p && codex exec -s danger-full-access -m gpt-6.2-sol - <<'EOF'\n${BRIEF}\nEOF`)).toEqual({ kind: 'inline', lacks: true })
  })
  test('a role line at the brief\'s head, inline or in a heredoc: nothing to judge', () => {
    expect(briefSource(`codex exec -s danger-full-access "role: pricehub-coder\n${BRIEF}"`)).toBeNull()
    expect(briefSource(`codex exec -s danger-full-access - <<'EOF'\nrole: sol-coder\n${BRIEF}\nEOF`)).toBeNull()
  })
  test('a brief in a file: its path as written', () => {
    expect(briefSource('codex exec -s danger-full-access - < /home/fake/brief.md')).toMatchObject({ kind: 'file', path: '/home/fake/brief.md' })
    expect(briefSource('J=/home/fake/j && timeout 600 codex exec -s danger-full-access -o "$J/out.md" < "$J/brief one.md"')).toMatchObject({ kind: 'file', path: '$J/brief one.md' })
    expect(briefSource('codex exec -s danger-full-access "$(cat ~/briefs/b.md)"')).toMatchObject({ kind: 'file', path: '~/briefs/b.md' })
  })
  test('what the command does not show is not judged', () => {
    expect(briefSource('cat /home/fake/brief.md | codex exec -s danger-full-access -')).toBeNull()
    expect(briefSource('codex exec -s danger-full-access "$BRIEF"')).toBeNull()
    expect(briefSource('codex exec resume --last "go on with the same task please"')).toBeNull()
    expect(briefSource('codex exec -s danger-full-access "p"')).toBeNull()
    expect(briefSource(`grep -n 'codex exec' notes.md`)).toBeNull()
    expect(briefSource(`cat > job.sh <<'EOF'\ncodex exec "${BRIEF}"\nEOF`)).toBeNull()
  })
  test('hasRoleLine reads the brief as the nightly reader does', () => {
    expect(hasRoleLine('role: karts-coder\nDo it.')).toBe(true)
    expect(hasRoleLine('Do it.\nrole: Karts Coder')).toBe(false)
    expect(hasRoleLine('Do it with the role: karts-coder')).toBe(false)
  })
})

describe('resolveBriefPath: only a path every part of which is known', () => {
  const env = new Map([['CLAUDE_JOB_DIR', '/home/fake/.claude/jobs/ab12']])
  const at = (cmd: string) => cmd.indexOf('codex')
  test('~, an assignment before the launch, the environment, a cd, the session folder', () => {
    let cmd = 'J=/home/fake/j && codex exec - < "$J/b.md"'
    expect(resolveBriefPath('$J/b.md', cmd, at(cmd), env, '/home/fake', '/home/fake/p')).toBe('/home/fake/j/b.md')
    cmd = 'codex exec - < $CLAUDE_JOB_DIR/tmp/b.md'
    expect(resolveBriefPath('$CLAUDE_JOB_DIR/tmp/b.md', cmd, at(cmd), env, '/home/fake', '/home/fake/p')).toBe('/home/fake/.claude/jobs/ab12/tmp/b.md')
    cmd = 'cd ~/proj/x && codex exec - < briefs/b.md'
    expect(resolveBriefPath('briefs/b.md', cmd, at(cmd), env, '/home/fake', '/home/fake/p')).toBe('/home/fake/proj/x/briefs/b.md')
    cmd = 'codex exec - < "01 projects/b.md"'
    expect(resolveBriefPath('01 projects/b.md', cmd, at(cmd), env, '/home/fake', '/home/fake/mind')).toBe('/home/fake/mind/01 projects/b.md')
  })
  test('an unknown variable, a file the same command writes, /dev/null: null', () => {
    let cmd = 'codex exec - < "$NOPE/b.md"'
    expect(resolveBriefPath('$NOPE/b.md', cmd, at(cmd), env, '/home/fake', '/home/fake/p')).toBeNull()
    cmd = "cat > /home/fake/b.md <<'EOF'\nx\nEOF\ncodex exec - < /home/fake/b.md"
    expect(resolveBriefPath('/home/fake/b.md', cmd, at(cmd), env, '/home/fake', '/home/fake/p')).toBeNull()
    expect(resolveBriefPath('/dev/null', 'codex exec "x" < /dev/null', 0, env, '/home/fake', '/home/fake/p')).toBeNull()
  })
})

test('escalate: opens the prompt as well as the description; bare or quoted further down it raises nothing', () => {
  const run = (c: { description?: string; prompt?: string }) =>
    decideAgent({ subagent_type: 'karts-coder', model: 'opus', ...c }, routesOf(KARTS), AGENTS, always).kind
  expect(run({ description: 'escalate: needs a verdict' })).toBe('pass')
  expect(run({ description: 'logs', prompt: 'escalate: needs a verdict\nfacts' })).toBe('pass')
  expect(run({ prompt: '\n  \n  Escalate: needs a verdict\r\nfacts' })).toBe('pass')
  expect(run({ description: 'logs', prompt: 'facts' })).toBe('deny')
  expect(run({ description: 'escalate:' })).toBe('deny')
  expect(run({ description: 'escalate:   ', prompt: 'escalate:\nbecause' })).toBe('deny')
  expect(run({ prompt: 'facts\nescalate: quoted from the rules' })).toBe('deny')
  expect(run({ prompt: 'the rule says escalate: <why>' })).toBe('deny')
  expect(run({ prompt: '> escalate: quoted' })).toBe('deny')
})
