import type { EngineInterface as Engine, Register } from 'claude-code'

import { briefSource, codexFix, hasRoleLine, resolveBriefPath, codexReason, launcherReason, launchesCodexExec, launchesCodexWork, parseCatalog, ROLE_NOTE } from './codex'
import { agentsJsonModel, claudeLaunches, fableReason, isFable, settingsFable, type Launch } from './fable'
import { codexState, DAYS_MAX, FILES_MAX, limitDecision, limitTrigger, parseTail, TAIL_BYTES, TAIL_MORE_BYTES, type CodexState } from './limit'
import { preferenceText, readPriority } from './priority'
import {
  ancestors,
  appendBounded,
  countByCheck,
  decideAgent,
  hasEscalate,
  journalLine,
  mergeAgents,
  parseAgent,
  parseRoutes,
  promptSection,
  under,
  type AgentDef,
  type Decision,
  type Routes,
} from './routes'

const DAY_MS = 24 * 60 * 60 * 1000

// Per process (one session). A reload starts these over: the catch-all hint comes at most once more.
const seenCatchAll = new Set<string>()
const loggedErrors = new Set<string>()
let journalQueue: Promise<void> = Promise.resolve()

/** HOME is unset in the Claude process on Windows; USERPROFILE is its home there. */
async function homeDir($: Engine): Promise<string | undefined> {
  const home = (await $.env.get('HOME').catch(() => undefined)) || (await $.env.get('USERPROFILE').catch(() => undefined))
  return home ? home.replace(/\\/g, '/').replace(/\/+$/, '') : undefined
}

function debug($: Engine, text: string): void {
  try {
    $.ui.log(text, { to: 'debug' })
  } catch {
    // logging must never fail a call
  }
}

type RoutesFound = { path?: string; routes: Routes | null; error?: string }

/** The first `.claude/agent-routes.json` walking up from the session root; an invalid one gives general rules only. */
async function loadRoutes($: Engine, root: string): Promise<RoutesFound> {
  for (const dir of ancestors(root)) {
    const path = under(dir, 'agent-routes.json')
    const text = await $.fs.read(path).catch(() => undefined)
    if (typeof text !== 'string') continue
    const parsed = parseRoutes(text)
    if ('error' in parsed) {
      const key = `${path}\u0000${parsed.error}`
      if (!loggedErrors.has(key)) {
        loggedErrors.add(key)
        debug($, `${path} is invalid, general rules only: ${parsed.error}`)
      }
      return { path, routes: null, error: parsed.error }
    }
    return { path, routes: parsed }
  }
  return { routes: null }
}

/** Every agent file in one folder, parsed; a folder or a file that cannot be read is skipped. */
async function readAgentDir($: Engine, dir: string): Promise<AgentDef[]> {
  const entries = await $.fs.list(dir).catch(() => [])
  const names = entries
    .filter(f => f.name.endsWith('.md') && (f.kind === 'file' || f.isLink))
    .map(f => f.name)
    .sort()
  const out: AgentDef[] = []
  for (const name of names) {
    const text = await $.fs.read(`${dir}/${name}`).catch(() => '')
    const def = typeof text === 'string' ? parseAgent(text, name.replace(/\.md$/, '')) : null
    if (def) out.push(def)
  }
  return out
}

/** Typed agents: every `.claude/agents` at or above the root, nearest first, then the user's own. */
async function loadAgents($: Engine, root: string, home: string | undefined): Promise<AgentDef[]> {
  const dirs = ancestors(root).map(d => under(d, 'agents'))
  if (home) dirs.push(under(home, 'agents'))
  const unique = [...new Set(dirs.map(d => d.toLowerCase()))].map(k => dirs.find(d => d.toLowerCase() === k)!)
  const lists = await Promise.all(unique.map(d => readAgentDir($, d)))
  return mergeAgents(...lists)
}

/** The section as the model gets it, with where its table came from. */
async function currentSection($: Engine): Promise<{ text: string; found: RoutesFound; root: string }> {
  const root = await $.session.root()
  const found = await loadRoutes($, root)
  const priority = await readPriority($, await homeDir($))
  const section = promptSection(found.routes)
  return { text: priority ? section + '\n\n' + preferenceText(priority) : section, found, root }
}

/** `$CODEX_HOME`, else `~/.codex`; undefined without either. */
async function codexBase($: Engine): Promise<string | undefined> {
  const codexHome = (await $.env.get('CODEX_HOME').catch(() => undefined))?.replace(/\\/g, '/').replace(/\/+$/, '')
  if (codexHome) return codexHome
  const home = await homeDir($)
  return home ? `${home}/.codex` : undefined
}

