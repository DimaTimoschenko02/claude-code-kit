// The detectors on real reports of named agents (2026-11..12), trimmed where long. Each sample is a case that was seen,
// not invented: the stubs that reached a caller, and the long reports a careless pattern would send back.
import { describe, expect, test } from 'claude-code/testing'
import { findStub, findUnchecked, findings, matchesAny, reasonText } from '../hooks/detect'

const LONG_BODY = Array.from({ length: 12 }, (_, i) => `- п.${i + 1}: проверено по \`src/file${i}.ts:${i * 10}\`, совпадает со спекой.`).join('\n')

describe('stub: a report that waits instead of giving a result', () => {
  for (const [via, text] of [
    ['handback', 'interim: waiting'],
    ['stop', 'Жду завершения.'],
    ['stop', 'Жду уведомления о завершении P8.'],
    ['stop', 'Жду окончания фонового прогона двух тестов П1, потом сдам отчёт.'],
    ['stop', 'The split runs are still going; I\'ll wait for the completion notice.'],
    ['stop', 'Still running (19 of 28 files). I\'m waiting for the notification.'],
    ['stop', 'The mesh comparison on the 13 maps outside P1 is still running. I\'m waiting for it to finish before I hand back.'],
    ['stop', 'The full check is running in the background; I\'ll report once it finishes.'],
    ['stop', 'Vitest passed; oxlint is still running.'],
    ['stop', 'Still running; waiting for the monitor.'],
  ] as const)
    test(`sent back: ${text}`, () => {
      expect(findStub(text, via)?.kind).toBe('wait')
    })

  test('a long report whose last paragraph promises the result later', () => {
    expect(findStub(`${LONG_BODY}\n\nПолный прогон api ещё идёт в фоне. Отчитаюсь, когда он закончится.`, 'handback')?.kind).toBe('wait')
  })

  for (const text of [
    'Report as written above in the final answer (flow table, sales-order-sync mechanics, price-formula staleness, two-writer fields, unchecked list).',
    'Отчёт отправлен выше в тексте ответа; см. список 10 кандидатов, вопросы Кати, отброшенные и промахи критерия.',
  ])
    test(`a hand-back that only points at text above: ${text.slice(0, 40)}…`, () => {
      expect(findStub(text, 'handback')?.kind).toBe('pointer')
    })
})

describe('stub: what must go through', () => {
  test('a long report that mentions a server still running in its body', () => {
    const text = `${LONG_BODY}\n\nThe local api on :3001 is still running; it needs a TaskStop before the next run.\n\n${LONG_BODY}\n\nВердикт: PASS.`
    expect(findStub(text, 'handback')).toBeNull()
  })

  test('a table cell «64 min and still running» in a result', () => {
    expect(findStub(`${LONG_BODY}\n\n| run | time |\n|---|---|\n| gate | 64 min and still running |\n\nИтог: гейт завис, причина — блокировка БД.`, 'handback')).toBeNull()
  })

  test('the waits it quotes: «heavy: waiting for the lock», "waiting for CI…", a code block', () => {
    expect(findStub('Скрипт печатает «heavy: waiting for the lock», когда очередь занята. Это и есть причина паузы.', 'handback')).toBeNull()
    expect(findStub('The hook prints "waiting for CI…" and exits 0. Fix: drop the echo.', 'handback')).toBeNull()
    expect(findStub('Лог:\n```\nwaiting for the notification\n```\nВывод: тест падает на импорте.', 'handback')).toBeNull()
  })

  test('a report with its result and one run it stopped waiting for', () => {
    const text = `Done, one gap: the final full web vitest rerun had not finished when I stopped waiting.\n\n${LONG_BODY}\n\n${LONG_BODY}`
    expect(findStub(text, 'handback')).toBeNull()
  })

  test('«Не жду полного прогона» is a decision, not a wait', () => {
    expect(findStub('Не жду полного прогона — он не нужен для отчёта.', 'stop')).toBeNull()
  })

  test('a long report pointing at a section above is not a pointer', () => {
    expect(findStub(`${LONG_BODY}\n\nПодробности — в отчёте выше, §Цены.`, 'handback')).toBeNull()
  })
})

