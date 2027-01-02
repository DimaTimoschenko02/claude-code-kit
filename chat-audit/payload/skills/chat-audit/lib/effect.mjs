#!/usr/bin/env node
// chat-audit :: effect — did a change to the agent's own infrastructure (hook, skill, rule, memory, agent, tool,
// settings) move the behaviour it was made for?
//
// Why (2026-10-02): 107 such changes in 16 days on one project and no way to say which worked. A hand audit found
// guards that never fired once, a skill loaded 2 times on 39 occasions, and an outage blamed on the nearest commit
// while the cause was an unversioned global setting. Two sources of changes:
//   - git, by itself: every commit that touches agent config — the project's .claude/ and CLAUDE.md, ~/.claude (a local
//     repo since 2026-10-03, committed by its own Stop hook), the repos behind symlinked skills. One row per artifact,
//     its latest burst of commits, measured for liveness only: does the hook run and decide, is the skill / agent /
//     tool used at all since. Rows `G:<name>`. An agent or skill a script starts headless (`claude -p`, e.g. from
//     launchd) leaves no Agent call or Skill load to count: with none seen it is `external`, never `dead`.
// Transcripts are the project's by discover.mjs#projectFolders: its tree, its workspace (an ancestor running the same
// `.claude`) and its other worktrees. A skill or agent name matches bare or as `<project>:<name>`.
//   - the ledger, by hand: a `type:"change"` line (instructions-tuning Step 5, format in modes/land.md) when a change has
//     a behaviour signal to measure — 7 days before vs since. A line for the same commit or artifact replaces its git row.
// Global artifacts are measured on every project's transcripts: one project's view called a skill used elsewhere dead.
//
// Usage:
//   node effect.mjs [--project <dir>] [--ledger <file>] [--id C-1,C-2] [--now <iso>] [--days 30] [--no-git]
//                   [--all-rows] [--json]                                                     # verdict tables
//   node effect.mjs record (--id C-n[,C-m] | --all) [--project <dir>] [--ledger <file>]
//       freezes the 7-day baseline into the line: transcripts older than ~30 days are deleted by Claude Code.
//
// Signal sources (ledger `signal.src` / `occasion.src`), `re` is a case-insensitive regex:
//   assistant          main-thread reply text block           occasion default: replies
//   user               a human turn                          occasion default: human turns
//   tool:A|B[.field]   tool_use of A or B (Agent = Task); re on input[field], else on command|file_path|whole input
//                                                             occasion default: calls of the same tools
//   skill              Skill load or /slash command, re on the name — measured per SESSION: occasion sessions
//                      that loaded it                        occasion default: every session
//   deny:<hook>        fires of a guard: PreToolUse deny or Stop block by that hook, dedup by tool_use_id; `want` is
//                      ignored — 0 fires both sides = untested, a fire after = works (leaks need an attempts signal).
//                      A denied call that builds a hook payload (hook_event_name / tool_input / HOOK_TEST) is a hook
//                      test, not an attempt, and is dropped.          occasion default: sessions
//   hooklog:<hook>     .claude/state/hooks/*.jsonl lines of that hook (test lines dropped), re on
//                      "decision reason target"               occasion default: every line of that hook
//   metric:<name>      a number over main-session API calls, not a count of matches; `re` is ignored, `want` is
//                      down|up, `by` the relative move that counts (default 0.1). Names:
//                        main-context-p50          median context (input + cache read + cache write) of a call
//                        cache-read-share          cache read / all input tokens
//                        main-compactions-per-day  compaction boundaries / days with a call
//                        session-start-tokens      median context of a main session's first call — what CLAUDE.md,
//                                                  memory, skills and tool lists cost before any work
//                      (`context-median`, `compactions-per-day` are the same). `signals_extra: [signal, …]` on the
//                      line are measured on the same calls. Baseline: `baseline["<name>"]` when the number was
//                      taken by hand (a token audit's table), else the 7 days before. works: moved `by` the right
//                      way · harmful: moved 2×`by` the wrong way · else no-effect; fewer than 20 calls (3 days for
//                      per-day, 10 sessions for starts) after → unclear-window.
// A line written after the fact carries `applied_at`: every window counts from it, not from `ts`.
//                      Why (2026-11-26): four token audits found the same ~190–200k context per call and none of
//                      their fixes could be checked — a regex count cannot say «the median context fell by 30%».
// Dedup: tool_use by id, tool_result by tool_use_id, reply text by message.id + block (resumed sessions copy
// history; a raw grep counts denies ~2.4x), an API call by message.id, a compaction by its uuid.
import fs from 'node:fs';
import { realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { projectFolders } from './discover.mjs';
import { claudeFactsCollector, claudeLaunch, promptText } from './origin.mjs';
import { turnAuthor } from './tool-typed.mjs';

const DAY = 86400e3;
const WINDOW = 7 * DAY;
const MIN_AFTER = 5;
const SMOKE = 2 * 3600e3;
const GIT_DAYS = 30;   // Claude Code deletes transcripts after ~30 days: an older change has nothing to be measured on
const ACTION = {
  alive: 'runs; whether behaviour moved needs a ledger line with a signal',
  works: '—', 'no-effect': 'reshape: predicate or hook', dead: 'delete or fold into what fires',
  external: 'runs outside what transcripts can name: read its runner\'s log, never delete from this table',
  untested: 'never cite as works', leaking: 'widen the scope', harmful: 'fix or revert today',
  'unclear-window': 're-check next run', unmeasurable: 'add a signal or accept as faith',
  decaying: 'check the rule is still loaded and not superseded; recurs after that → hook',
};

// ------------------------------------------------------------------ ledger

export function readLedger(file) {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return raw.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
}

/**
 * One change line per id, deterministically: the first well-formed copy (a JSON object, type "change", non-empty id)
 * wins; later copies are reported in `duplicates` (their ids) and never measured. Why (2026-12-16): 21 ids sat twice
 * in a ledger, a later copy of C-148 had lost its regex backslashes (0 hits against 307), and one id got two verdicts.
 * The ledger itself is never rewritten.
 */
/** Ledger rows with only the first copy of each change id kept (finding and other rows pass through). */
export function uniqueRows(rows) {
  const seen = new Set();
  return rows.filter((r) => {
    if (!r || r.type !== 'change' || typeof r.id !== 'string' || !r.id) return true;
    if (seen.has(r.id)) return false;
    seen.add(r.id);
    return true;
  });
}

export function changeRows(file) {
  const raw = readLedger(file);
  const rows = raw.filter((r) => r && r.type === 'change' && typeof r.id === 'string' && r.id);
  const seen = new Set(), unique = [], duplicates = [];
  rows.forEach((r) => { if (seen.has(r.id)) duplicates.push(r.id); else { seen.add(r.id); unique.push(r); } });
  return { unique, duplicates, total: rows.length, malformed: raw.length - raw.filter((r) => r && typeof r === 'object').length };
}

/** Rewrite only the changed lines (Map id → row); every other line keeps its bytes — the ledger is append-only history. */
function rewriteLines(file, changed) {
  const raw = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const done = new Set();   // only the first copy of a duplicated id — the one measure() reads
  const out = raw.map((l) => {
    try {
      const o = JSON.parse(l);
      if (o.type !== 'change' || !changed.has(o.id) || done.has(o.id)) return l;
      done.add(o.id);
      return JSON.stringify(changed.get(o.id));
    } catch { return l; }
  });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, out.join('\n') + '\n');
  fs.renameSync(tmp, file);
}

