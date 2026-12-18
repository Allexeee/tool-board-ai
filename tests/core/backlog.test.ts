import test from 'node:test'
import assert from 'node:assert/strict'
import { addDep } from '../../src/core/deps.ts'
import { addIdea } from '../../src/core/cards.ts'
import { deferCard } from '../../src/core/lifecycle.ts'
import {
  BACKLOG_FONT_NAME,
  backlogStatePath,
  buildBacklog,
  flushBacklog,
  writeBacklogHtml,
} from '../../src/core/backlog.ts'
import { readSettings, updateSettings } from '../../src/core/settings.ts'
import { moveCard } from '../../src/core/queue.ts'
import { renderBacklogPage } from '../../src/core/backlog-view.ts'
import { makeBoard, seedCard, seedExecutor } from '../helpers/board.ts'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

function card(
  board: ReturnType<typeof makeBoard>,
  status: string,
  opts: { skill?: string; note?: string; title?: string; position?: number } = {},
) {
  const created = seedCard(board.db, {
    phase: 'task',
    status: status as never,
    skill: opts.skill ?? 'dev',
    position: opts.position,
  })
  if (opts.note !== undefined || opts.title !== undefined) {
    board.db
      .prepare('update cards set note = ?, title = ? where id = ?')
      .run(opts.note ?? null, opts.title ?? created.title, created.id)
  }
  return created
}

test('HTML-бэклог: статусы, группы, отложенные и готовые', (t) => {
  const board = makeBoard()
  t.after(board.close)

  card(board, 'new', { title: 'Новый' })
  card(board, 'shaping', { skill: 'owner', title: 'Разбор' })
  card(board, 'approval', { title: 'Утверждение' })
  card(board, 'ready', { title: 'Готов' })
  card(board, 'in_progress', { title: 'В работе' })
  card(board, 'review', { title: 'Ревью' })
  card(board, 'deferred', { note: 'позже', title: 'Отложено' })

  const done = card(board, 'done', { title: 'Готово' })
  board.db.prepare('update cards set done_at = ? where id = ?').run(new Date().toISOString(), done.id)

  const waiting = card(board, 'waiting', { title: 'Ждёт' })
  const dep = card(board, 'ready', { title: 'Зависимость' })
  addDep(board.db, waiting.id, dep.id, 'owner')

  const data = buildBacklog(board.db)
  const labels = data.skills.flatMap((section) => section.rows.map((row) => row.groupLabel))
  assert.ok(labels.includes('Требует подтверждения'))
  assert.ok(labels.includes('В работе'))
  assert.ok(labels.includes('Ожидает финального ревью'))
  assert.ok(labels.includes('Ждёт'))
  assert.equal(data.deferred.find((row) => row.title === 'Отложено')?.note, 'позже')
  assert.equal(data.done.find((row) => row.title === 'Готово')?.title, 'Готово')

  const html = renderBacklogPage(data)
  assert.match(html, /Задачи для владельца/)
  assert.match(html, /Задачи для dev/)
  assert.match(html, /ТРЕБУЕТ ПОДТВЕРЖДЕНИЯ/)
  assert.match(html, /Ждёт/)
  assert.match(html, /Отложено/)
  assert.doesNotMatch(html, /Отменена/)
})

test('бэклог показывает демона в ID', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const card = seedCard(board.db, { phase: 'task', status: 'ready', position: 1 })
  board.db.prepare('update cards set demons = 2 where id = ?').run(card.id)

  const html = renderBacklogPage(buildBacklog(board.db))
  assert.match(html, new RegExp(`${card.id} 👿 2`))

  board.db.prepare('update cards set demons = 0 where id = ?').run(card.id)
  assert.doesNotMatch(renderBacklogPage(buildBacklog(board.db)), /👿/)
})

test('HTML-бэклог: причина отложенной приходит из defer --note', (t) => {
  const board = makeBoard()
  t.after(board.close)
  seedExecutor(board.db)
  const card = seedCard(board.db, { phase: 'task', status: 'ready', position: 1 })

  deferCard(board.db, {
    id: card.id,
    actor: 'developer',
    note: 'Ждём макет. Вторая фраза не в колонку.',
  })

  const row = buildBacklog(board.db).deferred.find((item) => item.id === card.id)!
  assert.equal(row.note, 'Ждём макет. Вторая фраза не в колонку.')
  assert.equal(row.reason, 'Ждём макет.')
})

