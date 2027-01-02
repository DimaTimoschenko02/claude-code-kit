#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { selectSessions } from './discover.mjs';
import { refreshHistory } from './history.mjs';

const DAY_MS = 86_400_000;
const STALE_DAYS = 60;
const ITEM_ID = /^(?:[1-9]\d*|[А-ЯЁ])$/u;
const NAME = /^[\p{L}\p{N}][\p{L}\p{N}._/-]*$/u;
const STATE_DIR = '.claude/state/chat-audit';
const NOTES_DIR = '01 projects/chat-audit';
const LEDGER = '.claude/state/chat-audit/ledger.jsonl';
const USAGE = 'Usage: runs.mjs record --project <id> --audit <name> [--items <comma-separated ids>] '
  + '[--all-mandatory] [--lenses <comma-separated names>] [--report <path>] [--sessions-file <f> | --since <date> [--until <date>] | --days <n>] [--ledger <file>] [--no-measure] '
  + '| refresh [--project <id>] [--ledger <file>] [--no-measure] | refresh --view-only';

function readOptional(path) {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

function parseCatalogue(text) {
  const items = new Map();
  const lenses = new Map();
  const history = new Map();
  let heading = '';
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('## ')) heading = line.slice(3);
    if (!line.startsWith('|')) continue;
    const [, id, title] = line.split(/(?<!\\)\|/, 3).map(cell => cell.trim());
    const mandatory = heading.startsWith('Обязательные');
    if ((mandatory || heading.startsWith('Под конкретный проект')) && ITEM_ID.test(id) && title) {
      if (items.has(id)) throw new Error(`Duplicate audit item: ${id}`);
      items.set(id, { title, mandatory });
    } else if (heading.startsWith('История линз') && NAME.test(id) && title) {
      history.set(id, title);
    } else if (heading.startsWith('Линзы скилла') && NAME.test(id) && title) {
      lenses.set(id, title);
    }
  }
  if (!items.size || !lenses.size) throw new Error('No audit items or lenses found in the catalogue');
  return { items, lenses, history };
}

function parseRuns(text) {
  return text.split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim()) return [];
    try {
      const row = JSON.parse(line);
      if (!NAME.test(row.project ?? '') || !row.machine || !Number.isFinite(Date.parse(row.ts))
          || !Array.isArray(row.items) || !Array.isArray(row.lenses)) throw new Error('Invalid run');
      return [row];
    } catch (error) {
      throw new Error(`Invalid runs.jsonl line ${index + 1}: ${error.message}`);
    }
  });
}

function getMachine(registry, host) {
  const normalize = name => name.toLowerCase().split('.')[0];
  const id = Object.entries(registry.machines).find(([, machine]) =>
    machine.hostnames.some(alias => normalize(alias) === normalize(host)))?.[0];
  if (!id) throw new Error(`Hostname ${host} is missing from .claude/machines.json`);
  return id;
}

function splitList(text) {
  return [...new Set((text ?? '').trim().split(/[\s,]+/).filter(Boolean))];
}

function createRun(options, catalogue, machine, now) {
  const { project, audit, report = null } = options;
  const selected = splitList(options.items);
  for (const id of selected) {
    if (!catalogue.items.has(id)) throw new Error(`Unknown audit item: ${id}`);
  }
  const items = [...catalogue.items].filter(([id, item]) =>
    selected.includes(id) || (options['all-mandatory'] && item.mandatory)).map(([id]) => id);
  const lenses = splitList(options.lenses);
  for (const lens of lenses) {
    if (catalogue.history.has(lens) || !NAME.test(lens)) throw new Error(`Invalid audit lens: ${lens}`);
  }
  if (!NAME.test(project ?? '') || !audit?.trim() || !(items.length || lenses.length)) throw new Error(USAGE);
  // The session set this run read (written by `extract|analyze|memory-recall --write-sessions`, or any list): its size
  // and window go into the run, so the audit's denominators are one recorded number, not four.
  let sessions = null;
  if (options['sessions-file']) {
    const resolved = selectSessions(process.cwd(), { sessionsFile: options['sessions-file'], codex: true,
      since: options.since, until: options.until, days: Number(options.days) || null, overlap: !!options.overlap });
    const ids = resolved.map(x => x.session).sort();
    if (!ids.length || new Set(ids).size !== ids.length) throw new Error('Empty or duplicate session identities');
    sessions = { ...resolved.selection, sha: createHash('sha256').update(ids.join('\n')).digest('hex').slice(0, 12) };
  } else if (options.since || options.until || options.days) {
    sessions = { source: 'window', since: options.since ?? null, until: options.until ?? null, days: options.days ? Number(options.days) : null };
  }
  return { ts: now.toISOString(), project, machine, audit, items, lenses, report, ...(sessions ? { sessions } : {}) };
}

