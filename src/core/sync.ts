import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { UserError } from '../cli/errors.ts'
import { nowIso } from './clock.ts'
import { SCHEMA_VERSION } from './schema.ts'
import { readSettings } from './settings.ts'

/** Рабочий клон приватного репозитория данных внутри проекта. */
export const SYNC_DIR = join('.board', 'sync')
export const SYNC_STATE_FILE = 'sync.state'
const SYNC_DB = 'board.db'

export interface SyncState {
  /** sha256 файла базы на момент последнего успешного push/pull. */
  hash: string | null
  /** Коммит remote, с которым совпадает локальная база. */
  remoteCommit: string | null
  schemaVersion: number | null
  /** Есть неотправленные локальные изменения (ошибка сети или конфликт). */
  pending: boolean
  /** Локальные изменения и remote изменился: ждём ручного решения владельца. */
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

export interface SyncEvent {
  pulled?: boolean
  pushed?: boolean
  conflict?: boolean
  offline?: boolean
  backup?: string | null
  warning?: string
}

export function syncStatePath(root: string): string {
  return join(root, '.board', SYNC_STATE_FILE)
}

function syncPath(root: string): string {
  return join(root, SYNC_DIR)
}

/** Таймаут сетевого git для автосинхронизации; можно укоротить в тестах. */
function syncTimeoutMs(): number {
  const raw = Number(process.env.BOARD_SYNC_TIMEOUT_MS ?? 5000)
  if (!Number.isFinite(raw)) return 5000
  return Math.max(50, Math.min(60_000, Math.round(raw)))
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message.trim() || error.name
  return String(error)
}

function gitRun(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, AL_ALLOW: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: syncTimeoutMs(),
    }).trim()
  } catch (error) {
    const err = error as { stderr?: unknown; message?: string }
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : ''
    throw new Error(stderr || err.message || 'git failed')
  }
}

function gitBuffer(cwd: string, args: string[]): Buffer {
  try {
    return execFileSync('git', args, {
      cwd,
      env: { ...process.env, AL_ALLOW: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: syncTimeoutMs(),
      maxBuffer: 64 * 1024 * 1024,
    })
  } catch (error) {
    const err = error as { stderr?: unknown; message?: string }
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : ''
    throw new Error(stderr || err.message || 'git failed')
  }
}

function revParse(dir: string, ref: string): string | null {
  try {
    const value = gitRun(dir, ['rev-parse', '--verify', ref])
    return value === '' ? null : value
  } catch {
    return null
  }
}

function requireRemote(remote: string | null): string {
  if (!remote) {
    throw new UserError(3, 'sync не настроен: board setup --sync <git-url приватного репозитория>')
  }
  return remote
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
  let summary: string
  if (state?.conflict) {
    summary = 'конфликт с remote: локальные изменения не перезаписаны, нужно ручное решение'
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
    pending: Boolean(state?.pending),
    conflict: Boolean(state?.conflict),
    state,
    summary,
  }
}

function databaseHash(dbPath: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(dbPath)).digest('hex')
  } catch {
    return null
  }
}

