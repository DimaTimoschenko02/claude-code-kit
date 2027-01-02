# chat-audit

Audit your own Claude Code and Codex sessions to find how the work could go better — friction, repeated manual work,
knowledge that never got written down, rules that exist but never fire.

Tier-2 package: a skill (router + 7 modes), dependency-free Node collectors, and one advisory hook.

## The problem it solves

Ask Claude *"re-read the last chats and find where things could have been faster"* and you get two vague
bullets. The sessions are full of material; the request has no goal, no lens and no destination, so there is
nothing to aim at. And gigabytes of `.jsonl` cannot be read by eye — so the model skims and generalizes.

This package fixes both halves:

- **Intake is mandatory.** Before any reading: what improves, which failure mode we hunt, which sessions, and
  what a finding becomes (skill? hook? memory? a line in CLAUDE.md?). Three questions maximum, each with a
  proposed answer, and a "decide for me" escape that records its assumptions.
- **Extraction is deterministic.** Node scripts turn transcripts into a slice roughly 1% of raw size — a 2.4 MB
  session becomes ~17 KB. Agents read the slice, never the raw files.

## Install

```bash
git clone https://github.com/DimaTimoschenko02/claude-code-kit
cd claude-code-kit/chat-audit
./install.sh /path/to/your/project      # or: ./install.sh   (current dir)
./install.sh --check /path/to/project   # installed vs package version
```

Requires `node` (runtime; 22.15+ to read Codex logs, which Codex packs with zstd after a week) and `jq` (install only). Works on any OS Claude Code runs on — nothing is
platform-specific and no path is hardcoded.

Then just ask, in your own words: *"пройдись по последним чатам, где я тебя дёргал по одному и тому же"*, or
*"what did I have to repeat this week"*. The hook routes it into the skill.

## Shared coverage log

For a shared Mind vault, `node lib/runs.mjs record --project <id> --audit <name> --items <ids> --lenses <names>`
adds one completed run to `.claude/state/chat-audit/runs.jsonl` in `MIND_VAULT` (default `~/mind`).
Pass comma-separated coverage, omitting empty lists, and optionally `--report <path>`. Use
`--all-mandatory` if the run covered every mandatory item in the catalogue. The machine ID comes from
the vault's `.claude/machines.json`. The command also generates `01 projects/chat-audit/runs.md`.
Run `node lib/runs.mjs refresh` to regenerate it from the log and catalogue, including after a manual merge.

Both commands also write the **lens history**: one generated note per project and lens,
`01 projects/chat-audit/history/<project>/<lens>.md`, from the project's ledger (`--ledger <file>`, else the current
directory's, else the machine's `projectDirs` entry in `machines.json`; plain `refresh` does every project the machine
lists). Each note says what the lens found, what was changed, the effect `effect.mjs` measures on this machine
(`--no-measure` skips the transcript pass), whether the finding came back, and which changes rotted — the class
returned after them — with their lifetime in days. Lines without `lens` go to «без линзы». `analyze.md` reads the
note before the lens runs, so a repeat is reported as one.

## What it looks at

| Signal | Reads as |
|---|---|
| corrections ("no, I meant…", "я же говорил") | the agent's default was wrong there |
| interruptions | it was going somewhere you didn't want |
| commands repeated 3+ times | a script that was never written |
| the same program typed inline twice | a tool waiting to exist |
| retries (same command within 3 steps) | a knowledge gap or a flaky path |
| files re-read across sessions | knowledge that belongs in memory, being re-fetched |
| hook blocks on legitimate work | a guardrail that is too broad |
| skills that exist and never fire | a trigger that doesn't trigger |
| memory anchors that no longer resolve | claims that went stale with the code |

## Findings have a shape

Every finding carries an anchor (session + timestamp + quote), a frequency, a cost, and a class:

- `missing` — nothing covers this ground
- `exists-but-did-not-fire` — a rule covers it and did not engage → the fix is form or enforcement, **never
  another rule**
- `exists-but-too-broad` — a guardrail blocked real work
- `already-solved` — dropped, not reported

Unanchored findings are dropped. Expensive findings get an adversarial second pass whose job is to kill them.

## It proposes; you decide

Nothing is applied without your acceptance, one finding at a time. Every verdict — including rejections — goes
to `.claude/state/chat-audit/ledger.jsonl`, so the next run doesn't re-propose what you already turned down.

## Tools

Usable standalone, without the skill:

