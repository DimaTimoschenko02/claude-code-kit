import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changeRows, withRechecks } from './effect.mjs';

test('changeRows keeps the first well-formed copy per id and reports the rest', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-')), 'ledger.jsonl');
  fs.writeFileSync(f, [
    JSON.stringify({ type: 'change', id: 'C-1', signal: { re: 'a\\d+' } }),
    '{broken',
    JSON.stringify({ type: 'run', id: 'R-1' }),
    JSON.stringify({ type: 'change', id: 'C-1', signal: { re: 'ad+' } }),
    JSON.stringify({ type: 'change', id: 'C-2' }),
  ].join('\n'));
  const r = changeRows(f);
  assert.deepEqual(r.unique.map((x) => x.id), ['C-1', 'C-2']);
  assert.equal(r.unique[0].signal.re, 'a\\d+');
  assert.deepEqual(r.duplicates, ['C-1']);
  assert.equal(r.malformed, 1);
});

test('withRechecks: the latest recheck line replaces the printed verdict; the signal verdict stays under measured', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-')), 'ledger.jsonl');
  fs.writeFileSync(f, [
    JSON.stringify({ type: 'change', id: 'C-1' }),
    JSON.stringify({ type: 'recheck', ts: '2026-12-10T00:00:00Z', id: 'C-1', verdict: 'harmful', action: 'x' }),
    JSON.stringify({ type: 'recheck', ts: '2026-12-16T00:00:00Z', id: 'C-1', verdict: 'works', measured: '0 of 900 over 350k', action: 'kept' }),
  ].join('\n'));
  const [a, b] = withRechecks(f, [{ id: 'C-1', verdict: 'harmful', before: { hits: 1 }, after: { hits: 9 } }, { id: 'C-2', verdict: 'dead' }]);
  assert.equal(a.verdict, 'works');
  assert.equal(a.recorded, 'rechecked 2026-12-16');
  assert.equal(a.measured.verdict, 'harmful');
  assert.equal(a.note, '0 of 900 over 350k');
  assert.equal(b.verdict, 'dead');
});
