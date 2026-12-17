import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addBoardSubmodule,
  ensureWorktree,
  mergeToDev,
  releasePackageToMain,
  releaseToMain,
  runGit,
  tagRelease,
  startCardBranch,
  syncWithDev,
} from '../../src/core/git.ts'
import { openDb } from '../../src/core/db.ts'
import { doctorData } from '../../src/core/doctor.ts'
import { initProject } from '../../src/core/project.ts'
import { makeBoard, seedCard } from '../helpers/board.ts'
import { commitGenerated, makeBoardSource, makeRepo } from '../helpers/repo.ts'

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
  // Повторное взятие снова пытается создать worktree и снова его убирает.
  assert.throws(() => ensureWorktree(repo.root, 'developer'), /submodule/i)
  assert.equal(existsSync(join(repo.root, '.worktrees', 'developer')), false)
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

test('ensureWorktree не возвращает worktree без gitlink submodule', (t) => {
  const repo = makeRepo()
  const source = makeBoardSource()
  t.after(() => {
    source.close()
    repo.close()
  })
  addBoardSubmodule(repo.root, source.source, 'v1.1.0')
  runGit(repo.root, ['add', '-A'])
  runGit(repo.root, ['commit', '-m', 'submodule only on main'])
  // dev остался на initial-коммите без tools/board.

  assert.throws(
    () => ensureWorktree(repo.root, 'developer'),
    /submodule|gitlink|mapping/,
  )
  assert.equal(existsSync(join(repo.root, '.worktrees', 'developer')), false)
})

test('ensureWorktree чинит дрейф submodule', (t) => {
  const { repo } = repoWithBoard(t)
  const worktree = ensureWorktree(repo.root, 'developer')
  runGit(join(worktree, 'tools', 'board'), ['checkout', 'v1.0.0'])
  assert.match(runGit(worktree, ['status', '--porcelain']), /tools\/board/)

  const again = ensureWorktree(repo.root, 'developer')
  assert.equal(again, worktree)
  assert.equal(runGit(worktree, ['status', '--porcelain']), '')
  const pkg = JSON.parse(
    readFileSync(join(worktree, 'tools', 'board', 'package.json'), 'utf8'),
  ) as { version: string }
  assert.equal(pkg.version, '1.1.0')
})

test('грязный tools/board не блокирует mergeToDev, другой файл блокирует', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const card = seedCard(board.db, { phase: 'task', status: 'booked', skill: 'dev' })
  const { repo } = repoWithBoard(t)

  const { branch, worktree } = startCardBranch(repo.root, 'developer', card)
  writeFileSync(join(worktree, 'card.txt'), 'card\n')
  runGit(worktree, ['add', '.'])
  runGit(worktree, ['commit', '-m', 'card'])
  runGit(join(repo.root, 'tools', 'board'), ['checkout', 'v1.0.0'])
  assert.match(runGit(repo.root, ['status', '--porcelain']), /tools\/board/)

  const merge = mergeToDev(repo.root, branch, 'card')
  assert.equal(merge.length, 40)

  writeFileSync(join(repo.root, 'dirty.txt'), 'dirty\n')
  assert.throws(() => mergeToDev(repo.root, branch, 'again'), /грязн/)
  assert.throws(() => releaseToMain(repo.root), /грязн/)
})

test('ensureWorktree: конфликт submodule U — понятная ошибка', (t) => {
  const { repo } = repoWithBoard(t)
  const worktree = ensureWorktree(repo.root, 'developer')
  const head = runGit(join(worktree, 'tools', 'board'), ['rev-parse', 'HEAD'])
  const info = [
    `160000 ${head} 1\ttools/board`,
    `160000 ${head} 2\ttools/board`,
    `160000 ${head} 3\ttools/board`,
  ].join('\n')
  execFileSync('git', ['update-index', '--index-info'], {
    cwd: worktree,
    input: info,
    encoding: 'utf8',
    windowsHide: true,
  })

  assert.throws(() => ensureWorktree(repo.root, 'developer'), /конфликт submodule/)
})