test('бэклог по навыку: группы статусов и приоритет группы над зависимостью', (t) => {
  const board = makeBoard()
  t.after(board.close)

  const ready = card(board, 'ready', { title: 'Готов', position: 1 })
  const review = card(board, 'review', { title: 'Ревью', position: 2 })
  const work = card(board, 'in_progress', { title: 'В работе', position: 3 })
  const approval = card(board, 'approval', { title: 'Подтверждение', position: 4 })
  const acceptance = card(board, 'acceptance', { title: 'Приёмка', position: 5 })

  // Группа важнее зависимости: ревью не уезжает вниз к своей зависимости.
  addDep(board.db, review.id, ready.id, 'owner')

  // Ждущую создаём после addDep: refreshReadiness иначе снимет её в ready.
  const waiting = card(board, 'waiting', { title: 'Ждёт', position: 7 })

  const section = buildBacklog(board.db).skills.find((item) => item.skill === 'dev')!
  assert.deepEqual(
    section.rows.map((row) => row.id),
    [review.id, acceptance.id, work.id, approval.id, ready.id, waiting.id],
  )
  assert.deepEqual(
    section.rows.map((row) => row.groupLabel),
    [
      'Ожидает финального ревью',
      'Ожидает приёмки',
      'В работе',
      'Требует подтверждения',
      'Очередь и запросы',
      'Ждёт',
    ],
  )

  const labels = section.rows.map((row) => row.groupLabel)
  const html = renderBacklogPage(buildBacklog(board.db))
  for (const label of labels) {
    assert.match(html, new RegExp(`<tr class="group"><td colspan="6">${label}</td></tr>`))
  }
})

test('HTML-бэклог: приёмка живёт в группе своего навыка, без дубля у владельца', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const acceptance = seedCard(board.db, {
    phase: 'task',
    status: 'acceptance',
    skill: 'dev',
    title: 'Ждёт приёмки',
  })
  card(board, 'ready', { skill: 'owner', title: 'Задача владельца' })

  const data = buildBacklog(board.db)
  const dev = data.skills.find((section) => section.skill === 'dev')
  const owner = data.skills.find((section) => section.skill === 'owner')
  assert.ok(dev)
  assert.ok(owner)
  assert.equal(dev.rows[0].id, acceptance.id)
  assert.equal(dev.rows[0].groupLabel, 'Ожидает приёмки')
  assert.equal(owner.rows.some((row) => row.id === acceptance.id), false)

  const html = renderBacklogPage(data)
  assert.match(html, /Ожидает приёмки/)
  assert.match(html, /ТРЕБУЕТ ПРИЕМКИ/)
})

test('HTML-бэклог: идеи — отдельная таблица в конце, не в отложенных', (t) => {
  const board = makeBoard()
  t.after(board.close)
  card(board, 'deferred', { note: 'обычная', title: 'Отложенная задача' })
  const idea = addIdea(board.db, { text: 'Идея на будущее', actor: 'owner' })
  const detailed = addIdea(board.db, {
    text: 'Короткий заголовок\nПодробный текст идеи.',
    title: 'Короткий заголовок',
    actor: 'owner',
  })

  const data = buildBacklog(board.db)
  assert.equal(data.ideas.find((item) => item.id === idea.id)?.text, 'Идея на будущее')
  assert.equal(data.ideas.find((item) => item.id === detailed.id)?.title, 'Короткий заголовок')
  assert.equal(data.deferred.some((item) => item.id === idea.id), false)

  const html = renderBacklogPage(data)
  assert.match(html, /<h2>Идеи<\/h2>/)
  assert.match(html, /Идея на будущее/)
  assert.match(html, /Отложенная задача/)
})

test('writeBacklogHtml: путь из настроек, md не создаётся', (t) => {
  const board = makeBoard()
  t.after(board.close)
  card(board, 'new', { title: 'Одна' })

  const settings = readSettings(board.root)
  const path = writeBacklogHtml(board.db, board.root, settings)

  assert.equal(path, join(board.root, 'docs/board/BACKLOG.html'))
  assert.match(readFileSync(path, 'utf8'), /Одна/)
  assert.equal(existsSync(join(board.root, 'docs/board/BACKLOG.md')), false)
})

test('writeBacklogHtml: Inter.ttf копируется рядом с HTML', (t) => {
  const board = makeBoard()
  t.after(board.close)
  card(board, 'ready', { title: 'Со шрифтом' })

  const path = writeBacklogHtml(board.db, board.root, readSettings(board.root))
  assert.ok(existsSync(join(dirname(path), BACKLOG_FONT_NAME)))
  assert.match(readFileSync(path, 'utf8'), /url\("Inter\.ttf"\)/)
})

