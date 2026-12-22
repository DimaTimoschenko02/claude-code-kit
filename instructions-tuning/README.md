# instructions-tuning

A skill for editing the files an agent reads to decide how to behave — plus a
**determinism hook (skill-gate)** that makes the agent actually invoke that skill
before touching those files.

- **Skill:** `instructions-tuning` — tuned for current (Claude 5 generation) models,
  which fail from too much instruction more often than too little. Diagnoses *why* an
  instruction fails — conflict between layers, stale old-model crutch, bloat, or one of
  seven failure types — and picks the form that fixes it, judgement-in-prose first,
  hook last. A folder, not one file: `skill-files.md` (descriptions as triggers,
  splitting by situation, gotchas, near-miss trigger checks), `agent-files.md`
  (subagent definitions: routing description, frontmatter, agents that learn),
  `audit.md` (whole-surface sweep built on `/doctor prompt-audit`), `tool-holes.md`
  (fix the *class*, not the instance) and `bash-hooks.md` (nine rules derived from
  real hook misfires). Its own frontmatter hook, `scripts/frontmatter-check.mjs`
  (PostToolUse, live once the skill is invoked), checks every edited SKILL.md and
  agent definition the way Claude Code reads it.
- **Gate:** `skill-gate-guard.sh` (PreToolUse Write|Edit|Bash) — blocks an edit to a
  *governed* path until its owner skill was invoked **this context window**. Pure
  prose is advisory; the gate is the deterministic backstop for "must invoke first".
- **Advance hint** (node engine, `skill-gate-guard.mjs`): the first Bash command that opens or lists a path of a zone
  passes with one context line naming the skill, so the session loads it before the write instead of being refused.
  Once per session or subagent, skill and compaction; silent for agents without Write/Edit and for a path the command
  only mentions (a commit message, a grep pattern). State: `.claude/state/skill-gate-hint/`.
- **Config-driven:** which paths require which skill is a per-project JSON map. The
  hook is generic — it can gate any skill, not only `instructions-tuning`.
- **Portability:** drops into any project (plain git repo or notes vault). Requires `jq`.

Claude Code and native Codex use the same gate. Claude injects an agent's declared `skills:`;
the Codex bridge instead sets `CODEX_COMPAT=1` and logs verified full skill reads for each agent.
In Codex mode a declaration alone does not unlock the gate; the agent's own read must be logged.

---

## Why the gate exists

The recurring failure: the agent edits an instruction file (CLAUDE.md, a SKILL.md,
a convention) **without first invoking the owner skill**, even when a rule says to —
then rationalizes the skip ("the skill is already loaded"). Advisory prose doesn't
hold under that pressure. Per the skill's own matrix this is a *determinism failure*
→ the right form is a hook, not stronger wording. skill-gate is that hook.

It is keyed to the **context-reset boundary**, not per-edit: a skill's text persists
across turns, so one invocation per window is enough — but `/compact` summarizes the
skill text out of context, so a pre-compact invocation no longer counts and the gate
asks for a fresh one. (Per-turn enforcement is both overkill and unworkable — tool
results are recorded as user turns, so a "last user message" boundary would drift.)

## Requirements

- `bash`, `jq` (≥1.6). `node` for the frontmatter check (YAML reader js-yaml vendored in `scripts/vendor/`, MIT, nothing to install); a session that
  edits a SKILL.md or an agent definition without `node` or without the script is told so, never passed silently.
