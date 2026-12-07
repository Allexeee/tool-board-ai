import test from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import { editCard, getCard, listCards } from '../../src/core/cards.ts'
import { addDep } from '../../src/core/deps.ts'
import { listEvents } from '../../src/core/events.ts'
import {
  addToRun,
  dropFromRun,
  endRun,
  getActiveRun,
  getRun,
  listRunCards,
  listRunNotes,
  listRuns,
  nextCard,
  noteRun,
  reclaimExpired,
  releaseRun,
  suggestVariantRuns,
  startRun,
} from '../../src/core/runs.ts'
import {
  blockCard,
  finishCard,
  resumeAfterAnswer,
  takeCard,
  unblockCard,
} from '../../src/core/lifecycle.ts'
import { submitVerdict } from '../../src/core/review.ts'
import { ask, answer } from '../../src/core/discussion.ts'
import type { Card, CardStatus } from '../../src/core/types.ts'
import { makeBoard, seedCard, seedExecutor, seedRun } from '../helpers/board.ts'

type Board = ReturnType<typeof makeBoard>

function board(t: { after: (fn: () => void) => void }): Board {
  const fixture = makeBoard()
  t.after(fixture.close)
  return fixture
}

/** Задача в очереди: позиция задаёт порядок, фаза task по умолчанию. */
function task(
  db: DatabaseSync,
  input: {
    position: number
    status?: CardStatus
    group?: string
    skill?: string
    title?: string
  },
): Card {
  return seedCard(db, {
    phase: 'task',
    status: input.status ?? 'ready',
    position: input.position,
    group: input.group ?? 'UI',
    skill: input.skill ?? 'dev',
    title: input.title ?? `Задача ${input.position}`,
  })
}

/** Четыре задачи UI-1..UI-4 с позициями 1..4. */
function fourTasks(db: DatabaseSync): Card[] {
  return [1, 2, 3, 4].map((position) => task(db, { position }))
}

test('startRun бронирует карточки и запрещает второй активный забег', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'], runSize: 3 })
  const cards = fourTasks(db)

  const run = startRun(db, {
    executorId: 'developer',
    cardIds: cards.slice(0, 3).map((card) => card.id),
    actor: 'developer',
  })

  assert.equal(run.id, 'RUN-1')
  assert.equal(run.status, 'active')
  assert.equal(run.executorId, 'developer')
  assert.equal(run.review, false)
  assert.ok(run.leaseUntil !== null)
  assert.ok(run.leaseUntil > run.createdAt, 'lease на два часа вперёд')

  const held = listCards(db, { holder: 'developer' })
  assert.equal(held.length, 3)
  assert.ok(held.every((card) => card.status === 'booked' && card.runId === run.id))

  const runCards = listRunCards(db, run.id)
  assert.deepEqual(
    runCards.map((card) => card.status),
    ['booked', 'booked', 'booked'],
  )
  assert.deepEqual(
    runCards.map((card) => card.position),
    [1, 2, 3],
  )

  assert.deepEqual(getActiveRun(db, 'developer'), run)
  assert.ok(listEvents(db, run.id).some((event) => event.type === 'run.started'))
  assert.ok(listEvents(db, 'UI-1').some((event) => event.type === 'card.booked'))

  assert.throws(
    () => startRun(db, { executorId: 'developer', cardIds: ['UI-4'], actor: 'developer' }),
    /активный забег/,
  )
})

test('startRun принимает одну карточку и отвергает пустой и слишком большой забег', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'solo', skills: ['dev'], runSize: 2 })
  fourTasks(db)

  const run = startRun(db, { executorId: 'solo', cardIds: ['UI-1'], actor: 'solo' })
  assert.equal(run.status, 'active')
  assert.equal(listRunCards(db, run.id).length, 1)

  const { db: other } = board(t)
  seedExecutor(other, { id: 'solo', skills: ['dev'], runSize: 2 })
  fourTasks(other)

  assert.throws(
    () => startRun(other, { executorId: 'solo', cardIds: [], actor: 'solo' }),
    /хотя бы одна/,
  )
  assert.throws(
    () => startRun(other, { executorId: 'solo', cardIds: ['UI-1', 'UI-2', 'UI-3'], actor: 'solo' }),
    /не больше 2/,
  )
})

