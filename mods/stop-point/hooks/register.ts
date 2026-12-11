// stop-point: keeps the session's stop point (a file with what a compaction summary loses: anchors, numbers,
// verdicts) fresh by itself. After every main-thread reply a background Sonnet completion rewrites the file from the
// previous point and the transcript since its last write; the owner never asks and the main model never writes it.
// One write at a time: a reply during a write queues exactly one more. A compaction makes the point current first
// (its own write over what is still unwritten, bounded), then puts the point and the files the summary dropped back
// into context. The status line says when the point was last made current, that it is being written, or why not.
//
// A subagent's compaction is its own: no write, no wait, no point handed to it. Its classic SessionStart(compact)
// carries no agent_id (measured 2026-10-15), so whose a SessionStart(compact) is comes from session.compact, which does.
//
// Why a completion, not a subagent: a plugin-spawned subagent's hand-back arrives on the main thread as a prompt and
// starts a turn (measured 2026-10-04: origin `peer`, then a main reply about it) — on every reply, a loop.

import type {
  EngineInterface,
  ModelTextBlock,
  Register,
  SessionCompactResult,
  SessionMessage,
  Settings,
  SettingsSource,
} from 'claude-code'
import { atom, read, update } from 'claude-code'
import type { StopPointSession } from '../types'
import type { Addendum, GitRow } from './logic'
import { joinPath, toSlash } from './paths'
import {
  COMPACT_WAIT_MS,
  SIZE_SOFT,
  INITIAL,
  MAX_REPLY_TOKENS,
  WRITER_MODEL,
  WRITER_SYSTEM,
  WRITE_TIMEOUT_MS,
  GIT_SUBREPOS_MAX,
  POINT_NAME,
  countLines,
  prunable,
  afterCompactText,
  appendDecisions,
  decisionLines,
  journalEntries,
  journalText,
  sourceCounts,
  splitDecisions,
  JOURNAL_REPORT_BYTES,
  formatGitDelta,
  parseAddendum,
  pickAddendum,
  withAddendum,
  claimForCompaction,
  agentCompactBegins,
  agentCompactEnds,
  closeMainCompaction,
  compactStartOwner,
  openMainCompaction,
  claimOnReply,
  clockTime,
  cursorAt,
  deltaFrom,
  failureReason,
  lostRefs,
  lostAnchors,
  noTranscriptError,
  norm,
  parseReply,
  reaskIssues,
  reaskPrompt,
  isLive,
  linesWith,
  mentionedIn,
  restoreWithin,
  seenAfter,
  seenAt,
  utf8Bytes,
  releaseRun,
  renderDelta,
  resumeText,
  standDownReason,
  statusText,
  templateBody,
  writerPrompt,
} from './logic'

const SESSION = atom({ plugin: 'stop-point', key: 'session' } as const, INITIAL)

const COMMAND = 'stop-point'

type Config = {
  /** Why the mod sits this session out (a shell copy is still wired); null when active. */
  standDown: string | null
  sid: string
  root: string
  home: string
  /** Where the point of this session lives. */
  pointPath: string
  /** The session's journal (the owner's decisions, the session's own conclusions): under ~/.claude, never pruned or bounded. */
  decisionsPath: string
  /** The directory the session runs in, named in the journal's header. */
  cwd: string
  templatePath: string
  templateBody: string
  addendumPath: string | null
  logPath: string
  /** The points folder with every symbolic link followed; null while it does not exist. Pruned by its real path. */
  pointsReal: string | null
  /** No `find` there (only DOS find): old points are pruned by listing the folder instead. */
  isWindows: boolean
}

let cached: Promise<Config> | null = null
let shownStatus: string | undefined
/** A compaction's own write is running (the background slot is in the state; this one is the hook's). */
let compacting = false
/** File writes of this module instance, in order; a write of an older generation never lands over a newer one. */
let fileChain: Promise<unknown> = Promise.resolve()
let writtenGen = 0
/** Journal appends of this module instance, one at a time: a compaction's write may run beside a background one. */
let journalChain: Promise<unknown> = Promise.resolve()

/** The session's paths and settings, read once per session (and again after a reload or /clear). */
function config($: EngineInterface): Promise<Config> {
  if (cached === null) {
    cached = load($)
    cached.catch(() => {
      cached = null
    })
  }
  return cached
}

