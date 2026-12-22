// Pure: does a Bash command launch `codex exec` without full access or on an outdated model, and the same command fixed.
// The owner runs Codex with `-s danger-full-access` always, on the newest model of its family in the Codex catalog
// (the family is the routing rule, the version is not ours to pin); a launch that breaks either is refused with the
// fixed command. Only a segment whose own command word is `codex` counts, also inside `bash -c '…'` and `"$(…)"`: a
// heredoc body, `echo … > f`, a grep for the string, or a script run by name (`bash .claude/bin/x.sh`) is not a launch,
// and neither is `codex exec --help`, which starts no run.

/** A command longer than this is judged on its head: a launch sits at the start or right after a heredoc. */
const MAX_SCAN = 64 * 1024
const FULL = 'danger-full-access'

/** Levels of `"$(…)"` and `bash -c '…'` read; a deeper one stays text. */
const MAX_DEPTH = 4

/**
 * A word with its unquoted value and its span in the original text. Character `k` of `value` was written at
 * `from[k]…to[k]` (two characters when escaped), so an edit inside `bash -c '…'` lands in the original text.
 * `subs`: the segments run by `$(…)` or backticks inside the word's double quotes, offsets in the same text.
 */
export type Word = { value: string; start: number; end: number; from: number[]; to: number[]; subs: Word[][] }

const WRAPPERS = new Set(['time', 'nice', 'command', 'exec', 'nohup', 'stdbuf'])
export const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
/** Codex flags that take a value as the next word: their value is never the subcommand. */
const VALUE_FLAGS = new Set([
  '-c', '--config', '-m', '--model', '-p', '--profile', '-C', '--cd', '-i', '--image', '-s', '--sandbox', '-a',
  '--ask-for-approval', '--enable', '--disable', '-o', '--output-last-message', '--output-schema', '--color',
  '--add-dir', '--local-provider',
])
const FULL_FLAGS = new Set(['--dangerously-bypass-approvals-and-sandbox', '--yolo'])
/** A run on a local provider takes no catalog model: its model is never checked. */
const LOCAL_FLAGS = new Set(['--oss', '--local-provider'])

/** The family a launch with no model gets: the one every Codex role runs (codex-roles' CODEX_FAMILY). */
export const DEFAULT_FAMILY = 'sol'
/** A catalog slug: `gpt-<n(.n)*>-<family>`; a preview (`gpt-7-sol-preview`) or `gpt-reserve` never matches. */
const SLUG = /^gpt-(\d+(?:\.\d+)*)-([a-z]+)$/

/** The visible slugs of Codex's `models_cache.json` (`models[]`, `visibility === "list"`); null when unreadable. */
export function parseCatalog(text: string): string[] | null {
  try {
    const { models } = JSON.parse(text.replace(/^\uFEFF/, '')) as { models?: unknown }
    if (!Array.isArray(models)) return null
    return models
      .filter((m): m is { slug: string } => m?.visibility === 'list' && typeof m?.slug === 'string')
      .map(m => m.slug)
  } catch {
    return null
  }
}

const parseSlug = (slug: string): { version: number[]; family: string } | null => {
  const m = SLUG.exec(slug)
  return m ? { version: m[1]!.split('.').map(Number), family: m[2]! } : null
}

/** Numeric, part by part: 6.10 > 6.2, 6.1 > 6. */
const newer = (a: number[], b: number[]): boolean => {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  return false
}

/** The newest catalog slug of a family; null when the family is absent. */
export function newestOf(catalog: readonly string[], family: string): string | null {
  let best: { slug: string; version: number[] } | null = null
  for (const slug of catalog) {
    const p = parseSlug(slug)
    if (p && p.family === family && (!best || newer(p.version, best.version))) best = { slug, version: p.version }
  }
  return best?.slug ?? null
}

/**
 * Splits a command into simple-command segments of words, quote-aware: `;`, `&`, `&&`, `|`, `||`, `(`, `)`, a
 * backtick and a newline end a segment; a heredoc's body is skipped; `# …` is a comment. Offsets index `text`.
 * A substitution inside double quotes stays in its word as written, its own segments in the word's `subs`.
 */