// ------------------------------------------------------------------ specs

/** A signal/occasion spec → {kind, names, field, hook, re}. */
function compile(spec) {
  const src = String(spec.src || '');
  const re = new RegExp(spec.re || '.', 'i');
  const [head, rest = ''] = src.split(':');
  if (head === 'tool') {
    const [names, field = null] = rest.split('.');
    const set = new Set(names.split('|'));
    if (set.has('Agent') || set.has('Task')) { set.add('Agent'); set.add('Task'); }
    return { kind: 'tool', names: set, field, re };
  }
  if (head === 'deny' || head === 'hooklog') return { kind: head, hook: rest, re };
  if (head === 'metric') return { kind: 'metric', name: metricName(rest), re };
  return { kind: head, re };   // assistant | user
}

// ------------------------------------------------------------------ numeric signals

const median = (xs) => {
  if (!xs.length) return null;
  const v = [...xs].sort((a, b) => a - b), m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

/** Each metric: which events it reads, how a window of them becomes one number, and how many make it trustworthy. */
export const METRICS = {
  'main-context-p50': {
    min: 20,
    of: (calls) => ({ value: median(calls.map((e) => e.ctx)), n: calls.length }),
    show: (v) => `${(v / 1000).toFixed(1)}k`,
  },
  'cache-read-share': {
    min: 20,
    of: (calls) => {
      const total = calls.reduce((x, e) => x + e.ctx, 0);
      return { value: total ? calls.reduce((x, e) => x + e.cr, 0) / total : null, n: calls.length };
    },
    show: (v) => `${(100 * v).toFixed(1)}%`,
  },
  'session-start-tokens': {
    min: 10,
    of: (calls) => {
      const starts = calls.filter((e) => e.start);
      return { value: median(starts.map((e) => e.ctx)), n: starts.length };
    },
    show: (v) => `${(v / 1000).toFixed(1)}k`,
  },
  'main-compactions-per-day': {
    min: 3,
    of: (calls, compacts) => {
      const days = new Set(calls.map((e) => new Date(e.t).toISOString().slice(0, 10))).size;
      return { value: days ? compacts.length / days : null, n: days };
    },
    show: (v) => `${v.toFixed(2)}/d`,
  },
};

const ALIAS = { 'context-median': 'main-context-p50', 'compactions-per-day': 'main-compactions-per-day' };

/** `metric:<name>` → the canonical name; an unknown one is an error, never a silent zero. */
export function metricName(src) {
  const raw = String(src).replace(/^metric:/, ''), name = ALIAS[raw] || raw;
  if (!METRICS[name]) throw new Error(`unknown metric: ${raw} (known: ${Object.keys(METRICS).join(', ')})`);
  return name;
}

/** When the change took effect: `applied_at` for a line written after the fact, else its `ts`. */
export const changeTime = (ch) => {
  const applied = Date.parse(ch.applied_at);
  return Number.isFinite(applied) ? applied : Date.parse(ch.ts);
};

/** The metric over [from, to). */
export function metricWindow(name, calls, compacts, from, to) {
  const inW = (e) => e.t >= from && e.t < to;
  return METRICS[name].of(calls.filter(inW), compacts.filter(inW));
}

/** Numeric verdict for one signal of a change made at `ts` (ms): before/after are {value, n}. */
export function metricVerdict(sig, ts, before, after, now = Date.now()) {
  const m = METRICS[metricName(sig.src)];
  if (!before || before.value == null) return 'unmeasurable';   // no baseline frozen and its transcripts are gone
  if (!['up', 'down'].includes(sig.want)) return 'unmeasurable';
  if (before.n == null || before.n < m.min || !after || after.n < m.min || after.value == null) return 'unclear-window';
  const by = Number(sig.by) > 0 ? Number(sig.by) : 0.1, up = sig.want === 'up';
  const b = before.value, a = after.value;
  const move = b ? (a - b) / b : a > 0 ? Infinity : 0;    // relative; from zero any rise is a full move
  const good = up ? move : -move;
  let v = good >= by ? 'works' : good <= -2 * by ? 'harmful' : 'no-effect';
  // Same fade test as the counted signals: the gain is gone in the last third of the window.
  const last = after.last;
  if (v === 'works' && last && last.n >= m.min && last.value != null && now - ts >= 3 * DAY
    && (up ? last.value <= b : last.value >= b)) v = 'decaying';
  return v;
}

function defaultOccasion(signal) {
  const src = String(signal.src || '');
  if (src.startsWith('tool:')) return { src: src.split('.')[0], re: '.' };
  if (src === 'assistant') return { src: 'reply', re: '.' };
  if (src === 'user') return { src: 'user', re: '.' };
  if (src.startsWith('hooklog:')) return { src, re: '.' };
  return { src: 'sessions', re: '.' };   // skill, deny:<hook>
}

// ------------------------------------------------------------------ transcript pass

/**
 * Lines of a file, one at a time, read in 1 MB chunks: memory grows with the longest line, not the file. A
 * transcript runs to hundreds of MB; `readFileSync` + `split` held the text and the line array at once (4.3 GB peak
 * on the nightly effect-watch run). Splits on the 0x0A byte, so a multi-byte character never straddles a chunk.
 */
export function* fileLines(file, chunk = 1 << 20) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return; }
  try {
    const buf = Buffer.allocUnsafe(chunk);
    let rest = [];   // pieces of the line the last chunk ended in the middle of
    for (;;) {
      let n;
      try { n = fs.readSync(fd, buf, 0, chunk, null); } catch { return; }
      if (!n) break;
      const view = buf.subarray(0, n);
      let from = 0, nl;
      while ((nl = view.indexOf(10, from)) !== -1) {
        if (rest.length) { rest.push(Buffer.from(view.subarray(from, nl))); yield Buffer.concat(rest).toString('utf8'); rest = []; }
        else yield view.toString('utf8', from, nl);
        from = nl + 1;
      }
      if (from < n) rest.push(Buffer.from(view.subarray(from)));
    }
    if (rest.length) yield Buffer.concat(rest).toString('utf8');
  } finally { fs.closeSync(fd); }
}

/** `since`: a file last written before it holds no event of any window — skipped unread (all projects = 4.9 GB). */
function transcriptFiles(project, scope = 'subtree', since = 0) {
  const out = [];
  const fresh = (p) => { try { return fs.statSync(p).mtimeMs >= since; } catch { return false; } };
  for (const { folder } of projectFolders(project, scope)) {
    let entries;
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(folder, e.name);
      if (e.isFile() && e.name.endsWith('.jsonl')) { if (fresh(p)) out.push({ file: p, session: e.name.slice(0, -6), main: true }); }
      else if (e.isDirectory()) {
        const walk = (d) => {
          let xs;
          try { xs = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
          for (const x of xs) {
            const q = path.join(d, x.name);
            if (x.isDirectory()) walk(q);
            else if (x.name.endsWith('.jsonl') && fresh(q)) out.push({ file: q, session: e.name, main: false });
          }
        };
        walk(path.join(p, 'subagents'));
      }
    }
  }
  return out;
}

