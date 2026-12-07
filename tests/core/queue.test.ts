import test from 'node:test'
import assert from 'node:assert/strict'
import type { DatabaseSync } from 'node:sqlite'
import { editCard, getCard } from '../../src/core/cards.ts'
import {
  bubbleAfterLeave,
  ensureSkillQueues,
  insertIntoQueue,
  listQueue,
  moveCard,
  reorderQueue,
  restoreQueuePosition,
  score,
} from '../../src/core/queue.ts'
import type { Card, CardPhase, CardStatus } from '../../src/core/types.ts'
import { makeBoard, seedCard } from '../helpers/board.ts'

type Board = ReturnType<typeof makeBoard>

function board(t: { after: (fn: () => void) => void }): Board {
  const fixture = makeBoard()
  t.after(fixture.close)
  return fixture
}

/** Задача с оценкой: важность и срочность задают score = importance × urgency. */
function task(
  db: DatabaseSync,
  input: {
    importance?: number | null
    urgency?: number | null
    status?: CardStatus
    phase?: CardPhase
    position?: number | null
    group?: string
    skill?: string
    holder?: string
  } = {},
): Card {
  const card = seedCard(db, {
    phase: input.phase ?? 'task',
    status: input.status ?? 'ready',
    importance: input.importance ?? 0,
    urgency: input.urgency ?? 0,
    position: input.position,
    group: input.group,
    skill: input.skill,
  })
  if (input.holder !== undefined) {
    db.prepare('update cards set holder = ? where id = ?').run(input.holder, card.id)
    return getCard(db, card.id)!
  }
  return card
}

const ids = (cards: Card[]): string[] => cards.map((card) => card.id)
const positions = (cards: Card[]): Array<number | null> => cards.map((card) => card.position)

test('оценка — importance × urgency, пустые оценки считаются нулём', (t) => {
  const { db } = board(t)

  const high = task(db, { importance: 3, urgency: 3 })
  const low = task(db, { importance: 1, urgency: 1 })
  const zero = task(db, { importance: 0, urgency: 3 })
  const empty = seedCard(db)

  assert.equal(score(high), 9)
  assert.equal(score(low), 1)
  assert.equal(score(zero), 0)
  assert.equal(score(empty), 0)
})

test('вставка ставит карточки по оценке и нумерует позиции с 1', (t) => {
  const { db } = board(t)
  const low = task(db, { importance: 1, urgency: 1 }) // 1
  const high = task(db, { importance: 3, urgency: 3 }) // 9
  const mid = task(db, { importance: 2, urgency: 2 }) // 4

  insertIntoQueue(db, low.id)
  insertIntoQueue(db, high.id)
  insertIntoQueue(db, mid.id)

  const queue = listQueue(db)
  assert.deepEqual(ids(queue), [high.id, mid.id, low.id])
  assert.deepEqual(positions(queue), [1, 2, 3])
})

test('равные оценки встают после всех равных, то есть в конец группы', (t) => {
  const { db } = board(t)
  const first = task(db, { importance: 2, urgency: 2 })
  const second = task(db, { importance: 1, urgency: 4 })
  const third = task(db, { importance: 2, urgency: 2 })

  insertIntoQueue(db, first.id)
  insertIntoQueue(db, second.id)
  insertIntoQueue(db, third.id)

  assert.deepEqual(ids(listQueue(db)), [first.id, second.id, third.id])
})

test('карточка с наибольшей оценкой встаёт в начало, повторная вставка — no-op', (t) => {
  const { db } = board(t)
  const low = task(db, { importance: 1, urgency: 1 })
  const best = task(db, { importance: 3, urgency: 3 })

  insertIntoQueue(db, low.id)
  insertIntoQueue(db, best.id)

  assert.deepEqual(ids(listQueue(db)), [best.id, low.id])

  insertIntoQueue(db, best.id)
  assert.deepEqual(ids(listQueue(db)), [best.id, low.id])
  assert.deepEqual(positions(listQueue(db)), [1, 2])
})

