import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addProduct,
  listProducts,
  productsPath,
  readProducts,
  removeProduct,
} from '../../src/core/products.ts'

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

test('products.json: битый файл — понятная ошибка', (t) => {
  const root = tempRoot(t)
  writeFileSync(productsPath(root), '{ not json', 'utf8')
  assert.throws(() => readProducts(root), /products\.json/)
  writeFileSync(productsPath(root), JSON.stringify({ version: 1, products: 'nope' }), 'utf8')
  assert.throws(() => readProducts(root), /products\.json/)
  assert.equal(existsSync(productsPath(root)), true)
})
