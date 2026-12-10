import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { getCard } from '../../src/core/cards.ts'
import { openDb } from '../../src/core/db.ts'
import {
  isAncestor,
  mergeToDev,
  refreshMergeState,
  runGit,
  startCardBranch,
} from '../../src/core/git.ts'
import { acceptCard, cancelCard, finishCard } from '../../src/core/lifecycle.ts'
import { initProject } from '../../src/core/project.ts'
import { release } from '../../src/core/release.ts'
import { collectPackage, submitPackage, waiveReview } from '../../src/core/review.ts'
import { updateSettings } from '../../src/core/settings.ts'
import type { Card } from '../../src/core/types.ts'
import { seedCard, seedExecutor } from '../helpers/board.ts'
import { commitGenerated, makeRepo } from '../helpers/repo.ts'

interface RepoBoard {
  root: string
  db: DatabaseSync
}

/** Доска внутри временного git-репозитория: release и revert трогают dev/main. */
function repoBoard(t: { after: (fn: () => void) => void }): RepoBoard {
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

/**
 * Реальный merge карточки в dev: ветка, коммит, mergeToDev. Возвращает карточку
 * с `merge_commit` и `in_dev=1` в нужном статусе.
 */
function merged(
  root: string,
  db: DatabaseSync,
  status: Card['status'],
  executor: string,
  skill = 'dev',
): Card {
  const card = seedCard(db, { phase: 'task', status: 'booked', skill })
  const { branch, worktree } = startCardBranch(root, executor, card)
  mkdirSync(join(worktree, 'src'), { recursive: true })
  writeFileSync(join(worktree, 'src', `${card.id}.txt`), `${card.id}\n`)
  runGit(worktree, ['add', '.'])
  runGit(worktree, ['commit', '-m', card.id])
  const merge = mergeToDev(root, branch, card.id)
  db.prepare('update cards set status = ?, merge_commit = ?, in_dev = 1, in_main = 0 where id = ?').run(
    status,
    merge,
    card.id,
  )
  if (status === 'done') {
    waiveReview(db, { cardId: card.id, actor: 'owner', reason: 'test: release-гейт' })
  }
  return getCard(db, card.id)!
}

test('release блокируется на карточке в dev не в done и обновляет in_main после done', (t) => {
  const { root, db } = repoBoard(t)
  const done = merged(root, db, 'done', 'dev-a')
  const review = merged(root, db, 'review', 'dev-b')

  assert.throws(() => release(db, root, 'owner'), /не done/)

  db.prepare("update cards set status = 'done' where id = ?").run(review.id)
  waiveReview(db, { cardId: review.id, actor: 'owner', reason: 'test: release-гейт' })

  const result = release(db, root, 'owner')
  assert.equal(result.commit.length, 40)
  assert.equal(getCard(db, done.id)!.inMain, true)
  assert.equal(getCard(db, review.id)!.inMain, true)
})

test('release: явный package.path не найден — понятная ошибка', (t) => {
  const { root, db } = repoBoard(t)
  updateSettings(root, { package: { path: 'app/package.json' } })

  assert.throws(
    () => release(db, root, 'owner'),
    /package\.json проекта не найден/,
  )
})

test('release блокируется на done без ревью и waiver', (t) => {
  const { root, db } = repoBoard(t)
  const card = merged(root, db, 'done', 'dev-a')
  db.prepare("delete from events where subject = ? and type = 'card.review_waived'").run(card.id)

  assert.throws(() => release(db, root, 'owner'), /нет ревью/)
})

test('профиль high не блокирует release из-за открытого important', (t) => {
  const { root, db } = repoBoard(t)
  merged(root, db, 'done', 'dev-a')
  const important = seedCard(db, { phase: 'request', status: 'new', skill: 'dev' })
  db.prepare("update cards set severity = 'important' where id = ?").run(important.id)
  updateSettings(root, { review: { profile: 'high' } })

  assert.equal(release(db, root, 'owner').commit.length, 40)

  db.prepare("update cards set status = 'done' where id = ?").run(important.id)
})

test('критическая находка блокирует release, пока не закрыта', (t) => {
  const { root, db } = repoBoard(t)
  merged(root, db, 'done', 'dev-a')
  const critical = seedCard(db, { phase: 'request', status: 'new', skill: 'dev' })
  db.prepare("update cards set severity = 'critical' where id = ?").run(critical.id)

  assert.throws(() => release(db, root, 'owner'), /находк/)

  db.prepare("update cards set status = 'done' where id = ?").run(critical.id)
  assert.equal(release(db, root, 'owner').commit.length, 40)
})

test('needs_merge=false в review не блокирует release', (t) => {
  const { root, db } = repoBoard(t)
  merged(root, db, 'done', 'dev-a')
  const noMerge = seedCard(db, { phase: 'task', status: 'review', skill: 'dev' })
  db.prepare('update cards set needs_merge = 0 where id = ?').run(noMerge.id)

  assert.equal(release(db, root, 'owner').commit.length, 40)
})

test('cancel с root создаёт revert-коммит, и release после этого проходит', (t) => {
  const { root, db } = repoBoard(t)
  const card = merged(root, db, 'done', 'dev-a')

  const cancelled = cancelCard(db, { id: card.id, actor: 'owner', reason: 'не нужно', root })
  assert.equal(cancelled.status, 'cancelled')
  assert.ok(cancelled.revertedAt !== null)
  assert.ok(cancelled.revertCommit !== null)
  assert.equal(isAncestor(root, cancelled.revertCommit!, 'dev'), true)

  // reverted_at снимает карточку из release-гейта
  const result = release(db, root, 'owner')
  assert.equal(result.commit.length, 40)
})

test('конфликт revert оставляет карточку без изменений', (t) => {
  const { root, db } = repoBoard(t)
  const a = merged(root, db, 'done', 'dev-a')

  // B меняет файл, который создал A: revert A конфликтует с B.
  const bCard = seedCard(db, { phase: 'task', status: 'booked', skill: 'dev' })
  const { branch, worktree } = startCardBranch(root, 'dev-b', bCard)
  writeFileSync(join(worktree, 'src', `${a.id}.txt`), 'changed\n')
  runGit(worktree, ['add', '.'])
  runGit(worktree, ['commit', '-m', 'B'])
  mergeToDev(root, branch, 'B')

  const before = getCard(db, a.id)!
  assert.throws(
    () => cancelCard(db, { id: a.id, actor: 'owner', reason: 'передумал', root }),
    /конфликт revert|revert/,
  )
  const after = getCard(db, a.id)!
  assert.equal(after.status, before.status)
  assert.equal(after.revertedAt, null)
  assert.equal(after.revertCommit, null)
})

test('release доступен только владельцу', (t) => {
  const { root, db } = repoBoard(t)
  merged(root, db, 'done', 'dev-a')

  assert.throws(() => release(db, root, 'developer'), /владел/)
})

test('refreshMergeState без merge_commit ставит in_dev/in_main в false', (t) => {
  const { root, db } = repoBoard(t)
  const card = seedCard(db, { phase: 'task', status: 'done', skill: 'dev' })
  db.prepare('update cards set needs_merge = 0 where id = ?').run(card.id)

  const refreshed = refreshMergeState(db, root, getCard(db, card.id)!)
  assert.equal(refreshed.inDev, false)
  assert.equal(refreshed.inMain, false)
})

test('release блокирует карточку review с кодом в dev, даже если in_dev=0', (t) => {
  const { root, db } = repoBoard(t)
  const review = merged(root, db, 'review', 'dev-a')
  db.prepare('update cards set in_dev = 0 where id = ?').run(review.id)

  assert.throws(() => release(db, root, 'owner'), /не done/)
  assert.equal(getCard(db, review.id)!.inDev, true)
})

test('release не блокируется ложным in_dev: коммит не в dev', (t) => {
  const { root, db } = repoBoard(t)
  merged(root, db, 'done', 'dev-a')

  const card = seedCard(db, {
    phase: 'task',
    status: 'booked',
    skill: 'dev',
    scope: ['src/**'],
  })
  const { branch, worktree } = startCardBranch(root, 'dev-x', card)
  mkdirSync(join(worktree, 'src'), { recursive: true })
  writeFileSync(join(worktree, 'src', `${card.id}.txt`), 'x\n')
  runGit(worktree, ['add', '.'])
  runGit(worktree, ['commit', '-m', card.id])
  const commit = runGit(worktree, ['rev-parse', 'HEAD'])
  db.prepare('update cards set status = ?, branch = ?, merge_commit = ?, in_dev = 1 where id = ?').run(
    'review',
    branch,
    commit,
    card.id,
  )

  assert.equal(release(db, root, 'owner').commit.length, 40)
  assert.equal(getCard(db, card.id)!.inDev, false)
})

test('повторный finish на уже слитой карточке не мержит второй раз', (t) => {
  const { root, db } = repoBoard(t)
  const card = seedCard(db, {
    phase: 'task',
    status: 'booked',
    skill: 'dev',
    scope: ['src/**'],
  })
  const { branch, worktree } = startCardBranch(root, 'developer', card)
  mkdirSync(join(worktree, 'src'), { recursive: true })
  writeFileSync(join(worktree, 'src', `${card.id}.txt`), 'x\n')
  runGit(worktree, ['add', '.'])
  runGit(worktree, ['commit', '-m', card.id])
  const merge = mergeToDev(root, branch, card.id)

  // Падение между git и БД: merge уже в dev, карточка ещё в работе без merge_commit.
  db.prepare(
    "update cards set status = 'in_progress', holder = 'developer', branch = ?, needs_merge = 1 where id = ?",
  ).run(branch, card.id)
  const before = runGit(root, ['rev-list', '--merges', '--count', 'dev'])

  const finished = finishCard(db, { id: card.id, actor: 'developer', summary: 'готово', root })
  assert.equal(finished.mergeCommit, merge)
  assert.equal(finished.inDev, true)
  assert.equal(finished.status, 'done')
  assert.equal(runGit(root, ['rev-list', '--merges', '--count', 'dev']), before)
})

test('finish с merge_commit вне dev даёт ошибку рассинхрона', (t) => {
  const { root, db } = repoBoard(t)
  const card = seedCard(db, {
    phase: 'task',
    status: 'booked',
    skill: 'dev',
    scope: ['src/**'],
  })
  const { branch, worktree } = startCardBranch(root, 'developer', card)
  mkdirSync(join(worktree, 'src'), { recursive: true })
  writeFileSync(join(worktree, 'src', `${card.id}.txt`), 'x\n')
  runGit(worktree, ['add', '.'])
  runGit(worktree, ['commit', '-m', card.id])
  const commit = runGit(worktree, ['rev-parse', 'HEAD'])

  db.prepare(
    "update cards set status = 'in_progress', holder = 'developer', branch = ?, needs_merge = 1, merge_commit = ? where id = ?",
  ).run(branch, commit, card.id)

  assert.throws(
    () => finishCard(db, { id: card.id, actor: 'developer', summary: 'готово', root }),
    /рассинхрон/,
  )
})

test('finish после reopen мержит новые коммиты ветки', (t) => {
  const { root, db } = repoBoard(t)
  const card = seedCard(db, {
    phase: 'task',
    status: 'booked',
    skill: 'dev',
    scope: ['src/**'],
  })
  const { branch, worktree } = startCardBranch(root, 'developer', card)
  mkdirSync(join(worktree, 'src'), { recursive: true })
  writeFileSync(join(worktree, 'src', `${card.id}.txt`), '1\n')
  runGit(worktree, ['add', '.'])
  runGit(worktree, ['commit', '-m', 'first'])
  const first = mergeToDev(root, branch, card.id)

  // Reopen: в ветке появился новый коммит, старый merge уже в dev.
  writeFileSync(join(worktree, 'src', `${card.id}.txt`), '2\n')
  runGit(worktree, ['add', '.'])
  runGit(worktree, ['commit', '-m', 'second'])
  const tip = runGit(worktree, ['rev-parse', 'HEAD'])
  db.prepare(
    "update cards set status = 'in_progress', holder = 'developer', branch = ?, needs_merge = 1, merge_commit = ? where id = ?",
  ).run(branch, first, card.id)

  const finished = finishCard(db, { id: card.id, actor: 'developer', summary: 'готово', root })
  assert.notEqual(finished.mergeCommit, first)
  assert.equal(isAncestor(root, tip, 'dev'), true)
})

test('release всегда требует пакет, даже после run-ревью и при low', (t) => {
  const { root, db } = repoBoard(t)
  const card = merged(root, db, 'done', 'dev-a')
  db.prepare("delete from events where subject = ? and type = 'card.review_waived'").run(card.id)
  db.prepare(
    "insert into reviews (card_id, reviewer, verdict, at, kind) values (?, 'r', 'done', ?, 'run')",
  ).run(card.id, new Date().toISOString())
  updateSettings(root, { review: { profile: 'low' } })

  assert.throws(() => release(db, root, 'owner'), /пакет|ревью/)

  const packed = collectPackage(db, root)
  assert.deepEqual(packed.map((item) => item.id), [card.id])
  submitPackage(db, { actor: 'reviewer', verdict: 'done', cards: packed })
  assert.equal(release(db, root, 'owner').commit.length, 40)
})

test('release требует и ревью карточки, и пакет', (t) => {
  const { root, db } = repoBoard(t)
  const card = merged(root, db, 'done', 'dev-a')
  db.prepare("delete from events where subject = ? and type = 'card.review_waived'").run(card.id)

  assert.throws(() => release(db, root, 'owner'), /нет ревью/)

  db.prepare(
    "insert into reviews (card_id, reviewer, verdict, at, kind) values (?, 'r', 'done', ?, 'run')",
  ).run(card.id, new Date().toISOString())
  assert.throws(() => release(db, root, 'owner'), /пакет|ревью/)

  const packed = collectPackage(db, root)
  assert.deepEqual(packed.map((item) => item.id), [card.id])
  const pass = submitPackage(db, { actor: 'reviewer', verdict: 'done', cards: packed })
  assert.equal(pass.commits.length, 1)
  assert.deepEqual(collectPackage(db, root), [])
  assert.equal(release(db, root, 'owner').commit.length, 40)
})

test('collectPackage --since отсекает коммиты старше базы', (t) => {
  const { root, db } = repoBoard(t)
  const first = merged(root, db, 'done', 'dev-a')
  const second = merged(root, db, 'done', 'dev-b')

  const since = collectPackage(db, root, { since: first.mergeCommit })
  assert.deepEqual(since.map((item) => item.id), [second.id])
  assert.equal(collectPackage(db, root).length, 2)
})

test('release --no-review требует reason и пишет отказ в журнал', (t) => {
  const { root, db } = repoBoard(t)
  const card = merged(root, db, 'done', 'dev-a')
  db.prepare("delete from events where subject = ? and type = 'card.review_waived'").run(card.id)

  assert.throws(() => release(db, root, 'owner', { noReview: true }), /--reason/)

  const result = release(db, root, 'owner', { noReview: true, reason: 'срочный фикс' })
  assert.equal(result.reviewWaived, true)
  const event = db
    .prepare("select actor, note from events where type = 'release.review_waived' limit 1")
    .get() as { actor: string; note: string } | undefined
  assert.equal(event?.actor, 'owner')
  assert.equal(event?.note, 'срочный фикс')
})

test('release --package переносит только выбранного исполнителя', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const devCard = merged(root, db, 'done', 'dev-a')
  const content = merged(root, db, 'done', 'content-a', 'content')
  db.prepare("delete from events where subject = ? and type = 'card.review_waived'").run(content.id)
  const stillInReview = merged(root, db, 'review', 'content-b', 'content')

  const result = release(db, root, 'owner', { package: 'developer' })
  assert.equal(result.commit.length, 40)
  assert.equal(getCard(db, devCard.id)!.inMain, true)
  assert.equal(getCard(db, content.id)!.inMain, false)
  assert.equal(getCard(db, stillInReview.id)!.inMain, false)

  assert.match(runGit(root, ['show', `main:src/${devCard.id}.txt`]), new RegExp(devCard.id))
  assert.throws(() => runGit(root, ['show', `main:src/${content.id}.txt`]))
  assert.throws(() => runGit(root, ['show', `main:src/${stillInReview.id}.txt`]))
})