const SLASH = /<command-name>\/?([^<\s]+)<\/command-name>/;
// Anchored: a deny is the result itself; the same text inside a grep or a report is a quote (2 of 13 «denies» were).
const DENY = /^\s*(PreToolUse|PostToolUse|Stop):\w* ?hook error: \[([^\]]+)\]/;
const HOOK_TEST = /hook_event_name|tool_input|HOOK_TEST/;
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2[ \t]*(?=\n|$)/g;
const hookName = (cmd) => path.basename(String(cmd).trim().split(/\s+/).pop() || '').replace(/\.[^.]+$/, '');

/**
 * One pass over every transcript; calls emit(event) once per deduplicated event:
 *   {type:'reply'|'assistant'|'user'|'tool'|'skill'|'deny'|'session', t, s, ...}
 */
export function scanTranscripts(project, emit, { scope = 'subtree', since = 0 } = {}) {
  const seenTool = new Set(), seenText = new Set(), seenReply = new Set(), seenUser = new Set(), seenDeny = new Set();
  const seenCall = new Set(), seenCompact = new Set();
  const hookTests = new Set();   // tool_use ids of calls that feed a payload to a hook — their denies are tests
  for (const { file, session, main } of transcriptFiles(project, scope, since)) {
    // The user's words only: an agent-launched session opens with the agent's brief, a headless run is all the
    // agent's (lib/origin.mjs) — counted as the user, they move every `user` signal without the user saying a word.
    const launchFacts = claudeFactsCollector();
    let opened = false, hadCall = false;
    for (const line of fileLines(file)) {
      if (!line) continue;
      const isResult = line.includes('"tool_result"');
      if (isResult && !line.includes('hook error')) continue;   // the bulk of the bytes, nothing to count
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      launchFacts.take(o);
      const t = Date.parse(o.timestamp);
      if (Number.isNaN(t)) continue;
      const s = session;
      const c = o.message?.content;
      if (main && !o.isSidechain && o.type === 'system' && o.subtype === 'compact_boundary') {
        const k = o.uuid || `${s}|${o.timestamp}`;
        if (!seenCompact.has(k)) { seenCompact.add(k); emit({ type: 'compact', t, s }); }
        continue;
      }
      if (o.type === 'assistant' && Array.isArray(c)) {
        const u = o.message?.usage;
        // One response is written as one line per content block, each with the same usage: one call per message id.
        if (u && main && !o.isSidechain && o.message.model !== '<synthetic>' && o.message.id) {
          // The file's first call is the session's start; a resumed file opens with a copied call, so it has none.
          const start = !hadCall;
          hadCall = true;
          if (!seenCall.has(o.message.id)) {
            seenCall.add(o.message.id);
            const cr = u.cache_read_input_tokens || 0;
            const total = (u.input_tokens || 0) + cr + (u.cache_creation_input_tokens || 0);
            if (total) emit({ type: 'call', t, s, ctx: total, cr, start });
          }
        }
        c.forEach((b, i) => {
          if (b?.type === 'text' && main && !o.isSidechain) {
            const k = `${o.message.id}|${i}|${(b.text || '').slice(0, 40)}`;
            if (seenText.has(k)) return;
            seenText.add(k);
            if (!seenReply.has(o.message.id)) { seenReply.add(o.message.id); emit({ type: 'reply', t, s }); }
            emit({ type: 'assistant', t, s, text: b.text });
          } else if (b?.type === 'tool_use' && !seenTool.has(b.id)) {
            seenTool.add(b.id);
            if (b.name === 'Bash' && HOOK_TEST.test(String(b.input?.command || ''))) hookTests.add(b.id);
            emit({ type: 'tool', t, s, name: b.name, input: b.input || {}, test: hookTests.has(b.id) });
            if (b.name === 'Skill' && b.input?.skill) emit({ type: 'skill', t, s, name: String(b.input.skill) });
          }
        });
      } else if (o.type === 'user') {
        if (Array.isArray(c) && isResult) {
          for (const b of c) {
            if (b?.type !== 'tool_result' || b.is_error === false || seenDeny.has(b.tool_use_id) || hookTests.has(b.tool_use_id)) continue;
            const text = typeof b.content === 'string' ? b.content : JSON.stringify(b.content);
            const m = DENY.exec(text);
            if (!m) continue;
            seenDeny.add(b.tool_use_id);
            emit({ type: 'deny', t, s, hook: hookName(m[2]), text });
          }
          continue;
        }
        if (!main || o.isSidechain || o.isMeta || o.isCompactSummary) continue;
        const text = typeof c === 'string' ? c
          : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text || '').join('\n') : '';
        if (!text.trim()) continue;
        const k = o.uuid || `${o.timestamp}|${text.slice(0, 40)}`;
        if (seenUser.has(k)) continue;
        seenUser.add(k);
        const slash = SLASH.exec(text);
        if (slash) emit({ type: 'skill', t, s, name: slash[1] });
        emit({ type: 'session', t, s });
        const said = promptText(o);
        const author = turnAuthor(o);
        // a typed turn may open with a tag of its own (<pasted_content>); a slash command's echo is not words
        if (!said || said.startsWith('Caveat:') || (author === 'user' ? /^<(?:command|local-command)-/ : /^</).test(said)) continue;
        if (author === 'harness' || (author === 'program' && opened)) continue;
        const launch = claudeLaunch(launchFacts.facts);
        const own = author !== 'program' && (launch.by === 'user' || (launch.how !== 'headless' && opened));
        opened = true;
        if (own) emit({ type: 'user', t, s, text: said });
      } else if (o.type === 'attachment' && o.attachment?.type === 'hook_blocking_error') {
        const a = o.attachment;
        const k = `${s}|${o.timestamp}|${a.blockingError?.command || ''}`;
        if (seenDeny.has(k)) continue;
        seenDeny.add(k);
        emit({ type: 'deny', t, s, hook: hookName(a.blockingError?.command || ''), text: a.blockingError?.blockingError || '' });
      }
    }
  }
}