async function load($: EngineInterface): Promise<Config> {
  const [rootRaw, sid, homeEnv, profileEnv, osEnv, cwdRaw] = await Promise.all([
    $.session.root(),
    $.session.id(),
    $.env.get('HOME'),
    $.env.get('USERPROFILE'),
    $.env.get('OS'),
    $.session.cwd().catch(() => ''),
  ])
  // Windows: the Claude process has no HOME (Git Bash sets it only for its own children). With neither, no point at
  // all: a '' home once put state under `\.claude` at the drive root.
  const homeRaw = homeEnv ?? profileEnv
  if (homeRaw === undefined || homeRaw === '') throw new Error('neither HOME nor USERPROFILE is set')
  // Slash paths from here on: the engine hands `C:\...`, and `$.fs` takes `C:/...` as well.
  const root = toSlash(rootRaw)
  const home = toSlash(homeRaw)
  const pluginRoot = toSlash($.plugin.root)
  const resumeDir = `${root}/.claude/state/resume`
  const [rootStat, resumeStat, ownShell] = await Promise.all([
    $.fs.stat(root, { resolve: true }).catch(() => null),
    $.fs.stat(resumeDir, { resolve: true }).catch(() => null),
    $.fs.exists(`${root}/.claude/hooks/session-stop-point.sh`),
  ])
  // A repo keeps its points in its own .claude/state/resume only where that folder really lies inside the repo: the
  // folder is pruned with find -delete, and a repo cloned from anywhere could link it to any folder of the owner's.
  // The template and its per-project addenda (projects/*.md) are always the mod's own — a repo's text in the writer's prompt would be a prompt from a stranger.
  const isInsideRoot =
    resumeStat?.kind === 'dir' &&
    resumeStat.realPath !== undefined &&
    rootStat?.realPath !== undefined &&
    toSlash(resumeStat.realPath).startsWith(`${toSlash(rootStat.realPath)}/`)
  const pointsDir = isInsideRoot ? resumeDir : `${home}/.claude/state/stop-point/points`
  const templatePath = `${pluginRoot}/template.md`
  const settings = (source: SettingsSource): Promise<Settings> => $.settings.read({ source }).catch((): Settings => ({}))
  const [templateText, project, local, user, dir] = await Promise.all([
    $.fs.read(templatePath).catch(() => ''),
    settings('project'),
    settings('local'),
    settings('user'),
    $.fs.stat(pointsDir, { resolve: true }).catch(() => null),
  ])
  const hooks = (s: Settings): string => JSON.stringify(s['hooks'] ?? {})
  const addendum = pickAddendum(
    [root, ...(rootStat?.realPath === undefined ? [] : [toSlash(rootStat.realPath)])],
    await readAddenda($, `${pluginRoot}/projects`),
  )
  return {
    standDown: standDownReason(`${hooks(project)}\n${hooks(local)}`, hooks(user), ownShell),
    sid,
    root,
    home,
    pointPath: `${pointsDir}/${sid}.md`,
    decisionsPath: `${home}/.claude/state/stop-point/decisions/${sid}.md`,
    cwd: cwdRaw === '' ? root : toSlash(cwdRaw),
    templatePath,
    templateBody: withAddendum(templateBody(templateText), addendum),
    addendumPath: addendum?.file ?? null,
    logPath: `${home}/.claude/state/stop-point/writes.log`,
    pointsReal: dir?.kind === 'dir' && dir.realPath !== undefined ? toSlash(dir.realPath) : null,
    isWindows: osEnv === 'Windows_NT',
  }
}

async function readAddenda($: EngineInterface, dir: string): Promise<Addendum[]> {
  const entries = await $.fs.list(dir).catch(() => [])
  const names = entries.filter(e => e.kind === 'file' && e.name.endsWith('.md')).map(e => e.name).sort().slice(0, 50)
  const texts = await Promise.all(names.map(n => $.fs.read(`${dir}/${n}`).catch(() => '')))
  return names.flatMap((n, i) => parseAddendum(`${dir}/${n}`, texts[i] ?? '') ?? [])
}

const readState = async ($: EngineInterface): Promise<StopPointSession> => norm(await read($, SESSION))

/** Every state change goes through `update`, which retries on conflict: decide inside `fn`, never on a stale read. */
const change = ($: EngineInterface, fn: (v: StopPointSession) => StopPointSession): Promise<StopPointSession> =>
  update($, SESSION, v => fn(norm(v)))

/** `force`: after a reload the line on screen may be the old instance's, whatever this one last set. */
function showStatus($: EngineInterface, s: StopPointSession, force = false): void {
  const text = compacting ? '🟡 точка пишется…' : statusText(s)
  if (text === shownStatus && !force) return
  shownStatus = text
  $.ui.status(text)
}

/** The point file of this session when it is there and not empty. */
async function pointFile($: EngineInterface, c: Config): Promise<{ text: string; mtimeMs: number } | null> {
  const st = await $.fs.stat(c.pointPath).catch(() => null)
  if (st === null || st.kind !== 'file' || st.size === 0) return null
  const text = await $.fs.read(c.pointPath).catch(() => '')
  return text.trim() === '' ? null : { text, mtimeMs: st.mtimeMs }
}

