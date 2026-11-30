import test from 'node:test'
import assert from 'node:assert/strict'
import { getCard, editCard } from '../../src/core/cards.ts'
import { buildBacklog } from '../../src/core/backlog.ts'
import { addDep, refreshReadiness } from '../../src/core/deps.ts'
import { takeCard, submitCard, approveCard, amendCard } from '../../src/core/lifecycle.ts'
import { nowData, renderNow } from '../../src/core/now.ts'
import { ensureSkillQueues, listQueue, moveCard, reorderQueue } from '../../src/core/queue.ts'
import { reclaimExpired, startRun } from '../../src/core/runs.ts'
import { makeBoard, seedCard, seedExecutor } from '../helpers/board.ts'

function ids(cards: Array<{ id: string }>): string[] {
  return cards.map((card) => card.id)
}

test('addDep парковывает waiting: position null, saved_position сохраняется', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })

  const blocker = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const dependent = seedCard(db, { phase: 'task', status: 'ready', position: 2 })
  const other = seedCard(db, { phase: 'task', status: 'ready', position: 3 })

  addDep(db, dependent.id, blocker.id, 'developer')

  const waited = getCard(db, dependent.id)!
  assert.equal(waited.status, 'waiting')
  assert.equal(waited.position, null)
  assert.equal(waited.savedPosition, 2)
  assert.deepEqual(ids(listQueue(db)), [blocker.id, other.id])
  assert.deepEqual(listQueue(db).map((card) => card.position), [1, 2])
})

test('закрытие зависимости возвращает waiting на saved_position', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })

  const blocker = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const dependent = seedCard(db, { phase: 'task', status: 'ready', position: 2 })
  const other = seedCard(db, { phase: 'task', status: 'ready', position: 3 })
  addDep(db, dependent.id, blocker.id, 'developer')

  db.prepare("update cards set status = 'done' where id = ?").run(blocker.id)
  refreshReadiness(db)

  const restored = getCard(db, dependent.id)!
  assert.equal(restored.status, 'ready')
  assert.equal(restored.savedPosition, null)
  assert.equal(restored.position, 1)
  assert.deepEqual(ids(listQueue(db)), [dependent.id, other.id])
})

test('waiting без сохранённой позиции возвращается по score', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })

  const blocker = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const low = seedCard(db, {
    phase: 'task',
    status: 'ready',
    position: 2,
    importance: 1,
    urgency: 1,
  })
  const waiting = seedCard(db, {
    phase: 'task',
    status: 'waiting',
    position: null,
    savedPosition: null,
    importance: 3,
    urgency: 3,
  })
  addDep(db, waiting.id, blocker.id, 'developer')

  db.prepare("update cards set status = 'done' where id = ?").run(blocker.id)
  refreshReadiness(db)

  const restored = getCard(db, waiting.id)!
  assert.equal(restored.status, 'ready')
  assert.equal(restored.savedPosition, null)
  assert.equal(restored.position, 1)
  assert.deepEqual(ids(listQueue(db)), [waiting.id, low.id])
})

test('несколько waiting возвращаются независимо и не ломают очередь', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })

  const blocker = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const first = seedCard(db, { phase: 'task', status: 'ready', position: 2 })
  const second = seedCard(db, { phase: 'task', status: 'ready', position: 3 })
  const tail = seedCard(db, { phase: 'task', status: 'ready', position: 4 })
  addDep(db, first.id, blocker.id, 'developer')
  addDep(db, second.id, blocker.id, 'developer')

  db.prepare("update cards set status = 'done' where id = ?").run(blocker.id)
  refreshReadiness(db)

  assert.equal(getCard(db, first.id)!.position, 1)
  assert.equal(getCard(db, second.id)!.position, 2)
  assert.deepEqual(ids(listQueue(db)), [first.id, second.id, tail.id])
})

test('cancelled с waive_deps закрывает зависимость и возвращает waiting', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })

  const blocker = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const dependent = seedCard(db, { phase: 'task', status: 'ready', position: 2 })
  addDep(db, dependent.id, blocker.id, 'developer')

  db.prepare("update cards set status = 'cancelled', waive_deps = 1 where id = ?").run(blocker.id)
  refreshReadiness(db)

  assert.equal(getCard(db, dependent.id)!.status, 'ready')
})