test('release --package: конфликт переноса не меняет main', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'content', skills: ['content'] })
  const card = seedCard(db, { phase: 'task', status: 'booked', skill: 'content' })
  const { branch, worktree } = startCardBranch(root, 'content-a', card)
  mkdirSync(join(worktree, 'src'), { recursive: true })
  writeFileSync(join(worktree, 'src', 'conflict.txt'), 'dev\n')
  runGit(worktree, ['add', '.'])
  runGit(worktree, ['commit', '-m', card.id])
  const merge = mergeToDev(root, branch, card.id)
  db.prepare('update cards set status = ?, merge_commit = ?, in_dev = 1 where id = ?').run(
    'done',
    merge,
    card.id,
  )
  waiveReview(db, { cardId: card.id, actor: 'owner', reason: 'test: package conflict' })

  // main уходит вперёд независимо: тот же файл, другая строка.
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'conflict.txt'), 'main\n')
  runGit(root, ['add', '.'])
  runGit(root, ['commit', '-m', 'main side'])
  const before = runGit(root, ['rev-parse', 'HEAD'])

  assert.throws(
    () => release(db, root, 'owner', { package: 'content' }),
    /конфликт переноса/,
  )
  assert.equal(runGit(root, ['rev-parse', 'HEAD']), before)
  assert.equal(runGit(root, ['show', 'main:src/conflict.txt']).trim(), 'main')
})

