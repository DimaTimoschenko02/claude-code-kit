# Mode 5 — memory audit

The other half of the picture. Analysis asks *what went wrong in the sessions*; this asks *what the project
knows but never wrote down, and what it wrote down that is no longer true.*

When no durable memory exists, check whether any reusable fact needed to survive and where it could travel.

## Four checks

**1. Learned and not written.** From the slice: facts established in a session that never reached memory or
instructions. Strongest signals — files re-read across sessions (`analyze.mjs` → `rereadFiles`), the same
question answered more than once, the same investigation repeated. Each is a candidate memory entry, and the
cost is already measured: the turns spent re-deriving it.

**2. Written and rotten.**

```bash
node .claude/skills/chat-audit/lib/memory-drift.mjs --project <dir> [--roots <dir,dir>]
```

Anchors resolve against every code root: the project's repos, the repos under its workspace (an ancestor whose
`.claude` is the project's own) and the project's `.claude/`. The first output line says how many anchors each root
resolved. Memory that documents code elsewhere — a repo that is no sibling, a plain folder of scripts — needs that
place passed in `--roots`; otherwise every anchor into it reads as `missing-file`. A run where most `high` findings
point into one place that exists is a missing root, not rot.

Reports memory anchors that no longer resolve, by severity:

- `high` — `line-out-of-range`, `missing-file`: the code moved. The claim next to the anchor is suspect.
- `medium` — `missing-commit`: a referenced commit is gone (squashed, rebased, or a deleted branch).
- `low` — `missing-symbol`: hidden by default; a weak heuristic that also trips on external APIs, DB objects
  and ordinary prose in backticks. Pass `--all` only when hunting specifically.

Report `high` findings with the surrounding claim, not just the anchor — the anchor is the symptom, the claim
is what the user has to judge.

**3. Delivery and use.** Use `lib/memory-recall.mjs --project <dir> --sessions-file <run>/sessions.txt --json`
for leads. Trace a decision from origin through storage and delivery to the action and its result. Check
whether it still applied and whether the card, prompt, code or another source already delivered it. An open
does not establish use. A missing open does not establish loss. Include a successful handoff as a control.

**4. Recurrence.** Compare the actual defect, rule version, deployment and eligible cases before and after.
Distinguish a missing fact, a retrieval failure, misunderstanding, supersession and insufficient evidence.
Choose the remedy that addresses the cause. Do not automate a judgment based on recurrence alone.

## Output of this mode

Findings in the same shape as `analyze.md`, tagged `source: memory`. Then go to `land.md`.

## Do not

- Do not rewrite memory here. This mode reports; `land.md` proposes; the user decides.
- Do not report every `low` drift finding. They are hidden by default for a reason — a wall of weak signals
  buries the few precise ones.
- Do not treat a scratch day-log as durable memory. `discover.mjs` labels those `remember-plugin`, and
  `memory-drift.mjs` skips them unless asked; their anchors are supposed to rot.
