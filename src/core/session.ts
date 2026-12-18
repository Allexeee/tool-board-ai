import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../cli/errors.ts'
import type { ParsedArgs } from '../cli/args.ts'
import { backlogRevision, refreshBacklogIfAuto } from './backlog.ts'
import { openDb, type OpenDbOptions } from './db.ts'
import { findProject, findWorkspace, type Project } from './project.ts'
import { readSettings, type BoardSettings } from './settings.ts'
import { autoSyncAfter, autoSyncBefore, syncPull, syncPush } from './sync.ts'
import { acquireDbUse, boardDbPath } from './storage.ts'

export interface SessionBase {
  project: Project
  root: string
  /** Рабочее дерево актора, если команда запущена из него; иначе null. */
  workspace: string | null
  settings: BoardSettings
  warn(message: string): void
  markMutated(): void
  syncPush(): { path: string; changed: boolean }
  syncPull(): { backup: string | null }
}

export interface SessionContext extends SessionBase {
  db: DatabaseSync
}

const AUTO_SYNC_SKIP = new Set(['init', 'upgrade', 'setup', 'sync', 'help', 'version'])

function autoSyncEnabled(args: ParsedArgs): boolean {
  if (!args.command || AUTO_SYNC_SKIP.has(args.command)) return false
  if (process.env.BOARD_REVIEW_SHELL === '1') return false
  if (args.command === 'review' && args.sub === 'shell') return false
  return true
}

function warning(message: string | undefined): void {
  if (message) process.stderr.write(`${message}\n`)
}

function pullBefore(project: Project, settings: BoardSettings): void {
  const result = autoSyncBefore(project.root, project.dbPath, settings.sync.remote)
  warning(result.warning)
}

function pushAfter(project: Project, settings: BoardSettings, mutated: boolean): void {
  const result = autoSyncAfter(project.root, project.dbPath, settings.sync.remote, { mutated })
  warning(result.warning)
}

function requireProject(): Project {
  const project = findProject(process.cwd())
  if (!project) throw new UserError(3, 'проект не найден: выполните board init')
  return project
}

function baseContext(
  project: Project,
  settings: BoardSettings,
  markMutated: () => void = () => {},
  workspace: string | null = null,
): SessionBase {
  return {
    project,
    root: project.root,
    workspace,
    settings,
    warn: warning,
    markMutated,
    syncPush: () => syncPush(project.root, project.dbPath, settings.sync.remote),
    syncPull: () => syncPull(project.root, project.dbPath, settings.sync.remote),
  }
}

function refreshBacklog(project: Project): void {
  try {
    // Старый CLI не должен переписывать бэклог по базе новее своей схемы.
    const db = openDb(project.dbPath, { allowOutdated: true })
    try {
      refreshBacklogIfAuto(db, project.root)
    } finally {
      db.close()
    }
  } catch (error) {
    process.stderr.write(`бэклог не обновлён: ${(error as Error).message}\n`)
  }
}

/** Модуль сессии доски: один lifecycle для мигрированных CLI-команд. */
export async function runSession(
  args: ParsedArgs,
  handler: (ctx: SessionContext) => number | Promise<number>,
  options: { dbOptions?: OpenDbOptions } = {},
): Promise<number> {
  const project = requireProject()
  const settings = readSettings(project.root)
  const workspace = findWorkspace(project.root, process.cwd())
  const syncEnabled = autoSyncEnabled(args)
  if (syncEnabled) pullBefore(project, settings)

  const release = acquireDbUse(project.root)
  let db: DatabaseSync
  let revisionBefore: number | null
  const revisionOf = (database: DatabaseSync): number | null => {
    try {
      return backlogRevision(database)
    } catch {
      return null
    }
  }
  try {
    db = openDb(project.dbPath, options.dbOptions)
    revisionBefore = revisionOf(db)
  } catch (error) {
    release()
    throw error
  }

  let mutated = false
  const ctx: SessionContext = {
    ...baseContext(project, settings, () => (mutated = true), workspace),
    db,
  }

  let code = 0
  let failure: unknown = null
  let changed = false
  try {
    code = await handler(ctx)
    const revisionAfter = revisionOf(db)
    changed =
      mutated ||
      (revisionBefore !== null && revisionAfter !== null && revisionAfter !== revisionBefore)
    if (changed) {
      try {
        refreshBacklogIfAuto(db, project.root)
      } catch (error) {
        process.stderr.write(`бэклог не обновлён: ${(error as Error).message}\n`)
      }
    }
  } catch (error) {
    failure = error
  } finally {
    db.close()
    release()
  }

  if (syncEnabled) pushAfter(project, settings, changed)
  if (failure !== null) throw failure
  return code
}

/** Команда только с проектом и настройками, без рабочей базы и автосинка. */
export async function runWorkspaceCommand(
  args: ParsedArgs,
  handler: (ctx: SessionBase) => number | Promise<number>,
): Promise<number> {
  const project = requireProject()
  const settings = readSettings(project.root)
  const workspace = findWorkspace(project.root, process.cwd())
  const release = acquireDbUse(project.root)
  try {
    return await handler(baseContext(project, settings, () => {}, workspace))
  } finally {
    release()
  }
}

export interface InitContext {
  root: string
  warn(message: string): void
  withDatabase<T>(fn: (db: DatabaseSync) => T): T
}

/** Bootstrap-команда init: до создания проекта, без автосинка; база открывается только по запросу. */
export async function runInitCommand(
  args: ParsedArgs,
  handler: (ctx: InitContext) => number | Promise<number>,
): Promise<number> {
  const root = resolve(args.positionals[0] ?? process.cwd())
  const release = acquireDbUse(root)
  const withDatabase = <T>(fn: (db: DatabaseSync) => T): T => {
    const dbRelease = acquireDbUse(root)
    let db: DatabaseSync
    try {
      db = openDb(boardDbPath(root), { allowOutdated: true, allowNewer: true })
    } catch (error) {
      dbRelease()
      throw error
    }
    try {
      return fn(db)
    } finally {
      db.close()
      dbRelease()
    }
  }
  try {
    return await handler({ root, warn: warning, withDatabase })
  } finally {
    release()
  }
}

/** Ручной sync — явная операция сессии без открытия рабочей базы. */
export async function runSyncCommand(
  args: ParsedArgs,
  handler: (ctx: SessionBase) => number | Promise<number>,
): Promise<number> {
  const project = requireProject()
  const settings = readSettings(project.root)
  const workspace = findWorkspace(project.root, process.cwd())
  let code = 0
  let failure: unknown = null
  try {
    code = await handler(baseContext(project, settings, () => {}, workspace))
  } catch (error) {
    failure = error
  }
  if (failure === null) refreshBacklog(project)
  if (failure !== null) throw failure
  return code
}

