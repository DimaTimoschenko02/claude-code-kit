// note-recall: when the owner writes, the session gets the 0-3 project memory notes that hold what is already decided
// or known about the topic, without the owner waiting. The prompt goes in at once; in the background the shared module
// (`lib`, a Node CLI the Codex hook imports too) builds the project's catalog and the prompt, Haiku answers through
// the session's own client ($.model.complete: no CLI start, the catalog prefix cached), the module parses and logs the
// pick, and the next main tool call (or the next prompt, if the turn made none) carries the notes, once each.
//
// Only the owner's own prompts start a pick (terminal or phone), never a notification, a peer, a plugin or a command,
// and a subagent's tool calls never carry one.

import type { EngineInterface, Register } from 'claude-code'
import { atom, read, update } from 'claude-code'
import type { NoteRecallSession } from '../types'
import {
  INITIAL,
  MAX_REPLY_TOKENS,
  MODEL_TIMEOUT_MS,
  PREPARE_TIMEOUT_MS,
  expandHome,
  isOwnerPrompt,
  lastTurnText,
  TURN_ROWS,
  norm,
  offer,
  parseFinished,
  parsePrepared,
  take,
} from './logic'

const SESSION = atom({ plugin: 'note-recall', key: 'session' } as const, INITIAL)

type Config = { lib: string; model: string }

const change = ($: EngineInterface, fn: (v: NoteRecallSession) => NoteRecallSession): Promise<NoteRecallSession> =>
  update($, SESSION, v => fn(norm(v)))

const debug = ($: EngineInterface, text: string): void => $.ui.log(`note-recall: ${text}`, { to: 'debug' })

async function home($: EngineInterface): Promise<string | undefined> {
  const [h, profile] = await Promise.all([$.env.get('HOME').catch(() => undefined), $.env.get('USERPROFILE').catch(() => undefined)])
  return h !== undefined && h !== '' ? h : profile
}

async function runLib($: EngineInterface, lib: string, command: string, input: unknown): Promise<string | null> {
  const r = await $.process.run(['node', lib, command], { stdin: JSON.stringify(input), timeoutMs: PREPARE_TIMEOUT_MS })
  if (r.exitCode !== 0) {
    debug($, `${command} exit ${r.exitCode}: ${r.stderr.slice(0, 200)}`)
    return null
  }
  return r.stdout
}

/** One pick, in the background: catalog and prompt from the module, Haiku, then the module's parse and log. */
async function pick($: EngineInterface, c: Config, text: string, seq: number): Promise<void> {
  const lib = expandHome(c.lib, await home($))
  if (lib === '') return
  const [cwd, session, s, rows] = await Promise.all([
    $.session.cwd(),
    $.session.id(),
    read($, SESSION),
    $.session.messages({ last: TURN_ROWS }).catch(() => []),
  ])
  const before = Array.isArray(rows) ? lastTurnText(rows, text) : ''
  const prepared = parsePrepared((await runLib($, lib, 'prepare', { cwd, prompt: text, before, skip: norm(s).delivered })) ?? '')
  if (prepared === null) return
  const t0 = await $.clock.now()
  const r = await $.model.complete({
    model: c.model,
    system: prepared.system,
    prompt: prepared.blocks,
    maxTokens: MAX_REPLY_TOKENS,
    timeoutMs: MODEL_TIMEOUT_MS,
  })
  const latencyMs = (await $.clock.now()) - t0
  const usage = r.isAnswered
    ? {
        input: r.usage.input_tokens,
        output: r.usage.output_tokens,
        cacheRead: r.usage.cache_read_input_tokens,
        cacheWrite: r.usage.cache_creation_input_tokens,
      }
    : null
  const finished = parseFinished(
    (await runLib($, lib, 'finish', {
      prepared,
      reply: r.isAnswered ? r.text : '',
      latencyMs: latencyMs + prepared.catalogMs,
      usage,
      session,
      agent: 'claude',
      error: r.isAnswered ? null : r.reason,
    })) ?? '',
  )
  if (finished === null || finished.text === null) return
  const ready = { id: finished.id, seq, text: finished.text, paths: finished.paths }
  await change($, v => offer(v, ready))
}

/** The waiting pick, taken once; its delivery logged in the background. */
async function deliver($: EngineInterface, c: Config, via: 'tool' | 'prompt'): Promise<string | null> {
  const s = norm(await read($, SESSION))
  if (s.pending === null) return null
  const out = { text: null as string | null, id: '' }
  await change($, v => {
    const t = take(v)
    out.text = t.pending?.text ?? null
    out.id = t.pending?.id ?? ''
    return t.state
  })
  if (out.text === null) return null
  const id = out.id
  $.clock.after(0, () => void logDelivered($, c, id, via))
  return out.text
}

async function logDelivered($: EngineInterface, c: Config, id: string, via: 'tool' | 'prompt'): Promise<void> {
  try {
    const lib = expandHome(c.lib, await home($))
    if (lib !== '') await runLib($, lib, 'delivered', { id, session: await $.session.id(), via, agent: 'claude' })
  } catch (err) {
    debug($, `delivery not logged: ${String(err).slice(0, 120)}`)
  }
}

async function pickSafely($: EngineInterface, c: Config, text: string, seq: number): Promise<void> {
  try {
    await pick($, c, text, seq)
  } catch (err) {
    // an instance gone by a reload refuses `$`; a missing node or module only costs this pick
    try {
      debug($, `pick failed: ${String(err).slice(0, 200)}`)
    } catch {
      // nothing left to log to
    }
  }
}

export const register: Register = (on, options) => {
  const c: Config = {
    lib: typeof options.lib === 'string' ? options.lib.trim() : '',
    model: typeof options.model === 'string' && options.model.trim() !== '' ? options.model.trim() : 'haiku',
  }
  if (c.lib === '') return

  on('session.end', async ($, e, next) => {
    await update($, SESSION, () => INITIAL).catch(() => null)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    let input = e
    try {
      // a pick still waiting (the last turn made no tool call) goes with this prompt
      const text = await deliver($, c, 'prompt')
      if (text !== null) input = { ...e, context: [...(e.context ?? []), text] }
      if (isOwnerPrompt(e)) {
        const s = await change($, v => ({ ...v, seq: v.seq + 1 }))
        const seq = s.seq
        // a timer, not this dispatch: the prompt never waits for the pick
        $.clock.after(0, () => void pickSafely($, c, e.text, seq))
      }
    } catch (err) {
      debug($, `prompt: ${String(err).slice(0, 120)}`)
    }
    return next(input)
  })

  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId !== undefined || r.deny !== undefined) return r
    try {
      const text = await deliver($, c, 'tool')
      return text === null ? r : { ...r, context: [...(r.context ?? []), text] }
    } catch {
      return r
    }
  })
}
