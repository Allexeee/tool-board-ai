import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ageLabel,
  ageTitle,
  buildBacklog,
  freshnessByAge,
} from '../../src/core/backlog.ts'
import { renderBacklogPage } from '../../src/core/backlog-view.ts'
import { makeBoard, seedCard } from '../helpers/board.ts'

const REFERENCE = new Date('2026-12-07T12:00:00.000Z')

function created(minutesAgo: number): string {
  return new Date(REFERENCE.getTime() - minutesAgo * 60 * 1000).toISOString()
}

test('ageLabel: все границы шкалы', () => {
  const cases: Array<[number, string]> = [
    [0, 'только что'],
    [1, '1 мин'],
    [4, '1 мин'],
    [5, '5 мин'],
    [14, '5 мин'],
    [15, '15 мин'],
    [29, '15 мин'],
    [30, '30 мин'],
    [59, '30 мин'],
    [60, '1 ч'],
    [119, '1 ч'],
    [120, '2 ч'],
    [239, '2 ч'],
    [240, '4 ч'],
    [479, '4 ч'],
    [480, '8 ч'],
    [719, '8 ч'],
    [720, '12 ч'],
    [1439, '12 ч'],
    [1440, '1 дн.'],
    [2879, '1 дн.'],
    [2880, '2 дн.'],
    [4319, '2 дн.'],
    [4320, '3 дн.'],
    [10079, '6 дн.'],
    [10080, '7 дн.'],
    [20159, '13 дн.'],
    [20160, '14 дн.'],
    [43199, '29 дн.'],
    [43200, '30 дн.'],
    [86400, '60 дн.'],
    [525600, '365 дн.'],
    [1051199, '729 дн.'],
    [1051200, '730 дн.'],
    [2628000, '1825 дн.'],
  ]
  for (const [minutes, label] of cases) assert.equal(ageLabel(minutes), label, String(minutes))
})

test('ageTitle: падежи точной фразы', () => {
  const cases: Array<[number, string]> = [
    [0, 'добавлена только что'],
    [1, 'добавлена 1 минуту назад'],
    [2, 'добавлена 2 минуты назад'],
    [5, 'добавлена 5 минут назад'],
    [60, 'добавлена 1 час назад'],
    [120, 'добавлена 2 часа назад'],
    [300, 'добавлена 5 часов назад'],
    [1440, 'добавлена 1 день назад'],
    [2880, 'добавлена 2 дня назад'],
    [7200, 'добавлена 5 дней назад'],
    [1440, 'добавлена 1 день назад'],
    [2880, 'добавлена 2 дня назад'],
    [7200, 'добавлена 5 дней назад'],
    [10080, 'добавлена 7 дней назад'],
    [15840, 'добавлена 11 дней назад'],
    [30240, 'добавлена 21 день назад'],
    [43200, 'добавлена 30 дней назад'],
    [525600, 'добавлена 365 дней назад'],
    [1051200, 'добавлена 730 дней назад'],
    [2628000, 'добавлена 1825 дней назад'],
  ]
  for (const [minutes, title] of cases) assert.equal(ageTitle(minutes), title, String(minutes))
})

test('возраст в браузере совпадает с сервером', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const html = renderBacklogPage(buildBacklog(board.db, REFERENCE))
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((match) => match[1])
    .find((text) => text.includes('function ageLabel('))
  assert.ok(script, 'в странице есть скрипт с возрастом')
  const start = script.indexOf('function plural(')
  const end = script.indexOf('function recalcAges(')
  assert.ok(start >= 0 && end > start, 'функции возраста — одним блоком')
  const browser = new Function(`${script.slice(start, end)}; return { ageLabel, ageTitle }`)() as {
    ageLabel: (minutes: number) => string
    ageTitle: (minutes: number) => string
  }
  const probes = [
    0, 1, 59, 60, 1439, 1440, 2879, 2880, 10080, 20160, 43199, 43200, 525600, 1051200,
    2628000,
  ]
  for (const minutes of probes) {
    assert.equal(browser.ageLabel(minutes), ageLabel(minutes), `ageLabel ${minutes}`)
    assert.equal(browser.ageTitle(minutes), ageTitle(minutes), `ageTitle ${minutes}`)
  }
})