test('release ждёт приёмку владельцем и проходит после accept', (t) => {
  const { root, db } = repoBoard(t)
  const card = merged(root, db, 'done', 'dev-a')
  db.prepare("update cards set status = 'acceptance', done_at = null where id = ?").run(card.id)

  assert.throws(() => release(db, root, 'owner'), /приёмки/)
  acceptCard(db, { id: card.id, actor: 'owner' })
  assert.equal(release(db, root, 'owner').commit.length, 40)
})

test('release берёт версию из package.path вложенного пакета', (t) => {
  const { root, db } = repoBoard(t)
  mkdirSync(join(root, 'app'), { recursive: true })
  writeFileSync(join(root, 'app', 'package.json'), JSON.stringify({ version: '1.0.0' }))
  updateSettings(root, { package: { path: 'app/package.json' } })
  runGit(root, ['tag', 'v1.0.0'])

  assert.throws(
    () => release(db, root, 'owner', { noReview: true, reason: 'тест' }),
    /версия 1\.0\.0.*v1\.0\.0/,
  )
})

test('release ставит тег версии и требует bump перед повторным релизом', (t) => {
  const { root, db } = repoBoard(t)
  merged(root, db, 'done', 'developer')

  const first = release(db, root, 'owner')
  assert.ok(first.commit)

  const version = (
    JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      version: string
    }
  ).version
  const tags = runGit(root, ['tag', '--list'])
  assert.match(tags, new RegExp(`^v${version.replace(/\./g, '\\.')}$`, 'm'))
  assert.equal(runGit(root, ['rev-parse', `v${version}^{commit}`]).trim(), first.commit)

  const second = release(db, root, 'owner')
  assert.ok(second.commit)
  const after = runGit(root, ['tag', '--list']).trim().split('\n').filter(Boolean)
  assert.equal(after.filter((tag) => tag === `v${version}`).length, 1)
})