/** Hook-log lines, project and global, test runs dropped. */
export function readHookLog(project, scope = 'subtree', sessions = new Set()) {
  const out = [];
  const local = path.resolve(project, '.claude/state/hooks');
  for (const dir of new Set([local, path.join(os.homedir(), '.claude/state/hooks')])) {
    let files;
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      for (const l of fileLines(path.join(dir, f))) {
        if (!l) continue;
        try {
          const o = JSON.parse(l);
          if (scope !== 'all' && dir !== local && !sessions.has(o.session)) continue;
          if (!o.test) out.push({ type: 'hooklog', t: Date.parse(o.ts), s: o.session, hook: o.hook, text: `${o.decision} ${o.reason || ''} ${o.target || ''}` });
        } catch { /* skip */ }
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ matching + measuring

// A skill or agent of a nested `.claude` is called both bare and as `<project>:<name>` (`pricehub:vault-write`): a name
// matches in either form, so a hand-written `^vault-write$` counts the prefixed loads too.
const NAMED = new Set(['skill', 'subagent_type']);
const nameIs = (re, v) => re.test(v) || re.test(v.replace(/^[\w.-]+:/, ''));

function matches(spec, ev) {
  switch (spec.kind) {
    case 'reply': return ev.type === 'reply';
    case 'assistant': case 'user': return ev.type === spec.kind && spec.re.test(ev.text);
    case 'sessions': return ev.type === 'session';
    case 'skill': return ev.type === 'skill' && nameIs(spec.re, ev.name);
    case 'deny': return ev.type === 'deny' && ev.hook.includes(spec.hook) && spec.re.test(ev.text);
    case 'hooklog': return ev.type === 'hooklog' && ev.hook === spec.hook && spec.re.test(ev.text);
    case 'tool': {
      if (ev.type !== 'tool' || ev.test || !spec.names.has(ev.name)) return false;
      const i = ev.input;
      if (spec.field) {
        if (i[spec.field] === undefined || i[spec.field] === null) return false;
        return NAMED.has(spec.field) ? nameIs(spec.re, String(i[spec.field])) : spec.re.test(String(i[spec.field]));
      }
      // A heredoc body is data (a script, a quote), not the command being run.
      return spec.re.test(i.command != null ? String(i.command).replace(HEREDOC, '') : String(i.file_path ?? JSON.stringify(i)));
    }
    default: return false;
  }
}

function count(hits, occ, perSession, from, to) {
  const inW = (e) => e.t >= from && e.t < to;
  if (!perSession) return { hits: hits.filter(inW).length, occasions: occ.filter(inW).length };
  const occS = new Set(occ.filter(inW).map((e) => e.s));
  const hitS = new Set(hits.filter((e) => inW(e) && occS.has(e.s)).map((e) => e.s));
  return { hits: hitS.size, occasions: occS.size };
}

const rate = (w) => (w && w.occasions ? w.hits / w.occasions : 0);

// A change can work for three days and then fade: the sum over the window still says `works` (C-4, the Ideas tail:
// 6.2% → 4.1% → 3.8% of replies by thirds, 2026-10-02). So a `works` whose gain is gone in the last third of the
// window — back to the baseline rate or worse — is `decaying`. Not for deny: there a fire is the success itself.
// A third shorter than a day is a topic change, not a trend (C-107 read «decaying» 5 h after its change).
export function verdict(change, before, after, hookLogStart, now = Date.now()) {
  const v = baseVerdict(change, before, after, hookLogStart, now);
  const last = after && after.last, want = change.signal && (change.signal.want || 'down');
  if (v !== 'works' || !last || last.occasions < MIN_AFTER || now - changeTime(change) < 3 * DAY
    || String(change.signal.src).startsWith('deny:')) return v;
  const rb = rate(before), ra = rate(after), rl = rate(last);
  const down = want === 'down' || want === 'zero';
  return (down ? ra < rb && rl >= rb : ra > rb && rl <= rb) ? 'decaying' : v;
}

function baseVerdict(change, before, after, hookLogStart, now) {
  const sig = change.signal;
  if (!sig) return 'unmeasurable';
  const src = String(sig.src || ''), want = sig.want || 'down';
  // A hook with no log line for a full window of logging is not running (or never triggered); before that, too early.
  // The window counts from the later of the change and the log's start: a hook changed before logging began and
  // silent through a full window since is just as dead.
  if (src.startsWith('hooklog:') && !after.occasions) {
    const from = Math.max(changeTime(change), hookLogStart ?? Infinity);
    return now - from >= WINDOW ? 'untested' : 'unclear-window';
  }
  // Liveness (rows from git): it runs at all — a load, a call, a log line; `fires` also wants a decision.
  if (want === 'alive' || want === 'fires') {
    if (after.hits) return 'alive';
    if (change.launcher) return 'external';   // runs where no transcript can name it: unseen, not dead
    if (want === 'fires') return 'untested';   // has log lines, never denied, blocked, deferred or injected
    return now - changeTime(change) >= WINDOW ? 'untested' : 'unclear-window';
  }
  if (src.startsWith('deny:') || src === 'skill') return after.hits ? 'alive' : 'untested';
  if (!['zero', 'up', 'down', 'present', 'same'].includes(want)) return 'unmeasurable';
  if (before?.occasions < MIN_AFTER || !Number.isFinite(before?.occasions) || after.occasions < MIN_AFTER) return 'unclear-window';
  const rb = rate(before), ra = rate(after);
  if (want === 'same') return Math.abs(ra - rb) <= Math.abs(rb) * (Number(sig.by) || 0.1) ? 'stable' : 'changed';
  if (Number(sig.by) > 0 && ['down', 'up'].includes(want)) {
    if (!rb) return ra ? 'changed' : 'untested';
    const move = (ra / rb - 1) * (want === 'down' ? -1 : 1);
    return move >= sig.by ? 'works' : move <= -sig.by ? 'harmful' : 'no-effect';
  }
  if (want === 'present') return ra >= 0.5 && ra > rb ? 'works' : 'no-effect';
  if (want === 'up') {
    if (!rb) return ra > 0 ? 'works' : 'no-effect';
    return ra >= 1.5 * rb ? 'works' : ra <= 0.5 * rb ? 'harmful' : 'no-effect';
  }
  if (!before.hits && !after.hits) return 'untested';   // down|zero with nothing to prevent either side
  if (want === 'zero' && !after.hits) return 'works';
  if (ra <= 0.5 * rb) return 'works';
  if (rb && ra >= 2 * rb) return 'harmful';
  return 'no-effect';
}

// ------------------------------------------------------------------ changes from git

const SCRIPT = /\.(sh|mjs|cjs|js|py)$/;

function git(dir, args) {
  try { return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256e6 }); } catch { return null; }
}

/**
 * A path relative to a config root (a .claude dir, ~/.claude) → {kind, name}, or null when it does not shape agent
 * behaviour (tests, retired hooks, the claude.ai skills Claude Code syncs in). A script under hooks/ that no settings file
 * wires is a library: `hook-support`, it has no log of its own. Rules, settings and memory are named by path.
 */
export function artifactOf(r, wired = null) {
  const p = r.split('/'), base = p[p.length - 1], stem = base.replace(/\.[^.]+$/, '');
  if (r === 'CLAUDE.md' || p[0] === 'rules') return { kind: 'rule', name: r };
  if (p[0] === 'skills' && p.length > 2) return p[1] === 'synced' ? null : { kind: 'skill', name: p[1] };
  if (p[0] === 'agents' && p.length === 2 && base.endsWith('.md')) return { kind: 'agent', name: stem };
  if (p[0] === 'hooks') {
    if (p.some((x) => x === '_retired' || x.startsWith('.')) || /^test|selftest/.test(stem)) return null;
    if (SCRIPT.test(base) && !p.includes('_lib') && (!wired || wired.has(stem))) return { kind: 'hook', name: stem };
    return { kind: 'hook-support', name: p.length > 2 ? p.slice(0, 2).join('/') : r };
  }
  if (p.length === 1 && /^settings(\.local)?\.json$|\.config\.json$/.test(base)) return { kind: 'settings', name: r };
  if (p[0] === 'memory' && (base === 'MEMORY.md' || base.startsWith('feedback_'))) return { kind: 'memory', name: r };
  if ((p[0] === 'bin' || p[0] === 'tools') && p.length === 2 && !base.startsWith('.')) return { kind: 'tool', name: stem };
  return null;
}

/** Hook script names wired in these .claude dirs' settings — a hook logs under the same name (hook-log.sh). */
function wiredHooks(dirs) {
  const set = new Set();
  for (const f of dirs.flatMap((d) => [path.join(d, 'settings.json'), path.join(d, 'settings.local.json')])) {
    let o;
    try { o = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    for (const groups of Object.values(o.hooks || {})) for (const g of groups || []) for (const h of g.hooks || []) if (h.command) set.add(hookName(h.command));
  }
  return set;
}

/**
 * Config roots to read: ~/.claude first (its rows are global), then the project's .claude dirs, and for each a skill
 * symlinked from another repo (the kit, the vault) — its history lives in that repo. A target already taken stays
 * with the first root: a skill linked both globally and from the project is global.
 */
function configRoots(project) {
  const roots = [], seen = new Set();
  const take = (dir, scope, skill = null) => {
    let real;
    try { real = realpathSync(dir); } catch { return null; }
    const top = git(real, ['rev-parse', '--show-toplevel'])?.trim();
    if (!top || seen.has(real)) return null;
    seen.add(real);
    const root = { top, rel: path.relative(top, real), scope, skill, dir: real, links: new Set() };
    roots.push(root);
    return root;
  };
  const claudeDirs = [[path.join(os.homedir(), '.claude'), 'global'], [path.join(project, '.claude'), 'project']];
  try {
    for (const e of fs.readdirSync(project, { withFileTypes: true })) if (e.isDirectory()) claudeDirs.push([path.join(project, e.name, '.claude'), 'project']);
  } catch { /* no project dir */ }
  for (const [dir, scope] of claudeDirs) {
    const root = take(dir, scope);
    if (!root) continue;
    let skills = [];
    try { skills = fs.readdirSync(path.join(dir, 'skills'), { withFileTypes: true }); } catch { /* none */ }
    // A linked skill's content history is in its target's repo; here git sees only the link itself.
    for (const s of skills) if (s.isSymbolicLink()) { root.links.add(s.name); take(path.join(dir, 'skills', s.name), scope, s.name); }
  }
  return roots;
}

/** Hand ledger line → the artifacts its paths name (repo-relative paths, kit payload paths). */
function handArtifacts(row) {
  return (row.paths || []).map((p) => {
    const i = p.lastIndexOf('.claude/'), j = p.indexOf('/payload/');
    const r = i > -1 ? p.slice(i + 8) : j > -1 ? p.slice(j + 9) : p;
    return artifactOf(r.replace(/\/$/, '/x'));
  }).filter(Boolean);
}

/** The hook's script text, plus its folder's other scripts when it lives in its own folder (a lib it sources). */
function hookText(file) {
  const dir = path.dirname(file);
  const files = path.basename(dir) === 'hooks' ? [file]
    : (() => { try { return fs.readdirSync(dir).filter((f) => SCRIPT.test(f)).map((f) => path.join(dir, f)); } catch { return [file]; } })();
  return files.map((f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } }).join('\n');
}

// A hook that can say no or speak: deny / block / defer by exit 2, inject by additionalContext or a marked decision.
const DECIDES = /hook_log\s+(deny|block|inject|defer)\b|\bexit 2\b|process\.exit\(2\)|exitCode\s*=\s*2|decision\s*=\s*['"](deny|block|inject|defer)|permissionDecision|additionalContext/;

/** The behaviour a row from git can be measured on without anyone picking a regex: liveness of its kind. */
function liveness(a, file) {
  const name = a.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sessions = { src: 'sessions', re: '.' };
  switch (a.kind) {
    case 'hook': {
      // Measured on the shared hook log — a hook keeping its own log would read as dead. A guard or injector is alive
      // when it decides; a recorder (snapshots, a skill-load log) decides nothing by design, and lives by its passes.
      const text = hookText(file);
      if (!/hook[-_]log|hookLog/.test(text)) return { signal: null, occasion: null, note: 'writes no shared hook log' };
      return DECIDES.test(text)
        ? { signal: { src: `hooklog:${a.name}`, re: '^(deny|block|defer|inject)', want: 'fires' }, occasion: null }
        : { signal: { src: `hooklog:${a.name}`, re: '^pass', want: 'alive' }, occasion: null, note: 'recorder: lives by its passes' };
    }
    case 'skill': return { signal: { src: 'skill', re: `^${name}$`, want: 'alive' }, occasion: null };
    case 'agent': return { signal: { src: 'tool:Agent.subagent_type', re: `^${name}$`, want: 'alive' }, occasion: sessions };
    case 'tool': return { signal: { src: 'tool:Bash.command', re: `(^|[\\s/])${name}(?![\\w.-])`, want: 'alive' }, occasion: sessions };
    default: return { signal: null, occasion: null };   // rule, memory, settings, hook-support: no mechanical signal
  }
}

// An agent or skill can run where no transcript names it: a script starts `claude -p` with its definition as the prompt
// (pricehub-query-watch: launchd → .claude/query-watch/run.sh → `--append-system-prompt` from agents/<name>.md — its
// sessions exist, but no Agent call or Skill load says whose they are). With nothing to count, such a row is `external`,
// not `dead`: its liveness is the runner's own log. Launchers are scripts in the config dirs that run Claude headless.
const HEADLESS = /\bclaude\s+(?:[^\n;|&]*\s)?(?:-p|--print)\b/;
const LAUNCH_SKIP = new Set(['state', 'worktrees', 'node_modules', 'projects', 'plugins', 'jobs', 'file-history', 'shell-snapshots',
  'cache', 'sessions', 'backups', 'archive', 'paste-cache', 'telemetry', 'tasks', 'todos', 'debug', 'agent-memory', 'session-env']);

function findLaunchers(roots) {
  const out = [];
  const walk = (dir, top, depth) => {
    let es;
    try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3 && !LAUNCH_SKIP.has(e.name) && !e.name.startsWith('.')) walk(p, top, depth + 1);
      else if (e.isFile() && SCRIPT.test(e.name)) {
        let text = '';
        try { if (fs.statSync(p).size < 256e3) text = fs.readFileSync(p, 'utf8'); } catch { /* unreadable */ }
        if (HEADLESS.test(text)) out.push({ file: p, rel: path.relative(top, p), text });
      }
    }
  };
  for (const r of roots) if (!r.skill) walk(r.dir, r.top, 0);
  // What starts them on a schedule: launchd agents and the crontab. A plist may run another checkout of the same repo,
  // so a launcher is found there by its repo-relative path.
  let sched = [];
  const la = path.join(os.homedir(), 'Library/LaunchAgents');
  try { sched = fs.readdirSync(la).filter((f) => f.endsWith('.plist')).map((f) => ({ name: `launchd ${f.replace(/\.plist$/, '')}`, text: fs.readFileSync(path.join(la, f), 'utf8') })); } catch { /* not macOS */ }
  try { sched.push({ name: 'crontab', text: execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }) }); } catch { /* none */ }
  for (const l of out) l.sched = sched.find((s) => s.text.includes(l.rel))?.name || null;
  return out;
}

