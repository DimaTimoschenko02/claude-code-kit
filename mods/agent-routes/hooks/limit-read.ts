// Reads Codex's own rollouts for limit.ts. `$` is only env, fs and clock here, so bin/codex-limit.mjs runs the same
// reading outside the engine, over node:fs.
import type { EngineInterface } from 'claude-code'

import { codexState, DAYS_MAX, FILES_MAX, parseTail, TAIL_BYTES, TAIL_MORE_BYTES, type CodexState } from './limit'

type Engine = Pick<EngineInterface, 'env' | 'fs' | 'clock'>

/** HOME is unset in the Claude process on Windows; USERPROFILE is its home there. */
export async function homeDir($: Engine): Promise<string | undefined> {
  const home = (await $.env.get('HOME').catch(() => undefined)) || (await $.env.get('USERPROFILE').catch(() => undefined))
  return home ? home.replace(/\\/g, '/').replace(/\/+$/, '') : undefined
}

/** `$CODEX_HOME`, else `~/.codex`; undefined without either. */
export async function codexBase($: Engine): Promise<string | undefined> {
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
export async function readCodexState($: Engine, log: (text: string) => void = () => {}): Promise<CodexState> {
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
    log(`codex limit read failed: ${String(err)}`)
    return { kind: 'unknown' }
  }
}