test('release с package.json требует версию новее последнего тега', (t) => {
  const { root, db } = repoBoard(t)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'host', version: '1.4.7' }))
  runGit(root, ['add', 'package.json'])
  runGit(root, ['commit', '-m', 'host package'])
  merged(root, db, 'done', 'developer')

  release(db, root, 'owner')
  runGit(root, ['checkout', 'dev'])
  writeFileSync(join(root, 'extra.txt'), 'x\n')
  runGit(root, ['add', '.'])
  runGit(root, ['commit', '-m', 'extra dev change'])
  runGit(root, ['checkout', 'main'])
  const mainBefore = runGit(root, ['rev-parse', 'main'])
  assert.throws(() => release(db, root, 'owner'), /не новее/)
  assert.equal(runGit(root, ['rev-parse', 'main']), mainBefore)
})

test('critical из пакета блокирует релиз у done-карточки в dev', (t) => {
  const { root, db } = repoBoard(t)
  const card = merged(root, db, 'done', 'developer')

  const packed = collectPackage(db, root)
  assert.deepEqual(packed.map((item) => item.id), [card.id])

  submitPackage(db, {
    actor: 'reviewer-1',
    verdict: 'done',
    cards: packed,
    findings: [{ severity: 'critical', text: 'нет теста на отказ', cardId: card.id }],
  })

  assert.throws(() => release(db, root, 'owner'), /находк/)
})

