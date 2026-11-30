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

test('CLI freeze/unfreeze: владелец и поручение', (t) => {
  const fixture = makeBoard()
  t.after(fixture.close)
  const { root, db } = fixture
  const card = seedCard(db, { phase: 'task', status: 'done', title: 'Заморозить' })

  const denied = run(root, ['card', 'freeze', card.id, '--reason', 'пауза', '--as', 'developer'])
  assert.equal(denied.code, 3)
  assert.match(denied.err, /владельц|поручен/)

  const frozen = run(root, [
    'card', 'freeze', card.id, '--reason', 'следующий релиз', '--as', 'developer',
    '--on-instruction', 'заморозь до следующего релиза',
  ])
  assert.equal(frozen.code, 0, frozen.err)
  const listed = run(root, ['card', 'list', '--status', 'frozen', '--json'])
  assert.equal(listed.code, 0, listed.err)
  assert.equal((JSON.parse(listed.out) as Array<{ id: string }>)[0].id, card.id)

  const ordinary = run(root, ['card', 'list', '--json'])
  assert.equal(ordinary.code, 0, ordinary.err)
  assert.ok(!(JSON.parse(ordinary.out) as Array<{ id: string }>).some((item) => item.id === card.id))

  const unfrozen = run(root, ['card', 'unfreeze', card.id, '--as', 'owner'])
  assert.equal(unfrozen.code, 0, unfrozen.err)
  const ready = run(root, ['card', 'show', card.id, '--json'])
  assert.equal((JSON.parse(ready.out) as { status: string }).status, 'ready')
})

test('CLI unfreeze требует замороженную карточку', (t) => {
  const fixture = makeBoard()
  t.after(fixture.close)
  const { root, db } = fixture
  const card = seedCard(db, { phase: 'task', status: 'ready', title: 'Не заморожена' })
  const result = run(root, ['card', 'unfreeze', card.id, '--as', 'owner'])
  assert.equal(result.code, 3)
  assert.match(result.err, /не заморожена/)
})
