// Finds the file references in a reply's markdown that only open on this machine, and puts links in their place.
// Pure: no `$`, so the tests drive it directly and the hook stays a thin shell around it.

const VISIBLE = 'png|jpe?g|gif|webp|avif|bmp|ico|svg|html?|pdf|mp4|webm|mov|m4v|mp3|wav|ogg|oga|m4a|flac'

/** Cheap first look: a text with no such extension is passed on untouched. */
export const HINT = new RegExp(`\\.(?:${VISIBLE})(?![\\p{L}\\p{N}_])`, 'iu')
const ENDS = new RegExp(`\\.(?:${VISIBLE})$`, 'i')

// One pass over a prose line: a markdown link, an autolink, a code span, or a bare run of non-space.
const PIECE = /\[([^\]\n]*)\]\(([^)\s]+)\)|<([^>\s]+)>|(`+)([^`\n]+?)\4|[^\s`<>()[\]"'«»|]+/gu
const FENCE = /^ {0,3}(`{3,}|~{3,})/
const TRAIL = /[.,;:!?…»"')\]*]+$/u
const LEAD = /^\*+/

type Piece = { start: number; end: number; path: string; build: (url: string) => string }

/** A spelling that names a local file: not a web address, ends in a type a browser shows. */
export function isLocalRef(s: string): boolean {
  if (!ENDS.test(s)) return false
  if (/(?:^|\/)\.[A-Za-z0-9]+$/.test(s)) return false // `.pdf` alone is a type, not a file
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return /^file:\/\//i.test(s)
  return !s.startsWith('//')
}

function piecesOfLine(line: string, offset: number, out: Piece[]): void {
  for (const m of line.matchAll(PIECE)) {
    const at = offset + (m.index ?? 0)
    const whole = m[0]
    if (m[2] !== undefined) {
      // [label](target): a local target gets the link, the label stays as written.
      const target = m[2]
      const label = m[1] ?? ''
      if (isLocalRef(target)) out.push({ start: at, end: at + whole.length, path: target, build: (url) => `[${label}](${url})` })
    } else if (m[3] !== undefined) {
      const target = m[3]
      if (isLocalRef(target)) out.push({ start: at, end: at + whole.length, path: target, build: (url) => `[${tail(target)}](${url})` })
    } else if (m[5] !== undefined) {
      // A code span holding just a path: the span becomes the link's label, still drawn as code.
      const inner = m[5].trim()
      if (isLocalRef(inner) && !/\s{2,}|\s-/.test(inner)) {
        out.push({ start: at, end: at + whole.length, path: inner, build: (url) => `[${whole}](${url})` })
      }
    } else {
      const lead = LEAD.exec(whole)?.[0].length ?? 0
      const bare = whole.slice(lead).replace(TRAIL, '')
      if (bare && isLocalRef(bare)) {
        const from = at + lead
        out.push({ start: from, end: from + bare.length, path: bare, build: (url) => `[${bare}](${url})` })
      }
    }
  }
}

const tail = (p: string) => p.replace(/\/+$/, '').split('/').pop() || p

/** Every local file reference outside code fences, in order. */
export function findRefs(text: string): Piece[] {
  const out: Piece[] = []
  let fence: string | null = null
  let offset = 0
  for (const line of text.split('\n')) {
    const f = FENCE.exec(line)
    if (fence !== null) {
      if (f && f[1] && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null
    } else if (f && f[1]) {
      fence = f[1]
    } else if (HINT.test(line)) {
      piecesOfLine(line, offset, out)
    }
    offset += line.length + 1
  }
  return out
}

/** The distinct spellings a text needs links for. */
export function refsOf(texts: readonly string[]): string[] {
  const seen = new Set<string>()
  for (const t of texts) if (HINT.test(t)) for (const p of findRefs(t)) seen.add(p.path)
  return [...seen]
}

/** The text with each reference that got a link replaced by it; the rest as written. */
export function applyLinks(text: string, links: ReadonlyMap<string, string>): string {
  if (!links.size || !HINT.test(text)) return text
  let out = ''
  let last = 0
  for (const p of findRefs(text)) {
    const url = links.get(p.path)
    if (!url) continue
    out += text.slice(last, p.start) + p.build(url)
    last = p.end
  }
  return last === 0 ? text : out + text.slice(last)
}
