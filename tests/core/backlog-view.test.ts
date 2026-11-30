import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBacklog } from '../../src/core/backlog.ts'
import { addIdea } from '../../src/core/cards.ts'
import { renderBacklogPage } from '../../src/core/backlog-view.ts'
import { makeBoard, seedCard } from '../helpers/board.ts'

test('buildBacklog: группы по навыку и человеческие статусы', (t) => {
  const board = makeBoard()
  t.after(board.close)

  seedCard(board.db, { phase: 'task', status: 'ready', skill: 'dev' })
  seedCard(board.db, { phase: 'task', status: 'shaping', skill: 'owner' })

  const data = buildBacklog(board.db)
  assert.deepEqual(
    data.skills.map((section) => section.label),
    ['владельца', 'dev'],
  )
  assert.equal(data.skills[1].rows[0].status, 'В очереди')
  assert.equal(data.skills[0].rows[0].status, 'Разбор')
})

test('renderBacklogPage: цвета статусов и легенда в конце', (t) => {
  const board = makeBoard()
  t.after(board.close)
  seedCard(board.db, { phase: 'task', status: 'ready', skill: 'dev' })
  seedCard(board.db, { phase: 'task', status: 'review', skill: 'dev' })
  seedCard(board.db, { phase: 'task', status: 'acceptance', skill: 'dev' })

  const html = renderBacklogPage(buildBacklog(board.db))
  assert.match(html, /class="legend"/)
  assert.match(html, /<h2>Цвета<\/h2>/)
  assert.match(html, /class="swatch"/)
  assert.match(html, /\.legend ul \{[^}]*flex-direction: column/)
  assert.match(html, /tr\.status-approval td\.status,[\s\S]*font-weight: 700/)
  assert.match(html, /tr\.status-acceptance td:not\(\.status\)/)
  assert.match(html, /opacity: 0\.75/)
  assert.match(html, /В очереди/)
  assert.match(html, /Ждёт финального ревью/)
  assert.match(html, /ТРЕБУЕТ ПРИЕМКИ/)
  assert.match(html, /Идея/)
  assert.match(html, /class="status-ready"/)
  assert.match(html, /class="status-review"/)
  assert.match(html, /class="status-acceptance"/)
  assert.match(html, /tr\.status-ready/)
  assert.match(html, /tr\.status-booked \{ --row: #34d399; \}/)
  assert.match(html, /tr\.status-done \{ --row: #16a34a; \}/)
})

test('маркеры владельца в бэклоге и легенде', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const request = seedCard(board.db, { phase: 'request', status: 'new', skill: 'dev' })
  board.db.prepare('update cards set needs_confirmation = 1 where id = ?').run(request.id)
  const acceptance = seedCard(board.db, { phase: 'task', status: 'review', skill: 'dev' })
  board.db.prepare('update cards set owner_acceptance = 1 where id = ?').run(acceptance.id)

  const data = buildBacklog(board.db)
  const rows = data.skills.flatMap((section) => section.rows)
  assert.deepEqual(rows.find((row) => row.id === request.id)!.ownerActions, ['confirmation'])
  assert.deepEqual(rows.find((row) => row.id === acceptance.id)!.ownerActions, ['acceptance'])

  const html = renderBacklogPage(data)
  assert.match(html, /owner-confirmation/)
  assert.match(html, /owner-acceptance/)
  assert.match(html, /<h2>Маркеры<\/h2>/)
  assert.match(html, /Понадобится подтверждение/)
  assert.match(html, /Понадобится приёмка/)
})

test('неизвестный статус не ломает бэклог', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const card = seedCard(board.db, { phase: 'task', status: 'ready', skill: 'dev' })
  board.db.prepare("update cards set status = 'weird' where id = ?").run(card.id)

  const data = buildBacklog(board.db)
  const row = data.skills.flatMap((section) => section.rows).find((item) => item.id === card.id)
  assert.equal(row?.status, 'weird')
  assert.doesNotThrow(() => renderBacklogPage(data))
})

test('buildBacklog: waiting и blocked после доступных', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const ready = seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    importance: 0,
    urgency: 0,
  })
  const waiting = seedCard(board.db, {
    phase: 'task',
    status: 'waiting',
    skill: 'dev',
    importance: 3,
    urgency: 3,
  })

  const section = buildBacklog(board.db).skills.find((item) => item.skill === 'dev')
  assert.ok(section)
  assert.equal(section.rows[0].id, ready.id)
  assert.equal(section.rows[1].id, waiting.id)
})

