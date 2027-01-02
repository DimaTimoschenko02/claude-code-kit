#!/usr/bin/env node
// chat-audit :: discovery
//
// Finds, without guessing: where transcripts live, which sessions belong to this
// project, and what agent infrastructure the project already has.
//
// Nothing here is hardcoded to one machine. Config dirs, memory location and
// project->folder mapping are all detected, because every install differs:
// CLAUDE_CONFIG_DIR may point elsewhere, `projects/` may be a symlink to another
// account's dir, and memory lives in .claude/memory, a symlink into a vault, or
// inside the transcript dir — all of which occur in the wild.
//
// Usage:
//   node discover.mjs config   [--project <dir>]   # config dirs + memory + infra
//   node discover.mjs sessions [--project <dir>] [--scope exact|subtree|all]
//                              [--days N] [--limit N] [--grep <regex>]
//                              [--exclude <sessionId,...>] [--json]
//                              [--by user|agent] [--no-codex]   # who started it; Codex chats are listed too
import fs from 'node:fs';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { scrub } from './scrub.mjs';
import { claudeFactsCollector, claudeLaunch, codexLaunch, promptText } from './origin.mjs';
import { threadIdentity } from './codex-events.mjs';
import { codexSpeaker, turnAuthor } from './tool-typed.mjs';
import { codexLogDirs, codexLogs, logBytes, logChunks, logName, skipBroken } from './codex-log.mjs';

const HOME = os.homedir();
const isInside = (dir, p) => { const rel = path.relative(dir, p); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };

// ---------------------------------------------------------------- config dirs

/** Every plausible Claude Code config dir on this machine, deduped by realpath. */
export function configDirs() {
  const cands = [];
  const env = process.env.CLAUDE_CONFIG_DIR;
  if (env) for (const p of env.split(/[:,]/)) if (p.trim()) cands.push(p.trim());
  cands.push(path.join(HOME, '.claude'));
  // Sibling configs (dual-account setups: ~/.claude-work, ~/.claude-personal, ...).
  try {
    for (const e of fs.readdirSync(HOME)) {
      if (/^\.claude[-_].+/.test(e)) cands.push(path.join(HOME, e));
    }
  } catch {}

  const seen = new Set();
  const out = [];
  for (const c of cands) {
    const projects = path.join(c, 'projects');
    if (!fs.existsSync(projects)) continue;
    let real;
    try { real = fs.realpathSync(projects); } catch { continue; }
    if (seen.has(real)) continue;   // ~/.claude-work/projects -> ~/.claude/projects
    seen.add(real);
    out.push({ configDir: c, projectsDir: projects, realProjectsDir: real });
  }
  return out;
}

// ------------------------------------------------------- project <-> folder

/** Claude Code's folder encoding: every non [A-Za-z0-9_-] char becomes '-'. */
export function encodeProjectPath(dir) {
  return dir.replace(/[^A-Za-z0-9_-]/g, '-');
}

/** Read the `cwd` a transcript folder actually belongs to (authoritative). */
function folderCwd(folder) {
  let files;
  try { files = fs.readdirSync(folder).filter((f) => f.endsWith('.jsonl')); } catch { return null; }
  for (const f of files.slice(0, 3)) {
    try {
      const fd = fs.openSync(path.join(folder, f), 'r');
      const buf = Buffer.alloc(65536);
      const n = fs.readSync(fd, buf, 0, 65536, 0);
      fs.closeSync(fd);
      for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
        if (!line.includes('"cwd"')) continue;
        try {
          const o = JSON.parse(line);
          if (o.cwd) return o.cwd;
        } catch {}
      }
    } catch {}
  }
  return null;
}

/**
 * Where the project's sessions and code live outside its own tree — a project is not just its directory:
 *  - workspaces: an ancestor below $HOME whose `.claude` IS the project's `.claude` (a symlink to it). A session started
 *    there runs this project's config and calls its skills both bare and as `<project>:<name>`; on 2026-10-23 most
 *    pricehub sessions started in knigomania/ (`.claude -> pricehub/.claude`), and every tool scoped to pricehub/ missed
 *    them — agents.mjs saw 11 of 105 sessions (30 of 874 subagents), effect.mjs called vault-write and devops dead
 *    (0 loads; 6 and 2 sessions with the workspace counted). memory-drift.mjs indexes the repos under a workspace: the project's memory documents
 *    its sibling repos too.
 *  - worktrees: other checkouts of the project's repo placed outside its tree (`git worktree list`) — the same code and
 *    config on another branch; the ones under the tree are in it already.
 */
