import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { openDb } from '../../src/core/db.ts'
import { runGit } from '../../src/core/git.ts'
import { deployCheckoutPath, deployProduct } from '../../src/core/product-deploy.ts'
import { addProduct, productsPath } from '../../src/core/products.ts'
import { initProject } from '../../src/core/project.ts'
import { commitGenerated, makeRepo } from '../helpers/repo.ts'

const SUCCESS_COMMAND = [
  'node -e "',
  "const fs=require('node:fs');",
  'fs.writeFileSync(process.env.BOARD_DEPLOY_TEST_OUT,JSON.stringify({',
  'cwd:process.cwd(),',
  'tag:process.env.BOARD_TAG,',
  'version:process.env.BOARD_VERSION,',
  'root:process.env.BOARD_ROOT,',
  'path:process.env.BOARD_PRODUCT_PATH,',
  'product:process.env.BOARD_PRODUCT,',
  "html:fs.readFileSync('new.html','utf8')",
  '}))"',
].join('')

const MARKER_COMMAND =
  'node -e "require(\'node:fs\').writeFileSync(process.env.BOARD_DEPLOY_TEST_OUT,\'second\')"'

const FAIL_COMMAND = 'node -e "process.stderr.write(\'boom\');process.exit(7)"'

const OWNER = { kind: 'owner-instruction' as const, text: 'выкатывай' }

function deployRepo(t: { after: (fn: () => void) => void }) {
  const repo = makeRepo()
  initProject(repo.root)
  commitGenerated(repo.root)
  mkdirSync(join(repo.root, 'site'), { recursive: true })
  writeFileSync(join(repo.root, 'site', 'new.html'), 'tag\n')
  writeFileSync(
    join(repo.root, 'site', 'package.json'),
    JSON.stringify({ name: 'site', version: '1.0.0' }, null, 2),
  )
  runGit(repo.root, ['add', '.'])
  runGit(repo.root, ['commit', '-m', 'site base'])
  runGit(repo.root, ['branch', '-f', 'dev', 'main'])
  const db = openDb(join(repo.root, '.board', 'board.db'))
  t.after(() => {
    db.close()
    repo.close()
  })
  return { root: repo.root, db }
}

function outputFile(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'board-deploy-out-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'out.json')
  process.env.BOARD_DEPLOY_TEST_OUT = file
  t.after(() => {
    delete process.env.BOARD_DEPLOY_TEST_OUT
  })
  return file
}

