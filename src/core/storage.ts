import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { UserError } from '../cli/errors.ts'
import { nowIso } from './clock.ts'
import { withFileLock } from './lock.ts'
import { readSettings } from './settings.ts'

/** Storage-часть сессии доски: пути .board, состояние sync, снимки и маркеры. */

export const SYNC_DIR = join('.board', 'sync')
export const SYNC_STATE_FILE = 'sync.state'
const SYNC_DB = 'board.db'

export interface SyncState {
  hash: string | null
  remoteCommit: string | null
  schemaVersion: number | null
  pending: boolean
  conflict?: boolean
  lastError?: string | null
  updatedAt?: string
}

export interface SyncStatus {
  configured: boolean
  remote: string | null
  pending: boolean
  conflict: boolean
  state: SyncState | null
  summary: string
}

export function boardDbPath(root: string): string {
  return join(root, '.board', 'board.db')
}

export function boardDir(root: string): string {
  return join(root, '.board')
}

export function ensureBoardDir(root: string): void {
  mkdirSync(boardDir(root), { recursive: true })
}

export function syncRepoDir(root: string): string {
  return join(root, SYNC_DIR)
}

export function syncStatePath(root: string): string {
  return join(boardDir(root), SYNC_STATE_FILE)
}

/** Таймаут сетевого git для автосинхронизации; можно укоротить в тестах. */
export function syncTimeoutMs(): number {
  const raw = Number(process.env.BOARD_SYNC_TIMEOUT_MS ?? 5000)
  if (!Number.isFinite(raw)) return 5000
  return Math.max(50, Math.min(60_000, Math.round(raw)))
}

/** Ожидание sync.lock длиннее сетевого таймаута, чтобы не падать на медленном fetch. */
export function syncLockTimeoutMs(): number {
  return syncTimeoutMs() + 5000
}

export function lockPath(root: string): string {
  return join(boardDir(root), 'sync.lock')
}

export function withSyncLock<T>(root: string, fn: () => T): T {
  ensureBoardDir(root)
  return withFileLock(lockPath(root), fn, syncLockTimeoutMs())
}

/** Активная команда держит маркер `.board/dbuse` — базу нельзя заменять pull'ом. */
export function hasActiveDbUse(root: string): boolean {
  const dir = join(boardDir(root), 'dbuse')
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return false
  }
  for (const name of names) {
    const file = join(dir, name)
    const pid = Number(name.split('-')[0])
    if (!Number.isInteger(pid) || pid <= 0) {
      rmSync(file, { force: true })
      continue
    }
    if (pid === process.pid) return true
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      if ((error as { code?: string }).code === 'ESRCH') {
        rmSync(file, { force: true })
        continue
      }
      return true
    }
  }
  return false
}

let dbUseCounter = 0

/** Маркер открытой базы: регистрация под sync.lock, снятие — явным release. */
export function acquireDbUse(root: string): () => void {
  if (!existsSync(boardDir(root))) return () => {}
  const dir = join(boardDir(root), 'dbuse')
  mkdirSync(dir, { recursive: true })
  const marker = join(
    dir,
    `${process.pid}-${Date.now()}-${++dbUseCounter}-${Math.random().toString(16).slice(2)}`,
  )
  try {
    withSyncLock(root, () => writeFileSync(marker, String(process.pid), 'utf8'))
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

export function readSyncState(root: string): SyncState | null {
  try {
    const raw = JSON.parse(readFileSync(syncStatePath(root), 'utf8')) as Record<string, unknown>
    if (typeof raw !== 'object' || raw === null) return null
    return {
      hash: typeof raw.hash === 'string' && raw.hash !== '' ? raw.hash : null,
      remoteCommit:
        typeof raw.remoteCommit === 'string' && raw.remoteCommit !== '' ? raw.remoteCommit : null,
      schemaVersion: typeof raw.schemaVersion === 'number' ? raw.schemaVersion : null,
      pending: raw.pending === true,
      ...(raw.conflict === true ? { conflict: true } : {}),
      ...(typeof raw.lastError === 'string' ? { lastError: raw.lastError } : {}),
      ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
    }
  } catch {
    return null
  }
}

export function writeSyncState(root: string, state: SyncState): void {
  const file = syncStatePath(root)
  mkdirSync(dirname(file), { recursive: true })
  const content = `${JSON.stringify({ ...state, updatedAt: nowIso() }, null, 2)}\n`
  const temp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temp, content, 'utf8')
    renameSync(temp, file)
  } catch {
    writeFileSync(file, content, 'utf8')
  }
}

