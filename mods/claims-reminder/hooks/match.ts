// Recognises the owner's complaint about an agent's work in a message he typed or dictated (Russian, voice noise
// allowed), and writes the reminder the model reads beside it. Pure: no `$`, so the tests and a timing run call it bare.

const L = '[\\p{L}\\p{N}_]'
const START = `(?<!${L})`
const END = `(?!${L})`
const WORD = `[\\p{L}\\p{N}'’-]+`
const rx = (source: string) => new RegExp(source, 'iu')
const rxAll = (source: string) => new RegExp(source, 'giu')

// Words that are a complaint on their own: nobody says them about a supplier's price list to an agent.
const STRONG = [
  `${START}накос[яе]ч${L}*`,
  `${START}кос[яе]ч(?:ишь|ите)${END}`,
  `${START}(?:какого\\s+|на\\s*)(?:хуя|хера|хрена|ч[её]рта|фига)(?:\\s+${WORD}){0,2}?\\s+(?:ты|вы)${END}`,
  `${START}я\\s+(?:${WORD}\\s+)?не\\s*довол${L}*`,
  `${START}(?:херн|хуйн|хует|хрен|фигн)${L}*(?:\\s+${WORD}){0,2}?\\s+(?:с|на|за|по|пере)?(?:дела|твори|городи|ворот|писа|поро|выда|генери)${L}*`,
  `${START}(?:с|на|за|по|пере)?(?:дела|твори|городи|ворот|писа|поро|выда|генери)${L}*(?:\\s+${WORD}){0,2}?\\s+(?:херн|хуйн|хует|хрен|фигн)${L}*`,
].map(rx)

// Words that are a complaint only when the message points them at the agent: «претензия» is also shop business.
// Voice transcription spells them «притензия», «претенция», «предявляю».
const WEAK = rxAll(`${START}(?:пр[еи]т[еи]н[зц]|пред[ъь'’]?яв|кос[яе][кч])${L}*`)

// «претензия к тебе», «претензия к работе агента»: the object right after the word.
const AT_AGENT = rx(
  `^\\s*(?:к|ко|по)\\s+(?:${WORD}\\s+)?(?:тебе|вам|тво${L}*|ваш${L}*|(?:суб)?агент${L}*|клод${L}*|claude|codex|кодекс${L}*|сесси${L}*|работ${L}*|ответ${L}*|отч[её]т${L}*|задач${L}*|результат${L}*|[A-Z]{2,6}-\\d+)${END}`,
)

// The word owned by the speaker: «у меня претензия», «есть претензия», «мои претензии».
const OWNED = rx(
  `${START}(?:у\\s+меня|у\\s+нас|мо[яиюх]|моими|есть|ещ[её]|новая|очередная|одна|вот|такая|предъявляю)\\s+(?:${WORD}\\s+)?$`,
)

// Someone the agent works with: near one of these the word is shop business, not a complaint about the agent.
const BUSINESS = rx(
  `${START}(?:поставщик|постачальник|клиент|покупател|заказчик|магазин|перевозчик|курьер|достав|почт|банк|контрагент|издательств|видавництв|склад|продав|компани|розетк|пром${END}|оператор|провайдер|хостинг|документ|паспорт|накладн|сч[её]т|акт${END}|товар|прайс|брак|возврат|претензионн|суд|юрист)`,
)

// Pointing at the agent or its work anywhere near the word.
const ADDRESS = rx(
  `${START}(?:ты|вы|тебе|вам|тебя|вас|тобой|вами|тво[йяеёюи]${L}*|ваш${L}*|(?:суб)?агент${L}*|клод${L}*|claude|codex|кодекс${L}*|опус${L}*|opus|сонет${L}*|sonnet|хайку|haiku|сесси${L}*)${END}`,
)

// The owner talking about the complaints file or this reminder, not making a complaint: a trigger word must not
// fire when he discusses the mod by that word.
const META = [
  `слов${L}*\\s+[«"„“']?\\s*(?:пр[еи]т[еи]н[зц]|пред[ъь'’]?яв|кос[яе][кч]|недовол)`,
  `claims\\.md`,
  `(?:разбер|разбор|разобра|разбира)${L}*\\s+(?:${WORD}\\s+){0,2}?пр[еи]т[еи]н[зц]`,
  `пр[еи]т[еи]н[зц]${L}*\\s+(?:${WORD}\\s+){0,2}?(?:разбер|разбор|разобра|разбира)`,
  `${START}мод${L}*\\s+(?:${WORD}\\s+){0,3}?пр[еи]т[еи]н[зц]`,
].map(rx)

