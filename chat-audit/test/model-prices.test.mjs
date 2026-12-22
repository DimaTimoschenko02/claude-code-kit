import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { callCost, modelId, ratesFor } from '../payload/skills/chat-audit/lib/model-prices.mjs';

const table = JSON.parse(fs.readFileSync(new URL('../payload/skills/chat-audit/lib/model-prices.json', import.meta.url), 'utf8'));
const M = 1e6;

test('a call is priced by its own version, input, output, cache read and both cache writes apart', () => {
  const usage = { input_tokens: M, output_tokens: M, cache_read_input_tokens: M, cache_creation_input_tokens: 3 * M,
    cache_creation: { ephemeral_1h_input_tokens: M, ephemeral_5m_input_tokens: 2 * M } };
  assert.equal(callCost('claude-opus-5-5', usage).toFixed(2), (4 + 20 + 0.2 + 8 + 2 * 5).toFixed(2));
  assert.equal(callCost('claude-opus-5', { output_tokens: M }), 25);
  assert.equal(callCost('claude-opus-4-1', { output_tokens: M }), 75);
  assert.equal(callCost('claude-sonnet-5-5', { cache_creation_input_tokens: M }), 2.5); // no split: the API default, 5 minutes
});

test('a snapshot date and a context mark do not change the model', () => {
  assert.deepEqual(['claude-haiku-4-5-20251001', 'claude-opus-5-5[1m]', 'claude-opus-4-5@20251101'].map(modelId),
    ['claude-haiku-4-5', 'claude-opus-5-5', 'claude-opus-4-5']);
});

test('Haiku 5.5 is priced by the length of the whole prompt, call by call', () => {
  const out = 1000;
  const call = (cached) => callCost('claude-haiku-5-5', { input_tokens: 0, cache_read_input_tokens: cached, output_tokens: out });
  assert.equal(call(100_000).toFixed(6), ((100_000 * 0.01 + out * 0.5) / M).toFixed(6));
  assert.equal(call(100_001).toFixed(6), ((100_001 * 0.05 + out * 2.5) / M).toFixed(6));
});

test('no price is null, not a relative\'s price', () => {
  for (const model of ['claude-opus-9', 'claude-opus-5-5-fast', 'us.anthropic.claude-opus-5-5', '<synthetic>', 'gpt-6', '', undefined, 'constructor']) {
    assert.equal(callCost(model, { output_tokens: M }), null, String(model));
  }
  assert.equal(ratesFor('claude-opus-5-5', { speed: 'fast' }), null);
  assert.equal(ratesFor('claude-opus-5-5', { service_tier: 'batch' }), null);
  assert.equal(ratesFor('claude-opus-5-5', { inference_geo: 'us' }), null);
  assert.ok(ratesFor('claude-opus-5-5', { speed: 'standard', service_tier: 'standard', inference_geo: 'global' }));
});

test('the table: every row is complete and keeps the published cache ratios', () => {
  assert.match(table.checked, /^\d{4}-\d{2}-\d{2}$/);
  for (const [id, row] of Object.entries(table.models)) for (const rates of [row, row.over].filter(Boolean)) {
    assert.equal(modelId(id), id);
    assert.ok(rates.in > 0 && rates.out > 0 && rates.cr > 0 && rates.cr <= rates.in / 10, id);
    assert.equal(rates.cw5m, rates.in * 1.25, id);
    assert.equal(rates.cw1h, rates.in * 2, id);
  }
});

test('tokens.mjs: a model without a price keeps its tokens, adds no dollars and is named', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-prices-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const call = (id, model) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-10T10:00:00Z', requestId: id,
    message: { id, model, usage: { input_tokens: 0, output_tokens: M, cache_read_input_tokens: 10 * M }, content: [] } });
  fs.writeFileSync(path.join(dir, 's.jsonl'), [call('a', 'claude-opus-5-5'), call('b', 'claude-opus-9')].join('\n'));
  const script = fileURLToPath(new URL('../payload/skills/chat-audit/lib/tokens.mjs', import.meta.url));
  const report = execFileSync(process.execPath, [script, '--dirs', dir, '--since', '2026-12-01'], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, HOME: dir } });
  assert.match(report, /calls 2 {2}cost≈\$22 {2}cacheRead 20\.0M \(\$2\)/);
  assert.match(report, /NO PRICE for claude-opus-9: 1 calls, 11\.0M tokens/);
});