test('doctor предупреждает о дрейфе submodule в worktree', (t) => {
  const repo = makeRepo()
  const source = makeBoardSource()
  initProject(repo.root)
  commitGenerated(repo.root)
  addBoardSubmodule(repo.root, source.source, 'v1.1.0')
  runGit(repo.root, ['add', '-A'])
  runGit(repo.root, ['commit', '-m', 'submodule'])
  runGit(repo.root, ['branch', '-f', 'dev', 'main'])
  const db = openDb(join(repo.root, '.board', 'board.db'))
  t.after(() => {
    db.close()
    source.close()
    repo.close()
  })

  const worktree = ensureWorktree(repo.root, 'developer')
  runGit(join(worktree, 'tools', 'board'), ['checkout', 'v1.0.0'])
  const data = doctorData(db, repo.root)
  assert.ok(
    data.warnings.some((warning) => warning.includes('submodule tools/board не синхронизирован')),
    data.warnings.join(' | '),
  )
})

test('startCardBranch чинит дрейф worktree', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const card = seedCard(board.db, { phase: 'task', status: 'booked', skill: 'dev' })
  const { repo } = repoWithBoard(t)

  const worktree = ensureWorktree(repo.root, 'developer')
  runGit(join(worktree, 'tools', 'board'), ['checkout', 'v1.0.0'])
  const { branch } = startCardBranch(repo.root, 'developer', card)
  assert.ok(branch)
  assert.equal(runGit(worktree, ['status', '--porcelain']), '')
  const pkg = JSON.parse(
    readFileSync(join(worktree, 'tools', 'board', 'package.json'), 'utf8'),
  ) as { version: string }
  assert.equal(pkg.version, '1.1.0')
})

test('finish при разных указателях main/dev', (t) => {
  const board = makeBoard()
  t.after(board.close)
  const card = seedCard(board.db, { phase: 'task', status: 'booked', skill: 'dev' })
  const { repo } = repoWithBoard(t)

  const { branch, worktree } = startCardBranch(repo.root, 'developer', card)
  writeFileSync(join(worktree, 'card.txt'), 'card\n')
  runGit(worktree, ['add', '.'])
  runGit(worktree, ['commit', '-m', 'card'])

  runGit(repo.root, ['checkout', 'main'])
  runGit(join(repo.root, 'tools', 'board'), ['checkout', 'v1.0.0'])
  runGit(repo.root, ['add', 'tools/board'])
  runGit(repo.root, ['commit', '-m', 'main submodule 1.0.0'])

  const merge = mergeToDev(repo.root, branch, 'card')
  assert.equal(merge.length, 40)
  assert.equal(runGit(repo.root, ['branch', '--show-current']), 'main')
  const pkg = JSON.parse(
    readFileSync(join(repo.root, 'tools', 'board', 'package.json'), 'utf8'),
  ) as { version: string }
  assert.equal(pkg.version, '1.0.0')
})

test('ensureWorktree: gitlink есть, но bin/board.ts нет', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-nobin-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const work = join(base, 'work')
  const source = join(base, 'source.git')
  const git = (cwd: string, args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()

  git(tmpdir(), ['init', '-b', 'main', work])
  git(work, ['config', 'user.email', 'test@example.com'])
  git(work, ['config', 'user.name', 'Test'])
  writeFileSync(join(work, 'README.md'), '# no bin\n')
  git(work, ['add', '.'])
  git(work, ['commit', '-m', 'no bin'])
  git(work, ['clone', '--bare', work, source])

  const repo = makeRepo()
  t.after(repo.close)
  addBoardSubmodule(repo.root, source, 'main')
  runGit(repo.root, ['add', '-A'])
  runGit(repo.root, ['commit', '-m', 'no bin submodule'])
  runGit(repo.root, ['branch', '-f', 'dev', 'main'])

  assert.throws(
    () => ensureWorktree(repo.root, 'developer'),
    /bin\/board|submodule/,
  )
  assert.equal(existsSync(join(repo.root, '.worktrees', 'developer')), false)
})