export function projectHomes(projectDir) {
  const target = path.resolve(projectDir);
  const workspaces = [], worktrees = [];
  let own = null;
  try { own = realpathSync(path.join(target, '.claude')); } catch {}
  for (let d = path.dirname(target); own && d.startsWith(HOME + path.sep); d = path.dirname(d)) {
    try { if (realpathSync(path.join(d, '.claude')) === own) workspaces.push(d); } catch {}
  }
  try {
    const git = (args) => execFileSync('git', ['-C', target, ...args], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] });
    const sub = path.relative(realpathSync(git(['rev-parse', '--show-toplevel']).trim()), realpathSync(target));
    for (const m of git(['worktree', 'list', '--porcelain']).matchAll(/^worktree (.+)$/gm)) {
      const w = path.join(m[1], sub);
      if (!isInside(target, w)) worktrees.push(w);
    }
  } catch { /* not a git repo */ }
  return { workspaces, worktrees };
}

/**
 * Transcript folders belonging to a project.
 * scope: 'exact'   — only this dir
 *        'subtree' — this dir and anything under it (worktrees, sub-repos), plus its workspaces (exact dir) and its
 *                    worktrees elsewhere — see projectHomes
 *        'all'     — every folder on the machine
 */
export function projectFolders(projectDir, scope = 'subtree') {
  const target = path.resolve(projectDir);
  const homes = scope === 'subtree' ? projectHomes(target) : { workspaces: [], worktrees: [] };
  const out = [];
  for (const { projectsDir } of configDirs()) {
    let entries;
    try { entries = fs.readdirSync(projectsDir); } catch { continue; }
    for (const e of entries) {
      const folder = path.join(projectsDir, e);
      let st;
      try { st = fs.statSync(folder); } catch { continue; }
      if (!st.isDirectory()) continue;
      const cwd = folderCwd(folder);
      if (scope === 'all') { out.push({ folder, cwd }); continue; }
      if (!cwd) {
        // No readable cwd (empty folder) -> fall back to name encoding.
        if (e === encodeProjectPath(target)) out.push({ folder, cwd: target });
        continue;
      }
      const inside = isInside(target, cwd) || homes.workspaces.includes(cwd) || homes.worktrees.some((w) => isInside(w, cwd));
      if (scope === 'exact' ? cwd === target : inside) out.push({ folder, cwd });
    }
  }
  return out;
}

// ------------------------------------------------------------------ sessions

/**
 * Lazy line-by-line read: memory is one 1 MB chunk plus the current line, not the file. Why (2026-12-16): listing 562
 * sessions read all 2.1 GB of Codex rollouts whole and split them — 1.7 GB peak RSS for a 20-day memory-recall.
 * A packed Codex log (.jsonl.zst) is unpacked on the way (codex-log.mjs): its head first, the whole only if read on.
 * A line longer than `maxLine` (a base64 image, a pasted dump) is yielded cut to its first `maxLine` bytes — JSON.parse
 * fails on it and callers skip it, but its head still carries the timestamp and type. One such line held 400 MB.
 */
export function* linesOf(file, { maxLine = 4 << 20 } = {}) {
  let pieces = [], size = 0, over = false;
  const take = (part) => {
    if (over) return;
    const len = Math.min(part.length, maxLine - size);
    if (len > 0) { pieces.push(Buffer.from(part.subarray(0, len))); size += len; }
    if (part.length > len) over = true;
  };
  const flush = () => { const line = Buffer.concat(pieces).toString('utf8'); pieces = []; size = 0; over = false; return line; };
  for (const buf of logChunks(file)) {
    let start = 0;
    for (let nl; (nl = buf.indexOf(10, start)) >= 0; start = nl + 1) {
      take(buf.subarray(start, nl));
      yield flush();
    }
    take(buf.subarray(start));
  }
  if (size) yield flush();
}

