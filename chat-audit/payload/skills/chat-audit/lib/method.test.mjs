import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-method-'));
process.env.HOME = process.env.USERPROFILE = home;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;
const project = path.join(home, 'repo');
fs.mkdirSync(project);
const { selectSessions, resolveSelection, writeSessionsFile } = await import('./discover.mjs');
const { extractAny } = await import('./extract.mjs');
const { pairsFromCodex } = await import('./forks.mjs');
const { coverage, draft, verify } = await import('./method.mjs');
const { measure, readHookLog, verdict, reportSignal, metricVerdict } = await import('./effect.mjs');
const { lensHistory } = await import('./history.mjs');
const { collect, fromEffectWatch } = await import('./deferred.mjs');
const { forEachToolCall } = await import('./memory-recall.mjs');
const { agentCost } = await import('./agent-cost.mjs');
const { analyze } = await import('./analyze.mjs');

test.after(() => fs.rmSync(home, { recursive: true, force: true }));
function write(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map(x => JSON.stringify(x)).join('\n') + '\n');
  return file;
}
const day = n => `2026-01-0${n}T00:00:00Z`;
const meta = (id, extra = {}) => ({ type: 'session_meta', timestamp: day(1),
  payload: { id, cwd: project, timestamp: day(1), ...extra } });
const item = (type, id, n, extra) => ({ type: 'event_msg', timestamp: day(n),
  payload: { type: 'item_completed', item: { type, id, content: [{ text: id }], ...extra } } });
const response = (type, call_id, extra) => ({ type: 'response_item', timestamp: day(2), payload: { type, call_id, ...extra } });
const cx = write(path.join(home, '.codex/sessions/rollout-one.jsonl'), [
  meta('abcdefgh1', { originator: 'codex_exec' }), item('UserMessage', 'brief', 1),
  meta('parent'), { type: 'turn_context', timestamp: day(1), payload: { model: 'one', effort: 'low' } },
  item('UserMessage', '<environment_context>', 2), item('UserMessage', 'user', 2),
  item('CommandExecution', 'cmd', 2, { command: ['cat', 'file'], exit_code: 0 }),
  response('function_call', 's', { name: 'spawn_agent', arguments: '{}' }),
  response('function_call_output', 's', { output: '{"task_name":"a"}' }),
  item('SubAgentActivity', 'act', 2), { type: 'compacted', timestamp: day(2) }, item('ContextCompaction', 'cp', 2),
  { type: 'turn_context', timestamp: day(2), payload: { model: 'two', effort: 'high' } },
  ...[1, 2].map(() => ({ type: 'token_usage_record', timestamp: day(2), payload: { thread_id: 'abcdefgh1',
    session_id: 'parent', response_id: 'res', usage: { output_tokens: 20 } } })),
  item('UserMessage', 'outside', 3),
]);
const claude = write(path.join(home, '.claude/projects', project.replace(/[^A-Za-z0-9_-]/g, '-'), 'abcdefgh2.jsonl'), [
  ...[1, 2].map(n => ({ type: 'user', timestamp: day(n), uuid: String(n), cwd: project, origin: { kind: 'human' },
    message: { content: String(n).repeat(1200) } })),
  ...['text', 'tool_use'].map(type => ({ type: 'assistant', timestamp: day(2), message: { id: 'response',
    model: 'one', content: [{ type, text: 'x', id: 'sh', name: 'Bash', input: { command: 'bad' } }], usage: { output_tokens: 123 } } })),
  { type: 'user', timestamp: day(2), toolUseResult: { stderr: 'command not found' },
    message: { content: [{ type: 'tool_result', tool_use_id: 'sh', is_error: true, content: 'command not found' }] } },
  { type: 'user', timestamp: day(3), uuid: '3', origin: { kind: 'human' }, message: { content: 'outside' } },
]);

