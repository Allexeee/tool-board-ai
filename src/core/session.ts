import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../cli/errors.ts'
import type { ParsedArgs } from '../cli/args.ts'
import { backlogRevision, refreshBacklogIfAuto } from './backlog.ts'
import { openDb, type OpenDbOptions } from './db.ts'
import { findProject, type Project } from './project.ts'
import { readSettings, type BoardSettings } from './settings.ts'
import { autoSyncAfter, autoSyncBefore, syncPull, syncPush } from './sync.ts'
import { acquireDbUse } from './storage.ts'

export interface SessionBase {
  project: Project
  root: string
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
): SessionBase {
  return {
    project,
    root: project.root,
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
  const syncEnabled = autoSyncEnabled(args)
  if (syncEnabled) pullBefore(project, settings)

  const release = acquireDbUse(project.root)
  let db: DatabaseSync
  let revisionBefore: number
  try {
    db = openDb(project.dbPath, options.dbOptions)
    revisionBefore = backlogRevision(db)
  } catch (error) {
    release()
    throw error
  }

  let mutated = false
  const ctx: SessionContext = { ...baseContext(project, settings, () => (mutated = true)), db }

  let code = 0
  let failure: unknown = null
  let changed = false
  try {
    code = await handler(ctx)
    changed = mutated || backlogRevision(db) !== revisionBefore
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
  return handler(baseContext(project, settings))
}

/** Ручной sync — явная операция сессии без открытия рабочей базы. */
export async function runSyncCommand(
  args: ParsedArgs,
  handler: (ctx: SessionBase) => number | Promise<number>,
): Promise<number> {
  const project = requireProject()
  const settings = readSettings(project.root)
  let code = 0
  let failure: unknown = null
  try {
    code = await handler(baseContext(project, settings))
  } catch (error) {
    failure = error
  }
  if (failure === null) refreshBacklog(project)
  if (failure !== null) throw failure
  return code
}