test('now 3: waiting отдельным блоком, доступная очередь первой', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })

  const ready = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const waiting = seedCard(db, {
    phase: 'task',
    status: 'waiting',
    position: null,
    savedPosition: 1,
  })

  const data = nowData(db, { view: 3, executorId: 'owner' })
  assert.deepEqual(ids(data.queue ?? []), [ready.id])
  assert.deepEqual(ids(data.waiting ?? []), [waiting.id])
  assert.equal(data.moreQueue, 0)

  const text = renderNow(data)
  assert.match(text, /ОЧЕРЕДЬ \(1\)/)
  assert.match(text, /ЖДУТ \(1\)/)
  assert.match(text, /вернётся на 1/)

  const filtered = nowData(db, {
    view: 3,
    executorId: 'owner',
    filters: { group: 'OTHER' },
  })
  assert.deepEqual(filtered.waiting, [])

  const section = buildBacklog(db).skills.find((item) => item.skill === 'dev')!
  assert.deepEqual(ids(section.rows), [ready.id, waiting.id])
})

test('одинаковые saved_position не разворачивают waiting', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })

  const anchor = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const blocker = seedCard(db, { phase: 'task', status: 'ready', position: 2 })
  const first = seedCard(db, { phase: 'task', status: 'ready', position: 3 })
  const second = seedCard(db, { phase: 'task', status: 'ready', position: 4 })
  addDep(db, first.id, blocker.id, 'developer')
  addDep(db, second.id, blocker.id, 'developer')

  db.prepare("update cards set status = 'done' where id = ?").run(blocker.id)
  refreshReadiness(db)

  assert.deepEqual(ids(listQueue(db)), [anchor.id, first.id, second.id])
  assert.deepEqual(
    listQueue(db).map((card) => card.position),
    [1, 2, 3],
  )
})

test('reclaimExpired парковывает waiting и сохраняет место', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })

  const blocker = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const working = seedCard(db, {
    phase: 'task',
    status: 'in_progress',
    holder: 'developer',
    position: 2,
    needsMerge: false,
    leaseUntil: '2000-01-01T00:00:00.000Z',
  })
  addDep(db, working.id, blocker.id, 'developer')
  db.prepare("update cards set status = 'in_progress' where id = ?").run(working.id)

  reclaimExpired(db)

  const expired = getCard(db, working.id)!
  assert.equal(expired.status, 'waiting')
  assert.equal(expired.position, null)
  assert.equal(expired.savedPosition, 2)
  assert.ok(!ids(listQueue(db)).includes(working.id))
})

test('submit без решений и approve парковывают waiting', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })

  const blocker = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const request = seedCard(db, {
    phase: 'request',
    status: 'shaping',
    holder: 'developer',
    position: 2,
    body: 'spec',
    acceptance: ['ok'],
    importance: 2,
    urgency: 2,
    scope: ['src/**'],
  })
  addDep(db, request.id, blocker.id, 'developer')
  const submitted = submitCard(db, {
    id: request.id,
    actor: 'developer',
    noDecisions: true,
  })
  assert.equal(submitted.status, 'waiting')
  assert.equal(submitted.position, null)
  assert.equal(submitted.savedPosition, 2)

  const approval = seedCard(db, {
    phase: 'task',
    status: 'approval',
    position: 3,
  })
  addDep(db, approval.id, blocker.id, 'developer')
  const approved = approveCard(db, { id: approval.id, actor: 'owner' })
  assert.equal(approved.status, 'waiting')
  assert.equal(approved.position, null)
  assert.equal(approved.savedPosition, 3)
})

test('owner-очередь возвращает waiting на сохранённое место', (t) => {
  const { db, close } = makeBoard()
  t.after(close)

  const anchor = seedCard(db, { phase: 'task', status: 'ready', skill: 'owner', position: 1 })
  const waiting = seedCard(db, {
    phase: 'task',
    status: 'waiting',
    skill: 'owner',
    position: null,
    savedPosition: 2,
  })

  refreshReadiness(db)

  const restored = getCard(db, waiting.id)!
  assert.equal(restored.status, 'ready')
  assert.equal(restored.position, 2)
  assert.deepEqual(ids(listQueue(db, { class: 'owner' })), [anchor.id, waiting.id])
})

