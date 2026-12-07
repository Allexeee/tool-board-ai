import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addProduct,
  lastProductVersion,
  listProducts,
  productsPath,
  readProducts,
  removeProduct,
} from '../../src/core/products.ts'
import { runGit } from '../../src/core/git.ts'
import { makeRepo } from '../helpers/repo.ts'

function tempRoot(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), 'board-products-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('product add/list/remove и products.json', (t) => {
  const root = tempRoot(t)

  const site = addProduct(root, { id: 'site', path: 'site' })
  assert.equal(site.versionFile, 'site/package.json')
  assert.equal(site.tagPrefix, 'site-v')
  assert.equal(site.deploy, null)

  const app = addProduct(root, {
    id: 'app',
    path: 'apps/app',
    versionFile: 'apps/app/package.json',
    tagPrefix: 'app-',
    deploy: 'npm run deploy',
  })
  assert.equal(app.deploy, 'npm run deploy')
  assert.deepEqual(listProducts(root).map((item) => item.id), ['app', 'site'])

  const file = JSON.parse(readFileSync(productsPath(root), 'utf8')) as {
    version: number
    products: Array<{ id: string }>
  }
  assert.equal(file.version, 1)
  assert.deepEqual(file.products.map((item) => item.id), ['app', 'site'])

  removeProduct(root, 'site')
  assert.deepEqual(listProducts(root).map((item) => item.id), ['app'])
})

test('product validation: id, path, versionFile и дубли', (t) => {
  const root = tempRoot(t)
  addProduct(root, { id: 'site', path: 'site' })

  assert.throws(() => addProduct(root, { id: 'Плохой id', path: 'x' }), /id/)
  assert.throws(() => addProduct(root, { id: 'other', path: '../site' }), /path/)
  assert.throws(() => addProduct(root, { id: 'other', path: '/abs' }), /path/)
  assert.throws(() => addProduct(root, { id: 'other', path: 'C:\\site' }), /path/)
  assert.throws(() => addProduct(root, { id: 'site', path: 'other' }), /уже/)
  assert.throws(() => addProduct(root, { id: 'web', path: 'site/web' }), /вложен|пересек/)
  assert.throws(
    () => addProduct(root, { id: 'badfile', path: 'bad', versionFile: 'bad2/package.json' }),
    /versionFile/,
  )
  assert.throws(
    () => addProduct(root, { id: 'dupe-tag', path: 'other', tagPrefix: 'site-v' }),
    /tagPrefix|тег/,
  )
})

test('products.json: дубли, вложенные пути и tagPrefix проверяются при чтении', (t) => {
  const root = tempRoot(t)
  const site = {
    id: 'site',
    path: 'site',
    versionFile: 'site/package.json',
    tagPrefix: 'site-v',
  }
  const write = (products: unknown[]) =>
    writeFileSync(productsPath(root), JSON.stringify({ version: 1, products }, null, 2))

  write([site])
  assert.doesNotThrow(() => readProducts(root))

  write([site, { ...site, path: 'site2', versionFile: 'site2/package.json' }])
  assert.throws(() => readProducts(root), /дважды|исправьте/)

  write([
    site,
    { id: 'app', path: 'site/app', versionFile: 'site/app/package.json', tagPrefix: 'app-v' },
  ])
  assert.throws(() => readProducts(root), /влож|пересек|исправьте/)

  write([
    site,
    { id: 'app', path: 'app', versionFile: 'app/package.json', tagPrefix: 'site-v2' },
  ])
  assert.throws(() => readProducts(root), /пересек|исправьте/)

  write([
    site,
    { id: 'app', path: 'app', versionFile: 'app/package.json', tagPrefix: 'v' },
  ])
  assert.throws(() => readProducts(root), /"v"|общ|пересек|исправьте/)

  write([
    site,
    { id: 'app', path: 'app', versionFile: 'app/package.json', tagPrefix: 'v2' },
  ])
  assert.throws(() => readProducts(root), /vX|пересек|исправьте/)
})

test('product validation: tagPrefix v и пересекающиеся префиксы', (t) => {
  const root = tempRoot(t)
  addProduct(root, { id: 'app', path: 'app', tagPrefix: 'app-v' })

  assert.throws(
    () => addProduct(root, { id: 'bad', path: 'bad', tagPrefix: 'v' }),
    /"v"|общ/,
  )
  assert.throws(
    () => addProduct(root, { id: 'other', path: 'other', tagPrefix: 'app-v2' }),
    /пересек/,
  )
  assert.throws(
    () => addProduct(root, { id: 'v2', path: 'v2', tagPrefix: 'v2' }),
    /vX|пересек/,
  )
  // v2-v не пересекается с общим тегом vX.Y.Z.
  assert.equal(addProduct(root, { id: 'v2', path: 'v2', tagPrefix: 'v2-v' }).tagPrefix, 'v2-v')
})

test('lastProductVersion доступен из products', (t) => {
  const repo = makeRepo()
  t.after(repo.close)
  runGit(repo.root, ['tag', 'site-v1.0.0'])
  runGit(repo.root, ['tag', 'site-v1.1.0'])
  runGit(repo.root, ['tag', 'other-v9.0.0'])

  assert.equal(lastProductVersion(repo.root, 'site-v'), '1.1.0')
  assert.equal(lastProductVersion(repo.root, 'other-v'), '9.0.0')
  assert.equal(lastProductVersion(repo.root, 'nope-v'), null)
})

test('products.json: битый файл — понятная ошибка', (t) => {
  const root = tempRoot(t)
  writeFileSync(productsPath(root), '{ not json', 'utf8')
  assert.throws(() => readProducts(root), /products\.json/)
  writeFileSync(productsPath(root), JSON.stringify({ version: 1, products: 'nope' }), 'utf8')
  assert.throws(() => readProducts(root), /products\.json/)
  assert.equal(existsSync(productsPath(root)), true)
})
