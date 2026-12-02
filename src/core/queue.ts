import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../cli/errors.ts'
import { getCard, listCards } from './cards.ts'
import { nowIso } from './clock.ts'
import { tx } from './db.ts'
import { appendEvent } from './events.ts'
import type { Card, CardPhase, CardStatus } from './types.ts'

/**
 * Статусы, которые видны в общей очереди: и запросы, и задачи. `approval`
 * ждёт владельца на поверхности; `acceptance` — тоже.
 */
const REQUEST_QUEUE_STATUSES: readonly CardStatus[] = ['new', 'shaping']
const TASK_QUEUE_STATUSES: readonly CardStatus[] = [
  'waiting',
  'ready',
  'booked',
  'in_progress',
  'blocked',
  'review',
  'approval',
  'acceptance',
]
const QUEUE_STATUSES: readonly CardStatus[] = [...REQUEST_QUEUE_STATUSES, ...TASK_QUEUE_STATUSES]

const QUEUE = new Set<string>(QUEUE_STATUSES)

function queueStatuses(phase?: CardPhase): readonly CardStatus[] {
  if (phase === 'request') return REQUEST_QUEUE_STATUSES
  if (phase === 'task') return TASK_QUEUE_STATUSES
  return QUEUE_STATUSES
}

function inQueue(status: CardStatus): boolean {
  return QUEUE.has(status)
}

/** Статус входит в общую очередь (даже если позиции ещё нет). */
export function isQueueStatus(status: CardStatus): boolean {
  return inQueue(status)
}

/** Класс очереди — навык карточки; пустой навык идёт в общую очередь. */
export type QueueClass = string

export interface QueueFilter {
  status?: CardStatus | CardStatus[]
  group?: string
  skill?: string
  holder?: string
  limit?: number
  /** Класс очереди: карточки разных навыков нумеруются отдельно. */
  class?: QueueClass
}

export function cardQueueClass(card: Card): QueueClass {
  return card.skill?.trim() || 'executors'
}

function classRank(left: string, right: string): number {
  if (left === right) return 0
  if (left === 'owner') return -1
  if (right === 'owner') return 1
  return left.localeCompare(right)
}

export interface MoveTarget {
  before?: string
  top?: boolean
  bottom?: boolean
}

/** Оценка из §5.2: `importance × urgency`, у незаполненных оценок — ноль. */
export function score(card: Card): number {
  return (card.importance ?? 0) * (card.urgency ?? 0)
}

/** Огромный пузырь: важность × срочность ≥ 20 — единственный, кто входит в первые 3 сам. */
export function isHuge(card: Card): boolean {
  return score(card) >= 20
}

/** Место в очереди задаёт `position`; карточка без него в очередь ещё не встала. */
function byPosition(left: Card, right: Card): number {
  return (left.position ?? 0) - (right.position ?? 0)
}

export function listQueue(
  db: DatabaseSync,
  filter: QueueFilter = {},
  phase?: CardPhase,
): Card[] {
  const limit = filter.limit
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) {
    throw new UserError(3, '--limit — целое число от 0')
  }

  const statuses =
    filter.status === undefined
      ? [...queueStatuses(phase)]
      : Array.isArray(filter.status)
        ? filter.status
        : [filter.status]
  if (statuses.length === 0) return []

  const cards = listCards(db, {
    phase,
    status: statuses,
    group: filter.group,
    skill: filter.skill,
    holder: filter.holder,
  })

  const queueClass = filter.class
  const queue = cards
    .filter((card) => inQueue(card.status))
    .filter((card) => card.status !== 'waiting')
    .filter((card) => card.position !== null)
    .filter((card) => queueClass === undefined || cardQueueClass(card) === queueClass)
    .sort(
      (left, right) =>
        (queueClass === undefined
          ? classRank(cardQueueClass(left), cardQueueClass(right))
          : 0) ||
        (left.position ?? Number.MAX_SAFE_INTEGER) -
          (right.position ?? Number.MAX_SAFE_INTEGER) ||
        (right.importance ?? 0) - (left.importance ?? 0) ||
        left.createdAt.localeCompare(right.createdAt) ||
        left.id.localeCompare(right.id),
    )
  return limit === undefined ? queue : queue.slice(0, limit)
}

