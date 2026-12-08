import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/core/db.ts'
import { addDep } from '../../src/core/deps.ts'
import { listEvents } from '../../src/core/events.ts'
import {
  cancelCard,
  finishCard,
  freezeCard,
  rollbackCard,
  takeCard,
  unfreezeCard,
} from '../../src/core/lifecycle.ts'
import { initProject } from '../../src/core/project.ts'
import { release } from '../../src/core/release.ts'
import { addFinding } from '../../src/core/review.ts'
import { listRunCards, startRun } from '../../src/core/runs.ts'
import { runGit } from '../../src/core/git.ts'
import { buildBacklog } from '../../src/core/backlog.ts'
import { renderBacklogPage } from '../../src/core/backlog-view.ts'
import { nowData } from '../../src/core/now.ts'
import { makeBoard, seedCard, seedExecutor } from '../helpers/board.ts'
import { commitGenerated, makeRepo } from '../helpers/repo.ts'
import { getCard } from '../../src/core/cards.ts'

type Board = ReturnType<typeof makeBoard>

function board(t: { after: (fn: () => void) => void }): Board {
  const fixture = makeBoard()
  t.after(fixture.close)
  return fixture
}

function repoBoard(t: { after: (fn: () => void) => void }): { root: string; db: ReturnType<typeof openDb> } {
  const repo = makeRepo()
  initProject(repo.root)
  commitGenerated(repo.root)
  const db = openDb(join(repo.root, '.board', 'board.db'))
  t.after(() => {
    db.close()
    repo.close()
  })
  return { root: repo.root, db }
}

function deliver(root: string, db: ReturnType<typeof openDb>, cardId: string) {
  const card = takeCard(db, { id: cardId, actor: 'developer', root })
  const worktree = join(root, '.worktrees', 'developer')
  mkdirSync(join(worktree, 'src'), { recursive: true })
  writeFileSync(join(worktree, 'src', `${card.id}.txt`), `${card.id}\n`)
  runGit(worktree, ['add', '.'])
  runGit(worktree, ['commit', '-m', card.id])
  return finishCard(db, { id: card.id, actor: 'developer', summary: 'готово', root })
}

test('freeze done с merge: revert, маркеры и целая ветка', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'ready', scope: ['src/**'] })
  const finished = deliver(root, db, card.id)
  assert.equal(finished.status, 'done')

  const frozen = freezeCard(db, {
    id: card.id,
    actor: 'owner',
    reason: 'перенести на следующий релиз',
    root,
  })
  assert.equal(frozen.status, 'frozen')
  assert.equal(frozen.inDev, false)
  assert.equal(frozen.mergeCommit, finished.mergeCommit)
  assert.equal(frozen.note, 'перенести на следующий релиз')
  assert.ok(frozen.revertedAt)
  assert.ok(frozen.revertCommit)
  assert.match(
    listEvents(db, card.id).filter((event) => event.type === 'card.frozen').at(-1)?.note ?? '',
    /revert/,
  )
  assert.throws(() => runGit(root, ['show', `dev:src/${card.id}.txt`]))
  assert.match(runGit(root, ['branch', '--list', `card/${card.id}`]), new RegExp(`card/${card.id}`))
})

test('unfreeze возвращает merge, take вливает dev и снимает маркер', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'ready', scope: ['src/**'] })
  deliver(root, db, card.id)
  freezeCard(db, { id: card.id, actor: 'owner', reason: 'пауза', root })

  const unfrozen = unfreezeCard(db, { id: card.id, actor: 'owner', root })
  assert.equal(unfrozen.status, 'ready')
  assert.equal(unfrozen.revertedAt, null)
  assert.equal(unfrozen.inDev, true)
  assert.ok(unfrozen.revertCommit)
  assert.match(runGit(root, ['show', `dev:src/${card.id}.txt`]), new RegExp(card.id))

  // Ветка та же, dev влит при take, маркер снят.
  const taken = takeCard(db, { id: card.id, actor: 'developer', root })
  assert.equal(taken.status, 'in_progress')
  assert.equal(taken.revertCommit, null)
  assert.equal(taken.branch, `card/${card.id}`)
})

