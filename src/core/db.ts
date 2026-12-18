import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { UserError } from '../cli/errors.ts'
import { withFileLock } from './lock.ts'
import { migrate, schemaVersionOf, SCHEMA_VERSION } from './schema.ts'
import { backupBeforeMigration } from './backup.ts'

export { migrate } from './schema.ts'

const depth = new WeakMap<DatabaseSync, number>()

let dbUseCounter = 0

/** Корень доски по пути к базе: `<root>/.board/board.db`. */
function projectRootOfDbPath(path: string): string | null {
  const boardDir = dirname(path)
  if (basename(boardDir) !== '.board') return null
  return dirname(boardDir)
}

function syncLockTimeoutMs(): number {
  const raw = Number(process.env.BOARD_SYNC_TIMEOUT_MS ?? 5000)
  const timeout = Number.isFinite(raw) ? Math.max(50, Math.min(60_000, Math.round(raw))) : 5000
  return timeout + 5000
}

/**
 * Маркер открытой базы: sync pull не заменяет файл под работающей командой.
 * Регистрация идёт под тем же sync.lock, что и сам pull.
 */
function registerDbUse(path: string): (() => void) | null {
  const root = projectRootOfDbPath(path)
  if (!root || !existsSync(join(root, '.board'))) return null
  const dir = join(root, '.board', 'dbuse')
  mkdirSync(dir, { recursive: true })
  const marker = join(
    dir,
    `${process.pid}-${Date.now()}-${++dbUseCounter}-${Math.random().toString(16).slice(2)}`,
  )
  try {
    withFileLock(
      join(root, '.board', 'sync.lock'),
      () => writeFileSync(marker, String(process.pid), 'utf8'),
      syncLockTimeoutMs(),
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new UserError(2, `база занята синхронизацией: ${message}`)
  }
  let released = false
  return () => {
    if (released) return
    released = true
    try {
      rmSync(marker, { force: true })
    } catch {
      // маркер уже убран — не ошибка
    }
  }
}

/** busy_timeout можно сократить в тестах: BOARD_BUSY_TIMEOUT_MS. */
function busyTimeoutMs(): number {
  return Number(process.env.BOARD_BUSY_TIMEOUT_MS ?? 5000)
}

function isBusy(error: unknown): boolean {
  const err = error as { code?: string; message?: string } | null
  return /SQLITE_BUSY|database is locked/i.test(`${err?.code ?? ''} ${err?.message ?? ''}`)
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** SQLITE_BUSY — не приговор: короткий backoff и повтор. */
export function retryOnBusy<T>(fn: () => T, attempts = 6): T {
  let delay = 20
  for (let attempt = 1; ; attempt++) {
    try {
      return fn()
    } catch (error) {
      if (!isBusy(error) || attempt >= attempts) throw error
      sleep(delay)
      delay = Math.min(delay * 2, 400)
    }
  }
}

function openConnection(path: string): DatabaseSync {
  return retryOnBusy(() => {
    const db = new DatabaseSync(path)
    try {
      // busy_timeout — до journal_mode: иначе переключение WAL падает сырым busy
      // при параллельных стартах агентов.
      db.exec(`pragma busy_timeout = ${busyTimeoutMs()}`)
      db.exec('pragma journal_mode = wal')
      db.exec('pragma foreign_keys = on')
      return db
    } catch (error) {
      db.close()
      throw error
    }
  })
}

export interface OpenDbOptions {
  /** Не мигрировать устаревшую схему: открыть как есть (нужно doctor). */
  allowOutdated?: boolean
  /** Не бросать на более новой схеме: открыть как есть (нужно doctor). */
  allowNewer?: boolean
}

export function openDb(path: string, options: OpenDbOptions = {}): DatabaseSync {
  let db: DatabaseSync
  try {
    db = openConnection(path)
  } catch (error) {
    if (isBusy(error)) {
      throw new UserError(
        2,
        `база ${path} занята другим процессом: подождите немного и повторите команду`,
      )
    }
    throw error
  }

  const version = schemaVersionOf(db)
  if (version > SCHEMA_VERSION && !options.allowNewer) {
    db.close()
    throw new UserError(
      3,
      `схема ${version} новее, чем понимает инструмент (${SCHEMA_VERSION}): обновите инструмент`,
    )
  }
  if (version < SCHEMA_VERSION && !options.allowOutdated) {
    // Перед изменением схемы — копия: миграция необратима.
    if (version > 0) backupBeforeMigration(db, path)
    migrate(db)
  }

  const release = registerDbUse(path)
  if (release) {
    const originalClose = db.close.bind(db)
    ;(db as unknown as { close: () => void }).close = () => {
      originalClose()
      release()
    }
  }

  return db
}

/**
 * Вложенные вызовы не открывают вторую транзакцию: внешний вызов остаётся
 * владельцем commit/rollback. Пишем сразу `begin immediate`, чтобы два
 * процесса не выдали один ID.
 */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  const active = depth.get(db) ?? 0
  if (active > 0) return fn()

  let started = false
  depth.set(db, 1)
  try {
    db.exec('begin immediate')
    started = true
    const result = fn()
    db.exec('commit')
    return result
  } catch (error) {
    // begin immediate мог упасть на занятой базе: откатывать нечего, но depth
    // обязан вернуться в 0, иначе следующий tx решит, что транзакция уже открыта.
    if (started) db.exec('rollback')
    throw error
  } finally {
    depth.set(db, 0)
  }
}
