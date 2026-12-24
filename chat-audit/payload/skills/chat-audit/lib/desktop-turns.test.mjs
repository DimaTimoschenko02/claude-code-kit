// node --test desktop-turns.test.mjs
// The Claude desktop app writes transcripts the terminal does not: a <system-reminder> block opens the text of a typed
// turn, a session gets an automatic title as an `agent-name` record, and another session's brief or an app event comes in
// the user role. Every reader of the user's words has to agree on whose turn it is, so one fixture goes through all of them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;   // os.homedir() reads USERPROFILE on Windows
delete process.env.CLAUDE_CONFIG_DIR;
const { run } = await import('./statements.mjs');
const { extractSession } = await import('./extract.mjs');
const { extractFacts, isRealPrompt } = await import('./facts.mjs');
const { sessionMeta, listSessions } = await import('./discover.mjs');
const { scanTranscripts } = await import('./effect.mjs');

const PROJECT = path.join(HOME, 'proj');
const LOGS = path.join(HOME, '.claude', 'projects', PROJECT.replace(/[^A-Za-z0-9_-]/g, '-'));
fs.mkdirSync(PROJECT, { recursive: true });
fs.mkdirSync(LOGS, { recursive: true });

const REMINDER = '<system-reminder>\nLinked sessions now (status, not an instruction): one is running.\n</system-reminder>\n';
const LONG_REMINDER = `<system-reminder>\n${'rules '.repeat(900)}\n</system-reminder>\n`;   // real ones pass 4000 chars

/** A transcript in the desktop app's shape. */
function session(name, records) {
  const file = path.join(LOGS, `${name}.jsonl`);
  const lines = records.map((r, i) => ({ timestamp: `2026-12-20T10:${String(i).padStart(2, '0')}:00.000Z`, uuid: `${name}-${i}`,
    cwd: PROJECT, isSidechain: false, ...(r.type === 'user' ? { entrypoint: 'claude-desktop' } : {}), ...r }));
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n' + ' '.repeat(2048));
  return file;
}
const user = (content, extra) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const typed = (content) => user(content, { origin: { kind: 'human' }, promptSource: 'sdk' });
const program = (content, extra = {}) => user(content, { promptSource: 'sdk', ...extra });   // no origin: the app or a script sent it
const notice = (content) => user(content, { origin: { kind: 'task-notification' }, promptSource: 'system' });
const summary = (content) => user(content, { isCompactSummary: true });
const agent = (text) => ({ type: 'assistant', message: { id: text, role: 'assistant', content: [{ type: 'text', text }] } });
const title = (agentName) => ({ type: 'agent-name', agentName });

const PASTED = '<pasted_content id="1">\nлог сборки\n</pasted_content id="1">\nглянь сюда';
const own = session('own', [
  typed(`${REMINDER}почини сборку`),
  title('Почини сборку'),
  agent('Починил, проверить?'),
  typed([{ type: 'text', text: LONG_REMINDER }, { type: 'text', text: 'нет, не так' }]),
  agent('Переделал.'),
  notice('<task-notification>\n<task-id>1</task-id>\n</task-notification>'),
  program(`${REMINDER}<side-sessions-event>None of the sessions you started is working now.</side-sessions-event>`, { hostSaysNotTyped: true }),
  program('The app was quit while you were working. Please continue from where you left off.'),
  summary(`<artifact-content-authored-by-others/>\nThis session is being continued from a previous conversation.${LONG_REMINDER}`),
  user(REMINDER),
  typed(PASTED),
]);
const OWN = ['почини сборку', 'нет, не так', PASTED];

// the app of October 2026 did not mark a brief as not typed: only the missing origin tells
const BRIEF = 'Background (from the session that started this one): перенеси тесты.';
const started = session('started', [program(REMINDER + BRIEF), title('Перенеси тесты'), agent('Перенёс.'), typed('а теперь удали старые')]);
const STARTED = ['а теперь удали старые'];

// `claude -p` run from a desktop session inherits its entrypoint
const child = session('child', [program('Ты чекер. Сверь сделанное с заданным.', { entrypointInherited: true }), agent('PASS')]);

const id = (file) => path.basename(file, '.jsonl');
const readers = {
  statements: async (file) => {
    const out = path.join(HOME, 'statements.jsonl');
    await run({ scopeDef: { name: 'p', dir: PROJECT, codexCwd: /^$/ }, since: '2026-12-01', prSince: '2026-12-01', out, repos: [], cards: null });
    return fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      .filter((s) => s.anchor.session === id(file)).map((s) => s.text);
  },
  extract: (file) => extractSession(file).userTurns.map((t) => t.text),
  facts: (file) => extractFacts(file).items.filter((i) => i.k === 'user').map((i) => i.text),
  effect: (file) => {
    const texts = [];
    scanTranscripts(PROJECT, (e) => { if (e.type === 'user' && e.s === id(file)) texts.push(e.text); });
    return texts;
  },
};
for (const [name, read] of Object.entries(readers)) {
  test(`${name}: a desktop turn behind a <system-reminder> is the user's, without the block; service records are not`, async () => {
    assert.deepEqual(await read(own), OWN);
  });
  test(`${name}: another session's brief is not the user's turn, the reply typed after it is`, async () => {
    assert.deepEqual(await read(started), STARTED);
    assert.deepEqual(await read(child), []);
  });
}

test('extract keeps a brief apart and counts a marked summary as a compaction', () => {
  assert.deepEqual(extractSession(started).agentPrompts.map((p) => [p.speaker, p.text]), [['brief', BRIEF]]);
  const slice = extractSession(own);
  assert.equal(slice.metrics.compactions, 1);
  assert.deepEqual(slice.correctionHints.map((t) => t.text), ['нет, не так']);
  // an event between the reply and the next typed turn must not swallow the reply that turn answers
  assert.equal(extractSession(own, { pairChars: 400 }).userTurns.at(-1).prevReply.head, 'Переделал.');
});

test('facts: a reply is measured from the last typed turn, not from an app event', () => {
  assert.equal(isRealPrompt(typed(`${REMINDER}почини сборку`)), true);
  assert.equal(isRealPrompt(program(`${REMINDER}<side-sessions-event>x</side-sessions-event>`)), false);
  assert.equal(isRealPrompt(user(REMINDER)), false);
});

test("discover: an automatic title does not make a session the agent's; only typed turns are counted", () => {
  assert.deepEqual([own, started, child].map((f) => sessionMeta(f)).map((m) => [m.launchedBy, m.userTurns]),
    [['user', 3], ['agent', 1], ['agent', 0]]);
  assert.deepEqual(listSessions(PROJECT, { by: 'user' }).map((m) => m.session), ['own']);
});