/** Names of the subfolders of `dir` that match `re`, newest name first; none when it cannot be listed. */
async function subdirs($: Engine, dir: string, re: RegExp): Promise<string[]> {
  const entries = await $.fs.list(dir).catch(() => [])
  return entries.filter(e => e.kind === 'dir' && re.test(e.name)).map(e => e.name).sort().reverse()
}

/** The newest DAYS_MAX `sessions/YYYY/MM/DD` folders, newest first: a few list calls, never the whole tree. */
async function newestDayDirs($: Engine, sessions: string): Promise<string[]> {
  const out: string[] = []
  for (const y of await subdirs($, sessions, /^\d{4}$/)) {
    for (const m of await subdirs($, `${sessions}/${y}`, /^\d{2}$/)) {
      for (const d of await subdirs($, `${sessions}/${y}/${m}`, /^\d{2}$/)) {
        out.push(`${sessions}/${y}/${m}/${d}`)
        if (out.length >= DAYS_MAX) return out
      }
    }
  }
  return out
}

/** One rollout's tail: the last 64 KB, and once the last MB when that block held neither a reading nor an error. */
async function readTail($: Engine, path: string, size: number): Promise<ReturnType<typeof parseTail>> {
  const offset = Math.max(0, size - TAIL_BYTES)
  const text = await $.fs.read(path, { offset, length: size - offset }).catch(() => '')
  const first = parseTail(typeof text === 'string' ? text : '', offset > 0)
  if (first.readings.length > 0 || first.errors.length > 0 || offset === 0) return first
  const from = Math.max(0, size - TAIL_MORE_BYTES)
  const more = await $.fs.read(path, { offset: from, length: offset - from }).catch(() => '')
  return parseTail(typeof more === 'string' ? more : '', from > 0)
}

/**
 * Codex's own latest word on its limit: the newest FILES_MAX rollouts by mtime (from the newest day folders and the
 * plain `archived_sessions/*.jsonl`), each read from its tail only. Any failure reads as `unknown`.
 */
async function readCodexState($: Engine): Promise<CodexState> {
  try {
    const base = await codexBase($)
    if (!base) return { kind: 'unknown' }
    const dirs = [...(await newestDayDirs($, `${base}/sessions`)), `${base}/archived_sessions`]
    const lists = await Promise.all(dirs.map(d => $.fs.list(d).then(es => es.map(e => ({ ...e, dir: d }))).catch(() => [])))
    const files = lists
      .flat()
      .filter(e => e.kind === 'file' && e.name.endsWith('.jsonl') && e.size > 0)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, FILES_MAX)
    const tails = await Promise.all(files.map(f => readTail($, `${f.dir}/${f.name}`, f.size)))
    const now = await $.clock.now().catch(() => Date.now())
    return codexState(tails.flatMap(t => t.readings), tails.flatMap(t => t.errors), now)
  } catch (err) {
    debug($, `codex limit read failed: ${String(err)}`)
    return { kind: 'unknown' }
  }
}

/**
 * The visible slugs of Codex's model catalog, `$CODEX_HOME/models_cache.json` (default `~/.codex`, as codex-roles
 * reads it); null when it is missing or unreadable, and the model is then not checked at all.
 */
async function readCatalog($: Engine): Promise<string[] | null> {
  try {
    const base = await codexBase($)
    if (!base) return null
    const text = await $.fs.read(`${base}/models_cache.json`).catch(() => undefined)
    return typeof text === 'string' ? parseCatalog(text) : null
  } catch (err) {
    debug($, `codex catalog skipped: ${String(err)}`)
    return null
  }
}

const journalPath = (home: string) => `${home}/.claude/state/agent-routes/decisions.jsonl`

/** One decision into the journal; writes of one process go one after another. Never throws. */
async function record($: Engine, check: string, subagentType: string | null, action: string, description: string): Promise<void> {
  try {
    const home = await homeDir($)
    if (!home) return
    const [session, cwd, now] = await Promise.all([
      $.session.id().catch(() => '?'),
      $.session.cwd().catch(() => ''),
      $.clock.now().catch(() => Date.now()),
    ])
    const line = journalLine({
      ts: new Date(now).toISOString(),
      session,
      cwd,
      check,
      subagent_type: subagentType,
      action,
      description,
    })
    const path = journalPath(home)
    const write = journalQueue.then(async () => {
      const old = await $.fs.read(path).catch(() => '')
      await $.fs.write(path, appendBounded(typeof old === 'string' ? old : '', line))
    })
    journalQueue = write.catch(() => undefined)
    await write
  } catch (err) {
    debug($, `journal write failed: ${String(err)}`)
  }
}

