import test from 'node:test'
import assert from 'node:assert/strict'
import { parseArgs } from '../../src/cli/args.ts'
import { createCard, listCards } from '../../src/core/cards.ts'
import { runSession } from '../../src/core/session.ts'
import { makeBoard } from '../helpers/board.ts'

process.env.BOARD_ALLOW_GLOBAL = '1'

test('runSession: контекст сессии, mutation и закрытие базы', async (t) => {
  const board = makeBoard()
  t.after(board.close)
  const previousHome = process.env.BOARD_HOME
  process.env.BOARD_HOME = board.root
  t.after(() => {
    if (previousHome === undefined) delete process.env.BOARD_HOME
    else process.env.BOARD_HOME = previousHome
  })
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
  const previousHome = process.env.BOARD_HOME
  process.env.BOARD_HOME = board.root
  t.after(() => {
    if (previousHome === undefined) delete process.env.BOARD_HOME
    else process.env.BOARD_HOME = previousHome
  })
  await assert.rejects(
    runSession(parseArgs(['card', 'list']), async () => {
      throw new Error('сбой handler')
    }),
    /сбой handler/,
  )
  assert.deepEqual(listCards(board.db), [])
})
