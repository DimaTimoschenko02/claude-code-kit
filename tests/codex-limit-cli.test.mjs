// mods/agent-routes/bin/codex-limit.mjs over a sandboxed Codex home: the mod's own measurement, seen from outside the engine.
// Run: node --test tests/codex-limit-cli.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const CLI = fileURLToPath(new URL('../mods/agent-routes/bin/codex-limit.mjs', import.meta.url))
const HOUR = 3600_000

function limit(events, routes) {
  const home = mkdtempSync(join(tmpdir(), 'codex-limit-'))
  const day = join(home, 'sessions/2026/12/25')
  mkdirSync(day, { recursive: true })
  if (events) writeFileSync(join(day, 'rollout.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n')
  if (routes) writeFileSync(join(home, 'routes.json'), JSON.stringify(routes))
  const run = spawnSync(process.execPath, [CLI, ...(routes ? ['--routes', join(home, 'routes.json')] : [])],
    { env: { ...process.env, CODEX_HOME: home }, encoding: 'utf8' })
  rmSync(home, { recursive: true, force: true })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stderr, '')
  return JSON.parse(run.stdout)
}
const reading = (used, resetsIn) => ({ timestamp: new Date(Date.now() - HOUR).toISOString(), payload: {
  rate_limits: { primary: { used_percent: used, resets_at: Math.floor((Date.now() + resetsIn) / 1000) } } } })
const failure = resetsIn => {
  const [, month, day, year] = new Date(Date.now() + resetsIn).toDateString().split(' ')
  const time = new Date(Date.now() + resetsIn).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/\s/g, ' ')
  return { timestamp: new Date().toISOString(), payload: { error: { codex_error_info: 'usage_limit_exceeded',
    message: `You’ve hit your usage limit. Try later or try again at ${month} ${Number(day)}th, ${year} ${time}.` } } }
}

test('no evidence, room, a full window, a full window that was reset', () => {
  assert.deepEqual(limit(null), { kind: 'unknown' })
  assert.deepEqual(limit([reading(40, HOUR)]), { kind: 'available' })
  const full = limit([reading(100, HOUR)])
  assert.equal(full.kind, 'limited')
  assert.equal(full.model, 'sonnet')
  assert.ok(full.until > Date.now() && full.at < Date.now())
  assert.deepEqual(limit([reading(100, -HOUR)]), { kind: 'available' })
})

test('a failed run alone: limited until the reset it names; opusAtLimit moves the model as in the mod', () => {
  const hit = limit([failure(2 * HOUR)])
  assert.equal(hit.kind, 'limited')
  assert.ok(Math.abs(hit.until - Date.now() - 2 * HOUR) < 2 * 60_000)
  assert.equal(limit([failure(2 * HOUR)], { opusAtLimit: true }).model, 'opus')
  assert.deepEqual(limit([failure(-HOUR)]), { kind: 'available' })
})