function schemaVersionAt(dbPath: string): number | null {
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

function checkpointDb(dbPath: string): void {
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
function isFreshEmptyDb(dbPath: string): boolean {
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

function remoteSchemaVersion(dir: string, commit: string): number | null {
  const temp = join(dir, `.remote-schema-${process.pid}-${Date.now()}.db`)
  try {
    const data = gitBuffer(dir, ['show', `${commit}:${SYNC_DB}`])
    writeFileSync(temp, data)
    return schemaVersionAt(temp)
  } catch {
    return null
  } finally {
    rmSync(temp, { force: true })
  }
}

/** Клонирует приватный репозиторий данных или обновляет его origin. */
function ensureRepo(root: string, remote: string): string {
  const dir = syncPath(root)
  mkdirSync(join(root, '.board'), { recursive: true })
  if (!existsSync(join(dir, '.git'))) {
    gitRun(root, ['-c', 'protocol.file.allow=always', 'clone', remote, dir])
  } else {
    gitRun(dir, ['remote', 'set-url', 'origin', remote])
  }
  return dir
}

function backupPrePull(dbPath: string): string | null {
  if (!existsSync(dbPath)) return null
  const backup = `${dbPath}.pre-pull-${Date.now()}`
  copyFileSync(dbPath, backup)
  return backup
}

function copyRemoteToLocal(dir: string, dbPath: string, commit: string): void {
  gitRun(dir, ['reset', '--hard', commit])
  const source = join(dir, SYNC_DB)
  for (const suffix of ['-wal', '-shm']) rmSync(dbPath + suffix, { force: true })
  const temp = `${dbPath}.sync-${process.pid}`
  copyFileSync(source, temp)
  renameSync(temp, dbPath)
}

function markSyncError(root: string, dbPath: string, error: unknown): void {
  const previous = readSyncState(root)
  writeSyncState(root, {
    hash: previous?.hash ?? null,
    remoteCommit: previous?.remoteCommit ?? null,
    schemaVersion: previous?.schemaVersion ?? schemaVersionAt(dbPath),
    pending: previous?.pending ?? false,
    ...(previous?.conflict ? { conflict: true } : {}),
    lastError: errorText(error),
  })
}

function pushSnapshot(
  root: string,
  dbPath: string,
  remote: string | null,
): { path: string; changed: boolean; commit: string } {
  const url = requireRemote(remote)
  try {
    checkpointDb(dbPath)
    const dir = ensureRepo(root, url)
    copyFileSync(dbPath, join(dir, SYNC_DB))
    gitRun(dir, ['add', SYNC_DB])
    const changed = gitRun(dir, ['status', '--porcelain']) !== ''
    if (changed) {
      gitRun(dir, [
        '-c',
        'user.name=board',
        '-c',
        'user.email=board@local',
        'commit',
        '-m',
        'board snapshot',
      ])
    }
    gitRun(dir, ['push', 'origin', 'HEAD'])
    const commit = revParse(dir, 'HEAD') ?? ''
    writeSyncState(root, {
      hash: databaseHash(dbPath),
      remoteCommit: commit || null,
      schemaVersion: schemaVersionAt(dbPath),
      pending: false,
      conflict: false,
      lastError: null,
    })
    return { path: join(dir, SYNC_DB), changed, commit }
  } catch (error) {
    const previous = readSyncState(root)
    writeSyncState(root, {
      hash: previous?.hash ?? null,
      remoteCommit: previous?.remoteCommit ?? null,
      schemaVersion: schemaVersionAt(dbPath),
      pending: true,
      ...(previous?.conflict ? { conflict: true } : {}),
      lastError: errorText(error),
    })
    if (error instanceof UserError) throw error
    throw new UserError(2, `sync push не удался (pending): ${errorText(error)}`)
  }
}

/** Ручной push: коммит и отправка базы в приватный git с обновлением sync.state. */
export function syncPush(
  root: string,
  dbPath: string,
  remote: string | null,
): { path: string; changed: boolean } {
  const result = pushSnapshot(root, dbPath, remote)
  return { path: result.path, changed: result.changed }
}

/** Ручной pull: обновление базы из приватного git; перед заменой — .pre-pull копия. */
export function syncPull(root: string, dbPath: string, remote: string | null): { backup: string | null } {
  const url = requireRemote(remote)
  const dir = ensureRepo(root, url)
  try {
    gitRun(dir, ['fetch', 'origin'])
  } catch (error) {
    markSyncError(root, dbPath, error)
    throw new UserError(2, `sync pull не удался: ${errorText(error)}`)
  }
  const commit = revParse(dir, 'FETCH_HEAD')
  if (!commit) return { backup: null }

  const remoteSchema = remoteSchemaVersion(dir, commit)
  if (remoteSchema !== null && remoteSchema > SCHEMA_VERSION) {
    throw new UserError(
      2,
      `схема базы remote (${remoteSchema}) новее инструмента (${SCHEMA_VERSION}): обновите инструмент`,
    )
  }
  const localSchema = schemaVersionAt(dbPath)
  if (remoteSchema !== null && localSchema !== null && localSchema > remoteSchema) {
    throw new UserError(
      2,
      `схема базы локально (${localSchema}) новее remote (${remoteSchema}): выполните sync push`,
    )
  }

  const backup = backupPrePull(dbPath)
  copyRemoteToLocal(dir, dbPath, commit)
  writeSyncState(root, {
    hash: databaseHash(dbPath),
    remoteCommit: commit,
    schemaVersion: schemaVersionAt(dbPath) ?? remoteSchema,
    pending: false,
    conflict: false,
    lastError: null,
  })
  return { backup }
}

/**
 * Автоподтягивание перед командой: pull только если локальная база чиста по
 * sync.state и remote ушёл вперёд; при локальных изменениях и изменённом remote
 * — .pre-pull бэкап, предупреждение, без перезаписи и авто-merge.
 */
export function autoSyncBefore(
  root: string,
  dbPath: string,
  remote: string | null,
): SyncEvent {
  if (!remote || !existsSync(dbPath)) return {}
  const state = readSyncState(root)
  if (state?.conflict) {
    return {
      conflict: true,
      warning: `конфликт синхронизации не решён: решите вручную (sync push или sync pull) · ${state.lastError ?? ''}`.trim(),
    }
  }

  try {
    const url = requireRemote(remote)
    const dir = ensureRepo(root, url)
    let commit: string | null
    try {
      gitRun(dir, ['fetch', 'origin'])
      commit = revParse(dir, 'FETCH_HEAD')
    } catch (error) {
      markSyncError(root, dbPath, error)
      return {
        offline: true,
        warning: `синхронизация: remote недоступен (${errorText(error)}); продолжаю локально`,
      }
    }
    if (!commit) return {}

    const remoteSchema = remoteSchemaVersion(dir, commit)
    const localSchema = schemaVersionAt(dbPath)
    if (remoteSchema !== null && remoteSchema > SCHEMA_VERSION) {
      markSyncError(
        root,
        dbPath,
        `схема remote ${remoteSchema} новее инструмента ${SCHEMA_VERSION}: обновите инструмент`,
      )
      return {
        warning: `синхронизация: схема remote (${remoteSchema}) новее инструмента (${SCHEMA_VERSION}); pull не выполнен — обновите инструмент`,
      }
    }
    if (remoteSchema !== null && localSchema !== null && localSchema > remoteSchema) {
      // Локальная схема новее remote — не тянем старое, отправляем своё.
      try {
        pushSnapshot(root, dbPath, url)
        return { pushed: true }
      } catch (error) {
        return {
          warning: `синхронизация: не удалось отправить локальную базу (pending): ${errorText(error)}`,
        }
      }
    }

    const localHash = databaseHash(dbPath)
    const clean = state && state.hash !== null ? state.hash === localHash : isFreshEmptyDb(dbPath)
    const remoteChanged = commit !== (state?.remoteCommit ?? null)

    if (remoteChanged && clean) {
      const backup = backupPrePull(dbPath)
      copyRemoteToLocal(dir, dbPath, commit)
      writeSyncState(root, {
        hash: databaseHash(dbPath),
        remoteCommit: commit,
        schemaVersion: schemaVersionAt(dbPath) ?? remoteSchema,
        pending: false,
        conflict: false,
        lastError: null,
      })
      return { pulled: true, backup }
    }

    if (remoteChanged && !clean) {
      const backup = backupPrePull(dbPath)
      const warning =
        `конфликт синхронизации: локальные изменения и remote изменился; ` +
        `не перезаписываю, копия ${backup}; решите вручную (sync push или sync pull)`
      writeSyncState(root, {
        hash: state?.hash ?? null,
        remoteCommit: state?.remoteCommit ?? null,
        schemaVersion: localSchema,
        pending: true,
        conflict: true,
        lastError: warning,
      })
      return { conflict: true, backup, warning }
    }

    return {}
  } catch (error) {
    markSyncError(root, dbPath, error)
    return {
      warning: `синхронизация: не удалось проверить remote (${errorText(error)}); продолжаю локально`,
    }
  }
}

/**
 * Best-effort push после меняющей команды (или повтор pending): ошибка сети
 * не ломает команду, состояние pending сохраняется до следующей попытки.
 */
export function autoSyncAfter(
  root: string,
  dbPath: string,
  remote: string | null,
  options: { mutated: boolean },
): SyncEvent {
  if (!remote || !existsSync(dbPath)) return {}
  const state = readSyncState(root)
  if (state?.conflict) return {}
  if (!options.mutated && !state?.pending) return {}
  try {
    pushSnapshot(root, dbPath, remote)
    return { pushed: true }
  } catch (error) {
    return {
      warning: `синхронизация: не удалось отправить (pending): ${errorText(error)}; изменения сохранены локально, повтор при следующей команде`,
    }
  }
}