test('startRun проверяет навык, статус, доступность, дубликаты и существование', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  seedExecutor(db, { id: 'marketer', skills: ['marketing'] })

  const marketing = task(db, { position: 1, skill: 'marketing' })
  assert.throws(
    () => startRun(db, { executorId: 'developer', cardIds: [marketing.id], actor: 'developer' }),
    /навык/,
  )

  const request = seedCard(db, { phase: 'request', status: 'done', position: 2 })
  assert.throws(
    () => startRun(db, { executorId: 'developer', cardIds: [request.id], actor: 'developer' }),
    /запрос/,
  )

  const done = task(db, { position: 3, status: 'done' })
  assert.throws(
    () => startRun(db, { executorId: 'developer', cardIds: [done.id], actor: 'developer' }),
    /ready или waiting/,
  )

  const held = task(db, { position: 4 })
  db.prepare("update cards set holder = 'marketer' where id = ?").run(held.id)
  assert.throws(
    () => startRun(db, { executorId: 'developer', cardIds: [held.id], actor: 'developer' }),
    /забронирована/,
  )

  const free = task(db, { position: 5 })
  assert.throws(
    () => startRun(db, { executorId: 'developer', cardIds: [free.id, free.id], actor: 'developer' }),
    /дважды/,
  )
  assert.throws(
    () => startRun(db, { executorId: 'developer', cardIds: ['UI-99'], actor: 'developer' }),
    /не найдена/,
  )
  assert.throws(
    () => startRun(db, { executorId: 'nobody', cardIds: [free.id], actor: 'nobody' }),
    /не найден/,
  )
})

test('startRun атомарен: ошибка не бронирует ни одной карточки', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const first = task(db, { position: 1 })
  const second = task(db, { position: 2, status: 'done' })

  assert.throws(
    () => startRun(db, { executorId: 'developer', cardIds: [first.id, second.id], actor: 'developer' }),
    /ready или waiting/,
  )

  assert.equal(getCard(db, first.id)!.status, 'ready')
  assert.equal(getCard(db, first.id)!.holder, null)
  assert.equal(getCard(db, first.id)!.runId, null)
  assert.equal(listRuns(db).length, 0)
  assert.equal(db.prepare('select count(*) as n from run_cards').get()!.n, 0)
})

test('зависимость внутри забега разрешает waiting, внешняя и обратный порядок — нет', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })

  const first = task(db, { position: 1 })
  const second = task(db, { position: 2, status: 'waiting' })
  addDep(db, second.id, first.id)

  const run = startRun(db, {
    executorId: 'developer',
    cardIds: [first.id, second.id],
    actor: 'developer',
  })
  assert.deepEqual(listRunCards(db, run.id).map((card) => card.cardId), [first.id, second.id])

  const { db: other } = board(t)
  seedExecutor(other, { id: 'developer', skills: ['dev'] })
  const a = task(other, { position: 1 })
  const b = task(other, { position: 2, status: 'waiting' })
  addDep(other, b.id, a.id)

  assert.throws(
    () => startRun(other, { executorId: 'developer', cardIds: [b.id], actor: 'developer' }),
    /зависимость/,
  )
  assert.throws(
    () => startRun(other, { executorId: 'developer', cardIds: [b.id, a.id], actor: 'developer' }),
    /зависимость/,
  )
})

test('addToRun добавляет карточку, dropFromRun возвращает её в очередь', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'], runSize: 3 })
  fourTasks(db)

  const run = startRun(db, { executorId: 'developer', cardIds: ['UI-1'], actor: 'developer' })
  addToRun(db, { executorId: 'developer', cardId: 'UI-2', actor: 'developer' })

  assert.deepEqual(listRunCards(db, run.id).map((card) => card.cardId), ['UI-1', 'UI-2'])
  const added = getCard(db, 'UI-2')!
  assert.equal(added.status, 'booked')
  assert.equal(added.runId, run.id)
  assert.equal(added.holder, 'developer')
  assert.equal(added.leaseUntil, run.leaseUntil)

  assert.throws(
    () => addToRun(db, { executorId: 'developer', cardId: 'UI-2', actor: 'developer' }),
    /уже в забеге/,
  )
  assert.throws(
    () => addToRun(db, { executorId: 'developer', cardId: 'UI-99', actor: 'developer' }),
    /не найдена/,
  )

  dropFromRun(db, { executorId: 'developer', cardId: 'UI-2', actor: 'developer' })
  const dropped = getCard(db, 'UI-2')!
  assert.equal(dropped.status, 'ready')
  assert.equal(dropped.holder, null)
  assert.equal(dropped.runId, null)
  assert.equal(
    listRunCards(db, run.id).find((card) => card.cardId === 'UI-2')!.status,
    'dropped',
  )

  assert.throws(
    () => dropFromRun(db, { executorId: 'developer', cardId: 'UI-3', actor: 'developer' }),
    /не в забеге/,
  )

  // in_progress сначала закрывают или блокируют.
  db.prepare("update cards set status = 'in_progress' where id = 'UI-1'").run()
  db.prepare("update run_cards set status = 'in_progress' where card_id = 'UI-1'").run()
  assert.throws(
    () => dropFromRun(db, { executorId: 'developer', cardId: 'UI-1', actor: 'developer' }),
    /в работе/,
  )
})