function makeNoBinBoardSource(t: { after: (fn: () => void) => void }): string {
  const base = mkdtempSync(join(tmpdir(), 'board-nobin-source-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const work = join(base, 'work')
  const source = join(base, 'source.git')
  const git = (cwd: string, args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()

  git(tmpdir(), ['init', '-b', 'main', work])
  git(work, ['config', 'user.email', 'test@example.com'])
  git(work, ['config', 'user.name', 'Test'])
  writeFileSync(join(work, 'README.md'), '# no bin\n')
  git(work, ['add', '.'])
  git(work, ['commit', '-m', 'no bin'])
  git(work, ['tag', 'no-bin'])

  mkdirSync(join(work, 'bin'), { recursive: true })
  mkdirSync(join(work, 'src', 'core'), { recursive: true })
  writeFileSync(join(work, 'bin', 'board.ts'), '#!/usr/bin/env node\n')
  writeFileSync(join(work, 'src', 'core', 'now.ts'), 'export const now = true\n')
  writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'tool-board-ai', version: '1.1.0' }))
  git(work, ['add', '.'])
  git(work, ['commit', '-m', 'with bin'])
  git(work, ['tag', 'v1.1.0'])

  git(tmpdir(), ['init', '--bare', '--initial-branch=main', source])
  git(work, ['remote', 'add', 'origin', source])
  git(work, ['push', 'origin', 'main', '--tags'])
  return source
}

function repoWithNoBinBoard(t: { after: (fn: () => void) => void }) {
  const repo = makeRepo()
  const source = makeNoBinBoardSource(t)
  t.after(repo.close)
  addBoardSubmodule(repo.root, source, 'v1.1.0')
  runGit(repo.root, ['add', '-A'])
  runGit(repo.root, ['commit', '-m', 'board submodule'])
  runGit(repo.root, ['branch', '-f', 'dev', 'main'])
  return repo
}

function moveDevSubmodule(root: string, tag: string): string {
  runGit(root, ['checkout', 'dev'])
  runGit(join(root, 'tools', 'board'), ['checkout', tag])
  runGit(root, ['add', 'tools/board'])
  runGit(root, ['commit', '-m', `dev board ${tag}`])
  return runGit(root, ['rev-parse', 'HEAD'])
}

test('releaseToMain синхронизирует submodule и не оставляет грязный main', (t) => {
  const { repo } = repoWithBoard(t)
  const root = repo.root
  moveDevSubmodule(root, 'v1.0.0')
  const devGitlink = runGit(root, ['rev-parse', 'dev:tools/board'])
  assert.notEqual(devGitlink, runGit(root, ['rev-parse', 'main:tools/board']))

  const commit = releaseToMain(root)
  assert.equal(commit.length, 40)
  assert.equal(runGit(root, ['branch', '--show-current']), 'dev')
  assert.equal(runGit(root, ['status', '--porcelain']), '')
  assert.equal(runGit(root, ['rev-parse', 'main:tools/board']), devGitlink)
  assert.equal(runGit(join(root, 'tools', 'board'), ['rev-parse', 'HEAD']), devGitlink)

  // Повторный release после синхронизации не оставляет грязи.
  releaseToMain(root)
  assert.equal(runGit(root, ['status', '--porcelain']), '')
})

test('releaseToMain откатывает main при сбое submodule', (t) => {
  const repo = repoWithNoBinBoard(t)
  const root = repo.root
  runGit(root, ['checkout', 'dev'])
  runGit(join(root, 'tools', 'board'), ['checkout', 'no-bin'])
  runGit(root, ['add', 'tools/board'])
  runGit(root, ['commit', '-m', 'dev no bin'])
  const mainBefore = runGit(root, ['rev-parse', 'main'])

  assert.throws(() => releaseToMain(root), /submodule|bin/)
  assert.equal(runGit(root, ['rev-parse', 'main']), mainBefore)
  assert.equal(runGit(root, ['branch', '--show-current']), 'dev')
  assert.equal(runGit(root, ['status', '--porcelain']), '')

  // После исправления submodule повторный release проходит и ставит тег.
  runGit(join(root, 'tools', 'board'), ['checkout', 'v1.1.0'])
  runGit(root, ['add', 'tools/board'])
  runGit(root, ['commit', '-m', 'dev board back'])
  const retry = releaseToMain(root)
  assert.equal(retry.length, 40)
  assert.equal(runGit(root, ['rev-parse', 'main:tools/board']), runGit(root, ['rev-parse', 'dev:tools/board']))
  assert.equal(runGit(root, ['status', '--porcelain']), '')
  assert.equal(tagRelease(root, '1.1.0', retry), true)
  assert.equal(runGit(root, ['rev-parse', 'v1.1.0^{commit}']), retry)
})