test('в очередь ставятся задачи, запросы и approval; done — нет', (t) => {
  const { db } = board(t)
  const request = task(db, { phase: 'request', status: 'new' })
  const approval = task(db, { phase: 'task', status: 'approval' })
  const done = task(db, { phase: 'task', status: 'done' })

  assert.throws(() => insertIntoQueue(db, 'UI-999'), /не найдена/)
  assert.equal(insertIntoQueue(db, request.id), undefined)
  assert.equal(listQueue(db, {}, 'request').length, 1)
  assert.equal(insertIntoQueue(db, approval.id), undefined)
  assert.ok(listQueue(db).some((card) => card.id === approval.id))
  assert.throws(() => insertIntoQueue(db, done.id), /new или shaping|waiting или ready|approval|acceptance/)
  assert.equal(listQueue(db).length, 2)
})

test('listQueue показывает запросы, задачи и approval; waiting и done — нет', (t) => {
  const { db } = board(t)
  const visible: CardStatus[] = ['ready', 'booked', 'in_progress', 'review', 'approval', 'acceptance']
  const queue = visible.map((status, index) =>
    task(db, { status, position: index + 1, importance: 1, urgency: 1 }),
  )
  const waiting = task(db, { status: 'waiting', position: 7, importance: 1, urgency: 1 })
  const request = task(db, { phase: 'request', status: 'new', position: 8 })
  queue.push(request)

  const hidden = [
    task(db, { phase: 'task', status: 'done', position: 9 }),
    task(db, { phase: 'task', status: 'cancelled', position: 10 }),
  ]

  const listed = ids(listQueue(db))
  assert.deepEqual(listed, ids(queue))
  assert.ok(!listed.includes(waiting.id))
  for (const card of hidden) assert.ok(!listed.includes(card.id), card.id)
  assert.equal(listQueue(db, { status: ['done'] }).length, 0)
})

test('moveCard переставляет наверх, вниз и перед карточкой, позиции перенумерованы', (t) => {
  const { db } = board(t)
  const a = task(db, { importance: 3, urgency: 3 })
  const b = task(db, { importance: 2, urgency: 3 })
  const c = task(db, { importance: 1, urgency: 3 })
  const d = task(db, { importance: 0, urgency: 3 })
  for (const card of [a, b, c, d]) insertIntoQueue(db, card.id)
  assert.deepEqual(ids(listQueue(db)), [a.id, b.id, c.id, d.id])

  moveCard(db, d.id, { top: true })
  assert.deepEqual(ids(listQueue(db)), [d.id, a.id, b.id, c.id])
  assert.deepEqual(positions(listQueue(db)), [1, 2, 3, 4])

  moveCard(db, d.id, { bottom: true })
  assert.deepEqual(ids(listQueue(db)), [a.id, b.id, c.id, d.id])

  moveCard(db, d.id, { before: b.id })
  assert.deepEqual(ids(listQueue(db)), [a.id, d.id, b.id, c.id])
  assert.deepEqual(positions(listQueue(db)), [1, 2, 3, 4])

  moveCard(db, c.id, { before: a.id })
  assert.deepEqual(ids(listQueue(db)), [c.id, a.id, d.id, b.id])
})

test('moveCard отказывает вне очереди, без цели и с чужой целью', (t) => {
  const { db } = board(t)
  const queued = task(db, { importance: 2, urgency: 2 })
  insertIntoQueue(db, queued.id)

  const approval = task(db, { status: 'approval' })
  assert.throws(() => moveCard(db, approval.id, { top: true }), /не в очереди/)
  assert.throws(() => moveCard(db, 'UI-999', { top: true }), /не найдена/)
  assert.throws(() => moveCard(db, queued.id, {}), /--before|--top|--bottom/)
  assert.throws(() => moveCard(db, queued.id, { top: true, bottom: true }), /одно/)
  assert.throws(() => moveCard(db, queued.id, { before: 'UI-999' }), /не найдена/)
  assert.throws(() => moveCard(db, queued.id, { before: approval.id }), /не в очереди/)
})

