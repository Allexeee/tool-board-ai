import test from 'node:test'
import assert from 'node:assert/strict'
import { getCard } from '../../src/core/cards.ts'
import { groupReleasePackages, selectReleaseCards } from '../../src/core/packages.ts'
import { makeBoard, seedCard, seedExecutor } from '../helpers/board.ts'

test('общий навык двух исполнителей — один пакет-навык', (t) => {
  const board = makeBoard()
  t.after(board.close)
  seedExecutor(board.db, { id: 'dev-a', skills: ['dev'] })
  seedExecutor(board.db, { id: 'dev-b', skills: ['dev'] })
  const card = seedCard(board.db, { phase: 'task', status: 'done', skill: 'dev' })
  board.db
    .prepare("update cards set merge_commit = 'abc', in_dev = 1, in_main = 0 where id = ?")
    .run(card.id)
  const fresh = getCard(board.db, card.id)!

  const packages = groupReleasePackages(board.db, [fresh])
  assert.equal(packages.length, 1)
  assert.equal(packages[0].kind, 'skill')
  assert.equal(packages[0].id, 'dev')
  assert.match(packages[0].label, /общий навык/)

  // Пакет исполнителя не забирает общий навык: его выбирают пакетом-навыком.
  assert.deepEqual(selectReleaseCards(board.db, [fresh], ['dev-a']), [])
  assert.deepEqual(selectReleaseCards(board.db, [fresh], ['dev']), [fresh])
})

test('навык без исполнителя — пакет-навык с пометкой', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const card = seedCard(board.db, { phase: 'task', status: 'done', skill: 'ops' })
  const fresh = getCard(board.db, card.id)!

  const packages = groupReleasePackages(board.db, [fresh])
  assert.equal(packages.length, 1)
  assert.equal(packages[0].kind, 'skill')
  assert.equal(packages[0].id, 'ops')
  assert.match(packages[0].label, /нет исполнителя/)
})
