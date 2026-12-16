import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBacklog } from '../../src/core/backlog.ts'
import { getCard } from '../../src/core/cards.ts'
import { refreshReadiness } from '../../src/core/deps.ts'
import { ask, answer } from '../../src/core/discussion.ts'
import {
  blockCard,
  resumeAfterAnswer,
  unblockCard,
} from '../../src/core/lifecycle.ts'
import { listRunCards, nextCard, startRun } from '../../src/core/runs.ts'
import { makeBoard, seedCard, seedExecutor } from '../helpers/board.ts'

function board(t: { after: (fn: () => void) => void }) {
  const fixture = makeBoard()
  t.after(fixture.close)
  return fixture
}

test('ask сам по себе не меняет статус', (t) => {
  const { db } = board(t)
  const card = seedCard(db, { phase: 'request', status: 'new' })

  ask(db, { cardId: card.id, author: 'developer', text: 'нужен ответ?' })
  assert.equal(getCard(db, card.id)!.status, 'new')
})

test('block --question требует открытый вопрос', (t) => {
  const { db } = board(t)
  const card = seedCard(db, {
    phase: 'task',
    status: 'in_progress',
    position: 1,
    holder: 'developer',
  })

  assert.throws(
    () => blockCard(db, { id: card.id, actor: 'developer', question: true }),
    /открытого вопроса/,
  )
  assert.equal(getCard(db, card.id)!.status, 'in_progress')
})

test('ожидание ответа держит readiness и возвращает на сохранённое место', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const card = seedCard(db, {
    phase: 'task',
    status: 'in_progress',
    position: 2,
    holder: 'developer',
  })
  const question = ask(db, { cardId: card.id, author: 'developer', text: 'что делать?' })

  const waiting = blockCard(db, { id: card.id, actor: 'developer', question: true })
  assert.equal(waiting.status, 'waiting')
  assert.equal(waiting.waitAnswer, true)
  assert.equal(waiting.position, null)
  assert.equal(waiting.savedPosition, 2)

  assert.equal(refreshReadiness(db), 0)
  assert.equal(getCard(db, card.id)!.status, 'waiting')

  answer(db, { cardId: card.id, questionId: question.id, text: 'так', actor: 'owner' })
  const resumed = resumeAfterAnswer(db, card.id, 'owner')!
  assert.equal(resumed.status, 'ready')
  assert.equal(resumed.position, 2)
  assert.equal(resumed.waitAnswer, false)
})

test('внешнее ожидание снимается unblock и не трогает note', (t) => {
  const { db } = board(t)
  const card = seedCard(db, {
    phase: 'task',
    status: 'in_progress',
    position: 1,
    holder: 'developer',
  })
  db.prepare('update cards set note = ? where id = ?').run('заметка', card.id)

  const waiting = blockCard(db, {
    id: card.id,
    actor: 'developer',
    reason: 'нет доступа к стенду',
  })
  assert.equal(waiting.status, 'waiting')
  assert.equal(waiting.waitExternal, true)
  assert.equal(waiting.waitingNote, 'нет доступа к стенду')
  assert.equal(waiting.note, 'заметка')

  assert.equal(refreshReadiness(db), 0)
  const resumed = unblockCard(db, { id: card.id, actor: 'developer' })
  assert.equal(resumed.status, 'ready')
  assert.equal(resumed.waitExternal, false)
  assert.equal(resumed.waitingNote, null)
  assert.equal(resumed.note, 'заметка')
})