test('rollback убирает merge из dev, вливает dev в ветку и возвращает в работу', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'ready', scope: ['src/**'] })
  db.prepare('update cards set owner_acceptance = 1, owner_acceptance_manual = 1 where id = ?').run(
    card.id,
  )
  const finished = deliver(root, db, card.id)
  assert.equal(finished.status, 'acceptance')

  const rolled = rollbackCard(db, {
    id: card.id,
    actor: 'developer',
    reason: 'владелец не принял',
    root,
  })
  assert.equal(rolled.status, 'in_progress')
  assert.equal(rolled.holder, 'developer')
  assert.equal(rolled.inDev, false)
  assert.equal(rolled.mergeCommit, null)
  assert.throws(() => runGit(root, ['show', `dev:src/${card.id}.txt`]))

  const worktree = join(root, '.worktrees', 'developer')
  assert.match(runGit(worktree, ['show', `HEAD:src/${card.id}.txt`]), new RegExp(card.id))
  assert.doesNotThrow(() =>
    runGit(root, ['merge-base', '--is-ancestor', 'dev', `card/${card.id}`]),
  )
  assert.match(listEvents(db, card.id).at(-1)!.note ?? '', /не принял/)

  // После доработки повторный finish снова вливает уже исправленные файлы.
  writeFileSync(join(worktree, 'src', `${card.id}.txt`), 'исправлено\n')
  runGit(worktree, ['add', '.'])
  runGit(worktree, ['commit', '-m', 'исправлено'])
  const again = finishCard(db, {
    id: card.id,
    actor: 'developer',
    summary: 'исправлено',
    root,
  })
  assert.equal(again.status, 'acceptance')
  assert.match(runGit(root, ['show', `dev:src/${card.id}.txt`]), /исправлено/)
})

test('rollback frozen не делает второй revert и возвращает в работу', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'ready', scope: ['src/**'] })
  deliver(root, db, card.id)
  freezeCard(db, { id: card.id, actor: 'owner', reason: 'пауза', root })

  const rolled = rollbackCard(db, {
    id: card.id,
    actor: 'developer',
    reason: 'владелец просит доработать',
    root,
    basis: { kind: 'owner-instruction', text: 'доработать' },
  })
  assert.equal(rolled.status, 'in_progress')
  assert.equal(rolled.inDev, false)
  assert.throws(() => runGit(root, ['show', `dev:src/${card.id}.txt`]))
  const worktree = join(root, '.worktrees', 'developer')
  assert.match(runGit(worktree, ['show', `HEAD:src/${card.id}.txt`]), new RegExp(card.id))
  assert.throws(
    () => rollbackCard(db, { id: card.id, actor: 'developer', reason: '', root }),
    /причина/,
  )
})

test('rollback владельцем возвращает карточку держателю и не трогает чужую ветку', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'ready', scope: ['src/**'] })
  db.prepare('update cards set owner_acceptance = 1, owner_acceptance_manual = 1 where id = ?').run(
    card.id,
  )
  deliver(root, db, card.id)

  const rolled = rollbackCard(db, {
    id: card.id,
    actor: 'owner',
    reason: 'владелец не принял',
    root,
  })
  assert.equal(rolled.status, 'in_progress')
  assert.equal(rolled.holder, 'developer')
  const worktree = join(root, '.worktrees', 'developer')
  assert.equal(runGit(worktree, ['branch', '--show-current']), `card/${card.id}`)
  assert.match(runGit(worktree, ['show', `HEAD:src/${card.id}.txt`]), new RegExp(card.id))
})

test('rollback сохраняет коммиты ветки, появившиеся после finish', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'ready', scope: ['src/**'] })
  db.prepare('update cards set owner_acceptance = 1, owner_acceptance_manual = 1 where id = ?').run(
    card.id,
  )
  deliver(root, db, card.id)

  const worktree = join(root, '.worktrees', 'developer')
  writeFileSync(join(worktree, 'src', 'review-fix.txt'), 'после ревью\n')
  runGit(worktree, ['add', '.'])
  runGit(worktree, ['commit', '-m', 'review fix'])

  rollbackCard(db, {
    id: card.id,
    actor: 'developer',
    reason: 'доработать после ревью',
    root,
  })
  assert.match(runGit(worktree, ['show', `HEAD:src/${card.id}.txt`]), new RegExp(card.id))
  assert.match(runGit(worktree, ['show', 'HEAD:src/review-fix.txt']), /после ревью/)
  assert.throws(() => runGit(root, ['show', `dev:src/${card.id}.txt`]))
})

