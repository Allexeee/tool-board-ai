import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../cli/errors.ts'
import { getCard } from './cards.ts'
import { openQuestions } from './discussion.ts'
import { nowIso } from './clock.ts'
import { tx } from './db.ts'
import { appendEvent } from './events.ts'
import { cardQueueClass, listQueue, parkWaiting, reorderQueue, restoreWaiting } from './queue.ts'
import type { Card } from './types.ts'

/** Зависимость — направленное ребро `from → to`: `from` ждёт закрытия `to`. */
const DEFAULT_ACTOR = 'system'

/** Прямые зависимости карточки: то, что должно закрыться раньше неё. */
export function listDeps(db: DatabaseSync, id: string): string[] {
  const rows = db
    .prepare('select to_id from deps where from_id = ? order by to_id')
    .all(id) as Array<{ to_id: string }>
  return rows.map((row) => row.to_id)
}

/** Карточки, которые ждут закрытия этой: обратные рёбра `from → id`. */
export function listDependents(db: DatabaseSync, id: string): string[] {
  const rows = db
    .prepare('select from_id from deps where to_id = ? order by from_id')
    .all(id) as Array<{ from_id: string }>
  return rows.map((row) => row.from_id)
}

function requireCard(db: DatabaseSync, id: string): void {
  if (!getCard(db, id)) throw new UserError(3, `карточка ${id} не найдена`)
}

/** Путь по рёбрам зависимостей от `start` до `goal`; null — пути нет. */
function pathBetween(db: DatabaseSync, start: string, goal: string): string[] | null {
  const previous = new Map<string, string>()
  const seen = new Set<string>([start])
  const stack = [start]

  while (stack.length > 0) {
    const current = stack.pop()!
    if (current === goal) {
      const path = [current]
      let cursor = current
      while (cursor !== start) {
        cursor = previous.get(cursor)!
        path.unshift(cursor)
      }
      return path
    }
    for (const next of listDeps(db, current)) {
      if (seen.has(next)) continue
      seen.add(next)
      previous.set(next, current)
      stack.push(next)
    }
  }

  return null
}

/**
 * Цикл, который появится после добавления ребра `from → to`.
 * Возвращает путь от `to` обратно к `from` и замыкающее ребро, иначе null.
 */
export function wouldCycle(db: DatabaseSync, from: string, to: string): string[] | null {
  const path = pathBetween(db, to, from)
  return path ? [...path, to] : null
}

/**
 * `insert or ignore` делает повторное добавление безопасным. Событие пишется
 * и на повтор: команда была, журнал её помнит. `reason` — почему добавили.
 */
export function addDep(
  db: DatabaseSync,
  from: string,
  to: string,
  actor: string = DEFAULT_ACTOR,
  reason?: string,
): void {
  tx(db, () => {
    requireCard(db, from)
    requireCard(db, to)

    if (from === to) {
      throw new UserError(3, `цикл зависимостей: ${from} → ${to}`)
    }

    const cycle = wouldCycle(db, from, to)
    if (cycle) throw new UserError(3, `цикл зависимостей: ${cycle.join(' → ')}`)

    db.prepare('insert or ignore into deps (from_id, to_id) values (?, ?)').run(from, to)
    appendEvent(db, {
      type: 'dep.added',
      actor,
      subject: from,
      after: { dependsOn: to },
      note: reason,
    })
    refreshReadiness(db)
  })
}

export function removeDep(
  db: DatabaseSync,
  from: string,
  to: string,
  actor: string = DEFAULT_ACTOR,
  reason?: string,
): void {
  tx(db, () => {
    requireCard(db, from)
    const result = db
      .prepare('delete from deps where from_id = ? and to_id = ?')
      .run(from, to)
    if (Number(result.changes) === 0) {
      throw new UserError(3, `зависимость ${from} → ${to} не найдена`)
    }
    appendEvent(db, {
      type: 'dep.removed',
      actor,
      subject: from,
      before: { dependedOn: to },
      note: reason,
    })
    refreshReadiness(db)
  })
}

/** Незакрытые зависимости карточки. */
export function unmetDeps(db: DatabaseSync, id: string): string[] {
  return listDeps(db, id).filter((dep) => !isSatisfied(db, dep))
}

export function hasOpenQuestion(db: DatabaseSync, id: string): boolean {
  return openQuestions(db, id).length > 0
}

/** Ручные причины waiting: ответ на открытый вопрос и/или внешнее событие. */
export function manualWait(db: DatabaseSync, card: Card): boolean {
  return card.waitExternal || (card.waitAnswer && hasOpenQuestion(db, card.id))
}

