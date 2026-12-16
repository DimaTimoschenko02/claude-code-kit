// node --test discover-lines.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linesOf, eachLine, selectSessions } from './discover.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lines-'));

test('linesOf splits like split("\\n"), keeps empty lines and a last line without newline', () => {
  const f = path.join(tmp(), 'a.txt');
  fs.writeFileSync(f, 'a\n\nbb\nccc');
  assert.deepEqual([...linesOf(f)], ['a', '', 'bb', 'ccc']);
});

test('a line over maxLine is cut, not held whole; later lines are intact', () => {
  const f = path.join(tmp(), 'a.txt');
  fs.writeFileSync(f, `${'x'.repeat(5000)}\nok\n`);
  const got = [...linesOf(f, { maxLine: 100 })];
  assert.equal(got[0].length, 100);
  assert.equal(got[1], 'ok');
});

test('eachLine stops when the callback returns false', () => {
  const f = path.join(tmp(), 'a.txt');
  fs.writeFileSync(f, '1\n2\n3\n');
  const seen = [];
  eachLine(f, (l) => { seen.push(l); return false; });
  assert.deepEqual(seen, ['1']);
});

test('an empty sessions file fails loudly', () => {
  const f = path.join(tmp(), 's.txt');
  fs.writeFileSync(f, '# nothing\n');
  assert.throws(() => selectSessions(os.tmpdir(), { sessionsFile: f }), /empty/);
});
