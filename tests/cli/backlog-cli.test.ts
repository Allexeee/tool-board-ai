import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { initProject } from '../../src/core/project.ts'
import { commitGenerated, makeRepo } from '../helpers/repo.ts'

const bin = resolve('bin/board.ts')

function run(dir: string, args: string[], extraEnv: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, BOARD_ALLOW_GLOBAL: '1', ...extraEnv },
    windowsHide: true,
  })
  return { code: result.status, out: result.stdout, err: result.stderr }
}

function project(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'board-backlog-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.equal(run(dir, ['init']).code, 0)
  return dir
}

test('board backlog собирает HTML по пути из настроек и не пишет md', (t) => {
  const dir = project(t)
  assert.equal(
    run(dir, ['card', 'add', '--group', 'SITE', '--title', 'Страница', '--skill', 'dev']).code,
    0,
  )

  const built = run(dir, ['backlog', '--json'])
  assert.equal(built.code, 0, built.err)
  const path = (JSON.parse(built.out) as { path: string }).path
  assert.equal(path, join(dir, 'docs/board/BACKLOG.html'))
  assert.ok(existsSync(path))
  assert.equal(existsSync(join(dir, 'docs/board/BACKLOG.md')), false)

  const html = readFileSync(path, 'utf8')
  assert.match(html, /Страница/)
  assert.match(html, /Новый запрос/)
})

test('board backlog --out принимает только .html', (t) => {
  const dir = project(t)
  run(dir, ['card', 'add', '--group', 'SITE', '--title', 'Одна', '--skill', 'dev'])

  const built = run(dir, ['backlog', '--out', 'custom/BOARD.html', '--json'])
  assert.equal(built.code, 0, built.err)
  assert.ok(existsSync(join(dir, 'custom/BOARD.html')))

  const rejected = run(dir, ['backlog', '--out', 'custom/BOARD.md', '--json'])
  assert.equal(rejected.code, 3)
  assert.match(rejected.err, /\.html/)
})

test('board backlog --html остаётся совместимым no-op, --md — ошибка', (t) => {
  const dir = project(t)
  run(dir, ['card', 'add', '--group', 'SITE', '--title', 'Одна', '--skill', 'dev'])

  const built = run(dir, ['backlog', '--html', '--json'])
  assert.equal(built.code, 0, built.err)
  const path = (JSON.parse(built.out) as { path: string }).path
  assert.equal(path, join(dir, 'docs/board/BACKLOG.html'))
  const html = readFileSync(path, 'utf8')
  assert.match(html, /Одна/)
  assert.match(html, /авто 5 с/)

  const rejected = run(dir, ['backlog', '--md', '--json'])
  assert.equal(rejected.code, 3)
  assert.match(rejected.err, /только HTML/)
})

test('setup --backlog-refresh меняет интервал, --show печатает', (t) => {
  const dir = project(t)
  const updated = run(dir, ['setup', '--backlog-refresh', '10', '--json'])
  assert.equal(updated.code, 0, updated.err)
  assert.equal((JSON.parse(updated.out) as { backlog: { refreshSeconds: number } }).backlog.refreshSeconds, 10)

  const shown = run(dir, ['setup', '--show'])
  assert.match(shown.out, /обновление 10 с/)

  assert.equal(run(dir, ['setup', '--backlog-refresh', '3601']).code, 3)
})

test('setup --backlog-path: .md ошибка, .html работает, старый .md нормализуется', (t) => {
  const dir = project(t)

  const rejected = run(dir, ['setup', '--backlog-path', 'custom/BOARD.md', '--json'])
  assert.equal(rejected.code, 3)
  assert.match(rejected.err, /\.html/)

  const accepted = run(dir, ['setup', '--backlog-path', 'custom/BOARD.html', '--json'])
  assert.equal(accepted.code, 0, accepted.err)
  assert.equal(
    (JSON.parse(accepted.out) as { backlog: { path: string } }).backlog.path,
    'custom/BOARD.html',
  )

  const settingsPath = join(dir, '.board/settings.json')
  const raw = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
  raw.backlog = { path: 'docs/board/OLD.md', auto: true, refreshSeconds: 5 }
  writeFileSync(settingsPath, JSON.stringify(raw, null, 2))

  const shown = run(dir, ['setup', '--show'])
  assert.match(shown.out, /docs\/board\/OLD\.html/)
  assert.doesNotMatch(shown.out, /OLD\.md/)
})

test('card add пересобирает бэклог по флагу изменений', (t) => {
  const dir = project(t)
  const added = run(dir, ['card', 'add', '--group', 'SITE', '--title', 'Авто', '--skill', 'dev'])
  assert.equal(added.code, 0, added.err)

  assert.equal(existsSync(join(dir, 'docs/board/BACKLOG.md')), false)
  assert.ok(existsSync(join(dir, 'docs/board/BACKLOG.html')))
  assert.ok(existsSync(join(dir, '.board/backlog.state')))
  assert.match(readFileSync(join(dir, 'docs/board/BACKLOG.html'), 'utf8'), /Авто/)
})