test('ответ и внешнее ожидание сочетаются', (t) => {
  const { db } = board(t)
  const card = seedCard(db, {
    phase: 'task',
    status: 'in_progress',
    position: 1,
    holder: 'developer',
  })
  const question = ask(db, { cardId: card.id, author: 'developer', text: 'какой стенд?' })

  const waiting = blockCard(db, {
    id: card.id,
    actor: 'developer',
    question: true,
    reason: 'нет доступа',
  })
  assert.equal(waiting.waitAnswer, true)
  assert.equal(waiting.waitExternal, true)

  answer(db, { cardId: card.id, questionId: question.id, text: 'тестовый', actor: 'owner' })
  assert.equal(resumeAfterAnswer(db, card.id, 'owner'), null)
  const still = getCard(db, card.id)!
  assert.equal(still.status, 'waiting')
  assert.equal(still.waitAnswer, false)
  assert.equal(still.waitExternal, true)

  const resumed = unblockCard(db, { id: card.id, actor: 'developer' })
  assert.equal(resumed.status, 'ready')
})

test('block запроса оставляет его в забеге, run end снимает', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'dev', skills: ['dev'] })
  const request = seedCard(db, { phase: 'request', status: 'new' })
  const run = startRun(db, { executorId: 'dev', cardIds: [request.id], actor: 'dev' })
  const question = ask(db, { cardId: request.id, author: 'dev', text: 'что?' })

  const waiting = blockCard(db, { id: request.id, actor: 'dev', question: true })
  assert.equal(waiting.runId, run.id)
  assert.equal(listRunCards(db, run.id)[0].status, 'waiting')
  assert.equal(nextCard(db, { executorId: 'dev' }), null)

  answer(db, { cardId: request.id, questionId: question.id, text: 'так', actor: 'owner' })
  resumeAfterAnswer(db, request.id, 'owner')
  assert.equal(nextCard(db, { executorId: 'dev' })!.id, request.id)
  assert.equal(listRunCards(db, run.id)[0].status, 'planned')
})

test('block добавляет внешнюю причину к ждущей ответа карточке', (t) => {
  const { db } = board(t)
  seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const card = seedCard(db, {
    phase: 'task',
    status: 'in_progress',
    position: 2,
    holder: 'developer',
  })
  const question = ask(db, { cardId: card.id, author: 'developer', text: 'какой стенд?' })
  const waiting = blockCard(db, { id: card.id, actor: 'developer', question: true })
  assert.equal(waiting.waitAnswer, true)
  assert.equal(waiting.savedPosition, 2)

  const both = blockCard(db, { id: card.id, actor: 'developer', reason: 'нет доступа' })
  assert.equal(both.status, 'waiting')
  assert.equal(both.waitAnswer, true)
  assert.equal(both.waitExternal, true)
  assert.equal(both.waitingNote, 'нет доступа')
  assert.equal(both.position, null)
  assert.equal(both.savedPosition, 2)
  assert.equal(both.previousHolder, 'developer')

  answer(db, { cardId: card.id, questionId: question.id, text: 'тестовый', actor: 'owner' })
  assert.equal(resumeAfterAnswer(db, card.id, 'owner'), null)
  assert.equal(getCard(db, card.id)!.waitAnswer, false)
  assert.equal(getCard(db, card.id)!.waitExternal, true)
  const resumed = unblockCard(db, { id: card.id, actor: 'developer' })
  assert.equal(resumed.status, 'ready')
  assert.equal(resumed.position, 2)
})

test('block добавляет вопрос к карточке с внешним ожиданием', (t) => {
  const { db } = board(t)
  seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const card = seedCard(db, {
    phase: 'task',
    status: 'in_progress',
    position: 2,
    holder: 'developer',
  })
  const waiting = blockCard(db, { id: card.id, actor: 'developer', reason: 'нет доступа' })
  assert.equal(waiting.waitExternal, true)
  assert.equal(waiting.waitingNote, 'нет доступа')

  const question = ask(db, { cardId: card.id, author: 'developer', text: 'какой стенд?' })
  const both = blockCard(db, { id: card.id, actor: 'developer', question: true })
  assert.equal(both.status, 'waiting')
  assert.equal(both.waitAnswer, true)
  assert.equal(both.waitExternal, true)
  assert.equal(both.waitingNote, 'нет доступа')
  assert.equal(both.savedPosition, 2)

  answer(db, { cardId: card.id, questionId: question.id, text: 'он же', actor: 'owner' })
  assert.equal(resumeAfterAnswer(db, card.id, 'owner'), null)
  const still = getCard(db, card.id)!
  assert.equal(still.waitAnswer, false)
  assert.equal(still.waitExternal, true)
  const resumed = unblockCard(db, { id: card.id, actor: 'developer' })
  assert.equal(resumed.status, 'ready')
  assert.equal(resumed.position, 2)
})