test('reorderQueue сохраняет ручной порядок и нумерует 1..N', (t) => {
  const { db } = board(t)
  const x = task(db, { importance: 2, urgency: 2 }) // 4
  const y = task(db, { importance: 2, urgency: 2 }) // 4
  const z = task(db, { importance: 3, urgency: 3 }) // 9

  insertIntoQueue(db, x.id)
  insertIntoQueue(db, y.id)
  insertIntoQueue(db, z.id)
  assert.deepEqual(ids(listQueue(db)), [z.id, x.id, y.id])

  moveCard(db, y.id, { top: true })
  assert.deepEqual(ids(listQueue(db)), [y.id, z.id, x.id])

  reorderQueue(db)
  assert.deepEqual(ids(listQueue(db)), [y.id, z.id, x.id])
  assert.deepEqual(positions(listQueue(db)), [1, 2, 3])
})

test('listQueue фильтрует по статусу, группе, навыку, держателю и лимиту', (t) => {
  const { db } = board(t)
  const ui = task(db, { importance: 3, urgency: 3, holder: 'developer' })
  const uiWaiting = task(db, { status: 'waiting', importance: 2, urgency: 2, group: 'UI' })
  const im = task(db, {
    importance: 1,
    urgency: 3,
    group: 'IM',
    skill: 'marketing',
    holder: 'marketer',
  })

  insertIntoQueue(db, ui.id)
  insertIntoQueue(db, uiWaiting.id)
  insertIntoQueue(db, im.id)

  assert.deepEqual(ids(listQueue(db, { group: 'UI' })), [ui.id])
  assert.ok(!ids(listQueue(db, { group: 'UI' })).includes(uiWaiting.id))
  assert.deepEqual(ids(listQueue(db, { skill: 'marketing' })), [im.id])
  assert.deepEqual(ids(listQueue(db, { holder: 'developer' })), [ui.id])
  assert.deepEqual(ids(listQueue(db, { status: ['waiting'] })), [])
  assert.deepEqual(ids(listQueue(db, { limit: 2 })), [ui.id, im.id])
  assert.deepEqual(ids(listQueue(db, { limit: 0 })), [])
  assert.deepEqual(ids(listQueue(db, { status: [] })), [])
})

test('запросы в общей очереди: вставка, move и отдельные позиции', (t) => {
  const { db } = board(t)
  const low = task(db, { phase: 'request', status: 'new', importance: 1, urgency: 1 })
  const high = task(db, { phase: 'request', status: 'new', importance: 3, urgency: 3 })
  const mid = task(db, { phase: 'request', status: 'new', importance: 2, urgency: 2 })

  insertIntoQueue(db, low.id)
  insertIntoQueue(db, high.id)
  insertIntoQueue(db, mid.id)

  assert.deepEqual(ids(listQueue(db, {}, 'request')), [high.id, mid.id, low.id])

  moveCard(db, low.id, { top: true })
  assert.deepEqual(ids(listQueue(db, {}, 'request')), [low.id, high.id, mid.id])
  assert.equal(listQueue(db).length, 3)

  const deferred = task(db, { phase: 'request', status: 'new', importance: 3, urgency: 3 })
  insertIntoQueue(db, deferred.id)
  db.prepare("update cards set status = 'deferred', position = null where id = ?").run(deferred.id)
  assert.equal(listQueue(db, {}, 'request').some((card) => card.id === deferred.id), false)
})

test('waiting без позиции не попадает в очередь', (t) => {
  const { db } = board(t)
  const waiting = task(db, { status: 'waiting', position: null })
  const ready = task(db, { position: 1 })

  assert.deepEqual(listQueue(db).map((card) => card.id), [ready.id])
  assert.equal(getCard(db, waiting.id)!.position, null)
})