export function segments(text: string): Word[][] {
  return tokenize(text, 0, text.length, 0, false).segs
}

/** `segments` over `text[begin, stop)`; `nested` stops at the `)` that closes a `$(` opened before `begin`. */
function tokenize(text: string, begin: number, stop: number, depth: number, nested: boolean): { segs: Word[][]; end: number } {
  const out: Word[][] = []
  let seg: Word[] = []
  let value = ''
  let from: number[] = []
  let to: number[] = []
  let subs: Word[][] = []
  let parens = 0
  let start = -1
  let quote: '' | "'" | '"' = ''
  const pending: { delim: string; strip: boolean }[] = []

  const endWord = (at: number) => {
    if (start >= 0) seg.push({ value, start, end: at, from, to, subs })
    value = ''
    from = []
    to = []
    subs = []
    start = -1
  }
  const endSeg = (at: number) => {
    endWord(at)
    if (seg.length > 0) out.push(seg)
    seg = []
  }

  /** Adds `text[at]` to the word, written from `first` (its backslash, when escaped). */
  const add = (at: number, first = at) => {
    value += text[at]!
    from.push(first)
    to.push(at + 1)
  }

  let i = begin
  while (i < stop) {
    const c = text[i]!
    if (quote === "'") {
      if (c === "'") quote = ''
      else add(i)
      i += 1
      continue
    }
    if (quote === '"') {
      if (c === '"') quote = ''
      else if (c === '\\' && i + 1 < stop && '"\\$`'.includes(text[i + 1]!)) {
        add(i + 1, i)
        i += 1
      } else if (depth < MAX_DEPTH && ((c === '$' && text[i + 1] === '(') || c === '`')) {
        // Quotes start over inside a substitution: `"$(grep "a|codex exec" f)"` is one word that runs one grep.
        const close = c === '`' ? closingBacktick(text, i + 1, stop) : stop
        const sub = tokenize(text, c === '`' ? i + 1 : i + 2, close, depth + 1, c === '$')
        subs.push(...sub.segs)
        const last = Math.min(stop, (c === '`' ? close : sub.end) + 1)
        while (i < last) add(i++)
        continue
      } else add(i)
      i += 1
      continue
    }
    if (c === "'" || c === '"') {
      if (start < 0) start = i
      quote = c
      i += 1
      continue
    }
    if (c === '\\') {
      if (text[i + 1] === '\n') {
        i += 2
        continue
      }
      if (start < 0) start = i
      if (i + 1 < stop) add(i + 1, i)
      i += 2
      continue
    }
    if (c === '#' && start < 0) {
      while (i < stop && text[i] !== '\n') i += 1
      continue
    }
    if (c === '<' && text[i + 1] === '<' && text[i + 2] !== '<' && text[i - 1] !== '<') {
      endWord(i)
      let j = i + 2
      const strip = text[j] === '-'
      if (strip) j += 1
      while (text[j] === ' ' || text[j] === '\t') j += 1
      const m = /^(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(text.slice(j, j + 80))
      if (m) {
        pending.push({ delim: m[2]!, strip })
        i = j + m[0].length
        continue
      }
      i += 2
      continue
    }
    if (c === '\n') {
      endSeg(i)
      i += 1
      // Heredoc bodies opened on this line: data, skipped up to each terminator line.
      while (pending.length > 0) {
        const { delim } = pending.shift()!
        while (i < stop) {
          const at = text.indexOf('\n', i)
          const nl = at < 0 || at >= stop ? -1 : at
          const line = text.slice(i, nl < 0 ? stop : nl)
          i = nl < 0 ? stop : nl + 1
          if (line.trim() === delim) break
        }
      }
      continue
    }
    if (c === '$' && text[i + 1] === '(') {
      endSeg(i)
      parens += 1
      i += 2
      continue
    }
    if (c === '&' && (text[i - 1] === '>' || text[i - 1] === '<' || text[i + 1] === '>')) {
      if (start < 0) start = i
      add(i)
      i += 1
      continue
    }
    if (c === '(') parens += 1
    if (c === ')') {
      if (nested && parens === 0) break
      parens = Math.max(0, parens - 1)
    }
    if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')' || c === '`') {
      endSeg(i)
      i += 1
      continue
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      endWord(i)
      i += 1
      continue
    }
    if (start < 0) start = i
    add(i)
    i += 1
  }
  endSeg(i)
  return { segs: out, end: i }
}