test('board backlog --help говорит только про HTML', (t) => {
  const dir = project(t)
  const help = run(dir, ['backlog', '--help'])
  assert.equal(help.code, 0, help.err)
  assert.match(help.out, /HTML-бэклог/)
  assert.doesNotMatch(help.out, /md или HTML/)
  assert.doesNotMatch(help.out, /--html/)
})

test('board backlog --open собирает html и отдаёт file-url', (t) => {
  const dir = project(t)
  run(dir, ['card', 'add', '--group', 'SITE', '--title', 'Открыть', '--skill', 'dev'])

  const opened = run(dir, ['backlog', '--open', '--json'], { BOARD_OPEN: 'echo' })
  assert.equal(opened.code, 0, opened.err)
  const result = JSON.parse(opened.out) as { path: string; url: string; opened: boolean }
  assert.equal(result.opened, true)
  assert.match(result.url, /^file:\/\//)
  assert.ok(result.url.endsWith('BACKLOG.html'))
  assert.ok(existsSync(result.path))
  assert.match(readFileSync(result.path, 'utf8'), /Открыть/)

  const human = run(dir, ['backlog', '--open'], { BOARD_OPEN: 'echo' })
  assert.equal(human.code, 0, human.err)
  assert.match(human.out, /бэклог открыт: file:\/\//)
})

test('board backlog из worktree: корневая база, зеркало и путь зеркала', (t) => {
  const dir = project(t)
  assert.equal(
    run(dir, ['card', 'add', '--group', 'SITE', '--title', 'Из worktree', '--skill', 'dev']).code,
    0,
  )
  const worktree = join(dir, '.worktrees', 'developer')
  mkdirSync(join(worktree, '.board'), { recursive: true })
  writeFileSync(join(worktree, '.board', 'board.db'), '')
  writeFileSync(join(worktree, '.board', 'settings.json'), '{}')

  const built = run(worktree, ['backlog', '--json'])
  assert.equal(built.code, 0, built.err)
  const mirror = join(worktree, 'docs', 'board', 'BACKLOG.html')
  const rootPath = join(dir, 'docs', 'board', 'BACKLOG.html')
  assert.equal((JSON.parse(built.out) as { path: string }).path, mirror)
  assert.ok(existsSync(rootPath))
  assert.ok(existsSync(mirror))
  assert.ok(existsSync(join(worktree, 'docs', 'board', 'Inter.ttf')))
  assert.ok(readFileSync(rootPath).equals(readFileSync(mirror)))
  assert.match(readFileSync(mirror, 'utf8'), /Из worktree/)

  const opened = run(worktree, ['backlog', '--open', '--json'], { BOARD_OPEN: 'echo' })
  assert.equal(opened.code, 0, opened.err)
  const result = JSON.parse(opened.out) as { path: string; url: string; opened: boolean }
  assert.equal(result.path, mirror)
  assert.equal(result.opened, true)
  assert.ok(result.url.endsWith('/docs/board/BACKLOG.html'))

  const custom = run(worktree, ['backlog', '--out', 'custom/BOARD.html', '--json'])
  assert.equal(custom.code, 0, custom.err)
  const customMirror = join(worktree, 'custom', 'BOARD.html')
  assert.equal((JSON.parse(custom.out) as { path: string }).path, customMirror)
  assert.ok(existsSync(customMirror))
  assert.ok(readFileSync(join(dir, 'custom', 'BOARD.html')).equals(readFileSync(customMirror)))

  const name = `${dir.split(/[\\/]/).pop()}-escape.html`
  const outside = join(dir, '..', name)
  t.after(() => rmSync(outside, { force: true }))
  const unsafe = run(worktree, ['backlog', '--out', `../${name}`, '--json'])
  assert.equal(unsafe.code, 0, unsafe.err)
  assert.equal((JSON.parse(unsafe.out) as { path: string }).path, outside)
  assert.ok(existsSync(outside))
  assert.equal(existsSync(join(worktree, '..', name)), false)
})

test('board backlog из worktree не пачкает git зеркалом и шрифтом', (t) => {
  const repo = makeRepo()
  t.after(repo.close)
  const previous = process.env.BOARD_ALLOW_GLOBAL
  process.env.BOARD_ALLOW_GLOBAL = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.BOARD_ALLOW_GLOBAL
    else process.env.BOARD_ALLOW_GLOBAL = previous
  })
  initProject(repo.root)
  commitGenerated(repo.root)
  assert.equal(
    run(repo.root, ['card', 'add', '--group', 'SITE', '--title', 'Чисто', '--skill', 'dev']).code,
    0,
  )
  const worktree = join(repo.root, '.worktrees', 'developer')
  execFileSync('git', ['worktree', 'add', worktree, '-b', 'card/test-clean'], {
    cwd: repo.root,
    stdio: 'ignore',
    windowsHide: true,
  })

  const built = run(worktree, ['backlog', '--json'])
  assert.equal(built.code, 0, built.err)
  assert.ok(existsSync(join(worktree, 'docs', 'board', 'BACKLOG.html')))
  assert.ok(existsSync(join(worktree, 'docs', 'board', 'Inter.ttf')))
  const status = execFileSync('git', ['status', '--porcelain'], {
    cwd: worktree,
    encoding: 'utf8',
    windowsHide: true,
  }).trim()
  assert.equal(status, '')
})
