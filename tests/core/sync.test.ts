import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listCards, createCard } from '../../src/core/cards.ts'
import { openDb } from '../../src/core/db.ts'
import { SCHEMA_VERSION } from '../../src/core/schema.ts'
import { initProject } from '../../src/core/project.ts'
import { readSettings, writeSettings } from '../../src/core/settings.ts'
import {
  autoSyncAfter,
  autoSyncBefore,
  readSyncState,
  syncPull,
  syncPush,
  syncStatus,
} from '../../src/core/sync.ts'
import { acquireDbUse } from '../../src/core/storage.ts'
import { DatabaseSync } from 'node:sqlite'
import { makeRepo } from '../helpers/repo.ts'

process.env.BOARD_ALLOW_GLOBAL = '1'

function bareRepo(dir: string): string {
  const path = join(dir, 'data.git')
  execFileSync('git', ['init', '--bare', path], { stdio: 'ignore', windowsHide: true })
  return path
}

test('sync: push копирует базу в приватный git, pull забирает её', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = bareRepo(base)

  const first = makeRepo()
  t.after(() => first.close())
  initProject(first.root)
  const firstDbPath = join(first.root, '.board', 'board.db')
  const db = openDb(firstDbPath)
  createCard(db, { group: 'CNT', title: 'текст', skill: 'dev', author: 'owner' })
  db.exec('pragma wal_checkpoint(truncate)')
  db.close()

  syncPush(first.root, firstDbPath, remote)

  const second = makeRepo()
  t.after(() => second.close())
  initProject(second.root)
  const secondDbPath = join(second.root, '.board', 'board.db')
  const emptyDb = openDb(secondDbPath)
  assert.equal(listCards(emptyDb).length, 0)
  emptyDb.close()

  const result = syncPull(second.root, secondDbPath, remote)
  assert.ok(result.backup !== null)

  const pulled = openDb(secondDbPath)
  try {
    assert.equal(listCards(pulled).length, 1)
  } finally {
    pulled.close()
  }
})

test('sync: без remote — понятная ошибка', (t) => {
  const repo = makeRepo()
  t.after(() => repo.close())
  initProject(repo.root)

  assert.throws(
    () => syncPush(repo.root, join(repo.root, '.board', 'board.db'), null),
    /sync не настроен/,
  )
})

function addCard(repo: { root: string }, title: string): void {
  const dbPath = join(repo.root, '.board', 'board.db')
  const db = openDb(dbPath)
  try {
    createCard(db, { group: 'CNT', title, skill: 'dev', author: 'owner' })
  } finally {
    db.close()
  }
}

function configureSync(repo: { root: string }, remote: string): void {
  const settings = readSettings(repo.root)
  settings.sync = { remote }
  writeSettings(repo.root, settings)
}

test('автосинк: push после меняющей команды обновляет sync.state', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-auto-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = bareRepo(base)
  const repo = makeRepo()
  t.after(() => repo.close())
  initProject(repo.root)
  configureSync(repo, remote)
  addCard(repo, 'первая')

  const dbPath = join(repo.root, '.board', 'board.db')
  const before = autoSyncBefore(repo.root, dbPath, remote)
  assert.equal(before.warning, undefined)
  assert.equal(before.pulled ?? false, false)

  const after = autoSyncAfter(repo.root, dbPath, remote, { mutated: true })
  assert.equal(after.warning, undefined)
  assert.equal(after.pushed, true)
  const state = readSyncState(repo.root)
  assert.ok(state?.remoteCommit)
  assert.equal(state?.pending, false)
  assert.equal(state?.schemaVersion, SCHEMA_VERSION)
  assert.equal(syncStatus(repo.root).pending, false)
})

test('автосинк: ПК A → ПК B, пустая база B подтягивает remote', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-ab-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = bareRepo(base)
  const a = makeRepo()
  const b = makeRepo()
  t.after(() => a.close())
  t.after(() => b.close())
  initProject(a.root)
  configureSync(a, remote)
  addCard(a, 'с ПК A')
  const pushed = autoSyncAfter(a.root, join(a.root, '.board', 'board.db'), remote, {
    mutated: true,
  })
  assert.equal(pushed.warning, undefined)

  initProject(b.root)
  configureSync(b, remote)
  const bDbPath = join(b.root, '.board', 'board.db')
  const pulled = autoSyncBefore(b.root, bDbPath, remote)
  assert.equal(pulled.pulled, true)
  assert.equal(pulled.warning, undefined)

  const db = openDb(bDbPath)
  try {
    assert.deepEqual(
      listCards(db).map((card) => card.title),
      ['с ПК A'],
    )
  } finally {
    db.close()
  }
  assert.equal(readSyncState(b.root)?.pending, false)
})

