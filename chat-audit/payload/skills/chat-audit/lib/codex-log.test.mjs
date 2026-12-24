// node --test codex-log.test.mjs — every fixture is made up here; no real log is needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { codexLogDirs, codexLogs, lastWrite, logBytes, logLines, logName, openLog } from './codex-log.mjs';
import { linesOf } from './discover.mjs';
import { extractAny } from './extract.mjs';
import { pairsFromCodex } from './forks.mjs';

const LIB = path.dirname(fileURLToPath(import.meta.url));
const zstd = { skip: !zlib.zstdCompressSync && 'this Node has no zstd' };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'codex-log-'));
const collect = async (lines) => { const out = []; for await (const line of lines) out.push(line); return out; };

function rollout(id, cwd, turns = ['fix the build', 'no, not like that']) {
  const say = (type, text, ts) => ({ timestamp: ts, type: 'event_msg',
    payload: { type: 'item_completed', item: { type, id: `${type}-${ts}`, phase: 'final_answer', content: [{ type: 'text', text }] } } });
  return [{ timestamp: '2026-01-02T10:00:00Z', type: 'session_meta', payload: { id, cwd, timestamp: '2026-01-02T10:00:00Z', originator: 'codex_cli_rs' } },
    ...turns.flatMap((text, i) => [say('UserMessage', text, `2026-01-02T10:0${i}:10Z`), say('AgentMessage', 'Done, the build is green.', `2026-01-02T10:0${i}:40Z`)]),
  ].map((r) => JSON.stringify(r)).join('\n') + '\n';
}

/** A Codex home with `files`: { 'sessions/…/rollout-x.jsonl[.zst]': text }. */
function codexHome(files) {
  const home = tmp();
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, name.endsWith('.zst') ? zlib.zstdCompressSync(Buffer.from(text)) : text);
  }
  return home;
}

test('a packed log reads as the same lines as the unpacked one, sync and streamed', zstd, async () => {
  const text = `first\n\n${'long '.repeat(400_000)}\n${Array.from({ length: 90_000 }, (_, i) => `${i} ${Math.sin(i)}`).join('\n')}\nlast без перевода`;
  const dir = tmp(), plain = path.join(dir, 'rollout-a.jsonl'), packed = `${plain}.zst`;
  fs.writeFileSync(plain, text);
  fs.writeFileSync(packed, zlib.zstdCompressSync(Buffer.from(text)));
  assert.ok(fs.statSync(packed).size > 1 << 18, 'the fixture goes past every head step');
  assert.deepEqual([...linesOf(packed)], text.split('\n'));
  assert.deepEqual([...linesOf(plain)], text.split('\n'));
  assert.deepEqual(await collect(logLines(packed)), text.split('\n'));
  assert.equal(logBytes(packed), Buffer.byteLength(text));
  assert.equal(logBytes(plain), Buffer.byteLength(text));
});

test('live and archived, packed and not: one file per log, the unpacked one wins', zstd, () => {
  const home = codexHome({
    'sessions/2026/01/02/rollout-both.jsonl': 'x', 'sessions/2026/01/02/rollout-both.jsonl.zst': 'x',
    'sessions/2026/01/02/rollout-moved.jsonl.zst': 'x', 'archived_sessions/rollout-moved.jsonl': 'x',
    'archived_sessions/rollout-packed.jsonl.zst': 'x', 'sessions/notes.jsonl': 'x', 'sessions/rollout-x.jsonl.zst.tmp': 'x',
  });
  assert.deepEqual(codexLogs(codexLogDirs(home)).map((f) => path.relative(home, f).split(path.sep).join('/')).sort(), [
    'archived_sessions/rollout-moved.jsonl', 'archived_sessions/rollout-packed.jsonl.zst', 'sessions/2026/01/02/rollout-both.jsonl']);
  assert.equal(logName('/a/rollout-1.jsonl.zst'), logName('C:/b/rollout-1.jsonl'));
  assert.deepEqual(codexLogs(codexLogDirs(path.join(home, 'none'))), []);
});

test('collectors count a packed session once and drop a foreign one', zstd, () => {
  const project = tmp(), text = rollout('s-packed', project);
  const home = codexHome({
    'sessions/2026/01/02/rollout-1.jsonl.zst': text,
    'sessions/2026/01/02/rollout-2.jsonl.zst': rollout('s-both', project), 'sessions/2026/01/02/rollout-2.jsonl': rollout('s-both', project),
    'sessions/2026/01/02/rollout-3.jsonl.zst': rollout('s-foreign', path.join(project, '..', 'other')),
  });
  const scopes = path.join(home, 'scopes.json'), list = path.join(home, 'list.txt');
  fs.writeFileSync(scopes, JSON.stringify({ demo: { dir: project, codexCwd: path.basename(project) } }));
  fs.writeFileSync(list, `${path.join(home, 'sessions/2026/01/02/rollout-1.jsonl')}\n`);   // written before the log was packed
  const node = (script, ...args) => execFileSync(process.execPath, [path.join(LIB, script), ...args],
    { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: '' } });
  const found = JSON.parse(node('discover.mjs', 'sessions', '--project', project, '--json'));
  assert.deepEqual(found.map((m) => [m.session, m.userTurns]).sort(), [['s-both', 2], ['s-packed', 2]]);
  assert.equal(found.find((m) => m.session === 's-packed').bytes, Buffer.byteLength(text));
  assert.deepEqual(JSON.parse(node('discover.mjs', 'sessions', '--project', project, '--json', '--sessions-file', list)).map((m) => m.session), ['s-packed']);
  assert.match(node('forks.mjs', '--scope', 'demo', '--config', scopes, '--since', '2026-01-01'), /interactive=2 humanTurns=4/);
});

