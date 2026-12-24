// chat-audit :: origin — who started a session and who wrote a turn: the user, or an agent / script on their behalf.
//
// An agent-launched session opens with the agent's brief written in the user role; read as the user's words it
// fakes statements, corrections and "the user's" work. Later turns in it can still be the user (they attach to a
// background session and talk), so only the opener is the agent's.
//
// Claude Code — read from the transcript itself, because job state (~/.claude/jobs) is removed with `claude rm`:
//   entrypoint sdk-* without origin.kind "human"   headless `claude -p` / SDK run                    → agent
//   agent-setting "claude"                          the agents view's default agent, opened by hand  → user
//   agent-setting <other>                           a named agent run (`--agent duty` from a timer)   → agent
//   agent-name before the first prompt, no setting  `claude --bg -n <name> "<prompt>"` from a command → agent
//     (a name that comes after it is a title: the desktop app gives one to every chat, /rename to any session;
//     in a terminal session it still counts, because some `claude --bg` runs are named late)
//   first prompt sent by a program (turnAuthor)     a desktop session another session started, or a
//                                                   `claude -p` that inherited the desktop entrypoint → agent
//   anything else                                   interactive terminal, IDE, phone / Remote Control → user
// Known miss: a user who types `claude --bg -n x "..."` in a terminal reads as agent, and so does a background chat of
// theirs that got a name later: its records are the same as those of an agent's run named late.
//
// Codex — session_meta.payload: originator "codex_exec" is a prompt delegated by another session; a thread spawned
// by another thread (thread_source "subagent" / source.subagent) is a sub-agent; a thread an app thread opened with
// create_thread (thread_source "agent_created_thread") starts from that thread's brief, whatever its originator says.
// Phone, terminal and app threads the user opened are theirs.

import fs from 'node:fs';

export const UI_AGENT = 'claude';   // what the agents view starts when no agent name is typed

/** The text of a user record without the <system-reminder> blocks the harness and the desktop app put around the words. */
export function promptText(o) {
  const c = o.message?.content;
  const text = typeof c === 'string' ? c
    : Array.isArray(c) ? c.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n') : '';
  return text.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/g, '').trim();
}

/**
 * Who wrote a user-role text record, by its own fields — the text cannot tell a typed turn from a brief:
 *   'user'     typed by the human
 *   'program'  a prompt with no human behind it: `claude -p`, a brief from another session, an event of the desktop app
 *   'harness'  a notification, a message of another session, a compaction summary
 *   null       the record does not say (an older transcript, the echo of a slash command) — go by its text
 */
export function turnAuthor(o) {
  if (o.isMeta || o.isCompactSummary) return 'harness';
  if (o.origin?.kind) return o.origin.kind === 'human' ? 'user' : 'harness';
  return o.promptSource === 'sdk' || o.hostSaysNotTyped ? 'program' : null;
}

/** facts: { entrypoint, humanOrigin, agentSetting, agentName, programOpened } from the first records of a Claude transcript. */
export function claudeLaunch({ entrypoint = null, humanOrigin = false, agentSetting = null, agentName = null, programOpened = false } = {}) {
  if (/^sdk/.test(entrypoint || '') && !humanOrigin) return { by: 'agent', how: 'headless' };
  if (agentSetting) return agentSetting === UI_AGENT ? { by: 'user', how: 'agents-view' } : { by: 'agent', how: `agent=${agentSetting}` };
  if (agentName) return { by: 'agent', how: 'bg-command' };
  if (programOpened && entrypoint === 'claude-desktop') return { by: 'agent', how: 'desktop-session' };
  if (/^sdk/.test(entrypoint || '')) return { by: 'user', how: 'remote' };
  return { by: 'user', how: entrypoint || 'unknown' };
}

/** meta: session_meta.payload of a Codex rollout. */
export function codexLaunch(meta = {}) {
  const originator = meta?.originator || 'unknown';
  if (originator === 'codex_exec') return { by: 'agent', how: 'codex-exec' };
  if (meta?.thread_source === 'subagent' || (meta?.source && typeof meta.source === 'object' && meta.source.subagent)) return { by: 'agent', how: 'codex-subagent' };
  if (meta?.thread_source === 'agent_created_thread') return { by: 'agent', how: 'codex-thread' };
  // the desktop app runs exec prompts and scheduled automations under originator "Codex Desktop"
  if (meta?.source === 'exec') return { by: 'agent', how: 'codex-exec' };
  if (meta?.thread_source === 'automation') return { by: 'agent', how: 'codex-automation' };
  return { by: 'user', how: originator };
}

/** Feed parsed Claude records in order (the head is enough); `facts` is then ready for claudeLaunch. */
export function claudeFactsCollector() {
  const facts = { entrypoint: null, humanOrigin: false, agentSetting: null, agentName: null, programOpened: false };
  let prompted = false;
  return {
    facts,
    take(o) {
      if (o.type === 'agent-setting' && o.agentSetting) facts.agentSetting = o.agentSetting;
      else if (o.type === 'agent-name' && o.agentName) {
        if (!prompted || facts.entrypoint === 'cli') facts.agentName ??= o.agentName;
      }
      else if (o.type === 'user') {
        facts.entrypoint ??= o.entrypoint || null;
        // any human-labelled turn: a meta record can come first and carries no origin
        if (o.origin?.kind === 'human') facts.humanOrigin = true;
        if (!prompted && !o.isMeta && !o.isSidechain && promptText(o)) {
          prompted = true;
          facts.programOpened = turnAuthor(o) === 'program';
        }
      }
    },
  };
}

/** claudeLaunch from the head of a transcript: the launch records come before the first reply. */
export function claudeLaunchOfFile(file, headBytes = 262144) {
  const fd = fs.openSync(file, 'r');
  let text;
  try {
    const buf = Buffer.alloc(headBytes);
    text = buf.subarray(0, fs.readSync(fd, buf, 0, headBytes, 0)).toString('utf8');
  } finally { fs.closeSync(fd); }
  const col = claudeFactsCollector();
  for (const line of text.split('\n')) {
    if (!/"type":"(user|agent-setting|agent-name)"/.test(line.slice(0, 400)) && !line.includes('"type":"user"')) continue;
    try { col.take(JSON.parse(line)); } catch { /* the cut last line */ }
  }
  return claudeLaunch(col.facts);
}
