import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { initProject } from '../../src/core/project.ts'
import { readSettings, writeSettings } from '../../src/core/settings.ts'
import { makeRepo } from '../helpers/repo.ts'

const bin = resolve('bin/board.ts')

test('CLI sync push выполняет подкоманду, а не падает на разборе', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-cli-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = join(base, 'data.git')
  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore', windowsHide: true })

  const repo = makeRepo()
  t.after(repo.close)
  initProject(repo.root)

  const settings = readSettings(repo.root)
  settings.sync = { remote }
  writeSettings(repo.root, settings)

  const result = spawnSync(process.execPath, [bin, 'sync', 'push'], {
    cwd: repo.root,
    encoding: 'utf8',
    env: { ...process.env, BOARD_ALLOW_GLOBAL: '1' },
    windowsHide: true,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /база отправлена|без изменений/)
})

test('CLI sync без действия подсказывает push|pull', (t) => {
  const repo = makeRepo()
  t.after(repo.close)
  initProject(repo.root)

  const result = spawnSync(process.execPath, [bin, 'sync'], {
    cwd: repo.root,
    encoding: 'utf8',
    env: { ...process.env, BOARD_ALLOW_GLOBAL: '1' },
    windowsHide: true,
  })
  assert.equal(result.status, 3)
  assert.match(result.stderr, /push\|pull/)
})
