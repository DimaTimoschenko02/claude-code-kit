"""Skill-gate behavior after compaction, against either engine.

Run from the kit root: python3 -B -m unittest discover -s instructions-tuning/test
Repeat with SKILL_GATE_IMPL=node for the Node engine.
"""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor

HOOKS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "payload", "hooks")
# SKILL_GATE_IMPL=node runs the same cases against the node port (skill-gate-guard.mjs).
GATE_CMD = (["node", os.path.join(HOOKS, "skill-gate-guard.mjs")] if os.environ.get("SKILL_GATE_IMPL") == "node"
            else [shutil.which("bash") or "bash", os.path.join(HOOKS, "skill-gate-guard.sh")])
SID = "s-1"
SKILL_CUT_MARKER = "[... skill content truncated for compaction; use Read on the skill path if you need the full text]"


def entry(ts, **kw):
    return json.dumps({"timestamp": ts, **kw}, separators=(",", ":"))


def compact(ts):
    return entry(ts, type="user", isCompactSummary=True, message={"content": "summary"})


def skills(ts, *named):
    return entry(ts, type="attachment",
                 attachment={"type": "invoked_skills", "skills": [{"name": name, "content": content}
                                                                  for name, content in named]})


class Gate(unittest.TestCase):
    def run_gate(self, transcript_lines, invocations, agent_id=None, agent_type=None, agents=None,
                 agent_lines=(), agent_invocations=(), agent_file=True, codex=False, bom=False,
                 gates=None, home_file=None):
        with tempfile.TemporaryDirectory() as root:
            os.makedirs(os.path.join(root, ".claude", "state"))
            os.makedirs(os.path.join(root, ".claude", "agents"))
            for fname, fm in (agents or {}).items():
                with open(os.path.join(root, ".claude", "agents", fname), "w") as f:
                    f.write("---\n" + fm + "\n---\n\nbody\n")
            with open(os.path.join(root, ".claude", "skill-gate.config.json"), "w") as f:
                json.dump({"gates": gates or [{"path_prefix": "brain/", "skill": "vault-write"}]}, f)
            with open(os.path.join(root, ".claude", "state", "skill-invocations.jsonl"), "w") as f:
                for ts in invocations:
                    f.write(json.dumps({"skill": "vault-write", "ts": ts, "session_id": SID}) + "\n")
                for ts in agent_invocations:
                    f.write(json.dumps({"skill": "vault-write", "ts": ts, "session_id": SID, "agent_id": agent_id}) + "\n")
            transcript = os.path.join(root, SID + ".jsonl")
            with open(transcript, "w") as f:
                f.write("\n".join([entry("2026-10-11T10:00:00.000Z", type="user")] + transcript_lines) + "\n")
            if agent_id and agent_file:
                # Claude Code's layout: <project-dir>/<session_id>/subagents/agent-<agent_id>.jsonl
                sub = os.path.join(root, SID, "subagents")
                os.makedirs(sub)
                with open(os.path.join(sub, "agent-" + agent_id + ".jsonl"), "w") as f:
                    f.write("\n".join([entry("2026-10-11T10:30:00.000Z", type="user")] + list(agent_lines)) + "\n")
            home = tempfile.mkdtemp()  # a home outside the project, as on a real machine
            target = os.path.join(home, *home_file) if home_file else os.path.join(root, "brain", "n.md")
            payload = {"tool_name": "Write", "tool_input": {"file_path": target},
                       "transcript_path": transcript, "cwd": root, "session_id": SID}
            if agent_id:
                payload["agent_id"] = agent_id
            if agent_type:
                payload["agent_type"] = agent_type
            env = {k: v for k, v in os.environ.items()
                   if k not in ("CLAUDE_PROJECT_DIR", "SKILL_GATE_LOG", "CODEX_COMPAT")}
            env["HOME"] = home if home_file else root
            if codex:
                env["CODEX_COMPAT"] = "1"
            stdin = ("﻿" if bom else "") + json.dumps(payload)
            return subprocess.run(GATE_CMD, input=stdin.encode("utf-8"), capture_output=True,
                                  env=env).returncode

    def test_gate_path_from_home_matches_on_this_machine(self):
        # `~/vault/` in the config must govern <home>/vault on Windows and on a Mac alike (audit 2026-11-10: Mac-absolute
        # entries never matched on Windows, so edits there went ungated).
        gates = [{"path_prefix": "~/vault/", "skill": "vault-write"}]
        self.assertEqual(self.run_gate([], [], gates=gates, home_file=("vault", "n.md")), 2)
        self.assertEqual(self.run_gate([], [], gates=gates, home_file=("other", "n.md")), 0)

    def test_skill_loaded_after_compaction_passes(self):
        self.assertEqual(self.run_gate([compact("2026-10-11T12:00:00.000Z")], ["2026-10-11T12:05:00.000Z"]), 0)

    def test_compaction_without_reattachment_still_resets(self):
        self.assertEqual(self.run_gate([compact("2026-10-11T12:00:00.000Z")], ["2026-10-11T11:00:00.000Z"]), 2)

    def test_payload_with_a_bom_still_resets(self):
        # A writer that prefixes a UTF-8 BOM (.NET, PowerShell) must not turn a deny into a fail-open.
        self.assertEqual(self.run_gate([compact("2026-10-11T12:00:00.000Z")], ["2026-10-11T11:00:00.000Z"], bom=True), 2)

    def test_reattached_whole_after_compaction_passes(self):
        for size in (1083, 21950, 43000):
            with self.subTest(size=size):
                lines = [compact("2026-10-11T12:00:00.000Z"),
                         skills("2026-10-11T12:00:00.000Z", ("vault-write", "x" * size))]
                self.assertEqual(self.run_gate(lines, ["2026-10-11T11:00:00.000Z"]), 0)

    def test_reattached_under_scoped_name_passes(self):
        lines = [compact("2026-10-11T12:00:00.000Z"),
                 skills("2026-10-11T12:00:00.000Z", ("pricehub:task", "x" * 21950))]
        self.assertEqual(self.run_gate(lines, [], gates=[{"path_prefix": "brain/", "skill": "task"}]), 0)

    def test_reattached_text_ending_in_the_cut_marker_resets(self):
        # The 2.1.341 transcript suffix is verbatim. The preceding skill text is redacted.
        suffix = "\n\n" + SKILL_CUT_MARKER
        for size in (20000, 1000):
            with self.subTest(size=size):
                content = "x" * (size - len(suffix)) + suffix
                lines = [compact("2026-10-11T12:00:00.000Z"),
                         skills("2026-10-11T12:00:00.000Z", ("vault-write", content))]
                self.assertEqual(self.run_gate(lines, ["2026-10-11T11:00:00.000Z"]), 2)

    def test_reattached_text_quoting_the_cut_marker_passes(self):
        content = "From an older transcript:\n\n" + SKILL_CUT_MARKER + "\n\n" + "x" * 21950
        lines = [compact("2026-10-11T12:00:00.000Z"),
                 skills("2026-10-11T12:00:00.000Z", ("vault-write", content))]
        self.assertEqual(self.run_gate(lines, ["2026-10-11T11:00:00.000Z"]), 0)

    def test_reattached_skill_without_text_does_not_count(self):
        for fields in ({}, {"content": ""}, {"content": None}, {"content": 42}):
            with self.subTest(fields=fields):
                lines = [compact("2026-10-11T12:00:00.000Z"),
                         entry("2026-10-11T12:00:00.000Z", type="attachment", attachment={
                             "type": "invoked_skills", "skills": [{"name": "vault-write", **fields}],
                         })]
                self.assertEqual(self.run_gate(lines, ["2026-10-11T11:00:00.000Z"]), 2)

    def test_attachment_from_an_earlier_compaction_does_not_count(self):
        lines = [compact("2026-10-11T11:30:00.000Z"), skills("2026-10-11T11:30:00.000Z", ("vault-write", "x" * 1083)),
                 compact("2026-10-11T12:00:00.000Z")]
        self.assertEqual(self.run_gate(lines, ["2026-10-11T11:00:00.000Z"]), 2)

    def test_subagent_does_not_inherit_the_main_attachment(self):
        lines = [compact("2026-10-11T12:00:00.000Z"), skills("2026-10-11T12:00:00.000Z", ("vault-write", "x" * 1083))]
        self.assertEqual(self.run_gate(lines, [], agent_id="a-1"), 2)


    # A subagent whose definition preloads the skill (`skills:`) has its text from the start; no Skill call is logged.
    def test_subagent_with_the_skill_preloaded_passes(self):
        agents = {"coder.md": "name: coder\nmodel: opus\nskills:\n  - vault-write"}
        self.assertEqual(self.run_gate([], [], agent_id="a-1", agent_type="coder", agents=agents), 0)

    def test_preload_inline_list_and_scoped_name_pass(self):
        agents = {"x.md": "name: coder\nskills: [pricehub:vault-write, other]"}
        self.assertEqual(self.run_gate([], [], agent_id="a-1", agent_type="coder", agents=agents), 0)

    def test_codex_agent_definition_does_not_prove_a_skill_was_loaded(self):
        for declaration in ("skills:\n  - vault-write", "skills: [pricehub:vault-write, other]"):
            with self.subTest(declaration=declaration):
                agents = {"coder.md": "name: coder\n" + declaration}
                self.assertEqual(self.run_gate([], [], agent_id="a-1", agent_type="coder",
                                               agents=agents, codex=True), 2)

    def test_codex_agent_passes_after_its_verified_skill_read(self):
        agents = {"coder.md": "name: coder\nskills:\n  - vault-write"}
        self.assertEqual(self.run_gate([], [], agent_id="a-1", agent_type="coder", agents=agents,
                                       agent_invocations=["2026-10-11T11:00:00.000Z"], codex=True), 0)

    def test_codex_agent_cannot_use_its_parents_skill_read(self):
        agents = {"coder.md": "name: coder\nskills:\n  - vault-write"}
        self.assertEqual(self.run_gate([], ["2026-10-11T11:00:00.000Z"], agent_id="a-1",
                                       agent_type="coder", agents=agents, codex=True), 2)

    # A gate's `except_agents` lets that agent write the path without the owner skill (a coder's «Отклонения» lines
    # in a spec, MIND-76); the main session and any other agent stay gated.
    def test_agent_named_in_except_agents_passes_others_are_gated(self):
        gates = [{"path_prefix": "brain/", "skill": "vault-write", "except_agents": ["coder"]}]
        self.assertEqual(self.run_gate([], [], agent_id="a-1", agent_type="coder", gates=gates), 0)
        self.assertEqual(self.run_gate([], [], agent_id="a-1", agent_type="reviewer", gates=gates), 2)
        self.assertEqual(self.run_gate([], [], gates=gates), 2)

    def test_subagent_preloading_another_skill_is_denied(self):
        agents = {"coder.md": "name: coder\nskills:\n  - code-style"}
        self.assertEqual(self.run_gate([], [], agent_id="a-1", agent_type="coder", agents=agents), 2)

    def test_preload_is_found_by_name_not_by_another_agent(self):
        agents = {"reader.md": "name: reader\nskills:\n  - vault-write", "coder.md": "name: coder"}
        self.assertEqual(self.run_gate([], [], agent_id="a-1", agent_type="coder", agents=agents), 2)


    # Inside a subagent `transcript_path` is the parent's transcript. The parent's compaction left the subagent's context
    # alone, yet the gate re-locked it: 41 of 51 coder blocks, 09–23.10, hit a coder that had loaded the skill.
    def test_parent_compaction_does_not_reset_a_subagent(self):
        self.assertEqual(self.run_gate([compact("2026-10-11T12:00:00.000Z")], [], agent_id="a-1",
                                       agent_invocations=["2026-10-11T11:00:00.000Z"]), 0)

    def test_subagent_own_compaction_resets(self):
        self.assertEqual(self.run_gate([], [], agent_id="a-1", agent_lines=[compact("2026-10-11T12:00:00.000Z")],
                                       agent_invocations=["2026-10-11T11:00:00.000Z"]), 2)

    def test_subagent_own_reattachment_passes(self):
        lines = [compact("2026-10-11T12:00:00.000Z"), skills("2026-10-11T12:00:00.000Z", ("vault-write", "x" * 1083))]
        self.assertEqual(self.run_gate([], [], agent_id="a-1", agent_lines=lines,
                                       agent_invocations=["2026-10-11T11:00:00.000Z"]), 0)

    def test_subagent_load_before_its_start_does_not_count(self):
        self.assertEqual(self.run_gate([], [], agent_id="a-1", agent_invocations=["2026-10-11T10:10:00.000Z"]), 2)

    def test_subagent_without_its_transcript_fails_open(self):
        self.assertEqual(self.run_gate([compact("2026-10-11T12:00:00.000Z")], [], agent_id="a-1", agent_file=False), 0)


