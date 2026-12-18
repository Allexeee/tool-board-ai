import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { makeBoard, seedCard } from '../helpers/board.ts'

const bin = resolve('bin/board.ts')

function run(dir: string, args: string[]) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, BOARD_ALLOW_GLOBAL: '1' },
    windowsHide: true,
  })
  return { code: result.status, out: result.stdout ?? '', err: result.stderr ?? '' }
}

function json(dir: string, args: string[]) {
  const result = run(dir, [...args, '--json'])
  assert.equal(result.code, 0, result.err)
  return JSON.parse(result.out)
}

test('counter add/list/include/exclude/rename/remove через CLI', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const card = seedCard(board.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    title: 'Карточка в счётчике',
  })

  const added = json(board.root, ['counter', 'add', 'Запуск', '--as', 'developer'])
  assert.equal(added.name, 'Запуск')

  const empty = json(board.root, ['counter', 'list'])
  assert.deepEqual(empty[0].cards, [])

  const included = json(board.root, [
    'counter',
    'include',
    'Запуск',
    card.id,
    '--as',
    'developer',
  ])
  assert.deepEqual(included.cards.map((item: { id: string }) => item.id), [card.id])

  const listed = json(board.root, ['counter', 'list'])
  assert.equal(listed[0].name, 'Запуск')
  assert.equal(listed[0].cards.length, 1)

  const renamed = json(board.root, [
    'counter',
    'rename',
    'Запуск',
    'Цель',
    '--as',
    'developer',
  ])
  assert.equal(renamed.name, 'Цель')

  const excluded = json(board.root, [
    'counter',
    'exclude',
    'Цель',
    card.id,
    '--as',
    'developer',
  ])
  assert.deepEqual(excluded.cards, [])

  const removed = json(board.root, ['counter', 'remove', 'Цель', '--as', 'developer'])
  assert.equal(removed.name, 'Цель')
  assert.deepEqual(json(board.root, ['counter', 'list']), [])

  const missing = run(board.root, ['counter', 'include', 'Нет', card.id, '--as', 'developer'])
  assert.equal(missing.code, 3)
  assert.match(missing.err, /не найден/)
})