test('--before ниже увеличивает демона, выше — нет', (t) => {
  const { db } = board(t)
  const first = task(db, { skill: 'dev', position: 1 })
  const second = task(db, { skill: 'dev', position: 2 })
  const third = task(db, { skill: 'dev', position: 3 })

  moveCard(db, third.id, { before: first.id })
  assert.equal(getCard(db, third.id)!.demons, 0)
  assert.deepEqual(
    listQueue(db, { class: 'dev' }).map((card) => card.id),
    [third.id, first.id, second.id],
  )

  moveCard(db, third.id, { before: second.id })
  assert.equal(getCard(db, third.id)!.demons, 1)
  assert.deepEqual(
    listQueue(db, { class: 'dev' }).map((card) => card.id),
    [first.id, third.id, second.id],
  )
})

test('демон растёт только при ручном понижении', (t) => {
  const { db } = board(t)
  const first = task(db, { position: 1 })
  const second = task(db, { position: 2 })
  const third = task(db, { position: 3 })

  moveCard(db, first.id, { bottom: true })
  assert.equal(getCard(db, first.id)!.demons, 1)

  moveCard(db, first.id, { top: true })
  assert.equal(getCard(db, first.id)!.demons, 1)

  moveCard(db, second.id, { bottom: true })
  assert.equal(getCard(db, second.id)!.demons, 1)
  assert.equal(getCard(db, third.id)!.demons, 0)
})

test('owner-очередь: move внутри класса, исполнители не сдвигаются', (t) => {
  const { db } = board(t)
  const first = task(db, { skill: 'owner', position: 1 })
  const second = task(db, { skill: 'owner', position: 2 })
  const dev = task(db, { position: 1 })

  moveCard(db, first.id, { bottom: true })
  assert.deepEqual(listQueue(db, { class: 'owner' }).map((card) => card.id), [second.id, first.id])
  assert.deepEqual(listQueue(db, { class: 'dev' }).map((card) => card.id), [dev.id])
  assert.equal(listQueue(db, { class: 'owner' })[0].position, 1)
  assert.equal(listQueue(db, { class: 'owner' })[1].position, 2)
})

test('owner-очередь: --before через классы даёт ошибку', (t) => {
  const { db } = board(t)
  const owner = task(db, { skill: 'owner', position: 1 })
  const dev = task(db, { position: 1 })

  assert.throws(() => moveCard(db, dev.id, { before: owner.id }), /разных очередях/)
})

test('owner-очередь: insert ставит в конец, reorder нумерует оба класса', (t) => {
  const { db } = board(t)
  const first = task(db, { skill: 'owner', position: 1 })
  const second = task(db, { skill: 'owner', position: null, importance: 3, urgency: 3 })
  const dev = task(db, { position: 1 })

  insertIntoQueue(db, second.id)
  assert.deepEqual(listQueue(db, { class: 'owner' }).map((card) => card.id), [first.id, second.id])

  reorderQueue(db)
  assert.deepEqual(listQueue(db, { class: 'owner' }).map((card) => card.position), [1, 2])
  assert.deepEqual(listQueue(db, { class: 'dev' }).map((card) => card.position), [1])
  assert.equal(getCard(db, dev.id)!.position, 1)
})

test('owner-карточка не ставится в очередь запросов', (t) => {
  const { db } = board(t)
  const owner = task(db, { phase: 'request', status: 'new', skill: 'owner' })

  insertIntoQueue(db, owner.id)
  assert.equal(getCard(db, owner.id)!.position, null)
  assert.equal(listQueue(db, { class: 'dev' }, 'request').length, 0)
})

