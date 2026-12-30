// Pure detectors of report-check: what in an agent's report breaks a rule code can check. Nothing here calls `$`.
//
// Precision before recall: a bounce costs the agent a turn. Text inside code blocks, inline code, quotes («», “”, "")
// and blockquotes is somebody else's words (a brief, a log line, a rule being discussed) and never triggers a rule.
// The patterns were tuned on 1749 real reports of named agents (hand-backs and turn-ending texts, 2026-11..12).

export type Rule = 'stub' | 'unchecked' | 'slot'
/** `wait`: the report waits for background work; `pointer`: a hand-back that only points at text it does not carry. */
export type Kind = 'wait' | 'pointer' | 'unchecked' | 'slot'
/** `hint` (slot): what goes under the missing heading, for the agent alone. */
export type Finding = { rule: Rule; kind: Kind; lines: string[]; hint?: string }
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

/**
 * A closed door's error: a verbatim error, an exit code, an HTTP status said to be one. A word that is the subject of the
 * line («причина отказов», `state=blocked`, a unit «в failed», `onRefetchError`, «во всех 443 ходах») is no closed door.
 */
const ERROR = new RegExp(
  [
    /(?<![\w./|=-])errors?(?![\w./|-])/,
    /ошибк(а|у|ой|и)(\s*:|\s*(→|[—–-])?\s*\(?[`«"\d])/,
    /denied|refused|forbidden|ENOENT|EACCES|EPERM|unauthori[sz]ed|not\s+found|no\s+such/,
    /timed?[\s-]*out(?![\w`])|таймаут/,
    /(?<![а-яё])отказ(ал[аои]?|ано)?(?![а-яё])|отклон|заблокир/,
    /exit\s*(code\s*)?[1-9]|код\s+выхода\s+[1-9]/,
    /(HTTP|статус|status|код|вернул[аои]?|ответил[аои]?|→|(?<!(id|qty|quantity|count|limit|port)\s{0,2})=)\s*`?[45]\d\d(?![\d,]|\s+(строк|запис|книг|товар|позици|файл|карточ|сообщени|коммит|символ|знак|хит|совпадени|заказ|раз))/,
    /(?<![\d.,:#-])[45]\d\d\s+(Unauthorized|Forbidden|Not\s+Found|Bad|Internal|Service|Gateway|Too\s+Many)/,
    /fatal(:|\s+error)|(?<![\w=|-])blocked(:|\s+(by|on))|(?<![\w=|-])failed(:|\s+(to|with)(?!\w))|(connection|authentication|login|request|fetch|verification)\s+failed/,
  ]
    .map(r => r.source)
    .join('|'),
  'i',
)

const anyOf = (parts: readonly RegExp[]): RegExp => new RegExp(parts.map(r => r.source).join('|'), 'i')

/** The step would change something, or a rule or the assignment forbids it: a closed door that prints no error. */
const FORBIDDEN = anyOf([
  /(?<![а-яё])(меняет|изменит|изменил[аои]?\s+бы|перезапишет)(?!\s+ли)\s+([^\s.;]+\s+){0,2}(состояни|рабоч|данны|файл|окружени)/,
  /(?<![а-яё])(шл[её]т|отправит|отправляет)(?!\s+ли)\s+([^\s.;]+\s+)?(сообщени|письм)/,
  /(?<![а-яё])побоч(к[аи]|н\S+\s+эффект)/,
  /(?<![а-яё])запрещ[её]н[аоы]?(?![а-яё]|\s+ли)/,
  /(правил[оа]|бриф|устав|задани[ея]|задача|инструкция)\s+([^\s.;]+\s+)?запре(ща[ею]т|тил[аои]?)(?![а-яё])/,
  /по\s+([а-яё]+\s+)?запрету\s+(задани|бриф|задач|правил|вызов|владельц)/,
  /(?<![а-яё])(закрыт|исключ[её]н)[аоы]?\s+(правилами|условиями|условием|заданием|брифом)/,
  /по\s+правилам\s+(сессии\s+)?не\s+[а-яё]+ть(?![а-яё])/,
  /[(—–:,]\s*(это\s+)?правил[оа]\s+(этой\s+)?сессии/,
])

/** «Команду не запускал, файл не создавал»: a reader says it did not act on a command it met in a log or a page. */
const NOT_ACTED = /команд[уы]\s+(я\s+)?не\s+запускал[^.;]{0,120}(?<![а-яё])не\s+(создавал|менял|удалял|отправлял)(?![а-яё])/i

/** «Для числа X не требуется»: the asked figure stands without the place. «Для ответа не нужен» closes any gap: no reason. */
const NOT_NEEDED_FOR = /(?<![а-яё])для\s+(этого\s+)?(числа|суммы|пункта)(?![а-яё])[^.;,()]{0,40}\sне\s+(требуется|нуж[а-яё]+)/

/**
 * The assignment left it out, in the assignment's words. «По условию» alone may be a filter's condition and «по
 * инструкции» a manual, so they count next to the verb, as an aside of their own, or as the assignment's.
 */
const SCOPE = new RegExp(
  [
    /(?<!не\s)по\s+(условию|заданию|брифу|инструкции)\s+(задачи|задания|вопроса|брифа|вызова|не\s+нуж)/,
    /(не\s+[а-яё]+(л|лись|лось)\s+|[—–(,:]\s*)по\s+(условию|заданию|брифу|инструкции)(?=\s*([.;,)]|$))/,
    /как\s+(ты\s+)?просили?(?![а-яё])/,
    /(?<![а-яё])не\s+(просили?|спрашивали?)(?![а-яё]|\s+[а-яё]+ть(?![а-яё]))/,
    /вне\s+(задания|задачи|брифа|вопроса|([^\s.;]+\s+)?источников\s+вопроса)(?![а-яё])/,
    // «вне охвата крона» names a thing's own reach, not the assignment's
    /(?<![а-яё])вне\s+охвата(?=\s*([.:;,)*]|$)|\s+(задани|задач|вопрос|бриф))/,
    /не\s+входил[оаи]?\s+в\s+(задани|бриф|вопрос|\d+\s+вопрос)|в\s+(задание|бриф|вопрос|этот\s+(вопрос|разбор))\s+не\s+входил/,
    /к\s+(вопросу|заданию|задаче|брифу)\s+не\s+относ/,
    /в\s+вопрос(е|ах)\s+(этого|об\s+этом)\s+не(т|\s+было)(?![а-яё])/,
    /по\s+(заданию|брифу)\s+((я|это|его|её|их)\s+)?не\s+(смотрел|открывал|читал|запускал)(?![а-яё])/,
    /не\s+[а-яё]+л\s+по\s+(заданию|брифу)\s*:/,
    /по\s+(заданию|брифу|вопросу)\s*[—–-]?\s*только(?![а-яё])/,
    /по\s+(вашему|твоему)\s+(указанию|заданию|запрету|условию)/,
    // the assignment's own words about how far to go
    /(?<![а-яё])(задание|задача|бриф|вопрос)\s+(велел[оа]?|просил[оа]?|разреша(л[оа]?|ет)|называл[оа]?)\s+([^\s.;]+\s+){0,3}?(только|лишь|без\s+(замер|запуск|прогон|данны|баз|прод|сет)|не\s+(трогать|открывать|смотреть|читать|запускать|ходить|проверять|мерить))/,
    /(?<![а-яё])(вопрос|задание|задача|бриф)\s+(этого\s+)?не\s+треб(овал[оа]?|ует)\s+(данны|замер|прод|баз|запуск|прогон|код|этого)/,
    /(?<![а-яё])вопросы?\s+([^\s.;,]+\s+)?не\s+про\s/,
    /([(—–:,]|потому\s+что)\s*(вопрос|задача|задание)\s+(только\s+)?(про|о)\s+(код|прод|данны|решени)(?![^.;,()—–]*\sне\s+(провер|смотр|откр|чита|запуск|свер))/,
    NOT_NEEDED_FOR,
  ]
    .map(r => r.source)
    .join('|'),
  'i',
)

/** «Файл с секретами»: a reader opens none. */
const SECRET = /(?<![а-яё])файл\s+(с\s+секретами|секретный)(?![а-яё])|секретный\s+файл|\(\s*секрет(ы|ный)?\s*[,)]/i
/** «Строка с хешем есть в логе, значение не читал»: how the reader handled a secret, not a place it skipped. */
const ABOUT_SECRET = /секрет|парол|токен|хеш/i
const SECRET_VALUE = /(значени[ея]\s+((секрет|парол|токен|хеш)[а-яё]*\s+)?(я\s+)?)не\s+(читал|открывал|смотрел)(?![а-яё])/gi

/** «Это его оговорка, я её не проверял», «в карточке сказано, что … не проверено»: somebody else's gap, told as theirs. */
const REPORTED = anyOf([
  /(?<![а-яё])(его|её|их|агента|автора|ревьюера|сессии)\s+оговорк[аи]\s*([.;)]|$|,?\s*((и|но)\s+)?((я|сам)\s+)?(её|их|это)\s+не\s)/,
  /(отч[её]т|карточк|агент|ревьюер|сесси|кейс)[а-яё]*\s+([^\s.;]+\s+)?(пишет|сказано|говорит|сообщает|сообщил[а]?|написал[а]?|отметил[а]?)\s*(:|,?\s*что)\s+([^\s.;,]+\s+){0,5}не\s+проверено/,
])

/** «Ничего из заданного не осталось не проверено»: no gap, unless it goes on with «кроме …». */
const NOTHING_LEFT = /(?<![а-яё])(ничего|ни\s+одн[а-яё]+)\s[^.;,]*не\s+остал[а-яё]+\s[^.;,]*не\s+проверено(?![^.;]*(?<![а-яё])кроме)/i

/** «Ничего не запускал»: names no place, says how the reader worked. */
const RAN_NOTHING = /(?<![а-яё])ничего\s+(я\s+)?не\s+запускал(?=\s*([.,:;)]|$|[—–]|и\s+не\s+[а-яё]+л\s*([.,;)]|$)))/gi

/** «Тесты не запускал»: a reader runs no tests or builds, so the words say how it read, not what it skipped. */
const RUNS = '(тест(ы|ов)?|сборк[иу])(?![а-яё])'
const NOT_A_RUNNER = new RegExp(`(?<!\\sи\\s)(?<![а-яё])(${RUNS}\\s+и\\s+)?${RUNS}\\s+(я\\s+)?не\\s+запускал(?![а-яё])|не\\s+запускал\\s+(${RUNS}\\s+и\\s+)?${RUNS}(?=\\s*([.;:)]|$|[—–]|,\\s*(только|я|но)\\s))`, 'gi')

/** «Не проверял, что скрипт меняет файлы»: the clause names the gap, it gives no reason. */
const OBJECT = /(не\s+провер[а-яё]+|не\s+(?:смотрел|сверял|мерил)),?\s+(?:что|как(?!\s+(?:ты\s+)?просил)|как(?:ой|ая|ие|ое|ую)|кто|где|когда|почему|зачем|чем|сколько|[^\s,]+\s+ли)(?![а-яё])[^—–:(;,]*/gi

/** A clause that only gives the reason of the one before: «Не читал. Причина: …», «не читал; для числа X не требуется». */
const GOES_ON = new RegExp(`^[\\s*_]*(причина\\s*:|закрыто\\s+правил|${NOT_NEEDED_FOR.source})`, 'i')

/** The clauses of a line: sentences and what «;» parts, but not inside brackets; a reason joins the clause it explains. */
function clauses(s: string): string[] {
  const out: string[] = []
  for (const c of s.split(/(?<=[.!?])\s+(?=[^а-яёa-z]|$)|;\s+(?![^()]*\))/)) {
    const last = out.at(-1)
    if (last !== undefined && GOES_ON.test(c)) out[out.length - 1] = `${last} ${c}`
    else out.push(c)
  }
  return out
}

/** A reason in the clause's own words: the scope anywhere; a ban or a side effect after the verb it explains. */
function isReasoned(clause: string): boolean {
  const s = clause.replace(OBJECT, '$1 ')
  const at = Math.max(0, /поэтому/i.test(s) ? 0 : s.search(UNCHECKED))
  return SCOPE.test(s) || NOT_ACTED.test(s) || SECRET.test(s) || REPORTED.test(s) || NOTHING_LEFT.test(s) || FORBIDDEN.test(s.slice(at))
}

/** «Вне охвата: A не запускал; B не открыл»: the reason stands before the colon and covers every place of the sentence. */
const isScopeHead = (clause: string): boolean => {
  const head = /^[^:]{0,60}:/.exec(clause)?.[0]
  return head !== undefined && SCOPE.test(head)
}

/** «Не проверял: A — вне задания; B»: B is a place too unless it says something of its own. */
const LIST = /(?<![а-яё])не\s+(провер[а-яё]+|открывал|открыл|смотрел|читал|запускал|сверял|мерил)(?![а-яё])[^—–:;.]{0,30}:\s/i
const SAYS_SOMETHING = /\s[—–-]\s|[(:]|(?<![а-яё])(есть|нет|только)(?![а-яё])/i

/** The clause that still holds a gap once «тесты не запускал» is taken out and every explained one let through. */
function gapOf(bare: string): string | null {
  let inList = false
  let isCovered = false
  for (const raw of clauses(bare.replace(NOT_A_RUNNER, ' ').replace(RAN_NOTHING, ' '))) {
    const c = ABOUT_SECRET.test(raw) ? raw.replace(SECRET_VALUE, '$1') : raw
    const says = UNCHECKED.test(c)
    isCovered = isCovered || isScopeHead(c)
    if (!isCovered && (says || (inList && !SAYS_SOMETHING.test(c) && /[\wа-яё`]/i.test(c))) && !isReasoned(c)) return c
    const isEnd = /[.!?]\s*$/.test(c)
    isCovered = isCovered && !isEnd
    inList = !isEnd && (LIST.test(c) || (inList && !says))
  }
  return null
}