@unittest.skipUnless(shutil.which("node"), "the advance hint is the node engine's")
class AdvanceHint(unittest.TestCase):
    """The first Bash command that opens a path of a zone names its skill; the refusal of a write stays."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = tmp.name
        for d in ("state", "agents"):
            os.makedirs(os.path.join(self.root, ".claude", d))
        self.write(".claude/skill-gate.config.json", json.dumps({"gates": [
            {"path_prefix": "brain/", "skill": "vault-write"}, {"path_prefix": "rules/", "skill": "rules-write"},
            {"path_prefix": "cards/", "skill": "card-write", "except_agents": ["helper"]}]}))
        self.write(".claude/state/skill-invocations.jsonl", "")
        self.transcript = os.path.join(self.root, SID + ".jsonl")
        self.write(SID + ".jsonl", entry("2026-10-11T10:00:00.000Z", type="user") + "\n")

    def write(self, rel, text, mode="w"):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, mode) as f:
            f.write(text)

    def load(self, skill, ts, **kw):
        self.write(".claude/state/skill-invocations.jsonl",
                   json.dumps({"skill": skill, "ts": ts, "session_id": SID, **kw}) + "\n", "a")

    def call(self, command=None, tool="Bash", tool_input=None, **kw):
        payload = {"tool_name": tool, "tool_input": tool_input or {"command": command},
                   "transcript_path": self.transcript, "cwd": self.root, "session_id": SID, **kw}
        env = {k: v for k, v in os.environ.items() if k not in ("CLAUDE_PROJECT_DIR", "SKILL_GATE_LOG", "CODEX_COMPAT")}
        env["HOME"] = self.root
        run = subprocess.run(["node", os.path.join(HOOKS, "skill-gate-guard.mjs")], env=env, capture_output=True,
                             input=json.dumps(payload).encode("utf-8"))
        self.assertEqual(run.stderr == b"", run.returncode == 0, run.stderr)
        out = run.stdout.decode("utf-8")
        return run.returncode, json.loads(out)["hookSpecificOutput"]["additionalContext"] if out else ""

    def agent(self, atype, definition=None):
        if definition:
            self.write(f".claude/agents/{atype}.md", f"---\nname: {atype}\n{definition}\n---\nbody\n")
        self.write(f"{SID}/subagents/agent-a1.jsonl", entry("2026-10-11T10:30:00.000Z", type="user") + "\n")
        return {"agent_id": "a1", "agent_type": atype}

    def test_first_read_names_the_skill_once(self):
        code, hint = self.call("cat brain/a.md | head -20")
        self.assertEqual(code, 0)
        self.assertIn('skill: "vault-write"', hint)
        self.assertEqual(self.call("grep -n x brain/b.md"), (0, ""))

    def test_the_zone_folder_itself_opens_the_zone(self):
        self.assertIn("vault-write", self.call("ls brain")[1])

    def test_a_command_over_two_zones_names_both_and_each_once(self):
        hint = self.call("cat brain/a.md rules/b.md")[1]
        self.assertIn("vault-write", hint)
        self.assertIn("rules-write", hint)
        self.assertEqual(self.call("cat rules/b.md"), (0, ""))

    def test_a_write_is_refused_before_and_after_the_hint(self):
        self.assertEqual(self.call("sed -i s/a/b/ brain/a.md")[0], 2)
        self.assertIn("vault-write", self.call("cat brain/a.md")[1])
        self.assertEqual(self.call("cat brain/a.md && echo x >> brain/a.md")[0], 2)
        self.assertEqual(self.call(tool="Write", tool_input={"file_path": os.path.join(self.root, "brain/new.md")})[0], 2)

    def test_mentions_are_silent(self):
        for command in ("git commit -m 'move brain/a.md'", "grep -rn 'brain/a.md' src", "echo brain/a.md",
                        "node run.mjs <<'EOF'\ncat brain/a.md\nEOF", "cat src/a.md", "ls brainstorm"):
            self.assertEqual(self.call(command), (0, ""), command)
        self.assertIn("vault-write", self.call("cat brain/a.md")[1])

    def test_loaded_skill_is_not_named(self):
        self.load("vault-write", "2026-10-11T10:05:00.000Z")
        self.assertEqual(self.call("cat brain/a.md"), (0, ""))

    def test_after_a_compaction_it_is_named_again_once(self):
        self.assertIn("vault-write", self.call("cat brain/a.md")[1])
        for ts in ("2026-10-11T12:00:00.000Z", "2026-10-11T14:00:00.000Z"):
            self.write(SID + ".jsonl", compact(ts) + "\n" + entry(ts, type="user") + "\n", "a")
            self.assertIn("vault-write", self.call("cat brain/a.md")[1])
            self.assertEqual(self.call("cat brain/a.md"), (0, ""))

    def test_loaded_at_first_and_lost_in_a_compaction(self):
        self.load("vault-write", "2026-10-11T10:05:00.000Z")
        self.assertEqual(self.call("cat brain/a.md"), (0, ""))
        self.write(SID + ".jsonl", compact("2026-10-11T12:00:00.000Z") + "\n", "a")
        self.assertIn("vault-write", self.call("cat brain/a.md")[1])

    def test_named_by_the_projects_own_read_notice(self):
        self.write(f".claude/state/skill-gate-hint/{SID}.json", '["main:vault-write"]')
        self.assertEqual(self.call("cat brain/a.md"), (0, ""))
        self.assertIn("rules-write", self.call("cat rules/a.md")[1])

    def test_a_subagent_that_can_write_is_told_apart_from_the_session(self):
        self.assertIn("vault-write", self.call("cat brain/a.md")[1])
        fixer = self.agent("fixer", "tools: Read, Edit, Bash")
        self.assertIn("vault-write", self.call("cat brain/a.md", **fixer)[1])
        self.assertEqual(self.call("cat brain/a.md", **fixer), (0, ""))

    def test_subagents_that_only_read_hear_nothing(self):
        for atype, definition in (("Explore", None), ("reader", "tools: Read, Bash"), ("lister", "tools:\n  - Read\n  - Bash"),
                                  ("banned", "disallowedTools: Edit, Write, NotebookEdit")):
            self.assertEqual(self.call("cat brain/a.md", **self.agent(atype, definition)), (0, ""), atype)

    def test_an_agent_the_gate_exempts_hears_nothing(self):
        self.assertEqual(self.call("cat cards/a.md", **self.agent("helper", "tools: Edit")), (0, ""))

    def test_parallel_calls_of_one_batch_speak_once(self):
        with ThreadPoolExecutor(6) as pool:
            hints = [h for _, h in pool.map(self.call, ["cat brain/a.md"] * 6) if h]
        self.assertEqual(len(hints), 1)


if __name__ == "__main__":
    unittest.main()
