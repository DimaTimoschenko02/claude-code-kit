import type { ApiContentBlock, EngineInterface, Register } from 'claude-code'
import { applyLinks, HINT, refsOf } from './rewrite'

// The owner reads the chat on another machine than the one the session runs on (a laptop over SSH, a phone): a path
// in a reply, a `file://` address or a file sent with SendUserFile opens nothing there. Every file a reply names that a
// browser can show becomes an http link to it, before the reply is stored — so the screen, the transcript, the model's
// next turns and Remote Control all carry the link. The linking itself (which files, which server) is the node side in
// lib/policy.mjs, shared with the server that answers the links.

type Linked = { input: string; url?: string; reason?: string }

export async function runLinker($: EngineInterface, inputs: readonly string[]): Promise<Linked[]> {
  if (!inputs.length) return []
  const cwd: string = await $.session.cwd()
  const jobDir: string | undefined = await $.env.get('CLAUDE_JOB_DIR').catch(() => undefined)
  const r = await $.process.run(['node', `${$.plugin.root}/bin/file-link.mjs`, '--json', '--cwd', cwd, '--', ...inputs], {
    timeoutMs: 5000,
    ...(jobDir ? { env: { CLAUDE_JOB_DIR: jobDir } } : {}),
  })
  if (r.exitCode !== 0) throw new Error(`file-link exited ${r.exitCode}: ${r.stderr.slice(0, 200)}`)
  const parsed = JSON.parse(r.stdout) as { results?: Linked[] }
  return Array.isArray(parsed.results) ? parsed.results : []
}

const urlMap = (results: readonly Linked[]) =>
  new Map(results.flatMap((r) => (r.url && /^https?:\/\//.test(r.url) ? [[r.input, r.url] as const] : [])))

const textsOf = (content: readonly ApiContentBlock[]) =>
  content.flatMap((b) => (b.type === 'text' && typeof b.text === 'string' ? [b.text] : []))

/** One line per refused file, so the model can say why there is no link instead of handing over a dead path. */
const flat = (s: string) => s.replace(/[\r\n\t]+/g, ' ').slice(0, 300)

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    await $.command
      .register({ name: 'file-link', description: 'http link to a file that opens on the machine you read from' })
      .catch(() => undefined)
    return next(e)
  })

  on('command.run', { command: 'file-link' }, async ($, e) => {
    const inputs = e.args.trim().split(/\s+/).filter(Boolean)
    if (!inputs.length) return { text: 'usage: /file-link <path> … — a picture, video, audio, html or pdf file' }
    const results = await runLinker($, inputs).catch((err: unknown): Linked[] => [{ input: inputs.join(' '), reason: String(err) }])
    return { text: results.map((r) => (r.url ? `${r.input} → ${r.url}` : `${r.input}: no link — ${r.reason}`)).join('\n') }
  })

  // A main-thread reply block: rewrite its text before it is stored. A subagent's text reaches the owner only through
  // the main reply, which passes here on its own.
  on('session.append', { door: 'response' }, async ($, e, next) => {
    if (e.agentId) return next(e)
    const texts = textsOf(e.message.content)
    if (!texts.some((t) => HINT.test(t))) return next(e)
    const refs = refsOf(texts)
    if (!refs.length) return next(e)
    const links = urlMap(await runLinker($, refs))
    if (!links.size) return next(e)
    const content = e.message.content.map((b) =>
      b.type === 'text' && typeof b.text === 'string' ? { ...b, text: applyLinks(b.text, links) } : b,
    )
    return next({ ...e, message: { ...e.message, content } })
  }).catch(($, e, next) => (next.called ? next(e) : next(e)))

  // Brief mode's message to the owner is a tool argument, not a reply block: the same rewrite, before it is sent.
  on('tool.call', { tool: 'SendUserMessage' }, async ($, e, next) => {
    if (e.agentId || !HINT.test(e.message)) return next(e)
    const refs = refsOf([e.message])
    const links = refs.length ? urlMap(await runLinker($, refs)) : new Map<string, string>()
    return next(links.size ? { ...e, message: applyLinks(e.message, links) } : e)
  }).catch(($, e, next) => next(e))

  // A file sent this way never reaches a terminal over SSH. Let it go (a phone or the desktop app shows it) and hand the
  // model the links to put in its reply.
  on('tool.call', { tool: 'SendUserFile' }, async ($, e, next) => {
    const result = await next(e)
    if (typeof result.deny === 'string') return result
    const results = await runLinker($, e.files).catch(() => [] as Linked[])
    if (!results.length) return result
    const lines = results.map((r) => (r.url ? `- ${flat(r.input)}: ${r.url}` : `- ${flat(r.input)}: no link (${flat(r.reason ?? 'unknown')})`))
    const note =
      'file-links (a mod the owner installed): the owner may be reading this chat in a terminal on another machine, ' +
      'where a sent file does not appear. Links to these files that open on his machine:\n' +
      lines.join('\n') +
      '\nPut the links in your reply; do not tell him only that the file was sent.'
    return { ...result, context: [...(result.context ?? []), note] }
  })
}