test('автосинк: конфликт двух ПК — бэкап и предупреждение без перезаписи', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-conflict-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = bareRepo(base)
  const a = makeRepo()
  const b = makeRepo()
  t.after(() => a.close())
  t.after(() => b.close())
  initProject(a.root)
  configureSync(a, remote)
  addCard(a, 'общая')
  autoSyncAfter(a.root, join(a.root, '.board', 'board.db'), remote, { mutated: true })

  initProject(b.root)
  configureSync(b, remote)
  const bDbPath = join(b.root, '.board', 'board.db')
  autoSyncBefore(b.root, bDbPath, remote)
  // B меняет базу локально, но не отправляет.
  addCard(b, 'локальная B')
  // A отправляет ещё одну карточку.
  addCard(a, 'новая A')
  autoSyncAfter(a.root, join(a.root, '.board', 'board.db'), remote, { mutated: true })

  const conflict = autoSyncBefore(b.root, bDbPath, remote)
  assert.equal(conflict.conflict, true)
  assert.match(conflict.warning ?? '', /конфликт|не перезапис/)
  assert.ok(conflict.backup && existsSync(conflict.backup))
  assert.ok(
    readdirSync(join(b.root, '.board')).some((name) => name.includes('pre-pull-')),
  )
  const state = readSyncState(b.root)
  assert.equal(state?.conflict, true)
  assert.equal(state?.pending, true)
  const db = openDb(bDbPath)
  try {
    const titles = listCards(db).map((card) => card.title)
    assert.ok(titles.includes('локальная B'))
    assert.equal(titles.includes('новая A'), false)
  } finally {
    db.close()
  }
})

test('автосинк: ошибка сети даёт pending и команда не ломается, затем повтор', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-retry-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const missing = join(base, 'later.git')
  const repo = makeRepo()
  t.after(() => repo.close())
  initProject(repo.root)
  configureSync(repo, missing)
  addCard(repo, 'офлайн')

  const dbPath = join(repo.root, '.board', 'board.db')
  const failed = autoSyncAfter(repo.root, dbPath, missing, { mutated: true })
  assert.match(failed.warning ?? '', /pending|не удалось/)
  assert.equal(readSyncState(repo.root)?.pending, true)

  // Сеть «появилась»: создаём remote и повторяем без новой мутации.
  execFileSync('git', ['init', '--bare', missing], { stdio: 'ignore', windowsHide: true })
  const retry = autoSyncAfter(repo.root, dbPath, missing, { mutated: false })
  assert.equal(retry.warning, undefined)
  assert.equal(retry.pushed, true)
  assert.equal(readSyncState(repo.root)?.pending, false)
})

test('автосинк: remote со схемой новее инструмента не тянется', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-schema-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = bareRepo(base)
  const seed = makeRepo()
  t.after(() => seed.close())
  initProject(seed.root)
  const seedDbPath = join(seed.root, '.board', 'board.db')
  const seedDb = openDb(seedDbPath)
  seedDb.prepare("update meta set value = '999' where key = 'schemaVersion'").run()
  seedDb.close()
  syncPush(seed.root, seedDbPath, remote)

  const repo = makeRepo()
  t.after(() => repo.close())
  initProject(repo.root)
  configureSync(repo, remote)
  addCard(repo, 'локальная')
  const dbPath = join(repo.root, '.board', 'board.db')
  const result = autoSyncBefore(repo.root, dbPath, remote)
  assert.match(result.warning ?? '', /новее|обновите/)
  assert.equal(result.pulled ?? false, false)
  const db = openDb(dbPath)
  try {
    assert.deepEqual(
      listCards(db).map((card) => card.title),
      ['локальная'],
    )
  } finally {
    db.close()
  }
})

