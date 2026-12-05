// node --test history-guard.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderNote, isStale } from './history.mjs';

const h = (f, c) => ({ findings: Array.from({ length: f }, (_, i) => ({ ts: `2026-11-0${i + 1}T00:00:00Z`, id: `F${i}`, class: 'x', findings: [] })), changes: [] });

test('description is one quoted YAML scalar (the text holds ": ")', () => {
  const note = renderNote({ project: 'p', lens: '1', title: '', h: h(0), today: '2026-12-05', created: '2026-12-05', revision: 'r' });
  const line = note.split('\n').find((l) => l.startsWith('description:'));
  assert.match(line, /^description: ".*"$/);
  assert.equal(typeof JSON.parse(line.slice('description: '.length)), 'string');
});

test('a note built from a fuller ledger is not overwritten by a shorter one', () => {
  const full = 'x\nНа 2026-11-29 (UTC). 59 находок, 191 правка (измерено: 69), сгнило: 0.\n';
  const short = 'x\nНа 2026-12-05 (UTC). 13 находок, 128 правок, сгнило: 1.\n';
  assert.equal(isStale(full, short), true);
  assert.equal(isStale(short, full), false);
  assert.equal(isStale('', short), false);
  assert.equal(isStale(short, short), false);
});

test('one bad ledger line is reported by id and does not cost a rescan or hide the others', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { measure } = await import('./effect.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'effect-err-'));
  const ledger = path.join(dir, 'ledger.jsonl');
  const base = { type: 'change', ts: '2026-11-01T00:00:00Z', kind: 'rule', class: 'c', scope: 'project' };
  fs.writeFileSync(ledger, [
    { ...base, id: 'C-1', signal: { src: 'metric:no-such-metric', want: 'down' } },
    { ...base, id: 'C-2', signal: { src: 'metric:main-context-p50', want: 'down' } },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const errors = new Map();
  const rows = measure({ project: dir, ledger, ids: ['C-1', 'C-2'], git: false, errors });
  assert.match(errors.get('C-1'), /unknown metric/);
  assert.equal(rows[0], null);
  assert.equal(rows[1].id, 'C-2');
  assert.throws(() => measure({ project: dir, ledger, ids: ['C-1'], git: false }), /unknown metric/);
});