test('releasePackageToMain откатывает main при сбое submodule', (t) => {
  const repo = repoWithNoBinBoard(t)
  const root = repo.root
  runGit(root, ['checkout', 'dev'])
  runGit(join(root, 'tools', 'board'), ['checkout', 'no-bin'])
  runGit(root, ['add', 'tools/board'])
  runGit(root, ['commit', '-m', 'dev no bin'])
  const commit = runGit(root, ['rev-parse', 'HEAD'])
  const mainBefore = runGit(root, ['rev-parse', 'main'])

  assert.throws(() => releasePackageToMain(root, [commit]), /submodule|bin/)
  assert.equal(runGit(root, ['rev-parse', 'main']), mainBefore)
  assert.equal(runGit(root, ['branch', '--show-current']), 'dev')
  assert.equal(runGit(root, ['status', '--porcelain']), '')
  assert.equal(runGit(root, ['branch', '--list', 'release/package-*']), '')
})

test('releasePackageToMain синхронизирует submodule и не оставляет грязный корень', (t) => {
  const { repo } = repoWithBoard(t)
  const root = repo.root
  const commit = moveDevSubmodule(root, 'v1.0.0')
  const devGitlink = runGit(root, ['rev-parse', 'dev:tools/board'])
  assert.notEqual(devGitlink, runGit(root, ['rev-parse', 'main:tools/board']))

  const merged = releasePackageToMain(root, [commit])
  assert.equal(merged.length, 40)
  assert.equal(runGit(root, ['branch', '--show-current']), 'dev')
  assert.equal(runGit(root, ['status', '--porcelain']), '')
  assert.equal(runGit(root, ['rev-parse', 'main:tools/board']), devGitlink)
  assert.equal(runGit(join(root, 'tools', 'board'), ['rev-parse', 'HEAD']), devGitlink)
  assert.equal(runGit(root, ['branch', '--list', 'release/package-*']), '')
})

test('releaseToMain падает на грязном tools/board, не на dirty.txt, и проходит после очистки', (t) => {
  const { repo } = repoWithBoard(t)
  const root = repo.root
  moveDevSubmodule(root, 'v1.0.0')
  const sub = join(root, 'tools', 'board')
  writeFileSync(join(sub, 'package.json'), `${readFileSync(join(sub, 'package.json'), 'utf8')}\n`)
  assert.match(runGit(root, ['status', '--porcelain']), /tools\/board/)

  assert.throws(
    () => releaseToMain(root),
    (error: Error) =>
      /грязн/.test(error.message) &&
      /tools\/board/.test(error.message) &&
      !/dirty\.txt/.test(error.message),
  )

  runGit(sub, ['checkout', '--', 'package.json'])
  assert.equal(runGit(root, ['status', '--porcelain']), '')
  assert.equal(releaseToMain(root).length, 40)
  assert.equal(runGit(root, ['status', '--porcelain']), '')
})

test('releasePackageToMain падает на грязном tools/board, не на dirty.txt, и проходит после очистки', (t) => {
  const { repo } = repoWithBoard(t)
  const root = repo.root
  const commit = moveDevSubmodule(root, 'v1.0.0')
  const sub = join(root, 'tools', 'board')
  writeFileSync(join(sub, 'package.json'), `${readFileSync(join(sub, 'package.json'), 'utf8')}\n`)
  assert.match(runGit(root, ['status', '--porcelain']), /tools\/board/)

  assert.throws(
    () => releasePackageToMain(root, [commit]),
    (error: Error) =>
      /грязн/.test(error.message) &&
      /tools\/board/.test(error.message) &&
      !/dirty\.txt/.test(error.message),
  )

  runGit(sub, ['checkout', '--', 'package.json'])
  assert.equal(runGit(root, ['status', '--porcelain']), '')
  assert.equal(releasePackageToMain(root, [commit]).length, 40)
  assert.equal(runGit(root, ['status', '--porcelain']), '')
})