test('the saved window survives selection, extraction and recording for both clients', () => {
  const sel = selectSessions(project, { overlap: true, since: day(2), until: day(3), codex: true });
  assert.equal(sel.length, 2);
  assert.throws(() => resolveSelection(sel, ['abcdefgh']), /ambiguous/);
  assert.throws(() => resolveSelection(sel, ['missing']), /missing/);
  assert.throws(() => selectSessions(project, { codex: true, exclude: ['abcdefgh'] }), /ambiguous/);
  assert.deepEqual(resolveSelection(sel, [cx, 'abcdefgh1']).map(x => x.file), [cx]);
  const file = path.join(home, 'sessions.txt');
  writeSessionsFile(file, sel);
  const saved = selectSessions(project, { sessionsFile: file, codex: true });
  assert.equal(saved.selection.overlap, true);
  const slices = saved.map(x => extractAny(x.file, saved.selection));
  for (const s of slices) assert.deepEqual(s.userTurns.map(x => x.ts), [day(2)]);
  const c = slices.find(s => s.source === 'codex');
  assert.equal(c.session, 'abcdefgh1');
  assert.deepEqual(c.relatedThreads, ['parent']);
  assert.deepEqual(c.modelTrace.map(s => [s.effort, s.tools]), [['low', 1], ['high', 0]]);
  assert.equal(c.usage.output_tokens, 20);
  assert.deepEqual([c.metrics.agentCalls, c.metrics.confirmedSpawns, c.metrics.agentActivities, c.metrics.compactions,
    c.metrics.skillCalls], [1, 1, 1, 1, null]);
  const a = slices.find(s => s.source === 'claude');
  assert.deepEqual([a.metrics.errors, a.usage.output_tokens], [1, 123]);
  assert.equal(analyze(project, { sessions: saved }).scanned.outputTokens, 123);
  assert.equal(Object.keys(coverage(slices)).length, 2);
  assert.throws(() => coverage([c, c]), /duplicate/);
  fs.mkdirSync(path.join(home, '01 projects/chat-audit'), { recursive: true });
  fs.writeFileSync(path.join(home, '01 projects/chat-audit/audit-mandatory-items.md'),
    '## Обязательные\n| 1 | Source |\n## Линзы скилла\n| result | Result |\n## История линз\n| phases | Old |\n');
  fs.writeFileSync(path.join(home, '.claude/machines.json'), JSON.stringify({ machines: { box: { hostname: os.hostname(), hostnames: [os.hostname()] } } }));
  execFileSync(process.execPath, [path.join(import.meta.dirname, 'runs.mjs'), 'record', '--project', 'proj', '--audit', 'run',
    '--lenses', 'result', '--sessions-file', file, '--no-measure'], { cwd: project, env: { ...process.env, MIND_VAULT: home } });
  const run = JSON.parse(fs.readFileSync(path.join(home, '.claude/state/chat-audit/runs.jsonl')));
  assert.deepEqual([run.sessions.since, run.sessions.until, run.sessions.overlap, run.sessions.count], [day(2), day(3), true, 2]);
  assert.match(fs.readFileSync(path.join(home, '01 projects/chat-audit/runs.md'), 'utf8'), /phases \| Old \| —/);
});

test('human follow-up after either form of thread brief survives every reader', async () => {
  for (const opener of [item('UserMessage', 'delegated', 1), response('function_call_output', 'a', { name: 'create_thread' })]) {
    const f = write(path.join(home, 'rollout-thread.jsonl'), [meta('child', { thread_source: 'agent_created_thread' }),
      opener, item('UserMessage', 'later', 2)]);
    assert.deepEqual(extractAny(f).userTurns.map(x => x.text), ['later']);
    assert.deepEqual((await pairsFromCodex(f, { keepOrphans: true })).pairs.map(x => x.user), ['later']);
  }
});

