#!/usr/bin/env node
// PreToolUse(Write|Edit|Bash) — skill-gate, the same gate as skill-gate-guard.sh, in one node process.
//
// Why a second implementation: on Windows (Git Bash) every fork costs ≈0.5 s under load, and the bash gate forks jq a
// dozen times per call, so every Write/Edit/Bash waited 1.5–10 s. This file is a line-for-line port: same config, same
// boundary (later of session start and the last /compact), same compaction re-attachment and subagent rules, same deny
// text and exit 2. Bash targets still come from _lib/bash-write-targets.py (one python start, Bash calls only).
// The transcript is read line by line in 1 MB chunks and only marker lines are parsed: a late session's transcript is
// 10–50 MB, and reading it whole cost about three times its size in memory on every governed write.
// skill-gate-guard.sh stays the reference for what is denied: a rule change lands in both. Tests run both:
//   python3 -B -m unittest discover -s instructions-tuning/test   (SKILL_GATE_IMPL=node runs this file)
//
// The advance hint is this file's own (the bash gate only denies). Two thirds of the refusals of a week were writes
// through Bash by sessions that had opened the zone with cat, grep or ls before: a notice on Read never reached them. So
// the first Bash command that opens or lists a path of a zone whose skill is not loaded passes with one line naming the
// skill; the refusal of a write stays as it was. Once per session (or subagent), skill and compaction — see hintOnce.
//
// Use: the install.sh --link shim runs this file whenever node is on PATH (measured 01.11 on Windows under load: 0.4–0.7 s
// a call against 14–31 s for the bash gate), else the bash gate; or import { skillGate } from a project's own dispatcher.
// SKILL_GATE_LOG (the project's hook-log.sh) -> its twin hook-log.mjs beside it writes the decision line.
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LIB = join(dirname(fileURLToPath(import.meta.url)), '_lib');

/** One spelling for `C:\x`, `C:/x` and `/c/x` (what cygpath -m gives); other paths unchanged. */
export function winPath(p) {
  if (!p || process.platform !== 'win32') return p ?? '';
  let s = String(p).replace(/\\/g, '/');
  const m = /^\/([a-zA-Z])(\/|$)/.exec(s);
  if (m) s = `${m[1].toUpperCase()}:/${s.slice(3)}`;
  return s.replace(/^([a-z]):/, (_, d) => `${d.toUpperCase()}:`);
}

const lines = (text) => String(text ?? '').split('\n');
const parse = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};
const readText = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};

/** A real python: the Microsoft Store stub in WindowsApps prints an install hint instead of running. */
function pythonExe(env) {
  if (env.CODEX_COMPAT_PYTHON) return env.CODEX_COMPAT_PYTHON;
  const exts = process.platform === 'win32' ? ['.exe', ''] : [''];
  for (const name of ['python3', 'python']) {
    for (const dir of String(env.PATH ?? '').split(delimiter)) {
      if (!dir || /[\\/]WindowsApps([\\/]|$)/i.test(dir)) continue;
      for (const ext of exts) {
        const p = join(dir, name + ext);
        try {
          if (statSync(p).isFile()) return p;
        } catch {
          // next
        }
      }
    }
  }
  return null;
}

/** What a Bash command writes and what it opens or lists: { writes, reads }, absolute paths. */
function bashTargets(command, cwd, env) {
  const named = { writes: [], reads: [] };
  const py = pythonExe(env);
  if (!py || !command) return named;
  let out;
  try {
    out = execFileSync(py, ['-B', join(LIB, 'bash-write-targets.py'), '--named', cwd], { input: command, encoding: 'utf8', env, stdio: ['pipe', 'pipe', 'ignore'] });
  } catch {
    return named;
  }
  for (const line of lines(out)) if (line) (line.startsWith('W') ? named.writes : named.reads).push(line.slice(2));
  return named;
}

/** A gate path written from `~/` means the same file on every machine: it resolves against the home directory. */
const fromHome = (value, home) => (typeof value === 'string' && value.startsWith('~/') ? `${winPath(home)}${value.slice(1)}` : value);