/**
 * Вставка по оценке §5.2: после последней карточки с оценкой >= новой, при
 * равной оценке — после всех равных. Затем все позиции перенумерованы 1..N.
 * Работает и для задач, и для запросов — у каждого своя очередь.
 */
export function insertIntoQueue(
  db: DatabaseSync,
  cardId: string,
  options: { bubble?: boolean; middle?: boolean; index?: number } = {},
): void {
  tx(db, () => {
    const card = getCard(db, cardId)
    if (!card) throw new UserError(3, `карточка ${cardId} не найдена`)
    const statuses = queueStatuses()
    if (!statuses.includes(card.status)) {
      throw new UserError(
        3,
        `карточка ${cardId} в статусе ${card.status}: в очередь ставится ${statuses.join(' или ')}`,
      )
    }
    if (card.position !== null) return

    // Owner-очередь отдельная и только для задач: новая карточка встаёт в конец,
    // а возврат на сохранённое место — по index.
    if (card.skill === 'owner') {
      if (card.phase !== 'task') return
      const owner = listQueue(db, { class: 'owner' }).filter(
        (item) => item.id !== cardId && item.position !== null,
      )
      if (options.bubble === true && options.index !== undefined) {
        const index = Math.max(0, Math.min(options.index, owner.length))
        renumber(db, [
          ...owner.slice(0, index).map((item) => item.id),
          cardId,
          ...owner.slice(index).map((item) => item.id),
        ])
      } else {
        renumber(db, [...owner.map((item) => item.id), cardId])
      }
      return
    }

    const others = listQueue(db, { class: cardQueueClass(card) }).filter(
      (item) => item.id !== cardId && item.position !== null,
    )

    // Пузыри: новая карточка встаёт в конец, огромный пузырь — на позицию 4,
    // вернувшаяся с блокировки — в середину.
    if (options.bubble === true) {
      const huge = isHuge(card)
      const ordered = [...others].sort(
        (left, right) =>
          (left.position ?? Number.MAX_SAFE_INTEGER) -
          (right.position ?? Number.MAX_SAFE_INTEGER),
      )
      const index =
        options.index !== undefined
          ? Math.max(0, Math.min(options.index, ordered.length))
          : huge
            ? Math.min(3, ordered.length)
            : options.middle === true
              ? Math.floor((ordered.length + 1) / 2)
              : ordered.length
      renumber(db, [
        ...ordered.slice(0, index).map((item) => item.id),
        cardId,
        ...ordered.slice(index).map((item) => item.id),
      ])
      return
    }

    const byScore = [...others].sort(
      (left, right) =>
        score(right) - score(left) ||
        (left.position ?? Number.MAX_SAFE_INTEGER) -
          (right.position ?? Number.MAX_SAFE_INTEGER),
    )
    const cardScore = score(card)
    let index = 0
    for (let i = 0; i < byScore.length; i++) {
      if (score(byScore[i]) >= cardScore) index = i + 1
    }

    renumber(db, [
      ...byScore.slice(0, index).map((item) => item.id),
      cardId,
      ...byScore.slice(index).map((item) => item.id),
    ])
  })
}

/**
 * Событие ухода: карточки ниже получают шаг пузыря и поднимаются. Готовые
 * к подъёму обгоняют тех, кого демоны задержали. Первую тройку пузыри не
 * переставляют: обычная карточка не обгоняет её, огромный пузырь входит
 * в тройку. Позиции перенумеровываются.
 */
