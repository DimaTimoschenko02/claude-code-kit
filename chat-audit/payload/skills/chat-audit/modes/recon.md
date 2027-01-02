# Mode 1 — recon

Inventory what the project already has, before reading a single session. Without this the audit "discovers"
things that were solved months ago, and — worse — cannot tell a missing rule from a rule that failed.

## Before a broad run

Generate `node .claude/skills/chat-audit/lib/method.mjs --project <dir> > <run>/review.json`.
Read the last report and changed instructions. Compare the models doing the work **and** grading it,
client versions, settings, available tools, event formats and local obligations. Check current official
Anthropic and OpenAI guidance even when model names are unchanged. Record the URL, UTC date visited,
applicable surface and actual recommendation. A public API default does not establish a CLI setting.
Use public model names only when searching. Local obligations still apply.

For each lens choose `keep`, `remeasure`, `historical` or `unavailable`, with the reason and a falsifiable test.
If a disputed instruction might be obsolete, use matched inputs, settings and acceptance criteria with and
without just that instruction. Include a known failure, a successful alternative and uncertain evidence.
Use isolated fixtures for protections. Leave unresolved comparisons open. Record changes since last run
and gaps. Run the same command with `--check <run>/review.json` without redirection. It validates fields
and local versions, not the truth of a source. If sources are unavailable, report that gap and defer
dependent judgments. A new model release alone does not change a rule.

## Prior evidence

Read the inventory below, then go to selection. After budget approval, before dispatch:

```bash
node .claude/skills/chat-audit/lib/effect.mjs --project <dir>
node .claude/skills/chat-audit/lib/deferred.mjs --project <dir> --out <run>/deferred.json
```

Use `--first-run` only for a confirmed new project with no previous ledger. Check the reason for missing
data on existing projects. A change with no observable occasion remains untested. Verify trends on actual
eligible cases before proposing changes. A recorded recheck takes precedence over proxy movement.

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

- Resolve durable destinations from project rules. Ask only for an unresolved choice.
- If none is visible, check other durable sources and establish the impact of any missing knowledge.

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

Follow `select.md` for scope approval. A broken collector blocks claims using it. Resolve the error
or explicitly report the missing source, affected counts and limits. A clean empty result is valid.

## Do not

- Do not read every skill body. Names now; bodies only when a specific finding lands on a specific skill.
- Do not treat an empty inventory as an error. A bare project is a legitimate subject — it just means most
  findings will be "this does not exist yet" rather than "this misfires".
