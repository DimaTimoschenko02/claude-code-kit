#!/usr/bin/env node
// chat-audit :: deferred checks — everything recorded as «check later» before this audit reads a single session.
//
// Why (audit 2026-12-16, gate item 10): «check at the next audit» lived in 9 places in 6 formats — ledger lines with
// `pending`/`deferred`, a debt block, «Not done» sections of past audit notes, the method-gaps note, cards a timer runs
// on a date, infra cases waiting for a week, never-run lenses in runs.md, effect-watch verdicts — and the audit read 2.
// The rest surfaced only when the owner remembered them. Sources stay where they are; this script only reads them into
// one list: source, what, recorded, due, how to check, last decision.
//
// An item without its own date gets an implied due (recorded + `implied_days`, default 14) and the flag `no-date`; one
// without a way to check gets `no-check`. A new «check at the audit» written without both is visible at once.
//
// Closing a ledger item never rewrites the ledger: append
//   {"type":"deferred-result","ts":"<iso>","audit":"<audit of the item>","claim":"<its claim>","result":"done|dropped|open","due":"YYYY-MM-DD","check":"<how>","note":"<why>"}
// The latest result per (audit, claim) wins; done/dropped close the item, open sets a new due and check.
// A new pending ledger line may carry `due` and `check` itself.
//
// Sources: `deferred.sources` in .claude/chat-audit.config.json (paths: `~/`, absolute, or relative to the project).
// The ledger of the project is always read. Kinds:
//   ledger        {path?}                                — finding lines pending/deferred, minus closed ones
//   md-section    {path|glob, heading, item?, skip?}    — top-level list items under a heading (regex) until the next
//                                                           heading of the same or higher level; `item` keeps matching
//                                                           items, `skip` drops done ones (default: ~~struck~~, [x])
//   cards         {dirs[], field?, body?}               — open cards with a date field (default not-before|due);
//                                                           `body` keeps cards whose text matches
//   infra-cases   {dir, match?, days?}                  — cases with outcome: open whose components match; due = created
//                                                           + days (default 7, from «Ждём. Через неделю»)
//   runs          {path, column}                        — rows of runs.md never run («Ни разу») or overdue for a column
//   effect-watch  {path, project}                       — the latest verdict per change: harmful or dead, waiting a fix
//
// Usage:
//   node deferred.mjs --project <dir> [--now <iso>] [--json] [--out <file>] [--limit N]
// Exit 1 when a configured source cannot be read: recon stops on a blank collector.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const DAY = 86_400_000;
const CLOSED = /^(done|dropped|fixed|holds|verified|resolved)$/i;
const DONE_STATUS = /^(done|canceled|cancelled|dropped)$/i;

export function expandPath(p, project) {
  if (!p) return p;
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.isAbsolute(p) ? p : path.resolve(project, p);
}