/**
 * In this instance's order; an older generation that comes late is dropped. A plain `$.fs.write`, no temp file and
 * rename: `mv` is absent on Windows (the point was never written there, `*.tmp-N` piled up), the engine has no rename,
 * and the writes of this instance never overlap each other in the chain.
 */
function writeFileOrdered($: EngineInterface, path: string, text: string, gen: number): Promise<void> {
  const run = fileChain.then(async () => {
    if (gen < writtenGen) return
    await $.fs.write(path, text)
    writtenGen = gen
  })
  fileChain = run.catch(() => undefined)
  return run
}

/** The journal's lines, oldest first; none while there is no file. */
async function journalFile($: EngineInterface, c: Config): Promise<{ entries: string[]; bytes: number }> {
  const text = await $.fs.read(c.decisionsPath).catch(() => '')
  return { entries: journalEntries(text), bytes: utf8Bytes(text) }
}

/** New decisions appended (deduplicated against the journal), in this instance's order. */
function appendJournal($: EngineInterface, c: Config, lines: readonly string[], now: number): Promise<{ added: number; bytes: number }> {
  const run = journalChain.then(async () => {
    // only a missing file starts a new journal: a journal that exists but does not read is never written over
    const isThere = (await $.fs.stat(c.decisionsPath).catch(() => null)) !== null
    const old = isThere ? await $.fs.read(c.decisionsPath) : null
    const next = appendDecisions(old, { sid: c.sid, cwd: c.cwd, now }, lines)
    if (next.added.length > 0) await $.fs.write(c.decisionsPath, next.text)
    return { added: next.added.length, bytes: utf8Bytes(next.added.length > 0 ? next.text : (old ?? '')) }
  })
  journalChain = run.catch(() => undefined)
  return run
}

/** The journal block a delivery carries beside the point; null while it holds no line. */
async function journalBlock($: EngineInterface, c: Config): Promise<string | null> {
  const j = await journalFile($, c).catch(() => null)
  return j === null || j.entries.length === 0 ? null : journalText(c.decisionsPath, j.entries)
}

type Outcome = {
  kind: 'written' | 'unchanged' | 'empty' | 'discarded' | 'error'
  reason?: string
  ms: number
  count: number
  chars: number
  usage?: Usage
  /** The writer was asked once more: anchors it dropped, or a file over the size bound. */
  reask?: boolean
  /** Anchors put back mechanically after the second answer still lacked them. */
  restored?: number
  /** Live anchors the writer dropped that did not fit the size bound, so stayed out. */
  dropped?: number
  /** Dropped anchors the transcript had not named for SILENT_AFTER writes: no longer protected. */
  silent?: number
  /** The written file's size in UTF-8 bytes. */
  bytes?: number
  /** Decisions appended to the journal by this write, and those cut at DECISION_MAX. */
  decisions?: number
  decisionsCut?: number
  /** The journal's size after the write, when it holds anything. */
  journalBytes?: number
  /** The journal append failed (the point is written regardless). */
  journalError?: string
}

type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }

const addUsage = (a: Usage, b: Usage): Usage => ({
  input_tokens: a.input_tokens + b.input_tokens,
  output_tokens: a.output_tokens + b.output_tokens,
  cache_read_input_tokens: a.cache_read_input_tokens + b.cache_read_input_tokens,
  cache_creation_input_tokens: a.cache_creation_input_tokens + b.cache_creation_input_tokens,
})

/** A re-ask needs at least this much of the run's time left; with less, dropped anchors are restored mechanically. */
const REASK_MIN_MS = 15_000

/**
 * One write: the delta since the cursor, the writer's completion, then — if no newer generation landed meanwhile —
 * the cursor moves, the file is replaced, and the run's cost is kept. A failure leaves the cursor, so the next run
 * covers this delta too.
 */