/** Человеческие причины: зависимость, ответ, внешнее. */
export function waitingReasons(db: DatabaseSync, card: Card): string[] {
  const reasons: string[] = []
  const deps = unmetDeps(db, card.id)
  if (deps.length > 0) reasons.push(`зависимость ${deps.join(', ')}`)
  if (card.waitAnswer && hasOpenQuestion(db, card.id)) reasons.push('ответ')
  if (card.waitExternal) {
    reasons.push(card.waitingNote ? `внешнее: ${card.waitingNote}` : 'внешнее')
  }
  return reasons
}

/** Задача может продолжить, когда сняты зависимости и ручные причины. */
export function canResume(db: DatabaseSync, card: Card): boolean {
  if (manualWait(db, card)) return false
  if (card.phase === 'request') return true
  return unmetDeps(db, card.id).length === 0
}

/** `review`/`done` закрывают зависимость; `cancelled` — только с waive_deps. */
export function isSatisfied(db: DatabaseSync, id: string): boolean {
  const card = getCard(db, id)
  if (!card) throw new UserError(3, `карточка ${id} не найдена`)
  if (card.status === 'review' || card.status === 'done') return true
  if (card.status === 'cancelled') return card.waiveDeps
  return false
}

/**
 * Пересчитывает готовность только у задач, которые уже стоят в ожидании:
 * `waiting` ↔ `ready`. Остальные статусы и фазы не трогаем — их ведут
 * явные переходы. Возвращает число изменённых карточек.
 */
export function refreshReadiness(db: DatabaseSync): number {
  return tx(db, () => {
    const rows = db
      .prepare(
        "select id, status, position, saved_position, wait_answer, wait_external from cards where phase = 'task' and status in ('waiting', 'ready') order by created_at, rowid",
      )
      .all() as Array<{
      id: string
      status: string
      position: number | null
      saved_position: number | null
      wait_answer: number
      wait_external: number
    }>

    let changed = 0
    let parked = false
    const restores: Array<{ id: string; before: Card; saved: number | null }> = []

    for (const row of rows) {
      const ready =
        unmetDeps(db, row.id).length === 0 &&
        row.wait_external !== 1 &&
        !(row.wait_answer === 1 && hasOpenQuestion(db, row.id))
      const wanted = ready ? 'ready' : 'waiting'
      const before = getCard(db, row.id)!
      if (wanted === row.status) {
        if (wanted === 'waiting' && row.position !== null) {
          parkWaiting(db, row.id)
          parked = true
        }
        continue
      }

      db.prepare('update cards set status = ?, updated_at = ? where id = ?').run(
        wanted,
        nowIso(),
        row.id,
      )
      if (wanted === 'waiting') {
        parkWaiting(db, row.id)
        parked = true
        const after = getCard(db, row.id)!
        appendEvent(db, {
          type: 'card.readiness',
          actor: DEFAULT_ACTOR,
          subject: row.id,
          before,
          after,
          note: 'зависимости не закрыты',
        })
      } else {
        restores.push({ id: row.id, before, saved: row.saved_position })
      }
      changed++
    }

    // Сначала вернуть готовые на их места, затем один раз перенумеровать
    // доступную очередь: waiting в неё не входит. Одинаковые saved_position
    // возвращаются в порядке появления.
    restores.sort(
      (left, right) =>
        (left.saved ?? Number.MAX_SAFE_INTEGER) -
          (right.saved ?? Number.MAX_SAFE_INTEGER) ||
        left.before.createdAt.localeCompare(right.before.createdAt) ||
        left.before.id.localeCompare(right.before.id),
    )
    const placed = new Map<string, Set<string>>()
    for (const item of restores) {
      if (item.saved === null) {
        restoreWaiting(db, item.id, null)
        continue
      }
      const card = getCard(db, item.id)
      if (!card) continue
      const queue = listQueue(db, { class: cardQueueClass(card) })
      const key = `${cardQueueClass(card)}:${item.saved}`
      const same = placed.get(key) ?? new Set<string>()
      const index =
        queue.filter(
          (row) =>
            !same.has(row.id) &&
            (row.position ?? Number.MAX_SAFE_INTEGER) < item.saved!,
        ).length + same.size
      restoreWaiting(db, item.id, item.saved, index)
      same.add(item.id)
      placed.set(key, same)
    }
    if (parked) reorderQueue(db)
    for (const item of restores) {
      const after = getCard(db, item.before.id)!
      appendEvent(db, {
        type: 'card.readiness',
        actor: DEFAULT_ACTOR,
        subject: item.before.id,
        before: item.before,
        after,
        note: 'зависимости закрыты',
      })
    }

    return changed
  })
}
