// The report-check mod's $.state contract: which agent runs it sent back and is waiting to see again, and which runs
// already handed their report back. Held by the host, so a hot reload of the module keeps it.

/** A run sent back once: what it broke and how its report came. */
export type Bounce = {
  rules: ('stub' | 'unchecked')[]
  via: 'handback' | 'stop'
  /** When it was sent back (ms since the epoch). */
  at: number
}

export type ReportCheckRuns = {
  /** By agent id; bounded, oldest dropped. */
  bounced: Record<string, Bounce>
  /** Agent ids whose hand-back went through: the SubagentStop that follows it carries no report. Bounded. */
  handedBack: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'report-check': { runs: ReportCheckRuns }
  }
}