async function writeOnce(
  $: EngineInterface,
  c: Config,
  gen: number,
  messages: readonly SessionMessage[],
  timeoutMs: number,
): Promise<Outcome> {
  const t0 = await $.clock.now()
  const s = await readState($)
  const delta = deltaFrom(messages, s.cursor)
  const cursor = cursorAt(messages)
  const rendered = renderDelta(delta)
  const base = { count: delta.length, chars: rendered.text.length }
  const fail = async (reason: string, ms: number): Promise<Outcome> => {
    await change($, v => (gen < v.appliedGen ? v : { ...v, error: reason }))
    return { kind: 'error', reason, ms, ...base }
  }

  if (rendered.text.trim() === '') {
    // nothing a writer could use (no messages, or only empty ones): the point already covers it
    await change($, v => (gen <= v.appliedGen || cursor === null ? v : { ...v, appliedGen: gen, cursor }))
    return { kind: 'empty', ms: 0, ...base }
  }

  const previous = await pointFile($, c)
  const journal = await journalFile($, c).catch(() => ({ entries: [] as string[], bytes: 0 }))
  const prompt = writerPrompt({
    templatePath: c.templatePath,
    templateBody: c.templateBody,
    pointPath: c.pointPath,
    previous,
    delta: rendered.text,
    count: rendered.count,
    root: c.root,
    now: t0,
    journal: journal.entries,
  })
  const ask = (blocks: readonly ModelTextBlock[], ms: number) =>
    $.model.complete({
      model: WRITER_MODEL,
      system: WRITER_SYSTEM,
      prompt: blocks,
      maxTokens: MAX_REPLY_TOKENS,
      effort: 'medium',
      timeoutMs: ms,
    })
  const r = await ask(prompt, timeoutMs)
  let usage: Usage = r.usage
  let now = await $.clock.now()
  if (!r.isAnswered) return { ...(await fail(failureReason(r), now - t0)), usage }
  let reply = parseReply(r.text)
  // The decisions come from this first answer only: it saw the transcript; a re-ask sees the draft alone.
  const decided = decisionLines(splitDecisions(r.text).raw, now)
  if (reply.kind === 'empty' && decided.lines.length > 0) reply = { kind: 'unchanged' }
  if (reply.kind === 'empty') return { ...(await fail('пустой ответ', now - t0)), usage }

  // Checks in code, not in the prompt alone, with an explicit precedence: the size bound first, then the carry-over of
  // the previous point's live anchors within it (logic.ts, «what the carry-over may protect»). One re-ask — to cut, or
  // to bring back anchors that would fit; what is still dropped and live goes back mechanically while it fits.
  // The writer's own text is never cut: an oversize second answer is written as it is and logged.
  const extra = { reask: false, restored: 0, dropped: 0, silent: 0 }
  // No grandfathering: a point already over the bound is not left as it is by «unchanged» — it goes through the cut.
  if (reply.kind === 'unchanged' && previous !== null && utf8Bytes(previous.text) > SIZE_SOFT)
    reply = { kind: 'written', body: previous.text }
  if (reply.kind === 'written') {
    const prevText = previous?.text ?? ''
    const delta = rendered.text
    const rank = (a: string): number => (mentionedIn(delta, a) ? gen : seenAt(s.anchorSeen, a, gen))
    const split = (body: string) => {
      const lost = lostAnchors(prevText, body, delta)
      const live = lost.filter(a => isLive(s.anchorSeen, a, gen, delta))
      return { live, silent: lost.length - live.length }
    }
    const first = split(reply.body)
    const plan = restoreWithin(reply.body, prevText, first.live, rank)
    const issues = reaskIssues(plan.restored, utf8Bytes(reply.body))
    const left = timeoutMs - (now - t0)
    if (issues.length > 0 && left >= REASK_MIN_MS) {
      extra.reask = true
      const back = utf8Bytes(reply.body) > SIZE_SOFT ? [] : linesWith(prevText, plan.restored)
      const r2 = await ask(reaskPrompt(c, reply.body, issues, back), left)
      usage = addUsage(usage, r2.usage)
      now = await $.clock.now()
      const second = r2.isAnswered ? parseReply(r2.text) : null
      if (second !== null && second.kind === 'written') reply = second
    }
    const body = reply.kind === 'written' ? reply.body : ''
    const still = split(body)
    const r = restoreWithin(body, prevText, still.live, rank)
    reply = { kind: 'written', body: r.body }
    extra.restored = r.restored.length
    extra.dropped = r.dropped.length
    extra.silent = still.silent
  }
  const ms = now - t0
  const bytes = reply.kind === 'written' ? utf8Bytes(reply.body) : undefined
  if ((await $.session.id()) !== c.sid) return { kind: 'discarded', ms, ...base, usage }

  const last = {
    kind: reply.kind,
    at: now,
    ms,
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.cache_read_input_tokens,
    cacheWrite: usage.cache_creation_input_tokens,
  }
  const out = { applied: false }
  await change($, v => {
    out.applied = gen > v.appliedGen
    if (!out.applied) return v
    // «unchanged» keeps the file, so its anchors' record moves on only by the mentions in this delta
    const final = reply.kind === 'written' ? reply.body : (previous?.text ?? '')
    const anchorSeen = seenAfter(v.anchorSeen, final, rendered.text, gen)
    return { ...v, appliedGen: gen, cursor, last, error: null, anchorSeen }
  })
  if (!out.applied) return { kind: 'discarded', ms, ...base, usage }
  // A discarded run's decisions are in the newer run that superseded it: its delta began at the same cursor or earlier.
  const journaled: Pick<Outcome, 'decisions' | 'decisionsCut' | 'journalBytes' | 'journalError'> = {}
  if (decided.lines.length > 0) {
    try {
      const j = await appendJournal($, c, decided.lines, now)
      Object.assign(journaled, { decisions: j.added, decisionsCut: decided.cut, journalBytes: j.bytes })
    } catch (err) {
      journaled.journalError = String(err).slice(0, 60)
    }
  }
  if (reply.kind === 'written') {
    try {
      await writeFileOrdered($, c.pointPath, reply.body, gen)
    } catch (err) {
      return { ...(await fail(`запись файла: ${String(err).slice(0, 60)}`, ms)), usage }
    }
  }
  return { kind: reply.kind, ms, ...base, usage, ...extra, bytes, ...journaled }
}