```bash
lib/discover.mjs config   --project <dir>   # config dirs, memory locations, infra inventory
lib/discover.mjs sessions --project <dir> --days 14 [--grep RE] [--exclude ID-or-prefix,...] [--scope exact|subtree|all]
lib/extract.mjs  --sessions a.jsonl,b.jsonl --out slice.json --summary [--pairs 1600]
lib/analyze.mjs  --project <dir> --days 21 [--section tools,bash,inline,fails,retries,reads,skills,agents,friction]
lib/memory-drift.mjs --project <dir> [--all]        # anchors: file.ts#symbol (preferred), file.ts:NN, `sha`
lib/memory-recall.mjs --project <dir> [--days N] [--knowledge d1,d2] [--json]  # module worked on vs its knowledge opened
lib/agent-cost.mjs   --sessions a.jsonl,b.jsonl [--per-session] [--json]
lib/tokens.mjs       [--project <dir>|--all|--dirs d1,d2] [--since YYYY-MM-DD] [--until ...] [--top N] [--json out.json]
```

`--pairs N` attaches the agent's reply that preceded each user turn (head + tail, N chars total). A user
message is a reaction to something; without the reply it answers, lenses like "the answer got better but is
still not what I want" or "I write X and the user never reacts" have nothing to read. Off by default — it
roughly doubles the slice.

`agent-cost.mjs` joins `<session>/subagents/agent-*.jsonl` with their `.meta.json` and reports token spend per
subagent type (calls, output, cache read/create, median and max per call) with the main thread as baseline —
the number behind "review agents on a one-line change".

`tokens.mjs` answers "where do the tokens go". On a long-context model almost all tokens are cache reads, so
spend is context size × number of calls, and a chunk costs its size × the calls that re-read it before the next
compaction. The script splits each call's context growth across what was appended since the previous call —
the previous output with exact counts (thinking stays in context), everything else by characters — and
reports that weighted cost by class: tool results per tool, Bash per command, Read per directory, hook output
per hook, startup overhead, post-compaction residue. Also: spend by project, origin (main / subagent type),
model and context-size bucket, cache rebuilds by cause (idle past TTL vs. a changed prefix), and the costliest
sessions. Dollars are API list prices (`lib/model-prices.json`, a row per model version) — a weight, not a bill, on a
subscription. It prints only class names,
command names and session titles, never transcript text.

`discover` finds things rather than assuming them: `CLAUDE_CONFIG_DIR` and sibling configs (dual-account
setups), `projects/` symlinked between accounts, and memory living in `.claude/memory/`, a symlink into a
notes vault, a directory inside the transcript folder, or nowhere at all — all of which occur in real setups.

Everything they print goes through `lib/scrub.mjs`: private keys, provider tokens, JWTs, auth headers,
credentials in URLs, secret-shaped assignments and one-time codes are redacted before they can land in a report
you commit.

## Config

`.claude/chat-audit.config.json`:

```json
{
  "agent_model": "sonnet",        // analysis runs on agents, not your main session
  "default_days": 14,
  "max_sessions": 20,
  "max_slice_kb": 600,
  "exclude_current_session": true, // it's still being written, and it contains the skill's own instructions
  "default_lenses": ["result", "approach", "interaction", "context", "review", "tools"],
  "report_dir": null,             // null -> the memory location discovery found
  "nudge": false,                 // the UserPromptSubmit nudge; off by default since 1.1.0 — it fired on any
                                  // mention of the word "chat-audit"; set true if you want the reminder
  "memory_recall": {              // the `memory` lens; all optional
    "knowledge": ["docs/modules"], // knowledge roots besides the discovered memory
    "skip_dirs": ["tasks"],        // dated folders that are not topic knowledge
    "topics": { "billing": ["memory/payments.md"] } // module -> page, when names do not match
  }
}
```

## Credits

The frequency and drift analysis is a generalized port of three tools built for a private workspace:
`transcript-stats.py`, `hook-friction.py`, `memory-drift.py`.

## Uninstall

```bash
./uninstall.sh /path/to/project [--purge]   # --purge also drops config and ledger
```

## Changes

- **1.17.0** (2026-12-24) — prompts the user's own programs type into a session are not the user's words. Claude Code labels
  them human and typed (a CI watcher waking a session, a task launcher), so 19 of 62 "user turns" of one machine's four days
  were a script's. The machine names their openings in `~/.claude/chat-audit/tool-typed.mjs`, a module that exports
  `isToolTyped(text)` (another place: `$CHAT_AUDIT_TOOL_TYPED`); without it nothing changes. Every reader asks
  `lib/tool-typed.mjs`: such a turn is a brief when it opens the session and is skipped later;
  so is a prompt that Claude Code itself labels as a program's. `codex-log.mjs` got
  `lastWrite(file)`, the date to choose Codex logs by. The test suite passes on Windows.
