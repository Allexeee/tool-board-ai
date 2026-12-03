import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { getCard } from '../../src/core/cards.ts'
import { openDb } from '../../src/core/db.ts'
import { mergeToDev, runGit, startCardBranch } from '../../src/core/git.ts'
import { initProject } from '../../src/core/project.ts'
import { collectPackage, submitPackage, waiveReview } from '../../src/core/review.ts'
import { release } from '../../src/core/release.ts'
import { releaseProduct } from '../../src/core/product-release.ts'
import { addProduct } from '../../src/core/products.ts'
import type { Card } from '../../src/core/types.ts'
import { seedCard } from '../helpers/board.ts'
import { commitGenerated, makeRepo } from '../helpers/repo.ts'

function productRepo(t: { after: (fn: () => void) => void }) {
  const repo = makeRepo()
  initProject(repo.root)
  commitGenerated(repo.root)
  const db = openDb(join(repo.root, '.board', 'board.db'))
  t.after(() => {
    db.close()
    repo.close()
  })
  mkdirSync(join(repo.root, 'site'), { recursive: true })
  writeFileSync(join(repo.root, 'site', 'old.html'), 'old\n')
  runGit(repo.root, ['add', '.'])
  runGit(repo.root, ['commit', '-m', 'site base'])
  runGit(repo.root, ['branch', '-f', 'dev', 'main'])
  return { root: repo.root, db }
}

