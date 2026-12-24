// node --test tool-typed.test.mjs — prompts the user's programs type into a session are not the user's words. All fixtures are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tool typed '));
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const own = path.join(HOME, 'tool-typed.mjs');
fs.writeFileSync(own, 'export const isToolTyped = (text) => /^(ci-watch: |Task )/.test(text);\n');
Object.assign(process.env, { HOME, USERPROFILE: HOME, CODEX_HOME: path.join(HOME, '.codex'), CHAT_AUDIT_TOOL_TYPED: own });
const { pairsFromClaude, pairsFromCodex } = await import('./forks.mjs');
const { extractAny } = await import('./extract.mjs');
const { extractFacts } = await import('./facts.mjs');
const { codexSessions, sessionMeta } = await import('./discover.mjs');

const at = (n) => `2026-01-02T10:${String(n).padStart(2, '0')}:00Z`;
const project = path.join(HOME, 'proj');
let k = 0;
const said = (n, text) => ({ type: 'user', uuid: `u${++k}`, timestamp: at(n), cwd: project, entrypoint: 'cli', origin: { kind: 'human' }, promptSource: 'typed',
  message: { role: 'user', content: text } });
const agent = (n, text) => ({ type: 'assistant', uuid: `a${++k}`, timestamp: at(n), cwd: project, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const write = (name, rows) => {
  const file = path.join(HOME, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
};
const WORDS = ['fix the build', 'ship it'];
const body = () => [agent(2, 'The build is fixed, waiting for the checks.'), said(3, 'ci-watch: green, abc123'), agent(4, 'Checks passed. Ship it?'), said(5, WORDS[1])];
const mine = write('mine.jsonl', [said(1, WORDS[0]), ...body()]);
const opened = write('opened.jsonl', [said(1, 'Task 7: fix the build'), ...body()]);
const launched = write('launched.jsonl', [{ type: 'agent-name', agentName: 'worker' }, said(1, 'Task 7: fix the build'), ...body()]);

const users = async (file) => (await pairsFromClaude(file, { keepOrphans: true })).pairs.filter((p) => p.kind !== 'brief').map((p) => p.user);

test('Claude Code: the user gets only what the user typed — in their own session, one a program opened, one an agent runs in', async () => {
  for (const [file, expected] of [[mine, WORDS], [opened, WORDS.slice(1)], [launched, WORDS.slice(1)]]) {
    const name = path.basename(file);
    assert.deepEqual(await users(file), expected, `forks ${name}`);
    assert.deepEqual((await extractAny(file)).userTurns.map((t) => t.text), expected, `extract ${name}`);
    assert.equal(sessionMeta(file).userTurns, expected.length, `discover ${name}`);
  }
  const { pairs } = await pairsFromClaude(mine);
  assert.match(pairs.at(-1).agent, /Checks passed/);
  for (const [file, briefs] of [[mine, 0], [opened, 1], [launched, 1]]) assert.equal((await pairsFromClaude(file)).stats.briefs, briefs, path.basename(file));
});

test('facts: a program is not the user', async () => {
  const kinds = (await extractFacts(opened)).items.filter((i) => ['user', 'brief'].includes(i.k)).map((i) => [i.k, i.text]);
  assert.deepEqual(kinds, [['brief', 'Task 7: fix the build'], ['user', 'ship it']]);
});

test('Codex: the same', async () => {
  const item = (n, type, text) => ({ timestamp: at(n), type: 'event_msg',
    payload: { type: 'item_completed', item: { type, id: `i${n}`, phase: 'final_answer', content: [{ type: 'text', text }] } } });
  const file = write('.codex/sessions/2026/01/02/rollout-a.jsonl', [
    { timestamp: at(0), type: 'session_meta', payload: { id: 'cx', cwd: project, timestamp: at(0), originator: 'codex_cli_rs' } },
    item(1, 'UserMessage', WORDS[0]), item(2, 'AgentMessage', 'Fixed.'), item(3, 'UserMessage', 'ci-watch: green, abc123'),
    item(4, 'AgentMessage', 'Ship it?'), item(5, 'UserMessage', WORDS[1])]);
  assert.deepEqual((await pairsFromCodex(file, { keepOrphans: true })).pairs.map((p) => p.user), WORDS);
  assert.deepEqual((await extractAny(file)).userTurns.map((t) => t.text), WORDS);
  assert.deepEqual(codexSessions(project).map((m) => m.userTurns), [2]);
  const edit = { timestamp: at(2), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'FileChange', id: 'e', changes: {} } } };
  const silent = write('silent.jsonl', [item(1, 'UserMessage', WORDS[0]), edit, item(2, 'AgentMessage', 'Fixed. Ship it?'), item(3, 'UserMessage', 'ci-watch: green'), item(5, 'UserMessage', WORDS[1])]);
  const [last] = (await pairsFromCodex(silent)).pairs;
  assert.deepEqual([last.agent, last.user, last.edits], ['Fixed. Ship it?', WORDS[1], 1]);
  const woken = write('woken.jsonl', [{ timestamp: at(0), type: 'session_meta', payload: { id: 'cy', cwd: project, timestamp: at(0), originator: 'codex_cli_rs' } },
    item(1, 'UserMessage', 'Task 7: fix the build'), item(2, 'AgentMessage', 'Fixed.'), item(3, 'UserMessage', WORDS[1])]);
  const facts = await extractAny(woken);
  assert.deepEqual([facts.agentPrompts.map((t) => [t.speaker, t.text]), facts.userTurns.map((t) => t.text)], [[['brief', 'Task 7: fix the build']], WORDS.slice(1)]);
});

test('without the file nothing is judged by its text; a file without isToolTyped is an error', () => {
  const module = pathToFileURL(path.resolve(import.meta.dirname, 'tool-typed.mjs')).href;
  const ask = (file) => execFileSync(process.execPath, ['--input-type=module', '-e',
    `import { isToolTyped } from ${JSON.stringify(module)}; console.log(isToolTyped('ci-watch: green'));`],
  { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, CHAT_AUDIT_TOOL_TYPED: file } }).trim();
  assert.equal(ask(own), 'true');
  assert.equal(ask(path.join(HOME, 'none.mjs')), 'false');
  assert.throws(() => ask(write('empty.mjs', [{}])), /isToolTyped/);
  const lost = path.join(HOME, 'lost'), link = path.join(HOME, 'link');
  fs.mkdirSync(lost); fs.symlinkSync(lost, link, 'junction'); fs.rmdirSync(lost);   // a junction needs no rights on Windows
  assert.throws(() => ask(link), (e) => e.stderr.includes(`Error: ${link}: `));
});