test('freshnessByAge: 0/1/равные возраста и 5 полос', () => {
  assert.equal(freshnessByAge([]).size, 0)

  const single = freshnessByAge([10])
  assert.deepEqual(single.get(10), {
    percent: 50,
    band: 2,
    title: 'единственная открытая',
  })

  const equal = freshnessByAge([10, 10])
  assert.deepEqual(equal.get(10), { percent: 50, band: 2, title: 'без сравнения' })

  const bands = freshnessByAge([10, 20, 30, 40, 50])
  assert.deepEqual(
    [10, 20, 30, 40, 50].map((age) => bands.get(age)!.band),
    [4, 3, 2, 1, 0],
  )
  assert.equal(bands.get(50)!.percent, 0)
  assert.equal(bands.get(10)!.percent, 100)
  assert.equal(bands.get(0), undefined)

  const duplicate = freshnessByAge([10, 10, 20])
  assert.equal(duplicate.get(20)!.percent, 0)
  assert.equal(duplicate.get(20)!.title, 'свежее 0% открытых в разделе')
  assert.equal(duplicate.get(10)!.percent, 100)
})

test('номер очереди: только активные статусы, внутри навыка', (t) => {
  const board = makeBoard()
  t.after(board.close)

  const active = ['new', 'shaping', 'ready', 'approval'] as const
  const inactive = ['waiting', 'review', 'acceptance', 'booked', 'in_progress'] as const
  const rows = [
    ...active.map((status, index) =>
      seedCard(board.db, {
        phase: status === 'approval' ? 'task' : 'request',
        status,
        skill: 'dev',
        position: index + 1,
        createdAt: created(10 + index),
      }),
    ),
    ...inactive.map((status, index) =>
      seedCard(board.db, {
        phase: 'task',
        status,
        skill: 'dev',
        position: index + 10,
        createdAt: created(20 + index),
      }),
    ),
    seedCard(board.db, {
      phase: 'task',
      status: 'ready',
      skill: 'ui',
      position: 1,
      createdAt: created(30),
    }),
  ]

  const data = buildBacklog(board.db, REFERENCE)
  const dev = data.skills.find((section) => section.skill === 'dev')!
  const activeIds = new Set(rows.slice(0, active.length).map((card) => card.id))
  const numbers = dev.rows.filter((row) => activeIds.has(row.id)).map((row) => row.queueNumber)
  assert.deepEqual([...numbers].sort(), [1, 2, 3, 4])
  assert.ok(dev.rows.filter((row) => !activeIds.has(row.id) && row.skill === 'dev').every((row) => row.queueNumber === null))

  const ui = data.skills.find((section) => section.skill === 'ui')!
  assert.equal(ui.rows[0].queueNumber, 1)
})

test('свежесть: deferred/frozen входят, done/cancelled — нет', (t) => {
  const board = makeBoard()
  t.after(board.close)

  const old = seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    position: 1,
    createdAt: created(300),
  })
  const deferred = seedCard(board.db, {
    phase: 'task',
    status: 'deferred',
    skill: 'dev',
    createdAt: created(60),
  })
  const frozen = seedCard(board.db, {
    phase: 'task',
    status: 'frozen',
    skill: 'dev',
    createdAt: created(5),
  })
  seedCard(board.db, {
    phase: 'task',
    status: 'done',
    skill: 'dev',
    createdAt: created(1),
    doneAt: REFERENCE.toISOString(),
  })
  seedCard(board.db, {
    phase: 'task',
    status: 'cancelled',
    skill: 'dev',
    createdAt: created(1),
  })

  const data = buildBacklog(board.db, REFERENCE)
  const oldRow = data.skills[0].rows.find((row) => row.id === old.id)!
  const deferredRow = data.deferred.find((row) => row.id === deferred.id)!
  const frozenRow = data.frozen.find((row) => row.id === frozen.id)!

  assert.equal(oldRow.freshnessBand, 0)
  assert.equal(deferredRow.freshnessBand, 2)
  assert.equal(frozenRow.freshnessBand, 4)
  assert.equal(deferredRow.ageLabel, '1 ч')
  assert.equal(frozenRow.ageLabel, '5 мин')
  assert.ok(data.done.every((row) => row.id !== old.id))
})

test('HTML: колонки, data-created, tooltip и легенда свежести', (t) => {
  const board = makeBoard()
  t.after(board.close)

  const card = seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    position: 1,
    createdAt: created(30),
  })
  seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    position: 2,
    createdAt: created(5),
  })

  const html = renderBacklogPage(buildBacklog(board.db, REFERENCE))
  assert.match(html, /<th>№<\/th>/)
  assert.match(html, /<th>Добавлена<\/th>/)
  assert.match(html, new RegExp(`data-created="${card.createdAt}"`))
  assert.match(html, /data-fresh="свежее /)
  assert.match(html, /class="fresh"/)
  assert.match(html, /<h2>Свежесть<\/h2>/)
  assert.match(html, /свежие → давние/)
  assert.match(html, /recalcAges\(\)/)
  assert.match(html, /data-fresh=".*?"/)
  assert.match(html, /30 мин/)
})