test('смена навыка на owner переносит карточку в owner-очередь', (t) => {
  const { db } = board(t)
  const card = task(db, { phase: 'request', status: 'new', importance: 2, urgency: 2 })
  insertIntoQueue(db, card.id)
  assert.ok(getCard(db, card.id)!.position)

  editCard(db, { id: card.id, actor: 'owner', patch: { skill: 'owner', needsMerge: false } })
  reorderQueue(db)
  const edited = getCard(db, card.id)!
  assert.ok(edited.position)
  assert.equal(edited.phase, 'task')
  assert.equal(edited.status, 'ready')
  assert.equal(edited.reviewRequired, false)
  assert.equal(listQueue(db, {}, 'request').length, 0)
  assert.deepEqual(
    listQueue(db, { class: 'owner' }).map((item) => item.id),
    [card.id],
  )
})

test('queue reorder нумерует запросы без позиции и идемпотентен', (t) => {
  const { db } = board(t)
  const low = task(db, { phase: 'request', status: 'new', importance: 1, urgency: 1 })
  const high = task(db, { phase: 'request', status: 'new', importance: 3, urgency: 3 })
  const mid = task(db, { phase: 'request', status: 'new', importance: 2, urgency: 2 })
  assert.equal(getCard(db, high.id)!.position, null)

  reorderQueue(db)
  const queue = listQueue(db, {}, 'request')
  assert.deepEqual(queue.map((card) => card.id), [high.id, mid.id, low.id])
  assert.deepEqual(queue.map((card) => card.position), [1, 2, 3])

  reorderQueue(db)
  assert.deepEqual(listQueue(db, {}, 'request').map((card) => card.id), [high.id, mid.id, low.id])

  const approval = task(db, { phase: 'task', status: 'approval' })
  reorderQueue(db)
  assert.equal(getCard(db, approval.id)!.position, 4)
})

test('queue reorder не нумерует owner-запросы', (t) => {
  const { db } = board(t)
  const owner = task(db, { phase: 'request', status: 'new', skill: 'owner', importance: 3, urgency: 3 })
  const normal = task(db, { phase: 'request', status: 'new', importance: 2, urgency: 2 })

  reorderQueue(db)

  assert.equal(getCard(db, owner.id)!.position, null)
  assert.equal(
    listQueue(db, { class: 'dev' }, 'request').some((card) => card.id === owner.id),
    false,
  )
  assert.equal(getCard(db, normal.id)!.position, 1)
})

test('ensureSkillQueues нумерует 1..N внутри навыка для всех статусов очереди', (t) => {
  const { db } = board(t)
  const devReady = task(db, { skill: 'dev', position: 1 })
  const devReview = task(db, { status: 'review', skill: 'dev', position: 5 })
  const devBooked = task(db, { status: 'booked', skill: 'dev', position: 9 })
  const uiReview = task(db, { status: 'review', skill: 'ui', position: 4 })
  const waiting = task(db, { status: 'waiting', skill: 'dev', position: null })

  ensureSkillQueues(db)

  assert.deepEqual(
    listQueue(db, { class: 'dev' }).map((card) => card.position),
    [1, 2, 3],
  )
  assert.deepEqual(
    listQueue(db, { class: 'ui' }).map((card) => card.position),
    [1],
  )
  assert.equal(getCard(db, devReady.id)!.position, 1)
  assert.equal(getCard(db, waiting.id)!.position, null)
  assert.ok(listQueue(db, { class: 'dev' }).some((card) => card.id === devReview.id))
  assert.ok(listQueue(db, { class: 'dev' }).some((card) => card.id === devBooked.id))
  assert.equal(getCard(db, uiReview.id)!.position, 1)
})