/** The next unescaped backtick in `text[at, stop)`, `stop` when there is none. */
function closingBacktick(text: string, at: number, stop: number): number {
  let i = at
  while (i < stop && text[i] !== '`') i += text[i] === '\\' ? 2 : 1
  return Math.min(i, stop)
}

/** The command's own name: basename, lower-cased, Windows suffix off (`C:/bin/codex.cmd` → `codex`). */
export function commandName(token: string): string {
  const base = token.slice(Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\')) + 1).toLowerCase()
  return base.replace(/\.(exe|cmd|bat|ps1)$/, '')
}

/** Index of the segment's command word, past assignments, `env …`, `timeout N` and wrappers such as `nohup`. */
export function headIndex(words: Word[]): number {
  let i = 0
  while (i < words.length) {
    const t = words[i]!.value
    const name = commandName(t)
    if (ASSIGNMENT.test(t) || WRAPPERS.has(name)) i += 1
    else if (name === 'env') {
      i += 1
      while (i < words.length && (ASSIGNMENT.test(words[i]!.value) || words[i]!.value.startsWith('-'))) i += 1
    } else if (name === 'timeout') {
      i += 1
      while (i < words.length && words[i]!.value.startsWith('-')) i += 1
      i += 1
    } else break
  }
  return i
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh'])

/** The word a shell runs as a script (`bash -lc '…'`, `sh -eu -o pipefail -c "…"`); null for a script file or no shell. */
function shellScript(words: Word[]): Word | null {
  const h = headIndex(words)
  if (h >= words.length || !SHELLS.has(commandName(words[h]!.value))) return null
  let isScript = false
  for (let i = h + 1; i < words.length; i += 1) {
    const v = words[i]!.value
    if (v === '--') return isScript ? (words[i + 1] ?? null) : null
    if (!/^[-+]./.test(v)) return isScript ? words[i]! : null
    if (v.startsWith('--')) {
      if (v === '--rcfile' || v === '--init-file') i += 1
      continue
    }
    if (v.startsWith('-') && v.includes('c')) isScript = true
    // `-o pipefail`, also clustered: `-euo pipefail`
    if (/[oO]$/.test(v)) i += 1
  }
  return null
}

type Edit = { start: number; end: number; text: string }
/** Where each character of a nested script was written in the whole command. */
type Source = { from: number[]; to: number[] }
/** One simple command the shell runs: its words, the text they index, and that text's place in the whole command. */
type Run = { words: Word[]; text: string; source: Source | null }

/** Every simple command the text runs: its own segments, those in `"$(…)"` and those in a `bash -c '…'` script. */
function runs(text: string): Run[] {
  const out: Run[] = []
  // `bash -c "x=$(codex exec p)"` shows the same command twice: as the word's substitution and in the script.
  const seen = new Set<number>()
  const visit = (segs: Word[][], within: string, source: Source | null, depth: number) => {
    for (const words of segs) {
      const at = source ? source.from[words[0]!.start]! : words[0]!.start
      if (!seen.has(at)) {
        seen.add(at)
        out.push({ words, text: within, source })
      }
      for (const w of words) if (w.subs.length > 0) visit(w.subs, within, source, depth)
      const script = depth < MAX_DEPTH ? shellScript(words) : null
      if (!script || !script.value.includes('codex')) continue
      const inner = source
        ? { from: script.from.map(k => source.from[k]!), to: script.to.map(k => source.to[k - 1]!) }
        : { from: script.from, to: script.to }
      visit(segments(script.value), script.value, inner, depth + 1)
    }
  }
  visit(segments(text), text, null, 0)
  return out
}

/** An edit of a nested script as edits of the whole command: one per piece written without a quote in between. */
function toSource(edit: Edit, source: Source | null): Edit[] {
  if (!source) return [edit]
  const { from, to } = source
  if (edit.start === edit.end) {
    const at = to[edit.start - 1]!
    return [{ start: at, end: at, text: edit.text }]
  }
  const out: Edit[] = []
  let first = edit.start
  for (let k = edit.start + 1; k <= edit.end; k += 1) {
    if (k < edit.end && from[k] === to[k - 1]) continue
    out.push({ start: from[first]!, end: to[k - 1]!, text: first === edit.start ? edit.text : '' })
    first = k
  }
  return out
}

/** Flags that make Codex print and exit. */
const PRINT_FLAGS = new Set(['-h', '--help', '-V', '--version'])
/** A redirect whose target is the next word (`> file`). */
const REDIRECT = /^\d*(?:>>?|<|<<<|<>|&>>?)$/

/** `codex exec --help`, `codex exec resume -h`, `codex exec help`: text on the screen, no run. */
function onlyPrints(args: Word[], execAt: number): boolean {
  let positional = false
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value
    if (v === '--') return false
    if (PRINT_FLAGS.has(v)) return true
    if (VALUE_FLAGS.has(v) || REDIRECT.test(v)) i += 1
    else if (i > execAt && !v.startsWith('-') && !positional) {
      if (v === 'help') return true
      positional = true
    }
  }
  return false
}

/**
 * The segment's `codex exec`: its arguments and where `exec` sits in them; null when the segment starts no run
 * (another command, another subcommand, `--help`).
 */
function execOf(words: Word[]): { args: Word[]; execAt: number } | null {
  const h = headIndex(words)
  if (h >= words.length || commandName(words[h]!.value) !== 'codex') return null
  const args = words.slice(h + 1)
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value
    if (v.startsWith('-')) {
      if (VALUE_FLAGS.has(v)) i += 1
      continue
    }
    return (v === 'exec' || v === 'e') && !onlyPrints(args, i) ? { args, execAt: i } : null
  }
  return null
}