/** Callback form of linesOf: `fn(line)` returning `false` stops early (a Codex rollout of another project needs one line). */
export function eachLine(file, fn, opts) {
  for (const line of linesOf(file, opts)) if (fn(line) === false) return;
}

const META_MARKERS = ['"ai-title"', '"type":"user"', '"gitBranch"', '"agent-name"', '"agent-setting"'];

/** The text of a prompt record; '' for a tool result, which shares the record type. */
function turnText(o) {
  const c = o.message?.content;
  return Array.isArray(c) && c.some((b) => b?.type === 'tool_result') ? '' : promptText(o);
}

// The Claude Code security-review hook opens its own session with one of these two prompts as the
// very first (non-sidechain) user turn. Measured on one project: 166 of 202 sessions, 2026-09-23 — none
// of them a chat a human had, so they are noise for an audit that reads "the last chats".
const AUTO_SESSION_PROMPT = /^(Review this change for security vulnerabilities|You previously flagged these candidate vulnerabilities)/;

/** Cheap per-session metadata: title, span, size, turn count, branch. */
export function sessionMeta(file) {
  const st = fs.statSync(file);
  let title = null, agentName = null, branch = null, cwd = null, version = null;
  let first = null, last = null, userTurns = 0, sidechains = 0, firstPrompt = null;
  const launchFacts = claudeFactsCollector();
  let opened = false;
  eachLine(file, (line) => {
    if (!line || line.length < 20) return;
    if (!META_MARKERS.some((m) => line.includes(m))) {
      // still need timestamps for span; they appear on nearly every record
      if (!line.includes('"timestamp"')) return;
    }
    let o;
    try { o = JSON.parse(line); } catch { return; }
    if (o.timestamp) { if (!first) first = o.timestamp; last = o.timestamp; }
    launchFacts.take(o);
    if (o.type === 'ai-title' && o.aiTitle) title = scrub(o.aiTitle);
    if (o.type === 'agent-name' && o.agentName) agentName = o.agentName;
    if (o.gitBranch && !branch) branch = o.gitBranch;
    if (o.cwd && !cwd) cwd = o.cwd;
    if (o.version && !version) version = o.version;
    // A `user` record is a HUMAN turn only when its content is text; tool_result records share the
    // type and outnumber real turns ~10:1 (5058 vs 248 in one audit, 2026-09-06). Notifications, summaries and
    // prompts a program sent are text too: turnAuthor tells them apart.
    const text = o.type === 'user' && !o.isMeta ? turnText(o) : '';
    if (text) {
      if (o.isSidechain) sidechains++;
      else {
        firstPrompt ??= text;
        const author = turnAuthor(o);
        if (author === 'harness') return;
        const launch = claudeLaunch(launchFacts.facts);
        if (author !== 'program' && launch.how !== 'headless' && (opened || launch.by === 'user')) userTurns++;
        opened = true;
      }
    }
  });
  const launch = claudeLaunch(launchFacts.facts);
  return {
    source: 'claude',
    session: path.basename(file, '.jsonl'),
    file,
    // who started it: an agent's session opens with its brief in the user role — not the user's words (lib/origin.mjs)
    launchedBy: launch.by, launch: launch.how,
    title, agentName, branch, cwd, version,
    started: first, ended: last,
    bytes: st.size, mtime: st.mtime.toISOString(),
    userTurns, sidechainTurns: sidechains,
    auto: AUTO_SESSION_PROMPT.test((firstPrompt || '').trimStart()),
  };
}

const toMs = (v) => {
  const t = typeof v === 'number' ? v : Date.parse(v);
  if (!Number.isFinite(t)) throw new Error(`not a date: ${v}`);
  return t;
};

/**
 * THE session set of an audit run — extract, analyze, memory-recall and runs record all take it from here, so the
 * four numbers of one run (142 / 174 / 193 / 83 on 2026-12-16) become one. Selection:
 *   sessionsFile  a text file, one transcript path or session id (any unique prefix) per line; `#` comments allowed
 *   since/until   ISO date or time, on the session's start (until exclusive); days = since now-N days
 * plus the listSessions filters (scope, by, grep, exclude, includeAuto, codex, limit).
 * Returns the metas with `.selection = { source, since, until, count, claude, codex, bytes, label }` — the denominator.
 */