test('release: несколько пакетов требуют выбора, явный пакет выпускает только его', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  seedExecutor(db, { id: 'marketer', skills: ['marketing'] })
  const devCard = merged(root, db, 'done', 'developer', 'dev')
  const marketingCard = merged(root, db, 'done', 'marketer', 'marketing')
  const mainBefore = runGit(root, ['rev-parse', 'main'])

  assert.throws(() => release(db, root, 'owner'), /нескольких пакетов релиза/)
  assert.equal(runGit(root, ['rev-parse', 'main']), mainBefore)

  const result = release(db, root, 'owner', { package: 'developer' })
  assert.equal(result.commit.length, 40)
  assert.equal(getCard(db, devCard.id)!.inMain, true)
  assert.equal(getCard(db, marketingCard.id)!.inMain, false)
  assert.equal(getCard(db, marketingCard.id)!.inDev, true)
})

test('release --all выпускает все пакеты, конфликт с --package отвергается', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  seedExecutor(db, { id: 'marketer', skills: ['marketing'] })
  const devCard = merged(root, db, 'done', 'developer', 'dev')
  const marketingCard = merged(root, db, 'done', 'marketer', 'marketing')
  const mainBefore = runGit(root, ['rev-parse', 'main'])

  assert.throws(
    () => release(db, root, 'owner', { all: true, package: 'developer' }),
    /одновременно/,
  )
  assert.equal(runGit(root, ['rev-parse', 'main']), mainBefore)

  const result = release(db, root, 'owner', { all: true })
  assert.equal(result.commit.length, 40)
  assert.equal(getCard(db, devCard.id)!.inMain, true)
  assert.equal(getCard(db, marketingCard.id)!.inMain, true)
})