function indexRuns(runs, lenses, history) {
  const projects = new Map();
  for (const run of runs) {
    if (!projects.has(run.project)) projects.set(run.project, new Map());
    const coverage = projects.get(run.project);
    for (const lens of run.lenses) {
      if (!lenses.has(lens) && !history.has(lens)) lenses.set(lens, 'Дополнительная линза');
    }
    for (const key of [...run.items.map(id => `item:${id}`), ...run.lenses.map(id => `lens:${id}`)]) {
      const previous = coverage.get(key);
      if (!previous || Date.parse(run.ts) > Date.parse(previous.ts)) coverage.set(key, run);
    }
  }
  return [...projects].sort(([first], [second]) => first.localeCompare(second, 'en'));
}

function formatRun(run, today) {
  if (!run) return 'Ни разу';
  const date = new Date(run.ts).toISOString().slice(0, 10);
  const days = Math.floor((Date.parse(today) - Date.parse(date)) / DAY_MS);
  const stale = days > STALE_DAYS ? ' · Просрочено (>60 дн.)' : '';
  return `${date} · ${days} дн. · ${run.machine}${stale}`;
}

function renderTable(catalogue, runs, today) {
  const projects = indexRuns(runs, catalogue.lenses, catalogue.history);
  const header = ['Пункт / линза', 'Название', ...projects.map(([project]) => project)];
  const lines = [header, header.map(() => '---')];
  const addRow = (id, title, key) => lines.push([
    id, title, ...projects.map(([, coverage]) => formatRun(coverage.get(key), today)),
  ]);
  for (const [id, { title }] of catalogue.items) addRow(id, title, `item:${id}`);
  for (const [id, title] of catalogue.lenses) addRow(id, title, `lens:${id}`);
  for (const [id, title] of catalogue.history) lines.push([id, title,
    ...projects.map(([, coverage]) => coverage.get(`lens:${id}`)?.ts.slice(0, 10) || '—')]);
  return lines.map(row => `| ${row.map(cell => cell.replace(/(?<!\\)\|/g, '\\|')).join(' | ')} |`).join('\n');
}

function renderView({ catalogue, runs, today, created, revision }) {
  return [
    '---', 'kind: note', 'topic: ["[[chat-audit]]"]', `created: ${created}`,
    'description: Последний прогон каждого пункта и линзы чат-аудита по проектам и машинам.',
    '---', '', '# Прогоны чат-аудита', '',
    '> Generated by runs.mjs, do not edit.',
    `<!-- source revision: ${revision} -->`, '',
    `На ${today} (UTC). В ячейке дата последнего прогона, возраст в днях и машина. «Ни разу» означает, что покрытие не подтверждено в журнале. Старые названия в конце таблицы сохраняют только дату. Прошлые прогоны не засчитываются за новую методику.`, '',
    renderTable(catalogue, runs, today), '',
  ].join('\n');
}

function readSources(paths) {
  const catalogue = readFileSync(paths.catalogue, 'utf8');
  const log = readOptional(paths.log);
  const revision = createHash('sha256').update(catalogue.replaceAll('\r\n', '\n')).update('\0')
    .update(log.replaceAll('\r\n', '\n')).digest('hex');
  return { catalogue, log, revision };
}

function replaceView(path, content) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, 'utf8');
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

function refresh(paths, today) {
  // An append can land while another writer computes the table. Check after publishing, so
  // the last writer to finish always sees and includes both runs.
  for (let attempt = 0; attempt < 5; attempt++) {
    const { catalogue, log, revision } = readSources(paths);
    const current = readOptional(paths.view);
    const created = /^created: (\d{4}-\d\d-\d\d)$/m.exec(current.replaceAll('\r\n', '\n'))?.[1] ?? today;
    const next = renderView({ catalogue: parseCatalogue(catalogue), runs: parseRuns(log), today, created, revision });
    if (current.replaceAll('\r\n', '\n') !== next) replaceView(paths.view, next);
    if (revision === readSources(paths).revision) return;
  }
  throw new Error('Audit coverage changed during refresh. Retry refresh.');
}

function record(paths, options, now) {
  const { catalogue, log } = readSources(paths);
  parseRuns(log);
  const registry = JSON.parse(readFileSync(paths.machines, 'utf8'));
  const run = createRun(options, parseCatalogue(catalogue), getMachine(registry, hostname()), now);
  mkdirSync(dirname(paths.log), { recursive: true });
  const newline = log && !log.endsWith('\n') ? '\n' : '';
  appendFileSync(paths.log, newline + JSON.stringify(run) + '\n', 'utf8');
  try { refresh(paths, now.toISOString().slice(0, 10)); }
  catch (error) { throw new Error(`Run recorded. Retry with refresh to update the view: ${error.message}`); }
  return registry;
}

/**
 * Which project ledgers this machine can turn into history notes: the one named (--ledger, else the current
 * directory's, else the machine's projectDirs entry), or with no project every projectDirs entry that has a ledger.
 * A ledger stays on its machine; the notes it makes sync with the vault.
 */