function launcherOf(a, launchers) {
  if (a.kind !== 'agent' && a.kind !== 'skill') return null;
  const n = a.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ref = a.kind === 'agent' ? new RegExp(`agents/${n}\\.md\\b|--agents?[= ]['"]?${n}\\b`) : new RegExp(`skills/${n}/SKILL\\.md\\b`);
  const l = launchers.find((x) => ref.test(x.text) && !x.rel.includes(`skills/${a.name}/`));   // not the skill's own scripts
  return l ? `launched by ${l.rel}${l.sched ? ` (${l.sched})` : ''}: no Agent call or Skill load to count — read that runner's log` : null;
}

/**
 * Change rows from git since `since`: one per artifact — its latest burst (commits less than SMOKE apart) — unless a
 * hand ledger line covers that burst (same commit, or the same artifact within 6 h of it). Skipped: a root commit (the
 * first snapshot of a repo, not a change) and an artifact whose files are gone (retired, moved).
 */
export function gitChanges(project, hand, since) {
  const roots = configRoots(project);
  const launchers = findLaunchers(roots);
  const wired = { global: wiredHooks([path.join(os.homedir(), '.claude')]), project: wiredHooks(roots.filter((r) => r.scope === 'project' && !r.skill).map((r) => r.dir)) };
  // Seen by commit AND file: a second clone of the same repo repeats both; two linked skills of one repo share a
  // commit but not a file — keyed by commit alone, the second skill lost every commit the first one had.
  const byArtifact = new Map(), seen = new Set();
  for (const root of roots) {
    const paths = root.skill || !root.rel ? [root.rel || '.'] : [`${root.rel}/`, path.join(path.dirname(root.rel), 'CLAUDE.md')];
    const out = git(root.top, ['log', `--since=${new Date(since).toISOString()}`, '--no-merges', '--name-only',
      '--format=%x1e%H%x1f%P%x1f%cI%x1f%s%x1f%b%x1f', '--', ...paths]);
    if (!out) continue;
    for (const rec of out.split('\x1e').slice(1)) {
      const [sha, parents, iso, subject, body, files = ''] = rec.split('\x1f');
      if (!parents.trim()) continue;   // a root commit: the first snapshot, not a change
      const session = /^Session:\s*(\S+)/m.exec(body)?.[1] || null;
      for (const f of files.split('\n').map((s) => s.trim()).filter(Boolean)) {
        if (seen.has(`${sha}|${f}`)) continue;
        seen.add(`${sha}|${f}`);
        const r = root.rel && f.startsWith(`${root.rel}/`) ? f.slice(root.rel.length + 1) : f;
        const a = root.skill ? { kind: 'skill', name: root.skill } : artifactOf(r, wired[root.scope]);
        if (!a || (a.kind === 'skill' && !root.skill && root.links.has(a.name))) continue;
        if (['rule', 'settings', 'memory'].includes(a.kind) && root.scope === 'project') a.name = f;
        const key = `${root.scope}|${a.kind}|${a.name}`;
        if (!byArtifact.has(key)) byArtifact.set(key, { a, scope: root.scope, top: root.top, commits: new Map() });
        const c = byArtifact.get(key).commits;
        if (!c.has(sha)) c.set(sha, { sha, t: Date.parse(iso), subject, session, files: [] });
        c.get(sha).files.push(f);
      }
    }
  }
  const rows = [];
  for (const { a, scope, top, commits } of byArtifact.values()) {
    const cs = [...commits.values()].sort((x, y) => y.t - x.t);
    const burst = [cs[0]];
    for (const c of cs.slice(1)) { if (burst[burst.length - 1].t - c.t < SMOKE) burst.push(c); else break; }
    const live = [...new Set(burst.flatMap((c) => c.files))].map((f) => path.join(top, f)).filter((f) => fs.existsSync(f));
    if (!live.length) continue;
    const start = burst[burst.length - 1].t, end = burst[0].t;
    // A ledger line covers only the artifacts it names: a commit touching two hooks with a line for one leaves the
    // other unmeasured otherwise. A line naming no path covers its whole commit.
    const fam = (k) => (k.startsWith('hook') ? 'hook' : k);
    const covered = hand.some((h) => {
      const named = handArtifacts(h);
      if (named.length && !named.some((x) => fam(x.kind) === fam(a.kind) && a.name.endsWith(x.name))) return false;
      if (h.commit && burst.some((c) => c.sha.startsWith(h.commit))) return true;
      const ht = Date.parse(h.ts);
      return named.length > 0 && ht >= start - 3 * SMOKE && ht <= end + 3 * SMOKE;
    });
    if (covered) continue;
    rows.push({
      type: 'change', source: 'git', id: `G:${scope === 'global' ? '~/' : ''}${a.name}`, ts: new Date(start).toISOString(),
      session: burst[burst.length - 1].session, kind: a.kind, scope, commit: burst[0].sha.slice(0, 8), commits: burst.length,
      edits: cs.length, paths: [...new Set(burst.flatMap((c) => c.files))], class: burst[0].subject, ...liveness(a, live[0]),
      launcher: launcherOf(a, launchers),
    });
  }
  return rows.sort((x, y) => Date.parse(x.ts) - Date.parse(y.ts));
}