/** One line per run in the debug log and in writes.log (bounded), so the cost per reply can be measured later. */
async function logRun($: EngineInterface, c: Config, where: 'reply' | 'compact', o: Outcome): Promise<void> {
  const u = o.usage
  const cost = u === undefined
    ? ''
    : ` in=${u.input_tokens} out=${u.output_tokens} cache_read=${u.cache_read_input_tokens} cache_write=${u.cache_creation_input_tokens}`
  const what = o.kind === 'error' ? `error(${o.reason ?? '?'})` : o.kind
  const checks =
    (o.bytes === undefined ? '' : ` bytes=${o.bytes}${o.bytes > SIZE_SOFT ? ' oversize' : ''}`) +
    (o.reask === true ? ' reask' : '') +
    (o.restored !== undefined && o.restored > 0 ? ` restored=${o.restored}` : '') +
    (o.dropped !== undefined && o.dropped > 0 ? ` dropped=${o.dropped}` : '') +
    (o.silent !== undefined && o.silent > 0 ? ` silent=${o.silent}` : '') +
    (o.decisions !== undefined ? ` decisions=+${o.decisions}` : '') +
    (o.decisionsCut !== undefined && o.decisionsCut > 0 ? ` decisions_cut=${o.decisionsCut}` : '') +
    (o.journalBytes !== undefined ? ` journal=${o.journalBytes}${o.journalBytes > JOURNAL_REPORT_BYTES ? ' journal_over_12k' : ''}` : '') +
    (o.journalError !== undefined ? ` journal_error(${o.journalError})` : '')
  const line = `${where} ${what} ${(o.ms / 1000).toFixed(1)}s msgs=${o.count} chars=${o.chars}${checks}${cost}`
  $.ui.log(`stop-point: ${line}`, { to: 'debug' })
  try {
    const stamp = new Date(await $.clock.now()).toISOString()
    const old = await $.fs.read(c.logPath).catch(() => '')
    const lines = old === '' ? [] : old.replace(/\n$/, '').split('\n')
    lines.push(`${stamp} ${c.sid.slice(0, 8)} ${line}`)
    await $.fs.write(c.logPath, `${lines.slice(-2000).join('\n')}\n`)
  } catch {
    // the log is for measuring later; the point never depends on it
  }
}

/** The background slot: write, then once more for every reply that came meanwhile (never two at once). */
async function backgroundLoop($: EngineInterface, first: number): Promise<void> {
  let gen: number | null = first
  while (gen !== null) {
    const current: number = gen
    let outcome: Outcome
    let c: Config | null = null
    try {
      c = await config($)
      let messages: readonly SessionMessage[]
      try {
        messages = await $.session.messages()
      } catch (err) {
        if (!noTranscriptError(err)) throw err
        // An SDK or headless host keeps no transcript for plugins: nothing to write from, ever, in this session.
        // Not a failure — no log line, no error, no status.
        await change($, v => ({ ...v, noTranscript: true, writing: null, dirty: false, error: null })).catch(() => null)
        shownStatus = undefined
        $.ui.status(undefined)
        return
      }
      outcome = await writeOnce($, c, current, messages, WRITE_TIMEOUT_MS)
    } catch (err) {
      const reason = `сбой: ${String(err).slice(0, 60)}`
      await change($, v => ({ ...v, error: reason })).catch(() => null)
      outcome = { kind: 'error', reason, ms: 0, count: 0, chars: 0 }
    }
    if (c !== null) await logRun($, c, 'reply', outcome)
    // The loop runs on unawaited (`void` from a timer), so nothing may reject past this point. A reload or the
    // session's end drops this instance's environment while the writer runs: from then on its clock and state refuse.
    // The release then ends the loop; the slot goes to the next instance (session.start clears it, or a claim older
    // than STALE_MS is taken over).
    const out = { gen: null as number | null }
    const after = await $.clock
      .now()
      .then(now =>
        change($, v => {
          const r = releaseRun(v, current, now)
          out.gen = r.gen
          return r.state
        }),
      )
      .catch(() => null)
    if (after === null) return
    showStatus($, after)
    gen = out.gen
  }
}