/**
 * Which skill owns a project-relative path: first matching gate wins. An agent the gate names in `except_agents` writes
 * there ungated: its own definition already says what it may write (a coder's deviation lines in a spec), and making it
 * load the owner's skill would hand it another role's whole procedure. `folder` '/' lets the zone's own folder match:
 * `ls .claude/hooks` opens the zone `.claude/hooks/`.
 */
function owner(gates, rel, home, atype, folder = '') {
  for (const g of gates) {
    const p = fromHome(g?.path_prefix ?? null, home);
    const e = fromHome(g?.path_exact ?? null, home);
    if (!((p !== null && (rel.startsWith(p) || (folder && rel + folder === p))) || (e !== null && rel === e))) continue;
    return atype && Array.isArray(g.except_agents) && g.except_agents.includes(atype) ? '' : g.skill ?? '';
  }
  return '';
}

/** A subagent's own transcript (the payload's transcript_path is the parent's), or '' when not found. */
function subagentTranscript(payload, transcript, aid) {
  const own = payload.agent_transcript_path ? winPath(payload.agent_transcript_path) : '';
  if (own && existsSync(own)) return own;
  if (new RegExp(`/subagents/.*agent-${aid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.jsonl$`).test(transcript)) return existsSync(transcript) ? transcript : '';
  if (!transcript || !payload.session_id) return '';
  let projDir = dirname(transcript);
  if (transcript.includes('/subagents/')) projDir = dirname(transcript.slice(0, transcript.indexOf('/subagents/')));
  const sub = join(projDir, payload.session_id, 'subagents');
  const want = `agent-${aid}.jsonl`;
  const walk = (dir) => {
    let names;
    try {
      names = readdirSync(dir, { withFileTypes: true });
    } catch {
      return '';
    }
    for (const d of names) {
      const p = join(dir, d.name);
      if (d.isFile() && d.name === want) return p;
      if (d.isDirectory()) {
        const hit = walk(p);
        if (hit) return hit;
      }
    }
    return '';
  };
  return walk(sub);
}

const COMPACT_ANY = Buffer.from('isCompactSummary');
const COMPACT_TRUE = Buffer.from('"isCompactSummary":true');
const INVOKED_SKILLS = Buffer.from('"type":"invoked_skills"');
const SKILL_CUT_MARKER = '[... skill content truncated for compaction; use Read on the skill path if you need the full text]';
const TIMESTAMP = Buffer.from('"timestamp"');
const CHUNK = 1 << 20;

/** Calls `onLine(buffer, index)` for every line of the file from byte `from`, 1 MB at a time: memory is the chunk plus the longest line,
 * not the file — a late-session transcript is 10–50 MB and the gate reads it on every governed write. false = unreadable. */
