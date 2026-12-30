// The report-check mod's $.state contract: which agent runs it sent back and is waiting to see again, which runs
// already handed their report back, and the note waiting to ride on a second report that still breaks a rule. Held by
// the host, so a hot reload of the module keeps it.

/** A run sent back once: what it broke and how its report came. */
export type Bounce = {
  rules: ('stub' | 'unchecked' | 'slot')[]
  via: 'handback' | 'stop'
  /** When it was sent back (ms since the epoch). */
  at: number
}

/** One line of the log (`~/.claude/state/report-check/log.jsonl`). */
export type LogRow = {
  ts: string
  session: string
  agent: string
  agentId: string
  via: 'handback' | 'stop'
  phase: 'first' | 'second'
  rule: 'stub' | 'unchecked' | 'slot' | null
  kind: string | null
  bounced: boolean
  /** Second report only: whether the rule it was sent back for no longer holds. */
  fixed?: boolean
  /** Second report whose rule still holds: whether the note naming the gap went to the caller with the report. */
  noted?: boolean
  lines?: string[]
  len: number
  /** Background shells running when a turn ended (SubagentStop only). */
  bgShells?: number
}

/** A second report that still breaks a rule: the note for its caller and the log rows written once it is delivered. */
export type PendingNote = {
  text: string
  rows: LogRow[]
  /** When the second report was checked (ms since the epoch). */
  at: number
}

export type ReportCheckRuns = {
  /** By agent id; bounded, oldest dropped. */
  bounced: Record<string, Bounce>
  /** The session's own id once its turn-end as a named agent went through, and agent ids whose hand-back did: the SubagentStop that follows it carries no report. Bounded. */
  handedBack: string[]
  /** By agent id: notes waiting for the run's `agent.report`. Bounded; a stale one is logged undelivered. */
  notes: Record<string, PendingNote>
}

declare module 'claude-code' {
  interface PluginState {
    'report-check': { runs: ReportCheckRuns }
  }
}