test('одинаковые saved_position разных навыков не сдвигают друг друга', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })

  const blocker = seedCard(db, { phase: 'task', status: 'ready', skill: 'owner', position: 1 })
  const devAnchor = seedCard(db, { phase: 'task', status: 'ready', skill: 'dev', position: 1 })
  const devWaiting = seedCard(db, { phase: 'task', status: 'ready', skill: 'dev', position: 2 })
  const marketingAnchor = seedCard(db, { phase: 'task', status: 'ready', skill: 'marketing', position: 1 })
  const marketingWaiting = seedCard(db, { phase: 'task', status: 'ready', skill: 'marketing', position: 2 })
  const marketingOther = seedCard(db, { phase: 'task', status: 'ready', skill: 'marketing', position: 3 })
  addDep(db, devWaiting.id, blocker.id, 'developer')
  addDep(db, marketingWaiting.id, blocker.id, 'developer')

  db.prepare("update cards set status = 'done' where id = ?").run(blocker.id)
  refreshReadiness(db)

  assert.equal(getCard(db, devWaiting.id)!.position, 2)
  assert.equal(getCard(db, marketingWaiting.id)!.position, 2)
  assert.deepEqual(ids(listQueue(db, { class: 'dev' })), [devAnchor.id, devWaiting.id])
  assert.deepEqual(ids(listQueue(db, { class: 'marketing' })), [
    marketingAnchor.id,
    marketingWaiting.id,
    marketingOther.id,
  ])
})

test('now 1: waiting в конце карточек', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })

  const ready = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const waiting = seedCard(db, {
    phase: 'task',
    status: 'waiting',
    position: null,
    savedPosition: 1,
  })
  const data = nowData(db, { view: 1, executorId: 'developer' })
  assert.deepEqual(ids(data.cards ?? []), [ready.id, waiting.id])
})

test('stale saved_position очищается при book, amend и смене навыка', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })

  const booked = seedCard(db, {
    phase: 'task',
    status: 'waiting',
    position: null,
    savedPosition: 2,
  })
  startRun(db, { executorId: 'developer', cardIds: [booked.id], actor: 'developer' })
  assert.equal(getCard(db, booked.id)!.savedPosition, null)

  const amended = seedCard(db, {
    phase: 'task',
    status: 'ready',
    position: 1,
    savedPosition: 2,
  })
  amendCard(db, { id: amended.id, actor: 'developer', reason: 'переделать' })
  assert.equal(getCard(db, amended.id)!.savedPosition, null)

  const reskilled = seedCard(db, {
    phase: 'request',
    status: 'shaping',
    position: 1,
    savedPosition: 2,
  })
  editCard(db, { id: reskilled.id, actor: 'owner', patch: { skill: 'marketing' } })
  assert.equal(getCard(db, reskilled.id)!.savedPosition, null)
})

test('take waiting с незакрытой зависимостью отказывает', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })

  const blocker = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const waiting = seedCard(db, {
    phase: 'task',
    status: 'waiting',
    position: null,
    savedPosition: 2,
    needsMerge: false,
  })
  addDep(db, waiting.id, blocker.id, 'developer')

  assert.throws(
    () => takeCard(db, { id: waiting.id, actor: 'developer', root: '' }),
    /зависимость/,
  )
})

test('queue move waiting даёт понятную ошибку', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  const waiting = seedCard(db, { phase: 'task', status: 'waiting', position: null, savedPosition: 1 })

  assert.throws(
    () => moveCard(db, waiting.id, { top: true }),
    /не в номерной очереди/,
  )
})

test('init и reorder не нумеруют waiting, сохраняя место', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  const waiting = seedCard(db, { phase: 'task', status: 'waiting', position: 3 })
  const ready = seedCard(db, { phase: 'task', status: 'ready', position: 4 })

  ensureSkillQueues(db)
  assert.equal(getCard(db, waiting.id)!.position, null)
  assert.equal(getCard(db, waiting.id)!.savedPosition, 3)
  assert.equal(getCard(db, ready.id)!.position, 1)

  db.prepare('update cards set position = 3 where id = ?').run(waiting.id)
  reorderQueue(db)
  assert.equal(getCard(db, waiting.id)!.position, null)
  assert.equal(getCard(db, waiting.id)!.savedPosition, 3)
})
