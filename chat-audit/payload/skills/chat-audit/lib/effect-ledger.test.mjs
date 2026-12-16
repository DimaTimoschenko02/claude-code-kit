import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changeRows } from './effect.mjs';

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