test('release пакета блокируется незавершённой карточкой того же пакета', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  merged(root, db, 'done', 'developer', 'dev')
  merged(root, db, 'review', 'developer', 'dev')
  const mainBefore = runGit(root, ['rev-parse', 'main'])

  assert.throws(
    () => release(db, root, 'owner', { package: 'developer' }),
    /не done|review/,
  )
  assert.equal(runGit(root, ['rev-parse', 'main']), mainBefore)
})

test('collectPackage: --since применяется после выбора пакета', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  seedExecutor(db, { id: 'marketer', skills: ['marketing'] })
  const devCard = merged(root, db, 'done', 'developer', 'dev')
  merged(root, db, 'done', 'marketer', 'marketing')

  assert.throws(
    () => collectPackage(db, root, { since: devCard.mergeCommit }),
    /нескольких пакетов релиза/,
  )
})

test('collectPackage: несколько пакетов требуют выбора, пакет фильтрует карточки', (t) => {
  const { root, db } = repoBoard(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  seedExecutor(db, { id: 'marketer', skills: ['marketing'] })
  const devCard = merged(root, db, 'done', 'developer', 'dev')
  const marketingCard = merged(root, db, 'done', 'marketer', 'marketing')

  assert.throws(() => collectPackage(db, root), /нескольких пакетов релиза/)
  assert.deepEqual(
    collectPackage(db, root, { packages: 'developer' }).map((item) => item.id),
    [devCard.id],
  )
  const all = collectPackage(db, root, { all: true }).map((item) => item.id)
  assert.deepEqual(new Set(all), new Set([devCard.id, marketingCard.id]))
})