test('addToRun не ограничен стартовым размером и проверяет зависимость', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'], runSize: 2 })
  const first = task(db, { position: 1 })
  const second = task(db, { position: 2 })
  const third = task(db, { position: 3 })

  const run = startRun(db, { executorId: 'developer', cardIds: [first.id], actor: 'developer' })
  addToRun(db, { executorId: 'developer', cardId: second.id, actor: 'developer' })
  // Сверх стартового размера: забег растёт после старта.
  addToRun(db, { executorId: 'developer', cardId: third.id, actor: 'developer' })
  assert.equal(listRunCards(db, run.id).length, 3)

  const { db: other } = board(t)
  seedExecutor(other, { id: 'developer', skills: ['dev'] })
  const dependency = task(other, { position: 1, status: 'in_progress' })
  const dependent = task(other, { position: 2, status: 'waiting' })
  const free = task(other, { position: 3 })
  addDep(other, dependent.id, dependency.id)
  startRun(other, { executorId: 'developer', cardIds: [free.id], actor: 'developer' })
  assert.throws(
    () => addToRun(other, { executorId: 'developer', cardId: dependent.id, actor: 'developer' }),
    /зависимость/,
  )
})

test('dropFromRun возвращает waiting, если зависимости не закрыты', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const dependency = task(db, { position: 1, status: 'in_progress' })
  const waiting = task(db, { position: 2, status: 'waiting' })
  addDep(db, waiting.id, dependency.id)

  seedRun(db, { executorId: 'developer', cardIds: [waiting.id] })
  dropFromRun(db, { executorId: 'developer', cardId: waiting.id, actor: 'developer' })
  assert.equal(getCard(db, waiting.id)!.status, 'waiting')
})

test('nextCard идёт по порядку, закрывает зависимости и пропускает waiting', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const first = task(db, { position: 1 })
  const second = task(db, { position: 2, status: 'waiting' })
  const third = task(db, { position: 3 })
  addDep(db, second.id, first.id)

  assert.equal(nextCard(db, { executorId: 'developer' }), null, 'без забега брать нечего')

  const run = startRun(db, {
    executorId: 'developer',
    cardIds: [first.id, second.id, third.id],
    actor: 'developer',
  })

  assert.equal(nextCard(db, { executorId: 'developer' })!.id, first.id)

  // Первая карточка закрыта внутри забега — вторая становится доступной.
  db.prepare("update run_cards set status = 'done' where run_id = ? and card_id = ?").run(
    run.id,
    first.id,
  )
  db.prepare("update cards set status = 'review' where id = ?").run(first.id)
  assert.equal(nextCard(db, { executorId: 'developer' })!.id, second.id)

  // Ждущая карточка пропускается, даже если стоит первой.
  const { db: other } = board(t)
  seedExecutor(other, { id: 'developer', skills: ['dev'] })
  const a = task(other, { position: 1 })
  const b = task(other, { position: 2 })
  const otherRun = startRun(other, {
    executorId: 'developer',
    cardIds: [a.id, b.id],
    actor: 'developer',
  })
  other
    .prepare("update run_cards set status = 'waiting' where run_id = ? and card_id = ?")
    .run(otherRun.id, a.id)
  other
    .prepare(
      "update cards set status = 'waiting', wait_external = 1, waiting_note = 'пауза', holder = null where id = ?",
    )
    .run(a.id)

  assert.equal(nextCard(other, { executorId: 'developer' })!.id, b.id)
})

