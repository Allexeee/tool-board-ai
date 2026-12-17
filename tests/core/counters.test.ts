import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBacklog } from '../../src/core/backlog.ts'
import { renderBacklogPage } from '../../src/core/backlog-view.ts'
import { getCard } from '../../src/core/cards.ts'
import {
  createCounter,
  excludeCounterCard,
  includeCounterCard,
  listCounters,
  removeCounter,
  renameCounter,
} from '../../src/core/counters.ts'
import { makeBoard, seedCard } from '../helpers/board.ts'

test('счётчики: создание, состав, несколько счётчиков, переименование и удаление', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const first = seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    title: 'Первая карточка',
  })
  const second = seedCard(board.db, {
    phase: 'task',
    status: 'review',
    skill: 'dev',
    title: 'Вторая карточка',
  })

  const launch = createCounter(board.db, { name: 'Запуск', actor: 'developer' })
  assert.equal(launch.name, 'Запуск')
  assert.deepEqual(launch.cards, [])
  assert.throws(
    () => createCounter(board.db, { name: 'Запуск', actor: 'developer' }),
    /уже есть/,
  )
  assert.throws(
    () => createCounter(board.db, { name: '   ', actor: 'developer' }),
    /название/,
  )

  includeCounterCard(board.db, { name: 'Запуск', cardId: first.id, actor: 'developer' })
  const again = includeCounterCard(board.db, {
    name: 'Запуск',
    cardId: first.id,
    actor: 'developer',
  })
  assert.equal(again.cards.length, 1)
  const withSecond = includeCounterCard(board.db, {
    name: 'Запуск',
    cardId: second.id,
    actor: 'developer',
  })
  assert.deepEqual(
    withSecond.cards.map((card) => card.id),
    [first.id, second.id].sort((a, b) => a.localeCompare(b)),
  )

  const goal = createCounter(board.db, { name: 'Цель', actor: 'developer' })
  includeCounterCard(board.db, { name: 'Цель', cardId: second.id, actor: 'developer' })
  assert.equal(listCounters(board.db).length, 2)
  assert.ok(goal.id !== launch.id)

  const renamed = renameCounter(board.db, {
    name: 'Запуск',
    to: 'Релиз',
    actor: 'developer',
  })
  assert.equal(renamed.name, 'Релиз')
  assert.equal(listCounters(board.db).find((item) => item.id === launch.id)!.name, 'Релиз')

  const excluded = excludeCounterCard(board.db, {
    name: 'Релиз',
    cardId: first.id,
    actor: 'developer',
  })
  assert.deepEqual(
    excluded.cards.map((card) => card.id),
    [second.id],
  )
  const excludedAbsent = excludeCounterCard(board.db, {
    name: 'Релиз',
    cardId: first.id,
    actor: 'developer',
  })
  assert.equal(excludedAbsent.cards.length, 1)

  removeCounter(board.db, { name: 'Релиз', actor: 'developer' })
  assert.equal(listCounters(board.db).some((item) => item.name === 'Релиз'), false)
  assert.ok(getCard(board.db, first.id))
  assert.ok(getCard(board.db, second.id))
  assert.equal(
    listCounters(board.db).find((item) => item.name === 'Цель')!.cards[0].id,
    second.id,
  )
})

test('счётчики: ошибки для неизвестных названий, карточек и дубля переименования', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const card = seedCard(board.db, { phase: 'task', status: 'ready', skill: 'dev' })
  createCounter(board.db, { name: 'Первый', actor: 'developer' })
  createCounter(board.db, { name: 'Второй', actor: 'developer' })

  assert.throws(
    () => renameCounter(board.db, { name: 'Нет', to: 'X', actor: 'developer' }),
    /не найден/,
  )
  assert.throws(
    () => renameCounter(board.db, { name: 'Первый', to: 'Второй', actor: 'developer' }),
    /уже есть/,
  )
  assert.throws(
    () => removeCounter(board.db, { name: 'Нет', actor: 'developer' }),
    /не найден/,
  )
  assert.throws(
    () => includeCounterCard(board.db, { name: 'Нет', cardId: card.id, actor: 'developer' }),
    /не найден/,
  )
  assert.throws(
    () => includeCounterCard(board.db, { name: 'Первый', cardId: 'UI-999', actor: 'developer' }),
    /карточка UI-999 не найдена/,
  )
  assert.throws(
    () => excludeCounterCard(board.db, { name: 'Нет', cardId: card.id, actor: 'developer' }),
    /не найден/,
  )
})