export function resolveSelection(all, wanted) {
  const picked = new Map();
  for (const w of wanted) {
    const name = logName(w);
    const exact = all.filter(m => path.resolve(m.file) === path.resolve(w));
    const named = exact.length ? exact : all.filter(m => logName(m.file) === name || m.session === name);
    const matches = named.length ? named : all.filter(m => m.session.startsWith(name));
    if (matches.length !== 1) throw new Error(`${matches.length ? 'ambiguous' : 'missing'} session: ${w} (${matches.length} matches)`);
    picked.set(matches[0].file, matches[0]);
  }
  return [...picked.values()];
}

function excludeSessions(all, excluded) {
  const skip = new Set();
  for (const id of excluded.filter(Boolean)) {
    const exact = all.filter(m => m.session === id);
    const hits = exact.length ? exact : all.filter(m => m.session.startsWith(id));
    if (hits.length > 1) throw new Error(`ambiguous exclusion: ${id}; use full session ids`);
    if (hits.length) skip.add(hits[0]);
  }
  return all.filter(m => !skip.has(m));
}

export function selectSessions(projectDir, opts = {}) {
  const { sessionsFile = null } = opts;
  let metas, source;
  if (sessionsFile) {
    const lines = fs.readFileSync(sessionsFile, 'utf8').split('\n');
    const window = lines.find(l => l.startsWith('# audit-window '));
    if (window) {
      const saved = JSON.parse(window.slice('# audit-window '.length));
      opts = { ...opts, since: opts.since || saved.since, until: opts.until || saved.until,
        overlap: opts.overlap || saved.overlap };
    }
    const wanted = lines.map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    if (!wanted.length) throw new Error(`sessions file ${sessionsFile} is empty`);
    // resolved against Codex too: a tool that cannot read Codex drops those entries below, it does not call them missing
    const all = listSessions(projectDir, { ...opts, codex: true, exclude: [], days: null, since: null, until: null, limit: null, includeAuto: true });
    const picked = resolveSelection(all, wanted);
    const from = opts.since ? toMs(opts.since) : opts.days ? Date.now() - opts.days * 86400000 : -Infinity;
    const to = opts.until ? toMs(opts.until) : Infinity;
    metas = excludeSessions(picked, opts.exclude || []).filter(m => {
      const t = Date.parse(m.started || m.mtime);
      return (opts.overlap ? Date.parse(m.ended || m.mtime) : t) >= from && t < to && (opts.codex !== false || m.source !== 'codex');
    });
    if (opts.limit) metas = metas.slice(0, opts.limit);
    source = `file ${path.basename(sessionsFile)}`;
  } else {
    metas = listSessions(projectDir, opts);
    source = opts.since || opts.until ? 'window' : opts.days ? `last ${opts.days} days` : 'all';
  }
  eventWindow(opts);
  const claude = metas.filter((m) => m.source !== 'codex').length;
  const bytes = metas.reduce((a, m) => a + m.bytes, 0);
  const sel = { source, overlap: !!opts.overlap, since: opts.since ?? null, until: opts.until ?? null, days: opts.days ?? null,
    count: metas.length, claude, codex: metas.length - claude, bytes };
  sel.label = `sessions: ${sel.count} (${claude} claude, ${sel.codex} codex, ${(bytes / 1048576).toFixed(0)} MB) · ${source}`
    + `${opts.since ? ` · since ${opts.since}` : ''}${opts.until ? ` · until ${opts.until}` : ''}`;
  metas.selection = sel;
  return metas;
}

/** The selection flags every collector shares, read from argv: --sessions-file, --since, --until, --days, --scope, --by, --limit. */
export function eventWindow(opts = {}) {
  const from = opts.since ? toMs(opts.since) : opts.days ? Date.now() - opts.days * 86400000 : -Infinity;
  const until = opts.until ? toMs(opts.until) : Infinity;
  if (!(from < until)) throw Error('Invalid audit window');
  const bounded = Number.isFinite(from) || Number.isFinite(until);
  return { from, until, bounded, includes(ts) {
    if (!bounded) return true;
    const at = Date.parse(ts);
    return at >= from && at < until;
  } };
}

