import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { resolveBranches, runGit, isAncestor } from '../../src/core/git.ts'
import { initProject } from '../../src/core/project.ts'
import { readSettings, updateSettings } from '../../src/core/settings.ts'
import { makeRepo, commitGenerated } from '../helpers/repo.ts'
import { openDb } from '../../src/core/db.ts'
import { seedCard as seed, seedExecutor } from '../helpers/board.ts'
import { takeCard, finishCard, reopenCard } from '../../src/core/lifecycle.ts'
import { listEvents } from '../../src/core/events.ts'
import { mkdirSync, writeFileSync } from 'node:fs'

test('resolveBranches: по умолчанию main и dev', (t) => {
  const repo = makeRepo()
  t.after(() => repo.close())
  initProject(repo.root)

  assert.deepEqual(resolveBranches(repo.root), { main: 'main', dev: 'dev' })
})

test('resolveBranches: master и develop определяются по git', (t) => {
  const repo = makeRepo()
  t.after(() => repo.close())
  runGit(repo.root, ['branch', '-m', 'main', 'master'])
  runGit(repo.root, ['branch', '-m', 'dev', 'develop'])
  initProject(repo.root)

  assert.deepEqual(resolveBranches(repo.root), { main: 'master', dev: 'develop' })
})

test('resolveBranches: настройка важнее автодетекта, пустая — снова авто', (t) => {
  const repo = makeRepo()
  t.after(() => repo.close())
  initProject(repo.root)

  updateSettings(repo.root, { branches: { main: 'trunk', dev: 'integration' } })
  assert.deepEqual(resolveBranches(repo.root), { main: 'trunk', dev: 'integration' })

  updateSettings(repo.root, { branches: { main: '', dev: '' } })
  assert.deepEqual(resolveBranches(repo.root), { main: 'main', dev: 'dev' })
})

test('settings: branches по умолчанию null и пишутся в файл', (t) => {
  const repo = makeRepo()
  t.after(() => repo.close())
  initProject(repo.root)

  assert.deepEqual(readSettings(repo.root).branches, { main: null, dev: null })

  const next = updateSettings(repo.root, { branches: { main: 'trunk' } })
  assert.deepEqual(next.branches, { main: 'trunk', dev: null })
  assert.ok(join(repo.root, '.board', 'settings.json').length > 0)
})

test('reopen ошибочно закрытой: revert старого merge и очистка', (t) => {
  const repo = makeRepo()
  t.after(() => repo.close())
  initProject(repo.root)
  commitGenerated(repo.root)

  const db = openDb(join(repo.root, '.board', 'board.db'))
  try {
    seedExecutor(db, { id: 'developer', skills: ['dev'] })
    const card = seed(db, { phase: 'task', status: 'ready', scope: ['src/**'] })

    takeCard(db, { id: card.id, actor: 'developer', root: repo.root })
    const worktree = join(repo.root, '.worktrees', 'developer')
    mkdirSync(join(worktree, 'src'), { recursive: true })
    writeFileSync(join(worktree, 'src', `${card.id}.txt`), 'x\n')
    runGit(worktree, ['add', '.'])
    runGit(worktree, ['commit', '-m', card.id])

    const finished = finishCard(db, {
      id: card.id,
      actor: 'developer',
      summary: 'готово',
      root: repo.root,
    })
    assert.equal(finished.status, 'done')
    assert.ok(finished.mergeCommit)

    const reopened = reopenCard(db, {
      id: card.id,
      actor: 'developer',
      reason: 'критерий не выполнен',
      defect: true,
      root: repo.root,
    })
    assert.equal(reopened.status, 'ready')
    assert.equal(reopened.attempt, finished.attempt + 1)
    assert.equal(reopened.mergeCommit, null)
    assert.equal(reopened.inDev, false)
    const reopenedEvent = listEvents(db, card.id)
      .filter((event) => event.type === 'card.reopened')
      .at(-1)
    assert.match(reopenedEvent?.note ?? '', /revert/)
    assert.throws(() => runGit(repo.root, ['show', `dev:src/${card.id}.txt`]))
  } finally {
    db.close()
  }
})

