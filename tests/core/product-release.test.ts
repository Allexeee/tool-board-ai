import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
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
  assert.equal(runGit(root, ['show', 'main:site/index.html']), 'index')
  assert.equal(runGit(root, ['show', 'dev:site/index.html']), 'index')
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
  const devBefore = runGit(root, ['rev-parse', 'dev'])

  assert.throws(
    () => releaseProduct(db, root, 'owner', 'site', { bump: 'patch' }),
    /main выпущен/,
  )

  assert.equal(runGit(root, ['tag', '--list', 'site-v*']).trim(), 'site-v1.0.1')
  assert.equal(
    runGit(root, ['rev-parse', 'site-v1.0.1^{commit}']),
    runGit(root, ['rev-parse', 'main^{commit}']),
  )
  assert.equal(runGit(root, ['rev-parse', 'dev']), devBefore)
  assert.equal(runGit(root, ['show', 'main:shared.txt']), 'main')
  assert.throws(() => runGit(root, ['show', 'dev:shared.txt']))
  assert.equal(runGit(root, ['branch', '--list', 'release/site']), '')
  assert.equal(runGit(root, ['branch', '--show-current']), 'dev')
  const released = db
    .prepare("select count(*) as count from events where type = 'product.released' and subject = 'site'")
    .get() as { count: number }
  assert.ok(released.count > 0)
})

test('releaseProduct: изменения dev вне product.path сохраняются после релиза', (t) => {
  const { root, db } = productRepo(t)
  mergedProduct(root, db, siteFiles(), ['site/old.html'])
  products(root)
  writeFileSync(join(root, 'notes.txt'), 'dev extra\n')
  runGit(root, ['add', 'notes.txt'])
  runGit(root, ['commit', '-m', 'dev notes'])

  releaseProduct(db, root, 'owner', 'site', { bump: 'patch' })

  assert.equal(runGit(root, ['show', 'dev:notes.txt']), 'dev extra')
  assert.equal(runGit(root, ['show', 'main:site/new.html']), 'new')
  assert.throws(() => runGit(root, ['show', 'main:notes.txt']))
})

test('releaseProduct: ошибка тега откатывает main и удаляет release-ветку', (t) => {
  const { root, db } = productRepo(t)
  mergedProduct(root, db, siteFiles(), ['site/old.html'])
  products(root)
  const hooks = join(root, '.git', 'hooks')
  mkdirSync(hooks, { recursive: true })
  const hook = join(hooks, 'post-merge')
  writeFileSync(
    hook,
    '#!/bin/sh\nif [ ! -f .git/tagged-by-hook ]; then\n  touch .git/tagged-by-hook\n  git tag site-v1.0.1 HEAD\nfi\nexit 0\n',
  )
  chmodSync(hook, 0o755)
  const mainBefore = runGit(root, ['rev-parse', 'main'])
  const devBefore = runGit(root, ['rev-parse', 'dev'])
  const eventsBefore = db
    .prepare("select count(*) as count from events where type = 'product.released' and subject = 'site'")
    .get() as { count: number }

  assert.throws(
    () => releaseProduct(db, root, 'owner', 'site', { bump: 'patch' }),
    /уже существует/,
  )

  assert.equal(runGit(root, ['rev-parse', 'main']), mainBefore)
  assert.equal(runGit(root, ['rev-parse', 'dev']), devBefore)
  assert.equal(runGit(root, ['branch', '--list', 'release/site']), '')
  assert.equal(runGit(root, ['branch', '--show-current']), 'dev')
  const eventsAfter = db
    .prepare("select count(*) as count from events where type = 'product.released' and subject = 'site'")
    .get() as { count: number }
  assert.equal(eventsAfter.count, eventsBefore.count)
})

test('releaseProduct: подмодуль внутри product.path отклоняется с понятной ошибкой', (t) => {
  const { root, db } = productRepo(t)
  runGit(root, ['checkout', 'dev'])
  const sub = join(root, 'site', 'sub')
  mkdirSync(sub, { recursive: true })
  runGit(sub, ['init'])
  runGit(sub, ['config', 'user.email', 'test@example.com'])
  runGit(sub, ['config', 'user.name', 'Test'])
  writeFileSync(join(sub, 'file.txt'), 'sub\n')
  runGit(sub, ['add', '.'])
  runGit(sub, ['commit', '-m', 'sub'])
  runGit(root, ['add', 'site/sub'])
  runGit(root, ['commit', '-m', 'add submodule'])
  products(root)
  const mainBefore = runGit(root, ['rev-parse', 'main'])
  const devBefore = runGit(root, ['rev-parse', 'dev'])

  assert.throws(
    () => releaseProduct(db, root, 'owner', 'site', { bump: 'patch' }),
    /подмодул/,
  )

  assert.equal(runGit(root, ['rev-parse', 'main']), mainBefore)
  assert.equal(runGit(root, ['rev-parse', 'dev']), devBefore)
  assert.equal(runGit(root, ['branch', '--show-current']), 'dev')
})

test('releaseProduct: ошибка финального checkout после тега сохраняет main, тег и событие', (t) => {
  const { root, db } = productRepo(t)
  mergedProduct(root, db, siteFiles(), ['site/old.html'])
  products(root)
  const hooks = join(root, '.git', 'hooks')
  mkdirSync(hooks, { recursive: true })
  const hook = join(hooks, 'post-checkout')
  writeFileSync(
    hook,
    '#!/bin/sh\nbranch=$(git symbolic-ref --short HEAD 2>/dev/null)\nif [ "$branch" = "dev" ] && [ -f .git/fail-checkout ]; then exit 1; fi\nexit 0\n',
  )
  chmodSync(hook, 0o755)
  writeFileSync(join(root, '.git', 'fail-checkout'), '1')

  assert.throws(
    () => releaseProduct(db, root, 'owner', 'site', { bump: 'patch' }),
    /main выпущен/,
  )

  assert.equal(runGit(root, ['tag', '--list', 'site-v*']).trim(), 'site-v1.0.1')
  assert.equal(runGit(root, ['rev-parse', 'site-v1.0.1^{commit}']), runGit(root, ['rev-parse', 'main^{commit}']))
  assert.equal(runGit(root, ['branch', '--list', 'release/site']), '')
  const released = db
    .prepare("select count(*) as count from events where type = 'product.released' and subject = 'site'")
    .get() as { count: number }
  assert.ok(released.count > 0)
  assert.match(runGit(root, ['show', 'main:site/package.json']), /"version": "1\.0\.1"/)
})