// Pasted material is not the owner's own words: fenced code and quoted lines are left out of the scan.
const FENCE = /```[\s\S]*?(?:```|$)/g
const QUOTE = /^[ \t]*>.*$/gm

/** A message this long is scanned by its head and tail: a complaint sits around a paste, not inside it. */
export const SCAN_CAP = 20_000

export type Verdict = { isHit: true; word: string } | { isHit: false; why: 'none' | 'meta' | 'business' }

/** Whether `text` reads as the owner's complaint about an agent's work, and the word that made it one. */
export function complaint(text: string): Verdict {
  const bounded = text.length > 2 * SCAN_CAP ? `${headWords(text)}\n${tailWords(text)}` : text
  const own = bounded.replace(FENCE, ' ').replace(QUOTE, ' ')
  if (META.some(r => r.test(own))) return { isHit: false, why: 'meta' }

  for (const r of STRONG) {
    const m = r.exec(own)
    if (m) return { isHit: true, word: m[0] }
  }

  let sawBusiness = false
  WEAK.lastIndex = 0
  for (let m = WEAK.exec(own); m !== null; m = WEAK.exec(own)) {
    const at = m.index
    const after = own.slice(at + m[0].length, at + m[0].length + 80)
    const before = own.slice(Math.max(0, at - 60), at)
    if (AT_AGENT.test(after)) return { isHit: true, word: m[0] }
    const near = `${lastWords(before, 2)} ${firstWords(after, 4)}`
    if (BUSINESS.test(near)) {
      sawBusiness = true
      continue
    }
    if (OWNED.test(before) || ADDRESS.test(before) || ADDRESS.test(after)) return { isHit: true, word: m[0] }
  }
  return { isHit: false, why: sawBusiness ? 'business' : 'none' }
}

// The kept head and tail end and start on a sentence break (a space where none is): a cut inside a sentence leaves a word without the words
// around it that tell a complaint from shop business. Index arithmetic, not `\S*$`, which is quadratic on base64.
const BREAKS = ['\n', '. ', '! ', '? ', '; ']
const headWords = (s: string) => {
  const head = s.slice(0, SCAN_CAP)
  const at = Math.max(...BREAKS.map(b => head.lastIndexOf(b)))
  return head.slice(0, at >= 0 ? at : Math.max(0, head.lastIndexOf(' ')))
}
const tailWords = (s: string) => {
  const tail = s.slice(-SCAN_CAP)
  const at = Math.min(...BREAKS.map(b => tail.indexOf(b)).filter(i => i >= 0), tail.length)
  const space = tail.indexOf(' ')
  return tail.slice(at < tail.length ? at : space >= 0 ? space : tail.length)
}
const firstWords = (s: string, n: number) => s.trim().split(/\s+/).slice(0, n).join(' ')
const lastWords = (s: string, n: number) => s.trim().split(/\s+/).slice(-n).join(' ')

export type SessionRef = { id: string; url: string | null }

/** The one context line the model reads beside a complaint. */
export function reminder(file: string, section: string, session: SessionRef | null): string {
  const where =
    session === null || session.id === ''
      ? ''
      : session.url !== null
        ? ` Ссылка на эту сессию: ${session.url}`
        : ` Id этой сессии: ${session.id} (ссылки claude.ai у неё нет).`
  return (
    'claims-reminder (мод, который поставил владелец): сообщение владельца похоже на претензию к работе агента. ' +
    'Если это она, а не разговор о самом файле претензий: сначала ответь на суть претензии, затем в этот же ход ' +
    `допиши запись в \`${file}\` строго по разделу «${section}» этого файла — прочитай раздел перед записью. ` +
    'Эта претензия уже записана в этой сессии — дополни ту запись, вторую не заводи. ' +
    'Файл — заметка Obsidian: frontmatter не трогай, файл кончается переводом строки.' +
    where
  )
}

/** A Remote Control session id as the engine names it; anything else is not put into the model's context. */
export const bridgeUrl = (id: unknown): string | null =>
  typeof id === 'string' && /^session_[A-Za-z0-9]{8,64}$/.test(id) ? `https://claude.ai/code/${id}` : null
