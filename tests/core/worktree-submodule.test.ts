import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addBoardSubmodule,
  ensureWorktree,
  runGit,
  startCardBranch,
  syncWithDev,
} from '../../src/core/git.ts'
import { makeBoard, seedCard } from '../helpers/board.ts'
import { makeBoardSource, makeRepo } from '../helpers/repo.ts'

function repoWithBoard(t: { after: (fn: () => void) => void }) {
  const repo = makeRepo()
  const source = makeBoardSource()
  t.after(() => {
    source.close()
    repo.close()
  })
  addBoardSubmodule(repo.root, source.source, 'v1.1.0')
  runGit(repo.root, ['add', '-A'])
  runGit(repo.root, ['commit', '-m', 'board submodule'])
  runGit(repo.root, ['branch', '-f', 'dev', 'main'])
  return { repo, source }
}

test('ensureWorktree подтягивает submodule в новый worktree', (t) => {
  const { repo } = repoWithBoard(t)
  const worktree = ensureWorktree(repo.root, 'developer')

  assert.ok(existsSync(join(worktree, 'tools/board/bin/board.ts')))
  assert.equal(runGit(worktree, ['status', '--porcelain']), '')
  assert.ok(existsSync(join(repo.root, 'tools/board/bin/board.ts')))
  assert.equal(runGit(repo.root, ['status', '--porcelain']), '')
})

test('ensureWorktree без submodule работает как раньше', (t) => {
  const repo = makeRepo()
  t.after(repo.close)

  const worktree = ensureWorktree(repo.root, 'developer')
  assert.ok(existsSync(worktree))
  assert.equal(existsSync(join(worktree, 'tools/board')), false)
})

test('ensureWorktree чинит уже созданный worktree без submodule', (t) => {
  const { repo } = repoWithBoard(t)
  const worktree = ensureWorktree(repo.root, 'developer')
  rmSync(join(worktree, 'tools/board'), { recursive: true, force: true })
  assert.equal(existsSync(join(worktree, 'tools/board/bin/board.ts')), false)

  const again = ensureWorktree(repo.root, 'developer')
  assert.equal(again, worktree)
  assert.ok(existsSync(join(worktree, 'tools/board/bin/board.ts')))
})

test('ошибка submodule удаляет новый worktree и объясняет, что делать', (t) => {
  const repo = makeRepo()
  t.after(repo.close)
  const head = runGit(repo.root, ['rev-parse', 'HEAD'])
  writeFileSync(
    join(repo.root, '.gitmodules'),
    `[submodule "tools/board"]\n\tpath = tools/board\n\turl = ${join(tmpdir(), 'missing-board-source.git').replaceAll('\\', '/')}\n`,
  )
  runGit(repo.root, ['update-index', '--add', '--cacheinfo', `160000,${head},tools/board`])
  runGit(repo.root, ['add', '.gitmodules'])
  runGit(repo.root, ['commit', '-m', 'broken submodule'])
  runGit(repo.root, ['branch', '-f', 'dev', 'main'])

  assert.throws(
    () => ensureWorktree(repo.root, 'developer'),
    (error: Error) => /submodule/i.test(error.message) && error.message.includes('.worktrees'),
  )
  assert.equal(existsSync(join(repo.root, '.worktrees', 'developer')), false)
  assert.doesNotMatch(runGit(repo.root, ['worktree', 'list', '--porcelain']), /\.worktrees\/developer/)
})

test('syncWithDev обновляет submodule после merge dev', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const card = seedCard(board.db, { phase: 'task', status: 'booked', skill: 'dev' })
  const { repo } = repoWithBoard(t)

  const worktree = ensureWorktree(repo.root, 'developer')
  const { branch } = startCardBranch(repo.root, 'developer', card)
  assert.ok(existsSync(join(worktree, 'tools/board/bin/board.ts')))

  // dev двигает указатель submodule на старый тег.
  runGit(join(repo.root, 'tools', 'board'), ['checkout', 'v1.0.0'])
  runGit(repo.root, ['add', 'tools/board'])
  runGit(repo.root, ['commit', '-m', 'submodule 1.0.0'])
  runGit(repo.root, ['branch', '-f', 'dev', 'main'])

  syncWithDev(repo.root, worktree, branch)

  const pkg = JSON.parse(readFileSync(join(worktree, 'tools/board', 'package.json'), 'utf8')) as {
    version: string
  }
  assert.equal(pkg.version, '1.0.0')
  assert.equal(runGit(worktree, ['status', '--porcelain']), '')
})