export function databaseHash(dbPath: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(dbPath)).digest('hex')
  } catch {
    return null
  }
}

export function walHasData(dbPath: string): boolean {
  try {
    return statSync(`${dbPath}-wal`).size > 0
  } catch {
    return false
  }
}

export function tempFilePath(prefix: string): string {
  return join(
    tmpdir(),
    `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.db`,
  )
}

export function schemaVersionAt(dbPath: string): number | null {
  if (!existsSync(dbPath)) return null
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath)
    const hasMeta = db
      .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'meta'")
      .get()
    if (!hasMeta) return 0
    const row = db.prepare("select value from meta where key = 'schemaVersion'").get() as
      | { value: string }
      | undefined
    return row ? Number(row.value) : 0
  } catch {
    return null
  } finally {
    db?.close()
  }
}

export function checkpointDb(dbPath: string): void {
  if (!existsSync(dbPath)) return
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath)
    db.exec('pragma wal_checkpoint(truncate)')
  } catch {
    // база занята или старый файл — копия всё равно уйдёт как есть
  } finally {
    db?.close()
  }
}

/** Чистая локальная база без sync.state: только что созданная пустая доска. */
export function isFreshEmptyDb(dbPath: string): boolean {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath)
    const count = (table: string): number => {
      try {
        const row = db!.prepare(`select count(*) as n from ${table}`).get() as
          | { n: number }
          | undefined
        return row?.n ?? 0
      } catch {
        return 0
      }
    }
    return count('cards') === 0 && count('runs') === 0 && count('counters') === 0
  } catch {
    return false
  } finally {
    db?.close()
  }
}

/** Консистентный снимок базы для отправки: vacuum into, а не копия живого файла. */
export function writeSnapshot(dbPath: string, target: string): void {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath)
    db.exec('pragma busy_timeout = 5000')
    try {
      db.exec('pragma wal_checkpoint(truncate)')
    } catch {
      // занятая база — vacuum всё равно даст согласованный снимок
    }
    rmSync(target, { force: true })
    db.exec(`vacuum into '${target.replace(/'/g, "''")}'`)
  } catch {
    checkpointDb(dbPath)
    rmSync(target, { force: true })
    copyFileSync(dbPath, target)
  } finally {
    db?.close()
  }
}

export function syncStatus(root: string): SyncStatus {
  const remote = readSettings(root).sync.remote
  const state = readSyncState(root)
  if (!remote) {
    return {
      configured: false,
      remote: null,
      pending: Boolean(state?.pending),
      conflict: Boolean(state?.conflict),
      state,
      summary: 'не настроена',
    }
  }
  const dbPath = boardDbPath(root)
  const currentHash = databaseHash(dbPath)
  const dirty = Boolean(
    state &&
      (state.hash === null
        ? !isFreshEmptyDb(dbPath)
        : currentHash !== null && state.hash !== currentHash),
  )
  const pending = Boolean(state?.pending || state?.conflict || dirty)
  let summary: string
  if (state?.conflict) {
    summary = 'конфликт с remote: локальные изменения не перезаписаны, нужно ручное решение'
  } else if (dirty && !state?.pending) {
    summary = 'есть неотправленные изменения (pending)'
  } else if (state?.pending) {
    summary = 'ожидает отправки (pending)'
  } else if (state) {
    summary = 'синхронизировано'
  } else {
    summary = 'ещё не синхронизировано'
  }
  if (state?.lastError && !state.conflict) summary += ` · последняя ошибка: ${state.lastError}`
  return {
    configured: true,
    remote,
    pending,
    conflict: Boolean(state?.conflict),
    state,
    summary,
  }
}