/** The blocks the next tool result or prompt carries: the point after a compaction, the files the summary lost. */
async function takeDeliveries($: EngineInterface, c: Config): Promise<string[]> {
  const out = { blocks: [] as string[], due: false }
  await change($, v => {
    out.blocks = [...v.pending]
    out.due = v.pointDue
    const taken = { ...v, pending: [], pointDue: false }
    return v.pointDue ? closeMainCompaction(taken) : taken
  })
  if (out.due) {
    const [file, journal] = await Promise.all([pointFile($, c), journalBlock($, c)])
    if (journal !== null) out.blocks.unshift(journal)
    if (file !== null) out.blocks.unshift(afterCompactText(c.pointPath, file.text, file.mtimeMs, await $.clock.now()))
  }
  return out.blocks
}

/**
 * A subagent's compaction: marked in the state while it runs, so a SessionStart(compact) it raises (which carries no
 * agent_id) is never taken for the main thread's. No write, no wait, none of the main point's fields touched.
 */
async function agentCompaction(
  $: EngineInterface,
  id: string,
  run: () => Promise<SessionCompactResult>,
): Promise<SessionCompactResult> {
  const now = await $.clock.now().catch(() => null)
  if (now !== null) await change($, v => agentCompactBegins(v, id, now)).catch(() => null)
  try {
    return await run()
  } finally {
    await change($, v => agentCompactEnds(v, id)).catch(() => null)
  }
}

async function commandText($: EngineInterface): Promise<string> {
  const c = await config($)
  if (c.standDown !== null) return `Точка останова: мод в этой сессии не работает — ${c.standDown}.`
  const [s, file, now, journal] = await Promise.all([
    readState($),
    pointFile($, c),
    $.clock.now(),
    journalFile($, c).catch(() => ({ entries: [] as string[], bytes: 0 })),
  ])
  const lines = [
    `Точка останова этой сессии: ${c.pointPath}`,
    `Дополнение к формату для проекта: ${c.addendumPath ?? 'нет (ни один projects/*.md мода не подходит к корню сессии)'}`,
  ]
  if (file === null) lines.push('Файла ещё нет: первая запись — после первого ответа.')
  else {
    const age = Math.max(0, Math.round((now - file.mtimeMs) / 60_000))
    lines.push(`Файл записан в ${clockTime(file.mtimeMs)} (${age} мин назад); обновляется в фоне после каждого ответа (Sonnet).`)
  }
  lines.push(
    journal.entries.length === 0
      ? `Журнал сессии: ${c.decisionsPath} — пока пуст.`
      : `Журнал сессии: ${c.decisionsPath} — строк ${journal.entries.length} (владелец ${sourceCounts(journal.entries).владелец}, ` +
          `сессия ${sourceCounts(journal.entries).сессия}), ${(journal.bytes / 1024).toFixed(1)} КБ` +
          (journal.bytes > JOURNAL_REPORT_BYTES ? ' (больше 12 КБ; не обрезается)' : '') +
          '; после сжатия идёт в контекст целиком.',
  )
  if (s.noTranscript) lines.push('Хост этой сессии (SDK, без терминала) не даёт плагинам транскрипт — точка здесь не ведётся.')
  if (s.writing !== null || compacting) lines.push('Сейчас пишется.')
  if (s.error !== null) lines.push(`Последний запуск не удался: ${s.error}.`)
  if (s.last !== null) {
    const l = s.last
    const what = l.kind === 'written' ? 'переписал' : 'без изменений'
    lines.push(
      `Последний удачный запуск в ${clockTime(l.at)}: ${what}, ${(l.ms / 1000).toFixed(0)} с, вход ${l.input} ` +
        `(из кэша ${l.cacheRead}, в кэш ${l.cacheWrite}), выход ${l.output} токенов.`,
    )
  }
  return lines.join('\n')
}