test('writeBacklogHtml из worktree создаёт зеркало и возвращает его путь', (t) => {
  const board = makeBoard()
  t.after(board.close)
  card(board, 'ready', { title: 'Зеркало' })
  const worktree = join(board.root, '.worktrees', 'developer')
  mkdirSync(worktree, { recursive: true })
  const rootPath = join(board.root, 'docs', 'board', 'BACKLOG.html')
  const mirrorPath = join(worktree, 'docs', 'board', 'BACKLOG.html')

  const written = writeBacklogHtml(board.db, board.root, readSettings(board.root), worktree)

  assert.equal(written, mirrorPath)
  assert.ok(existsSync(rootPath))
  assert.ok(existsSync(mirrorPath))
  assert.ok(existsSync(join(dirname(mirrorPath), BACKLOG_FONT_NAME)))
  assert.ok(readFileSync(rootPath).equals(readFileSync(mirrorPath)))
  assert.match(readFileSync(mirrorPath, 'utf8'), /Зеркало/)
})

test('flushBacklog обновляет существующие зеркала и не создаёт новые', (t) => {
  const board = makeBoard()
  t.after(board.close)
  card(board, 'ready', { title: 'Первая' })
  const worktree = join(board.root, '.worktrees', 'developer')
  const other = join(board.root, '.worktrees', 'other')
  mkdirSync(worktree, { recursive: true })
  mkdirSync(other, { recursive: true })
  const mirror = writeBacklogHtml(board.db, board.root, readSettings(board.root), worktree)
  writeFileSync(mirror, 'старое зеркало')

  card(board, 'ready', { title: 'Вторая' })
  const flushed = flushBacklog(board.db, board.root)

  assert.ok(flushed.path)
  assert.ok(readFileSync(flushed.path!).equals(readFileSync(mirror)))
  assert.match(readFileSync(mirror, 'utf8'), /Вторая/)
  assert.equal(existsSync(join(other, 'docs', 'board', 'BACKLOG.html')), false)
})

test('flushBacklog: зеркало — копия текущего корня, даже если корень не перезаписан', (t) => {
  const board = makeBoard()
  t.after(board.close)
  card(board, 'ready', { title: 'Та же' })
  const first = flushBacklog(board.db, board.root)
  assert.ok(first.path)
  const worktree = join(board.root, '.worktrees', 'developer')
  const mirror = join(worktree, 'docs', 'board', 'BACKLOG.html')
  mkdirSync(dirname(mirror), { recursive: true })
  writeFileSync(mirror, 'другое зеркало')
  const before = statSync(first.path!)

  board.db
    .prepare("insert into events (at, type, actor, subject) values (?, 'test.revision', 'system', 'x')")
    .run(new Date().toISOString())
  const again = flushBacklog(board.db, board.root)

  assert.equal(again.path, first.path)
  assert.equal(statSync(first.path!).mtimeMs, before.mtimeMs)
  assert.ok(readFileSync(first.path!).equals(readFileSync(mirror)))
})

test('flushBacklog: ошибка одного зеркала не ломает остальные', (t) => {
  const board = makeBoard()
  t.after(board.close)
  card(board, 'ready', { title: 'Первая' })
  const good = join(board.root, '.worktrees', 'good')
  const broken = join(board.root, '.worktrees', 'broken')
  mkdirSync(good, { recursive: true })
  mkdirSync(join(broken, 'docs', 'board', 'BACKLOG.html'), { recursive: true })
  const goodMirror = writeBacklogHtml(board.db, board.root, readSettings(board.root), good)
  writeFileSync(goodMirror, 'старое')

  card(board, 'ready', { title: 'После сбоя' })
  const flushed = flushBacklog(board.db, board.root)

  assert.ok(flushed.path)
  assert.ok(readFileSync(flushed.path!).equals(readFileSync(goodMirror)))
  assert.match(readFileSync(goodMirror, 'utf8'), /После сбоя/)
})

