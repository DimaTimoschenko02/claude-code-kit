import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collect, fromLedger, sectionItems, findDate } from './deferred.mjs';

const NOW = Date.parse('2026-12-16T12:00:00Z');

test('ledger: pending and deferred lines are items; a later deferred-result closes or re-dates one', () => {
  const rows = [
    { ts: '2026-09-23T19:40:00Z', audit: 'a1', claim: 'login as path', verdict: 'deferred', applied: null },
    { ts: '2026-11-25T23:59:00Z', audit: 'a2', claim: 'harvester dead', verdict: 'pending', applied: null },
    { ts: '2026-09-25T21:00:00Z', audit: 'a3', claim: 'critic 48x', verdict: 'accepted', applied: 'memory 4db8268; guard hook pending' },
    { ts: '2026-09-25T21:00:00Z', audit: 'a3', claim: 'done one', verdict: 'accepted', applied: 'abc123' },
    { type: 'change', id: 'C-1', claim: 'pending in a change line is not a finding' },
    { type: 'deferred-result', audit: 'a1', claim: 'login as path', result: 'done', note: 'fixed in access.md' },
    { type: 'deferred-result', audit: 'a2', claim: 'harvester dead', result: 'open', due: '2026-12-30', check: 'queue empty' },
  ];
  const items = fromLedger(rows, {});
  assert.deepEqual(items.map((i) => i.what), ['harvester dead', 'critic 48x']);
  assert.equal(items[0].due, '2026-12-30');
  assert.equal(items[0].check, 'queue empty');
});

test('sectionItems takes top-level items under the heading and its subheadings, until a heading of the same level', () => {
  const md = '# T\n## Открытые\n- **A** line\n  more of A\n\n- **B**\n### sub\n- C under sub belongs to the section\n## Взяли\n- D\n';
  assert.deepEqual(sectionItems(md, '^Открытые').map((s) => s.split('\n')[0]), ['- **A** line', '- **B**', '- C under sub belongs to the section']);
});

test('findDate: DD.MM takes the year that keeps a recorded date in the past; a due date reads after its word', () => {
  assert.equal(findDate('Дима 24.10: «вернёмся»', NOW), '2026-10-24');
  assert.equal(findDate('since 20.12', NOW), '2025-12-20');
  assert.equal(findDate('замер до 2027-01-05', NOW, /(?:до)\s+(20\d\d-\d\d-\d\d)/), '2027-01-05');
});

test('collect: every configured source read, flags no-date / no-check / overdue, a missing source is an error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deferred-'));
  fs.mkdirSync(path.join(dir, '.claude/state/chat-audit'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude/state/chat-audit/ledger.jsonl'),
    `${JSON.stringify({ ts: '2026-11-25T00:00:00Z', audit: 'm', claim: 'x', verdict: 'pending', due: '2026-12-01', check: 'run y' })}\n`);
  fs.writeFileSync(path.join(dir, 'debt.md'), '## Открытые\n- **Аудит 23.10: журнал** — проверка: строка в журнале. Дима 24.10: «вернёмся»\n- ~~**Аудит 23.10: done**~~\n');
  fs.mkdirSync(path.join(dir, 'cases'));
  fs.writeFileSync(path.join(dir, 'cases/2026-12-01-a.md'),
    '---\ncreated: 2026-12-01\ncomponents: ["pricehub/bin/x"]\noutcome: open\n---\n# Case A\n\n**Ждём.** Через неделю 0 отказов.\n');
  fs.writeFileSync(path.join(dir, 'cases/2026-12-02-b.md'), '---\ncreated: 2026-12-02\ncomponents: ["other"]\noutcome: open\n---\n# B\n');
  fs.writeFileSync(path.join(dir, 'runs.md'), '| Пункт / линза | Название | p |\n| --- | --- | --- |\n| 14 | Гниль | Ни разу |\n| 1 | Эффект | 2026-12-10 · 6 дн. · homesrv |\n');
  const config = { deferred: { sources: [
    { kind: 'md-section', label: 'debt', path: 'debt.md', heading: '^Открытые', item: 'Аудит' },
    { kind: 'infra-cases', dir: 'cases', match: 'pricehub' },
    { kind: 'runs', path: 'runs.md', column: 'p' },
  ] } };
  const r = collect({ project: dir, now: NOW, config });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.counts.map((c) => [c.source, c.n]), [['ledger', 1], ['debt', 1], ['infra-cases', 1], ['runs', 1]]);
  const debt = r.items.find((i) => i.source === 'debt');
  assert.deepEqual(debt.flags, ['no-date', 'overdue']);
  assert.match(debt.check, /строка в журнале/);
  assert.match(debt.decision, /вернёмся/);
  assert.deepEqual(r.items.find((i) => i.source === 'ledger').flags, ['overdue']);
  assert.equal(r.items.find((i) => i.source === 'infra-cases').due, '2026-12-08');

  const bad = collect({ project: dir, now: NOW, config: { deferred: { sources: [{ kind: 'runs', path: 'nope.md', column: 'p' }] } } });
  assert.equal(bad.errors.length, 1);
});