function setDeploy(root: string, id: string, command: string): void {
  const file = productsPath(root)
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
    products: Array<Record<string, unknown>>
  }
  const product = parsed.products.find((item) => item.id === id)
  assert.ok(product)
  product.deploy = command
  writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`)
}

function worktreeList(root: string): string {
  return runGit(root, ['worktree', 'list', '--porcelain'])
}

function eventRows(db: DatabaseSync, type: string): Array<{ after: string; note: string | null }> {
  return db.prepare('select after, note from events where type = ?').all(type) as Array<{
    after: string
    note: string | null
  }>
}

test('deployProduct: тег, а не worktree; cwd, env, latest tag и registry', (t) => {
  const { root, db } = deployRepo(t)
  const out = outputFile(t)
  addProduct(root, { id: 'site', path: 'site', deploy: SUCCESS_COMMAND })
  runGit(root, ['tag', 'site-v1.0.0', 'main'])
  writeFileSync(join(root, 'site', 'new.html'), 'latest\n')
  runGit(root, ['add', 'site'])
  runGit(root, ['commit', '-m', 'site latest'])
  runGit(root, ['tag', 'site-v1.1.0', 'main'])
  writeFileSync(join(root, 'site', 'new.html'), 'dirty\n')

  const head = runGit(root, ['rev-parse', 'HEAD'])
  const branch = runGit(root, ['branch', '--show-current'])
  const status = runGit(root, ['status', '--porcelain'])

  const result = deployProduct(db, root, 'developer', 'site', OWNER)
  assert.equal(result.version, '1.1.0')
  assert.equal(result.tag, 'site-v1.1.0')
  assert.equal(result.commit, runGit(root, ['rev-parse', 'site-v1.1.0^{commit}']))

  const seen = JSON.parse(readFileSync(out, 'utf8')) as Record<string, string>
  assert.equal(seen.product, 'site')
  assert.equal(seen.tag, 'site-v1.1.0')
  assert.equal(seen.version, '1.1.0')
  assert.equal(seen.html.trim(), 'latest')
  assert.equal(seen.cwd, join(seen.root, 'site'))
  assert.equal(seen.path, join(seen.root, 'site'))
  assert.ok(isAbsolute(seen.root))
  assert.ok(isAbsolute(seen.path))
  assert.notEqual(seen.cwd, join(root, 'site'))

  assert.equal(runGit(root, ['rev-parse', 'HEAD']), head)
  assert.equal(runGit(root, ['branch', '--show-current']), branch)
  assert.equal(runGit(root, ['status', '--porcelain']), status)
  assert.doesNotMatch(worktreeList(root), /board-deploy/)
  assert.equal(existsSync(deployCheckoutPath(root, 'site')), false)

  const deployed = eventRows(db, 'product.deployed')
  assert.equal(deployed.length, 1)
  assert.deepEqual(JSON.parse(deployed[0].after), {
    tag: 'site-v1.1.0',
    version: '1.1.0',
    commit: result.commit,
  })

  // Registry читается из worktree: новая команда и владелец без поручения.
  setDeploy(root, 'site', MARKER_COMMAND)
  const repeat = deployProduct(db, root, 'owner', 'site')
  assert.equal(repeat.tag, 'site-v1.1.0')
  assert.equal(readFileSync(out, 'utf8'), 'second')
  assert.equal(eventRows(db, 'product.deployed').length, 2)
  assert.doesNotMatch(worktreeList(root), /board-deploy/)
})

test('deployProduct: ошибка команды, событие, очистка и повторный запуск', (t) => {
  const { root, db } = deployRepo(t)
  const out = outputFile(t)
  addProduct(root, { id: 'site', path: 'site', deploy: FAIL_COMMAND })
  runGit(root, ['tag', 'site-v1.0.0', 'main'])

  const head = runGit(root, ['rev-parse', 'HEAD'])
  const branch = runGit(root, ['branch', '--show-current'])
  const status = runGit(root, ['status', '--porcelain'])

  assert.throws(
    () => deployProduct(db, root, 'developer', 'site', OWNER),
    (error: Error) => /кодом 7/.test(error.message) && /boom/.test(error.message),
  )

  const failed = eventRows(db, 'product.deploy.failed')
  assert.equal(failed.length, 1)
  const payload = JSON.parse(failed[0].after) as { tag: string; code: number }
  assert.equal(payload.tag, 'site-v1.0.0')
  assert.equal(payload.code, 7)
  assert.match(failed[0].note ?? '', /boom/)

  assert.equal(runGit(root, ['rev-parse', 'HEAD']), head)
  assert.equal(runGit(root, ['branch', '--show-current']), branch)
  assert.equal(runGit(root, ['status', '--porcelain']), status)
  assert.doesNotMatch(worktreeList(root), /board-deploy/)
  assert.equal(existsSync(deployCheckoutPath(root, 'site')), false)

  setDeploy(root, 'site', MARKER_COMMAND)
  const repeat = deployProduct(db, root, 'developer', 'site', OWNER)
  assert.equal(repeat.tag, 'site-v1.0.0')
  assert.equal(readFileSync(out, 'utf8'), 'second')
})

test('deployProduct: остаток прерванного запуска снимается', (t) => {
  const { root, db } = deployRepo(t)
  const out = outputFile(t)
  addProduct(root, { id: 'site', path: 'site', deploy: MARKER_COMMAND })
  runGit(root, ['tag', 'site-v1.0.0', 'main'])

  const stale = deployCheckoutPath(root, 'site')
  mkdirSync(dirname(stale), { recursive: true })
  runGit(root, ['worktree', 'add', '--detach', stale, 'site-v1.0.0'])
  writeFileSync(join(stale, 'site', 'stale.txt'), 'stale\n')

  const first = deployProduct(db, root, 'owner', 'site')
  assert.equal(first.tag, 'site-v1.0.0')
  assert.equal(readFileSync(out, 'utf8'), 'second')
  assert.equal(existsSync(stale), false)
  assert.doesNotMatch(worktreeList(root), /board-deploy/)

  // Регистрация без каталога: следующий запуск чистит её через prune.
  runGit(root, ['worktree', 'add', '--detach', stale, 'site-v1.0.0'])
  rmSync(stale, { recursive: true, force: true })
  const second = deployProduct(db, root, 'owner', 'site')
  assert.equal(second.tag, 'site-v1.0.0')
  assert.equal(existsSync(stale), false)
  assert.doesNotMatch(worktreeList(root), /board-deploy/)
})

test('deployProduct: нет команды, нет тега, тег вне main и гейт владельца', (t) => {
  const { root, db } = deployRepo(t)
  addProduct(root, { id: 'site', path: 'site' })
  runGit(root, ['tag', 'site-v1.0.0', 'main'])

  assert.throws(
    () => deployProduct(db, root, 'owner', 'site'),
    /команда deploy/,
  )

  setDeploy(root, 'site', MARKER_COMMAND)
  runGit(root, ['tag', '-d', 'site-v1.0.0'])
  assert.throws(
    () => deployProduct(db, root, 'owner', 'site'),
    /ещё не выпускался/,
  )

  runGit(root, ['checkout', 'dev'])
  writeFileSync(join(root, 'dev-only.txt'), 'dev\n')
  runGit(root, ['add', 'dev-only.txt'])
  runGit(root, ['commit', '-m', 'dev only'])
  runGit(root, ['tag', 'site-v1.0.0'])
  runGit(root, ['checkout', 'main'])
  assert.throws(
    () => deployProduct(db, root, 'owner', 'site'),
    /не в истории/,
  )

  runGit(root, ['tag', '-d', 'site-v1.0.0'])
  runGit(root, ['tag', 'site-v1.0.0', 'main'])
  assert.throws(
    () => deployProduct(db, root, 'developer', 'site'),
    /поручени/,
  )

  addProduct(root, { id: 'ghost', path: 'ghost', deploy: MARKER_COMMAND })
  runGit(root, ['tag', 'ghost-v1.0.0', 'main'])
  assert.throws(
    () => deployProduct(db, root, 'owner', 'ghost'),
    /нет папки ghost/,
  )
  assert.equal(existsSync(deployCheckoutPath(root, 'ghost')), false)
  assert.doesNotMatch(worktreeList(root), /board-deploy/)
})

test('deployProduct: таймаут убивает команду, пишет reason=timeout и чистит checkout', (t) => {
  const { root, db } = deployRepo(t)
  const out = outputFile(t)
  addProduct(root, { id: 'site', path: 'site', deploy: 'node -e "setTimeout(()=>{}, 5000)"' })
  runGit(root, ['tag', 'site-v1.0.0', 'main'])

  assert.throws(
    () => deployProduct(db, root, 'owner', 'site', undefined, 1),
    /таймаут/,
  )

  const failed = eventRows(db, 'product.deploy.failed')
  assert.equal(failed.length, 1)
  const payload = JSON.parse(failed[0].after) as {
    reason: string
    code: number | null
    started: boolean
  }
  assert.equal(payload.reason, 'timeout')
  assert.equal(payload.code, null)
  assert.equal(payload.started, true)
  assert.equal(existsSync(deployCheckoutPath(root, 'site')), false)
  assert.doesNotMatch(worktreeList(root), /board-deploy/)

  setDeploy(root, 'site', MARKER_COMMAND)
  const noTimeout = deployProduct(db, root, 'owner', 'site', undefined, 0)
  assert.equal(noTimeout.tag, 'site-v1.0.0')
  assert.equal(readFileSync(out, 'utf8'), 'second')
  assert.throws(
    () => deployProduct(db, root, 'owner', 'site', undefined, -1),
    /--timeout/,
  )
  assert.throws(
    () => deployProduct(db, root, 'owner', 'site', undefined, 2_147_484),
    /--timeout/,
  )
})

test('deployProduct: незапустившаяся команда даёт started=false, code=null и причину', (t) => {
  const { root, db } = deployRepo(t)
  writeFileSync(join(root, 'fileprod'), 'file\n')
  runGit(root, ['add', 'fileprod'])
  runGit(root, ['commit', '-m', 'fileprod'])
  addProduct(root, { id: 'fileprod', path: 'fileprod', deploy: MARKER_COMMAND })
  runGit(root, ['tag', 'fileprod-v1.0.0', 'main'])

  assert.throws(
    () => deployProduct(db, root, 'owner', 'fileprod'),
    /не запустился/,
  )

  const failed = eventRows(db, 'product.deploy.failed')
  assert.equal(failed.length, 1)
  const payload = JSON.parse(failed[0].after) as {
    reason: string
    code: number | null
    started: boolean
  }
  assert.equal(payload.started, false)
  assert.equal(payload.code, null)
  assert.ok(payload.reason)
  assert.equal(failed[0].note !== null, true)
  assert.equal(existsSync(deployCheckoutPath(root, 'fileprod')), false)
  assert.doesNotMatch(worktreeList(root), /board-deploy/)
})

test('deployProduct: занятый checkout не маскирует успех и снимается следующим запуском', async (t) => {
  const { root, db } = deployRepo(t)
  const out = outputFile(t)
  const hold =
    "node -e \"const {spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setTimeout(()=>{}, 1500)'],{detached:true,stdio:'ignore'});c.unref()\""
  addProduct(root, { id: 'site', path: 'site', deploy: hold })
  runGit(root, ['tag', 'site-v1.0.0', 'main'])

  const result = deployProduct(db, root, 'owner', 'site')
  assert.equal(result.tag, 'site-v1.0.0')
  assert.equal(eventRows(db, 'product.deployed').length, 1)

  await new Promise((resolve) => setTimeout(resolve, 1800))
  setDeploy(root, 'site', MARKER_COMMAND)
  const again = deployProduct(db, root, 'owner', 'site')
  assert.equal(again.tag, 'site-v1.0.0')
  assert.equal(readFileSync(out, 'utf8'), 'second')
  assert.equal(existsSync(deployCheckoutPath(root, 'site')), false)
  assert.doesNotMatch(worktreeList(root), /board-deploy/)
})
