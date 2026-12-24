// node --test window.test.mjs
// `--since` of the turn collectors (statements, forks) is about the turn, not the session: a chat opened before the window
// and still going gives the turns made inside it, and nothing said before the window gets in with it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'window-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;   // os.homedir() reads USERPROFILE on Windows
process.env.CODEX_HOME = path.join(HOME, '.codex');
delete process.env.CLAUDE_CONFIG_DIR;
const { run } = await import('./statements.mjs');
const { runScope } = await import('./forks.mjs');

const SINCE = '2026-11-23';
const PROJECT = path.join(HOME, 'proj');
const LOGS = path.join(HOME, '.claude', 'projects', PROJECT.replace(/[^A-Za-z0-9_-]/g, '-'));
const CODEX = path.join(process.env.CODEX_HOME, 'sessions');
for (const dir of [PROJECT, LOGS, CODEX]) fs.mkdirSync(dir, { recursive: true });

/** Writes a log. The file's date is that of its last record, or `touched`. */
function log(dir, name, records, touched = records.at(-1).timestamp) {
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n' + ' '.repeat(2048));
  fs.utimesSync(file, new Date(touched), new Date(touched));
}
const at = (day, time = '10:00') => `2026-11-${day}T${time}:00.000Z`;
const user = (timestamp, content) => ({ type: 'user', uuid: `u-${content}`, timestamp, cwd: PROJECT, entrypoint: 'cli', isSidechain: false,
  origin: { kind: 'human' }, message: { role: 'user', content } });
const agent = (timestamp, text) => ({ type: 'assistant', timestamp, isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text }] } });

log(LOGS, 'long', [user(at(18), 'start the import'), agent(at(18, '11:00'), 'Half of it is in.'), user(at(20), 'go on'),
  user(undefined, 'a turn without a date'), agent(at(22), 'Imported. Delete the old table?'), user(at(24), 'yes, delete it'),
  agent(at(24, '11:00'), 'Deleted.'), user(at(25), 'and the backup'), agent(at(22), 'a record dated back')], at(25));
log(LOGS, 'briefed', [{ type: 'agent-name', agentName: 'task-1' }, user(at(20), 'Read the card and do it.'), agent(at(21), 'Done.'), user(at(24), 'undo that')]);
log(LOGS, 'fresh', [user(at(24), 'a new chat'), agent(at(24, '11:00'), 'Yes?')]);
log(LOGS, 'over', [user(at(18), 'an old chat'), agent(at(19), 'Done.')]);
log(LOGS, 'copied', [user(at(18), 'an old chat, copied here later'), agent(at(19), 'Done.')], at(26));

const say = (timestamp, type, text) => ({ timestamp, type: 'event_msg', payload: { type: 'item_completed',
  item: { type, id: `${type}-${text}`, phase: 'final_answer', content: [{ type: 'text', text }] } } });
const meta = (id) => ({ timestamp: at(18), type: 'session_meta', payload: { id, cwd: PROJECT, timestamp: at(18), originator: 'codex_cli_rs' } });
log(CODEX, 'rollout-long', [meta('c-long'), say(at(18), 'UserMessage', 'fix the build'), say(at(22), 'AgentMessage', 'Fixed. Push it?'),
  say(at(24), 'UserMessage', 'push it')], process.platform === 'win32' ? at(18) : at(24));   // on Windows Codex leaves the start of the session
log(CODEX, 'rollout-over', [meta('c-over'), say(at(18), 'UserMessage', 'an old thread'), say(at(19), 'AgentMessage', 'Done.')]);

const exec = (id, timestamp) => ({ timestamp, type: 'session_meta', payload: { id, cwd: PROJECT, timestamp, originator: 'codex_exec' } });
log(CODEX, 'rollout-exec-old', [exec('c-exec-old', at(18))]);
log(CODEX, 'rollout-exec', [exec('c-exec', at(24))]);

const EXPECTED = ['a new chat', 'and the backup', 'push it', 'undo that', 'yes, delete it'];
const read = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('statements: turns inside the window, whenever the session was opened', async () => {
  const out = path.join(HOME, 'statements.jsonl');
  await run({ scopeDef: { name: 'p', dir: PROJECT, codexCwd: /./ }, since: SINCE, prSince: SINCE, out, repos: [], cards: null });
  const rows = read(out);
  assert.deepEqual(rows.map((r) => r.text).sort(), EXPECTED);
  // the reply being answered may come from before the window: the turn means nothing without it
  assert.match(rows.find((r) => r.text === 'yes, delete it').context, /Delete the old table\?/);
  assert.match(rows.find((r) => r.text === 'push it').context, /Push it\?/);
});

test('forks: the summary counts only the window', async () => {
  const sum = await runScope({ scope: { name: 'p', dir: PROJECT, codexCwd: /./ }, since: SINCE });
  assert.deepEqual([sum.claude.sessions, sum.claude.humanTurns, sum.claude.briefs, sum.claude.pairs], [3, 4, 0, 3]);
  assert.deepEqual([sum.codex.interactiveSessions, sum.codex.humanTurns, sum.codex.pairs, sum.codex.execSessions], [1, 1, 1, 1]);
});

test('a --since that is not a date is an error, not an open window', async () => {
  const scope = { name: 'p', dir: PROJECT, codexCwd: /./ };
  await assert.rejects(runScope({ scope, since: '23.11.2026' }), /not a date: 23\.11\.2026/);
  await assert.rejects(run({ scopeDef: scope, since: '23.11.2026', prSince: SINCE, out: path.join(HOME, 'none.jsonl'), repos: [], cards: null }), /not a date/);
});
