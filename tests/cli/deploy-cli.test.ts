import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runGit } from '../../src/core/git.ts'
import { makeRepo } from '../helpers/repo.ts'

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
  const repo = makeRepo()
  t.after(repo.close)
  const init = run(repo.root, ['init'])
  assert.equal(init.code, 0, init.err)
  return repo.root
}

test('deploy: справка, гейт владельца и неизвестный продукт', (t) => {
  const root = project(t)

  const help = run(root, ['deploy', '--help'])
  assert.equal(help.code, 0, help.err)
  assert.match(help.out, /board deploy/)
  assert.match(help.out, /--timeout/)

  const noId = run(root, ['deploy'])
  assert.equal(noId.code, 3)
  assert.match(noId.err, /использование/)

  const noInstruction = run(root, ['deploy', 'site', '--as', 'developer'])
  assert.equal(noInstruction.code, 3)
  assert.match(noInstruction.err, /поручени/)

  const noProduct = run(root, ['deploy', 'site', '--as', 'owner'])
  assert.equal(noProduct.code, 3)
  assert.match(noProduct.err, /не найден/)
  assert.match(noProduct.err, /рабочего дерева|dev/)
})

test('deploy: выкатывает последний тег через CLI', (t) => {
  const root = project(t)
  const outDir = mkdtempSync(join(tmpdir(), 'board-deploy-cli-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  const out = join(outDir, 'out.txt')
  process.env.BOARD_DEPLOY_TEST_OUT = out
  t.after(() => {
    delete process.env.BOARD_DEPLOY_TEST_OUT
  })

  mkdirSync(join(root, 'site'), { recursive: true })
  writeFileSync(join(root, 'site', 'new.html'), 'cli\n')
  runGit(root, ['add', 'site'])
  runGit(root, ['commit', '-m', 'site'])
  runGit(root, ['tag', 'site-v1.0.0', 'main'])

  const command =
    'node -e "require(\'node:fs\').writeFileSync(process.env.BOARD_DEPLOY_TEST_OUT,process.env.BOARD_TAG)"'
  const added = run(root, ['product', 'add', 'site', '--path', 'site', '--deploy', command])
  assert.equal(added.code, 0, added.err)

  const result = run(root, [
    'deploy', 'site', '--as', 'developer', '--on-instruction', 'выкатывай',
  ])
  assert.equal(result.code, 0, result.err)
  assert.match(result.out, /деплой site из site-v1\.0\.0/)
  assert.equal(readFileSync(out, 'utf8'), 'site-v1.0.0')
  assert.doesNotMatch(runGit(root, ['worktree', 'list', '--porcelain']), /board-deploy/)

  // Владелец действует сам, без поручения.
  const asOwner = run(root, ['deploy', 'site', '--as', 'owner'])
  assert.equal(asOwner.code, 0, asOwner.err)
  assert.equal(readFileSync(out, 'utf8'), 'site-v1.0.0')
})

test('deploy: --timeout прерывает зависшую команду', (t) => {
  const root = project(t)
  mkdirSync(join(root, 'site'), { recursive: true })
  writeFileSync(join(root, 'site', 'new.html'), 'cli\n')
  runGit(root, ['add', 'site'])
  runGit(root, ['commit', '-m', 'site'])
  runGit(root, ['tag', 'site-v1.0.0', 'main'])

  const added = run(root, [
    'product',
    'add',
    'site',
    '--path',
    'site',
    '--deploy',
    'node -e "setTimeout(()=>{}, 5000)"',
  ])
  assert.equal(added.code, 0, added.err)
  const result = run(root, [
    'deploy',
    'site',
    '--as',
    'owner',
    '--timeout',
    '1',
  ])
  assert.equal(result.code, 2)
  assert.match(result.err, /таймаут/)
  assert.doesNotMatch(runGit(root, ['worktree', 'list', '--porcelain']), /board-deploy/)
})