test('reopen не откатывает merge, уже попавший в main', (t) => {
  const repo = makeRepo()
  t.after(() => repo.close())
  initProject(repo.root)
  commitGenerated(repo.root)

  const db = openDb(join(repo.root, '.board', 'board.db'))
  try {
    seedExecutor(db, { id: 'developer', skills: ['dev'] })
    const card = seed(db, { phase: 'task', status: 'ready', scope: ['src/**'] })

    takeCard(db, { id: card.id, actor: 'developer', root: repo.root })
    const worktree = join(repo.root, '.worktrees', 'developer')
    mkdirSync(join(worktree, 'src'), { recursive: true })
    writeFileSync(join(worktree, 'src', `${card.id}.txt`), 'x\n')
    runGit(worktree, ['add', '.'])
    runGit(worktree, ['commit', '-m', card.id])

    const finished = finishCard(db, {
      id: card.id,
      actor: 'developer',
      summary: 'готово',
      root: repo.root,
    })
    runGit(repo.root, ['checkout', 'main'])
    runGit(repo.root, ['merge', '--no-ff', 'dev', '-m', 'release'])
    runGit(repo.root, ['checkout', 'dev'])

    const reopened = reopenCard(db, {
      id: card.id,
      actor: 'developer',
      reason: 'ошибка после релиза',
      defect: true,
      root: repo.root,
    })
    assert.equal(reopened.status, 'ready')
    assert.equal(reopened.mergeCommit, finished.mergeCommit)
    assert.match(
      runGit(repo.root, ['show', `dev:src/${card.id}.txt`]),
      /x/,
    )
  } finally {
    db.close()
  }
})

test('reopen: конфликт revert оставляет карточку done', (t) => {
  const repo = makeRepo()
  t.after(() => repo.close())
  initProject(repo.root)
  commitGenerated(repo.root)

  const db = openDb(join(repo.root, '.board', 'board.db'))
  try {
    seedExecutor(db, { id: 'developer', skills: ['dev'] })
    const card = seed(db, { phase: 'task', status: 'ready', scope: ['src/**'] })

    takeCard(db, { id: card.id, actor: 'developer', root: repo.root })
    const worktree = join(repo.root, '.worktrees', 'developer')
    mkdirSync(join(worktree, 'src'), { recursive: true })
    writeFileSync(join(worktree, 'src', `${card.id}.txt`), 'x\n')
    runGit(worktree, ['add', '.'])
    runGit(worktree, ['commit', '-m', card.id])

    const finished = finishCard(db, {
      id: card.id,
      actor: 'developer',
      summary: 'готово',
      root: repo.root,
    })

    // Поздняя правка того же файла в dev делает revert конфликтным.
    runGit(repo.root, ['checkout', 'dev'])
    writeFileSync(join(repo.root, 'src', `${card.id}.txt`), 'y\n')
    runGit(repo.root, ['add', '.'])
    runGit(repo.root, ['commit', '-m', 'conflict'])

    assert.throws(
      () =>
        reopenCard(db, {
          id: card.id,
          actor: 'developer',
          reason: 'ошибка',
          defect: true,
          root: repo.root,
        }),
      /конфликт revert/,
    )
    const kept = db
      .prepare('select status, merge_commit from cards where id = ?')
      .get(card.id) as { status: string; merge_commit: string }
    assert.equal(kept.status, 'done')
    assert.equal(kept.merge_commit, finished.mergeCommit)
    assert.equal(runGit(repo.root, ['status', '--porcelain']), '')
  } finally {
    db.close()
  }
})

test('master/develop: take и finish мержат в develop', (t) => {
  const repo = makeRepo()
  t.after(() => repo.close())
  runGit(repo.root, ['branch', '-m', 'main', 'master'])
  runGit(repo.root, ['branch', '-m', 'dev', 'develop'])
  initProject(repo.root)
  commitGenerated(repo.root)

  const db = openDb(join(repo.root, '.board', 'board.db'))
  try {
    seedExecutor(db, { id: 'developer', skills: ['dev'] })
    const card = seed(db, { phase: 'task', status: 'ready', scope: ['src/**'] })

    takeCard(db, { id: card.id, actor: 'developer', root: repo.root })
    const worktree = join(repo.root, '.worktrees', 'developer')
    mkdirSync(join(worktree, 'src'), { recursive: true })
    writeFileSync(join(worktree, 'src', `${card.id}.txt`), 'x\n')
    runGit(worktree, ['add', '.'])
    runGit(worktree, ['commit', '-m', card.id])

    const finished = finishCard(db, {
      id: card.id,
      actor: 'developer',
      summary: 'готово',
      root: repo.root,
    })
    assert.equal(finished.status, 'done')
    assert.equal(finished.inDev, true)
    assert.equal(isAncestor(repo.root, finished.mergeCommit!, 'develop'), true)
  } finally {
    db.close()
  }
})