- Windows: **Git for Windows** (Git Bash). Clone with `git` (don't download the ZIP).

## Install

```bash
git clone <this-repo> claude-code-kit
cd claude-code-kit/instructions-tuning
./install.sh /path/to/your/project      # or: ./install.sh   (from inside the target)
```

- Re-run any time to upgrade. Your `skill-gate.config.json` and state are preserved.
- Report installed vs package version: `./install.sh --check /path/to/project`.

### Global skill (optional)

By default the skill installs project-local (`.claude/skills/instructions-tuning/`).
To share one copy across projects, also copy it to `~/.claude/skills/instructions-tuning/`
— the hooks and config stay per-project regardless.

### Editing the skill without drift (`--link`)

A copied skill drifts: you tune it in the field, the package stays at the version
someone last exported by hand, and months later the two have to be merged. If you
keep this repo checked out, install with `--link` instead:

```bash
./install.sh --link /path/to/project   # the skill becomes a symlink into payload/, the gate a shim
```

The symlink is added to the project's `.gitignore`, and `.claude/hooks/skill-gate-guard.sh` becomes a small
tracked shim that runs `payload/hooks/skill-gate-guard.sh` from this clone, passing the project's own
`_lib/hook-log.sh` (if it has one) in `SKILL_GATE_LOG`. So `git pull` here updates the skill and the gate in every
linked project, and a clone of a shared repo on a machine without the kit gets no gate rather than a broken hook.

For the **global** skill, link it directly — don't point the installer at `~`, or it
will also register hooks in your global `settings.json`:

```bash
ln -sfn "$PWD/payload/skills/instructions-tuning" ~/.claude/skills/instructions-tuning
```

Now there is exactly one copy on disk — the one under version control. Tuning the
skill mid-task edits the repo, and `git status` shows it the same day; all that's
left is to commit. Trade-offs worth knowing:

- One skill for every project — project differences go in `.claude/rules/`, not in a
  forked SKILL.md. That's the point, but it is a real constraint.
- The link is absolute; moving the clone breaks it (re-run `--link`).
- Linking over a skill that already differs from the package is **refused**, so
  in-place edits can't be silently discarded — port them into `payload/` first, or
  pass `--force` to drop them deliberately.
- `skill-invocation-log.sh` is still copied, and an existing one is kept: the package ships a standalone
  logger while cc-learning-log ships an `_lib`-based one, and that difference is intentional.

## What gets installed

```
<project>/.claude/
├── skills/instructions-tuning/          # the skill folder (package-managed): SKILL.md + situation files
├── hooks/
│   ├── skill-gate-guard.sh               # PreToolUse[Write|Edit|Bash] — the gate (Bash: _lib/bash-write-targets.py)
│   └── skill-invocation-log.sh           # PostToolUse[Skill] — records invocations
├── skill-gate.config.json                # YOUR path->skill gates (commit this; edit it)
└── state/skill-invocations.jsonl         # per-machine, gitignored
```

Side effects: registers the two hooks in `.claude/settings.json` (idempotent atomic
merge); appends a `# >>> instructions-tuning >>>` block to `.gitignore` for `.claude/state/`.

## Configure the gates

`.claude/skill-gate.config.json` — a `gates` array. Each entry maps a path to the
skill that must be invoked before editing it. `path_prefix` matches a directory
(string prefix of the project-relative path); `path_exact` matches one file. The first matching entry decides.
`except_agents` (optional, a list of subagent names) lets those agents write the path without the skill — for an
agent whose own definition says what it may write there, e.g. a coder adding its deviation lines to a spec.

```json
{
  "gates": [
    { "path_prefix": ".claude/skills/", "skill": "instructions-tuning" },
    { "path_prefix": ".claude/hooks/",  "skill": "instructions-tuning" },
    { "path_exact":  "CLAUDE.md",       "skill": "instructions-tuning" },
    { "path_prefix": "tasks/",          "skill": "task" }
  ]
}
```

- First matching gate wins.
- A `skill` name need not ship in this package — point a gate at any project-local
  skill (e.g. `task`). The gate only checks that `/skill` was invoked; it doesn't
  load it.
- No config file, or no gate matches → nothing is blocked (fail-open).

## How a block looks

Editing a governed path with no fresh invocation → the Write/Edit is denied with:

```
🚧 skill-gate: editing ".claude/skills/foo/SKILL.md" requires the owner skill
/instructions-tuning, but /instructions-tuning has not been invoked since the
last context reset (session start or /compact). Invoke /instructions-tuning FIRST,
then retry the edit.
```

Invoke the named skill, then redo the edit — it passes.

## Fail-open by design

The gate blocks **only when it can prove** the required skill was not invoked since
the boundary. Any missing input — no transcript, no log, unparseable config,
`jq` absent, a forked `claude -p` (`CCLL_INACTIVE=1`) — exits 0 and allows the edit.
It never blocks on uncertainty.

## Shared logger

`skill-invocation-log.sh` is also shipped by **cc-learning-log** (its classifier reads
the same `skill-invocations.jsonl` to attribute behaviors). The jsonl schema +
location are the shared contract; the two implementations emit identical records.
The installer keeps an existing copy rather than clobbering it, so install order
doesn't matter and the two packages coexist.

## Uninstall

```bash
./uninstall.sh /path/to/project            # remove the gate hook + its entry; keep skill, config, logger
./uninstall.sh /path/to/project --purge    # also remove skill, config, version, gitignore block, logger (if we added it)
```
