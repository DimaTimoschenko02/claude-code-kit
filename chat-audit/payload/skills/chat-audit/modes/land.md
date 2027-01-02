# Mode 6 — land

Turn verified findings into changes the user accepts one by one, then record what was said so the next run
starts where this one stopped.

## Present

Ranked list, most valuable first. One block per finding, short enough to decide on without opening anything:

```
[1] <claim in one sentence>
    seen:  <N times across M sessions> · <anchor: session/timestamp>
    form: missing | exists-but-did-not-fire | exists-but-too-broad   (how it looks — never the ledger `class`)
    costs: <what it costs today>
    fix:   <exact change: file, and what it would say>
    →      accept / edit / reject ?
```

Group by destination — memory entries together, instruction edits together, new skills/hooks together. The
user is deciding in batches, not reading a report.

Then the counts: how many findings, how many dropped in verification, what was excluded from the audit and why.
State the coverage honestly — sessions skipped for budget are sessions unexamined, and a silent cap reads as
full coverage when it was not.

## Apply

Only what the user accepted, and only the accepted form of it.

| Destination | Where it goes | Owner skill |
|---|---|---|
| durable fact | the memory location recon found | project's memory convention |
| rule / instruction | `CLAUDE.md`, `AGENTS.md`, `.claude/rules/` | `instructions-tuning` if installed |
| new or changed skill | `.claude/skills/<name>/` | `instructions-tuning` if installed |
| deterministic guarantee | a hook | `hookify` if installed, else write it plainly |
| repeated command / inline code | a script in the project's tools directory | — |

Route changes through the owner. Check whether the prior fix was in force, delivered and applicable.
Record recurrence counts and competing explanations. Automate a deterministic condition when both its
false positives and false negatives are testable. Preserve judgment where the evidence requires it.

## Write the report

Attach the dated method review and per-role contribution. For each promised check distinguish verified,
no eligible cases, missing source and skipped with reason. Do not credit missing or skipped checks.
Keep the evidence that resolved or rejected each claim. Track all due items with a result or a dated next check.

