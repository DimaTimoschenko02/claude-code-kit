# Mode 1 — recon

Inventory what the project already has, before reading a single session. Without this the audit "discovers"
things that were solved months ago, and — worse — cannot tell a missing rule from a rule that failed.

## Run

First, whether what already exists works — the inventory below says what is there, not whether it does:

```bash
node .claude/skills/chat-audit/lib/effect.mjs --project <dir>
```

One row per ledger change (`type:"change"` lines, see `land.md`), then one per artifact changed in git without a
line — liveness since its latest change. Carry the rows into the inventory: `dead`, `no-effect`, `harmful` and
`decaying` are findings before any session is read; `untested` (a guard that never fired since) is never cited as
working; `unmeasurable` rows are listed so the user can add a signal or accept them on faith.

Then everything recorded as «check later» — before any session is read, without the owner having to remember it:

```bash
node .claude/skills/chat-audit/lib/deferred.mjs --project <dir> --out <run>/deferred.json
```

It reads the ledger's pending and deferred findings plus every source in `deferred.sources` of the project config
(a debt block, «Not done» sections of past audit notes, method gaps, cards with a check date, open infra cases, lenses
never run). One item each: source, recorded, due, how to check, last decision; flags `overdue`, `no-date`, `no-check`.
Every `overdue` item gets a result in this run's gate — done, dropped, or a new due with a check — never silence:
a ledger item through a `deferred-result` line (`land.md`), any other in its own source. Sources the project keeps
«check later» in but the config does not list are a finding of item И.

```bash
node .claude/skills/chat-audit/lib/discover.mjs config --project <dir>
```

Returns config dirs, the memory locations it found, and the infra inventory: skills, hooks, agents, rules,
commands, instruction files with their heading list, and the hook registrations in `settings.json`.

## Read it for four things

**1. What exists.** Skills, hooks, agents, rules by name. You are not reading their contents yet — the names
and the headings of instruction files are enough to recognize "this ground is covered" later.

**2. Where memory lives, and whether it lives at all.** `discover.mjs` reports every candidate it finds:
`.claude/memory/`, a symlink pointing into a vault, a directory inside the transcript folder, a `.remember`
plugin dir, or nothing. All of these occur in real setups; assume none of them.

- Multiple locations → ask which is durable memory. Do not guess.
- No memory anywhere → that is finding #1 of this audit, and `memory-audit.md` becomes "propose starting one".

**3. What the instructions already promise.** Read the headings of `CLAUDE.md` / `AGENTS.md` — the section list,
not the prose. A heading is enough to know a topic is claimed. During analysis, a finding that lands on a
claimed topic is reclassified: not "missing rule" but "rule exists and did not hold", which is the more
serious of the two and needs a different fix (form, placement or enforcement — not more words).

**4. Which guardrails are live.** Hooks registered in `settings.json` with their events and matchers. This is
the map you check the `friction` lens against.

## Output of this mode

A compact inventory, kept for the rest of the run:

```
skills:   <names>
hooks:    <names + events>
agents:   <names>
rules:    <names>
memory:   <path> (<n> files) | none found
effect:   <n> changes — works <n> · decaying <ids> · dead <ids> · no-effect <ids> · harmful <ids> · untested <ids> · unmeasurable <n>
deferred: <n> items in <k> sources — overdue <n> · no date <n> · no check <n>
claimed:  <headings of CLAUDE.md / AGENTS.md>
```

A collector (`memory-recall.mjs`, `analyze.mjs`, `effect.mjs`, `deferred.mjs`) that exits non-zero or prints an empty result stops the run:
fix the cause, never continue with a blank section. `effect.mjs` prints its denominators — ledger lines, unique ids, duplicate
copies skipped, measured, no signal, unsupported metric — quote those, not one total.

Then go to `select.md`.

## Do not

- Do not read every skill body. Names now; bodies only when a specific finding lands on a specific skill.
- Do not treat an empty inventory as an error. A bare project is a legitimate subject — it just means most
  findings will be "this does not exist yet" rather than "this misfires".
