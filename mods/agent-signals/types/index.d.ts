// The agent-signals mod's $.state contract, held by the host so a hot reload of the module keeps it: the
// single-flight claim of the background catcher run, the count of main turns, and the agent reports caught since the
// last run. The cursor and the open windows live in a file per session under ~/.claude/state/agent-signals/, which
// survives a restart and a resume.

/** One agent run's report as `agent.report` passed it, kept until the next run reads it. */
export type Report = {
  agentId: string
  type: string
  status: string
  /** Clipped to the window's result cap. */
  text: string
  /** The main turn count when it arrived. */
  at: number
  /** Of a stopped run: the report it had handed in before the stop, from its own transcript; the run adds it. */
  handed?: string
}

export type AgentSignalsRun = {
  /** When the run in flight started (ms since the epoch); null when none. A claim older than STALE_MS is taken over. */
  startedAt: number | null
  /** A reply ended while a run was in flight: one more run follows it. */
  dirty: boolean
  /** Main turns ended in this process (`turn.complete` without an agent id). */
  turnSeq: number
  /** Reports of agent runs (`agent.report`, for the main thread) the next run has not read yet; bounded. */
  reports: Report[]
}

declare module 'claude-code' {
  interface PluginState {
    'agent-signals': { run: AgentSignalsRun }
  }
}