test('doctor предупреждает о грязном содержимом submodule и молчит на чистом', (t) => {
  const repo = makeRepo()
  const source = makeBoardSource()
  initProject(repo.root)
  commitGenerated(repo.root)
  addBoardSubmodule(repo.root, source.source, 'v1.1.0')
  runGit(repo.root, ['add', '-A'])
  runGit(repo.root, ['commit', '-m', 'submodule'])
  runGit(repo.root, ['branch', '-f', 'dev', 'main'])
  const db = openDb(join(repo.root, '.board', 'board.db'))
  t.after(() => {
    db.close()
    source.close()
    repo.close()
  })

  const worktree = ensureWorktree(repo.root, 'developer')
  const clean = doctorData(db, repo.root)
  assert.equal(
    clean.warnings.some((warning) => warning.includes('submodule tools/board грязный')),
    false,
    clean.warnings.join(' | '),
  )

  const sub = join(worktree, 'tools', 'board')
  writeFileSync(join(sub, 'package.json'), `${readFileSync(join(sub, 'package.json'), 'utf8')}\n`)
  const dirty = doctorData(db, repo.root)
  assert.ok(
    dirty.warnings.some((warning) => warning.includes('submodule tools/board грязный')),
    dirty.warnings.join(' | '),
  )
})

test('ensureWorktree: занятый каталог и частичный submodule не ломают повторное взятие', (t) => {
  const { repo } = repoWithBoard(t)
  const occupied = join(repo.root, '.worktrees', 'developer')
  mkdirSync(occupied, { recursive: true })
  writeFileSync(join(occupied, 'stray.txt'), 'занято\n')
  assert.throws(
    () => ensureWorktree(repo.root, 'developer'),
    /занят посторонними/,
  )
  assert.doesNotMatch(runGit(repo.root, ['worktree', 'list', '--porcelain']), /\.worktrees[\\/]developer/)
  rmSync(occupied, { recursive: true, force: true })

  const worktree = ensureWorktree(repo.root, 'developer')
  assert.ok(existsSync(join(worktree, 'tools', 'board', 'bin', 'board.ts')))
  rmSync(join(worktree, 'tools', 'board', 'bin'), { recursive: true, force: true })
  assert.equal(existsSync(join(worktree, 'tools', 'board', 'bin', 'board.ts')), false)
  const again = ensureWorktree(repo.root, 'developer')
  assert.equal(again, worktree)
  assert.ok(existsSync(join(worktree, 'tools', 'board', 'bin', 'board.ts')))
  assert.match(runGit(repo.root, ['worktree', 'list', '--porcelain']), /\.worktrees[\\/]developer/)
})

test('ensureWorktree: занятый worktree не удаляется — примечание, регистрация и повторное взятие', (t) => {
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
  const hooks = join(repo.root, '.git', 'hooks')
  mkdirSync(hooks, { recursive: true })
  const hook = join(hooks, 'post-checkout')
  writeFileSync(
    hook,
    '#!/bin/sh\nif [ "$(basename "$(pwd)")" = "developer" ]; then\n  git worktree lock "$(pwd)" 2>/dev/null || true\nfi\nexit 0\n',
  )
  chmodSync(hook, 0o755)
  const worktree = join(repo.root, '.worktrees', 'developer')

  assert.throws(
    () => ensureWorktree(repo.root, 'developer'),
    (error: Error) =>
      /submodule/i.test(error.message) &&
      /Удалить worktree не удалось/.test(error.message),
  )
  assert.ok(existsSync(worktree))
  assert.match(runGit(repo.root, ['worktree', 'list', '--porcelain']), /\.worktrees[\\/]developer/)

  rmSync(hook)
  runGit(repo.root, ['worktree', 'unlock', worktree])
  runGit(repo.root, ['worktree', 'remove', '--force', worktree])
  assert.equal(existsSync(worktree), false)
  // Повторное взятие снова падает на submodule, но уже чисто убирает worktree.
  assert.throws(() => ensureWorktree(repo.root, 'developer'), /submodule/i)
  assert.equal(existsSync(worktree), false)
  assert.doesNotMatch(runGit(repo.root, ['worktree', 'list', '--porcelain']), /\.worktrees[\\/]developer/)
})



