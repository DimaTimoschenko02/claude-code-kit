// What a Claude API call costs, from model-prices.json next to this file: the one table every spend report reads.
//
// Prices belong to a model version, not to a family: Opus 4.1 costs 15/75, Opus 5 5/25, Opus 5.5 4/20 with cache reads
// at 0.05 of the input price. A model that is not in the table has no price: the caller gets null, counts the tokens
// and names the model, it never borrows a relative's price. To add a model or a new price, copy the row from the page
// in `source` and move `checked`.
import fs from 'node:fs';

const TABLE = JSON.parse(fs.readFileSync(new URL('./model-prices.json', import.meta.url), 'utf8'));
export const CHECKED = TABLE.checked;

/** `claude-haiku-4-5-20251001` and `claude-opus-5-5[1m]` are the table's ids with a snapshot date or a context mark. */
export const modelId = (model) => String(model ?? '').toLowerCase().replace(/\[[^\]]*\]$/, '').replace(/[-@]\d{8}$/, '');

/** $/MTok {in, cw5m, cw1h, cr, out} for one call, or null: unknown model, or a mode the table does not price. */
export function ratesFor(model, usage = {}) {
  const id = modelId(model);
  const row = Object.hasOwn(TABLE.models, id) ? TABLE.models[id] : null;
  if (!row || usage.speed === 'fast' || usage.inference_geo === 'us' || usage.service_tier === 'batch') return null;
  const prompt = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
  return row.over && prompt > row.over.prompt ? row.over : row;
}

/** Dollars of one call by its `message.usage`, or null when ratesFor has no price. */
export function callCost(model, usage = {}) {
  const rates = ratesFor(model, usage);
  if (!rates) return null;
  const written = usage.cache_creation_input_tokens || 0;
  const hour = usage.cache_creation?.ephemeral_1h_input_tokens || 0;
  return ((usage.input_tokens || 0) * rates.in + (usage.output_tokens || 0) * rates.out + (usage.cache_read_input_tokens || 0) * rates.cr
    + hour * rates.cw1h + (written - hour) * rates.cw5m) / 1e6;
}
