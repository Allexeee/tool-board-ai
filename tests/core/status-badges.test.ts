import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBacklog } from '../../src/core/backlog.ts'
import { renderBacklogPage } from '../../src/core/backlog-view.ts'
import { addIdea } from '../../src/core/cards.ts'
import { makeBoard, seedCard } from '../helpers/board.ts'

test('HTML-бэклог: единые прямоугольные бейджи статусов во всех блоках', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const ready = seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    title: 'Активная задача',
  })
  seedCard(board.db, {
    phase: 'task',
    status: 'deferred',
    skill: 'dev',
    title: 'Отложенная задача',
  })
  seedCard(board.db, {
    phase: 'task',
    status: 'frozen',
    skill: 'dev',
    title: 'Замороженная задача',
  })
  seedCard(board.db, {
    phase: 'task',
    status: 'done',
    skill: 'dev',
    title: 'Готовая задача',
    doneAt: new Date().toISOString(),
  })
  addIdea(board.db, { text: 'Идея на будущее', actor: 'owner' })

  const html = renderBacklogPage(buildBacklog(board.db))
  assert.match(html, /class="status-badge status-ready">В очереди</)
  assert.match(html, /class="status-badge status-deferred">Отложена</)
  assert.match(html, /class="status-badge status-frozen">Заморожена</)
  assert.match(html, /class="status-badge status-done">Готово</)
  assert.match(html, /class="status-badge status-idea">Идея</)
  assert.match(html, /<th>Статус<\/th>/)
  assert.ok(html.includes(ready.id))

  // Строки таблиц нейтральны: цветной фон и левая полоса только у бейджа.
  assert.doesNotMatch(html, /tr\[class\*="status-"\] td \{ background/)
  assert.doesNotMatch(html, /tr\[class\*="status-"\] td:first-child/)
  assert.doesNotMatch(html, /tr\.status-ready td \{ background/)
  assert.match(html, /\.status-badge \{[^}]*border-radius: 4px/)
  assert.doesNotMatch(html, /border-radius: 999px/)
  assert.match(html, /tr\.status-ready \{ --row: #34d399; \}/)
})