describe('unchecked: a reader\'s «не проверял» without the error that stopped it', () => {
  test('a line of its own is sent back, quoted', () => {
    const f = findUnchecked('Факты по PH-286.\n- Крон пересчёта цен я не проверял.\n- Таблицы магазина с префиксом `books_`.')
    expect(f?.lines).toEqual(['- Крон пересчёта цен я не проверял.'])
  })

  test('a label with places below: each place without an error', () => {
    const f = findUnchecked('**Не проверял:**\n- Тело `computeAoeDamage`.\n- Прод-БД: `ssh bestsrv sqlite3` → `Permission denied (publickey)`.\n- Клиентскую вкладку «оружие».\n\nИтог: …')
    expect(f?.lines).toEqual(['- Тело `computeAoeDamage`.', '- Клиентскую вкладку «оружие».'])
  })

  test('English forms', () => {
    expect(findUnchecked('- I did not check the test site\'s own cron.')?.lines.length).toBe(1)
    expect(findUnchecked('- **BAS cost of goods:** not checked.')?.lines.length).toBe(1)
    expect(findUnchecked('- The v21 migration status is unverified.')?.lines.length).toBe(1)
    // the same gap said with another verb, from karts-reader and duty-reader journals 03–08.12
    expect(findUnchecked('- Тело e2506dcf не читал, wall-definition.md не открывал.')?.lines.length).toBe(1)
    expect(findUnchecked('- `_tramp_fall_stand.ts` не запускал.')?.lines.length).toBe(1)
    expect(findUnchecked('- Карты и `.rps` с HEAD не сверял.')?.lines.length).toBe(1)
    expect(findUnchecked('- I did not open `run.json`.')?.lines.length).toBe(1)
  })

  test('a closed door with its error passes, on the line or on its wrapped line', () => {
    expect(findUnchecked('- Прод-конфиг не проверял: `cat /etc/karts.env` → `No such file or directory`.')).toBeNull()
    expect(findUnchecked('- Сервис не проверено:\n  `systemctl status karts` вернул exit 4.')).toBeNull()
    expect(findUnchecked('- API not checked: GET /api/stats → 403.')).toBeNull()
  })

  test('nothing left unchecked, a table of statuses, the subject\'s own state, a quote: all pass', () => {
    expect(findUnchecked('**Не проверял:** —')).toBeNull()
    expect(findUnchecked('Not checked: nothing.')).toBeNull()
    expect(findUnchecked('| Звук iOS | код готов, на iPhone не проверен |\n| Домен CG | не проверено (нужен дев-аккаунт) |')).toBeNull()
    expect(findUnchecked('Плюс iOS и Safari не проверены, домены не проверены.')).toBeNull()
    expect(findUnchecked('Катя написала «я не проверяла выгрузку», и бриф цитирует «не проверял — не пиши».')).toBeNull()
    expect(findUnchecked('```\n# не проверял\n```')).toBeNull()
    expect(findUnchecked('Не нашёл вызовов `fireHoop` вне `map:ship` — искал `rg fireHoop src server`.')).toBeNull()
    expect(findUnchecked('Дима не смотрит отчёты агентов, только сводку; лог читаю целиком.')).toBeNull()
  })
})

describe('which rules apply', () => {
  test('a stub is the only finding even if it also leaves things unchecked', () => {
    expect(findings('Жду завершения. Крон не проверял.', { via: 'stop', rules: ['stub', 'unchecked'], isReader: true }).map(f => f.rule)).toEqual(['stub'])
  })

  test('unchecked only for readers, and only when the rule is on', () => {
    const text = '- Крон не проверял.'
    expect(findings(text, { via: 'handback', rules: ['stub', 'unchecked'], isReader: false })).toEqual([])
    expect(findings(text, { via: 'handback', rules: ['stub'], isReader: true })).toEqual([])
    expect(findings(text, { via: 'handback', rules: ['unchecked'], isReader: true }).map(f => f.rule)).toEqual(['unchecked'])
  })

  test('reader names: `*reader` and an explicit list', () => {
    expect(matchesAny('pricehub-reader', '*reader')).toBe(true)
    expect(matchesAny('duty-reader', '*reader')).toBe(true)
    expect(matchesAny('pricehub-cold-reader', '*reader')).toBe(true)
    expect(matchesAny('karts-reviewer', '*reader')).toBe(false)
    expect(matchesAny('scout', '*reader, scout')).toBe(true)
    expect(matchesAny('a.b', 'a*b')).toBe(true)
    expect(matchesAny('axb', 'a.b')).toBe(false)
  })

  test('the reason names its source and stays true: no claim that a waiting agent is never woken', () => {
    const r = reasonText([{ rule: 'stub', kind: 'wait', lines: ['Жду.'] }], 'handback')
    expect(r.startsWith('report-check (проверка отчётов агентов, её поставил владелец')).toBe(true)
    expect(r).toContain('отчёт не доставлен вызывающему')
    expect(r).toContain('сдай отчёт целиком через SubagentHandback')
    expect(r).not.toContain('никогда')
    const u = reasonText([{ rule: 'unchecked', kind: 'unchecked', lines: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }], 'stop')
    expect(u).toContain('- e\n- …и ещё 2')
    expect(u).toContain('Потом верни отчёт целиком.')
  })
})
