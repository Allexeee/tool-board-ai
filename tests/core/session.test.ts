import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from '../../src/cli/args.ts'
import { writeBacklogHtml } from '../../src/core/backlog.ts'
import { createCard, listCards } from '../../src/core/cards.ts'
import { openDb } from '../../src/core/db.ts'
import { initProject } from '../../src/core/project.ts'
import { readSettings, writeSettings } from '../../src/core/settings.ts'
import { runSession, runSyncCommand } from '../../src/core/session.ts'
import { hasActiveDbUse } from '../../src/core/storage.ts'
import { readSyncState, syncPull, syncPush, syncStatus } from '../../src/core/sync.ts'
import { makeBoard } from '../helpers/board.ts'
import { makeRepo } from '../helpers/repo.ts'

process.env.BOARD_ALLOW_GLOBAL = '1'

function withBoard(t: { after: (fn: () => void) => void }, root: string): void {
  const previousHome = process.env.BOARD_HOME
  process.env.BOARD_HOME = root
  t.after(() => {
    if (previousHome === undefined) delete process.env.BOARD_HOME
    else process.env.BOARD_HOME = previousHome
  })
}

test('runSession: контекст сессии, mutation и закрытие базы', async (t) => {
  const board = makeBoard()
  t.after(board.close)
  withBoard(t, board.root)
  const args = parseArgs(['card', 'list'])

  const result = await runSession(args, async (ctx) => {
    assert.equal(ctx.project.root, board.root)
    assert.equal(ctx.root, board.root)
    assert.ok(ctx.settings)
    let warned = ''
    ctx.warn = (message: string) => {
      warned = message
    }
    ctx.warn('проверка')
    assert.equal(warned, 'проверка')
    createCard(ctx.db, {
      group: 'CNT',
      title: 'через сессию',
      skill: 'dev',
      author: 'developer',
    })
    ctx.markMutated()
    return 7
  })
  assert.equal(result, 7)
  assert.deepEqual(
    listCards(board.db).map((card) => card.title),
    ['через сессию'],
  )
})

test('runSession: ошибка handler пробрасывается, база освобождена', async (t) => {
  const board = makeBoard()
  t.after(board.close)
  withBoard(t, board.root)
  await assert.rejects(
    runSession(parseArgs(['card', 'list']), async () => {
      throw new Error('сбой handler')
    }),
    /сбой handler/,
  )
  assert.deepEqual(listCards(board.db), [])
  assert.equal(existsSync(join(board.root, 'docs', 'board', 'BACKLOG.html')), false)
})

test('runSession: маркер базы удерживается и при выключенном автосинке', async (t) => {
  const board = makeBoard()
  t.after(board.close)
  withBoard(t, board.root)
  const previous = process.env.BOARD_REVIEW_SHELL
  process.env.BOARD_REVIEW_SHELL = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.BOARD_REVIEW_SHELL
    else process.env.BOARD_REVIEW_SHELL = previous
  })

  let activeDuring = false
  const code = await runSession(
    parseArgs(['review', 'shell', 'board', 'run', 'list']),
    async () => {
      activeDuring = hasActiveDbUse(board.root)
      return 0
    },
  )
  assert.equal(code, 0)
  assert.equal(activeDuring, true)
  assert.equal(hasActiveDbUse(board.root), false)
})

test('runSyncCommand: ручной sync пересобирает HTML-бэклог после успеха', async (t) => {
  const board = makeBoard()
  t.after(board.close)
  withBoard(t, board.root)
  const args = parseArgs(['sync', 'push'])
  const code = await runSyncCommand(args, async () => {
    const db = openDb(join(board.root, '.board', 'board.db'))
    try {
      createCard(db, { group: 'CNT', title: 'после sync', skill: 'dev', author: 'developer' })
    } finally {
      db.close()
    }
    return 0
  })
  assert.equal(code, 0)
  const html = join(board.root, 'docs', 'board', 'BACKLOG.html')
  assert.equal(existsSync(html), true)
  assert.match(readFileSync(html, 'utf8'), /после sync/)
})

test('runSession: markMutated пересобирает бэклог даже без новых событий', async (t) => {
  const board = makeBoard()
  t.after(board.close)
  withBoard(t, board.root)
  const html = join(board.root, 'docs', 'board', 'BACKLOG.html')
  assert.equal(existsSync(html), false)
  const code = await runSession(parseArgs(['setup', '--show']), async (ctx) => {
    ctx.markMutated()
    return 0
  })
  assert.equal(code, 0)
  assert.equal(existsSync(html), true)
  assert.match(readFileSync(html, 'utf8'), /Счётчики|Открытых карточек/)
})