test('HTML-бэклог: счётчики сверху, сводка по статусам и раскрытие списка', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const ready = seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    title: 'Сделать сайт',
  })
  const done = seedCard(board.db, {
    phase: 'task',
    status: 'done',
    skill: 'dev',
    title: 'Выпустить сайт',
  })
  const review = seedCard(board.db, {
    phase: 'task',
    status: 'review',
    skill: 'dev',
    title: 'Проверить сайт',
  })

  const before = renderBacklogPage(buildBacklog(board.db))
  assert.doesNotMatch(before, /class="counters"/)

  createCounter(board.db, { name: 'Запуск', actor: 'developer' })
  includeCounterCard(board.db, { name: 'Запуск', cardId: ready.id, actor: 'developer' })
  includeCounterCard(board.db, { name: 'Запуск', cardId: done.id, actor: 'developer' })
  createCounter(board.db, { name: 'Пустой', actor: 'developer' })
  createCounter(board.db, { name: 'Ревью', actor: 'developer' })
  includeCounterCard(board.db, { name: 'Ревью', cardId: review.id, actor: 'developer' })

  const data = buildBacklog(board.db)
  const launch = data.counters.find((item) => item.name === 'Запуск')!
  assert.deepEqual(
    launch.counts.map((item) => [item.label, item.count]),
    [
      ['В очереди', 1],
      ['Готово', 1],
    ],
  )
  assert.deepEqual(
    launch.cards.map((item) => item.title).sort(),
    ['Выпустить сайт', 'Сделать сайт'],
  )
  const empty = data.counters.find((item) => item.name === 'Пустой')!
  assert.deepEqual(empty.counts, [])
  assert.deepEqual(empty.cards, [])

  const html = renderBacklogPage(data)
  assert.match(html, /<h2>Счётчики<\/h2>/)
  assert.match(html, /class="counters"/)
  assert.match(html, /data-counter="Запуск"/)
  assert.match(html, /В очереди: 1/)
  assert.match(html, /Готово: 1/)
  assert.match(html, /Сделать сайт/)
  assert.match(html, /Выпустить сайт/)
  assert.match(html, /data-counter="Пустой"/)
  assert.match(html, /пусто/)
  assert.match(html, /board-counters-open/)
  assert.match(html, /saveCountersOpen/)
  assert.match(html, /restoreCountersOpen/)
  assert.match(html, /class="counter-group status-ready" data-counter-group="ready"/)
  assert.match(html, /class="counter-group status-done" data-counter-group="done"/)
  assert.match(
    html,
    /counter-group-label">В очереди<\/span><span class="counter-group-count">1<\/span>/,
  )
  const readyGroup = html.slice(
    html.indexOf('data-counter-group="ready"'),
    html.indexOf('data-counter-group="done"'),
  )
  assert.match(readyGroup, /class="counter-card status-ready"/)
  assert.match(readyGroup, /class="counter-card-status status-badge status-ready">В очереди</)
  assert.match(readyGroup, /Сделать сайт/)
  assert.doesNotMatch(readyGroup, /Выпустить сайт/)
  const doneGroup = html.slice(html.indexOf('data-counter-group="done"'))
  assert.match(doneGroup, /class="counter-card status-done"/)
  assert.match(doneGroup, /Выпустить сайт/)
  assert.match(html, /class="counter-card status-review"/)
  assert.match(html, /<span class="counter-pill status-badge status-ready">В очереди: 1<\/span>/)
  assert.match(html, /<span class="counter-pill status-badge status-done">Готово: 1<\/span>/)
  assert.match(html, /\.counter-card\.status-ready[^}]*--row: #34d399/)
  assert.match(html, /\.counter-group\.status-ready[^}]*--row: #34d399/)
  assert.match(html, /\.counter-pill\.status-ready[^}]*--row: #34d399/)
  assert.match(html, /\.status-badge\.status-ready[^}]*--row: #34d399/)
  assert.doesNotMatch(html, /\.counter-card \{[^}]*border-left/)
  assert.doesNotMatch(html, /\.counter-card \{[^}]*background:/)
  assert.match(html, /\.status-badge \{[^}]*var\(--row[^}]*border-radius: 4px/)
  assert.doesNotMatch(html, /border-radius: 999px/)
  assert.ok(html.indexOf('counters-section') < html.indexOf('Задачи для dev'))
})

test('счётчик: неизвестный статус не ломает HTML и остаётся нейтральным', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const card = seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    title: 'Странная карточка',
  })
  board.db.prepare("update cards set status = 'weird' where id = ?").run(card.id)
  createCounter(board.db, { name: 'Тест', actor: 'developer' })
  includeCounterCard(board.db, { name: 'Тест', cardId: card.id, actor: 'developer' })

  const data = buildBacklog(board.db)
  const counter = data.counters.find((item) => item.name === 'Тест')!
  assert.equal(counter.counts[0].label, 'weird')
  const html = renderBacklogPage(data)
  assert.match(html, /class="counter-card status-weird"/)
  assert.match(html, /data-counter-group="weird"/)
  assert.doesNotMatch(html, /\.counter-card\.status-weird/)
})