export function bubbleAfterLeave(db: DatabaseSync, card: Card): void {
  if (card.skill === 'owner') return
  tx(db, () => {
    const current = getCard(db, card.id)
    if (!current || current.position === null || current.skill === 'owner') return
    const position = current.position
    const queue = listQueue(db, { class: cardQueueClass(current) })
      .filter((item) => item.id !== card.id)
      .sort(
        (left, right) =>
          (left.position ?? Number.MAX_SAFE_INTEGER) -
          (right.position ?? Number.MAX_SAFE_INTEGER),
      )
    const above = queue.filter((item) => (item.position ?? 0) < position)
    const below = queue.filter((item) => (item.position ?? 0) > position)
    const top = below.filter((item) => (item.position ?? 0) <= 3)
    const rest = below.filter((item) => (item.position ?? 0) > 3)
    const risers = new Set<string>()
    const stayers = new Set<string>()
    const huge: Card[] = []
    const normal: Card[] = []
    for (const item of rest) {
      const next = item.bubbles + 1
      if (next >= 1 + item.demons) {
        db.prepare('update cards set bubbles = 0 where id = ?').run(item.id)
        if (isHuge(item)) huge.push(item)
        else {
          risers.add(item.id)
          normal.push(item)
        }
      } else {
        db.prepare('update cards set bubbles = ? where id = ?').run(next, item.id)
        stayers.add(item.id)
        normal.push(item)
      }
    }
    // Демон пропускает ровно один шаг: riser обгоняет ближайшего stayer,
    // а не всех сразу. Поэтому один проход снизу вверх, по одному обмену.
    for (let index = normal.length - 1; index > 0; index--) {
      const card = normal[index]
      const previous = normal[index - 1]
      if (risers.has(card.id) && stayers.has(previous.id)) {
        normal[index - 1] = card
        normal[index] = previous
      }
    }
    const ordered = [...above, ...top, ...normal]
    // Огромный пузырь входит в первые три, но не вытесняет с первого места.
    let at = Math.min(2, ordered.length)
    for (const item of huge) {
      ordered.splice(at, 0, item)
      at += 1
    }
    renumber(db, ordered.map((item) => item.id))
  })
}

/**
 * Возврат на сохранённое место: карточка встаёт туда, где была до ревью,
 * приёмки или другого ухода. Без сохранённой позиции — в конец.
 */
export function restoreQueuePosition(
  db: DatabaseSync,
  cardId: string,
  saved: number | null,
): void {
  insertIntoQueue(db, cardId, {
    bubble: true,
    index: saved === null ? undefined : Math.max(0, saved - 1),
  })
}

/** waiting не в номерной очереди: сохраняет место и освобождает позицию. */
export function parkWaiting(db: DatabaseSync, cardId: string): void {
  db.prepare(
    `update cards set saved_position = coalesce(saved_position, position),
     position = null, updated_at = ?
     where id = ? and status = 'waiting'`,
  ).run(nowIso(), cardId)
}

/**
 * Зависимость закрылась: карточка возвращается на сохранённое место, а без
 * него — по важности и срочности (score). После возврата saved_position чист.
 */
export function restoreWaiting(
  db: DatabaseSync,
  cardId: string,
  saved: number | null,
  index?: number,
): void {
  const card = getCard(db, cardId)
  if (!card || card.status !== 'ready') return
  db.prepare('update cards set saved_position = null where id = ?').run(cardId)
  if (saved === null) {
    insertIntoQueue(db, cardId, {})
    return
  }
  // saved — старое место; в текущей очереди перед ним стоят только карточки
  // с меньшей позицией. index передаёт вызывающий, чтобы одинаковые saved
  // не разворачивались.
  const at =
    index ??
    listQueue(db, { class: cardQueueClass(card) }).filter(
      (item) => item.id !== cardId && (item.position ?? Number.MAX_SAFE_INTEGER) < saved,
    ).length
  insertIntoQueue(db, cardId, { bubble: true, index: at })
}

/**
 * Ручная перестановка §5.3: карточка снимается с текущего места и встаёт в
 * цель; позиции, как и при вставке, перенумеровываются.
 */
export function moveCard(
  db: DatabaseSync,
  id: string,
  target: MoveTarget,
  options: { demons?: boolean } = {},
): void {
  tx(db, () => moveCardTx(db, id, target, options))
}