test('endRun возвращает booked, снимает waiting и требует закрыть in_progress', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const first = task(db, { position: 1 })
  const second = task(db, { position: 2 })
  const third = task(db, { position: 3 })

  const run = startRun(db, {
    executorId: 'developer',
    cardIds: [first.id, second.id, third.id],
    actor: 'developer',
  })

  db.prepare("update cards set status = 'in_progress' where id = ?").run(first.id)
  db.prepare("update run_cards set status = 'in_progress' where card_id = ?").run(first.id)
  assert.throws(
    () => endRun(db, { executorId: 'developer', actor: 'developer' }),
    /в работе/,
  )

  db.prepare("update cards set status = 'booked' where id = ?").run(first.id)
  db.prepare("update run_cards set status = 'booked' where card_id = ?").run(first.id)
  db.prepare(
    "update cards set status = 'waiting', wait_external = 1, waiting_note = 'пауза', holder = null where id = ?",
  ).run(third.id)
  db.prepare("update run_cards set status = 'waiting' where card_id = ?").run(third.id)

  const ended = endRun(db, { executorId: 'developer', actor: 'developer', review: true })
  assert.equal(ended.status, 'ended')
  assert.equal(ended.review, true)
  assert.ok(ended.endedAt !== null)
  assert.equal(getActiveRun(db, 'developer'), null)

  for (const id of [first.id, second.id]) {
    const card = getCard(db, id)!
    assert.equal(card.status, 'ready')
    assert.equal(card.holder, null)
    assert.equal(card.runId, null)
  }

  const waiting = getCard(db, third.id)!
  assert.equal(waiting.status, 'waiting')
  assert.equal(waiting.runId, null)

  assert.deepEqual(
    listRunCards(db, run.id).map((card) => card.status),
    ['dropped', 'dropped', 'dropped'],
  )
  assert.ok(listEvents(db, run.id).some((event) => event.type === 'run.ended'))

  assert.throws(
    () => endRun(db, { executorId: 'developer', actor: 'developer' }),
    /нет активного забега/,
  )
})

test('endRun возвращает зависящую карточку в waiting, если зависимость не закрыта', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const dependency = task(db, { position: 1, status: 'in_progress' })
  const dependent = task(db, { position: 2, status: 'waiting' })
  addDep(db, dependent.id, dependency.id)
  seedRun(db, { executorId: 'developer', cardIds: [dependent.id] })

  endRun(db, { executorId: 'developer', actor: 'developer' })
  assert.equal(getCard(db, dependent.id)!.status, 'waiting')
})

test('releaseRun снимает забег вручную с причиной', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = task(db, { position: 1 })
  const run = startRun(db, { executorId: 'developer', cardIds: [card.id], actor: 'developer' })
  db.prepare("update cards set status = 'in_progress' where id = ?").run(card.id)
  db.prepare("update run_cards set status = 'in_progress' where card_id = ?").run(card.id)

  const released = releaseRun(db, { runId: run.id, actor: 'owner', reason: 'агент умер' })
  assert.equal(released.status, 'cancelled')
  assert.equal(released.note, 'агент умер')
  assert.ok(released.endedAt !== null)

  const cardAfter = getCard(db, card.id)!
  assert.equal(cardAfter.status, 'ready')
  assert.equal(cardAfter.holder, null)
  assert.equal(cardAfter.runId, null)

  assert.throws(
    () => releaseRun(db, { runId: run.id, actor: 'owner', reason: 'ещё раз' }),
    /не активен/,
  )
  assert.throws(
    () => releaseRun(db, { runId: 'RUN-99', actor: 'owner', reason: 'нет такого' }),
    /не найден/,
  )

  const { db: other } = board(t)
  seedExecutor(other, { id: 'developer', skills: ['dev'] })
  const otherCard = task(other, { position: 1 })
  const otherRun = startRun(other, {
    executorId: 'developer',
    cardIds: [otherCard.id],
    actor: 'developer',
  })
  assert.throws(
    () => releaseRun(other, { runId: otherRun.id, actor: 'owner', reason: '  ' }),
    /причина/,
  )
})

test('reclaimExpired закрывает просроченный забег и возвращает карточки', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const first = task(db, { position: 1 })
  const second = task(db, { position: 2 })
  const run = startRun(db, {
    executorId: 'developer',
    cardIds: [first.id, second.id],
    actor: 'developer',
  })

  assert.equal(reclaimExpired(db), 0, 'свежий lease не трогаем')

  db.prepare("update runs set lease_until = '2000-01-01T00:00:00.000Z' where id = ?").run(run.id)
  assert.equal(reclaimExpired(db), 1)

  const expired = getRun(db, run.id)!
  assert.equal(expired.status, 'lease_expired')
  assert.ok(expired.endedAt !== null)
  assert.equal(getActiveRun(db, 'developer'), null)

  for (const id of [first.id, second.id]) {
    const card = getCard(db, id)!
    assert.equal(card.status, 'ready')
    assert.equal(card.holder, null)
    assert.equal(card.runId, null)
  }
  assert.equal(reclaimExpired(db), 0)

  // Явное «сейчас» тоже работает: забег с lease в будущем не просрочен.
  const future = startRun(db, { executorId: 'developer', cardIds: [first.id], actor: 'developer' })
  assert.equal(reclaimExpired(db, new Date()), 0)
  assert.equal(
    reclaimExpired(db, new Date(Date.now() + 3 * 60 * 60 * 1000)),
    1,
  )
  assert.equal(getRun(db, future.id)!.status, 'lease_expired')
})