// ------------------------------------------------------------------ measure

/**
 * Measure ledger changes (and, unless `ids` or `git:false`, the rows from git). A global change is measured on every
 * project's transcripts, a project change on this project's. Returns ledger rows in ledger order, then git rows.
 */
export function measure({ project, ledger, ids = null, now = Date.now(), git: useGit = true, days = GIT_DAYS, errors = null, stats = null }) {
  const led = changeRows(ledger);
  if (stats) Object.assign(stats, { total: led.total, unique: led.unique.length, duplicates: led.duplicates, malformed: led.malformed });
  const hand = led.unique.filter((r) => !ids || ids.includes(r.id));
  const all = [...hand, ...(useGit && !ids ? gitChanges(project, led.unique, now - days * DAY) : [])];
  const res = new Map();
  for (const scope of ['subtree', 'all']) {
    const group = all.filter((ch) => (ch.scope === 'global') === (scope === 'all'));
    measureGroup(project, group, now, scope, errors).forEach((r, i) => res.set(group[i], r));
  }
  // With `stats` (the CLI) a line that failed to measure becomes a diagnostic row instead of a hole or a crash.
  return withRechecks(ledger, all.map((ch) => res.get(ch) ?? (stats ? {
    id: ch.id, source: ch.source || 'ledger', scope: ch.scope || null, ts: ch.ts, kind: ch.kind, class: ch.class,
    signal: ch.signal ? ch.signal.src : null, before: null, after: null, verdict: 'error', recorded: ch.verdict || null,
    action: 'fix the ledger line', note: errors?.get(ch.id) || 'not measured',
  } : null)));
}

/**
 * A `type:"recheck"` line is a verdict taken by hand on the outcome when the change's signal turned out a proxy:
 *   {"type":"recheck","ts":"<iso>","id":"C-n","verdict":"works|no-effect|harmful|dead|retired","measured":"<outcome and its
 *    numbers>","proxy":"<why the signal misled>","action":"kept|fixed <commit>|deleted <commit>|moved to <card>"}
 * The latest one per id replaces the printed verdict, recorded says «rechecked <date>», the signal's own verdict stays in
 * `measured`. Why (2026-12-16): 4 «harmful» and 5 «dead» came from signals that counted something else — SendMessage
 * calls that a later rule prescribes, «что за» inside «что записал», every session as the occasion of a call-transcript
 * skill — and each audit re-reported them, since the ledger is never rewritten.
 */
