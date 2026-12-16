// node --test history-class.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { lensHistory, sameClass, classKey } from './history.mjs';

const f = (audit, lens, claim, cls, extra = {}) => ({ ts: `2026-1${audit}-01T00:00:00Z`, audit: `a${audit}`, lens, claim, class: cls, verdict: 'accepted', ...extra });

test('form words are no class', () => {
  for (const w of ['missing', 'recurred', 'exists-but-did-not-fire', 'unsafe']) assert.equal(classKey(w), null);
});

test('the same defect class repeats across lenses and audits', () => {
  const rows = [
    f(0, 'phases', 'x', 'An ask in chat leaves no card and is lost'),
    f(1, 'topics', 'y', 'An ask in chat leaves no card and is lost'),
  ];
  const h = lensHistory(rows);
  assert.equal(h.get('phases').findings[0].cameBack.length, 1);
  assert.equal(h.get('topics').findings[0].returnOf.length, 1);
});

test('two findings that share only a form word are not a repeat; class_key is matched first', () => {
  assert.equal(sameClass(f(0, 'a', 'hook blocks a read', 'missing'), f(1, 'b', 'nightly timer is silent', 'missing')), false);
  assert.equal(sameClass(f(0, 'a', 'p', 'missing', { class_key: 'dead-looks-quiet' }), f(1, 'b', 'q', 'exists-but-did-not-fire', { class_key: 'dead-looks-quiet' })), true);
});

test('a form-word class falls back to the distinctive words of the claim', () => {
  assert.equal(sameClass(
    f(0, 'a', 'block-secrets guesses leaks from command text and over-blocks names-only reads', 'missing'),
    f(1, 'b', 'block-secrets over-blocks names-only reads, guesses leaks from command text', 'exists-but-too-broad')), true);
});