test('freeze conflict и unfreeze conflict оставляют карточку в прежнем статусе', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'ready', scope: ['src/**'] })
  deliver(root, db, card.id)

  // Поздняя правка того же файла в dev делает revert конфликтным.
  runGit(root, ['checkout', 'dev'])
  writeFileSync(join(root, 'src', `${card.id}.txt`), 'поздняя\n')
  runGit(root, ['add', '.'])
  runGit(root, ['commit', '-m', 'поздняя правка'])

  assert.throws(
    () => freezeCard(db, { id: card.id, actor: 'owner', reason: 'пауза', root }),
    /конфликт revert/,
  )
  assert.equal(getCard(db, card.id)!.status, 'done')
  assert.equal(runGit(root, ['status', '--porcelain']), '')

  // Убираем конфликтную правку, чтобы проверить конфликт обратного revert.
  runGit(root, ['revert', '--no-edit', 'HEAD'])
  const frozen = freezeCard(db, { id: card.id, actor: 'owner', reason: 'пауза', root })
  assert.equal(frozen.status, 'frozen')
  runGit(root, ['checkout', 'dev'])
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', `${card.id}.txt`), 'ещё одна\n')
  runGit(root, ['add', '.'])
  runGit(root, ['commit', '-m', 'ещё одна правка'])
  assert.throws(
    () => unfreezeCard(db, { id: card.id, actor: 'owner', root }),
    /конфликт revert|dev требует/,
  )
  assert.equal(getCard(db, card.id)!.status, 'frozen')
  assert.equal(runGit(root, ['status', '--porcelain']), '')
})

test('freeze booked, in_progress, main и зависимости', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const booked = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const run = startRun(db, { executorId: 'developer', cardIds: [booked.id], actor: 'developer' })
  const frozen = freezeCard(db, { id: booked.id, actor: 'owner', reason: 'пауза' })
  assert.equal(frozen.status, 'frozen')
  assert.equal(listRunCards(db, run.id)[0].status, 'dropped')
  assert.equal(frozen.position, null)

  const active = seedCard(db, { phase: 'task', status: 'ready', needsMerge: false })
  takeCard(db, { id: active.id, actor: 'developer', root: '' })
  assert.throws(
    () => freezeCard(db, { id: active.id, actor: 'owner', reason: 'пауза' }),
    /finish или block/,
  )

  const request = seedCard(db, { phase: 'request', status: 'new' })
  assert.throws(
    () => freezeCard(db, { id: request.id, actor: 'owner', reason: 'пауза' }),
    /только задачу/,
  )

  const first = seedCard(db, { phase: 'task', status: 'ready', position: 1 })
  const second = seedCard(db, { phase: 'task', status: 'ready', position: 2 })
  freezeCard(db, { id: first.id, actor: 'owner', reason: 'пауза' })
  assert.equal(getCard(db, second.id)!.position, 1)

  const dependency = seedCard(db, { phase: 'task', status: 'done' })
  const dependent = seedCard(db, { phase: 'task', status: 'ready' })
  addDep(db, dependent.id, dependency.id, 'owner', 'зависит')
  freezeCard(db, { id: dependency.id, actor: 'owner', reason: 'пауза' })
  assert.equal(getCard(db, dependent.id)!.status, 'waiting')
})

test('cancel frozen не делает второй revert и сохраняет маркеры', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'ready', scope: ['src/**'] })
  deliver(root, db, card.id)
  const frozen = freezeCard(db, { id: card.id, actor: 'owner', reason: 'пауза', root })
  const head = runGit(root, ['rev-parse', 'dev'])

  const cancelled = cancelCard(db, {
    id: card.id,
    actor: 'owner',
    reason: 'удалить',
    root,
  })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.revertCommit, frozen.revertCommit)
  assert.equal(runGit(root, ['rev-parse', 'dev']), head)
  assert.throws(() => runGit(root, ['show', `dev:src/${card.id}.txt`]))
})

