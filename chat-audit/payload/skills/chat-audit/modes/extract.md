# Mode 3 — extract

Turn the selected sessions into a slice small enough for agents to read whole.

## Run all three

```bash
node .claude/skills/chat-audit/lib/extract.mjs --project <dir> --sessions-file <run>/sessions.txt --out .claude/state/chat-audit/slice.json --summary
node .claude/skills/chat-audit/lib/analyze.mjs --project <dir> --sessions-file <run>/sessions.txt --json > .claude/state/chat-audit/freq.json
node .claude/skills/chat-audit/lib/agents.mjs  --project <dir> --sessions-file <run>/sessions.txt --json > .claude/state/chat-audit/agents.json
```

When the project's `.claude/chat-audit.config.json` lists `extractors`, run each one too, into the run folder, as its
header says: they hold the lens only that project has (a task's path from card to prod), and a finding about it is
unmeasurable without them.

Use the same event window for each project extractor and verify it in the output. Compare the extension's
actual IDs with the manifest before combining counts. Report additional or omitted evidence separately.
Missing spawn records do not rule out child logs.

- **`extract.mjs`** — per session: user turns with timestamps and uuids (the anchors), turns flagged as
  corrections, interruptions, compactions, tool errors, agent spawns, skill invocations, hook firings,
  long turns, files touched, repeated commands.
  Codex rollouts slice into the same shape (`source: "codex"`). Each slice says who started it (`launchedBy`,
  `launch`); keep the initial brief in `agentPrompts` and verify attribution of later human turns.
- **`analyze.mjs`** — across Claude sessions: tool and binary frequencies, commands repeated 3+ times, retries
  (same command within 3 steps), code written inline from scratch, failures, files re-read across sessions,
  guardrail blocks and classifier denials.
- **`agents.mjs`** — available Claude child logs for the full selected sessions: duration, tool calls, tool errors by
  class, the longest silent gap and where it fell, watchdog stalls, and user interruptions. Error classes: the
  command's own failure (exit code, command not found, not found, glob no match); a hook block, named by its hook
  (`<name> (mod)` for a mod's guard, `unnamed` when a hook denies through JSON alone); Claude Code's own refusals
  (worktree isolation, worktree switch refused, sleep blocked, tool unavailable, input validation, outside working
  dirs); tool-level errors (edit mismatch, read-before-edit, read too large, unknown skill, permission, timeout,
  external service for MCP / browser / web); `other` is what none of these name — a large `other` means a new
  class to add to `classifyError`. Totals include agent-hours, error rate, hook blocks per hook, and agents that
  ran on the main session's model because none was set explicitly.

## What each signal means

Check `coverage` by client, version and launcher. Compare selected, read, usable, excluded and in-progress
cases. Use known denominators for usage. An unavailable metric is unknown. Claude-only tables and Codex
observations must stay separate. Distinguish requested calls, confirmed responses, activity and costs of
linked children. Never add the same child twice. Locate actions on `modelTrace`; unknown settings stay unknown.

Use interruptions, repeated commands, gaps, tool failures, compactions, inherited models, file opens and
skill loads to **sample** a request. Check the next action, actual output and independent evidence. A retry
after new input or a successful alternative can be appropriate. A session span does not measure active work.
Use explicit wait and completion events, and leave unexplained intervals unassigned. Record the event cutoff
when analyzing part of a long session. Whole-session counters are context only in that case.

## Anchors

Every user turn in the slice carries `ts` and `uuid`, and every session its id. These are the anchors that make
findings checkable. Pass them through analysis untouched — a finding whose anchor cannot be resolved back to a
real turn does not survive `land.md`.

## Redaction

All three scripts route their output through `.claude/skills/chat-audit/lib/scrub.mjs`. It removes private keys, provider tokens, JWTs, auth
headers, credentials in URLs, secret-shaped assignments, one-time codes and long opaque blobs. Do not disable
it and do not paste raw transcript text around it — the report gets written into memory and committed.

If a needed quote looks like it contains a credential, cite the anchor and describe the content instead of
quoting it.

## Output of this mode

`slice.json` + `freq.json` + `agents.json` on disk, and the counts stated in one line. Then go to `analyze.md`.