export function selectionFromArgs(arg, has = () => false) {
  return {
    scope: arg('scope', 'subtree'),
    days: arg('days') ? Number(arg('days')) : null,
    since: arg('since'), until: arg('until'),
    sessionsFile: arg('sessions-file'),
    limit: arg('limit') ? Number(arg('limit')) : null,
    exclude: (arg('exclude', '') || '').split(',').map(s => s.trim()).filter(Boolean),
    by: arg('by'),
    overlap: has('--overlap'), includeAuto: has('--include-auto'),
  };
}

/** Writes the selected set so the next collector (or `runs.mjs record --sessions-file`) reads exactly this set. */
export function writeSessionsFile(file, metas) {
  const { since, until, days, overlap } = metas.selection || {};
  const window = { since: since || (days ? new Date(Date.now() - days * 86400000).toISOString() : null), until: until || new Date().toISOString(), overlap };
  fs.writeFileSync(file, `# audit-window ${JSON.stringify(window)}\n# ${metas.selection?.label || 'sessions'}\n${metas.map((m) => m.file).join('\n')}\n`);
}

export function listSessions(projectDir, opts = {}) {
  const { scope = 'subtree', days = null, limit = null, grep = null, exclude = [], includeAuto = false,
    codex = false, by = null, until = null } = opts;
  const excluded = exclude.filter(Boolean);   // full ids or prefixes (a short id must exclude too)
  // `since` (ISO date or ms) is an explicit lower bound and wins over `days`; `until` an exclusive upper bound.
  const cutoff = opts.since ? toMs(opts.since) : days ? Date.now() - days * 86400000 : null;
  const upper = until ? toMs(until) : null;
  const rows = [];
  for (const { folder } of projectFolders(projectDir, scope)) {
    let files;
    try { files = fs.readdirSync(folder).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const file = path.join(folder, f);
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      if (cutoff && st.mtime.getTime() < cutoff && process.platform !== 'win32') continue;
      if (st.size < 2048) continue; // empty / aborted session
      rows.push(file);
    }
  }
  let metas = rows.map((f) => { try { return sessionMeta(f); } catch { return null; } }).filter(Boolean);
  // The user also chats in Codex, not only delegates to it: its sessions are part of "the last chats".
  // Opt-in for callers that parse the files as Claude transcripts (extract, agents, agent-cost).
  if (codex) metas.push(...codexSessions(projectDir, { scope, cutoff }));
  metas = excludeSessions(metas, excluded);
  // mtime above is only a cheap pre-filter: a session resumed today but STARTED months ago is not
  // "the last N days" (two such sessions slipped into a 14-day audit, 2026-09-06).
  if (cutoff) metas = metas.filter(m => opts.overlap
    ? Date.parse(m.ended || m.mtime) >= cutoff : !m.started || Date.parse(m.started) >= cutoff);
  if (upper) metas = metas.filter((m) => Date.parse(m.started || m.mtime) < upper);
  const autoExcluded = metas.filter((m) => m.auto).length;
  if (!includeAuto) metas = metas.filter((m) => !m.auto);
  if (by) metas = metas.filter((m) => m.launchedBy === by);
  if (grep) {
    const re = new RegExp(grep, 'i');
    metas = metas.filter((m) => re.test(`${m.title || ''} ${m.branch || ''} ${m.agentName || ''}`));
  }
  metas.sort((a, b) => ((a.started || a.mtime) < (b.started || b.mtime) ? 1 : -1));   // same metric as the filter
  const out = limit ? metas.slice(0, limit) : metas;
  out.autoExcluded = autoExcluded;   // automatic security-review sessions dropped by default; see --include-auto
  return out;
}

// ------------------------------------------------------------------ Codex sessions

const CODEX_HOME = process.env.CODEX_HOME || path.join(HOME, '.codex');

export function codexTitles() {
  const out = {};
  try {
    for (const line of fs.readFileSync(path.join(CODEX_HOME, 'session_index.jsonl'), 'utf8').split('\n')) {
      try { const o = JSON.parse(line); if (o.id && o.thread_name) out[o.id] = o.thread_name; } catch { /* partial line */ }
    }
  } catch { /* no index */ }
  return out;
}