test('writeBacklogHtml из корня обновляет зеркала даже при выключенном автообновлении', (t) => {
  const board = makeBoard()
  t.after(board.close)
  card(board, 'ready', { title: 'Первая' })
  const worktree = join(board.root, '.worktrees', 'developer')
  mkdirSync(worktree, { recursive: true })
  const mirror = writeBacklogHtml(board.db, board.root, readSettings(board.root), worktree)

  updateSettings(board.root, { backlog: { auto: false } })
  card(board, 'ready', { title: 'Ручная' })
  const rootPath = writeBacklogHtml(board.db, board.root, readSettings(board.root))

  assert.equal(rootPath, join(board.root, 'docs', 'board', 'BACKLOG.html'))
  assert.ok(readFileSync(rootPath).equals(readFileSync(mirror)))
  assert.match(readFileSync(mirror, 'utf8'), /Ручная/)

  writeFileSync(mirror, 'не трогать')
  card(board, 'ready', { title: 'Авто выкл' })
  assert.equal(flushBacklog(board.db, board.root).path, null)
  assert.equal(readFileSync(mirror, 'utf8'), 'не трогать')
})

test('writeBacklogHtml: небезопасный путь не создаёт зеркало вне worktree', (t) => {
  const board = makeBoard()
  t.after(board.close)
  card(board, 'ready', { title: 'Путь' })
  const worktree = join(board.root, '.worktrees', 'developer')
  mkdirSync(worktree, { recursive: true })
  const name = `${board.root.split(/[\\/]/).pop()}-escape.html`
  const settings = readSettings(board.root)
  settings.backlog = { ...settings.backlog, path: `../${name}` }
  const canonical = join(board.root, '..', name)
  t.after(() => rmSync(canonical, { force: true }))

  const written = writeBacklogHtml(board.db, board.root, settings, worktree)

  assert.equal(written, canonical)
  assert.ok(existsSync(canonical))
  assert.equal(existsSync(join(board.root, '.worktrees', name)), false)
})

test('writeBacklogHtml: ошибка записи зеркала не ломает корневой бэклог', (t) => {
  const board = makeBoard()
  t.after(board.close)
  card(board, 'ready', { title: 'Сбой зеркала' })
  const worktree = join(board.root, '.worktrees', 'developer')
  const mirror = join(worktree, 'docs', 'board', 'BACKLOG.html')
  mkdirSync(mirror, { recursive: true })
  const rootPath = join(board.root, 'docs', 'board', 'BACKLOG.html')

  const written = writeBacklogHtml(board.db, board.root, readSettings(board.root), worktree)

  assert.equal(written, rootPath)
  assert.ok(existsSync(rootPath))
  assert.match(readFileSync(rootPath, 'utf8'), /Сбой зеркала/)
  assert.ok(existsSync(join(dirname(rootPath), BACKLOG_FONT_NAME)))
})

test('flushBacklog: флаг по ревизии, без изменений файлы не трогает', (t) => {
  const board = makeBoard()
  t.after(board.close)
  card(board, 'ready', { title: 'Первая' })

  const first = flushBacklog(board.db, board.root)
  assert.equal(first.path, join(board.root, 'docs/board/BACKLOG.html'))
  assert.ok(existsSync(backlogStatePath(board.root)))
  assert.match(readFileSync(first.path!, 'utf8'), /Первая/)

  const second = flushBacklog(board.db, board.root)
  assert.equal(second.path, null)

  card(board, 'ready', { title: 'Вторая' })
  const third = flushBacklog(board.db, board.root)
  assert.equal(third.path, join(board.root, 'docs/board/BACKLOG.html'))
  assert.match(readFileSync(third.path!, 'utf8'), /Вторая/)

  updateSettings(board.root, { backlog: { refreshSeconds: 10 } })
  const changed = flushBacklog(board.db, board.root)
  assert.ok(changed.path)
  const changedHtml = readFileSync(changed.path!, 'utf8')
  assert.match(changedHtml, /Вторая/)
  assert.match(changedHtml, /авто 10 с/)

  updateSettings(board.root, { backlog: { auto: false } })
  assert.equal(flushBacklog(board.db, board.root).path, null)
})

test('flushBacklog: старый файл при актуальной ревизии пересобирается', (t) => {
  const board = makeBoard()
  t.after(board.close)
  card(board, 'ready', { title: 'Свежая' })

  const first = flushBacklog(board.db, board.root)
  assert.ok(first.path)
  writeFileSync(first.path!, '<html><body>старый бэклог</body></html>')

  const rebuilt = flushBacklog(board.db, board.root)
  assert.equal(rebuilt.path, first.path)
  assert.match(readFileSync(first.path!, 'utf8'), /Свежая/)
  assert.doesNotMatch(readFileSync(first.path!, 'utf8'), /старый бэклог/)
})

