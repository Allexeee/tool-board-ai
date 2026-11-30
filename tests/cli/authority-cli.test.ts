import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { getCard } from '../../src/core/cards.ts'
import { openDb } from '../../src/core/db.ts'
import { appendEvent } from '../../src/core/events.ts'
import { seedCard } from '../helpers/board.ts'

const bin = resolve('bin/board.ts')

function run(
  dir: string,
  args: string[],
  env: Record<string, string | undefined> = {},
) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, BOARD_ALLOW_GLOBAL: '1', BOARD_ACTOR: '', ...env },
    windowsHide: true,
  })
  return { code: result.status, out: result.stdout ?? '', err: result.stderr ?? '' }
}

function project(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'board-auth-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const init = run(dir, ['init'])
  assert.equal(init.code, 0, init.err)
  return dir
}

test('команда без актора падает, с актором — работает', (t) => {
  const dir = project(t)

  const missing = run(dir, ['card', 'add', '--group', 'UI', '--title', 'x', '--skill', 'dev'])
  assert.equal(missing.code, 3)
  assert.match(missing.err, /--as/)

  const added = run(dir, [
    'card', 'add', '--group', 'UI', '--title', 'x', '--skill', 'dev', '--as', 'developer',
  ])
  assert.equal(added.code, 0, added.err)
})

test('owner-действие требует поручения и показывает основание', (t) => {
  const dir = project(t)
  const db = openDb(join(dir, '.board', 'board.db'))
  try {
    const card = seedCard(db, { phase: 'task', status: 'acceptance' })

    const denied = run(dir, ['card', 'accept', card.id, '--as', 'developer'])
    assert.equal(denied.code, 3)
    assert.match(denied.err, /владелец/)

    const accepted = run(dir, [
      'card', 'accept', card.id,
      '--as', 'developer',
      '--on-instruction', 'владелец сказал в чате: прими',
    ])
    assert.equal(accepted.code, 0, accepted.err)
    assert.equal(getCard(db, card.id)!.status, 'done')

    const shown = run(dir, ['card', 'show', card.id, '--events'])
    assert.equal(shown.code, 0, shown.err)
    assert.match(shown.out, /по поручению владельца/)
    assert.match(shown.out, /прими/)
  } finally {
    db.close()
  }
})

test('старое owner-событие без основания показывается честно', (t) => {
  const dir = project(t)
  const db = openDb(join(dir, '.board', 'board.db'))
  const card = seedCard(db, { phase: 'task', status: 'ready' })
  appendEvent(db, {
    type: 'card.approved',
    actor: 'developer',
    subject: card.id,
    before: card,
    after: card,
  })
  db.close()

  const shown = run(dir, ['card', 'show', card.id, '--events'])
  assert.equal(shown.code, 0, shown.err)
  assert.match(shown.out, /основание не записано/)
})

test('release без поручения не проходит', (t) => {
  const dir = project(t)
  const denied = run(dir, ['release', '--as', 'developer'])
  assert.equal(denied.code, 3)
  assert.match(denied.err, /владелец/)
})

test('executor add — owner-действие', (t) => {
  const dir = project(t)

  const denied = run(dir, ['executor', 'add', 'worker-9', '--kind', 'agent', '--skills', 'dev', '--as', 'developer'])
  assert.equal(denied.code, 3)
  assert.match(denied.err, /владелец/)

  const allowed = run(dir, [
    'executor', 'add', 'worker-9', '--kind', 'agent', '--skills', 'dev',
    '--as', 'developer', '--on-instruction', 'добавь исполнителя',
  ])
  assert.equal(allowed.code, 0, allowed.err)
})