test('sync pull: remote со схемой новее — ошибка обновить инструмент', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-pull-schema-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = bareRepo(base)
  const seed = makeRepo()
  t.after(() => seed.close())
  initProject(seed.root)
  const seedDbPath = join(seed.root, '.board', 'board.db')
  const db = new DatabaseSync(seedDbPath)
  db.prepare("update meta set value = '999' where key = 'schemaVersion'").run()
  db.close()
  syncPush(seed.root, seedDbPath, remote)

  const other = makeRepo()
  t.after(() => other.close())
  initProject(other.root)
  assert.throws(
    () => syncPull(other.root, join(other.root, '.board', 'board.db'), remote),
    /новее|обновите/,
  )
})

test('статус синхронизации замечает грязный hash и read-only команда отправляет изменения', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-dirty-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = bareRepo(base)
  const repo = makeRepo()
  t.after(() => repo.close())
  initProject(repo.root)
  configureSync(repo, remote)
  const dbPath = join(repo.root, '.board', 'board.db')
  addCard(repo, 'первая')
  autoSyncAfter(repo.root, dbPath, remote, { mutated: true })
  assert.equal(syncStatus(repo.root).pending, false)

  // Локальная запись без синхронизации (как после упавшей/read-only команды).
  addCard(repo, 'грязная')
  const dirty = syncStatus(repo.root)
  assert.equal(dirty.pending, true)
  assert.match(dirty.summary, /pending|неотправленные/)

  const pushed = autoSyncAfter(repo.root, dbPath, remote, { mutated: false })
  assert.equal(pushed.pushed, true)
  assert.equal(syncStatus(repo.root).pending, false)
})

test('ручной sync push разрешает конфликт выбором локальной базы', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-manual-resolve-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = bareRepo(base)
  const a = makeRepo()
  const b = makeRepo()
  t.after(() => a.close())
  t.after(() => b.close())
  initProject(a.root)
  configureSync(a, remote)
  addCard(a, 'общая')
  autoSyncAfter(a.root, join(a.root, '.board', 'board.db'), remote, { mutated: true })

  initProject(b.root)
  configureSync(b, remote)
  const bDbPath = join(b.root, '.board', 'board.db')
  autoSyncBefore(b.root, bDbPath, remote)
  addCard(b, 'локальная B')
  addCard(a, 'новая A')
  autoSyncAfter(a.root, join(a.root, '.board', 'board.db'), remote, { mutated: true })
  const conflict = autoSyncBefore(b.root, bDbPath, remote)
  assert.equal(conflict.conflict, true)

  syncPush(b.root, bDbPath, remote)
  assert.notEqual(readSyncState(b.root)?.conflict, true)
  assert.equal(readSyncState(b.root)?.pending, false)

  const c = makeRepo()
  t.after(() => c.close())
  initProject(c.root)
  configureSync(c, remote)
  autoSyncBefore(c.root, join(c.root, '.board', 'board.db'), remote)
  const db = openDb(join(c.root, '.board', 'board.db'))
  try {
    const titles = listCards(db).map((card) => card.title)
    assert.ok(titles.includes('локальная B'))
    assert.equal(titles.includes('новая A'), false)
  } finally {
    db.close()
  }
})

test('ручной sync push не перезаписывает более новый remote без конфликта', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-manual-reject-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = bareRepo(base)
  const a = makeRepo()
  const b = makeRepo()
  t.after(() => a.close())
  t.after(() => b.close())
  initProject(a.root)
  configureSync(a, remote)
  addCard(a, 'первая')
  autoSyncAfter(a.root, join(a.root, '.board', 'board.db'), remote, { mutated: true })

  initProject(b.root)
  configureSync(b, remote)
  const bDbPath = join(b.root, '.board', 'board.db')
  autoSyncBefore(b.root, bDbPath, remote)
  addCard(b, 'локальная B')

  addCard(a, 'новая A')
  autoSyncAfter(a.root, join(a.root, '.board', 'board.db'), remote, { mutated: true })

  assert.throws(
    () => syncPush(b.root, bDbPath, remote),
    /remote ушёл вперёд|не перезаписывает/,
  )
  const c = makeRepo()
  t.after(() => c.close())
  initProject(c.root)
  configureSync(c, remote)
  autoSyncBefore(c.root, join(c.root, '.board', 'board.db'), remote)
  const db = openDb(join(c.root, '.board', 'board.db'))
  try {
    const titles = listCards(db).map((card) => card.title)
    assert.ok(titles.includes('новая A'))
    assert.equal(titles.includes('локальная B'), false)
  } finally {
    db.close()
  }
})

