import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { addExecutor, type NewExecutorInput } from '../../src/core/executors.ts'
import { createCard, getCard, type NewCardInput } from '../../src/core/cards.ts'
import { nowIso } from '../../src/core/clock.ts'
import { openDb } from '../../src/core/db.ts'
import { allocateId } from '../../src/core/ids.ts'
import { initProject } from '../../src/core/project.ts'
import { getRun } from '../../src/core/runs.ts'
import type {
  Card,
  CardPhase,
  CardStatus,
  Executor,
  Run,
  RunStatus,
} from '../../src/core/types.ts'

// CLI-тесты запускают исходный board в проектах без submodule: это отладочный
// путь диспетчера, не трогающий логику установки submodule.
process.env.BOARD_ALLOW_GLOBAL = '1'

export interface BoardFixture {
  root: string
  db: DatabaseSync
  close: () => void
}

/** Временная доска: initProject, открытая база и уборка каталога. */
export function makeBoard(): BoardFixture {
  const root = mkdtempSync(join(tmpdir(), 'board-'))
  initProject(root)
  const db = openDb(join(root, '.board', 'board.db'))
  let closed = false

  return {
    root,
    db,
    close() {
      if (closed) return
      closed = true
      db.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/** Исполнитель для теста: по умолчанию `developer` с навыком `dev`. */
export function seedExecutor(
  db: DatabaseSync,
  input: Partial<NewExecutorInput> = {},
): Executor {
  return addExecutor(db, {
    id: input.id ?? 'developer',
    kind: input.kind ?? 'agent',
    skills: input.skills ?? ['dev'],
    runSize: input.runSize,
  })
}

export interface SeedCardInput extends Partial<NewCardInput> {
  phase?: CardPhase
  status?: CardStatus
  importance?: number | null
  urgency?: number | null
  position?: number | null
  savedPosition?: number | null
  scope?: string[]
  waiveDeps?: boolean
  doneAt?: string | null
  inDev?: boolean
  inMain?: boolean
  revertedAt?: string | null
  needsMerge?: boolean
  holder?: string | null
  leaseUntil?: string | null
  createdAt?: string
  skipReason?: string | null
  skippedAt?: string | null
  waitAnswer?: boolean
  waitExternal?: boolean
  waitingNote?: string | null
}

/**
 * Карточка для теста: по умолчанию `UI`/`dev` от имени владельца.
 * Фазу, статус, оценки, позицию и waive_deps можно выставить напрямую:
 * createCard умеет только начальные состояния, а тестам нужны произвольные.
 */
export function seedCard(db: DatabaseSync, input: SeedCardInput = {}): Card {
  const card = createCard(db, {
    group: input.group ?? 'UI',
    title: input.title ?? 'Тестовая карточка',
    body: input.body,
    acceptance: input.acceptance,
    skill: input.skill ?? 'dev',
    author: input.author ?? 'owner',
    tags: input.tags,
  })

  const sets: string[] = []
  const params: Array<string | number | null> = []
  if (input.phase !== undefined) {
    sets.push('phase = ?')
    params.push(input.phase)
  }
  if (input.status !== undefined) {
    sets.push('status = ?')
    params.push(input.status)
  }
  if (input.importance !== undefined) {
    sets.push('importance = ?')
    params.push(input.importance)
  }
  if (input.urgency !== undefined) {
    sets.push('urgency = ?')
    params.push(input.urgency)
  }
  if (input.position !== undefined) {
    sets.push('position = ?')
    params.push(input.position)
  }
  if (input.savedPosition !== undefined) {
    sets.push('saved_position = ?')
    params.push(input.savedPosition)
  }
  if (input.scope !== undefined) {
    sets.push('scope = ?')
    params.push(JSON.stringify(input.scope))
  }
  if (input.waiveDeps !== undefined) {
    sets.push('waive_deps = ?')
    params.push(input.waiveDeps ? 1 : 0)
  }
  if (input.doneAt !== undefined) {
    sets.push('done_at = ?')
    params.push(input.doneAt)
  }
  if (input.inDev !== undefined) {
    sets.push('in_dev = ?')
    params.push(input.inDev ? 1 : 0)
  }
  if (input.inMain !== undefined) {
    sets.push('in_main = ?')
    params.push(input.inMain ? 1 : 0)
  }
  if (input.revertedAt !== undefined) {
    sets.push('reverted_at = ?')
    params.push(input.revertedAt)
  }
  if (input.needsMerge !== undefined) {
    sets.push('needs_merge = ?')
    params.push(input.needsMerge ? 1 : 0)
  }
  if (input.skipReason !== undefined) {
    sets.push('skip_reason = ?')
    params.push(input.skipReason)
  }
  if (input.skippedAt !== undefined) {
    sets.push('skipped_at = ?')
    params.push(input.skippedAt)
  }
  if (input.waitAnswer !== undefined) {
    sets.push('wait_answer = ?')
    params.push(input.waitAnswer ? 1 : 0)
  }
  if (input.waitExternal !== undefined) {
    sets.push('wait_external = ?')
    params.push(input.waitExternal ? 1 : 0)
  }
  if (input.waitingNote !== undefined) {
    sets.push('waiting_note = ?')
    params.push(input.waitingNote)
  }
  if (input.holder !== undefined) {
    sets.push('holder = ?')
    params.push(input.holder)
  }
  if (input.leaseUntil !== undefined) {
    sets.push('lease_until = ?')
    params.push(input.leaseUntil)
  }
  if (input.createdAt !== undefined) {
    sets.push('created_at = ?')
    params.push(input.createdAt)
  }
  if (sets.length === 0) return card

  params.push(card.id)
  db.prepare(`update cards set ${sets.join(', ')} where id = ?`).run(...params)
  return getCard(db, card.id)!
}

export interface SeedRunInput {
  id?: string
  executorId?: string
  status?: RunStatus
  createdAt?: string
  startedAt?: string | null
  endedAt?: string | null
  leaseUntil?: string | null
  review?: boolean
  note?: string | null
  cardIds?: string[]
}

/**
 * Забег для теста: по умолчанию активный забег `developer` без карточек.
 * Переданные карточки бронируются так же, как это делает `startRun`.
 */
export function seedRun(db: DatabaseSync, input: SeedRunInput = {}): Run {
  const id = input.id ?? allocateId(db, 'run')
  const executorId = input.executorId ?? 'developer'
  const status = input.status ?? 'active'
  const createdAt = input.createdAt ?? nowIso()

  db.prepare(
    `insert into runs (id, executor_id, status, created_at, started_at, ended_at, lease_until, review, note)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    executorId,
    status,
    createdAt,
    input.startedAt === undefined ? createdAt : input.startedAt,
    input.endedAt ?? null,
    input.leaseUntil ?? null,
    input.review ? 1 : 0,
    input.note ?? null,
  )

  const cardIds = input.cardIds ?? []
  cardIds.forEach((cardId, index) => {
    db.prepare(
      'insert into run_cards (run_id, card_id, position, status) values (?, ?, ?, ?)',
    ).run(id, cardId, index + 1, 'booked')
    db.prepare(
      `update cards set status = 'booked', holder = ?, run_id = ?, lease_until = ?, updated_at = ?
       where id = ?`,
    ).run(executorId, id, input.leaseUntil ?? null, nowIso(), cardId)
  })

  return getRun(db, id)!
}