test('flushBacklog: старый state без отпечатка пересобирается один раз', (t) => {
  const board = makeBoard()
  t.after(board.close)
  card(board, 'ready', { title: 'Та же' })

  const first = flushBacklog(board.db, board.root)
  assert.ok(first.path)
  const statePath = backlogStatePath(board.root)
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>
  delete state.digest
  writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n')

  const again = flushBacklog(board.db, board.root)
  assert.equal(again.path, first.path)
  const updated = JSON.parse(readFileSync(statePath, 'utf8')) as { digest?: string }
  assert.equal(typeof updated.digest, 'string')

  // Отпечаток записан: следующий flush файл не трогает.
  const before = statSync(first.path!).mtimeMs
  assert.equal(flushBacklog(board.db, board.root).path, null)
  assert.equal(statSync(first.path!).mtimeMs, before)
})

test('flushBacklog: событие без изменения бэклога не перезаписывает файл', (t) => {
  const board = makeBoard()
  t.after(board.close)
  card(board, 'ready', { title: 'Стабильная' })

  const first = flushBacklog(board.db, board.root)
  assert.ok(first.path)
  const before = statSync(first.path!).mtimeMs

  board.db
    .prepare("insert into events (at, type, actor, subject) values (?, 'test.revision', 'system', 'x')")
    .run(new Date().toISOString())

  const again = flushBacklog(board.db, board.root)
  assert.equal(again.path, first.path)
  assert.equal(statSync(first.path!).mtimeMs, before)
  const state = JSON.parse(readFileSync(backlogStatePath(board.root), 'utf8')) as {
    revision: number
  }
  assert.equal(
    state.revision,
    (board.db.prepare('select max(id) as id from events').get() as { id: number }).id,
  )
})

test('бэклог: owner после --bottom идёт последним в секции', (t) => {  const board = makeBoard()
  t.after(board.close)

  const first = seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'owner',
    position: 1,
  })
  const second = seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'owner',
    position: 2,
  })
  seedCard(board.db, { phase: 'task', status: 'ready', skill: 'dev', position: 1 })

  moveCard(board.db, first.id, { bottom: true })

  const owner = buildBacklog(board.db).skills.find((section) => section.skill === 'owner')!
  assert.deepEqual(
    owner.rows.map((row) => row.id).slice(0, 2),
    [second.id, first.id],
  )
})

test('зависимая карточка идёт после блокирующей в секции', (t) => {
  const board = makeBoard()
  t.after(board.close)

  const dependent = seedCard(board.db, {
    phase: 'task',
    status: 'waiting',
    skill: 'dev',
    position: 1,
  })
  const blocker = seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    position: 2,
  })
  addDep(board.db, dependent.id, blocker.id, 'owner')

  const dev = buildBacklog(board.db).skills.find((section) => section.skill === 'dev')!
  const ids = dev.rows.map((row) => row.id)
  assert.ok(ids.indexOf(blocker.id) < ids.indexOf(dependent.id))
})

test('зависимость в другой секции уводит карточку в конец своей', (t) => {
  const board = makeBoard()
  t.after(board.close)

  const dependent = seedCard(board.db, {
    phase: 'task',
    status: 'waiting',
    skill: 'dev',
    position: 1,
  })
  const other = seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    position: 2,
  })
  const external = seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'marketing',
    position: 1,
  })
  addDep(board.db, dependent.id, external.id, 'owner')

  const dev = buildBacklog(board.db).skills.find((section) => section.skill === 'dev')!
  assert.deepEqual(dev.rows.map((row) => row.id), [other.id, dependent.id])
})

test('закрытая зависимость в другой секции не уводит карточку вниз', (t) => {
  const board = makeBoard()
  t.after(board.close)

  const dependent = seedCard(board.db, {
    phase: 'task',
    status: 'waiting',
    skill: 'dev',
    position: 1,
  })
  const blocker = seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    position: 2,
  })
  const other = seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    position: 3,
  })
  const external = seedCard(board.db, {
    phase: 'task',
    status: 'done',
    skill: 'marketing',
    position: 1,
  })
  addDep(board.db, dependent.id, external.id, 'owner')
  addDep(board.db, dependent.id, blocker.id, 'owner')

  const dev = buildBacklog(board.db).skills.find((section) => section.skill === 'dev')!
  assert.deepEqual(dev.rows.map((row) => row.id), [blocker.id, other.id, dependent.id])
})