/** Codex rollouts (live and archived, packed or not) whose cwd belongs to the project, in the same shape as sessionMeta. */
export function codexSessions(projectDir, { scope = 'subtree', cutoff = null } = {}) {
  const titles = codexTitles();
  const out = [];
  for (const file of codexLogs(codexLogDirs(CODEX_HOME))) {
    const st = fs.statSync(file);
    if (cutoff && st.mtime.getTime() < cutoff && process.platform !== 'win32') continue;
    // The first line names the cwd: a rollout of another project is dropped after one line, never scanned.
    const identity = threadIdentity();
    let meta = null, head = true, speaker;
    let last = null, userTurns = 0, cwd = '', skip = false;
    try {
      eachLine(file, (line) => {
        if (head) {
          head = false;
          try { meta = JSON.parse(line).payload; } catch { skip = true; return false; }
          if (!meta) { skip = true; return false; }
          speaker = codexSpeaker(codexLaunch(meta));
          cwd = meta.cwd || '';
          if (scope !== 'all' && !(scope === 'exact' ? path.resolve(cwd) === projectDir : isInside(projectDir, cwd))) { skip = true; return false; }
        }
        if (line.includes('UserMessage') || line.includes('AgentMessage') || line.includes('session_meta') || line.includes('create_thread')) {
          let o;
          try { o = JSON.parse(line); } catch { return; }
          if (!identity.accept(o)) return;
          const p = o.payload;
          speaker.observe(o);
          if (o.type === 'event_msg' && p?.type === 'item_completed' && p.item?.type === 'UserMessage'
              && speaker((p.item.content || []).map(b => b.text || '').join('\n').trim()) === 'user') userTurns++;
        }
        const m = /^\{"timestamp":"([^"]+)"/.exec(line);
        if (m) last = m[1];
      });
    } catch (e) { skipBroken(e); continue; }
    if (skip || !meta) continue;
    const launch = codexLaunch(meta);
    out.push({
      source: 'codex', session: meta.id || meta.session_id || logName(file), file,
      launchedBy: launch.by, launch: launch.how,
      title: titles[meta.id] ? scrub(titles[meta.id]) : null, agentName: null, branch: meta.git?.branch || null, cwd,
      version: meta.cli_version || null, started: meta.timestamp || null, ended: last,
      bytes: logBytes(file), mtime: st.mtime.toISOString(), userTurns, sidechainTurns: 0, auto: false,
      archived: file.includes(`${path.sep}archived_sessions${path.sep}`),
    });
  }
  return out;
}

// --------------------------------------------------------- memory + infra

function countFiles(dir, ext = '.md') {
  let n = 0;
  const walk = (d, depth = 0) => {
    if (depth > 6) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name.endsWith(ext)) n++;
    }
  };
  walk(dir);
  return n;
}

/** Where this project keeps durable memory. Returns every candidate found. */
export function findMemory(projectDir) {
  const target = path.resolve(projectDir);
  const found = [];
  const consider = (p, kind) => {
    if (!p || !fs.existsSync(p)) return;
    let real = p, isLink = false;
    try {
      isLink = fs.lstatSync(p).isSymbolicLink();
      real = fs.realpathSync(p);
    } catch {}
    const files = countFiles(real);
    if (files === 0 && !fs.existsSync(path.join(real, 'MEMORY.md'))) return;
    found.push({ kind, path: p, realPath: real, symlink: isLink, mdFiles: files,
                 index: fs.existsSync(path.join(real, 'MEMORY.md')) ? path.join(real, 'MEMORY.md') : null });
  };

  consider(path.join(target, '.claude', 'memory'), 'project');
  consider(path.join(target, '.remember'), 'remember-plugin');
  for (const { projectsDir } of configDirs()) {
    consider(path.join(projectsDir, encodeProjectPath(target), 'memory'), 'transcript-dir');
  }
  consider(path.join(HOME, '.claude', 'memory'), 'global');
  return found;
}

