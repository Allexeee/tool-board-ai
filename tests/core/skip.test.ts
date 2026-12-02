import test from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import { buildBacklog } from '../../src/core/backlog.ts'
import { getCard, createCard } from '../../src/core/cards.ts'
import { addDep } from '../../src/core/deps.ts'
import { listEvents } from '../../src/core/events.ts'
import { ownerDone, takeCard } from '../../src/core/lifecycle.ts'
import { listQueue, skipCard } from '../../src/core/queue.ts'
import type { CardStatus } from '../../src/core/types.ts'
import { makeBoard, seedCard, seedExecutor } from '../helpers/board.ts'

type Board = ReturnType<typeof makeBoard>

function board(t: { after: (fn: () => void) => void }): Board {
  const fixture = makeBoard()
  t.after(fixture.close)
  return fixture
}

function task(
  db: DatabaseSync,
  position: number | null,
  status: CardStatus = 'ready',
  extra: { skill?: string; savedPosition?: number | null } = {},
) {
  return seedCard(db, {
    phase: 'task',
    status,
    skill: extra.skill ?? 'dev',
    position,
    savedPosition: extra.savedPosition,
    importance: 1,
    urgency: 1,
  })
}

const queueIds = (db: DatabaseSync, skill = 'dev') =>
  listQueue(db, { class: skill }).map((card) => card.id)

test('пропуск требует непустую причину', (t) => {
  const { db } = board(t)
  const card = task(db, 1)

  assert.throws(
    () => skipCard(db, { id: card.id, actor: 'developer', reason: '   ' }),
    /причин/,
  )
})

test('пропуск уводит в конец, пишет причину и не растит демона', (t) => {
  const { db } = board(t)
  const first = task(db, 1)
  const second = task(db, 2)
  const third = task(db, 3)

  const skipped = skipCard(db, {
    id: first.id,
    actor: 'developer',
    reason: 'сложная задача: сначала мелкие',
  })

  assert.deepEqual(queueIds(db), [second.id, third.id, first.id])
  assert.equal(skipped.skipReason, 'сложная задача: сначала мелкие')
  assert.ok(skipped.skippedAt)
  assert.equal(skipped.position, 3)
  assert.equal(skipped.demons, 0)
  const event = listEvents(db, first.id).find((item) => item.type === 'card.skipped')
  assert.ok(event)
  assert.equal(event.note, 'сложная задача: сначала мелкие')
})

test('пропуск ставит перед указанной карточкой той же очереди', (t) => {
  const { db } = board(t)
  const a = task(db, 1)
  const b = task(db, 2)
  const c = task(db, 3)

  skipCard(db, { id: c.id, actor: 'developer', reason: 'срочно', before: b.id })

  assert.deepEqual(queueIds(db), [a.id, c.id, b.id])
  assert.equal(getCard(db, c.id)!.demons, 0)
})

test('пропуск перед карточкой другого навыка — ошибка', (t) => {
  const { db } = board(t)
  const dev = task(db, 1)
  const other = task(db, 1, 'ready', { skill: 'content' })

  assert.throws(
    () => skipCard(db, { id: dev.id, actor: 'developer', reason: 'x', before: other.id }),
    /очеред/,
  )
})

test('пропуск ждущей карточки только пишет причину и не трогает место', (t) => {
  const { db } = board(t)
  const waiting = task(db, null, 'waiting', { savedPosition: 2 })

  const skipped = skipCard(db, {
    id: waiting.id,
    actor: 'developer',
    reason: 'ждёт владельца',
  })

  assert.equal(skipped.status, 'waiting')
  assert.equal(skipped.position, null)
  assert.equal(skipped.savedPosition, 2)
  assert.equal(skipped.skipReason, 'ждёт владельца')
})

test('пропуск запрещён для карточек в работе, ревью, приёмке и блоке', (t) => {
  const { db } = board(t)
  const statuses: CardStatus[] = ['booked', 'in_progress', 'review', 'acceptance', 'blocked']
  for (const status of statuses) {
    const card = task(db, 1, status)
    assert.throws(
      () => skipCard(db, { id: card.id, actor: 'developer', reason: 'x' }),
      /нельзя|пропус/,
      status,
    )
  }
})

test('пропуск карточки в забеге — ошибка, даже если это запрос', (t) => {
  const { db } = board(t)
  const request = seedCard(db, { phase: 'request', status: 'new', skill: 'dev', position: 1 })
  db.prepare("update cards set run_id = 'RUN-1' where id = ?").run(request.id)

  assert.throws(
    () => skipCard(db, { id: request.id, actor: 'developer', reason: 'x' }),
    /забег/,
  )
})