test('a delegation, failed read or a mere mention is not a successful shell read', () => {
  const f = write(path.join(home, 'memory.jsonl'), [
    response('function_call', 'a', { name: 'spawn_agent', arguments: '{"cmd":"cat README.md"}' }),
    response('function_call', 'b', { name: 'exec_command', arguments: '{"cmd":"cat failed.md"}' }),
    response('function_call_output', 'b', { output: '{"exit_code":1}' }),
    response('custom_tool_call', 'c', { name: 'functions.exec', input: 'await tools.exec_command({cmd:"cat README.md"})' }),
    response('custom_tool_call_output', 'c', { output: '{"exit_code":0}' }),
  ]);
  const calls = [];
  forEachToolCall(f, c => calls.push(c.input.command));
  assert.deepEqual(calls, ['cat README.md']);
});

test('the prior reviewer and extra counters do not become new findings', () => {
  const ledger = write(path.join(home, 'ledger.jsonl'), [
    { type: 'change', id: 'a', ts: day(2), signal: { src: 'user', re: 'x', want: 'same' },
      signals_extra: [{ src: 'assistant', re: 'x', want: 'down' }] },
    { type: 'recheck', id: 'a', ts: day(3), verdict: 'retired' },
  ]);
  const row = measure({ ledger, project, git: false, now: Date.parse(day(4)) })[0];
  assert.equal(row.extra.length, 1);
  assert.equal(reportSignal(row).verdict, 'retired');
  assert.equal(reportSignal({ verdict: 'harmful' }).verdict, 'away-from-target');
  assert.equal(fromEffectWatch([{ id: 'a', ts: day(3), project: 'test', verdict: 'away-from-target' }], { project: 'test' }).length, 1);
  assert.equal(lensHistory(['recheck', 'deferred-result', 'run'].map(type => ({ type, ts: day(1) }))).size, 0);
  assert.equal(collect({ project, config: {}, firstRun: true }).errors.length, 0);
  assert.ok(collect({ project, config: {} }).errors.length);
});

test('guard activity, scoped hooks, sparse baselines and configurable thresholds', () => {
  const before = { hits: 10, occasions: 20 }, after = { hits: 6, occasions: 20 };
  const check = signal => verdict({ signal, ts: day(1) }, before, after, null);
  assert.equal(check({ src: 'deny:guard', want: 'zero' }), 'alive');
  assert.equal(check({ src: 'skill', want: 'up' }), 'alive');
  assert.equal(check({ src: 'user', want: 'down', by: 0.3 }), 'works');
  assert.equal(check({ src: 'user', want: 'same', by: 0.3 }), 'changed');
  assert.equal(metricVerdict({ src: 'metric:context-median', want: 'down' }, 0,
    { n: 1, value: 10 }, { n: 20, value: 5 }), 'unclear-window');
  write(path.join(home, '.claude/state/hooks/events.jsonl'), ['ok', 'other'].map(session => ({ session, ts: day(2), hook: 'guard' })));
  assert.deepEqual(readHookLog(project, 'subtree', new Set(['ok'])).map(x => x.s), ['ok']);
  assert.equal(readHookLog(project, 'all').length, 2);
});

test('nested agent tokens are billed once', () => {
  const f = path.join(claude.slice(0, -6), 'subagents/group/agent-1');
  write(f + '.meta.json', [{ agentType: 'reader' }]);
  write(f + '.jsonl', [1, 2].map(() => ({ type: 'assistant', message: { id: 'a', usage: { output_tokens: 123 } } })));
  assert.equal(agentCost([claude]).totals.agents.out, 123);
});

test('today’s review is invalidated by edited local instructions', () => {
  const doc = draft(project);
  assert.ok(verify(doc, doc).length);
  doc.clientsAndVersions = 'two clients'; doc.changesSinceLastRun = 'first'; doc.evidenceLimits = 'sample only';
  for (const s of doc.sources) Object.assign(s, { checked: doc.date, url: 'https://www.' + s.provider + '.com/guide',
    appliesTo: 'review', recommendation: 'verify outcome' });
  for (const c of doc.criteria) Object.assign(c, { decision: 'keep', reason: 'required', test: 'control' });
  assert.deepEqual(verify(doc, draft(project)), []);
  fs.writeFileSync(path.join(project, 'AGENTS.md'), 'changed');
  assert.ok(verify(doc, draft(project)).includes('refresh content'));
});