/** Inventory of the agent-facing infrastructure already present. */
export function findInfra(projectDir) {
  const target = path.resolve(projectDir);
  const cdir = path.join(target, '.claude');
  const ls = (p, filter = () => true) => {
    try {
      return fs.readdirSync(p).filter((f) => !f.startsWith('.') && filter(f)).sort();
    } catch { return []; }
  };
  const instructionFiles = [];
  for (const p of [path.join(target, 'CLAUDE.md'), path.join(target, 'AGENTS.md'),
                   path.join(HOME, '.claude', 'CLAUDE.md')]) {
    if (fs.existsSync(p)) {
      const lines = fs.readFileSync(p, 'utf8').split('\n');
      instructionFiles.push({
        path: p, lines: lines.length,
        headings: lines.filter((l) => /^#{1,3} /.test(l)).map((l) => l.replace(/^#+\s*/, '')),
      });
    }
  }
  let settingsHooks = {};
  const sPath = path.join(cdir, 'settings.json');
  if (fs.existsSync(sPath)) {
    try {
      const s = JSON.parse(fs.readFileSync(sPath, 'utf8'));
      for (const [ev, arr] of Object.entries(s.hooks || {})) {
        settingsHooks[ev] = (arr || []).flatMap((g) =>
          (g.hooks || []).map((h) => `${g.matcher || '*'} :: ${(h.command || '').split('/').pop()}`));
      }
    } catch {}
  }
  return {
    projectDir: target,
    skills: ls(path.join(cdir, 'skills')),
    hooks: ls(path.join(cdir, 'hooks'), (f) => /\.(sh|py|mjs|js)$/.test(f)),
    agents: ls(path.join(cdir, 'agents')),
    rules: ls(path.join(cdir, 'rules')),
    commands: ls(path.join(cdir, 'commands')),
    globalSkills: ls(path.join(HOME, '.claude', 'skills')),
    instructionFiles,
    settingsHooks,
    memory: findMemory(target),
  };
}

// ---------------------------------------------------------------------- CLI

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

// argv[1] is the path as typed; import.meta.url is resolved through symlinks.
// The skill is installed as a symlink into the kit repo, so a raw string compare
// never matched and every CLI silently did nothing (exit 0, no output).
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const cmd = process.argv[2];
  const project = path.resolve(arg('project', process.cwd()));
  if (cmd === 'config') {
    const out = { configDirs: configDirs(), infra: findInfra(project) };
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'sessions') {
    const metas = selectSessions(project, {
      ...selectionFromArgs(arg, (f) => process.argv.includes(f)),
      grep: arg('grep'),
      // The session running the audit is still being written and contains the
      // skill's own instructions — auditing it finds "problems" in the audit.
      exclude: (arg('exclude', '') || '').split(',').map((s) => s.trim()),
      // The security-review hook opens a session per diff; it is not a chat a human had
      // (166 of 202 in one project, 2026-09-23) — excluded by default, not a session to audit.
      includeAuto: process.argv.includes('--include-auto'),
      codex: !process.argv.includes('--no-codex'),
    });
    if (arg('write-sessions')) writeSessionsFile(arg('write-sessions'), metas);
    if (process.argv.includes('--json')) { console.log(JSON.stringify(metas, null, 2)); }
    else {
      const mb = (b) => (b / 1048576).toFixed(1) + 'M';
      const autoNote = !process.argv.includes('--include-auto') && metas.autoExcluded
        ? `  (+${metas.autoExcluded} automatic security-review sessions excluded — pass --include-auto)` : '';
      console.log(`${metas.selection.label}${autoNote}\n`);
      for (const m of metas) {
        const who = `${m.source === 'codex' ? 'codex ' : ''}${m.launchedBy === 'agent' ? `agent·${m.launch}` : 'user'}`;
        console.log(`${(m.started || '').slice(0, 16).replace('T', ' ')}  ${mb(m.bytes).padStart(6)}  ` +
          `turns=${String(m.userTurns).padStart(3)}  ${m.session}  ${who.padEnd(18)}  ${m.title || m.agentName || '(no title)'}` +
          `${m.branch && m.branch !== 'main' ? '  [' + m.branch + ']' : ''}`);
      }
    }
  } else {
    console.error('sessions [--exclude <sessionId>] [--include-auto] [--by user|agent] [--no-codex] · usage: discover.mjs config|sessions [--project dir] [--scope exact|subtree|all] [--days N | --since D --until D | --sessions-file F] [--limit N] [--grep re] [--write-sessions F] [--json]');
    process.exit(1);
  }
}
