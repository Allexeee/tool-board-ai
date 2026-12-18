import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { initProject } from '../../src/core/project.ts'
import { readSettings, writeSettings } from '../../src/core/settings.ts'
import { readSyncState } from '../../src/core/sync.ts'
import { makeRepo } from '../helpers/repo.ts'

process.env.BOARD_ALLOW_GLOBAL = '1'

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

test('CLI: авто push после меняющей команды и pull на другом ПК', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-cli-auto-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = join(base, 'data.git')
  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore', windowsHide: true })

  const a = makeRepo()
  const b = makeRepo()
  t.after(a.close)
  t.after(b.close)
  initProject(a.root)
  const settingsA = readSettings(a.root)
  settingsA.sync = { remote }
  writeSettings(a.root, settingsA)

  const added = spawnSync(
    process.execPath,
    [bin, 'card', 'add', '--group', 'CNT', '--title', 'Автосинк', '--skill', 'dev', '--as', 'developer'],
    {
      cwd: a.root,
      encoding: 'utf8',
      env: { ...process.env, BOARD_ALLOW_GLOBAL: '1' },
      windowsHide: true,
    },
  )
  assert.equal(added.status, 0, added.stderr)
  assert.equal(added.stderr.trim(), '')
  assert.equal(readSyncState(a.root)?.pending, false)

  initProject(b.root)
  const settingsB = readSettings(b.root)
  settingsB.sync = { remote }
  writeSettings(b.root, settingsB)
  const listed = spawnSync(process.execPath, [bin, 'card', 'list', '--json'], {
    cwd: b.root,
    encoding: 'utf8',
    env: { ...process.env, BOARD_ALLOW_GLOBAL: '1' },
    windowsHide: true,
  })
  assert.equal(listed.status, 0, listed.stderr)
  const cards = JSON.parse(listed.stdout) as Array<{ title: string }>
  assert.deepEqual(cards.map((card) => card.title), ['Автосинк'])
  assert.equal(readSyncState(b.root)?.pending, false)

  const doctor = spawnSync(process.execPath, [bin, 'doctor'], {
    cwd: b.root,
    encoding: 'utf8',
    env: { ...process.env, BOARD_ALLOW_GLOBAL: '1' },
    windowsHide: true,
  })
  assert.equal(doctor.status, 0, doctor.stderr)
  assert.match(doctor.stdout, /синхронизация/)
})

test('CLI: автосинк не срабатывает у review shell и вложенных вызовов', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-cli-wrapper-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = join(base, 'data.git')
  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore', windowsHide: true })
  const repo = makeRepo()
  t.after(repo.close)
  initProject(repo.root)
  const settings = readSettings(repo.root)
  settings.sync = { remote }
  writeSettings(repo.root, settings)

  const shell = spawnSync(process.execPath, [bin, 'review', 'shell', 'git', 'rev-parse', 'HEAD'], {
    cwd: repo.root,
    encoding: 'utf8',
    env: { ...process.env, BOARD_ALLOW_GLOBAL: '1' },
    windowsHide: true,
  })
  assert.equal(shell.status, 0, shell.stderr)
  assert.equal(shell.stderr.includes('синхронизация'), false)
  assert.equal(existsSync(join(repo.root, '.board', 'sync')), false)

  const nestedBoard = spawnSync(
    process.execPath,
    [bin, 'review', 'shell', 'board', 'card', 'list', '--json'],
    {
      cwd: repo.root,
      encoding: 'utf8',
      env: { ...process.env, BOARD_ALLOW_GLOBAL: '1' },
      windowsHide: true,
    },
  )
  assert.equal(nestedBoard.status, 0, nestedBoard.stderr)
  assert.equal(nestedBoard.stderr.includes('синхронизация'), false)
  assert.equal(existsSync(join(repo.root, '.board', 'sync')), false)
  assert.equal(readSyncState(repo.root), null)

  // Штатное делегирование глобального CLI локальному не должно выключать автосинк.
  const delegated = spawnSync(
    process.execPath,
    [bin, 'card', 'add', '--group', 'CNT', '--title', 'Делегированная', '--skill', 'dev', '--as', 'developer'],
    {
      cwd: repo.root,
      encoding: 'utf8',
      env: { ...process.env, BOARD_ALLOW_GLOBAL: '1', BOARD_DELEGATED: '1' },
      windowsHide: true,
    },
  )
  assert.equal(delegated.status, 0, delegated.stderr)
  assert.equal(readSyncState(repo.root)?.pending, false)
  assert.equal(existsSync(join(repo.root, '.board', 'sync')), true)
})

test('CLI: ошибка сети при push не ломает команду и видна в doctor/now', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-cli-offline-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const repo = makeRepo()
  t.after(repo.close)
  initProject(repo.root)
  const settings = readSettings(repo.root)
  settings.sync = { remote: join(base, 'offline.git') }
  writeSettings(repo.root, settings)

  const added = spawnSync(
    process.execPath,
    [bin, 'card', 'add', '--group', 'CNT', '--title', 'Офлайн', '--skill', 'dev', '--as', 'developer'],
    {
      cwd: repo.root,
      encoding: 'utf8',
      env: { ...process.env, BOARD_ALLOW_GLOBAL: '1' },
      windowsHide: true,
    },
  )
  assert.equal(added.status, 0, added.stderr)
  assert.match(added.stderr, /pending|не удалось/)
  assert.equal(readSyncState(repo.root)?.pending, true)

  const now = spawnSync(process.execPath, [bin, 'now', '3'], {
    cwd: repo.root,
    encoding: 'utf8',
    env: { ...process.env, BOARD_ALLOW_GLOBAL: '1' },
    windowsHide: true,
  })
  assert.equal(now.status, 0, now.stderr)
  assert.match(now.stdout, /СИНХРОНИЗАЦИЯ/)
  assert.match(now.stdout, /pending|ожидает отправки/i)

  const doctor = spawnSync(process.execPath, [bin, 'doctor', '--json'], {
    cwd: repo.root,
    encoding: 'utf8',
    env: { ...process.env, BOARD_ALLOW_GLOBAL: '1' },
    windowsHide: true,
  })
  assert.equal(doctor.status, 1, doctor.stderr)
  const data = JSON.parse(doctor.stdout) as {
    warnings: string[]
    sync?: { pending: boolean }
  }
  assert.equal(data.sync?.pending, true)
  assert.ok(data.warnings.some((warning) => warning.includes('pending')))
})
