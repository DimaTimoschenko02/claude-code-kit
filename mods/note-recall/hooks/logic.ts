// Pure parts of note-recall: who a prompt is from, what the shared module's CLI answers (checked, it is another
// process's output), and the session's bookkeeping of picks waiting and notes already given. Nothing here calls `$`.

import type { ModelTextBlock, PromptSubmitInput, SessionMessage } from 'claude-code'
import type { NoteRecallPending, NoteRecallSession } from '../types'

export const INITIAL: NoteRecallSession = { seq: 0, pending: null, delivered: [] }

export const norm = (v: Partial<NoteRecallSession> | undefined): NoteRecallSession => ({ ...INITIAL, ...(v ?? {}) })

/** The shared module's whole run (catalog, prompt, reply, log) may take this long before the pick is dropped. */
export const PREPARE_TIMEOUT_MS = 20_000
export const MODEL_TIMEOUT_MS = 30_000
export const MAX_REPLY_TOKENS = 300

/** The owner typed it (terminal or phone): not a notification, a peer, a plugin, a command or a hidden prompt. */
export function isOwnerPrompt(e: Pick<PromptSubmitInput, 'command' | 'isMeta' | 'origin' | 'text'>): boolean {
  if (e.command !== undefined || e.isMeta === true) return false
  if (e.origin.kind !== 'composer' && e.origin.kind !== 'bridge') return false
  return e.text.trim() !== ''
}

/** Transcript rows read for the last turn: enough for a long turn's texts, cheap to read. */
export const TURN_ROWS = 60
const TURN_CAP = 4000

/**
 * The session's last turn as the owner read it: the assistant's texts since his previous message. A short «мы же
 * решили» answers it, so its end carries the topic the pick needs. The prompt being picked for, if the transcript
 * already holds it, is skipped.
 */
export function lastTurnText(rows: readonly SessionMessage[], prompt: string): string {
  const texts: string[] = []
  let i = rows.length - 1
  while (i >= 0 && rows[i]?.role === 'user' && (rows[i]?.text.trim() === prompt.trim() || rows[i]?.text.trim() === '')) i -= 1
  for (; i >= 0; i -= 1) {
    const row = rows[i]
    if (row === undefined) continue
    const isOwner = row.role === 'user' && row.text.trim() !== '' && (row.toolResults ?? []).length === 0
    if (isOwner) break
    if (row.role === 'assistant' && row.text.trim() !== '') texts.unshift(row.text)
  }
  return texts.join('\n').slice(-TURN_CAP)
}

/** `~/x` with the home folder; a path without `~` as it is. */
export function expandHome(p: string, home: string | undefined): string {
  if (!p.startsWith('~')) return p
  if (home === undefined || home === '') return ''
  return `${home.replace(/[\\/]+$/, '')}${p.slice(1)}`
}

export type Prepared = {
  project: string
  system: string
  blocks: ModelTextBlock[]
  entries: { path: string; description: string }[]
  catalogMs: number
  hash: string
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** `prepare`'s answer, or null: no pick for this prompt (no project, relay) or an answer of the wrong shape. */
export function parsePrepared(stdout: string): Prepared | null {
  const v = parseJson(stdout)
  if (!isRecord(v)) return null
  const { project, system, blocks, entries, catalogMs, hash } = v
  if (typeof project !== 'string' || typeof system !== 'string' || typeof hash !== 'string') return null
  if (!Array.isArray(blocks) || !Array.isArray(entries) || entries.length === 0) return null
  const okBlocks = blocks.filter((b): b is { text: string; cache?: boolean } => isRecord(b) && typeof b.text === 'string')
  if (okBlocks.length !== blocks.length) return null
  return {
    project,
    system,
    blocks: okBlocks.map(b => (b.cache === true ? { text: b.text, cache: true } : { text: b.text })),
    entries: entries.filter(isRecord).map(e => ({ path: String(e.path ?? ''), description: String(e.description ?? '') })),
    catalogMs: typeof catalogMs === 'number' ? catalogMs : 0,
    hash,
  }
}

export type Finished = { id: string; paths: string[]; text: string | null }

/** `finish`'s answer: the pick's id, its notes and the text to hand over (null when it picked none). */
export function parseFinished(stdout: string): Finished | null {
  const v = parseJson(stdout)
  if (!isRecord(v) || typeof v.id !== 'string' || !Array.isArray(v.picks)) return null
  const paths = v.picks.filter(isRecord).map(p => String(p.path ?? '')).filter(p => p !== '')
  const text = typeof v.text === 'string' && v.text.trim() !== '' ? v.text : null
  return { id: v.id, paths, text }
}

/** A ready pick waits for delivery; a newer prompt's pick replaces an older one still waiting, never the reverse. */
export function offer(s: NoteRecallSession, p: NoteRecallPending): NoteRecallSession {
  if (s.pending !== null && s.pending.seq > p.seq) return s
  // the catalog already left out what was given; a pick that raced a delivery and names only given notes is dropped
  if (p.paths.every(x => s.delivered.includes(x))) return s
  return { ...s, pending: p }
}

/** The waiting pick taken for delivery, its notes now given. */
export function take(s: NoteRecallSession): { state: NoteRecallSession; pending: NoteRecallPending | null } {
  const p = s.pending
  if (p === null) return { state: s, pending: null }
  return { state: { ...s, pending: null, delivered: [...new Set([...s.delivered, ...p.paths])] }, pending: p }
}