/** The first date in a text: YYYY-MM-DD, or DD.MM[.YYYY] with the year that keeps it not after `now`. */
export function findDate(text, now, re = null) {
  const s = String(text || '');
  const scope = re ? (s.match(re)?.[1] ?? '') : s;
  const iso = scope.match(/\b(20\d\d)-(\d\d)-(\d\d)\b/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dm = scope.match(/(?<![\d.])(\d{1,2})\.(\d{1,2})(?:\.(20\d\d))?(?![\d])/);
  if (!dm) return null;
  const [d, m] = [Number(dm[1]), Number(dm[2])];
  if (d < 1 || d > 31 || m < 1 || m > 12) return null;
  let y = dm[3] ? Number(dm[3]) : new Date(now).getUTCFullYear();
  const mk = (yy) => `${yy}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  if (!dm[3] && !re && Date.parse(mk(y)) > now) y -= 1;   // a recorded date is never in the future
  return mk(y);
}

const DUE_RE = /(?:проверить|проверка|замер|срок|до|not-before|due|check(?: at| on)?)[:\s]+((?:20\d\d-\d\d-\d\d)|(?:\d{1,2}\.\d{1,2}(?:\.20\d\d)?))/iu;
const CHECK_RE = /(?:проверка|сигнал|способ проверки|check|signal|ждём|ждем)\s*[:.—-]\s*([^\n]{3,200})/iu;
const QUOTE_RE = /(Дима\s+\d{1,2}\.\d{1,2}[^«]{0,40}«[^»]{2,200}»)/gu;

function clip(s, n = 140) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function finish(item, now, impliedDays) {
  const flags = [];
  let due = item.due;
  if (!due) {
    flags.push('no-date');
    if (item.recorded) due = new Date(Date.parse(item.recorded) + impliedDays * DAY).toISOString().slice(0, 10);
  }
  if (!item.check) flags.push('no-check');
  if (due && Date.parse(due) < now) flags.push('overdue');
  const overdueDays = due && Date.parse(due) < now ? Math.floor((now - Date.parse(due)) / DAY) : 0;
  return { ...item, due, flags, overdueDays };
}

// ------------------------------------------------------------------ ledger

function readJsonl(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r && typeof r === 'object');
}

export function fromLedger(rows, src) {
  const key = (r) => `${r.audit}\u0000${r.claim}`;
  const results = new Map();
  for (const r of rows) if (r.type === 'deferred-result' && r.audit && r.claim) results.set(key(r), r);
  const out = [];
  for (const r of rows) {
    if (r.type || !r.claim) continue;
    const applied = typeof r.applied === 'string' ? r.applied : '';
    const deferred = /^(pending|deferred)$/i.test(r.verdict || '') || /\b(pending|deferred)\b/i.test(applied);
    if (!deferred) continue;
    const res = results.get(key(r));
    if (res && CLOSED.test(res.result || '')) continue;
    out.push({
      source: src.label || 'ledger', kind: 'ledger', where: `${r.audit}`,
      what: clip(r.claim), recorded: String(r.ts || '').slice(0, 10) || null,
      due: res?.due || r.due || null, check: res?.check || r.check || null,
      decision: clip(res ? `${res.result}: ${res.note || ''}` : `${r.verdict}${applied ? ` — ${applied}` : ''}`, 120),
    });
  }
  return out;
}

// ------------------------------------------------------------------ markdown sections

/** Top-level list items under the heading matching `heading`, until the next heading of the same or higher level. */
export function sectionItems(text, heading) {
  const lines = text.split('\n');
  const re = new RegExp(heading, 'iu');
  const items = [];
  let level = 0, cur = null;
  for (const line of lines) {
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      if (level && h[1].length <= level) { level = 0; }
      if (!level && re.test(h[2])) level = h[1].length;
      if (cur) { items.push(cur); cur = null; }
      continue;
    }
    if (!level) continue;
    const top = line.match(/^(?:[-*]|\d+[.)])\s+(.*)$/);
    if (top) { if (cur) items.push(cur); cur = line; continue; }
    if (cur && (/^\s+\S/.test(line))) cur += `\n${line}`;
    else if (cur && !line.trim()) { items.push(cur); cur = null; }
  }
  if (cur) items.push(cur);
  return items;
}

function headline(item) {
  const bold = item.match(/\*\*([^*]{3,200})\*\*/);
  return clip(bold ? bold[1] : item.replace(/^(?:[-*]|\d+[.)])\s+/, ''), 120);
}

function globFiles(pattern) {
  const dir = path.dirname(pattern);
  const re = new RegExp(`^${path.basename(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return fs.readdirSync(dir).filter((f) => re.test(f)).sort().map((f) => path.join(dir, f));
}

export function fromMarkdown(file, src, now) {
  const text = fs.readFileSync(file, 'utf8');
  const keep = src.item ? new RegExp(src.item, 'iu') : null;
  const skip = new RegExp(src.skip || '^\\s*(?:[-*]|\\d+[.)])\\s+(?:~~|\\[x\\])', 'iu');
  const fileDate = findDate(path.basename(file), now);
  return sectionItems(text, src.heading).filter((it) => (!keep || keep.test(it)) && !skip.test(it)).map((it) => {
    const quotes = [...it.matchAll(QUOTE_RE)].map((m) => m[1]);
    return {
      source: src.label || path.basename(file, '.md'), kind: 'md-section', where: `${path.basename(file)} § ${src.heading}`,
      what: headline(it), recorded: findDate(it, now) || fileDate,
      due: findDate(it, now, DUE_RE), check: it.match(CHECK_RE)?.[1] ? clip(it.match(CHECK_RE)[1], 100) : null,
      decision: quotes.length ? clip(quotes.at(-1), 120) : null,
    };
  });
}

// ------------------------------------------------------------------ cards

function frontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  const fm = {};
  if (!m) return fm;
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim();
  }
  return fm;
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (e.name.endsWith('.md')) out.push(p);
  }
  return out;
}