test('take после unfreeze вливает dev и оставляет конфликт агенту', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'ready', scope: ['src/**'] })
  deliver(root, db, card.id)
  freezeCard(db, { id: card.id, actor: 'owner', reason: 'пауза', root })
  unfreezeCard(db, { id: card.id, actor: 'owner', root })

  // Правка в ветке после разморозки + другая правка в dev — реальный конфликт.
  const worktree = join(root, '.worktrees', 'developer')
  runGit(worktree, ['checkout', `card/${card.id}`])
  writeFileSync(join(worktree, 'src', `${card.id}.txt`), 'ветка\n')
  runGit(worktree, ['add', '.'])
  runGit(worktree, ['commit', '-m', 'правка ветки'])

  runGit(root, ['checkout', 'dev'])
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', `${card.id}.txt`), 'конфликт\n')
  runGit(root, ['add', '.'])
  runGit(root, ['commit', '-m', 'конфликт'])

  const current = getCard(db, card.id)!
  assert.ok(current.revertCommit, 'маркер разморозки')
  assert.equal(current.branch, `card/${card.id}`)
  assert.match(runGit(root, ['branch', '--list', `card/${card.id}`]), new RegExp(`card/${card.id}`))
  assert.match(runGit(root, ['show', `dev:src/${card.id}.txt`]), /конфликт/)

  const taken = takeCard(db, { id: card.id, actor: 'developer', root })
  assert.equal(taken.status, 'in_progress')
  assert.equal(taken.revertCommit, null)
  assert.match(runGit(worktree, ['status', '--porcelain']), /^UU /m)
})

test('release не выпускает frozen и не блокируется её находкой', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const frozenCard = seedCard(db, { phase: 'task', status: 'ready', scope: ['src/**'] })
  const releasedCard = seedCard(db, { phase: 'task', status: 'ready', scope: ['src/**'] })
  deliver(root, db, frozenCard.id)
  deliver(root, db, releasedCard.id)
  freezeCard(db, { id: frozenCard.id, actor: 'owner', reason: 'следующий релиз', root })
  addFinding(db, {
    cardId: frozenCard.id,
    reviewer: 'reviewer-1',
    severity: 'critical',
    text: 'найдено в замороженной',
  })

  release(db, root, 'owner', { noReview: true, reason: 'тест' })
  assert.throws(() => runGit(root, ['show', `main:src/${frozenCard.id}.txt`]))
  assert.match(runGit(root, ['show', `main:src/${releasedCard.id}.txt`]), new RegExp(releasedCard.id))

  // После разморозки код снова в dev, релиз должен ждать finish.
  unfreezeCard(db, { id: frozenCard.id, actor: 'owner', root })
  assert.throws(
    () => release(db, root, 'owner', { noReview: true, reason: 'тест' }),
    /не done|заблокирован/,
  )
})

test('freeze в main запрещён', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'ready', scope: ['src/**'] })
  deliver(root, db, card.id)
  runGit(root, ['checkout', 'main'])
  runGit(root, ['merge', '--no-ff', 'dev', '-m', 'release'])
  runGit(root, ['checkout', 'dev'])

  assert.throws(
    () => freezeCard(db, { id: card.id, actor: 'owner', reason: 'поздно', root }),
    /уже в main/,
  )
  assert.equal(getCard(db, card.id)!.status, 'done')
})

test('пакетный release не берёт frozen', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'ready', scope: ['src/**'] })
  deliver(root, db, card.id)
  freezeCard(db, { id: card.id, actor: 'owner', reason: 'следующий релиз', root })

  assert.throws(
    () => release(db, root, 'owner', { noReview: true, reason: 'тест', package: 'developer' }),
    /нет карточек/,
  )
})

test('frozen виден в бэклоге отдельно и не попадает в now', (t) => {
  const { db, root } = board(t)
  const card = seedCard(db, { phase: 'task', status: 'frozen', title: 'Замороженная' })
  db.prepare('update cards set note = ? where id = ?').run('ждёт релиза', card.id)

  const backlog = buildBacklog(db)
  assert.equal(backlog.frozen.length, 1)
  assert.equal(backlog.frozen[0].note, 'ждёт релиза')
  assert.match(renderBacklogPage(backlog), /Замороженные/)
  assert.ok(
    !(nowData(db, { view: 3, executorId: 'owner', root }).cards ?? []).some(
      (item) => item.status === 'frozen',
    ),
  )
})

test('freeze/unfreeze требуют владельца или поручения', (t) => {
  const { db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const card = seedCard(db, { phase: 'task', status: 'done' })
  assert.throws(
    () => freezeCard(db, { id: card.id, actor: 'developer', reason: 'пауза' }),
    /владельц|поручен/,
  )
  const frozen = freezeCard(db, {
    id: card.id,
    actor: 'developer',
    reason: 'пауза',
    basis: { kind: 'owner-instruction', text: 'заморозь' },
  })
  assert.equal(frozen.status, 'frozen')
  assert.throws(
    () => unfreezeCard(db, { id: card.id, actor: 'developer' }),
    /владельц|поручен/,
  )
})