export function withRechecks(ledger, rows) {
  const latest = new Map();
  for (const r of readLedger(ledger)) {
    if (r && r.type === 'recheck' && typeof r.id === 'string' && r.verdict) latest.set(r.id, r);
  }
  if (!latest.size) return rows;
  return rows.map((row) => {
    const rc = row && latest.get(row.id);
    if (!rc) return row;
    if (row.verdict === 'error') return { ...row, historicalRecheck: rc.verdict };
    return { ...row, evidence: 'recheck', measured: { verdict: row.verdict, before: row.before, after: row.after }, verdict: rc.verdict,
      recorded: `rechecked ${String(rc.ts || '').slice(0, 10)}`, action: rc.action || '—', note: rc.measured || row.note };
  });
}

/** One numeric signal of a change: the hand baseline when the line has one, else the 7 days before. */
function measureMetric(ch, signal, sp, ts, now) {
  const name = metricName(signal.src);
  const hand = ch.baseline?.[name] ?? ch.baseline?.[String(signal.src).replace(/^metric:/, '')];
  const before = Number.isFinite(hand) ? { value: hand, n: ch.baseline.n ?? null }
    : metricWindow(name, sp.calls, sp.compacts, ts - WINDOW, ts);
  const start = Math.max(ts, now + 1 - WINDOW);
  const after = metricWindow(name, sp.calls, sp.compacts, start, now + 1);
  after.last = metricWindow(name, sp.calls, sp.compacts, start + (2 * (now - start)) / 3, now + 1);
  return { signal: signal.src, metric: name, before, after, verdict: metricVerdict(signal, ts, before, after, now) };
}

// With `errors` (a Map) one bad line (unknown metric, broken regex) is recorded there under its id and measured as
// null: the transcripts are scanned once for everyone. Without it the first bad line throws, as the CLI wants.
function measureGroup(project, changes, now, scope, errors = null) {
  // A counted extra has its own denominator and baseline. Never borrow those of the main signal.
  const children = new Map();
  const expanded = changes.flatMap(ch => {
    const extras = (ch.signals_extra || []).map((s, i) => ({
      ...ch, signal: s, occasion: s.occasion ?? null, signals_extra: [],
      baseline: ch.baseline?.extras?.[i] ?? (String(s.src).startsWith('metric:') ? ch.baseline : null),
    }));
    children.set(ch, extras);
    return [ch, ...extras];
  });
  const specs = [];
  const bad = new Set();
  const guard = (ch, fn) => {
    try { return fn(); } catch (error) {
      if (!errors) throw error;
      errors.set(ch.id, error.message); bad.add(ch); return null;
    }
  };
  for (const ch of expanded) {
    if (!ch.signal) continue;
    guard(ch, () => {
      const sig = compile(ch.signal);
      if (sig.kind === 'metric') {
        specs.push({ ch, sig, calls: [], compacts: [] });
        return;
      }
      const occ = compile(ch.occasion || defaultOccasion(ch.signal));
      // Counted in sessions when the occasion is a session, or the signal is a skill load (one load per session is enough).
      specs.push({ ch, sig, occ, perSession: sig.kind === 'skill' || occ.kind === 'sessions', hits: [], occs: [] });
    });
  }
  const sessions = new Set();
  const feed = (ev) => {
    if (ev.type === 'session' && ev.s) sessions.add(ev.s);
    for (const sp of specs) {
      if (sp.sig.kind === 'metric') {
        if (ev.type === 'call') sp.calls.push(ev);
        else if (ev.type === 'compact') sp.compacts.push(ev);
        continue;
      }
      if (matches(sp.sig, ev)) sp.hits.push({ t: ev.t, s: ev.s });
      if (matches(sp.occ, ev)) sp.occs.push({ t: ev.t, s: ev.s });
    }
  };
  let hookLogStart = null;
  if (specs.length) {
    const since = Math.min(...specs.map((sp) => changeTime(sp.ch))) - WINDOW;
    scanTranscripts(project, feed, { scope, since });
    const log = readHookLog(project, scope, sessions);
    log.forEach(feed);
    hookLogStart = log.reduce((m, e) => (m === null || e.t < m ? e.t : m), null);
  }
  return changes.map(ch => {
    const group = [ch, ...children.get(ch)];
    if (group.some(x => bad.has(x))) return null;
    return guard(ch, () => {
      const [main, ...extra] = group.map(x => measureOne(x, now));
      return { ...main, extra: extra.map(({ signal, metric, before, after, verdict }) => ({ signal, metric, before, after, verdict })),
        coverage: 'Claude transcripts and scoped hook logs', evidence: 'signal' };
    });
  });

  function measureOne(ch, now) {
    const sp = specs.find((x) => x.ch === ch);
    const ts = changeTime(ch);
    let before = null, after = null;
    if (sp && sp.sig.kind === 'metric') {
      const main = measureMetric(ch, ch.signal, sp, ts, now);
      return { id: ch.id, source: ch.source || 'ledger', scope: ch.scope || null, ts: ch.ts, kind: ch.kind, class: ch.class,
        lens: ch.lens ?? null, ...main, recorded: ch.verdict || null, action: ACTION[main.verdict] };
    }
    if (sp) {
      // The author's smoke tests and live checks sit right around the change: for actions (tool calls, guard fires)
      // the 2 h on each side of it are not behaviour. Text signals keep them — a reply right after a rule is compliance.
      if (sp.sig.kind === 'deny' || sp.sig.kind === 'tool') {
        const far = (e) => Math.abs(e.t - ts) >= SMOKE;
        sp.hits = sp.hits.filter(far);
        sp.occs = sp.occs.filter(far);
      }
      const b = ch.baseline && Number.isFinite(ch.baseline.hits) ? ch.baseline : count(sp.hits, sp.occs, sp.perSession, ts - WINDOW, ts);
      before = { hits: b.hits, occasions: b.occasions };
      const start = Math.max(ts, now + 1 - WINDOW);
      after = count(sp.hits, sp.occs, sp.perSession, start, now + 1);
      after.last = count(sp.hits, sp.occs, sp.perSession, start + (2 * (now - start)) / 3, now + 1);   // last third, for decaying
    }
    const v = sp ? verdict(ch, before, after, hookLogStart, now) : 'unmeasurable';
    return {
      id: ch.id, source: ch.source || 'ledger', scope: ch.scope || null, ts: ch.ts, kind: ch.kind, class: ch.class,
      lens: ch.lens ?? null, signal: ch.signal ? ch.signal.src : null, before, after, verdict: v, recorded: ch.verdict || null, action: ACTION[v],
      ...(ch.source === 'git' ? { commit: ch.commit, commits: ch.commits, edits: ch.edits, session: ch.session, paths: ch.paths,
        note: ch.note || (v === 'external' ? ch.launcher : null) } : {}),
    };
  }
}

// ------------------------------------------------------------------ CLI

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
}