/** The checks on one Agent call; any error passes the call unchanged. */
async function agentDecision($: Engine, call: { subagent_type?: string; description?: string; prompt?: string; model?: string }): Promise<Decision> {
  try {
    // A fork runs on the parent's model by design and is never checked: skip the file reads for it.
    if ((call.subagent_type ?? '').trim().toLowerCase() === 'fork') return { kind: 'pass' }
    const escalated = hasEscalate(call)
    const root = await $.session.root()
    const home = await homeDir($)
    const [found, agents, session, priority] = await Promise.all([
      loadRoutes($, root),
      loadAgents($, root, home),
      $.session.id().catch(() => '?'),
      readPriority($, home),
    ])
    // A raise justified by a Codex limit is checked against Codex's own newest reading, not the session's memory.
    // Under claude-only Codex is not used at all, so its limit decides nothing.
    if (priority?.mode !== 'claude-only') {
      const trigger = limitTrigger(call, found.routes, agents)
      if (trigger) {
        const limit = limitDecision(trigger, await readCodexState($), found.routes?.opusAtLimit === true)
        if (limit.kind !== 'pass') return limit
      }
    }
    // Synchronous from here: parallel calls of one batch cannot both claim the same catch-all key.
    if (priority?.mode === 'codex-first' && !escalated) {
      return { kind: 'deny', check: 'subscription', reason: preferenceText(priority) +
        (found.routes?.codexLauncher ? ' Лаунчер: ' + found.routes.codexLauncher : '') +
        ' Для работы, требующей Claude, укажи escalate: <причина> в description или первой строкой prompt.' }
    }
    return decideAgent(call, found.routes, agents, key => {
      const k = `${session}\u0000${key}`
      if (seenCatchAll.has(k)) return false
      seenCatchAll.add(k)
      return true
    }, priority?.mode !== 'claude-only')
  } catch (err) {
    debug($, `Agent check skipped: ${String(err)}`)
    return { kind: 'pass' }
  }
}

const slashed = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')

/** A file a launch names, relative to the session's cwd; undefined when it cannot be read. */
async function readNear($: Engine, path: string): Promise<string | undefined> {
  const p = path.replace(/\\/g, '/')
  const abs = /^([A-Za-z]:)?\//.test(p) ? p : `${slashed(await $.session.cwd())}/${p}`
  const text = await $.fs.read(abs).catch(() => undefined)
  return typeof text === 'string' ? text : undefined
}

/** Where one launch's model comes from when it names none: its `--agent`, the inherited env, the settings files. */
async function inheritedFable($: Engine, l: Launch): Promise<string | null> {
  if (l.settingsFile) {
    const hit = settingsFable((await readNear($, l.settingsFile)) ?? '')
    if (hit) return `--settings ${l.settingsFile} (${hit})`
  }
  if (!l.session || l.model) return null
  const root = await $.session.root()
  const home = await homeDir($)
  if (l.agent) {
    const fromFile = l.agentsFile ? agentsJsonModel((await readNear($, l.agentsFile)) ?? '', l.agent) : undefined
    if (isFable(fromFile)) return `--agent ${l.agent} (model ${fromFile})`
    const def = (await loadAgents($, root, home)).find(a => a.name === l.agent)
    if (def?.model === 'fable') return `--agent ${l.agent} (model: fable в его файле)`
    if (def?.model || fromFile) return null
  }
  const env = await $.env.get('ANTHROPIC_MODEL').catch(() => undefined)
  if (env) return isFable(env) ? `унаследованный ANTHROPIC_MODEL=${env}` : null
  // Settings precedence: the project's local, the project's, the user's; the first that sets `model` wins.
  const files = [`${slashed(root)}/.claude/settings.local.json`, `${slashed(root)}/.claude/settings.json`]
  if (home) files.push(`${home}/.claude/settings.json`)
  for (const f of files) {
    const text = await $.fs.read(f).catch(() => undefined)
    if (typeof text !== 'string') continue
    let model: unknown
    try {
      model = (JSON.parse(text) as { model?: unknown })?.model
    } catch {
      continue
    }
    if (typeof model === 'string' && model) return isFable(model) ? `модель по умолчанию ${model} в ${f}` : null
  }
  return null
}

