// Pure detectors of report-check: what in an agent's report breaks a rule code can check. Nothing here calls `$`.
//
// Precision before recall: a bounce costs the agent a turn. Text inside code blocks, inline code, quotes («», “”, "")
// and blockquotes is somebody else's words (a brief, a log line, a rule being discussed) and never triggers a rule.
// The patterns were tuned on 1749 real reports of named agents (hand-backs and turn-ending texts, 2026-11..12).

export type Rule = 'stub' | 'unchecked'
/** `wait`: the report waits for background work; `pointer`: a hand-back that only points at text it does not carry. */
export type Kind = 'wait' | 'pointer' | 'unchecked'
export type Finding = { rule: Rule; kind: Kind; lines: string[] }
/** How the report reached the check: the hand-back tool's message, or the text a turn ended with. */
export type Via = 'handback' | 'stop'

/** Each line of the report outside code fences and blockquotes: `raw` as written, `bare` with quoted spans blanked. */
export function proseLines(text: string): { raw: string; bare: string }[] {
  const out: { raw: string; bare: string }[] = []
  let fence = false
  for (const raw of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fence = !fence
      continue
    }
    if (fence || /^\s*>/.test(raw)) continue
    const bare = raw
      .replace(/`[^`]*`/g, '`…`')
      .replace(/«[^»]{0,400}»/g, '«…»')
      .replace(/“[^”]{0,400}”/g, '“…”')
      .replace(/"[^"]{0,400}"/g, '"…"')
    out.push({ raw, bare })
  }
  return out
}

const bareText = (text: string): string => proseLines(text).map(l => l.bare).join('\n').trim()

// --- stub -----------------------------------------------------------------------------------------------------------

/** A promise to report later or a wait for a notification: specific enough to hold anywhere near the end. */
const STRONG: readonly RegExp[] = [
  /(отчитаюсь|доложу|(сдам|пришлю|верну|допишу|отправлю)\s+(итоговый\s+)?отч[её]т|вернусь\s+с\s+отч[её]том)[^.\n]{0,60}?(когда|как\s+только|после|по\s+готовности|по\s+завершени)/i,
  /(потом|затем|после\s+этого|после\s+чего)\s+(сдам|верну|пришлю|отправлю)\s+(итоговый\s+)?отч[её]т/i,
  /(^|[^а-яё])жд(у|ём|ем)\s+(уведомлени|завершени|окончани|фонов|результат|пока\s+(он|она|они|прогон|тест)?\s*(закончит|завершит|отработает|допишет|догонит))/i,
  /\b(I'?ll|I\s+will|will)\s+(report|hand\s+(it\s+)?back|hand\s+in|send\s+(the|my)\s+report|follow\s+up|get\s+back|update\s+you)\b[^.\n]{0,60}?\b(when|once|after|as\s+soon\s+as)\b/i,
  /(^|[.!?:;—–-]\s*|\b(I'?m|I\s+am|am|now|still|currently)\s+)waiting\s+(for|on)\s+(the\s+|its\s+|their\s+|a\s+|my\s+)?(notification|completion|background|results?|it\s+to|them\s+to|[^.\n]{0,40}\s+to\s+(finish|complete))/i,
  /\bI'?ll\s+wait\s+(for|until)\b/i,
  /^\s*\**interim\b/i,
]

/** Still-running words: a stub only when they are the report, a short text with nothing else in it. */
const WEAK: readonly RegExp[] = [
  /\b(still\s+(running|going|in\s+progress)|not\s+(yet\s+)?(finished|done|complete))\b/i,
  /(ещё|еще|пока)\s+(идёт|идет|идут|бежит|работает|крутится|не\s+(отчитал|законч|заверш|готов))/i,
  /(^|[^а-яё])(?<!не\s)жд(у|ём)([^а-яё]|$)/i,
]

/** A short report is the whole message: a wait in it is the report. */
const SHORT = 600
/** In a long report only the last paragraph is its ending. */
const TAIL = 400

/** A hand-back that points at text above instead of carrying the result: that text never reaches the caller. */
const POINTER = /(отч[её]т|ответ|итог|report|answer|findings)[^.\n]{0,60}?(выше|above|в\s+тексте\s+ответа|в\s+ответе\s+выше|in\s+(the|my)\s+(final\s+)?(answer|message|reply|text))/i

const lastParagraph = (bare: string): string => (bare.split(/\n\s*\n/).filter(p => p.trim() !== '').at(-1) ?? '').slice(-TAIL)

export function findStub(text: string, via: Via): Finding | null {
  const bare = bareText(text)
  if (bare === '') return null
  const short = bare.length <= SHORT
  if (via === 'handback' && bare.length <= 300 && POINTER.test(bare)) return { rule: 'stub', kind: 'pointer', lines: [clip(bare)] }
  const scope = short ? bare : lastParagraph(bare)
  const hit = STRONG.find(r => r.test(scope)) ?? (short ? WEAK.find(r => r.test(bare)) : undefined)
  if (hit === undefined) return null
  const line = scope.split('\n').find(l => hit.test(l)) ?? scope
  return { rule: 'stub', kind: 'wait', lines: [clip(line)] }
}

// --- unchecked (readers) ----------------------------------------------------------------------------------------------

/**
 * The agent's own «I did not check»: first person or the impersonal «не проверено». The adjective forms («на iPhone не
 * проверен», «домены не проверены») describe the subject, not the agent's work, and another person's «не проверяла» is a
 * quote: neither counts. Readers say the same gap with other verbs — «тело коммита не читал», «файл не открывал», «скрипт
 * не запускал», «с HEAD не сверял»: after the text rule, 24 reader journal entries (03–08.12) left gaps that way and the
 * verb list missed them all.
 */
const UNCHECKED = /(^|[^а-яё])не\s+(проверял|проверил|проверено|открывал|открыл|смотрел|посмотрел|читал|прочитал|дочитал|запускал|запустил|сверял|сверил|мерил|замерял)(?![а-яё])|\bnot\s+checked\b|\b(did\s+not|didn['’]t)\s+(check|open|read|run|verify)\b|\bunverified\b/i

/** A closed door's error carried on the line: an error word, an exit code, an HTTP status. Lenient on purpose. */
const ERROR = /(error|ошибк|denied|refused|forbidden|ENOENT|EACCES|EPERM|not\s+found|no\s+such|timed?\s*out|таймаут|не\s+найден|отказ|отклон|exit\s*(code\s*)?[1-9]|код\s+выхода\s+[1-9]|(?<![\d.,])[45]\d\d(?![\d,]|\.\d)|fatal|failed|blocked|заблокир|unauthori[sz]ed|permission)/i

/** «Не проверял: —», «not checked: nothing»: an empty list of places. */
const NOTHING = /:\**\s*(—|–|-|нет|ничего|nothing|none|n\/a)\.?\s*$/i

/** A label line (`**Не проверял:**`, `## Not checked`, `Unverified:`) whose places follow as lines of their own. */
const isLabel = (bare: string): boolean =>
  UNCHECKED.test(bare) &&
  bare
    .replace(UNCHECKED, ' ')
    .replace(/(^|\s)(я|i|что|what|places?|места?)(?=\s|$)/gi, ' ')
    .replace(/[*_#\-\s:.—–]+/g, '') === '' &&
  /(:\**\s*$|^\s*#)/.test(bare)

const isItem = (bare: string): boolean => /^\s*([-*+]|\d+[.)])\s+/.test(bare)

export function findUnchecked(text: string): Finding | null {
  const lines = proseLines(text)
  const places: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const { raw, bare } = lines[i] ?? { raw: '', bare: '' }
    // a table row states the subject's status, not the agent's work
    if (!UNCHECKED.test(bare) || NOTHING.test(bare) || /^\s*\|/.test(bare)) continue
    if (isLabel(bare)) {
      // its places: the lines below up to a blank line or the next heading
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j] ?? { raw: '', bare: '' }
        if (next.bare.trim() === '' || /^\s*(#|\*\*[^*]+\*\*\s*$)/.test(next.bare)) break
        if (!ERROR.test(next.raw) && !NOTHING.test(next.bare)) places.push(clip(next.raw))
        i = j
      }
      continue
    }
    // a list item may carry its error on a wrapped line below
    const wrapped = lines[i + 1] !== undefined && !isItem(lines[i + 1]?.bare ?? '') && lines[i + 1]?.bare.trim() !== '' ? lines[i + 1]?.raw ?? '' : ''
    if (!ERROR.test(raw) && !ERROR.test(wrapped)) places.push(clip(raw))
  }
  return places.length === 0 ? null : { rule: 'unchecked', kind: 'unchecked', lines: places }
}

// --- both ---------------------------------------------------------------------------------------------------------------

const clip = (s: string): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length <= 200 ? t : `${t.slice(0, 199)}…`
}

/** The rules a report breaks, in a fixed order: stub first (a stub has nothing else to check). */
export function findings(text: string, o: { via: Via; rules: readonly Rule[]; isReader: boolean }): Finding[] {
  const out: Finding[] = []
  if (o.rules.includes('stub')) {
    const s = findStub(text, o.via)
    if (s !== null) return [s]
  }
  if (o.rules.includes('unchecked') && o.isReader) {
    const u = findUnchecked(text)
    if (u !== null) out.push(u)
  }
  return out
}

/** `*reader, duty-reader` → whether a name is one of them (`*` stands for any run of characters). */
export function matchesAny(name: string, patterns: string): boolean {
  return patterns
    .split(',')
    .map(p => p.trim())
    .filter(p => p !== '')
    .some(p => new RegExp(`^${p.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(name))
}

// --- what the agent is told ---------------------------------------------------------------------------------------------

const SOURCE = 'report-check (проверка отчётов агентов, её поставил владелец; это ответ Claude Code, не вывод инструмента)'
const MAX_PLACES = 5

export function reasonText(found: readonly Finding[], via: Via): string {
  const parts: string[] = []
  for (const f of found) {
    if (f.kind === 'pointer')
      parts.push('в нём нет итога, только ссылка на текст выше. Текст вне SubagentHandback до вызывающего не доходит: положи весь отчёт в message.')
    else if (f.kind === 'wait')
      parts.push(
        'в нём ожидание фоновой работы вместо итога, и вызывающий получил бы его как твой отчёт. Если твои фоновые прогоны ещё идут, дождись их в этом же ходе, опрашивая их вывод (until-цикл со sleep по файлу вывода); если уже кончились — прочти вывод. Потом верни итог.',
      )
    else {
      const shown = f.lines.slice(0, MAX_PLACES).map(l => `- ${l}`)
      const more = f.lines.length > MAX_PLACES ? [`- …и ещё ${f.lines.length - MAX_PLACES}`] : []
      parts.push(
        [
          'в нём места «не проверял» без дословной ошибки закрытой двери:',
          ...shown,
          ...more,
          'Проверь каждое сейчас, если на это хватит чтения файла, одного запроса или git show. Непроверенным оставь место только с дословной ошибкой, которая тебя остановила.',
        ].join('\n'),
      )
    }
  }
  const head = via === 'handback' ? 'отчёт не доставлен вызывающему (проверка возвращает отчёт один раз за вызов)' : 'отчёт возвращён тебе (проверка возвращает отчёт один раз за вызов)'
  const tail = via === 'handback' ? 'Потом сдай отчёт целиком через SubagentHandback.' : 'Потом верни отчёт целиком.'
  return `${SOURCE}: ${head}: ${parts.join('\n\n')}\n\n${tail}`
}

// --- what the caller is told ------------------------------------------------------------------------------------------

/**
 * The note a caller gets on top of a second report that still breaks a rule. No second bounce (it costs another full
 * turn, and the agent already ignored the reason once): the gap goes to the one who decides what to do with the report.
 */
export function noteText(still: readonly Finding[]): string {
  const parts: string[] = []
  for (const f of still) {
    if (f.kind === 'pointer') parts.push('отчёт после возврата всё ещё только ссылается на текст выше — итога в нём нет, считай его несданным.')
    else if (f.kind === 'wait') parts.push('отчёт после возврата всё ещё ждёт фоновую работу вместо итога — результата в нём нет, считай его несданным.')
    else {
      const shown = f.lines.slice(0, MAX_PLACES).map(l => `- ${l.replace(/^([-*+]|\d+[.)])\s+/, '')}`)
      const more = f.lines.length > MAX_PLACES ? [`- …и ещё ${f.lines.length - MAX_PLACES}`] : []
      parts.push(['после возврата в отчёте остались места без ошибки закрытой двери — считай их непроверенными:', ...shown, ...more].join('\n'))
    }
  }
  return `report-check (проверка отчётов, её поставил владелец; агента уже возвращали один раз): ${parts.join('\n')}`
}
