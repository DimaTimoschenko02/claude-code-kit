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