test('block на waiting: повторная внешняя причина обновляет текст, ошибки прежние', (t) => {
  const { db } = board(t)
  const card = seedCard(db, {
    phase: 'task',
    status: 'in_progress',
    position: 1,
    holder: 'developer',
  })
  ask(db, { cardId: card.id, author: 'developer', text: 'какой стенд?' })
  blockCard(db, { id: card.id, actor: 'developer', question: true })
  blockCard(db, { id: card.id, actor: 'developer', reason: 'нет доступа' })

  const updated = blockCard(db, { id: card.id, actor: 'developer', reason: 'ждём доступ' })
  assert.equal(updated.waitingNote, 'ждём доступ')
  assert.equal(updated.waitAnswer, true)
  assert.equal(updated.waitExternal, true)

  assert.throws(
    () => blockCard(db, { id: card.id, actor: 'developer' }),
    /нужна причина/,
  )
  const other = seedCard(db, {
    phase: 'task',
    status: 'in_progress',
    position: 2,
    holder: 'developer',
  })
  blockCard(db, { id: other.id, actor: 'developer', reason: 'внешнее' })
  assert.throws(
    () => blockCard(db, { id: other.id, actor: 'developer', question: true }),
    /открытого вопроса/,
  )
  const unchanged = getCard(db, other.id)!
  assert.equal(unchanged.waitAnswer, false)
  assert.equal(unchanged.waitExternal, true)
  assert.equal(unchanged.waitingNote, 'внешнее')
})

test('block на waiting запроса сохраняет забег и снимается unblock', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'dev', skills: ['dev'] })
  const request = seedCard(db, { phase: 'request', status: 'new' })
  const run = startRun(db, { executorId: 'dev', cardIds: [request.id], actor: 'dev' })
  const question = ask(db, { cardId: request.id, author: 'dev', text: 'что делать?' })

  const waiting = blockCard(db, { id: request.id, actor: 'dev', question: true })
  const both = blockCard(db, { id: request.id, actor: 'dev', reason: 'нет доступа' })
  assert.equal(both.runId, run.id)
  assert.equal(both.waitAnswer, true)
  assert.equal(both.waitExternal, true)
  assert.equal(listRunCards(db, run.id)[0].status, 'waiting')
  assert.equal(nextCard(db, { executorId: 'dev' }), null)

  const resumed = unblockCard(db, { id: request.id, actor: 'dev' })
  assert.equal(resumed.status, 'waiting')
  assert.equal(resumed.waitAnswer, true)
  assert.equal(resumed.waitExternal, false)

  answer(db, { cardId: request.id, questionId: question.id, text: 'делай', actor: 'owner' })
  const back = resumeAfterAnswer(db, request.id, 'owner')!
  assert.equal(back.status, 'new')
  assert.equal(back.waitAnswer, false)
})

test('бэклог «Ждёт» показывает обе причины', (t) => {
  const { db } = board(t)
  const card = seedCard(db, { phase: 'task', status: 'waiting', waitExternal: true, waitingNote: 'нет доступа' })
  ask(db, { cardId: card.id, author: 'developer', text: 'что?' })
  db.prepare('update cards set wait_answer = 1 where id = ?').run(card.id)

  const row = buildBacklog(db)
    .skills.flatMap((section) => section.rows)
    .find((item) => item.id === card.id)!
  assert.equal(row.groupLabel, 'Ждёт')
  assert.match(row.note, /ответ/)
  assert.match(row.note, /внешнее: нет доступа/)
})