/**
 * The refusal for a shell command that starts a Claude session on Fable, or null. Hot path: a command without
 * `claude` returns at once; only a real launch reads files. A parse error refuses only a command naming both.
 */
async function fableDenial($: Engine, command: string | undefined): Promise<string | null> {
  if (!command || !/claude/i.test(command)) return null
  let launches: Launch[]
  try {
    launches = claudeLaunches(command)
  } catch (err) {
    debug($, `fable check failed: ${String(err)}`)
    return /fable/i.test(command) ? fableReason('команда не разобралась, а в ней claude и fable') : null
  }
  for (const l of launches) if (l.fable) return fableReason(l.fable)
  for (const l of launches) {
    try {
      const hit = await inheritedFable($, l)
      if (hit) return fableReason(hit)
    } catch (err) {
      debug($, `fable default check skipped: ${String(err)}`)
    }
  }
  return null
}

/** Shell tools: deny a Fable session launch with the fix, journaled. */
async function guardShell($: Engine, tool: string, command: string | undefined): Promise<{ deny: string } | null> {
  const reason = await fableDenial($, command)
  if (!reason) return null
  await record($, 'fable-session', null, 'deny', `${tool}: ${command ?? ''}`.slice(0, 500))
  return { deny: reason }
}

async function commandText($: Engine): Promise<string> {
  const { text, found, root } = await currentSection($)
  const source = found.path
    ? found.error
      ? `${found.path} — невалиден (${found.error}), в промпте только общие правила`
      : found.path
    : `нет: .claude/agent-routes.json не найден от ${root} вверх, в промпте только общие правила`
  const home = await homeDir($)
  let counts = 'журнал недоступен (нет HOME)'
  if (home) {
    const raw = await $.fs.read(journalPath(home)).catch(() => '')
    const now = await $.clock.now().catch(() => Date.now())
    const byCheck = countByCheck(typeof raw === 'string' ? raw : '', now - 7 * DAY_MS)
    const lines = [...byCheck.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `- ${k}: ${n}`)
    counts = `${journalPath(home)}\n${lines.length > 0 ? lines.join('\n') : '- ни одного'}`
  }
  return [
    'Секция системного промпта, как её получает модель:',
    '',
    text,
    '',
    `Файл маршрутов: ${source}`,
    '',
    `Решения за 7 дней — ${counts}`,
  ].join('\n')
}

/** The brief file's head read for its role line: the role goes first, so a long brief needs no more. */
const BRIEF_HEAD = 8192

/** Whether the launch's brief, inline or in a file it names, is seen and has no `role:` line; unseen is no. */
async function briefLacks($: Engine, command: string): Promise<boolean> {
  const src = briefSource(command)
  if (src === null) return false
  if (src.kind === 'inline') return true
  const [home, cwd] = await Promise.all([homeDir($), $.session.cwd().catch(() => '')])
  if (!home || !cwd) return false
  // `$.env.get` takes a literal name: the job folder is the one briefs live under; any other variable stays unknown
  const env = new Map<string, string>()
  const job = await $.env.get('CLAUDE_JOB_DIR').catch(() => undefined)
  if (job) env.set('CLAUDE_JOB_DIR', job.replace(/\\/g, '/'))
  const path = resolveBriefPath(src.path, command, src.at, env, home, cwd)
  if (path === null) return false
  // a brief that is not there (yet) is not judged
  const head = await $.fs.read(path, { offset: 0, length: BRIEF_HEAD }).catch(() => null)
  return head !== null && !hasRoleLine(head)
}

