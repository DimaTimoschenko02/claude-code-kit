#!/usr/bin/env node
// Read-only method review. Generate before selection. Validate documented decisions before dispatch.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { readModelPlan } from './models.mjs';

export const lenses = ['result', 'approach', 'interaction', 'context', 'review', 'tools'];
const states = ['keep', 'remeasure', 'historical', 'unavailable'];
const providers = { anthropic: ['anthropic.com', 'claude.com', 'claude.dev'], openai: ['openai.com', 'chatgpt.com'] };
const nonempty = s => typeof s === 'string' && !!s.trim();

function fingerprint(files) {
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file + '\0');
    if (!fs.existsSync(file)) { hash.update('missing'); continue; }
    if (fs.lstatSync(file).isDirectory()) {
      hash.update(fingerprint(fs.readdirSync(file).sort().map(f => path.join(file, f))));
    } else if (fs.statSync(file).isFile()) hash.update(fs.readFileSync(file));
  }
  return hash.digest('hex');
}

function revision(root, paths) {
  try {
    const git = args => execFileSync('git', ['-C', root, ...args, '--', ...paths],
      { encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim();
    return { last: git(['log', '-1', '--format=%cs %H']) || null, dirty: !!git(['status', '--porcelain']) };
  } catch { return null; }
}

export function draft(project) {
  const home = path.join(homedir(), '.claude', 'chat-audit', 'home.md');
  return {
    date: new Date().toISOString().slice(0, 10), project: path.resolve(project),
    skill: revision(import.meta.dirname, ['..']),
    projectRules: revision(project, ['CLAUDE.md', 'AGENTS.md', '.claude/rules', '.claude/chat-audit.config.json']),
    home: fs.existsSync(home) ? fs.realpathSync(home) : null, plan: readModelPlan(project),
    content: fingerprint([home, path.resolve(import.meta.dirname, '..'),
      ...['CLAUDE.md', 'AGENTS.md', '.claude/rules', '.claude/chat-audit.config.json'].map(f => path.resolve(project, f))]),
    clientsAndVersions: '', changesSinceLastRun: '', evidenceLimits: '',
    sources: Object.keys(providers).map(provider => ({ provider, url: '', checked: '', appliesTo: '', recommendation: '' })),
    criteria: lenses.map(lens => ({ lens, decision: '', reason: '', test: '' })),
  };
}

export function verify(doc, current) {
  const errors = [];
  for (const field of ['project', 'skill', 'projectRules', 'home', 'plan', 'content']) {
    if (JSON.stringify(doc[field]) !== JSON.stringify(current[field])) errors.push(`refresh ${field}`);
  }
  if (doc.date !== current.date) errors.push('review date changed');
  for (const field of ['clientsAndVersions', 'changesSinceLastRun', 'evidenceLimits']) if (!nonempty(doc[field])) errors.push(field);
  for (const [provider, domains] of Object.entries(providers)) {
    const valid = doc.sources?.some(s => {
      if (s.provider !== provider || !nonempty(s.appliesTo) || !nonempty(s.recommendation) || s.checked !== doc.date) return false;
      try {
        const u = new URL(s.url);
        return u.protocol === 'https:' && domains.some(d => u.hostname === d || u.hostname.endsWith('.' + d));
      } catch { return false; }
    });
    if (!valid) errors.push(`official source and applicability: ${provider}`);
  }
  for (const lens of lenses) {
    const rows = doc.criteria?.filter(x => x.lens === lens) || [];
    if (rows.length !== 1 || !states.includes(rows[0].decision) || !nonempty(rows[0].reason) || !nonempty(rows[0].test)) errors.push(lens);
  }
  return errors;
}

export function coverage(slices) {
  const seen = new Set(), groups = new Map();
  for (const s of slices) {
    if (!s.session || seen.has(s.session)) throw new Error('Missing or duplicate session id');
    seen.add(s.session);
    const k = [s.source, s.cliVersion ?? '?', s.launchedBy ?? '?'].join(' / ');
    if (!groups.has(k)) groups.set(k, { sessions: 0, withUsage: 0, reportedTokens: {}, unknownModel: 0, unknownEffort: 0,
      malformed: 0, userTurns: 0, briefs: 0, errors: 0, calls: 0, confirmed: s.source === 'codex' ? 0 : null, activities: 0 });
    const g = groups.get(k);
    g.sessions++;
    g.malformed += s.malformed || 0;
    if (s.usage) {
      g.withUsage++;
      for (const [key, value] of Object.entries(s.usage)) if (Number.isFinite(value)) g.reportedTokens[key] = (g.reportedTokens[key] || 0) + value;
    }
    if (!s.modelTrace?.length || s.modelTrace.some(x => !x.model)) g.unknownModel++;
    if (!s.modelTrace?.length || s.modelTrace.some(x => !x.effort)) g.unknownEffort++;
    g.userTurns += s.metrics.userTurns;
    g.briefs += s.metrics.agentPrompts;
    g.errors += s.metrics.errors;
    g.calls += s.metrics.agentCalls;
    if (g.confirmed !== null) g.confirmed += s.metrics.confirmedSpawns;
    g.activities += s.metrics.agentActivities || 0;
  }
  return Object.fromEntries(groups);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const { values } = parseArgs({ options: { project: { type: 'string', default: process.cwd() }, check: { type: 'string' } } });
  const doc = draft(values.project);
  if (!values.check) console.log(JSON.stringify(doc, null, 2));
  else {
    const errors = verify(JSON.parse(fs.readFileSync(values.check, 'utf8')), doc);
    if (errors.length) { console.error('Incomplete method review: ' + errors.join(', ')); process.exitCode = 1; }
    else console.log('Review fields and version references match. Verify source content and results separately.');
  }
}
