# Mode 2 — select

Choose which sessions get read, and agree the cost before spending it.

## Before bulk reads

Use existing inventory or a bounded estimate for the budget. Account for both clients, both machines,
special sources, reader and verification costs. Keep running work distinct from completed tasks.
After approval use `--write-sessions <run>/sessions.txt` and the same manifest for all readers.

## Run

```bash
node .claude/skills/chat-audit/lib/discover.mjs sessions --project <dir> [--days N] [--grep <regex>] [--scope exact|subtree|all] [--include-auto] [--by user|agent] [--no-codex]
```

One line per session: start time, size, user-turn count, full id, auto-title, branch. Sorted newest first.
Sessions under 2 KB are dropped as aborted. Automatic security-review sessions (the review hook's own diff
prompt as the first user turn — on a project with that hook, most of its sessions) are dropped too, with the
excluded count printed; they are not chats a human had, so pull them back with `--include-auto` only when one
is actually the subject.

Each line says who started the session: `user`, or `agent·<how>` — a background task, a timer-run agent, a headless
`claude -p`, `codex exec`. An agent's session opens with its brief in the user role, so its first "user" turn is
the agent's words, not the user's; the user can still join later. Pick agent sessions to audit how agents work,
and separate later human input from the opener. Codex chats in the project are listed too (`codex`), because the user chats there as
well; `--no-codex` hides them. The rules behind the label are in `lib/origin.mjs`.

Scope matters when a project has worktrees or sub-repos: `exact` is the directory itself, `subtree` (default)
includes everything under it, `all` is every session on the machine.

## Pick

Follow the horizon from intake:

- **Topic named** ("only the physics sessions") → `--grep` over titles and branches, then show what matched and
  what the filter excluded. A user who names a topic usually knows something you don't; honor it, but say what
  fell outside so they can correct the filter.
- **Days given** → `--days N`, filters session starts. Add `--overlap` for ongoing work and bound the events separately. Use launch metadata for authorship.
- **Nothing given** → propose the last 14 days capped at the config's `max_sessions`, show the list, let them
  strike entries.

**Always exclude the current session by default** (`--exclude <sessionId>`). It is still being written, and it
contains this skill's own instructions — an agent reading it will dutifully "find" problems in the audit you are
running right now. Use the full current thread ID. Other sessions may write later. Include it only if the user explicitly asks.

## State the budget before running anything

```
selected: <n> sessions · <total> MB · <date range>
excluded: <n> (current session, background jobs, outside horizon)
extract:  ~<n> KB slice   →  <n> agents on <model>
```

Estimate slice size from prior runs. Reconcile the actual cost against the budget and split into batches if needed. When you drop something to fit, say which ones and why — a silent cap reads as full coverage.

Wait for confirmation on the number when the user is present. If they said "decide for me" in intake, state the
budget anyway and proceed.

## Output of this mode

The confirmed session file list. Then go to `extract.md`.

## Do not

- Do not select by size alone. The biggest session is often a long grind on one problem; three small ones from
  different days usually carry more distinct signal.
- Do not silently include sidechains. Sub-agent turns are separate — the extractor counts them apart and they
  answer a different question ("what did the agents do") than the main thread.