export const register: Register = on => {
  // --- lifecycle -----------------------------------------------------------------------------------------------------

  on('session.start', async ($, e, next) => {
    cached = null
    shownStatus = undefined
    compacting = false
    const r = await next(e)
    try {
      const c = await config($)
      if (c.standDown !== null) {
        $.ui.log(`stop-point stands down: ${c.standDown}`, { to: 'debug' })
        return r
      }
      await $.command
        .register({
          name: COMMAND,
          description: 'Точка останова: где лежит файл, когда записан, сколько стоила последняя запись',
          immediate: true,
        })
        .catch(err => $.ui.log(`stop-point: /${COMMAND} not registered: ${String(err)}`, { to: 'debug' }))
      if (c.pointsReal !== null) await prunePoints($, c.pointsReal, c.isWindows).catch(() => null)
      // A run claimed by the instance before a reload died with it; the next reply's write covers its delta.
      const s = await change($, v => (v.writing === null ? v : { ...v, writing: null, dirty: false }))
      showStatus($, s, true)
    } catch {
      // nothing to set up is worth failing a session start
    }
    return r
  })

  on('session.end', async ($, e, next) => {
    cached = null
    await update($, SESSION, () => INITIAL).catch(() => null)
    if (shownStatus !== undefined) $.ui.status(undefined)
    shownStatus = undefined
    return next(e)
  })

  on('command.run', { command: 'stop-point' }, async ($, e, next) => {
    try {
      return { text: await commandText($) }
    } catch (err) {
      return { text: `Точка останова: не прочитал состояние — ${String(err).slice(0, 120)}` }
    }
  })

  // --- every main reply: the background write ------------------------------------------------------------------------

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId !== undefined) return r
    try {
      const c = await config($)
      if (c.standDown !== null) return r
      const now = await $.clock.now()
      const out = { gen: null as number | null }
      const after = await change($, v => {
        const claim = claimOnReply(v, now)
        out.gen = claim.gen
        return claim.state
      })
      showStatus($, after)
      const gen = out.gen
      // A timer, not this dispatch: the write outlives the turn's hooks and never holds the next prompt.
      if (gen !== null) $.clock.after(0, () => void backgroundLoop($, gen))
    } catch (err) {
      $.ui.log(`stop-point: no write after the reply: ${String(err)}`, { to: 'debug' })
    }
    return r
  })

  // --- deliveries after a compaction: the next tool result or prompt -------------------------------------------------

  on('tool.call', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const r = await next(e)
    if (r.deny !== undefined) return r
    try {
      const s = await readState($)
      if (s.pending.length === 0 && !s.pointDue) return r
      const c = await config($)
      if (c.standDown !== null) return r
      const blocks = await takeDeliveries($, c)
      return blocks.length === 0 ? r : { ...r, context: [...(r.context ?? []), ...blocks] }
    } catch {
      return r
    }
  })

  on('prompt.submit', async ($, e, next) => {
    try {
      const s = await readState($)
      if (s.pending.length === 0 && !s.pointDue) return next(e)
      const c = await config($)
      if (c.standDown !== null) return next(e)
      const blocks = await takeDeliveries($, c)
      if (blocks.length === 0) return next(e)
      return next({ ...e, context: [...(e.context ?? []), ...blocks] })
    } catch {
      return next(e)
    }
  })

  // --- compaction: a current point first, then the new cycle ----------------------------------------------------------

  on('session.compact', async ($, e, next) => {
    if (e.trigger === 'precompute') return next(e)
    // A subagent's compaction is its own: the main point is neither written for it nor handed to it.
    if (e.agentId !== undefined) return agentCompaction($, e.agentId, () => next(e))
    const c = await config($).catch(() => null)
    if (c === null || c.standDown !== null) return next(e)

    // The summary is about to replace the transcript: a reply not yet in the point (a write in flight, or work since
    // the last one) is written now, over the transcript being compacted, bounded so a compaction never wedges.
    try {
      const s = await readState($)
      if (!s.noTranscript && (s.writing !== null || deltaFrom(e.messages, s.cursor).length > 0)) {
        const out = { gen: 0 }
        await change($, v => {
          const claim = claimForCompaction(v)
          out.gen = claim.gen ?? 0
          return claim.state
        })
        compacting = true
        showStatus($, s)
        const o = await writeOnce($, c, out.gen, e.messages, COMPACT_WAIT_MS).finally(() => {
          compacting = false
        })
        await logRun($, c, 'compact', o)
        if (o.kind === 'error') $.ui.toast(`Точка останова не обновилась перед сжатием: ${o.reason ?? '?'}`)
      }
    } catch (err) {
      compacting = false
      $.ui.log(`stop-point: no write before the compaction: ${String(err)}`, { to: 'debug' })
    }

    await change($, openMainCompaction).catch(() => null)
    let r: SessionCompactResult
    try {
      r = await next(e)
    } catch (err) {
      await change($, closeMainCompaction).catch(() => null)
      throw err
    }
    if (r.skip !== undefined) {
      // nothing compacted: no point is owed, and a SessionStart(compact) from now on is not this one's
      showStatus($, await change($, closeMainCompaction).catch(() => INITIAL))
      return r
    }
    try {
      const file = await pointFile($, c)
      const known = `${r.messages.map(m => m.text).join('\n')}\n${file?.text ?? ''}`
      const refs = lostRefs(e.messages, known, c.root, c.home)
      const cursor = cursorAt(r.messages)
      const after = await change($, v => ({
        ...v,
        cursor,
        pending: refs === null ? v.pending : [...v.pending, refs],
        pointDue: v.injectedSeq !== v.compactSeq,
      }))
      showStatus($, after)
    } catch {
      // the compaction stands whatever the bookkeeping after it does
    }
    return r
  })

  on('classic.SessionStart', async ($, e, next) => {
    const r = await next(e)
    if (e.agent_id !== undefined) return r
    if (e.source !== 'compact') cached = null
    const c = await config($).catch(() => null)
    if (c === null || c.standDown !== null) return r
    if (e.source === 'clear') {
      // a new session id: a new point, from its first reply
      const s = await change($, () => INITIAL)
      showStatus($, s)
      return r
    }
    const now = await $.clock.now()
    const blocks: string[] = []
    if (e.source === 'compact') {
      // A subagent's compaction raises this too, with no agent_id and the main transcript_path: whose it is comes
      // from what session.compact (which does carry agentId) left in the state. Not the main's → change nothing.
      const out = { pending: [] as string[], owner: 'agent' as ReturnType<typeof compactStartOwner> }
      await change($, v => {
        out.owner = compactStartOwner(v, now)
        if (out.owner !== 'main') return v
        out.pending = v.pending
        return closeMainCompaction({ ...v, pending: [], pointDue: false })
      })
      if (out.owner !== 'main') {
        $.ui.log(`stop-point: SessionStart(compact) left alone: ${out.owner === 'agent' ? 'a subagent compacted' : 'a subagent compacted alongside, the next main tool call carries the point'}`, { to: 'debug' })
        return r
      }
      const file = await pointFile($, c)
      if (file !== null) blocks.push(afterCompactText(c.pointPath, file.text, file.mtimeMs, now))
      const journal = await journalBlock($, c)
      if (journal !== null) blocks.push(journal)
      blocks.push(...out.pending)
    } else {
      const file = await pointFile($, c)
      if (file !== null) blocks.push(resumeText(c.pointPath, file.text, file.mtimeMs, now, await gitDelta($, c.root, file.mtimeMs)))
      const journal = await journalBlock($, c)
      if (journal !== null) blocks.push(journal)
    }
    if (blocks.length === 0) return r
    return { ...r, additionalContext: [...(r.additionalContext ?? []), ...blocks] }
  })
}

