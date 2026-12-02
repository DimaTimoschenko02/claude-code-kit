import type { EngineInterface, PromptOrigin, Register } from 'claude-code'

import { bridgeUrl, complaint, reminder } from './match'
import type { SessionRef } from './match'

// Origins that carry the owner's own words: typed or dictated here, from his phone, an SDK host he runs, a channel,
// or a mod that submits his dictation as his. Notifications, peers and other mods' messages are not his complaints.
const OWNERS = new Set<PromptOrigin['kind']>(['composer', 'bridge', 'sdk', 'channel', 'slack-ping'])
const isOwners = (o: PromptOrigin) => OWNERS.has(o.kind) || (o.kind === 'plugin' && o.asUser === true)

// The session registry holds one small file per running process; a complaint is rare, so it is read only then.
const REGISTRY_FILES = 40

const toSlash = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')

/** This session's id and its claude.ai link: the engine's env first, then its session registry. */
async function sessionRef($: EngineInterface): Promise<SessionRef | null> {
  const [id, bridge, home, profile, configDir] = await Promise.all([
    $.session.id().catch(() => ''),
    $.env.get('CLAUDE_CODE_BRIDGE_SESSION_ID').catch(() => undefined),
    $.env.get('HOME').catch(() => undefined),
    $.env.get('USERPROFILE').catch(() => undefined),
    $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined),
  ])
  if (id === '') return null
  const url = bridgeUrl(bridge)
  if (url !== null) return { id, url }
  const base = configDir || (home || profile ? `${toSlash(home || profile || '')}/.claude` : '')
  if (base === '') return { id, url: null }
  return { id, url: await registryUrl($, `${toSlash(base)}/sessions`, id).catch(() => null) }
}

/** The claude.ai link the session registry records for session `id`, newest files first; null when none does. */
async function registryUrl($: EngineInterface, dir: string, id: string): Promise<string | null> {
  const entries = await $.fs.list(dir)
  const files = entries
    .filter(f => f.kind === 'file' && f.name.endsWith('.json'))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, REGISTRY_FILES)
  for (const f of files) {
    const text = await $.fs.read(`${dir}/${f.name}`).catch(() => '')
    if (!text.includes(id)) continue
    try {
      const rec = JSON.parse(text) as { sessionId?: unknown; bridgeSessionId?: unknown }
      if (rec.sessionId === id) return bridgeUrl(rec.bridgeSessionId)
    } catch {
      continue
    }
  }
  return null
}

async function homeDir($: EngineInterface): Promise<string> {
  const [home, profile] = await Promise.all([
    $.env.get('HOME').catch(() => undefined),
    $.env.get('USERPROFILE').catch(() => undefined),
  ])
  return toSlash(home || profile || '~')
}

export const register: Register = (on, options) => {
  const file = typeof options.claimsFile === 'string' ? options.claimsFile.trim() : ''
  const section =
    typeof options.formatSection === 'string' && options.formatSection.trim() !== ''
      ? options.formatSection.trim()
      : 'Формат записи'

  on('prompt.submit', async ($, e, next) => {
    if (file === '' || e.command !== undefined || e.isMeta === true || !isOwners(e.origin)) return next(e)
    const verdict = complaint(e.text)
    if (!verdict.isHit) return next(e)

    const [session, home] = await Promise.all([sessionRef($).catch(() => null), homeDir($)])
    const path = file.startsWith('~/') ? `${home}/${file.slice(2)}` : file
    $.ui.log(`claims-reminder: «${verdict.word.slice(0, 40)}» read as a complaint; reminder attached`, { to: 'debug' })
    return next({ ...e, context: [...(e.context ?? []), reminder(path, section, session)] })
  })
}