function mergedProduct(
  root: string,
  db: DatabaseSync,
  files: Record<string, string>,
  remove: string[] = [],
  waive = true,
): Card {
  const card = seedCard(db, { phase: 'task', status: 'booked', skill: 'dev' })
  const { branch, worktree } = startCardBranch(root, 'developer', card)
  for (const [file, content] of Object.entries(files)) {
    const full = join(worktree, file)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  for (const file of remove) runGit(worktree, ['rm', '--ignore-unmatch', file])
  runGit(worktree, ['add', '.'])
  runGit(worktree, ['commit', '-m', `${card.id}: product`])
  const merge = mergeToDev(root, branch, card.id)
  db.prepare(
    "update cards set status = 'done', merge_commit = ?, in_dev = 1, in_main = 0 where id = ?",
  ).run(merge, card.id)
  if (waive) {
    waiveReview(db, { cardId: card.id, actor: 'owner', reason: 'test: product release' })
  }
  return getCard(db, card.id)!
}

function siteFiles(version = '1.0.0'): Record<string, string> {
  return {
    'site/package.json': JSON.stringify({ name: 'site', version }, null, 2),
    'site/CHANGELOG.md':
      '# Changelog\n\n## [Unreleased]\n\n- Новая страница\n\n## v1.0.0 — 01.01.2026\n\n- Старое\n',
    'site/new.html': 'new\n',
  }
}

function appFiles(): Record<string, string> {
  return {
    'app/package.json': JSON.stringify({ name: 'app', version: '2.0.0' }, null, 2),
    'app/new.html': 'app\n',
  }
}

function products(root: string): void {
  runGit(root, ['checkout', 'dev'])
  addProduct(root, { id: 'site', path: 'site' })
  addProduct(root, { id: 'app', path: 'app' })
  runGit(root, ['add', 'products.json'])
  runGit(root, ['commit', '-m', 'products'])
}

test('releaseProduct: только site, версия, тег, удаление и main→dev', (t) => {
  const { root, db } = productRepo(t)
  const site = mergedProduct(root, db, siteFiles(), ['site/old.html'])
  mergedProduct(root, db, appFiles(), [], false)
  products(root)

  const pack = collectPackage(db, root, { path: 'site' })
  assert.deepEqual(pack.map((item) => item.id), [site.id])
  submitPackage(db, {
    actor: 'reviewer-1',
    reviewer: 'reviewer-1',
    verdict: 'done',
    cards: pack,
  })

  const result = releaseProduct(db, root, 'owner', 'site', { bump: 'patch' })
  assert.equal(result.version, '1.0.1')
  assert.equal(result.tag, 'site-v1.0.1')

  const mainPkg = JSON.parse(runGit(root, ['show', 'main:site/package.json'])) as {
    version: string
  }
  assert.equal(mainPkg.version, '1.0.1')
  assert.equal(runGit(root, ['show', 'main:site/new.html']), 'new')
  assert.throws(() => runGit(root, ['show', 'main:site/old.html']))
  assert.throws(() => runGit(root, ['show', 'main:app/new.html']))

  assert.equal(runGit(root, ['tag', '--list', 'site-v*']).trim(), 'site-v1.0.1')
  assert.equal(runGit(root, ['rev-parse', 'site-v1.0.1^{commit}']), result.commit)
  assert.equal(runGit(root, ['branch', '--list', 'release/site']), '')

  const devPkg = JSON.parse(runGit(root, ['show', 'dev:site/package.json'])) as {
    version: string
  }
  assert.equal(devPkg.version, '1.0.1')
  assert.equal(runGit(root, ['show', 'dev:app/new.html']), 'app')
  assert.equal(runGit(root, ['branch', '--show-current']), 'dev')
  assert.throws(() => runGit(root, ['cat-file', '-e', 'main:products.json']))
})

test('releaseProduct: без ревью site блокирует, app-карточка не мешает', (t) => {
  const { root, db } = productRepo(t)
  const site = mergedProduct(root, db, siteFiles(), [], false)
  mergedProduct(root, db, appFiles(), [], false)
  products(root)

  assert.throws(
    () => releaseProduct(db, root, 'owner', 'site', { bump: 'patch' }),
    /нет ревью/,
  )

  submitPackage(db, {
    actor: 'reviewer-1',
    reviewer: 'reviewer-1',
    verdict: 'done',
    cards: collectPackage(db, root, { path: 'site' }),
  })
  waiveReview(db, { cardId: site.id, actor: 'owner', reason: 'test: product release' })
  const result = releaseProduct(db, root, 'owner', 'site', { bump: 'minor' })
  assert.equal(result.version, '1.1.0')
  assert.equal(result.tag, 'site-v1.1.0')
  assert.ok(site.id)
})

test('releaseProduct: неизвестный продукт и грязное дерево', (t) => {
  const { root, db } = productRepo(t)
  mergedProduct(root, db, siteFiles())
  products(root)

  assert.throws(
    () => releaseProduct(db, root, 'owner', 'nope', { bump: 'patch' }),
    /не найден/,
  )

  writeFileSync(join(root, 'dirty.txt'), 'x')
  assert.throws(
    () => releaseProduct(db, root, 'owner', 'site', { bump: 'patch' }),
    /грязн/,
  )
})

test('releaseProduct: ошибка до main после release/<id> удаляет ветку', (t) => {
  const { root, db } = productRepo(t)
  const files = siteFiles()
  delete files['site/CHANGELOG.md']
  mergedProduct(root, db, files)
  products(root)
  const mainBefore = runGit(root, ['rev-parse', 'main'])
  const devBefore = runGit(root, ['rev-parse', 'dev'])

  assert.throws(
    () => releaseProduct(db, root, 'owner', 'site', { bump: 'patch' }),
    /CHANGELOG/,
  )

  assert.equal(runGit(root, ['branch', '--list', 'release/site']), '')
  assert.equal(runGit(root, ['rev-parse', 'main']), mainBefore)
  assert.equal(runGit(root, ['rev-parse', 'dev']), devBefore)
  assert.equal(runGit(root, ['branch', '--show-current']), 'dev')
})

test('releaseProduct: version-only без изменений папки', (t) => {
  const { root, db } = productRepo(t)
  writeFileSync(
    join(root, 'site', 'package.json'),
    JSON.stringify({ name: 'site', version: '1.0.0' }, null, 2),
  )
  writeFileSync(
    join(root, 'site', 'CHANGELOG.md'),
    '# Changelog\n\n## [Unreleased]\n\n- Обновление\n\n## v1.0.0 — 01.01.2026\n\n- Старое\n',
  )
  writeFileSync(join(root, 'site', 'index.html'), 'index\n')
  runGit(root, ['add', '.'])
  runGit(root, ['commit', '-m', 'site release base'])
  runGit(root, ['branch', '-f', 'dev', 'main'])
  products(root)

  const result = releaseProduct(db, root, 'owner', 'site', { bump: 'patch' })
  assert.equal(result.version, '1.0.1')
  assert.equal(runGit(root, ['tag', '--list', 'site-v*']).trim(), 'site-v1.0.1')
  const mainPkg = JSON.parse(runGit(root, ['show', 'main:site/package.json'])) as {
    version: string
  }
  assert.equal(mainPkg.version, '1.0.1')
  const devPkg = JSON.parse(runGit(root, ['show', 'dev:site/package.json'])) as {
    version: string
  }
  assert.equal(devPkg.version, '1.0.1')
})

test('продукт-тег не влияет на общий release', (t) => {
  const { root, db } = productRepo(t)
  runGit(root, ['tag', 'site-v1.0.0'])

  const result = release(db, root, 'owner')
  assert.equal(result.commit.length, 40)
  const tags = runGit(root, ['tag', '--list']).split('\n').filter(Boolean)
  assert.ok(tags.includes('site-v1.0.0'))
  assert.ok(tags.some((tag) => /^v1\.\d+\.\d+$/.test(tag)))
})

test('releaseProduct: post-main конфликт main→dev не откатывает main', (t) => {
  const { root, db } = productRepo(t)
  writeFileSync(join(root, 'shared.txt'), 'base\n')
  runGit(root, ['add', '.'])
  runGit(root, ['commit', '-m', 'shared base'])
  runGit(root, ['branch', '-f', 'dev', 'main'])

  mergedProduct(root, db, siteFiles(), ['site/old.html', 'shared.txt'])
  products(root)

  runGit(root, ['checkout', 'main'])
  writeFileSync(join(root, 'shared.txt'), 'main\n')
  runGit(root, ['add', '.'])
  runGit(root, ['commit', '-m', 'shared on main'])
  runGit(root, ['checkout', 'dev'])

  assert.throws(
    () => releaseProduct(db, root, 'owner', 'site', { bump: 'patch' }),
    /main выпущен/,
  )

  assert.equal(runGit(root, ['tag', '--list', 'site-v*']).trim(), 'site-v1.0.1')
  assert.equal(runGit(root, ['show', 'main:shared.txt']), 'main')
  assert.throws(() => runGit(root, ['show', 'dev:shared.txt']))
  assert.equal(runGit(root, ['branch', '--list', 'release/site']), '')
  assert.equal(runGit(root, ['branch', '--show-current']), 'dev')
})
