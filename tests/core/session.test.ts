import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from '../../src/cli/args.ts'
import { createCard, listCards } from '../../src/core/cards.ts'
import { openDb } from '../../src/core/db.ts'
import { runSession, runSyncCommand } from '../../src/core/session.ts'
import { hasActiveDbUse } from '../../src/core/storage.ts'
import { makeBoard } from '../helpers/board.ts'

process.env.BOARD_ALLOW_GLOBAL = '1'

function withBoard(t: { after: (fn: () => void) => void }, root: string): void {
  const previousHome = process.env.BOARD_HOME
  process.env.BOARD_HOME = root
  t.after(() => {
    if (previousHome === undefined) delete process.env.BOARD_HOME
    else process.env.BOARD_HOME = previousHome
  })
}

test('runSession: контекст сессии, mutation и закрытие базы', async (t) => {
  const board = makeBoard()
  t.after(board.close)
  withBoard(t, board.root)
  const args = parseArgs(['card', 'list'])

  const result = await runSession(args, async (ctx) => {
    assert.equal(ctx.project.root, board.root)
    assert.equal(ctx.root, board.root)
    assert.ok(ctx.settings)
    let warned = ''
    ctx.warn = (message: string) => {
      warned = message
    }
    ctx.warn('проверка')
    assert.equal(warned, 'проверка')
    createCard(ctx.db, {
      group: 'CNT',
      title: 'через сессию',
      skill: 'dev',
      author: 'developer',
    })
    ctx.markMutated()
    return 7
  })
  assert.equal(result, 7)
  assert.deepEqual(
    listCards(board.db).map((card) => card.title),
    ['через сессию'],
  )
})

test('runSession: ошибка handler пробрасывается, база освобождена', async (t) => {
  const board = makeBoard()
  t.after(board.close)
  withBoard(t, board.root)
  await assert.rejects(
    runSession(parseArgs(['card', 'list']), async () => {
      throw new Error('сбой handler')
    }),
    /сбой handler/,
  )
  assert.deepEqual(listCards(board.db), [])
})

test('runSession: маркер базы удерживается и при выключенном автосинке', async (t) => {
  const board = makeBoard()
  t.after(board.close)
  withBoard(t, board.root)
  const previous = process.env.BOARD_REVIEW_SHELL
  process.env.BOARD_REVIEW_SHELL = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.BOARD_REVIEW_SHELL
    else process.env.BOARD_REVIEW_SHELL = previous
  })

  let activeDuring = false
  const code = await runSession(
    parseArgs(['review', 'shell', 'board', 'run', 'list']),
    async () => {
      activeDuring = hasActiveDbUse(board.root)
      return 0
    },
  )
  assert.equal(code, 0)
  assert.equal(activeDuring, true)
  assert.equal(hasActiveDbUse(board.root), false)
})

test('runSyncCommand: ручной sync пересобирает HTML-бэклог после успеха', async (t) => {
  const board = makeBoard()
  t.after(board.close)
  withBoard(t, board.root)
  const args = parseArgs(['sync', 'push'])
  const code = await runSyncCommand(args, async () => {
    const db = openDb(join(board.root, '.board', 'board.db'))
    try {
      createCard(db, { group: 'CNT', title: 'после sync', skill: 'dev', author: 'developer' })
    } finally {
      db.close()
    }
    return 0
  })
  assert.equal(code, 0)
  const html = join(board.root, 'docs', 'board', 'BACKLOG.html')
  assert.equal(existsSync(html), true)
  assert.match(readFileSync(html, 'utf8'), /после sync/)
})

test('runSession: markMutated пересобирает бэклог даже без новых событий', async (t) => {
  const board = makeBoard()
  t.after(board.close)
  withBoard(t, board.root)
  const html = join(board.root, 'docs', 'board', 'BACKLOG.html')
  assert.equal(existsSync(html), false)
  const code = await runSession(parseArgs(['setup', '--show']), async (ctx) => {
    ctx.markMutated()
    return 0
  })
  assert.equal(code, 0)
  assert.equal(existsSync(html), true)
  assert.match(readFileSync(html, 'utf8'), /Счётчики|Открытых карточек/)
})

test('все CLI-команды подключены к сессии без ручного lifecycle', () => {
  const dir = resolve('src/cli/commands')
  const files = readdirSync(dir).filter((name) => name.endsWith('.ts'))
  assert.ok(files.length >= 30)
  for (const name of files) {
    const source = readFileSync(join(dir, name), 'utf8')
    assert.match(source, /export const session = true/, name)
    assert.doesNotMatch(source, /findProject\(process\.cwd\(\)\)/, name)
    assert.doesNotMatch(source, /openDb\(project\.dbPath/, name)
    assert.doesNotMatch(source, /db\.close\(\)/, name)
  }
})

test('runSession: read-only handler без mutation не пересобирает бэклог', async (t) => {
  const board = makeBoard()
  t.after(board.close)
  withBoard(t, board.root)
  const code = await runSession(parseArgs(['card', 'list']), async () => 0)
  assert.equal(code, 0)
  assert.equal(existsSync(join(board.root, 'docs', 'board', 'BACKLOG.html')), false)
})

test('runSession: ошибка открытия базы не оставляет маркер dbuse', async (t) => {
  const board = makeBoard()
  t.after(board.close)
  withBoard(t, board.root)
  board.db
    .prepare("update meta set value = '999' where key = 'schemaVersion'")
    .run()
  await assert.rejects(
    runSession(parseArgs(['card', 'list']), async () => 0),
    /новее/,
  )
  const dir = join(board.root, '.board', 'dbuse')
  assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], [])
})