- **1.16.2** (2026-12-24) — `--since` of `statements.mjs` and `forks.mjs` is the time of the user's turn. Both picked
  sessions by their start, so a chat opened before the window lost every turn made inside it. Now a session is opened if
  its log was written to inside the window (by ctime: Codex on Windows leaves the session's start as the mtime), earlier
  turns are read only as context, and the summary counts the window alone. A `--since` that is not a date is an error.
  `discover.selectSessions` still picks whole sessions by their start: there the session is the unit.
- **1.16.1** (2026-12-24) — a late name still marks an agent's run in a terminal session. 1.16.0 took every name that
  comes after the first prompt for a title, but some `claude --bg` runs are named late, so their briefs read as the
  user's words. The order of the records now decides only outside `cli`.
- **1.16.0** (2026-12-24) — whose turn it is, asked in one place. The Claude desktop app opens a typed turn with a
  `<system-reminder>` block, titles every chat with an `agent-name` record and sends other sessions' briefs in the user
  role. `extract.mjs` and `facts.mjs` dropped the first as service text, `statements.mjs` took the second for
  `claude --bg -n` and threw the chat's first turn away as a brief (`--by user` lost the whole session), and briefs counted
  as the user's words. `origin.mjs` now answers for every reader: `promptText` cuts the blocks, `turnAuthor` reads the
  record's own fields, a name counts as a launch only before the first prompt. On one laptop's whole history `extract.mjs`
  got 25 desktop turns back and lost 173 that were not the user's. `turns=` of `discover.mjs sessions` no longer counts
  notifications and summaries, `effect.mjs` counts typed turns that open with `<pasted_content>`.
- **1.15.0** (2026-12-22) — prices by model version. `tokens.mjs` priced every Opus at 5/25 and took an unknown model for
  Opus; Opus 5.5 costs 4/20 with cache reads at 0.20, so a week came out 1.7× too dear. `model-prices.json` is the one
  table (checked against the public page, date inside), `model-prices.mjs` prices a call by it: both cache writes apart,
  Haiku 5.5 by prompt length. A model without a price is counted in tokens and named, never priced as a relative.
- **1.14.0** (2026-12-22) — packed Codex logs. Codex turns a rollout into `.jsonl.zst` about a week after its last line;
  every reader matched `.jsonl` only, so an audit saw the last week of Codex work and said nothing about the rest (163 of
  1872 sessions of one machine's projects). `codex-log.mjs` is now the one place that lists Codex logs and reads their
  bytes: packed and unpacked copies are one session, a cut log is reported and skipped, a Node without zstd stops the run
  with the version it needs. `bytes` of a packed session is its unpacked size.
- **1.19.1** (2027-01-02) — Mask personal MCP paths in excerpts, titles and command summaries.
  The export scanner detects the same paths in text, Markdown, escaped JSON and nested URLs.
- **1.19.0** (2027-01-02) — Six outcome questions, a dated method review (`lib/method.mjs`) and explicit
  coverage by client. Report proxy trends separately from verified outcomes. Preserve historical lens names.
  Validate full session identities and distinguish nested threads, tool requests, observations and unknowns.
- **1.18.0** (2026-12-28) — `runs.mjs refresh --view-only`: rebuild `runs.md` from the log and catalogue, without
  history notes, transcripts or the lock. Why: the vault autosync ran a full measuring refresh on every change of the
  audit inputs; it outgrew the caller's 2-minute limit, was killed and retried every 30 minutes, about 500 GB of disk
  reads a day, and no history note was updated after 22.12. `--no-measure` does not fit: it replaces measured effects
  in the notes with «не мерили».
- **1.13.0** (2026-12-16) — `deferred.mjs`: every «check later» in one list before recon reads a session — the ledger's
  pending findings plus the places in `deferred.sources` of the config (md sections, dated cards, open infra cases,
  runs.md lenses, effect-watch verdicts), each with due date, check and last decision, flags `overdue` / `no-date` /
  `no-check`. A ledger item closes by an appended `deferred-result` line. Why: one project kept «check at the next audit»
  in 9 places and the audit read 2; the rest came back only when the owner remembered them.
  `effect.mjs` reads `type:"recheck"` lines: a verdict re-taken by hand on the outcome replaces a proxy signal's verdict
  in the table, marked «rechecked <date>». Why: 4 «harmful» and 5 «dead» of one ledger came from signals counting
  something else, and every audit re-reported them.
- **1.12.0** (2026-11-26) — lens history. Every ledger line carries `lens`; `runs.mjs` writes one note per project
  and lens into the vault (found → changed → effect → came back) and marks a change rotted when its class returns,
  with the change's lifetime (`class:"fix-rotted"` lines name it). `effect.mjs` measures numbers, not only regex
  counts: `metric:main-context-p50`, `metric:main-compactions-per-day`, `metric:cache-read-share` over main-session
  calls and `metric:session-start-tokens` over each session's first call, with `signals_extra`, hand baselines keyed by metric and `applied_at` for lines logged after the fact.
  `land.md` makes every accepted fix a change line with a signal; `analyze.md` reads the lens note before dispatch.
  Why: four token audits found the same ~200k context per call, and no fix could be checked.
- **1.11.0** (2026-11-25) — `memory` lens: `memory-recall.mjs` measures, per code module, how many sessions
  that worked on it (with their agents and Codex rollouts) opened its knowledge, which modules have none, which pages
  nobody opened. `memory-audit.md` check 3 runs it instead of guessing; `analyze.md` prices the rate with anchors.
- **1.9.0** (2026-10-03) — `effect.mjs` reads changes from git by itself: every commit touching agent config (the
  project's `.claude/` and `CLAUDE.md`, `~/.claude` as a local repo, the repos behind symlinked skills) is a row,
  one per artifact, checked for liveness — a hook decides (a recorder hook: passes), a skill, agent or tool is used;
  verdict `alive`. A ledger line is now needed only for a behaviour signal. Global changes are measured on every
  project's transcripts; transcripts not written since the window are skipped unread. Tests: `node --test
  chat-audit/test/*.test.mjs`.
- **1.8.0** (2026-10-02) — the skill starts only on an explicit request to run a chat audit: its description no
  longer claims general questions about past sessions, which pulled a one-command question into the full route.
  `install.sh --link` symlinks the skill into this clone (gitignored), so `git pull` updates every linked project.
  The nudge hook writes its decision to the project's hook log when the project has one.
- **1.7.0** (2026-10-02) — works from the global install (`~/.claude/skills/chat-audit/`): the lib path and the
  no-config defaults are spelled out. `scrub.mjs` grows into a detector set with value checks (placeholders, env
  names, paths and code refs are not secrets) and `findSecrets()` for a strict commit gate; `facts.mjs` +
  `extract.mjs --facts` give a memory harvester its slice. Dates out of the mode files, reasons kept.
- **1.6.0** (2026-10-02) — `effect.mjs` verdict `decaying`: a `works` whose gain is gone in the last third of the
  after-window (back at the baseline rate or worse; ≥5 occasions in that third, change ≥3 days old, not for deny
  signals). The window sum hid it. Text signals with a Cyrillic word boundary now match (`extract.mjs`, `scrub.mjs`).
- **1.5.0** (2026-10-02) — `effect.mjs`: did a change to the agent's own infrastructure work. Reads
  `type:"change"` ledger lines (new record type, written by `instructions-tuning` and by `land.md` for applied
  findings), counts each line's signal 7 days before vs since over main and subagent transcripts plus the hook log
  (`.claude/state/hooks/*.jsonl`), and prints a verdict per change; `record` freezes the baseline into the line.
  Dedup by tool_use id / tool_use_id / message id; a deny must be the tool result itself (quotes in reports are
  not), hook test harness calls and the ±2 h authoring window are dropped from action signals, heredoc bodies are
  data. `recon.md` runs it first.
- **1.4.0** (2026-09-23) — `agents.mjs`: new step reading subagent transcripts (`<session>/subagents/**/*.jsonl` +
  `.meta.json`) — duration, tool errors by class, silent gaps, watchdog stalls, interruptions; run by default in
  `extract.md`, sourced by an `agents` lens in `analyze.md`. `analyze.md`: free reader (one agent per shard, no
  lens, proposes candidate lenses) dispatched by default; "a lens names its own sources" rule. `discover.mjs`:
  automatic security-review sessions (the review hook's own prompt) marked `auto` and excluded by default
  (`--include-auto` to include, excluded count printed). `memory-drift.mjs`: `--fail-on high|medium` sets the
  exit code; two `missing-commit` false positives dropped (a session's own short id, a file's magic-number
  signature). `scrub.mjs`: redacts a `user \`x\` / \`password\`` style DB credential (mixed-case alphanumeric
  12+ token after a slash+space) without touching filesystem paths.
- **1.3.0** (2026-09-16) — `tokens.mjs`: token spend attributed to content classes. `agent-cost`: usage is
  counted once per API response (it was summed per content-block line, inflating every figure).
- **1.2.0** (2026-09-06) — `discover`: `--days` filters by session START (mtime is only a pre-filter), `userTurns`
  counts human turns only (tool_result records excluded; the old number was ~10× inflated), `--exclude` accepts
  id prefixes. `extract`: `corrections` → `correctionHints` (regex recall measured at 43%). `memory-drift`:
  `file.ts#symbol` anchors resolved inside the named file (`symbol-not-in-file`). Modes: agents return text,
  never write files; recurrence ≥2 forces a predicate/hook (`recur` in the ledger); `example ?? shape` in
  `analyze` tables.
- **1.1.0** — `extract --pairs`, `agent-cost.mjs`, memory-drift fixes (worktrees, same-basename, `.claude` indexed),
  nudge off by default.