function historyTargets(paths, options, registry) {
  let machine = null;
  try {
    const machines = registry ?? JSON.parse(readFileSync(paths.machines, 'utf8'));
    machine = machines.machines[getMachine(machines, hostname())];
  } catch { /* an unregistered machine knows no project dirs */ }
  const dirs = machine?.projectDirs ?? {};
  const expand = dir => resolve(dir.replace(/^~(?=$|[\\/])/, homedir()));
  const { project, ledger } = options;
  if (ledger) {
    if (!project) throw new Error('--ledger needs --project');
    return [{ project, ledger: resolve(ledger) }];
  }
  if (project) {
    const candidates = [join(process.cwd(), LEDGER), ...(dirs[project] ? [join(expand(dirs[project]), LEDGER)] : [])];
    const found = candidates.find(file => existsSync(file));
    return found ? [{ project, ledger: found }] : [];
  }
  return Object.entries(dirs).map(([id, dir]) => ({ project: id, ledger: join(expand(dir), LEDGER) }))
    .filter(target => existsSync(target.ledger));
}

function history(paths, options, registry, now) {
  const catalogue = parseCatalogue(readFileSync(paths.catalogue, 'utf8'));
  const titles = new Map([...[...catalogue.items].map(([id, item]) => [id, item.title]), ...catalogue.lenses, ...catalogue.history]);
  const targets = historyTargets(paths, options, registry);
  if (options.project && !targets.length) {
    console.error(`runs.mjs: no ledger for ${options.project} on this machine — history not refreshed; pass --ledger`);
  }
  for (const { project, ledger } of targets) {
    const result = refreshHistory({
      root: paths.root, notesDir: NOTES_DIR, project, ledger, titles, today: now.toISOString().slice(0, 10),
      now: now.getTime(), measureEffects: !options['no-measure'],
    });
    const lost = result.unlensed ? `; ${result.unlensed} ledger line(s) without lens, in «без линзы»` : '';
    const kept = result.kept?.length ? `; ${result.kept.length} kept (this ledger is shorter than the note's)` : '';
    if (result.formOnly) console.error(`runs.mjs: ${result.formOnly} of ${result.findings} findings of ${project} carry only a form word as \`class\` (missing, exists-but-did-not-fire, …) — the history cannot match them; new findings name the defect in \`class\` (modes/land.md)`);
    console.log(`history ${project}: ${result.written.length} note(s)${result.removed.length ? `, ${result.removed.length} removed` : ''}${kept}${lost}`);
  }
}

/**
 * One refresh at a time per vault: it measures every change over all transcripts (minutes, ~0.3 GB), and a second
 * copy on a loaded machine is what earlyoom ends. A live holder means the work is being done: exit quietly.
 */
function takeLock(root) {
  const file = join(root, STATE_DIR, 'refresh.lock');
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try { writeFileSync(file, String(process.pid), { flag: 'wx' }); return file; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const holder = Number(readOptional(file));
      let alive = holder > 0;
      if (alive) { try { process.kill(holder, 0); } catch (e) { alive = e.code === 'EPERM'; } }
      if (alive) return null;
      rmSync(file, { force: true });
    }
  }
  return null;
}

function main([command, ...args]) {
  const root = resolve(process.env.MIND_VAULT || join(homedir(), 'mind'));
  const paths = {
    root,
    log: join(root, STATE_DIR, 'runs.jsonl'), machines: join(root, '.claude/machines.json'),
    view: join(root, NOTES_DIR, 'runs.md'), catalogue: join(root, NOTES_DIR, 'audit-mandatory-items.md'),
  };
  const now = new Date();
  const historyOptions = { project: { type: 'string' }, ledger: { type: 'string' }, 'no-measure': { type: 'boolean' } };
  if (command === 'refresh') {
    const values = parseArgs({ args, options: { ...historyOptions, 'view-only': { type: 'boolean' } } }).values;
    // The view alone reads the log and the catalogue, no transcripts and no history notes: cheap enough for every change.
    // No lock: refresh() rechecks its sources, and a measuring run holding the lock must not swallow a new audit run.
    if (values['view-only']) return refresh(paths, now.toISOString().slice(0, 10));
    const lock = takeLock(root);
    if (!lock) return console.error('runs.mjs: another refresh is running — skipped');
    try {
      refresh(paths, now.toISOString().slice(0, 10));
      return history(paths, values, null, now);
    } finally { rmSync(lock, { force: true }); }
  }
  if (command !== 'record') throw new Error(USAGE);
  const options = Object.fromEntries(['audit', 'items', 'lenses', 'report', 'sessions-file', 'since', 'until', 'days'].map(name => [name, { type: 'string' }]));
  Object.assign(options, historyOptions, { overlap: { type: 'boolean' }, 'all-mandatory': { type: 'boolean' } });
  const values = parseArgs({ args, options }).values;
  const registry = record(paths, values, now);
  history(paths, values, registry, now);
}

try { main(process.argv.slice(2)); }
catch (error) {
  console.error(`runs.mjs: ${error.message}`);
  process.exitCode = 1;
}