test('renderBacklogPage: идеи в конце отдельной таблицей и коротким заголовком', (t) => {
  const board = makeBoard()
  t.after(board.close)
  addIdea(board.db, {
    text: 'Короткая идея\nОчень длинное описание, которое не должно попасть в HTML.',
    title: 'feat: Короткая идея',
    actor: 'owner',
  })

  const html = renderBacklogPage(buildBacklog(board.db))
  assert.match(html, /<h2>Идеи<\/h2>/)
  assert.match(html, /Короткая идея/)
  assert.doesNotMatch(html, /feat: Короткая идея/)
  assert.doesNotMatch(html, /Очень длинное описание/)
  assert.match(html, /class="idea-text"><div class="clamp2">/)
  assert.ok(html.indexOf('Короткая идея') > html.indexOf('Бэклог'))
})

test('renderBacklogPage: Отложенные свёрнуты, причина короткая', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const card = seedCard(board.db, { phase: 'task', status: 'deferred', skill: 'dev' })
  board.db
    .prepare('update cards set note = ? where id = ?')
    .run('Первая фраза. Вторая фраза, которая не должна попасть в колонку причины.', card.id)

  const data = buildBacklog(board.db)
  assert.equal(data.deferred[0].reason, 'Первая фраза.')
  assert.match(data.deferred[0].note, /Вторая фраза/)

  const html = renderBacklogPage(data)
  assert.match(html, /<details id="deferred">/)
  assert.match(html, /<summary>Отложенные \(1\)<\/summary>/)
  assert.match(html, /class="note reason"><div class="clamp2">Первая фраза\.<\/div>/)
  assert.match(html, /board-deferred-open/)
  assert.match(html, /details:not\(\[open\]\) > table/)
  assert.doesNotMatch(html, /Вторая фраза/)
})

test('renderBacklogPage: Inter, размеры, ширина и zoom', (t) => {
  const board = makeBoard()
  t.after(board.close)
  seedCard(board.db, { phase: 'task', status: 'ready', skill: 'dev' })

  const html = renderBacklogPage(buildBacklog(board.db))
  assert.match(html, /@font-face/)
  assert.match(html, /src: url\("Inter\.ttf"\) format\("truetype"\)/)
  assert.match(html, /font: 16px\/1\.6 "Inter"/)
  assert.match(html, /html \{ zoom: 0\.8; \}/)
  assert.match(html, /max-width: 1440px/)
  assert.match(html, /"IBM Plex Mono"/)
  assert.match(html, /td\.id \{[^}]*font-size: 20px/)
  assert.match(html, /-webkit-line-clamp: 2/)
  assert.doesNotMatch(html, /table-layout\s*:/)
})

test('renderBacklogPage: автообновление, кнопка и крупный шрифт', (t) => {
  const board = makeBoard()
  t.after(board.close)
  seedCard(board.db, { phase: 'task', status: 'ready', skill: 'dev' })

  const html = renderBacklogPage(buildBacklog(board.db))
  assert.match(html, /<html lang="ru">/)
  assert.match(html, /--bg: #0f0f10/)
  assert.match(html, /font: 16px\/1\.6/)
  assert.match(html, /В очереди/)
  assert.match(html, /location\.reload\(\)/)
  assert.match(html, /sessionStorage/)
  assert.match(html, /setInterval\(/)
  assert.match(html, /boardReload/)
  assert.match(html, /Обновить/)
  assert.match(html, /авто 5 с/)
  assert.match(html, /meta name="board-revision"/)
  assert.match(html, /fetch\(location\.href, options\)/)
  assert.match(html, /DOMParser/)
  assert.match(html, /replaceWith\(document\.importNode/)
  assert.match(html, /stopAuto/)
  assert.match(html, /AbortController/)
  assert.match(html, /· F5/)
  assert.match(html, /currentStyle\.textContent = nextStyle\.textContent/)
  for (const script of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    assert.doesNotThrow(() => new Function(script[1]), 'inline script синтаксически валиден')
  }
  const interval = html.slice(html.lastIndexOf('setInterval('))
  assert.match(interval, /refresh\(false\)/)
  assert.doesNotMatch(interval, /location\.reload/)

  const staticHtml = renderBacklogPage(buildBacklog(board.db), 0)
  assert.doesNotMatch(staticHtml, /setInterval\(/)
  assert.match(staticHtml, /boardReload/)
  assert.match(staticHtml, /Обновить/)
  assert.match(staticHtml, /F5/)
})