test('a packed log slices and pairs like an unpacked one', zstd, async () => {
  const home = codexHome({ 'rollout-1.jsonl': rollout('s', '/w'), 'rollout-1.jsonl.zst': rollout('s', '/w') });
  const plain = path.join(home, 'rollout-1.jsonl');
  assert.deepEqual({ ...extractAny(`${plain}.zst`), file: plain }, extractAny(plain));
  const { pairs, stats } = await pairsFromCodex(plain);
  const packed = await pairsFromCodex(`${plain}.zst`);
  assert.equal(pairs.length, 1);
  assert.deepEqual(packed.pairs, pairs);
  assert.deepEqual({ ...packed.stats, file: plain }, stats);
});

test('a cut packed log is an error naming the file, not a shorter log', zstd, async () => {
  const file = path.join(tmp(), 'rollout-cut.jsonl.zst');
  const whole = zlib.zstdCompressSync(Buffer.from(Array.from({ length: 200_000 }, (_, i) => Math.sin(i)).join('\n')));
  fs.writeFileSync(file, whole.subarray(0, whole.length >> 1));
  assert.throws(() => [...linesOf(file)], /rollout-cut/);
  await assert.rejects(collect(logLines(file)), /rollout-cut/);
});

test('the last write of a Codex log on Windows is not the date Codex leaves on the file; every other date is right', () => {
  const dir = tmp(), old = new Date('2026-01-02T10:00:00Z');
  const [log, packed, claude] = ['rollout-a.jsonl', 'rollout-b.jsonl.zst', 'c0ffee.jsonl'].map((name) => {
    const file = path.join(dir, name); fs.writeFileSync(file, 'x'); fs.utimesSync(file, old, old); return file;
  });
  const written = (file, platform) => lastWrite(file, fs.statSync(file), platform);
  for (const file of [log, packed]) {
    assert.ok(Date.now() - written(file, 'win32') < 60_000, file);
    assert.equal(written(file, 'linux'), old.getTime());
  }
  assert.equal(written(claude, 'win32'), old.getTime());
});

test('a broken log is reported and does not hide the others', zstd, () => {
  const project = tmp();
  const home = codexHome({ 'sessions/rollout-ok.jsonl.zst': rollout('s-ok', project) });
  fs.writeFileSync(path.join(home, 'sessions/rollout-bad.jsonl.zst'), 'not zstd at all, just text');
  const script = `import { codexSessions } from ${JSON.stringify(pathToFileURL(path.join(LIB, 'discover.mjs')).href)};
    const errors = []; console.error = (m) => errors.push(m);
    console.log(JSON.stringify({ ids: codexSessions(${JSON.stringify(project)}).map((m) => m.session), errors }));`;
  const got = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env, CODEX_HOME: home } }));
  assert.deepEqual(got.ids, ['s-ok']);
  assert.equal(got.errors.length, 1);
  assert.match(got.errors[0], /^skip .*rollout-bad/);
});

test('a Node without zstd says so on the first packed log; unpacked ones still read', async () => {
  const names = ['zstdDecompressSync', 'createZstdDecompress'], kept = names.map((n) => Object.getOwnPropertyDescriptor(zlib, n));
  const dir = tmp(), plain = path.join(dir, 'rollout-a.jsonl'), packed = path.join(dir, 'rollout-b.jsonl.zst');
  fs.writeFileSync(plain, 'a\n'); fs.writeFileSync(packed, 'x');
  try {
    for (const n of names) Object.defineProperty(zlib, n, { value: undefined, configurable: true, enumerable: true, writable: true });
    const said = /rollout-b\.jsonl\.zst is packed with zstd and Node [\d.]+ cannot unpack it: run on Node 22\.15\+/;
    assert.throws(() => [...linesOf(packed)], said);
    assert.throws(() => openLog(packed), said);
    await assert.rejects(collect(logLines(packed)), said);
    assert.deepEqual([...linesOf(plain)], ['a']);
    assert.equal(codexLogs([dir]).length, 2);
  } finally { names.forEach((n, i) => (kept[i] ? Object.defineProperty(zlib, n, kept[i]) : delete zlib[n])); }
});