function eachLine(path, onLine, from = 0) {
  let fd;
  try {
    fd = openSync(path, 'r');
  } catch {
    return false;
  }
  try {
    const chunk = Buffer.allocUnsafe(CHUNK);
    let carry = null;
    let index = 0;
    let at = from;
    for (;;) {
      const n = readSync(fd, chunk, 0, CHUNK, at);
      if (n <= 0) break;
      at += n;
      const data = carry ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      let start = 0;
      for (let nl = data.indexOf(10, start); nl !== -1; nl = data.indexOf(10, start)) {
        onLine(data.subarray(start, nl), index++);
        start = nl + 1;
      }
      carry = start < data.length ? Buffer.from(data.subarray(start)) : null;
    }
    if (carry) onLine(carry, index);
    return true;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

/**
 * One pass over the transcript: the context-reset boundary (last /compact, else the first top-level timestamp in the
 * first 100 lines; '' when unknown) and the skills Claude Code re-attached whole after the last compaction. Only lines
 * holding a marker are decoded and parsed. null = transcript unreadable.
 */
function scanTranscript(path) {
  let compactTs = '';
  let firstTs = '';
  let compactLine = 0;
  let skillsLine = 0;
  let skillsText = '';
  const ok = eachLine(path, (line, i) => {
    if (!firstTs && i < 100 && line.includes(TIMESTAMP)) {
      const e = parse(line.toString('utf8'));
      if (e && e.timestamp != null) firstTs = String(e.timestamp);
    }
    if (line.includes(COMPACT_ANY)) {
      if (line.includes(COMPACT_TRUE)) compactLine = i + 1;
      const e = parse(line.toString('utf8'));
      if (e?.isCompactSummary === true && e.timestamp != null) compactTs = String(e.timestamp);
    }
    if (line.includes(INVOKED_SKILLS)) {
      skillsLine = i + 1;
      skillsText = line.toString('utf8');
    }
  });
  if (!ok) return null;
  let restored = [];
  if (compactLine && skillsLine && skillsLine > compactLine) {
    const skills = parse(skillsText)?.attachment?.skills;
    if (Array.isArray(skills)) {
      restored = skills
        .filter((s) => typeof s?.content === 'string' && s.content !== '' && !s.content.endsWith(SKILL_CUT_MARKER))
        .map((s) => String(s.name));
    }
  }
  return { boundary: compactTs || firstTs, restored };
}

/** The frontmatter of the subagent definition named `name` — project agents first, then the user's; null = none. */
function agentHead(name, dirs) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const dir of dirs) {
    let files;
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
    } catch {
      continue;
    }
    for (const f of files) {
      const text = (readText(join(dir, f)) ?? '').replace(/\r\n?/g, '\n'); // python reads with universal newlines
      const m = /^---\n([\s\S]*?)\n---/.exec(text);
      if (m && new RegExp(`^name:\\s*['"]?${esc}['"]?\\s*$`, 'm').test(m[1])) return m[1];
    }
  }
  return null;
}