test('все CLI-команды подключены к сессии без ручного lifecycle', () => {
  const dir = resolve('src/cli/commands')
  const files = readdirSync(dir).filter((name) => name.endsWith('.ts'))
  assert.ok(files.length >= 30)
  for (const name of files) {
    const source = readFileSync(join(dir, name), 'utf8')
    assert.match(source, /export const session = true/, name)
    assert.doesNotMatch(source, /findProject\(process\.cwd\(\)\)/, name)
    assert.doesNotMatch(source, /openDb\(project\.dbPath/, name)
    assert.doesNotMatch(source, /db\.close\(\)/, name)
  }
})

test('runSession: read-only handler без mutation не пересобирает бэклог', async (t) => {
  const board = makeBoard()
  t.after(board.close)
  withBoard(t, board.root)
  const code = await runSession(parseArgs(['card', 'list']), async () => 0)
  assert.equal(code, 0)
  assert.equal(existsSync(join(board.root, 'docs', 'board', 'BACKLOG.html')), false)
})

test('runSession из worktree: корневой проект, рабочее пространство и зеркало', async (t) => {
  const previousCwd = process.cwd()
  t.after(() => process.chdir(previousCwd))
  const board = makeBoard()
  t.after(board.close)
  const worktree = join(board.root, '.worktrees', 'developer')
  mkdirSync(join(worktree, '.board'), { recursive: true })
  writeFileSync(join(worktree, '.board', 'board.db'), '')
  const mirror = writeBacklogHtml(board.db, board.root, readSettings(board.root), worktree)
  process.chdir(worktree)

  let seen: { root: string; workspace: string | null } | null = null
  const code = await runSession(parseArgs(['card', 'list']), async (ctx) => {
    seen = { root: ctx.project.root, workspace: ctx.workspace }
    createCard(ctx.db, { group: 'CNT', title: 'Из worktree', skill: 'dev', author: 'developer' })
    ctx.markMutated()
    return 0
  })

  assert.equal(code, 0)
  assert.deepEqual(seen, { root: board.root, workspace: worktree })
  const rootHtml = join(board.root, 'docs', 'board', 'BACKLOG.html')
  assert.ok(readFileSync(rootHtml).equals(readFileSync(mirror)))
  assert.match(readFileSync(mirror, 'utf8'), /Из worktree/)
})

test('runSession из worktree не создаёт зеркало без явного backlog', async (t) => {
  const previousCwd = process.cwd()
  t.after(() => process.chdir(previousCwd))
  const board = makeBoard()
  t.after(board.close)
  const worktree = join(board.root, '.worktrees', 'developer')
  mkdirSync(worktree, { recursive: true })
  process.chdir(worktree)

  const code = await runSession(parseArgs(['card', 'list']), async (ctx) => {
    createCard(ctx.db, { group: 'CNT', title: 'Без зеркала', skill: 'dev', author: 'developer' })
    ctx.markMutated()
    return 0
  })

  assert.equal(code, 0)
  assert.ok(existsSync(join(board.root, 'docs', 'board', 'BACKLOG.html')))
  assert.equal(existsSync(join(worktree, 'docs', 'board', 'BACKLOG.html')), false)
})

test('runSession: ошибка открытия базы не оставляет маркер dbuse', async (t) => {
  const board = makeBoard()
  t.after(board.close)
  withBoard(t, board.root)
  board.db
    .prepare("update meta set value = '999' where key = 'schemaVersion'")
    .run()
  await assert.rejects(
    runSession(parseArgs(['card', 'list']), async () => 0),
    /новее/,
  )
  const dir = join(board.root, '.board', 'dbuse')
  assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], [])
})

function bareRemote(base: string): string {
  const path = join(base, 'data.git')
  execFileSync('git', ['init', '--bare', path], { stdio: 'ignore', windowsHide: true })
  return path
}

function configureSync(root: string, remote: string): void {
  const settings = readSettings(root)
  settings.sync = { remote }
  writeSettings(root, settings)
}

test('runSession: порядок pull → handler → refresh бэклога → push на SQLite+git', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-session-order-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = bareRemote(base)

  const a = makeRepo()
  t.after(a.close)
  initProject(a.root)
  configureSync(a.root, remote)
  const adb = openDb(join(a.root, '.board', 'board.db'))
  try {
    createCard(adb, { group: 'CNT', title: 'с remote', skill: 'dev', author: 'developer' })
  } finally {
    adb.close()
  }
  syncPush(a.root, join(a.root, '.board', 'board.db'), remote)

  const b = makeRepo()
  t.after(b.close)
  initProject(b.root)
  configureSync(b.root, remote)
  withBoard(t, b.root)

  let pulledBeforeHandler = false
  const code = await runSession(parseArgs(['card', 'list']), async (ctx) => {
    pulledBeforeHandler = listCards(ctx.db).some((card) => card.title === 'с remote')
    createCard(ctx.db, { group: 'CNT', title: 'локальная', skill: 'dev', author: 'developer' })
    ctx.markMutated()
    return 0
  })
  assert.equal(code, 0)
  assert.equal(pulledBeforeHandler, true)
  assert.equal(readSyncState(b.root)?.pending, false)
  const html = readFileSync(join(b.root, 'docs', 'board', 'BACKLOG.html'), 'utf8')
  assert.match(html, /локальная/)

  const c = makeRepo()
  t.after(c.close)
  initProject(c.root)
  const cdbPath = join(c.root, '.board', 'board.db')
  syncPull(c.root, cdbPath, remote)
  const cdb = openDb(cdbPath)
  try {
    const titles = listCards(cdb).map((card) => card.title)
    assert.ok(titles.includes('с remote'))
    assert.ok(titles.includes('локальная'))
  } finally {
    cdb.close()
  }
})

test('runSession: ошибка сети при pull/push даёт pending, команда успешна', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-session-sync-error-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const repo = makeRepo()
  t.after(repo.close)
  initProject(repo.root)
  configureSync(repo.root, join(base, 'missing.git'))
  withBoard(t, repo.root)

  const chunks: string[] = []
  const originalWrite = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  t.after(() => {
    process.stderr.write = originalWrite
  })

  let handlerRan = false
  const code = await runSession(parseArgs(['card', 'list']), async (ctx) => {
    handlerRan = true
    createCard(ctx.db, { group: 'CNT', title: 'офлайн', skill: 'dev', author: 'developer' })
    ctx.markMutated()
    return 0
  })
  process.stderr.write = originalWrite
  assert.equal(code, 0)
  assert.equal(handlerRan, true)
  assert.equal(readSyncState(repo.root)?.pending, true)
  assert.equal(syncStatus(repo.root).pending, true)
  assert.ok(chunks.some((line) => /синхронизация|pending|не удалось/.test(line)), chunks.join(''))
})