test('две очереди навыков независимы: move одного не двигает другой', (t) => {
  const { db } = board(t)
  const devFirst = task(db, { skill: 'dev', position: 1, importance: 3, urgency: 3 })
  const devSecond = task(db, { skill: 'dev', position: 2, importance: 1, urgency: 1 })
  const mktFirst = task(db, { skill: 'marketing', position: 1, importance: 3, urgency: 3 })
  const mktSecond = task(db, { skill: 'marketing', position: 2, importance: 1, urgency: 1 })

  moveCard(db, devSecond.id, { top: true })
  assert.deepEqual(
    listQueue(db, { class: 'dev' }).map((card) => card.id),
    [devSecond.id, devFirst.id],
  )
  assert.deepEqual(
    listQueue(db, { class: 'marketing' }).map((card) => card.id),
    [mktFirst.id, mktSecond.id],
  )

  assert.throws(
    () => moveCard(db, mktFirst.id, { before: devFirst.id }),
    /разных очередях/,
  )

  // Владелец переставляет карточку любого навыка: двигается только эта очередь.
  moveCard(db, mktFirst.id, { bottom: true })
  assert.deepEqual(
    listQueue(db, { class: 'marketing' }).map((card) => card.id),
    [mktSecond.id, mktFirst.id],
  )
  assert.deepEqual(
    listQueue(db, { class: 'marketing' }).map((card) => card.position),
    [1, 2],
  )
  assert.equal(getCard(db, mktFirst.id)!.demons, 1)
  assert.deepEqual(
    listQueue(db, { class: 'dev' }).map((card) => card.id),
    [devSecond.id, devFirst.id],
  )
  assert.deepEqual(
    listQueue(db, { class: 'dev' }).map((card) => card.position),
    [1, 2],
  )
})

test('reorder нумерует каждую очередь навыка отдельно, сохраняя порядок', (t) => {
  const { db } = board(t)
  const devFirst = task(db, { skill: 'dev', position: 1 })
  const devSecond = task(db, { skill: 'dev', position: 2 })
  const mkt = task(db, { skill: 'marketing', position: 7 })

  moveCard(db, devSecond.id, { top: true })
  reorderQueue(db)

  assert.deepEqual(
    listQueue(db, { class: 'dev' }).map((card) => card.id),
    [devSecond.id, devFirst.id],
  )
  assert.deepEqual(
    listQueue(db, { class: 'dev' }).map((card) => card.position),
    [1, 2],
  )
  assert.deepEqual(
    listQueue(db, { class: 'marketing' }).map((card) => card.position),
    [1],
  )
  assert.equal(getCard(db, mkt.id)!.position, 1)
})

test('пузыри: новая задача вниз, огромный пузырь на 4', (t) => {
  const { db } = board(t)
  for (let position = 1; position <= 5; position++) {
    task(db, { skill: 'dev', position, importance: 2, urgency: 2 })
  }

  const normal = task(db, { skill: 'dev', importance: 1, urgency: 1 })
  insertIntoQueue(db, normal.id, { bubble: true })
  assert.equal(getCard(db, normal.id)!.position, 6)

  // 4 × 4 = 16 — ещё не огромный пузырь: высокая оценка, но место в конце.
  const strong = task(db, { skill: 'dev', importance: 4, urgency: 4 })
  insertIntoQueue(db, strong.id, { bubble: true })
  assert.equal(getCard(db, strong.id)!.position, 7)

  const huge = task(db, { skill: 'dev', importance: 4, urgency: 5 })
  insertIntoQueue(db, huge.id, { bubble: true })
  assert.equal(getCard(db, huge.id)!.position, 4)
})

test('пузыри: уход поднимает, демон задерживает', (t) => {
  const { db } = board(t)
  const first = task(db, { skill: 'dev', position: 1 })
  const second = task(db, { skill: 'dev', position: 2 })
  const third = task(db, { skill: 'dev', position: 3 })
  db.prepare('update cards set demons = 1 where id = ?').run(third.id)

  db.prepare("update cards set status = 'done' where id = ?").run(first.id)
  bubbleAfterLeave(db, first)
  assert.equal(getCard(db, second.id)!.position, 1)
  assert.equal(getCard(db, third.id)!.position, 2)

  db.prepare("update cards set status = 'done' where id = ?").run(second.id)
  bubbleAfterLeave(db, second)
  assert.equal(getCard(db, third.id)!.position, 1)
  assert.equal(getCard(db, third.id)!.bubbles, 0)
})