/** Week-old points at the top of the folder go; nothing else in it is touched. */
async function prunePoints($: EngineInterface, dir: string, isWindows: boolean): Promise<void> {
  if (!isWindows) {
    await $.process.run(['find', dir, '-maxdepth', '1', '-type', 'f', '-name', POINT_NAME, '-mtime', '+7', '-delete'], {
      timeoutMs: 5000,
    })
    return
  }
  // No `find`/`rm` on Windows and no delete in the engine: the same pick by listing, the unlink by node.
  const old = prunable(await $.fs.list(dir), await $.clock.now())
  if (old.length === 0) return
  await $.process.run(['node', '-e', UNLINK_SCRIPT, ...old.map(n => joinPath(dir, n))], { timeoutMs: 5000 })
}

const UNLINK_SCRIPT = 'for (const f of process.argv.slice(1)) try { require("fs").unlinkSync(f) } catch {}'

/** What changed since the point was written: the root's repository, or each repository one level below it. */
async function gitDelta($: EngineInterface, root: string, since: number): Promise<string> {
  // git by argv, no shell: Windows has no sh, and the `bash` on its PATH is WSL's
  const git = async (dir: string, args: readonly string[]): Promise<string | null> => {
    const r = await $.process.run(['git', '-C', dir, ...args], { timeoutMs: 5000 }).catch(() => null)
    return r === null || r.exitCode !== 0 ? null : r.stdout
  }
  const isTree = async (dir: string): Promise<boolean> =>
    (await git(dir, ['rev-parse', '--is-inside-work-tree']))?.trim() === 'true'
  const row = async (dir: string, name: string): Promise<GitRow> => {
    const [branch, status, log] = await Promise.all([
      git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']),
      git(dir, ['status', '--porcelain']),
      git(dir, ['log', `--since=@${Math.floor(since / 1000)}`, '--oneline']),
    ])
    return { name, branch: branch?.trim() ?? '', dirty: countLines(status ?? ''), commits: countLines(log ?? '') }
  }
  if (await isTree(root)) return formatGitDelta([await row(root, '.')])
  // as the shell's `"$root"/*/` did: folders (or links to them) not starting with a dot, in name order
  const entries = await $.fs.list(root).catch(() => [])
  const names = entries
    .filter(e => (e.kind === 'dir' || e.isLink) && !e.name.startsWith('.'))
    .map(e => e.name)
    .sort()
  const trees = await Promise.all(names.map(async n => ((await isTree(joinPath(root, n))) ? n : null)))
  const repos = trees.filter((n): n is string => n !== null).slice(0, GIT_SUBREPOS_MAX)
  return formatGitDelta(await Promise.all(repos.map(n => row(joinPath(root, n), n))))
}