/** A window as text: hits/occasions, or for a metric its value and how many calls (days) it rests on. */
export function fmt(w, src = '') {
  if (!w) return '—';
  if (!String(src).startsWith('metric:')) return `${w.hits}/${w.occasions}`;
  if (w.value == null) return `— (n=${w.n ?? 0})`;
  const shown = METRICS[metricName(src)].show(w.value);
  return w.n == null ? `${shown} (by hand)` : `${shown} (n=${w.n})`;
}

// Legacy arithmetic labels stay available to callers of measure(). Public reports distinguish them from outcomes.
export function reportSignal(row) {
  if (!row || row.evidence === 'recheck' || row.verdict === 'error') return row;
  const trend = { works: 'toward-target', harmful: 'away-from-target', 'no-effect': 'below-threshold',
    decaying: 'fading', dead: 'unobserved' }[row.verdict];
  return { ...row, verdict: trend || row.verdict, action: trend ? 'verify eligible cases and outcomes' : row.action,
    ...(row.extra ? { extra: row.extra.map(reportSignal) } : {}) };
}

function main() {
  const project = path.resolve(arg('project', process.cwd()));
  const ledger = path.resolve(arg('ledger', path.join(project, '.claude/state/chat-audit/ledger.jsonl')));
  const ids = arg('id') ? arg('id').split(',') : null;
  const now = arg('now') ? Date.parse(arg('now')) : Date.now();   // re-check a past state: what the table said then
  if (process.argv[2] === 'record') {
    const all = process.argv.includes('--all');
    if (!ids && !all) { console.error('record needs --id C-n[,C-m] or --all'); process.exitCode = 2; return; }
    const want = changeRows(ledger).unique.filter((r) => r.signal && (ids ? ids.includes(r.id) : !r.baseline));
    const res = measure({ project, ledger, ids: want.map((r) => r.id) });
    for (const r of want) {
      const m = res.find((x) => x.id === r.id);
      const at = new Date().toISOString().slice(0, 10);
      // A metric baseline is keyed by metric name, like a token audit's hand-taken one; extras too.
      r.baseline = m.metric
        ? Object.fromEntries([['days', 7], ['at', at], ['n', m.before.n], ...[m, ...m.extra].filter(x => x.metric).map((x) => [x.metric, x.before.value])])
        : { days: 7, hits: m.before.hits, occasions: m.before.occasions, at };
      if (m.extra?.length) r.baseline.extras = m.extra.map(x => x.metric ? { [x.metric]: x.before.value, n: x.before.n } : x.before);
    }
    rewriteLines(ledger, new Map(want.map((r) => [r.id, r])));
    // The owner reads the verdict message by this name (effect-watch → Telegram): English `class` is not for him.
    const nameless = want.filter((r) => !String(r.class_ru || '').trim()).map((r) => r.id);
    if (nameless.length) console.error(`warning: ${nameless.join(', ')} ha${nameless.length > 1 ? 've' : 's'} no class_ru — add the failure class in plain Russian (≤12 words: what was fixed) to the ledger line; the owner's verdict message shows it`);
    console.log(`baseline frozen for ${want.length} change line(s): ${want.map((r) => `${r.id} ${JSON.stringify(r.baseline)}`).join(', ')}`);
    return;
  }
  const days = Number(arg('days', GIT_DAYS));
  const errors = new Map(), stats = {};
  const res = measure({ project, ledger, ids, now, git: !process.argv.includes('--no-git'), days, errors, stats }).map(reportSignal);
  if (process.argv.includes('--json')) { console.log(JSON.stringify(res, null, 2)); return; }
  console.log('Coverage: Claude transcripts and scoped hook logs. Signals need outcome checks. Codex usage is in the slice.');
  for (const r of res) for (const x of r.extra || []) console.log(`${r.id} extra ${x.signal}: ${fmt(x.before, x.signal)} -> ${fmt(x.after, x.signal)} (${x.verdict})`);
  const table = (head, rows) => {
    const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
    const line = (r) => r.map((c, i) => String(c).padEnd(w[i])).join('  ').trimEnd();
    console.log(line(head));
    rows.forEach((r) => console.log(line(r)));
  };
  const tally = (rs) => {
    const t = {};
    rs.forEach((r) => { t[r.verdict] = (t[r.verdict] || 0) + 1; });
    return Object.entries(t).map(([k, v]) => `${k} ${v}`).join(' · ');
  };
  const hand = res.filter((r) => r.source !== 'git'), auto = res.filter((r) => r.source === 'git');
  const measured = hand.filter((r) => r.signal), rest = hand.filter((r) => !r.signal);
  const aft = (r) => fmt(r.after, r.signal) + (r.verdict === 'decaying' ? ` (last ⅓ ${fmt(r.after.last, r.signal)})` : '');
  table(['id', 'kind', 'class', 'before', 'after', 'verdict', 'recorded', 'action'],
    measured.map((r) => [r.id, r.kind || '', String(r.class || '').slice(0, 48), fmt(r.before, r.signal), aft(r), r.verdict, r.recorded || '', r.action]));
  const dupIds = [...new Set(stats.duplicates)];
  const failed = hand.filter((r) => r.verdict === 'error');
  const unsupported = failed.filter((r) => /unknown metric/.test(r.note || ''));
  console.log(`\nledger lines of type change: ${stats.total} · unique ids: ${stats.unique} · duplicate copies skipped: ${stats.duplicates.length}`
    + ` (${dupIds.length} ids: ${dupIds.join(' ') || '—'}; the first well-formed copy is used) · malformed lines: ${stats.malformed}`);
  console.log(`measured: ${measured.length - failed.length} · no signal (unmeasurable): ${rest.length} · unsupported metric: ${unsupported.length} · other errors: ${failed.length - unsupported.length}`);
  failed.forEach((r) => console.log(`ERROR ${r.id}: ${r.note}`));
  console.log(`${hand.length} ledger changes: ${tally(hand)}`);
  if (rest.length) console.log(`unmeasurable (signal:null): ${rest.map((r) => r.id).join(' ')}`);
  console.log('before/after = hits/occasions (skill: sessions that loaded it / occasion sessions); before = frozen baseline when recorded.');
  if (!auto.length) return;
  // Rows from git: what needs a look first; `alive` and `unmeasurable` only as counts unless --all-rows.
  const all = process.argv.includes('--all-rows');
  const shown = auto.filter((r) => all || !['alive', 'unmeasurable'].includes(r.verdict));
  console.log(`\nfrom git, last ${days} days — ${auto.length} artifacts changed without a ledger line, liveness since the latest change:`);
  if (shown.length) {
    table(['id', 'kind', 'scope', 'changed', 'edits', 'after', 'verdict', 'action'],
      shown.map((r) => [r.id, r.kind, r.scope, r.ts.slice(0, 10), r.edits, fmt(r.after), r.verdict, r.note || r.action]));
  }
  console.log(`git rows: ${tally(auto)}`);
  const kinds = {};
  auto.filter((r) => r.verdict === 'unmeasurable').forEach((r) => { kinds[r.kind] = (kinds[r.kind] || 0) + 1; });
  if (Object.keys(kinds).length) console.log(`unmeasurable by kind (no mechanical signal): ${Object.entries(kinds).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
  if (!all) console.log('--all-rows lists the alive and unmeasurable ones; hook: after = log lines with a decision / all its lines.');
}

// argv[1] is the path as typed; import.meta.url is resolved through symlinks.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