/** Sessions already told to name a Codex run's role (module memory: a reload may remind once more). */
const roleNoted = new Set<string>()

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await $.command
      .register({ name: 'agent-routes', description: 'Show the agent routing section the model gets and how often the checks fired' })
      .catch(() => undefined)
    return result
  })

  on('command.run', { command: 'agent-routes' }, async $ => {
    try {
      return { text: await commandText($) }
    } catch (err) {
      return { text: `не получилось: ${String(err)}` }
    }
  })

  // The routes are in the prompt from the first turn, resent every request: the hooks below only check.
  on('prompt.compose', async ($, e, next) => {
    const result = await next(e)
    if (e.traits.includes('bare')) return result
    try {
      const { text } = await currentSection($)
      return { sections: [...result.sections, { id: 'agent-routes:rules', text, scope: 'session' as const }] }
    } catch (err) {
      debug($, `prompt section skipped: ${String(err)}`)
      return result
    }
  })

  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    const d = await agentDecision($, e)
    if (d.kind === 'pass') return next(e)
    await record($, d.check, e.subagent_type ?? null, d.kind, e.description ?? '')
    if (d.kind === 'hint') {
      // A refusal the same call passes on retry stops nothing and costs a turn: the call runs, the advice rides
      // with its launch result, before the model's next call.
      const r = await next(e)
      return r.deny === undefined && !r.isError ? { ...r, context: [...(r.context ?? []), d.text] } : r
    }
    // Deny with the fix, never rewrite the call: auto mode reviews the call as sent, so a changed input gets no
    // verdict and fails anyway, and the rewrite loses fields the event does not carry (run_in_background).
    return { deny: d.reason }
  }).catch(($, e, next) => next(e))

  // Hot path: every Bash call. `launchesCodexExec` returns at once when the text has no `codex`; only a real launch
  // reads the routes file and the Codex catalog.
  // Sessions on Fable are the owner's alone, whichever shell tool would start one.
  // PowerShell exists only in Windows builds, and a build without it refuses the name as a matcher (tsc): matched by
  // hand, one string compare on every call.
  on('tool.call', async ($, e, next) => {
    if (String(e.tool) !== 'PowerShell') return next(e)
    const command = (e as { command?: unknown }).command
    return (await guardShell($, 'PowerShell', typeof command === 'string' ? command : undefined)) ?? next(e)
  }).catch(($, e, next) => next(e))
  on('tool.call', { tool: 'Monitor' }, async ($, e, next) => (await guardShell($, 'Monitor', e.command)) ?? next(e))
    .catch(($, e, next) => next(e))
  // A cloud routine is a session too: its body naming a Fable model is refused the same way.
  on('tool.call', { tool: 'RemoteTrigger' }, async ($, e, next) => {
    const hit = e.body ? settingsFable(JSON.stringify(e.body)) : null
    if (!hit) return next(e)
    await record($, 'fable-session', null, 'deny', `RemoteTrigger ${e.action}: ${hit}`)
    return { deny: fableReason(`RemoteTrigger ${hit}`) }
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const fable = await guardShell($, 'Bash', e.command)
    if (fable) return fable
    let launches = false
    try {
      launches = launchesCodexExec(e.command)
    } catch (err) {
      debug($, `codex check skipped: ${String(err)}`)
    }
    if (!launches && !launchesCodexWork(e.command)) return next(e)
    const priority = await readPriority($, await homeDir($))
    if (priority?.mode === 'claude-only') {
      await record($, 'subscription', null, 'deny', 'Codex launch under claude-only')
      return { deny: preferenceText(priority) }
    }
    if (!launches) return next(e)
    // A project that names its own Codex launcher gets it instead of any raw `codex exec`, sandbox right or not.
    let launcher: string | undefined
    try {
      launcher = (await loadRoutes($, await $.session.root())).routes?.codexLauncher
    } catch (err) {
      debug($, `codex launcher check skipped: ${String(err)}`)
    }
    if (launcher) {
      await record($, 'codex-launcher', null, 'deny', e.command)
      return { deny: launcherReason(launcher) }
    }
    let fix: ReturnType<typeof codexFix> = null
    try {
      fix = codexFix(e.command, await readCatalog($))
    } catch (err) {
      debug($, `codex check skipped: ${String(err)}`)
    }
    if (!fix) {
      // A brief the launch shows without a `role:` line: the run passes, and once per session the model reads why the
      // next brief should name its role. Never a block: the run is good work, only its journal would miss.
      let lacks = false
      try {
        lacks = await briefLacks($, e.command)
      } catch (err) {
        debug($, `codex role check skipped: ${String(err)}`)
      }
      const r = await next(e)
      if (!lacks || r.deny !== undefined || r.isError) return r
      const sid = await $.session.id().catch(() => '?')
      if (roleNoted.has(sid)) return r
      roleNoted.add(sid)
      await record($, 'codex-role', null, 'hint', e.command)
      return { ...r, context: [...(r.context ?? []), ROLE_NOTE] }
    }
    const check = [fix.problems.length > 0 ? 'codex-sandbox' : '', fix.models.length > 0 ? 'codex-model' : ''].filter(Boolean).join('+')
    await record($, check, null, 'deny', e.command)
    return { deny: codexReason(fix) }
  }).catch(($, e, next) => next(e))
}