To the memory location from recon, as `audits/<YYYY-MM-DD>-<lens>.md` (or the config's `report_dir`):
goal, horizon, sessions audited, findings with anchors, decisions taken. This is the artifact someone reads in
three months to know what was already looked at.

If the project routes all memory writes through its own skill, use it — do not write around a project's
convention just because this skill has a path.

## Write the ledger

`.claude/state/chat-audit/ledger.jsonl`, one line per finding, whatever the verdict:

```json
{"ts":"<iso>","audit":"<date>-<lens>","lens":"<item id or lens name>","claim":"<one line>","class":"<failure class>","anchor":"<session/ts>","verdict":"accepted|edited|rejected","applied":"<commit, path or null>","recur":<n or 0>}
```

- `lens` — required on every line, findings and changes alike: the mandatory item id as text (`"8"`, `"Ж"`) or the lens
  name (`"result"`, `"interaction"`, `"review"`) from `audit-mandatory-items.md`. A line without it lands in the
  «без линзы» history note, and `runs.mjs` prints how many there are.
- `class_ru` — what the owner reads in the nightly verdict message (effect-watch): the same class in plain Russian, short, in
  the owner's words (what broke, not the mechanism). `effect.mjs record` warns when it is missing.
- `class` — the failure class in one sentence, the same words each time the same problem comes up: the history matches
  returns on class, across lenses (an audit names its own lenses). The form words (missing, exists-but-did-not-fire, recurred, …)
  match nothing: 59 of 90 findings of one project carried a form word here and the history found 0 repeats. `runs.mjs` warns
  when a ledger holds such findings. Optional `class_key` is a short stable slug of the defect, matched first.
- **A fix that rotted** — the class is back after an accepted change — is one finding line in this shape, so every
  project writes it the same way:
  `"class":"fix-rotted","class_was":"<the class it had>","rotted_change":"C-<k>","fix_lived_days":<days from the change to the return>`.
  The history marks that change rotted with this lifetime (mandatory item 20 «Срок жизни правила»); a return nobody
  wrote this way is still caught by lens + class.

- **A finding left for later** (`verdict:"pending"`, or `applied` saying pending/deferred) carries `due` (YYYY-MM-DD) and
  `check` (the command or the count that will say it is done); without them `deferred.mjs` flags it `no-date` / `no-check`.
- **Closing or re-dating a deferred item** of an earlier run is a new line, never an edit of the old one:
  `{"type":"deferred-result","ts":"<iso>","audit":"<audit of the item>","claim":"<its claim, verbatim>","result":"done|dropped|open","due":"<YYYY-MM-DD if open>","check":"<how>","note":"<why>"}`.
  The latest result per audit + claim wins; `done` and `dropped` take the item off the next `deferred.mjs` list.
- **A change whose signal turned out a proxy** — it counts calls a later rule prescribes, or matches words that are not the
  class, or divides by every session — gets its verdict re-taken on the outcome, appended as
  `{"type":"recheck","ts":"<iso>","id":"C-<n>","verdict":"works|no-effect|harmful|dead|retired","measured":"<outcome and its numbers>","proxy":"<why the signal misled>","action":"kept|fixed <commit>|deleted <commit>|moved to <card>"}`.
  `effect.mjs` prints the latest recheck instead of the signal's verdict, marked «rechecked <date>». A harmful or dead
  row is rechecked before it is reverted: the revert is the action of a confirmed verdict, never of a proxy.

This is what keeps the next run from repeating this one. Rejected findings matter most — without them recorded,
the next audit cheerfully proposes the same thing again and the user loses trust in the tool.

Check the ledger at the start of `analyze.md`, write it at the end of this mode. Never rewrite past lines; a
finding that comes back after being rejected is new information, appended, not an edit of the old verdict.

Then record which items and lenses this run covered:
`node "$HOME/.claude/skills/chat-audit/lib/runs.mjs" record --project "<project id>" --audit "<audit id>" --sessions-file <run>/sessions.txt --items "<ids>" --lenses "<names>" --report "<report path>"`
(`--all-mandatory` when every mandatory item ran; omit empty flags). Run it from the project directory: it also
regenerates the project's lens history from the ledger (`--ledger <file>` when the ledger is elsewhere) — one note per
lens with lines, `<MIND_VAULT>/01 projects/chat-audit/history/<project>/<lens>.md`: what was found, what was changed,
the effect measured on this machine, whether the finding came back, which changes rotted and how long they lived. The
notes are generated: fix the ledger and run `runs.mjs refresh`, never edit a note. The project ledger stays on its
machine, while the run log and the notes sync everywhere — they let the reminder say which item has not been checked
for months, and the next run of a lens see what it already advised.

**Give each accepted fix a change line with an outcome check and an observable signal where available.** The commit
alone says only that the artifact changed; `effect.mjs` reads config commits from git and checks the artifact is
alive. A `type:"change"` line — the same line `instructions-tuning` writes on its own edits — adds what liveness
cannot see, whether the behaviour moved. Document the intended outcome and how to verify it even for a manual check.

```json
{"type":"change","id":"C-<n+1>","ts":"<iso>","applied_at":"<iso, when logged after the fact>","lens":"<item id or lens name>","session":"<full id>","kind":"hook-guard|hook-injector|skill|rule|memory|agent|tool|settings",
 "paths":["…"],"commit":"<sha>|null","scope":"project|global","class":"<the failure class, one sentence>","class_ru":"<the same in plain Russian, ≤12 words: what was fixed>","trigger":"<session/ts of the complaint>",
 "supersedes":"C-<k>|null","co_changes":["C-<m>"],
 "signal":{"src":"assistant|user|tool:<Name>[.field]|skill|deny:<hook>|hooklog:<hook>|metric:<name>","re":"<regex>","want":"down|zero|up|present|same","by":0.1}|null,
 "signals_extra":[{"src":"metric:<name>","want":"down|up"}],
 "occasion":{"src":"…","re":"…"}|null,"baseline":null,"verdict":null}
```

`signal` names a line, a tool parameter, a skill load, a hook decision or a number the change should move; sources
and their default occasions are in the header of `lib/effect.mjs`. A number is `metric:<name>`: `want` down|up, `by`
the relative move that counts (default 0.1), more numbers in `signals_extra`, and a number taken by hand (a token
audit's table) as `baseline["<name>"]`. A tokens-lens fix always carries the first three; one aimed at what a
session costs before any work (CLAUDE.md, memory, plugins, tool lists) carries the fourth as its `signal`:

| what | `src` | `want` |
|---|---|---|
| median context of a main-session call | `metric:main-context-p50` | down |
| compactions per day | `metric:main-compactions-per-day` | down |
| cache-read share of input tokens | `metric:cache-read-share` | up |
| median context of a main session's first call | `metric:session-start-tokens` | down |

A hand baseline is the same quantity the metric measures, or `null`: `cache-read-share` is cache-read tokens over all
input tokens (~0.95 in a cached session), not cache read's share of the spend (~0.5) that a token audit's money table
shows. A number from another table makes the verdict a comparison of two different things.

Without a signal use `"signal":null` and report the gap. A fix without outcome evidence stays unmeasured.
For a measurable signal, freeze the baseline before transcript retention expires:
`node .claude/skills/chat-audit/lib/effect.mjs record --id C-<n>`. `record` rewrites only that line.

Compare the previous seven days with the latest seven days since application. Name comparability limits,
minimum sample size and missing occasions. A direction, unchanged rate or observed invocation is a signal
only. A guard can protect correctly even when it stays silent. Validate outcomes on relevant cases before
recommending any action. Preserve historical assessments and append a dated `type: "recheck"` with the same
change id, measured outcome, explanation of the proxy, verdict and action. Record unresolved cases with
the next date and method. Keep signals separate from the role contribution table and the user's decision.

The ledger is under `.claude/state/`, which installs ignore. To keep its history in git, make the state ignores
`.claude/state/**` (a directory pattern cannot be re-included) and put these two lines last in `.gitignore`:
`!.claude/state/**/` and `!.claude/state/chat-audit/ledger.jsonl`.

## Do not

- Do not apply anything the user did not accept, including "obvious" ones.
- Do not delete memory or rules as part of an audit. Propose removal; deletion is its own decision.
- Do not close with a summary of what you did. Close with what the user now has to decide or what changed.