test('reclaimExpired подсказывает touch в событии', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = task(db, { position: 1 })
  const run = startRun(db, {
    executorId: 'developer',
    cardIds: [card.id],
    actor: 'developer',
  })
  db.prepare("update runs set lease_until = '2000-01-01T00:00:00.000Z' where id = ?").run(run.id)

  reclaimExpired(db)

  const event = listEvents(db, run.id).at(-1)!
  assert.equal(event.type, 'run.lease_expired')
  assert.match(String(event.note), /touch/)
})

test('run note копит историю проходов, а не затирает', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = task(db, { position: 1 })
  const run = startRun(db, {
    executorId: 'developer',
    cardIds: [card.id],
    actor: 'developer',
  })

  noteRun(db, { runId: run.id, text: 'первый проход', actor: 'reviewer' })
  noteRun(db, { runId: run.id, text: 'второй проход', actor: 'reviewer' })

  assert.deepEqual(
    listRunNotes(db, run.id).map((note) => note.text),
    ['первый проход', 'второй проход'],
  )
  assert.equal(getRun(db, run.id)!.note, 'второй проход')

  const listed = listRuns(db).find((item) => item.id === run.id)!
  assert.deepEqual(
    listed.notes?.map((note) => note.text),
    ['первый проход', 'второй проход'],
  )
})

test('startRun сохраняет reviewMode забега', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'ready', position: 1 })

  const run = startRun(db, {
    executorId: 'developer',
    cardIds: [card.id],
    actor: 'developer',
    reviewMode: 'subagent',
  })

  assert.equal(run.reviewMode, 'subagent')
  assert.equal(listRuns(db)[0].reviewMode, 'subagent')
})

test('finishCard.forceReview ставит review даже при review_required=false', (t) => {
  const { db, root } = board(t)
  const forced = seedCard(db, {
    phase: 'task',
    status: 'in_progress',
    holder: 'developer',
    needsMerge: false,
  })
  const plain = seedCard(db, {
    phase: 'task',
    status: 'in_progress',
    holder: 'developer',
    needsMerge: false,
  })

  const forcedCard = finishCard(db, {
    id: forced.id,
    actor: 'developer',
    summary: 'готово',
    root,
    forceReview: true,
  })
  const plainCard = finishCard(db, {
    id: plain.id,
    actor: 'developer',
    summary: 'готово',
    root,
  })

  assert.equal(forcedCard.status, 'review')
  assert.equal(plainCard.status, 'done')
})

test('endRun с reviewMode переносит done-карточки в post-hoc review', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const run = startRun(db, {
    executorId: 'developer',
    cardIds: [card.id],
    actor: 'developer',
    reviewMode: 'none',
  })

  db.prepare(
    "update cards set status = 'done', done_at = '2026-01-01', summary = 'ok', merge_commit = 'abc', in_dev = 1 where id = ?",
  ).run(card.id)
  db.prepare("update run_cards set status = 'done' where run_id = ? and card_id = ?").run(
    run.id,
    card.id,
  )

  const ended = endRun(db, {
    executorId: 'developer',
    actor: 'developer',
    reviewMode: 'subagent',
  })
  const after = getCard(db, card.id)!

  assert.equal(ended.review, true)
  assert.equal(ended.reviewMode, 'subagent')
  assert.equal(after.status, 'review')
  assert.equal(after.mergeCommit, 'abc')
  assert.equal(after.summary, 'ok')
  assert.equal(listRunCards(db, run.id)[0].status, 'review')
})

test('run end не переоткрывает уже отревьюенную done-карточку', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const run = startRun(db, {
    executorId: 'developer',
    cardIds: [card.id],
    actor: 'developer',
    reviewMode: 'subagent',
  })

  db.prepare("update cards set status = 'review', holder = 'developer' where id = ?").run(card.id)
  db.prepare("update run_cards set status = 'review' where run_id = ? and card_id = ?").run(
    run.id,
    card.id,
  )

  submitVerdict(db, {
    cardId: card.id,
    reviewer: 'review',
    verdict: 'done',
    planCompliance: 'done',
    mode: 'subagent',
  })
  assert.equal(getCard(db, card.id)!.status, 'done')

  endRun(db, { executorId: 'developer', actor: 'developer', reviewMode: 'subagent' })
  assert.equal(getCard(db, card.id)!.status, 'done')
  assert.equal(listRunCards(db, run.id)[0].status, 'reviewed')
})

