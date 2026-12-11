// The note-recall mod's $.state contract: one value per session, held by the host, so a reload keeps it.

/** A pick ready for the session: the text the next main tool call or prompt carries, and its notes. */
export type NoteRecallPending = {
  /** The pick's id in the shared log; its delivery is logged under it. */
  id: string
  /** The owner prompt it answers, in order: a newer pick replaces an older one still waiting. */
  seq: number
  text: string
  /** Vault-relative note paths without `.md`. */
  paths: string[]
}

export type NoteRecallSession = {
  /** Owner prompts seen in this session; each pick carries its number. */
  seq: number
  pending: NoteRecallPending | null
  /** Notes already handed to this session: never picked again. */
  delivered: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'note-recall': { session: NoteRecallSession }
  }
}