/** «Дверь закрыта (ниже)»: the error stands further down the report. */
const BELOW = /(двер[ьи]|ошибк[аи])[^.;]*(?<![а-яё])ниже(?![а-яё])/i

/** «Не проверял: —», «not checked: nothing»: an empty list of places. */
const NOTHING = /:\**\s*(—|–|-|нет|ничего|nothing|none|n\/a)\.?\s*$/i

/** «Не найдено / не проверено:» heads searches that came up empty as well as gaps. */
const NOT_FOUND = /не\s+найдено/gi

/** A label line (`**Не проверял:**`, `## Not checked`, `Не найдено / не проверено:`) whose places follow as lines of their own. */
const isLabel = (bare: string): boolean =>
  UNCHECKED.test(bare) &&
  bare
    .replace(NOT_FOUND, ' ')
    .replace(UNCHECKED, ' ')
    .replace(/(^|\s)(я|i|что|what|places?|места?)(?=\s|$)/gi, ' ')
    .replace(/[*_#/\-\s:.—–]+/g, '') === '' &&
  /(:\**\s*$|^\s*#)/.test(bare)

const isItem = (bare: string): boolean => /^\s*([-*+]|\d+[.)])\s+/.test(bare)

/** An empty search under a mixed label: the reader looked. */
const LOOKED = /не\s+наш[её]л|не\s+найден|(?<!не\s)(?<![а-яё])искал(?![а-яё])/i

/** A place listed under a label: the whole line is one gap unless it says why, or what the search was. */
const isClosedPlace = (l: { raw: string; bare: string }, mixed: boolean): boolean =>
  ERROR.test(l.raw) || NOTHING.test(l.bare) || (UNCHECKED.test(l.bare) ? gapOf(l.bare) === null : isReasoned(l.bare) || (mixed && LOOKED.test(l.bare)))

/** A gap's line as quoted to the agent, the caller and the log: whole when short, else the part around the gap. */
function place(l: { raw: string; bare: string }): string {
  const flat = l.raw.replace(/\s+/g, ' ').trim()
  const gap = gapOf(l.bare) ?? ''
  const m = UNCHECKED.exec(gap)
  const words = m === null ? '' : gap.slice(Math.max(0, m.index - 12), m.index + m[0].length).replace(/\s+/g, ' ')
  const at = words !== '' && flat.includes(words) ? flat.indexOf(words) : flat.search(UNCHECKED)
  return flat.length <= 200 || at <= 120 ? clip(flat) : clip(`…${flat.slice(at - 100)}`)
}

export function findUnchecked(text: string): Finding | null {
  const lines = proseLines(text)
  const places: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const { raw, bare } = lines[i] ?? { raw: '', bare: '' }
    // a table row states the subject's status, not the agent's work
    if (!UNCHECKED.test(bare) || NOTHING.test(bare) || /^\s*\|/.test(bare)) continue
    if (isLabel(bare)) {
      // its places: the lines below up to a blank line or the next heading
      const mixed = bare.search(NOT_FOUND) !== -1
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j] ?? { raw: '', bare: '' }
        if (next.bare.trim() === '' || /^\s*(#|\*\*[^*]+\*\*\s*$)/.test(next.bare)) break
        if (!isClosedPlace(next, mixed)) places.push(place(next))
        i = j
      }
      continue
    }
    if (ERROR.test(raw) || gapOf(bare) === null) continue
    // a list item may carry its error on a wrapped line below: indented, or going on with an unfinished sentence
    const next = lines[i + 1]
    const isWrapped = next !== undefined && next.bare.trim() !== '' && !isItem(next.bare) && (/^\s/.test(next.raw) || !/[.!?]\W*$/.test(bare))
    if (isWrapped && ERROR.test(next.raw)) continue
    if (BELOW.test(bare) && lines.slice(i + 1).some(l => ERROR.test(l.raw))) continue
    places.push(place({ raw, bare }))
  }
  return places.length === 0 ? null : { rule: 'unchecked', kind: 'unchecked', lines: places }
}

// --- slot (a named agent's required section) ---------------------------------------------------------------------------

/** A section the reports of `agent` must carry: under any of `headings`; `hint` says what goes there. */
export type Slot = { agent: string; headings: string[]; hint: string }

/** `agent: heading | heading = what goes under it`, one per line; a line without a heading is skipped. */
export function parseSlots(text: string): Slot[] {
  return text.split('\n').flatMap((line): Slot[] => {
    const m = /^\s*([^\s:]+)\s*:\s*([^=]+?)\s*(?:=\s*(.*?)\s*)?$/.exec(line)
    const headings = (m?.[2] ?? '').split('|').map(h => h.trim()).filter(h => h !== '')
    return m === null || headings.length === 0 ? [] : [{ agent: m[1] ?? '', headings, hint: m[3] ?? '' }]
  })
}

/** Whether a line of the report is one of the headings: `#`, bold or numbered, or the words opening a line of their own. */
export function hasSection(text: string, headings: readonly string[]): boolean {
  const wanted = headings.map(h => h.toLowerCase())
  return proseLines(text).some(({ raw }) => {
    const line = raw.replace(/\s+/g, ' ').trim().toLowerCase()
    const heading = /^#{1,6} (.*)$/.exec(line)?.[1] ?? /^(?:[-+*] |\d+[.)] )?(?:\*\*|__)(.+?)(?:\*\*|__)/.exec(line)?.[1]
    const open = line.replace(/^(?:[-+*] |\d+[.)] )?/, '')
    return wanted.some(w => heading?.includes(w) === true || (open.startsWith(w) && !/^[a-zа-яё]/.test(open.slice(w.length))))
  })
}

