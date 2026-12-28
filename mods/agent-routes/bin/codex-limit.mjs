#!/usr/bin/env node
// Whether Codex is at its limit now, by the measurement and the model rule of the agent-routes mod (hooks/limit-read.ts,
// hooks/limit.ts), for hooks and scripts outside the engine: a second measurement of their own would disagree with it.
//
//   codex-limit.mjs [--routes <agent-routes.json>]
//   → {"kind":"limited","at":<ms>,"until":<ms|null>,"model":"sonnet"} | {"kind":"available"} | {"kind":"unknown"}
//
// `at` is the evidence's time, `model` what the mod puts Sol work on at the limit (opus with the project's opusAtLimit).
import { open, readdir, stat } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'

// The mod's modules import each other without an extension, as the engine resolves them; Node wants `.ts`.
registerHooks({ resolve: (name, context, next) => next(/^\.\/[\w-]+$/.test(name) ? `${name}.ts` : name, context) })
const { readCodexState } = await import('../hooks/limit-read.ts')
const { limitDecision, limitUntil } = await import('../hooks/limit.ts')

const $ = {
  env: { get: async name => process.env[name] },
  clock: { now: async () => Date.now() },
  fs: {
    list: async dir => Promise.all((await readdir(dir, { withFileTypes: true })).map(async entry => {
      if (entry.isDirectory()) return { name: entry.name, kind: 'dir', size: 0, mtimeMs: 0 }
      const info = await stat(join(dir, entry.name)).catch(() => null)
      return { name: entry.name, kind: info?.isFile() ? 'file' : 'other', size: info?.size ?? 0, mtimeMs: info?.mtimeMs ?? 0 }
    })),
    read: async (path, { offset, length }) => {
      const file = await open(path)
      try {
        const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, offset)
        return buffer.toString('utf8', 0, bytesRead)
      } finally {
        await file.close()
      }
    },
  },
}

const at = process.argv.indexOf('--routes')
const routes = at > 0 ? JSON.parse(readFileSync(process.argv[at + 1], 'utf8')) : {}
const state = await readCodexState($)
const out = { kind: state.kind }
if (state.kind === 'limited') {
  const opus = { type: '', family: 'opus', own: null, route: null }
  out.at = (state.error ?? state.reading).at
  out.until = limitUntil(state)
  out.model = limitDecision(opus, state, routes.opusAtLimit === true).kind === 'pass' ? 'opus' : 'sonnet'
}
console.log(JSON.stringify(out))
