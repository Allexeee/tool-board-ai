import { execFileSync } from 'node:child_process'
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

/** Ожидание sync.lock длиннее сетевого таймаута, чтобы не падать на медленном fetch. */
function syncLockTimeoutMs(): number {
  return syncTimeoutMs() + 5000
}

class SyncRejected extends UserError {
  constructor(message: string) {
    super(2, message)
    this.name = 'SyncRejected'
  }
}

/** Активная команда держит маркер `.board/dbuse` — базу нельзя заменять pull'ом. */
function hasActiveDbUse(root: string): boolean {
  const dir = join(root, '.board', 'dbuse')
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
      // EPERM: процесс есть, но недоступен для сигнала — всё равно активен.
      return true
    }
  }
  return false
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
  const dbPath = join(root, '.board', 'board.db')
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

function databaseHash(dbPath: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(dbPath)).digest('hex')
  } catch {
    return null
  }
}

function walHasData(dbPath: string): boolean {
  try {
    return statSync(`${dbPath}-wal`).size > 0
  } catch {
    return false
  }
}

function tempFilePath(prefix: string): string {
  return join(
    tmpdir(),
    `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.db`,
  )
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
  // Временный файл — вне клона: иначе git status видит мусор и ломает changed.
  const temp = tempFilePath('board-remote-schema')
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
  writeSnapshot(dbPath, backup)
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

function clearSyncLastError(root: string, state: SyncState | null): void {
  if (!state?.lastError) return
  writeSyncState(root, { ...state, lastError: null })
}

function lockPath(root: string): string {
  return join(root, '.board', 'sync.lock')
}

function withSyncLock<T>(root: string, fn: () => T): T {
  mkdirSync(join(root, '.board'), { recursive: true })
  return withFileLock(lockPath(root), fn, syncLockTimeoutMs())
}

/** Консистентный снимок базы для отправки: vacuum into, а не копия живого файла. */
function writeSnapshot(dbPath: string, target: string): void {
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

function pushSnapshot(
  root: string,
  dbPath: string,
  remote: string | null,
  options: { manual?: boolean } = {},
): { path: string; changed: boolean; commit: string } {
  const url = requireRemote(remote)
  const snapshot = tempFilePath('board-sync-snapshot')
  const previousState = readSyncState(root)
  try {
    const dir = ensureRepo(root, url)
    if (options.manual) {
      // Ручной push идёт поверх актуального remote только если remote не менялся
      // с последнего sync.state или владелец явно разрешает конфликт (conflict=true).
      // Иначе чужой более новый снимок не перезаписывается молча.
      try {
        gitRun(dir, ['fetch', 'origin'])
      } catch (error) {
        const refs = gitRun(dir, ['ls-remote', '--heads', 'origin'])
        if (refs !== '') throw error
      }
      const remoteHead = revParse(dir, 'FETCH_HEAD')
      if (remoteHead) {
        const remoteSchema = remoteSchemaVersion(dir, remoteHead)
        if (remoteSchema === null) {
          throw new SyncRejected('sync push: не удалось прочитать базу remote; push не выполнен')
        }
        if (remoteSchema > SCHEMA_VERSION) {
          throw new SyncRejected(
            `схема базы remote (${remoteSchema}) новее инструмента (${SCHEMA_VERSION}): обновите инструмент`,
          )
        }
        const localSchema = schemaVersionAt(dbPath)
        if (localSchema !== null && localSchema < remoteSchema) {
          throw new SyncRejected(
            `схема базы локально (${localSchema}) старее remote (${remoteSchema}): выполните sync pull`,
          )
        }
        const canOverwrite = previousState?.conflict === true
        const remoteUnchanged =
          previousState !== null && previousState.remoteCommit === remoteHead
        if (!canOverwrite && !remoteUnchanged) {
          throw new SyncRejected(
            'remote ушёл вперёд: ручной push не перезаписывает чужие изменения; сначала sync pull или решите конфликт',
          )
        }
        gitRun(dir, ['reset', '--hard', remoteHead])
      }
    }
    checkpointDb(dbPath)
    writeSnapshot(dbPath, snapshot)
    copyFileSync(snapshot, join(dir, SYNC_DB))
    gitRun(dir, ['add', SYNC_DB])
    const changed = gitRun(dir, ['status', '--porcelain', '--', SYNC_DB]) !== ''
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
    if (error instanceof SyncRejected) throw error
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
  } finally {
    rmSync(snapshot, { force: true })
  }
}

/** Ручной push: коммит и отправка базы в приватный git с обновлением sync.state. */
export function syncPush(
  root: string,
  dbPath: string,
  remote: string | null,
): { path: string; changed: boolean } {
  const result = withSyncLock(root, () => pushSnapshot(root, dbPath, remote, { manual: true }))
  return { path: result.path, changed: result.changed }
}

function syncPullLocked(
  root: string,
  dbPath: string,
  remote: string | null,
): { backup: string | null } {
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
  if (remoteSchema === null) {
    throw new UserError(2, 'sync pull: не удалось прочитать базу remote; pull не выполнен')
  }
  if (remoteSchema > SCHEMA_VERSION) {
    throw new UserError(
      2,
      `схема базы remote (${remoteSchema}) новее инструмента (${SCHEMA_VERSION}): обновите инструмент`,
    )
  }
  const localSchema = schemaVersionAt(dbPath)
  if (localSchema !== null && localSchema > remoteSchema) {
    throw new UserError(
      2,
      `схема базы локально (${localSchema}) новее remote (${remoteSchema}): выполните sync push`,
    )
  }

  if (hasActiveDbUse(root)) {
    throw new UserError(3, 'база используется другим процессом: pull не выполнен')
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

/** Ручной pull: обновление базы из приватного git; перед заменой — .pre-pull копия. */
export function syncPull(root: string, dbPath: string, remote: string | null): { backup: string | null } {
  return withSyncLock(root, () => syncPullLocked(root, dbPath, remote))
}

function autoSyncBeforeLocked(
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
    if (!commit) {
      clearSyncLastError(root, state)
      return {}
    }

    const remoteSchema = remoteSchemaVersion(dir, commit)
    const localSchema = schemaVersionAt(dbPath)
    if (remoteSchema === null) {
      const message = 'не удалось прочитать базу remote: pull не выполнен'
      markSyncError(root, dbPath, message)
      return { warning: `синхронизация: ${message}` }
    }
    if (remoteSchema > SCHEMA_VERSION) {
      markSyncError(
        root,
        dbPath,
        `схема remote ${remoteSchema} новее инструмента ${SCHEMA_VERSION}: обновите инструмент`,
      )
      return {
        warning: `синхронизация: схема remote (${remoteSchema}) новее инструмента (${SCHEMA_VERSION}); pull не выполнен — обновите инструмент`,
      }
    }
    if (localSchema !== null && localSchema > remoteSchema) {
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
      if (hasActiveDbUse(root)) {
        return {
          warning:
            'синхронизация: база используется другим процессом, pull отложен до следующей команды',
        }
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

    clearSyncLastError(root, state)
    return {}
  } catch (error) {
    markSyncError(root, dbPath, error)
    return {
      warning: `синхронизация: не удалось проверить remote (${errorText(error)}); продолжаю локально`,
    }
  }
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
  try {
    return withSyncLock(root, () => autoSyncBeforeLocked(root, dbPath, remote))
  } catch (error) {
    return { warning: `синхронизация: ${errorText(error)}` }
  }
}

function autoSyncAfterLocked(
  root: string,
  dbPath: string,
  remote: string | null,
  options: { mutated: boolean },
): SyncEvent {
  if (!remote || !existsSync(dbPath)) return {}
  const state = readSyncState(root)
  if (state?.conflict) return {}

  if (!options.mutated && !state?.pending && !walHasData(dbPath)) {
    const hash = databaseHash(dbPath)
    const clean = state && state.hash !== null ? state.hash === hash : isFreshEmptyDb(dbPath)
    if (clean) return {}
  } else if (!options.mutated && !state?.pending) {
    // Read-only команда могла записать в WAL (например, reclaimExpired):
    // чекпоинтим и сверяем фактический hash, чтобы не отправлять лишнее.
    checkpointDb(dbPath)
    const hash = databaseHash(dbPath)
    if (state && state.hash !== null && state.hash === hash) return {}
    if (!state && isFreshEmptyDb(dbPath)) return {}
  }

  if (hasActiveDbUse(root)) {
    return {
      warning: 'синхронизация: база используется другим процессом, отправка отложена до следующей команды',
    }
  }
  try {
    pushSnapshot(root, dbPath, remote)
    return { pushed: true }
  } catch (error) {
    return {
      warning: `синхронизация: не удалось отправить (pending): ${errorText(error)}; изменения сохранены локально, повтор при следующей команде`,
    }
  }
}

/**
 * Best-effort push после меняющей команды (или повтор pending): ошибка сети
 * не ломает команду, состояние pending сохраняется до следующей попытки.
 * Также отправляет фактические локальные изменения после read-only команд
 * (reclaimExpired, миграция) и после упавшей команды, успевшей записать базу.
 */
export function autoSyncAfter(
  root: string,
  dbPath: string,
  remote: string | null,
  options: { mutated: boolean },
): SyncEvent {
  if (!remote || !existsSync(dbPath)) return {}
  try {
    return withSyncLock(root, () => autoSyncAfterLocked(root, dbPath, remote, options))
  } catch (error) {
    return {
      warning: `синхронизация: не удалось отправить (pending): ${errorText(error)}; изменения сохранены локально, повтор при следующей команде`,
    }
  }
}