test('reclaimExpired возвращает просроченную shaping-карточку в new', (t) => {
  const { db } = board(t)
  const card = seedCard(db, {
    phase: 'request',
    status: 'shaping',
    holder: 'developer',
    leaseUntil: '2000-01-01T00:00:00.000Z',
  })

  assert.equal(reclaimExpired(db), 1)

  const after = getCard(db, card.id)!
  assert.equal(after.status, 'new')
  assert.equal(after.holder, null)
  assert.equal(after.leaseUntil, null)

  const event = listEvents(db, card.id).at(-1)!
  assert.equal(event.type, 'card.lease_expired')
  assert.equal(event.actor, 'system')
  assert.equal(reclaimExpired(db), 0)
})

test('suggestVariantRuns: три варианта, общий порядок по позиции, без пересечений', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'dev', skills: ['dev'], runSize: 3 })

  const request = seedCard(db, { phase: 'request', status: 'new', position: 1, tags: ['new'] })
  const fresh = seedCard(db, { phase: 'task', status: 'ready', position: 2, tags: ['new'] })
  const better = seedCard(db, { phase: 'task', status: 'ready', position: 3, tags: ['improve'] })
  const fix1 = seedCard(db, { phase: 'task', status: 'ready', position: 4, tags: ['review'] })
  const fix2 = seedCard(db, { phase: 'task', status: 'ready', position: 5, tags: ['review'] })

  const runs = suggestVariantRuns(db, 'dev')
  assert.deepEqual(runs.map((run) => run.tag), ['new', 'improve', 'review'])
  assert.deepEqual(runs[0].cards.map((card) => card.id), [request.id, fresh.id])
  assert.deepEqual(runs[1].cards.map((card) => card.id), [better.id])
  assert.deepEqual(runs[2].cards.map((card) => card.id), [fix1.id, fix2.id])
  assert.equal(new Set(runs.flatMap((run) => run.cards.map((card) => card.id))).size, 5)
})

test('suggestVariantRuns не берёт waiting с внешней зависимостью', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'dev', skills: ['dev'] })
  const blocker = seedCard(db, { phase: 'task', status: 'ready', position: 1, tags: ['improve'] })
  const waiting = seedCard(db, { phase: 'task', status: 'waiting', position: 2, tags: ['new'] })
  addDep(db, waiting.id, blocker.id, 'owner')

  const runs = suggestVariantRuns(db, 'dev')
  assert.equal(runs.some((run) => run.cards.some((card) => card.id === waiting.id)), false)
})

test('suggestVariantRuns: карточка без позиции — после позиционной, бронь ставит позицию', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'dev', skills: ['dev'], runSize: 3 })
  const queued = seedCard(db, {
    phase: 'task',
    status: 'ready',
    position: 1,
    importance: 1,
    urgency: 1,
    tags: ['new'],
  })
  const loose = seedCard(db, {
    phase: 'task',
    status: 'ready',
    importance: 3,
    urgency: 3,
    tags: ['new'],
  })

  const runs = suggestVariantRuns(db, 'dev')
  assert.deepEqual(
    runs.find((run) => run.tag === 'new')!.cards.map((card) => card.id),
    [queued.id, loose.id],
  )

  startRun(db, { executorId: 'dev', cardIds: [queued.id, loose.id], actor: 'dev' })
  const booked = getCard(db, loose.id)!
  assert.equal(booked.status, 'booked')
  assert.ok(booked.position)
})

test('startRun принимает запрос как planned и заполняет run_id', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'dev', skills: ['dev'] })
  const req = seedCard(db, { phase: 'request', status: 'new', tags: ['new'] })

  const run = startRun(db, { executorId: 'dev', cardIds: [req.id], actor: 'dev' })
  const card = getCard(db, req.id)!
  assert.equal(card.status, 'new')
  assert.equal(card.runId, run.id)
  assert.equal(listRunCards(db, run.id)[0].status, 'planned')
  assert.equal(nextCard(db, { executorId: 'dev' })?.id, req.id)
})

test('block и ответ возвращают planned-запрос в run next', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'dev', skills: ['dev'] })
  const req = seedCard(db, { phase: 'request', status: 'new' })
  const run = startRun(db, { executorId: 'dev', cardIds: [req.id], actor: 'dev' })

  const question = ask(db, { cardId: req.id, author: 'dev', text: '?' })
  blockCard(db, { id: req.id, actor: 'dev', question: true })
  assert.equal(listRunCards(db, run.id)[0].status, 'waiting')
  assert.equal(nextCard(db, { executorId: 'dev' }), null)

  answer(db, { cardId: req.id, questionId: question.id, actor: 'owner', text: 'ok' })
  resumeAfterAnswer(db, req.id, 'owner')
  assert.equal(nextCard(db, { executorId: 'dev' })?.id, req.id)
})