/** A model the launch names (`-m X`, `--model X`, `-m=X`, `--model=X`, `-mX`): the word that carries it and its prefix. */
type ModelArg = { slug: string; prefix: string; word: Word }

/**
 * A `codex exec` launch in one segment: what is wrong with its sandbox and model and the edits that fix both;
 * null if fine. With no catalog the model is not checked.
 */
function judgeSegment(
  text: string,
  words: Word[],
  catalog: readonly string[] | null,
): { problem: string | null; models: string[]; edits: Edit[] } | null {
  const found = execOf(words)
  if (!found) return null
  const { args, execAt } = found

  // The model: named by a flag (checked against the catalog), chosen elsewhere (profile, `-c model=`, a local
  // provider: left alone) or not at all (Codex would take config.toml's default, which the Codex app rewrites).
  const named: ModelArg[] = []
  let chosenElsewhere = false
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value
    if (v === '--') break
    if (v === '-m' || v === '--model') {
      if (args[i + 1]) named.push({ slug: args[i + 1]!.value, prefix: '', word: args[i + 1]! })
      i += 1
    } else if (v.startsWith('--model=')) named.push({ slug: v.slice('--model='.length), prefix: '--model=', word: args[i]! })
    else if (/^-m./.test(v)) {
      const prefix = v[2] === '=' ? '-m=' : '-m'
      named.push({ slug: v.slice(prefix.length), prefix, word: args[i]! })
    } else if (v === '-p' || v === '--profile' || v.startsWith('--profile=') || LOCAL_FLAGS.has(v)) {
      chosenElsewhere = true
      if (v === '-p' || v === '--profile' || v === '--local-provider') i += 1
    } else if (v === '-c' || v === '--config' || v.startsWith('--config=')) {
      const inline = v.startsWith('--config=')
      const kv = inline ? v.slice('--config='.length) : (args[i + 1]?.value ?? '')
      if (/^\s*model\s*=/.test(kv)) chosenElsewhere = true
      if (!inline) i += 1
    } else if (VALUE_FLAGS.has(v)) i += 1
  }
  const models: string[] = []
  const modelEdits: Edit[] = []
  let addModel: string | null = null
  if (catalog && !chosenElsewhere) {
    if (named.length === 0) {
      addModel = newestOf(catalog, DEFAULT_FAMILY)
      if (addModel) models.push(`модель не задана (Codex взял бы дефолт из config.toml) → \`-m ${addModel}\`, новейшая ${DEFAULT_FAMILY} в каталоге Codex`)
    }
    for (const m of named) {
      const p = parseSlug(m.slug)
      const best = p ? newestOf(catalog, p.family) : null
      const bp = best ? parseSlug(best) : null
      if (!p || !best || !bp || !newer(bp.version, p.version)) continue
      models.push(`\`${m.slug}\` устарела → \`${best}\`, новейшая ${p.family} в каталоге Codex`)
      modelEdits.push({ start: m.word.start, end: m.word.end, text: `${m.prefix}${best}` })
    }
  }

  const bad: { problem: string; from: number; to: number }[] = []
  let hasFull = false
  for (let i = 0; i < args.length; i += 1) {
    const w = args[i]!
    const v = w.value
    if (v === '--') break
    if (FULL_FLAGS.has(v)) hasFull = true
    else if (v === '--full-auto') bad.push({ problem: '`--full-auto` (это workspace-write)', from: i, to: i })
    else if (v === '-s' || v === '--sandbox' || v.startsWith('--sandbox=')) {
      const inline = v.startsWith('--sandbox=')
      const mode = inline ? v.slice('--sandbox='.length) : (args[i + 1]?.value ?? '')
      if (mode === FULL) hasFull = true
      else bad.push({ problem: `\`${v}${inline ? '' : ` ${mode}`}\``, from: i, to: inline ? i : i + 1 })
      if (!inline) i += 1
    } else if (v === '-c' || v === '--config' || v.startsWith('--config=')) {
      const inline = v.startsWith('--config=')
      const kv = inline ? v.slice('--config='.length) : (args[i + 1]?.value ?? '')
      const m = /^\s*sandbox_mode\s*=\s*(.*)$/.exec(kv)
      if (m) {
        const mode = m[1]!.trim().replace(/^(['"])(.*)\1$/, '$2')
        if (mode === FULL) hasFull = true
        else bad.push({ problem: `\`-c sandbox_mode=${mode}\``, from: i, to: inline ? i : i + 1 })
      }
      if (!inline) i += 1
    } else if (VALUE_FLAGS.has(v)) i += 1
  }
  const sandboxOk = bad.length === 0 && hasFull
  if (sandboxOk && models.length === 0) return null

  const edits: Edit[] = bad.map(b => {
    let from = args[b.from]!.start
    while (from > 0 && (text[from - 1] === ' ' || text[from - 1] === '\t')) from -= 1
    return { start: from, end: args[b.to]!.end, text: '' }
  })
  edits.push(...modelEdits)
  // One insertion right after `exec`, sandbox first: two at one offset would come out in either order.
  const insert = `${hasFull ? '' : ` -s ${FULL}`}${addModel ? ` -m ${addModel}` : ''}`
  if (insert) {
    const at = args[execAt]!.end
    edits.push({ start: at, end: at, text: insert })
  }
  const problem = sandboxOk ? null : bad.length > 0 ? bad.map(b => b.problem).join(', ') : 'без флага sandbox'
  return { problem, models, edits }
}

/** What is wrong with a command's `codex exec` launches and the whole command fixed. */
export type CodexFix = { problems: string[]; models: string[]; fixed: string }

/**
 * Every `codex exec` launch in the command, judged on sandbox and, with a catalog, on model: the sandbox problems,
 * the model changes and the whole command fixed. Null when nothing is wrong. A null catalog checks the sandbox only.
 */
export function codexFix(command: string, catalog: readonly string[] | null = null): CodexFix | null {
  if (!command.includes('codex')) return null
  const text = command.length > MAX_SCAN ? command.slice(0, MAX_SCAN) : command
  const problems: string[] = []
  const models: string[] = []
  const edits: Edit[] = []
  for (const run of runs(text)) {
    const r = judgeSegment(run.text, run.words, catalog)
    if (!r) continue
    if (r.problem) problems.push(r.problem)
    models.push(...r.models)
    edits.push(...r.edits.flatMap(e => toSource(e, run.source)))
  }
  if (problems.length === 0 && models.length === 0) return null
  let fixed = command
  for (const e of [...edits].sort((a, b) => b.start - a.start || b.end - a.end)) {
    fixed = fixed.slice(0, e.start) + e.text + fixed.slice(e.end)
  }
  return { problems, models, fixed }
}

/** Does the command start a `codex exec` run (a `grep 'codex exec'`, `codex exec --help` or `codex --version` does not). */
export function launchesCodexExec(command: string): boolean {
  if (!command.includes('codex')) return false
  const text = command.length > MAX_SCAN ? command.slice(0, MAX_SCAN) : command
  return runs(text).some(run => execOf(run.words) !== null)
}

/** A `role: <name>` line as the nightly reader takes it, at a line's start or right after an inline brief's quote. */
const ROLE_LINE = /(?:(?:^|\n)[ \t]*["']?|\s\$?["'])role:[ \t]*[a-z][a-z0-9_-]{0,79}[ \t]*(?:\r?\n|["']|$)/

/** An inline brief shorter than this is a probe (`codex exec "p"`), not work worth a role. */
const BRIEF_MIN = 20

/** Whether a brief's text names its role as the nightly reader reads it. */
export const hasRoleLine = (brief: string): boolean => /^[ \t]*role:[ \t]*[a-z][a-z0-9_-]{0,79}[ \t]*$/m.test(brief)

/**
 * Where a `codex exec` launch's brief is, as far as the command shows: `inline` (an argument, or a heredoc on the
 * launch's line) with whether it lacks a `role:` line, or `file` with the path as written (`< path`, `"$(cat path)"`).
 * Null for what cannot be judged: no launch, a variable or a pipe as the brief, `codex exec resume|review`, a probe
 * shorter than BRIEF_MIN, or a role line anywhere in the command.
 */
export type BriefSource = { kind: 'inline'; lacks: true } | { kind: 'file'; path: string; at: number } | null

const PATH_WORD = `("[^"]+"|'[^']+'|[^\\s;&|)<>]+)`
const unquote = (w: string): string => w.replace(/^(["'])(.*)\1$/s, '$2')

export function briefSource(command: string): BriefSource {
  if (!command.includes('codex')) return null
  const text = command.length > MAX_SCAN ? command.slice(0, MAX_SCAN) : command
  if (ROLE_LINE.test(text)) return null
  for (const words of segments(text)) {
    const found = execOf(words)
    if (!found) continue
    const { args, execAt } = found
    let prompt: string | null = null
    for (let i = execAt + 1; i < args.length; i += 1) {
      const v = args[i]!.value
      // a redirect ends the arguments: `< file`, `2>&1`, `> out`
      if (/^\d*[<>]/.test(v)) break
      if (v.startsWith('-') && v !== '-') {
        if (VALUE_FLAGS.has(v)) i += 1
        continue
      }
      prompt = v
      break
    }
    if (prompt === 'resume' || prompt === 'review') return null
    const head = words[0]!.start
    const eol = text.indexOf('\n', head)
    const line = text.slice(head, eol < 0 ? text.length : eol)
    if (prompt !== null && prompt !== '-') {
      const cat = new RegExp(`^\\$\\(cat\\s+${PATH_WORD}\\s*\\)$`).exec(prompt.trim())
      if (cat) return { kind: 'file', path: unquote(cat[1]!), at: head }
      if (!/[$`]/.test(prompt) && prompt.length >= BRIEF_MIN) return { kind: 'inline', lacks: true }
      return null
    }
    // the brief comes on stdin: a heredoc or a file on the launch's own line; a pipe into it is not seen
    if (/\|\s*$/.test(text.slice(text.lastIndexOf('\n', head) + 1, head))) return null
    if (/<<-?\s*['"]?[A-Za-z_]\w*/.test(line)) return { kind: 'inline', lacks: true }
    const redirect = new RegExp(`(?:^|\\s)<\\s*${PATH_WORD}`).exec(line)
    if (redirect) return { kind: 'file', path: unquote(redirect[1]!), at: head }
    return null
  }
  return null
}

/**
 * A brief path as written, made absolute: `~/`, `$VAR`/`${VAR}` from an assignment earlier in the command (`J=…`) or
 * the environment, a relative path against the last `cd <dir>` before the launch or else the session's folder. Null
 * when any part stays unknown (then nothing is judged), or for `/dev/null`.
 */
export function resolveBriefPath(raw: string, command: string, at: number, env: ReadonlyMap<string, string>, home: string, cwd: string): string | null {
  const before = command.slice(0, at)
  // a file the same command writes before the launch holds what the hook cannot read yet
  if (before.includes(raw)) return null
  const assigned = new Map<string, string>()
  for (const m of before.matchAll(/(?:^|[\s;&(])([A-Za-z_]\w*)=("[^"]*"|'[^']*'|[^\s;&|)]+)/g)) assigned.set(m[1]!, unquote(m[2]!))
  let unknown = false
  const expand = (p: string, depth = 0): string =>
    p.replace(/^~(?=\/|$)/, home).replace(/\$\{?([A-Za-z_]\w*)\}?/g, (_m, name: string) => {
      const v = assigned.get(name) ?? env.get(name)
      if (v === undefined || depth > 3 || /[`(]/.test(v)) {
        unknown = true
        return ''
      }
      return expand(v, depth + 1)
    })
  let path = expand(raw)
  if (unknown || path === '' || path === '/dev/null') return null
  if (!path.startsWith('/')) {
    const cds = [...before.matchAll(new RegExp(`(?:^|[\\s;&(])cd\\s+${PATH_WORD}`, 'g'))]
    const dir = cds.length === 0 ? cwd : expand(unquote(cds.at(-1)![1]!))
    if (unknown || !dir.startsWith('/')) return null
    path = `${dir.replace(/\/+$/, '')}/${path}`
  }
  return path
}

/** The one-time note after a launch whose brief has no `role:` line. */
export const ROLE_NOTE = [
  'agent-routes (a mod the owner installed): в брифе этого `codex exec` нет строки `role: <роль>`, и ночной ридер запишет',
  'прогон в codex-unknown. Следующий бриф начинай с неё: роль из `.codex/agents/` или агент проекта под эту работу',
  '(`pricehub-coder`, `karts-coder`), реализация спеки без своей роли — `sol-coder`. Напоминание одно на сессию.',
].join(' ')

/** Project launchers, including when called via a shell or Node. A mention in grep/echo is data. */
export function launchesCodexWork(command: string): boolean {
  if (!/codex|sol-|\bcx\b/i.test(command)) return false
  return segments(command).some(words => {
    const i = headIndex(words)
    let name = commandName(words[i]?.value ?? '')
    if (['bash', 'sh', 'node', 'pwsh', 'powershell'].includes(name)) {
      const arg = words[i + 1]?.value ?? ''
      if (['-c', '-lc', '-Command'].includes(arg)) return launchesCodexExec(words[i+2]?.value ?? '') || launchesCodexWork(words[i+2]?.value ?? '')
      name = commandName(arg)
    }
    return /^(codex-run|codex-delegate|cx|sol-(coder|physicist|run)\.sh)$/.test(name) ||
      (name === 'codex.js' && words.slice(i + 1).some(w => w.value === 'exec' || w.value === 'e'))
  })
}

/** The deny for a raw launch in a project that starts Codex through its own launcher. */
export function launcherReason(launcher: string): string {
  return [
    'agent-routes (a mod the owner installed): в этом проекте Codex запускается не голым `codex exec`, а запускателем проекта —',
    'в нём проверки и журнал, которых у прямого запуска нет (`codexLauncher` в .claude/agent-routes.json). Запусти так:',
    '```bash',
    launcher,
    '```',
  ].join('\n')
}

/** The deny the model reads: the rules broken, what was wrong, the command to run instead (bounded). */
export function codexReason(fix: CodexFix): string {
  const { problems, models, fixed } = fix
  const shown = fixed.length <= 4000 ? fixed : `${fixed.slice(0, 4000)}\n… (дальше без изменений)`
  const rules = [
    ...(problems.length > 0 ? [`с полным доступом \`-s ${FULL}\``] : []),
    ...(models.length > 0 ? ['на новейшей модели своего семейства из каталога Codex (Astra остаётся Astra, Sol — Sol)'] : []),
  ]
  return [
    `agent-routes (a mod the owner installed): Codex у владельца — всегда ${rules.join(' и ')}; тут ${[...problems, ...models].join('; ')}. Запусти так:`,
    '```bash',
    shown,
    '```',
  ].join('\n')
}