test('пропуск ждущей карточки в забеге — ошибка', (t) => {
  const { db } = board(t)
  const waiting = task(db, null, 'waiting', { savedPosition: 1 })
  db.prepare("update cards set run_id = 'RUN-1' where id = ?").run(waiting.id)

  assert.throws(
    () => skipCard(db, { id: waiting.id, actor: 'developer', reason: 'x' }),
    /забег/,
  )
})

test('пропуск ждущей карточки с целью — ошибка, только причина', (t) => {
  const { db } = board(t)
  const waiting = task(db, null, 'waiting', { savedPosition: 1 })
  const other = task(db, 1)

  assert.throws(
    () =>
      skipCard(db, {
        id: waiting.id,
        actor: 'developer',
        reason: 'x',
        before: other.id,
      }),
    /только причину|перемещ/,
  )
})

test('причина пропуска ждущей карточки экранируется в бэклоге', (t) => {
  const { db } = board(t)
  const waiting = task(db, null, 'waiting', { savedPosition: 1 })
  skipCard(db, { id: waiting.id, actor: 'developer', reason: 'a | b\nc' })

  const row = buildBacklog(db)
    .skills.flatMap((section) => section.rows)
    .find((item) => item.id === waiting.id)!
  assert.equal(row.note, 'a \\| b c')
})

test('причина пропуска экранируется и при открытой зависимости', (t) => {
  const { db } = board(t)
  const waiting = task(db, null, 'waiting', { savedPosition: 1 })
  const dep = task(db, 1)
  addDep(db, waiting.id, dep.id, 'developer')
  skipCard(db, { id: waiting.id, actor: 'developer', reason: 'a | b\nc' })

  const row = buildBacklog(db)
    .skills.flatMap((section) => section.rows)
    .find((item) => item.id === waiting.id)!
  assert.equal(row.note, `ждёт: ${dep.id} · a \\| b c`)
})

test('пропуск запроса двигает его в очереди', (t) => {
  const { db } = board(t)
  const first = seedCard(db, { phase: 'request', status: 'new', skill: 'dev', position: 1 })
  const second = seedCard(db, { phase: 'request', status: 'shaping', skill: 'dev', position: 2 })

  skipCard(db, { id: first.id, actor: 'developer', reason: 'нужен разбор' })

  assert.deepEqual(queueIds(db), [second.id, first.id])
  assert.equal(getCard(db, first.id)!.status, 'new')
})

test('пропуск карточки без позиции ставит её в конец очереди', (t) => {
  const { db } = board(t)
  const first = task(db, 1)
  const loose = task(db, null)

  skipCard(db, { id: loose.id, actor: 'developer', reason: 'позже' })

  assert.deepEqual(queueIds(db), [first.id, loose.id])
})

test('сценарий владельца: owner-карточка и зависимость возвращают пропущенную', (t) => {
  const { db } = board(t)
  const target = task(db, 1)
  const ownerCard = createCard(db, {
    group: 'UI',
    title: 'Решить по API',
    skill: 'owner',
    author: 'owner',
  })

  addDep(db, target.id, ownerCard.id, 'developer', 'нужно решение владельца')
  assert.equal(getCard(db, target.id)!.status, 'waiting')
  assert.equal(getCard(db, target.id)!.savedPosition, 1)

  const skipped = skipCard(db, {
    id: target.id,
    actor: 'developer',
    reason: `нужно решение владельца: ${ownerCard.id}`,
  })
  assert.equal(skipped.status, 'waiting')
  assert.equal(skipped.position, null)
  assert.equal(skipped.savedPosition, 1)
  assert.equal(skipped.skipReason, `нужно решение владельца: ${ownerCard.id}`)

  ownerDone(db, { id: ownerCard.id, actor: 'owner', summary: 'решено' })
  const back = getCard(db, target.id)!
  assert.equal(back.status, 'ready')
  assert.equal(back.position, 1)
})

test('взятие в работу очищает причину пропуска и не двигает позицию', (t) => {
  const boardFixture = board(t)
  seedExecutor(boardFixture.db)
  const card = seedCard(boardFixture.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    position: 2,
    needsMerge: false,
    skipReason: 'сложная',
    skippedAt: '2026-12-02T00:00:00.000Z',
  })

  const taken = takeCard(boardFixture.db, {
    id: card.id,
    actor: 'developer',
    root: boardFixture.root,
  })

  assert.equal(taken.status, 'in_progress')
  assert.equal(taken.position, 2)
  assert.equal(taken.skipReason, null)
  assert.equal(taken.skippedAt, null)
})