test('endRun возвращает planned в request и очищает run_id', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'dev', skills: ['dev'] })
  const req = seedCard(db, { phase: 'request', status: 'new' })
  const run = startRun(db, { executorId: 'dev', cardIds: [req.id], actor: 'dev' })

  endRun(db, { executorId: 'dev', actor: 'dev', review: false })
  const card = getCard(db, req.id)!
  assert.equal(card.status, 'new')
  assert.equal(card.runId, null)
  assert.equal(listRunCards(db, run.id)[0].status, 'dropped')
})

test('отвеченный planned-запрос встаёт в голову очереди', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'dev', skills: ['dev'] })
  const first = seedCard(db, { phase: 'request', status: 'new' })
  const second = seedCard(db, { phase: 'request', status: 'new' })
  const run = startRun(db, { executorId: 'dev', cardIds: [first.id, second.id], actor: 'dev' })

  const question = ask(db, { cardId: second.id, author: 'dev', text: '?' })
  blockCard(db, { id: second.id, actor: 'dev', question: true })
  assert.equal(nextCard(db, { executorId: 'dev' })?.id, first.id)

  answer(db, { cardId: second.id, questionId: question.id, actor: 'owner', text: 'ok' })
  resumeAfterAnswer(db, second.id, 'owner')
  assert.equal(nextCard(db, { executorId: 'dev' })?.id, second.id)
  assert.equal(listRunCards(db, run.id)[0].cardId, second.id)
  assert.deepEqual(
    listRunCards(db, run.id).map((row) => row.position),
    [1, 2],
  )
})

test('planned-запрос с открытым вопросом пропускается', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'dev', skills: ['dev'] })
  const first = seedCard(db, { phase: 'request', status: 'new' })
  const second = seedCard(db, { phase: 'request', status: 'new' })
  startRun(db, { executorId: 'dev', cardIds: [first.id, second.id], actor: 'dev' })

  ask(db, { cardId: first.id, author: 'dev', text: '?' })
  assert.equal(nextCard(db, { executorId: 'dev' })?.id, second.id)
})

test('истёкший lease одиночной карточки без забега возвращает её в очередь', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  editCard(db, { id: card.id, actor: 'owner', patch: { needsMerge: false } })

  takeCard(db, { id: card.id, actor: 'developer', root: '' })
  db.prepare('update cards set lease_until = ? where id = ?').run('2020-01-01T00:00:00.000Z', card.id)

  const count = reclaimExpired(db, new Date('2020-01-02T00:00:00.000Z'))
  assert.equal(count, 1)

  const after = getCard(db, card.id)!
  assert.equal(after.status, 'ready')
  assert.equal(after.holder, null)
  assert.equal(after.leaseUntil, null)
  assert.ok(listEvents(db, card.id).some((event) => event.type === 'card.lease_expired'))
})

test('забег растёт после старта: на старте не больше 3, add без лимита', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const cards = [1, 2, 3, 4, 5].map((position) => task(db, { position }))

  assert.throws(
    () =>
      startRun(db, {
        executorId: 'developer',
        cardIds: cards.map((card) => card.id),
        actor: 'developer',
      }),
    /на старте не больше 3/,
  )

  const run = startRun(db, {
    executorId: 'developer',
    cardIds: cards.slice(0, 3).map((card) => card.id),
    actor: 'developer',
  })
  addToRun(db, { executorId: 'developer', cardId: cards[3].id, actor: 'developer' })
  addToRun(db, { executorId: 'developer', cardId: cards[4].id, actor: 'developer' })

  const rows = listRunCards(db, run.id)
  assert.equal(rows.length, 5)
  assert.deepEqual(
    rows.map((row) => row.cardId),
    cards.map((card) => card.id),
  )
  assert.equal(nextCard(db, { executorId: 'developer' })?.id, cards[0].id)
})

test('waiting-карточку снимают с забега и возвращают после снятия причины', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = task(db, { position: 1 })
  const run = startRun(db, { executorId: 'developer', cardIds: [card.id], actor: 'developer' })

  blockCard(db, { id: card.id, actor: 'developer', reason: 'нужен доступ' })

  assert.equal(listRunCards(db, run.id).find((row) => row.cardId === card.id)!.status, 'dropped')
  assert.equal(getCard(db, card.id)!.status, 'waiting')
  assert.equal(getCard(db, card.id)!.runId, null)

  const resumed = unblockCard(db, { id: card.id, actor: 'developer' })
  assert.equal(resumed.status, 'ready')
  addToRun(db, { executorId: 'developer', cardId: card.id, actor: 'developer' })
  assert.equal(listRunCards(db, run.id).find((row) => row.cardId === card.id)!.status, 'booked')

  // карточку в работе снимать по-прежнему нельзя
  const { db: other } = board(t)
  seedExecutor(other, { id: 'developer', skills: ['dev'] })
  const busy = task(other, { position: 1 })
  editCard(other, { id: busy.id, actor: 'owner', patch: { needsMerge: false } })
  startRun(other, { executorId: 'developer', cardIds: [busy.id], actor: 'developer' })
  takeCard(other, { id: busy.id, actor: 'developer', root: '' })
  assert.throws(
    () => dropFromRun(other, { executorId: 'developer', cardId: busy.id, actor: 'developer' }),
    /в работе/,
  )
})

