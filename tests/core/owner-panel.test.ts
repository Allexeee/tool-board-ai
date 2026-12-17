import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBacklog } from '../../src/core/backlog.ts'
import { renderBacklogPage } from '../../src/core/backlog-view.ts'
import { answer, ask } from '../../src/core/discussion.ts'
import { makeBoard, seedCard } from '../helpers/board.ts'

test('панель «Владельцу»: вопросы, подтверждения, приёмка, owner-задачи и счётчики', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const approval = seedCard(board.db, {
    phase: 'task',
    status: 'approval',
    skill: 'dev',
    title: 'Подтвердить запуск',
    importance: 4,
    urgency: 3,
  })
  seedCard(board.db, {
    phase: 'task',
    status: 'acceptance',
    skill: 'dev',
    title: 'Принять сайт',
  })
  seedCard(board.db, { phase: 'task', status: 'review', skill: 'dev', title: 'На ревью' })
  seedCard(board.db, { phase: 'task', status: 'deferred', skill: 'dev', title: 'Отложена' })
  seedCard(board.db, { phase: 'task', status: 'ready', skill: 'owner', title: 'Задача владельца' })
  seedCard(board.db, { phase: 'task', status: 'waiting', skill: 'owner', title: 'Ждёт владельца' })
  const question = ask(board.db, {
    cardId: approval.id,
    author: 'developer',
    text: 'Нужен ли SSO?',
  })

  const data = buildBacklog(board.db)
  assert.equal(data.ownerPanel.questions.length, 1)
  assert.equal(data.ownerPanel.questions[0].cardId, approval.id)
  assert.equal(data.ownerPanel.questions[0].cardTitle, 'Подтвердить запуск')
  assert.equal(data.ownerPanel.questions[0].text, 'Нужен ли SSO?')
  assert.equal(data.ownerPanel.questions[0].author, 'developer')
  assert.ok(data.ownerPanel.questions[0].ageLabel)
  assert.deepEqual(
    data.ownerPanel.approvals.map((card) => card.id),
    [approval.id],
  )
  assert.equal(data.ownerPanel.acceptances.length, 1)
  assert.equal(data.ownerPanel.ownerCards.length, 2)
  assert.deepEqual(data.ownerPanel.counts, { review: 1, acceptance: 1, deferred: 1 })

  const html = renderBacklogPage(data)
  assert.match(html, /<section class="owner-panel"><h2>Владельцу<\/h2>/)
  assert.match(html, /Вопросы \(1\)/)
  assert.match(html, /Нужен ли SSO\?/)
  assert.match(html, /спрашивает developer/)
  assert.match(html, /Подтверждения \(1\)/)
  assert.match(html, /Приёмка \(1\)/)
  assert.match(html, /Задачи владельца \(2\)/)
  assert.match(html, /На ревью: 1/)
  assert.match(html, /Ждут приёмки: 1/)
  assert.match(html, /Отложено: 1/)
  assert.ok(html.indexOf('owner-panel') < html.indexOf('Задачи для dev'))

  answer(board.db, { cardId: approval.id, questionId: question.id, text: 'Нет', actor: 'owner' })
  const after = renderBacklogPage(buildBacklog(board.db))
  assert.doesNotMatch(after, /Нужен ли SSO\?/)
  assert.doesNotMatch(after, /Вопросы \(/)
})

test('панель «Владельцу» скрыта, когда вопросов и owner-действий нет', (t) => {
  const board = makeBoard()
  t.after(board.close)
  seedCard(board.db, { phase: 'task', status: 'ready', skill: 'dev', title: 'Обычная задача' })

  const html = renderBacklogPage(buildBacklog(board.db))
  assert.doesNotMatch(html, /class="owner-panel"/)
})