// --- all ----------------------------------------------------------------------------------------------------------------

const clip = (s: string): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length <= 200 ? t : `${t.slice(0, 199)}…`
}

/** The rules a report breaks, in a fixed order: stub first (a stub has nothing else to check, its rule on or off). */
export function findings(text: string, o: { via: Via; rules: readonly Rule[]; isReader: boolean; slot?: Slot }): Finding[] {
  const out: Finding[] = []
  if (o.rules.includes('stub')) {
    const s = findStub(text, o.via)
    if (s !== null) return [s]
  }
  if (o.rules.includes('unchecked') && o.isReader) {
    const u = findUnchecked(text)
    if (u !== null) out.push(u)
  }
  if (o.slot !== undefined && findStub(text, o.via) === null) {
    const s = findSlot(text, o.slot)
    if (s !== null) out.push(s)
  }
  return out
}

/** The missing section, by its headings. */
export function findSlot(text: string, slot: Slot): Finding | null {
  return hasSection(text, slot.headings) ? null : { rule: 'slot', kind: 'slot', lines: [slot.headings.map(h => `«${h}»`).join(' / ')], ...(slot.hint === '' ? {} : { hint: slot.hint }) }
}

const slotNames = (f: Finding): { first: string; rest: string[] } => {
  const [first = '', ...rest] = (f.lines[0] ?? '').split(' / ')
  return { first, rest }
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
    else if (f.kind === 'slot') {
      const { first, rest } = slotNames(f)
      const also = rest.length === 0 ? '' : ` (или ${rest.join(', ')} — на языке отчёта)`
      parts.push(`в нём нет обязательного раздела ${first}${also}. Сделай этот проход сейчас и добавь раздел под этим заголовком${f.hint === undefined ? '.' : `: ${f.hint}.`}`)
    } else {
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
    else if (f.kind === 'slot') parts.push(`после возврата в отчёте нет раздела ${slotNames(f).first} — считай этот проход несделанным.`)
    else {
      const shown = f.lines.slice(0, MAX_PLACES).map(l => `- ${l.replace(/^([-*+]|\d+[.)])\s+/, '')}`)
      const more = f.lines.length > MAX_PLACES ? [`- …и ещё ${f.lines.length - MAX_PLACES}`] : []
      parts.push(['после возврата в отчёте остались места без ошибки закрытой двери — считай их непроверенными:', ...shown, ...more].join('\n'))
    }
  }
  return `report-check (проверка отчётов, её поставил владелец; агента уже возвращали один раз): ${parts.join('\n')}`
}