export function fromCards(files, src) {
  const fields = (src.field || 'not-before|due').split('|');
  const body = src.body ? new RegExp(src.body, 'iu') : null;
  const out = [];
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    const fm = frontmatter(text);
    const field = fields.find((k) => /^20\d\d-\d\d-\d\d/.test(fm[k] || ''));
    if (!field || !fm.id || DONE_STATUS.test(fm.status || '')) continue;
    if (body && !body.test(text)) continue;
    const signal = text.match(/Сигнал:\s*([^\n]+)/u)?.[1];
    out.push({
      source: src.label || 'cards', kind: 'cards', where: fm.id, what: clip(fm.title || fm.id, 120),
      recorded: fm.created || null, due: fm[field].slice(0, 10),
      check: signal ? clip(signal, 100) : (fm['runs-on'] ? `runs-on ${fm['runs-on']}` : null),
      decision: `status ${fm.status || '?'}`,
    });
  }
  return out;
}

// ------------------------------------------------------------------ infra cases

export function fromInfraCases(files, src) {
  const match = src.match ? new RegExp(src.match, 'iu') : null;
  const days = src.days ?? 7;
  const out = [];
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    const fm = frontmatter(text);
    if ((fm.outcome || 'open') !== 'open') continue;
    if (match && !match.test(fm.components || '') && !match.test(fm.task || '')) continue;
    const wait = text.match(/\*\*Ждём\.?\*\*\s*([^\n]+)/u)?.[1];
    const created = fm.created || path.basename(f).slice(0, 10);
    const title = text.match(/^#\s+(.+)$/m)?.[1] || path.basename(f, '.md');
    out.push({
      source: src.label || 'infra-cases', kind: 'infra-cases', where: path.basename(f, '.md'), what: clip(title, 120),
      recorded: created, due: new Date(Date.parse(created) + days * DAY).toISOString().slice(0, 10),
      check: wait ? clip(wait, 100) : null, decision: `outcome open${fm.class ? ` · ${clip(fm.class, 40)}` : ''}`,
    });
  }
  return out;
}

// ------------------------------------------------------------------ runs.md

export function fromRuns(text, src) {
  const rows = text.split('\n').filter((l) => l.startsWith('|'));
  const header = rows[0]?.split('|').map((c) => c.trim());
  const col = header ? header.indexOf(src.column) : -1;
  if (col < 0) throw new Error(`runs: no column ${src.column}`);
  const out = [];
  for (const r of rows.slice(2)) {
    const cells = r.split('|').map((c) => c.trim());
    const cell = cells[col] || '';
    const never = /Ни разу/u.test(cell), stale = /Просрочено/u.test(cell);
    if (!never && !stale) continue;
    const last = cell.match(/^(20\d\d-\d\d-\d\d)/)?.[1] || null;
    out.push({
      source: src.label || 'runs', kind: 'runs', where: `${cells[1]}`, what: clip(`${cells[1]} ${cells[2]}`, 120),
      recorded: last, due: last ? new Date(Date.parse(last) + 60 * DAY).toISOString().slice(0, 10) : null,
      check: `run lens/item ${cells[1]}`, decision: never ? 'never run' : 'overdue >60 days',
      ...(never ? { neverRun: true } : {}),
    });
  }
  return out;
}

// ------------------------------------------------------------------ effect-watch

export function fromEffectWatch(rows, src) {
  const last = new Map();
  for (const r of rows) if (r.project === src.project && r.id) last.set(r.id, r);
  const out = [];
  for (const r of last.values()) {
    if (!/^(harmful|dead|away-from-target|fading|below-threshold)$/.test(r.verdict)) continue;
    out.push({
      source: src.label || 'effect-watch', kind: 'effect-watch', where: r.id, what: clip(r.class, 120),
      recorded: String(r.ts).slice(0, 10), due: new Date(Date.parse(r.ts) + 7 * DAY).toISOString().slice(0, 10),
      check: `effect.mjs --id ${r.id}`, decision: `${r.verdict} at day ${r.checkpoint}`,
    });
  }
  return out;
}

// ------------------------------------------------------------------ collect