function moveCardTx(
  db: DatabaseSync,
  id: string,
  target: MoveTarget,
  options: { demons?: boolean } = {},
): void {
  const card = getCard(db, id)
  if (!card) throw new UserError(3, `карточка ${id} не найдена`)
  if (card.status === 'waiting') {
    throw new UserError(
      3,
      `карточка ${id} ждёт зависимость: не в номерной очереди, вернётся после её закрытия`,
    )
  }

  const queueClass = cardQueueClass(card)
  const queue = listQueue(db, { class: queueClass })
  const oldIndex = queue.findIndex((item) => item.id === id)
  if (oldIndex === -1) {
    throw new UserError(3, `карточка ${id} не в очереди`)
  }

  const targets =
    Number(target.before !== undefined) +
    Number(target.top === true) +
    Number(target.bottom === true)
  if (targets !== 1) {
    throw new UserError(3, 'укажите одно из: --before ID, --top, --bottom')
  }

  const others = queue.filter((item) => item.id !== id)
  let index: number

  if (target.top === true) {
    index = 0
  } else if (target.bottom === true) {
    index = others.length
  } else {
    const before = target.before!
    if (before === id) return
    const targetCard = getCard(db, before)
    if (!targetCard) throw new UserError(3, `карточка ${before} не найдена`)
    if (cardQueueClass(targetCard) !== queueClass) {
      throw new UserError(3, `${id} и ${before} в разных очередях`)
    }
    const at = others.findIndex((item) => item.id === before)
    if (at === -1) throw new UserError(3, `карточка ${before} не в очереди`)
    index = at
  }

  // Демон растёт только при ручном понижении, не при подъёме.
  if (index > oldIndex && options.demons !== false) {
    db.prepare('update cards set demons = demons + 1 where id = ?').run(id)
  }

  renumber(db, [
    ...others.slice(0, index).map((item) => item.id),
    id,
    ...others.slice(index).map((item) => item.id),
  ])
}

const SKIP_ALLOWED: readonly CardStatus[] = ['new', 'shaping', 'ready']

/**
 * Пропуск карточки при сборке забега: причина обязательна, карточка едет
 * в конец очереди навыка или перед указанной. Демон не растёт: это не ручное
 * понижение. Ждущая карточка только получает причину, место не трогаем.
 */
export function skipCard(
  db: DatabaseSync,
  input: { id: string; actor: string; reason: string; before?: string; bottom?: boolean },
): Card {
  const reason = input.reason.trim()
  if (reason === '') throw new UserError(3, 'нужна причина пропуска')
  const actor = input.actor.trim()
  if (actor === '') throw new UserError(3, 'нужен исполнитель пропуска')
  if (input.before !== undefined && input.before.trim() === '') {
    throw new UserError(3, '--before требует ID карточки')
  }
  if (input.before !== undefined && input.bottom === true) {
    throw new UserError(3, 'укажите одно из: --before ID или --bottom')
  }

  return tx(db, () => {
    const card = getCard(db, input.id)
    if (!card) throw new UserError(3, `карточка ${input.id} не найдена`)

    if (card.runId !== null) {
      throw new UserError(
        3,
        `карточка ${card.id} в забеге: сначала снимите её с забега`,
      )
    }
    if (card.status === 'waiting' && (input.before !== undefined || input.bottom === true)) {
      throw new UserError(
        3,
        `карточка ${card.id} ждёт: можно только записать причину, без перемещения`,
      )
    }

    const at = nowIso()
    db.prepare(
      'update cards set skip_reason = ?, skipped_at = ?, updated_at = ? where id = ?',
    ).run(reason, at, at, card.id)

    if (card.status !== 'waiting') {
      if (!SKIP_ALLOWED.includes(card.status)) {
        throw new UserError(3, `карточку ${card.id} нельзя пропустить: ${card.status}`)
      }

      if (card.position === null) {
        const queueClass = cardQueueClass(card)
        const others = listQueue(db, { class: queueClass }).filter(
          (item) => item.id !== card.id,
        )
        let index = others.length
        if (input.before !== undefined) {
          const target = getCard(db, input.before)
          if (!target) throw new UserError(3, `карточка ${input.before} не найдена`)
          if (cardQueueClass(target) !== queueClass) {
            throw new UserError(3, `${card.id} и ${input.before} в разных очередях`)
          }
          index = others.findIndex((item) => item.id === input.before)
          if (index === -1) throw new UserError(3, `карточка ${input.before} не в очереди`)
        }
        renumber(db, [
          ...others.slice(0, index).map((item) => item.id),
          card.id,
          ...others.slice(index).map((item) => item.id),
        ])
      } else {
        moveCardTx(
          db,
          card.id,
          { before: input.before, bottom: input.before === undefined },
          { demons: false },
        )
      }
    }

    const updated = getCard(db, card.id)!
    appendEvent(db, {
      type: 'card.skipped',
      actor,
      subject: card.id,
      before: card,
      after: updated,
      note: reason,
    })
    return updated
  })
}