test('suggestVariantRuns берёт запросы по позиции', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const later = seedCard(db, { phase: 'request', status: 'new', title: 'B', tags: ['new'] })
  const next = seedCard(db, { phase: 'request', status: 'new', title: 'A', tags: ['new'] })
  db.prepare('update cards set position = 1 where id = ?').run(next.id)

  const suggestion = suggestVariantRuns(db, 'developer').find((run) => run.tag === 'new')
  assert.ok(suggestion)
  assert.equal(suggestion!.cards[0].id, next.id)
  assert.equal(suggestion!.cards.some((card) => card.id === later.id), true)
})

test('run add возвращает карточку после block → answer → resumeAfterAnswer', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = task(db, { position: 1 })
  editCard(db, { id: card.id, actor: 'owner', patch: { needsMerge: false } })
  db.prepare('update cards set approved_at = ? where id = ?').run(new Date().toISOString(), card.id)

  const run = startRun(db, { executorId: 'developer', cardIds: [card.id], actor: 'developer' })
  const question = ask(db, { cardId: card.id, author: 'developer', text: '?' })
  blockCard(db, { id: card.id, actor: 'developer', question: true })

  answer(db, { cardId: card.id, questionId: question.id, text: 'ok', actor: 'owner' })
  resumeAfterAnswer(db, card.id, 'developer')

  addToRun(db, { executorId: 'developer', cardId: card.id, actor: 'developer' })
  assert.equal(listRunCards(db, run.id).find((row) => row.cardId === card.id)!.status, 'booked')
})

test('suggestVariantRuns: задача с меньшей позицией идёт раньше запроса', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'dev', skills: ['dev'], runSize: 3 })
  const task = seedCard(db, { phase: 'task', status: 'ready', position: 1, tags: ['new'] })
  const request = seedCard(db, { phase: 'request', status: 'new', position: 2, tags: ['new'] })

  const [run] = suggestVariantRuns(db, 'dev')
  assert.deepEqual(run.cards.map((card) => card.id), [task.id, request.id])
})

test('suggestVariantRuns: две карточки без позиции — по score и дате', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'], runSize: 3 })
  const low = seedCard(db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    importance: 1,
    urgency: 1,
    tags: ['new'],
  })
  const high = seedCard(db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    importance: 3,
    urgency: 3,
    tags: ['new'],
  })

  const [run] = suggestVariantRuns(db, 'developer')
  assert.deepEqual(run.cards.map((card) => card.id), [high.id, low.id])
})

test('run add ставит позицию карточке без позиции', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const first = seedCard(db, { phase: 'task', status: 'ready', skill: 'dev', position: 1 })
  const loose = seedCard(db, { phase: 'task', status: 'ready', skill: 'dev' })
  const run = startRun(db, {
    executorId: 'developer',
    cardIds: [first.id],
    actor: 'developer',
  })

  addToRun(db, { executorId: 'developer', cardId: loose.id, actor: 'developer' })

  assert.equal(getCard(db, loose.id)!.status, 'booked')
  assert.ok(getCard(db, loose.id)!.position)
  assert.equal(listRunCards(db, run.id).length, 2)
})

test('owner-карточку нельзя взять в забег', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const ownerCard = seedCard(db, {
    phase: 'task',
    status: 'ready',
    skill: 'owner',
    position: 1,
  })
  const devCard = seedCard(db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    position: 2,
  })

  assert.throws(
    () => startRun(db, { executorId: 'owner', cardIds: [ownerCard.id], actor: 'owner' }),
    /owner-карточка/,
  )
  assert.throws(
    () =>
      startRun(db, { executorId: 'developer', cardIds: [ownerCard.id], actor: 'developer' }),
    /owner-карточка/,
  )
  assert.equal(getCard(db, ownerCard.id)!.status, 'ready')

  // Обычная карточка тем же исполнителем берётся: проверка не блокирует всё подряд.
  startRun(db, { executorId: 'developer', cardIds: [devCard.id], actor: 'developer' })
  assert.equal(getCard(db, devCard.id)!.status, 'booked')
})