test('pull откладывается, пока база открыта другой командой', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-inuse-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = bareRepo(base)
  const a = makeRepo()
  const b = makeRepo()
  t.after(() => a.close())
  t.after(() => b.close())
  initProject(a.root)
  configureSync(a, remote)
  addCard(a, 'с ПК A')
  autoSyncAfter(a.root, join(a.root, '.board', 'board.db'), remote, { mutated: true })

  initProject(b.root)
  configureSync(b, remote)
  const bDbPath = join(b.root, '.board', 'board.db')
  const release = acquireDbUse(b.root)
  try {
    const deferred = autoSyncBefore(b.root, bDbPath, remote)
    assert.equal(deferred.pulled ?? false, false)
    assert.match(deferred.warning ?? '', /используется|отложен/)
  } finally {
    release()
  }
  const pulled = autoSyncBefore(b.root, bDbPath, remote)
  assert.equal(pulled.pulled, true)
})

test('новая схема на пустом ПК тянет старую remote-базу, а не пушит пустую', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-empty-new-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = bareRepo(base)
  const seed = makeRepo()
  t.after(() => seed.close())
  initProject(seed.root)
  const seedDbPath = join(seed.root, '.board', 'board.db')
  addCard(seed, 'данные со старой схемы')
  const seedDb = new DatabaseSync(seedDbPath)
  seedDb.prepare("update meta set value = '21' where key = 'schemaVersion'").run()
  seedDb.close()
  syncPush(seed.root, seedDbPath, remote)

  const fresh = makeRepo()
  t.after(() => fresh.close())
  initProject(fresh.root)
  configureSync(fresh, remote)
  const freshDbPath = join(fresh.root, '.board', 'board.db')
  const result = autoSyncBefore(fresh.root, freshDbPath, remote)
  assert.equal(result.pulled, true, result.warning ?? '')
  assert.equal(result.pushed ?? false, false)
  const db = openDb(freshDbPath)
  try {
    assert.deepEqual(
      listCards(db).map((card) => card.title),
      ['данные со старой схемы'],
    )
  } finally {
    db.close()
  }
})

test('ручной sync pull старой remote-базы при локальной схеме новее работает с бэкапом', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-pull-older-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = bareRepo(base)
  const seed = makeRepo()
  t.after(() => seed.close())
  initProject(seed.root)
  const seedDbPath = join(seed.root, '.board', 'board.db')
  addCard(seed, 'со старой схемы')
  const seedDb = new DatabaseSync(seedDbPath)
  seedDb.prepare("update meta set value = '21' where key = 'schemaVersion'").run()
  seedDb.close()
  syncPush(seed.root, seedDbPath, remote)

  const local = makeRepo()
  t.after(() => local.close())
  initProject(local.root)
  configureSync(local, remote)
  const localDbPath = join(local.root, '.board', 'board.db')
  addCard(local, 'локальная')
  const result = syncPull(local.root, localDbPath, remote)
  assert.ok(result.backup && existsSync(result.backup))
  const db = openDb(localDbPath)
  try {
    assert.deepEqual(
      listCards(db).map((card) => card.title),
      ['со старой схемы'],
    )
  } finally {
    db.close()
  }
})

test('битая база remote: авто pull не перезаписывает локальную', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'board-sync-broken-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const remote = bareRepo(base)
  const seed = makeRepo()
  t.after(() => seed.close())
  initProject(seed.root)
  const seedDbPath = join(seed.root, '.board', 'board.db')
  const invalid = new DatabaseSync(seedDbPath)
  invalid.close()
  writeFileSync(seedDbPath, 'это не база sqlite')
  syncPush(seed.root, seedDbPath, remote)

  const repo = makeRepo()
  t.after(() => repo.close())
  initProject(repo.root)
  configureSync(repo, remote)
  addCard(repo, 'локальная')
  const dbPath = join(repo.root, '.board', 'board.db')
  const result = autoSyncBefore(repo.root, dbPath, remote)
  assert.match(result.warning ?? '', /не удалось прочитать|pull не выполнен/)
  assert.equal(result.pulled ?? false, false)
  const db = openDb(dbPath)
  try {
    assert.deepEqual(
      listCards(db).map((card) => card.title),
      ['локальная'],
    )
  } finally {
    db.close()
  }
  assert.throws(() => syncPull(repo.root, dbPath, remote), /прочитать|pull не выполнен/)
})