export function collect({ project, now = Date.now(), config = null, firstRun = false }) {
  const cfgPath = path.join(project, '.claude', 'chat-audit.config.json');
  let cfg = config;
  if (!cfg) { try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { cfg = {}; } }
  const dcfg = cfg.deferred || {};
  const implied = dcfg.implied_days ?? 14;
  const sources = [...(dcfg.sources || [])];
  if (!sources.some((s) => s.kind === 'ledger')) sources.unshift({ kind: 'ledger' });
  const items = [], errors = [], counts = [];
  for (const src of sources) {
    let got = [];
    try {
      const p = expandPath(src.path || src.glob || src.dir, project);
      switch (src.kind) {
        case 'ledger':
          if (firstRun && !src.path && !fs.existsSync(path.join(project, '.claude/state/chat-audit/ledger.jsonl'))) {
            src.label = 'first run (no ledger)';
            got = [];
            break;
          }
          got = fromLedger(readJsonl(expandPath(src.path || '.claude/state/chat-audit/ledger.jsonl', project)), src); break;
        case 'md-section':
          for (const f of src.glob ? globFiles(p) : [p]) got.push(...fromMarkdown(f, src, now)); break;
        case 'cards':
          got = fromCards(src.dirs.flatMap((d) => walk(expandPath(d, project))), src); break;
        case 'infra-cases':
          got = fromInfraCases(walk(p), src); break;
        case 'runs':
          got = fromRuns(fs.readFileSync(p, 'utf8'), src); break;
        case 'effect-watch':
          got = fromEffectWatch(readJsonl(p), src); break;
        default: throw new Error(`unknown kind ${src.kind}`);
      }
    } catch (e) { errors.push(`${src.label || src.kind}: ${e.message}`); continue; }
    got = got.map((it) => finish(it, now, implied));
    counts.push({ source: got[0]?.source || src.label || src.kind, kind: src.kind, n: got.length,
      overdue: got.filter((i) => i.flags.includes('overdue')).length,
      noDate: got.filter((i) => i.flags.includes('no-date')).length,
      noCheck: got.filter((i) => i.flags.includes('no-check')).length });
    items.push(...got);
  }
  items.sort((a, b) => b.overdueDays - a.overdueDays);
  return { items, counts, errors };
}

function render({ items, counts, errors }, limit) {
  const out = [];
  const total = (k) => items.filter((i) => i.flags.includes(k)).length;
  out.push(`deferred: ${items.length} items in ${counts.length} sources — overdue ${total('overdue')} · no date ${total('no-date')} · no check ${total('no-check')}`);
  for (const c of counts) out.push(`  ${c.source.padEnd(22)} ${String(c.n).padStart(4)}  overdue ${c.overdue} · no date ${c.noDate} · no check ${c.noCheck}`);
  for (const e of errors) out.push(`ERROR ${e}`);
  for (const c of counts) {
    const mine = items.filter((i) => i.source === c.source);
    if (!mine.length) continue;
    out.push('', `## ${c.source} (${c.kind})`);
    for (const i of mine.slice(0, limit)) {
      out.push(`- ${i.what} [${i.where}] · recorded ${i.recorded || '?'} · due ${i.due || '?'}${i.overdueDays ? ` (+${i.overdueDays} d)` : ''}` +
        `${i.flags.filter((f) => f !== 'overdue').length ? ` · ${i.flags.filter((f) => f !== 'overdue').join(',')}` : ''}`);
      out.push(`    check: ${i.check || '—'} · last: ${i.decision || '—'}`);
    }
    if (mine.length > limit) out.push(`  … ${mine.length - limit} more (--json or --out for all)`);
  }
  return out.join('\n');
}

async function main() {
  const { values } = parseArgs({ options: {
    project: { type: 'string', default: process.cwd() }, now: { type: 'string' }, json: { type: 'boolean' },
    'first-run': { type: 'boolean' }, out: { type: 'string' }, limit: { type: 'string', default: '12' },
  } });
  const now = values.now ? Date.parse(values.now) : Date.now();
  const res = collect({ project: path.resolve(values.project), now, firstRun: values['first-run'] });
  if (values.out) fs.writeFileSync(values.out, JSON.stringify(res, null, 1));
  process.stdout.write((values.json ? JSON.stringify(res, null, 1) : render(res, Number(values.limit))) + '\n');
  if (res.errors.length) process.exit(1);
}

if (import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1] || '.')).href) main();