/**
 * Пересборка нумерации: ручной порядок (`position`) сохраняется, оценки —
 * только тайбрейк для карточек без позиции.
 */
export function reorderQueue(db: DatabaseSync): void {
  tx(db, () => {
    db.prepare(
      `update cards set saved_position = coalesce(saved_position, position)
       where status = 'waiting' and position is not null`,
    ).run()
    db.prepare("update cards set position = null where status in ('blocked', 'waiting')").run()
    const statuses = QUEUE_STATUSES.filter(
      (status) => status !== 'blocked' && status !== 'waiting',
    )
    normalizeClasses(
      db,
      listCards(db, { status: statuses }).filter(
        (card) => !(card.skill === 'owner' && card.phase === 'request'),
      ),
    )
  })
}

function normalizeClasses(db: DatabaseSync, cards: Card[]): void {
  const groups = new Map<string, Card[]>()
  for (const card of cards) {
    const key = cardQueueClass(card)
    groups.set(key, [...(groups.get(key) ?? []), card])
  }
  for (const [key, group] of groups) {
    const sorted = [...group].sort((left, right) =>
      (left.position ?? Number.MAX_SAFE_INTEGER) -
        (right.position ?? Number.MAX_SAFE_INTEGER) ||
      (key === 'owner'
        ? (right.importance ?? 0) - (left.importance ?? 0)
        : score(right) - score(left)) ||
      left.createdAt.localeCompare(right.createdAt) ||
      left.id.localeCompare(right.id),
    )
    if (sorted.length > 0) renumber(db, sorted.map((card) => card.id))
  }
}

/** Миграция старых позиций: общая очередь навыка 1..N, запрос раньше задачи. */
export function ensureSkillQueues(db: DatabaseSync): void {
  tx(db, () => {
    db.prepare(
      `update cards set saved_position = coalesce(saved_position, position)
       where status = 'waiting' and position is not null`,
    ).run()
    db.prepare("update cards set position = null where status in ('blocked', 'waiting')").run()
    const groups = new Map<string, Card[]>()
    const statuses = QUEUE_STATUSES.filter(
      (status) => status !== 'blocked' && status !== 'waiting',
    )
    for (const card of listCards(db, { status: statuses })) {
      const key = cardQueueClass(card)
      groups.set(key, [...(groups.get(key) ?? []), card])
    }
    for (const [key, group] of groups) {
      const sorted = [...group].sort(
        (left, right) =>
          (left.position ?? Number.MAX_SAFE_INTEGER) -
            (right.position ?? Number.MAX_SAFE_INTEGER) ||
          (left.phase === 'request' ? 0 : 1) - (right.phase === 'request' ? 0 : 1) ||
          (key === 'owner'
            ? (right.importance ?? 0) - (left.importance ?? 0)
            : score(right) - score(left)) ||
          left.createdAt.localeCompare(right.createdAt) ||
          left.id.localeCompare(right.id),
      )
      if (sorted.length > 0) renumber(db, sorted.map((card) => card.id))
    }
  })
}

function renumber(db: DatabaseSync, ids: string[]): void {
  const update = db.prepare('update cards set position = ? where id = ?')
  ids.forEach((id, index) => update.run(index + 1, id))
}