/** A frontmatter list field, inline (`a, b` / `[a, b]`) or one item per line; null when the field is absent. */
function headList(head, field) {
  let out = null;
  let inList = false;
  for (const line of (head ?? '').split('\n')) {
    if (inList) {
      const item = /^\s+-\s*['"]?([^'"#]+?)['"]?\s*$/.exec(line);
      if (item) {
        out.push(item[1]);
        continue;
      }
      inList = false;
    }
    if (!line.startsWith(`${field}:`)) continue;
    const rest = line.slice(field.length + 1).trim().replace(/^\[+|\]+$/g, '');
    out ??= [];
    if (rest) out.push(...rest.split(',').map((s) => s.trim()).filter(Boolean).map((s) => s.replace(/^['"]+|['"]+$/g, '')));
    else inList = true;
  }
  return out;
}

/** False for a subagent that has neither Write nor Edit: it only reads the zone, so the hint would be noise. */
function mayWrite(atype, dirs) {
  if (!atype) return true;
  if (atype === 'Explore' || atype === 'Plan') return false; // built in, read-only, no definition file
  const head = agentHead(atype, dirs);
  const tools = headList(head, 'tools');
  if (tools) return tools.some((t) => t === '*' || t === 'Write' || t === 'Edit');
  const denied = headList(head, 'disallowedTools') ?? [];
  return !(denied.includes('Write') && denied.includes('Edit'));
}

const matchesSkill = (names, s) => names.some((n) => n === s || (n.endsWith(`:${s}`) && !n.slice(0, -s.length - 1).includes(':')));

const HINT_DIR = '.claude/state/skill-gate-hint';
const HINT_KEEP_MS = 14 * 24 * 3600 * 1000;

/** The byte offset just past the last compaction summary in the transcript from `from` on, or 0 when there is none. */
function compactionAfter(path, from) {
  let at = from;
  let found = 0;
  eachLine(path, (line) => {
    at += line.length + 1;
    if (line.includes(COMPACT_TRUE)) found = at;
  }, from);
  return found;
}

/**
 * Runs `decide` once per session (or subagent), skill and compaction, and never again: a session names its zones in
 * hundreds of commands, and each answer costs a pass over the transcript. The claim is a file created exclusively, so
 * of the parallel calls of one batch a single one speaks. It holds the transcript's length: a later call reads only
 * what was added since, and a compaction there (the notice left the context) opens a new claim. `noticed`: a notice on
 * Read has already named the skill, so the first claim is silent.
 */
function hintOnce(root, sid, key, transcript, noticed, decide) {
  if (!/^[\w-]{1,128}$/.test(sid)) return;
  const dir = join(root, HINT_DIR, sid);
  const size = statSync(transcript).size;
  const claim = (file) => {
    try {
      writeFileSync(file, String(size), { flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code === 'EEXIST') return false;
      throw e;
    }
  };
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    pruneHints(join(root, HINT_DIR));
  }
  const file = join(dir, key.replace(/[^\w.-]/g, '_'));
  if (claim(file)) {
    if (!noticed) decide();
    return;
  }
  const epoch = `${file}@`;
  // the newest claim of this key: the plain file, or `<key>@<offset of the compaction>`
  let from = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (p === file || p.startsWith(epoch)) from = Math.max(from, Number(readText(p)) || 0);
  }
  if (!from || from >= size) return; // a parallel call is writing its claim, or nothing was added
  const compacted = compactionAfter(transcript, from);
  if (compacted) {
    if (claim(`${epoch}${compacted}`)) decide();
  } else if (size - from > 1 << 22) {
    writeFileSync(file, String(size)); // no compaction up to here: do not read these megabytes again
  }
}

/** Claims of sessions untouched for two weeks go when a new session makes its first one. */
function pruneHints(base) {
  try {
    for (const name of readdirSync(base)) {
      const p = join(base, name);
      if (Date.now() - statSync(p).mtimeMs > HINT_KEEP_MS) rmSync(p, { recursive: true, force: true });
    }
  } catch {
    // another session prunes the same folder
  }
}

const hintText = (skill, rel) => `skill-gate: "${rel}" belongs to skill ${skill}, which is not loaded. Before you write there or anywhere in its zone — Write, Edit, or a command such as \`sed -i\` or a python heredoc — call Skill with skill: "${skill}"; without it the write is refused. Reading needs nothing.`;

/**
 * The gate's verdict on one PreToolUse payload: null = pass, { deny } = the stderr text to block with (exit 2),
 * { hint } = pass, and the context line that names the skill before the first write.
 * `log(decision, reason)` receives what the bash gate's hook_log received.
 */
export function skillGate(payload, { env = process.env, home = env.HOME || homedir(), log = () => {} } = {}) {
  if (env.CCLL_INACTIVE) return null;
  let transcript = winPath(payload.transcript_path ?? '');
  const cwd = winPath(payload.cwd ?? '');
  const tool = payload.tool_name ?? '';
  const root = winPath(env.CLAUDE_PROJECT_DIR || payload.cwd || process.cwd());

  const config = parse(readText(join(root, '.claude/skill-gate.config.json')) ?? '');
  if (!config) return null; // no gates configured (or unreadable) -> fail-open
  const gates = Array.isArray(config.gates) ? config.gates : [];
  const atype = String(payload.agent_type ?? '');

  if (tool === 'Bash' && !pythonExe(env)) log('skip', 'no python'); // Bash targets unknown: ungated, but on the record
  const { writes, reads } = tool === 'Bash'
    ? bashTargets(payload.tool_input?.command ?? '', cwd || root, env)
    : { writes: lines(payload.tool_input?.file_path), reads: [] };

  /** [skill, project-relative path] of every path that a gate governs. */
  const governed = (paths, folder) => {
    const out = [];
    for (const raw of paths) {
      if (!raw) continue;
      const fp = winPath(raw.replace(/\r$/, ''));
      let rel = fp.startsWith(`${root}/`) ? fp.slice(root.length + 1) : fp;
      // A worktree (`.claude/worktrees/<name>/`) is another checkout of the same repo: its files are governed alike.
      rel = rel.replace(/^.*?\.claude\/worktrees\/[^]*?\//, '');
      const s = owner(gates, rel, home, atype, folder);
      if (s) out.push([s, rel]);
    }
    return out;
  };
  const gated = governed(writes);
  const opened = new Map(governed(reads, '/').reverse()); // one path per skill, the first the command names
  if (!gated.length && !opened.size) return null;
  if (gated.length) log('pass');

  const logFile = join(root, '.claude/state/skill-invocations.jsonl');
  if (!existsSync(logFile)) return null; // logger hasn't written yet -> fail-open

  const aid = String(payload.agent_id ?? '');
  if (aid) {
    const own = subagentTranscript(payload, transcript, aid);
    if (!own) {
      if (gated.length) log('skip', 'no subagent transcript');
      return null;
    }
    transcript = own;
  }

  const sid = String(payload.session_id ?? '');
  const agentDirs = [join(root, '.claude/agents'), join(home, '.claude/agents')];
  let state;
  /** Is the skill's text in this context? null = cannot tell (no boundary) -> fail-open. */
  const loaded = (s) => {
    if (state === undefined) {
      const scan = transcript ? scanTranscript(transcript) : null;
      state = scan?.boundary ? {
        ...scan,
        preloaded: env.CODEX_COMPAT !== '1' && aid && atype ? headList(agentHead(atype, agentDirs), 'skills') ?? [] : [],
        records: lines(readText(logFile)).map(parse).filter(Boolean),
      } : null;
    }
    if (!state) return null;
    if (matchesSkill(state.restored, s) || matchesSkill(state.preloaded, s)) return true;
    let invoked = '';
    for (const r of state.records) {
      const skill = String(r.skill ?? '');
      if (skill !== s && !skill.endsWith(`:${s}`)) continue;
      if (!(sid === '' || (r.session_id ?? '') === '' || r.session_id === sid)) continue;
      if ((r.agent_id ?? '') !== aid) continue;
      if (r.ts != null) invoked = String(r.ts);
    }
    return Boolean(invoked) && invoked >= state.boundary;
  };

  for (const [s, rel] of gated) {
    if (loaded(s) !== false) continue;
    log('deny', s);
    return {
      deny: `🚧 skill-gate: "${rel}" belongs to skill ${s}, not loaded since the last context reset (session start or /compact).\n`
        + `Next call: Skill with skill: "${s}" — exactly this bare name, no "<dir>:" prefix. Then repeat this same call unchanged.\n`,
    };
  }

  // a project's own notice on Read (PriceHub: skill-gate-hint.mjs) lists what it has said in `<sid>.json`
  const said = opened.size ? parse(readText(join(root, HINT_DIR, `${sid}.json`)) ?? '') : null;
  const hints = [];
  for (const [s, rel] of opened) {
    try {
      hintOnce(root, sid, `${aid || 'main'}.${s}`, transcript, Array.isArray(said) && said.includes(`${aid || 'main'}:${s}`), () => {
        if (mayWrite(aid ? atype : '', agentDirs) && loaded(s) === false) hints.push(hintText(s, rel));
      });
    } catch {
      // no transcript to measure or no place for the claim: silence, never a repeated notice
    }
  }
  if (!hints.length) return null;
  log('hint', [...opened.keys()].join(','));
  return { hint: hints.join('\n') };
}

/**
 * The project's decision log, as the bash gate sources it: SKILL_GATE_LOG names the project's hook-log.sh, its JS twin
 * hook-log.mjs sits beside it. No log -> a no-op state.
 */
async function projectLog(env) {
  const state = { input: {}, decision: '', reason: '' };
  const sh = env.SKILL_GATE_LOG ?? '';
  const mjs = sh.replace(/\.sh$/, '.mjs');
  if (!sh || mjs === sh || !existsSync(mjs)) return state;
  try {
    return (await import(pathToFileURL(mjs).href)).hookLog(import.meta.url, state);
  } catch {
    return state;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const state = await projectLog(process.env);
  let payload = null;
  try {
    // jq in the bash gate skips a UTF-8 BOM; JSON.parse does not, so a BOM would fail open here.
    payload = JSON.parse(readFileSync(0, 'utf8').replace(/^﻿/, ''));
  } catch {
    process.exit(0);
  }
  state.input = payload ?? {};
  const log = (decision, reason = '') => {
    state.decision = decision;
    state.reason = reason;
  };
  let verdict = null;
  try {
    verdict = skillGate(payload ?? {}, { log });
  } catch {
    verdict = null; // fail-open, as the bash gate
  }
  if (verdict?.deny) {
    process.stderr.write(verdict.deny);
    process.exit(2);
  }
  if (verdict?.hint) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: verdict.hint } }));
  }
}