test('пузыри: демон задерживает обгон, первая тройка не переставляется', (t) => {
  const { db } = board(t)
  const first = task(db, { skill: 'dev', position: 1 })
  const protectedCard = task(db, { skill: 'dev', position: 2 })
  const third = task(db, { skill: 'dev', position: 3 })
  const fourth = task(db, { skill: 'dev', position: 4 })
  const fifth = task(db, { skill: 'dev', position: 5 })
  db.prepare('update cards set demons = 1 where id = ?').run(protectedCard.id)

  db.prepare("update cards set status = 'done' where id = ?").run(first.id)
  bubbleAfterLeave(db, first)

  assert.equal(getCard(db, protectedCard.id)!.position, 1)
  assert.equal(getCard(db, third.id)!.position, 2)
  assert.equal(getCard(db, fourth.id)!.position, 3)
  assert.equal(getCard(db, fifth.id)!.position, 4)
})

test('пузыри: демон теряет ровно один шаг, а не падает ниже всех', (t) => {
  const { db } = board(t)
  const first = task(db, { skill: 'dev', position: 1 })
  task(db, { skill: 'dev', position: 2 })
  task(db, { skill: 'dev', position: 3 })
  const demon = task(db, { skill: 'dev', position: 4 })
  task(db, { skill: 'dev', position: 5 })
  const sixth = task(db, { skill: 'dev', position: 6 })
  const seventh = task(db, { skill: 'dev', position: 7 })
  db.prepare('update cards set demons = 1 where id = ?').run(demon.id)

  db.prepare("update cards set status = 'done' where id = ?").run(first.id)
  bubbleAfterLeave(db, first)

  // Демон должен был подняться на 3-е место, но пропустил шаг и остался на 4-м;
  // остальные поднялись на один, а не перепрыгнули его всем хвостом.
  assert.equal(getCard(db, demon.id)!.position, 4)
  assert.equal(getCard(db, sixth.id)!.position, 5)
  assert.equal(getCard(db, seventh.id)!.position, 6)
})

test('пузыри: огромный пузырь входит в первую тройку', (t) => {
  const { db } = board(t)
  const first = task(db, { skill: 'dev', position: 1 })
  task(db, { skill: 'dev', position: 2 })
  task(db, { skill: 'dev', position: 3 })
  task(db, { skill: 'dev', position: 4 })
  const huge = task(db, { skill: 'dev', position: 5, importance: 4, urgency: 5 })

  db.prepare("update cards set status = 'done' where id = ?").run(first.id)
  bubbleAfterLeave(db, first)

  assert.equal(getCard(db, huge.id)!.position, 3)
})

test('возврат на сохранённое место после ревью и приёмки', (t) => {
  const { db } = board(t)
  const first = task(db, { skill: 'dev', position: 1 })
  const target = task(db, { skill: 'dev', position: 2 })
  const third = task(db, { skill: 'dev', position: 3 })
  const fourth = task(db, { skill: 'dev', position: 4 })

  db.prepare("update cards set status = 'review' where id = ?").run(target.id)
  bubbleAfterLeave(db, target)
  assert.equal(getCard(db, third.id)!.position, 2)
  assert.equal(getCard(db, fourth.id)!.position, 3)

  db.prepare("update cards set status = 'ready', position = null where id = ?").run(target.id)
  restoreQueuePosition(db, target.id, 2)

  assert.equal(getCard(db, first.id)!.position, 1)
  assert.equal(getCard(db, target.id)!.position, 2)
  assert.equal(getCard(db, third.id)!.position, 3)
  assert.equal(getCard(db, fourth.id)!.position, 4)
})
