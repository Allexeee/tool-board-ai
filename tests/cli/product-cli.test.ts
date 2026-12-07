import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const bin = resolve('bin/board.ts')

function run(dir: string, args: string[]) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, BOARD_ALLOW_GLOBAL: '1' },
    windowsHide: true,
  })
  return { code: result.status, out: result.stdout, err: result.stderr }
}

function project(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'board-product-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const init = run(dir, ['init'])
  assert.equal(init.code, 0, init.err)
  return dir
}

test('product add/list/remove через CLI', (t) => {
  const dir = project(t)

  const add = run(dir, ['product', 'add', 'site', '--path', 'site', '--json'])
  assert.equal(add.code, 0, add.err)
  const site = JSON.parse(add.out) as { id: string; path: string; tagPrefix: string }
  assert.equal(site.id, 'site')
  assert.equal(site.path, 'site')
  assert.equal(site.tagPrefix, 'site-v')
  assert.equal(existsSync(join(dir, 'products.json')), true)

  const list = run(dir, ['product', 'list', '--json'])
  assert.equal(list.code, 0, list.err)
  const products = JSON.parse(list.out) as Array<{ id: string; version: string }>
  assert.deepEqual(products.map((item) => item.id), ['site'])
  assert.equal(products[0].version, '—')

  const invalid = run(dir, ['product', 'add', 'bad', '--path', '../outside'])
  assert.equal(invalid.code, 3)
  assert.match(invalid.err, /path/)

  const remove = run(dir, ['product', 'remove', 'site'])
  assert.equal(remove.code, 0, remove.err)
  const file = JSON.parse(readFileSync(join(dir, 'products.json'), 'utf8')) as {
    products: unknown[]
  }
  assert.deepEqual(file.products, [])
})

test('release --product без продукта — понятная ошибка', (t) => {
  const dir = project(t)
  const result = run(dir, [
    'release', '--product', 'nope', '--as', 'developer', '--on-instruction', 'выпускай',
  ])
  assert.equal(result.code, 3)
  assert.match(result.err, /не найден/)
  assert.match(result.err, /рабочего дерева|dev/)
})

test('product CLI не импортирует product-release и берёт lastProductVersion из products', () => {
  const source = readFileSync(
    new URL('../../src/cli/commands/product.ts', import.meta.url),
    'utf8',
  )
  assert.doesNotMatch(source, /product-release/)
  assert.match(source, /core\/products\.ts/)
  assert.match(source, /lastProductVersion/)
})

test('product list без products.json — подсказка про рабочее дерево', (t) => {
  const dir = project(t)
  const result = run(dir, ['product', 'list'])
  assert.equal(result.code, 0, result.err)
  assert.match(result.out, /продуктов нет/)
  assert.match(result.out, /рабочего дерева|dev/)
})
