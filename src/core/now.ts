import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../cli/errors.ts'
import { paint, type ColorName } from '../cli/output.ts'
import { listCards } from './cards.ts'
import { todayStartIso } from './clock.ts'
// Вопросы владельцу показывает HTML-бэклог, а не now.
import { getExecutor, listExecutors } from './executors.ts'
import { isQueueStatus, listQueue, score } from './queue.ts'
import { reclaimExpired, suggestVariantRuns } from './runs.ts'
import { syncStatus, type SyncStatus } from './sync.ts'
import { variantOf } from './tags.ts'
import type { Card, CardPhase, CardStatus } from './types.ts'

/** Вкладка доски `now` (§11): 1 — мои задачи, 2 — все агенты, 3 — запросы и очередь. Владельцу — HTML-бэклог. */
export type NowViewKind = 1 | 2 | 3

export interface NowHeader {
  doneToday: number
  doneLast12h: number
  devAhead: number
  lastDone: Card[]
}

export interface NowFilters {
  group?: string
  status?: CardStatus | CardStatus[]
  skill?: string
  mine?: boolean
  phase?: CardPhase
  limit?: number
  all?: boolean
}

/** Карточки одного агента: запрос и задача — одна карточка с разным статусом. */
export interface NowAgentTasks {
  id: string
  skills: string[]
  cards: Card[]
}

export interface NowProbableCard {
  card: Card
  request: boolean
}

export interface NowProbableRun {
  tag: string
  label: string
  cards: NowProbableCard[]
}

export interface NowView {
  view: NowViewKind
  header: NowHeader
  executor?: string
  skills?: string[]
  cards?: Card[]
  queue?: Card[]
  waiting?: Card[]
  probableRuns?: NowProbableRun[]
  untagged?: number
  executors?: NowAgentTasks[]
  moreQueue?: number
  /** Состояние синхронизации; есть только когда sync настроен. */
  sync?: SyncStatus
}

export interface NowOptions {
  view: NowViewKind
  executorId: string
  filters?: NowFilters
  /** Корень проекта: зарезервирован под обновление `in_dev`/`in_main` из git. */
  root?: string
}

export interface NowRenderOptions {
  /** Цвет — украшение: включается только когда CLI уже решил, что терминал живой. */
  color?: boolean
}

const OWNER = 'owner'
const QUEUE_LIMIT = 15

/** Карточки, которые агент уже держит. */
const CURRENT_STATUSES: readonly CardStatus[] = ['booked', 'in_progress', 'review', 'acceptance']

/**
 * Снимок доски §11. Перед чтением снимает истёкшие lease (§8.5), чтобы очереди
 * не показывали зависшие брони. Заголовок считается всегда, содержимое — по вкладке.
 */
export function nowData(db: DatabaseSync, options: NowOptions): NowView {
  const view = options.view
  if ((view as number) === 0) {
    throw new UserError(
      3,
      'now 0 больше не показывается владельцу: владельцу — HTML-бэклог (board backlog --open)',
    )
  }
  if (view < 1 || view > 3) {
    throw new UserError(3, `вкладка now — 1, 2 или 3, а не «${view}»`)
  }

  reclaimExpired(db)

  const header = computeHeader(db)
  const executorId = options.executorId
  const filters = options.filters ?? {}
  const sync = options.root ? syncStatus(options.root) : null
  const syncField = sync?.configured ? { sync } : {}

  if (view === 1) return { view, header, ...agentView(db, executorId, filters), ...syncField }
  if (view === 2) {
    return { view, header, ...allAgentsView(db, executorId, filters), ...syncField }
  }
  return { view, header, ...openCards(db, executorId, filters), ...syncField }
}

/**
 * Заголовок (§11.1): сделано сегодня — done с `done_at` сегодняшних суток;
 * готово за 12 часов — окно, в котором агент может продолжить или переоткрыть
 * недавнюю карточку; dev опережает main — `needs_merge` в `dev`, не в `main`
 * и без revert (§7.3); последние done — только за 12 часов, по убыванию.
 */
function computeHeader(db: DatabaseSync): NowHeader {
  const all = listCards(db)
  const start = todayStartIso()
  const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString()

  const done = all.filter((card) => card.status === 'done' && card.doneAt !== null)
  const doneToday = done.filter((card) => card.doneAt! >= start).length
  const recent = done.filter((card) => card.doneAt! >= twelveHoursAgo)
  const devAhead = all.filter(
    (card) => card.needsMerge && card.inDev && !card.inMain && card.revertedAt === null,
  ).length
  const lastDone = [...recent].sort((left, right) =>
    right.doneAt!.localeCompare(left.doneAt!),
  )

  return { doneToday, doneLast12h: recent.length, devAhead, lastDone }
}

/** Вкладка «мои задачи» §11.3: карточки на руках и очередь по навыкам агента. */
function agentView(
  db: DatabaseSync,
  executorId: string,
  filters: NowFilters,
): Pick<NowView, 'executor' | 'skills' | 'cards' | 'probableRuns' | 'untagged'> {
  const executor = getExecutor(db, executorId)
  const skills = executor?.skills ?? []
  if (executorId === OWNER) {
    return {
      executor: executorId,
      skills,
      cards: [],
      probableRuns: [],
      untagged: 0,
    }
  }
  const cards = cardsForAgent(db, executor, filters)
  const probableRuns = suggestVariantRuns(db, executorId, {
    group: filters.group,
    skill: filters.skill,
  }).map((run) => ({
    tag: run.tag ?? '',
    label: run.label ?? '',
    cards: run.cards.map((card) => ({ card, request: card.phase === 'request' })),
  }))
  const untagged = cards.filter((card) => variantOf(card) === null).length
  return { executor: executorId, skills, cards, probableRuns, untagged }
}

/** Вкладка «задачи по агентам» §11.4: по блоку на каждого другого исполнителя. */
function allAgentsView(
  db: DatabaseSync,
  executorId: string,
  filters: NowFilters,
): Pick<NowView, 'executors'> {
  const executors: NowAgentTasks[] = []
  for (const executor of listExecutors(db)) {
    if (executor.id === OWNER || executor.id === executorId) continue
    const cards = cardsForAgent(db, executor, filters)
    if (cards.length === 0) continue
    executors.push({ id: executor.id, skills: executor.skills, cards })
  }
  return { executors }
}

/**
 * Единый список карточек агента: на руках, задача в очереди и запрос.
 * Запрос и задача — одна карточка с разным статусом.
 */
function cardsForAgent(
  db: DatabaseSync,
  executor: ReturnType<typeof getExecutor>,
  filters: NowFilters,
): Card[] {
  if (!executor) return []
  const skills = executor.skills

  const current = listCards(db, {
    status: [...CURRENT_STATUSES],
    holder: executor.id,
    group: filters.group,
    skill: filters.skill,
  })

  const queue = listQueue(db, { group: filters.group }).filter(
    (card) =>
      card.skill !== null &&
      skills.includes(card.skill) &&
      (filters.skill === undefined || card.skill === filters.skill) &&
      (card.holder === null || card.holder === executor.id),
  )

  const loose = listCards(db, { group: filters.group, skill: filters.skill }).filter(
    (card) =>
      isQueueStatus(card.status) &&
      (card.position === null || card.status === 'waiting') &&
      card.skill !== null &&
      skills.includes(card.skill) &&
      (card.holder === null || card.holder === executor.id),
  )

  const byId = new Map<string, Card>()
  for (const card of [...current, ...queue, ...loose]) byId.set(card.id, card)
  return [...byId.values()].sort(byCardOrder)
}

function byGroupSeq(left: Card, right: Card): number {
  return left.groupSeq - right.groupSeq || left.id.localeCompare(right.id)
}

function byCardOrder(left: Card, right: Card): number {
  const waiting = (card: Card): number => (card.status === 'waiting' ? 1 : 0)
  const current = (card: Card): number =>
    card.position === null &&
    (card.status === 'in_progress' ||
      card.status === 'booked' ||
      card.status === 'review' ||
      card.status === 'acceptance')
      ? 0
      : 1
  return (
    waiting(left) - waiting(right) ||
    current(left) - current(right) ||
    Number(left.position === null) - Number(right.position === null) ||
    (left.position ?? 0) - (right.position ?? 0) ||
    left.createdAt.localeCompare(right.createdAt) ||
    byGroupSeq(left, right)
  )
}

/** Вкладка запросов и очереди §11.5: один общий список с лимитом и счётчиком. */
function openCards(
  db: DatabaseSync,
  executorId: string,
  filters: NowFilters,
): Pick<NowView, 'queue' | 'waiting' | 'moreQueue'> {
  const all = filters.all === true
  const holder = filters.mine ? executorId : undefined
  const limit = all ? Infinity : (filters.limit ?? QUEUE_LIMIT)
  const queue = listQueue(
    db,
    {
      status: filters.status,
      group: filters.group,
      skill: filters.skill,
      holder,
    },
    filters.phase,
  )
  const statusFilter = filters.status
  const waitingAllowed =
    statusFilter === undefined ||
    (Array.isArray(statusFilter)
      ? statusFilter.includes('waiting')
      : statusFilter === 'waiting')
  const loose = listCards(db, {
    status: filters.status,
    group: filters.group,
    skill: filters.skill,
    holder,
  })
    .filter(
      (card) =>
        isQueueStatus(card.status) &&
        card.position === null &&
        card.status !== 'waiting',
    )
    .filter((card) => filters.phase === undefined || card.phase === filters.phase)
    .sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) || byGroupSeq(left, right),
    )
  const waiting = waitingAllowed
    ? listCards(db, {
        status: 'waiting',
        group: filters.group,
        skill: filters.skill,
        holder,
      })
        .filter((card) => filters.phase === undefined || card.phase === filters.phase)
        .sort(
          (left, right) =>
            (left.savedPosition ?? Number.MAX_SAFE_INTEGER) -
              (right.savedPosition ?? Number.MAX_SAFE_INTEGER) ||
            left.createdAt.localeCompare(right.createdAt) ||
            byGroupSeq(left, right),
        )
    : []
  const available = [...queue, ...loose]
  return {
    queue: available.slice(0, limit),
    waiting,
    moreQueue: available.length > limit ? available.length - limit : 0,
  }
}

const VIEW_TITLES: Record<NowViewKind, string> = {
  1: 'МОИ ЗАДАЧИ',
  2: 'ЗАДАЧИ ПО АГЕНТАМ',
  3: 'ОЧЕРЕДЬ',
}

const STATUS_WORDS: Record<CardStatus, string> = {
  new: 'Новая',
  shaping: 'Разбор',
  approval: 'ТРЕБУЕТ ПОДТВЕРЖДЕНИЯ',
  waiting: 'Ждёт',
  ready: 'В очереди',
  booked: 'Забронирована',
  in_progress: 'В работе',
  deferred: 'Отложена',
  frozen: 'Заморожена',
  review: 'Ждёт финального ревью',
  acceptance: 'ТРЕБУЕТ ПРИЕМКИ',
  done: 'Сделано',
  cancelled: 'Отменена',
}

/** Цвет статуса: спокойные — серые, живые — цветные, проблема — жёлтая. */
const STATUS_COLORS: Partial<Record<CardStatus, ColorName>> = {
  new: 'gray',
  shaping: 'gray',
  waiting: 'gray',
  ready: 'green',
  booked: 'cyan',
  in_progress: 'cyan',
  review: 'magenta',
  acceptance: 'yellow',
  deferred: 'gray',
  frozen: 'gray',
  approval: 'pink',
  done: 'green',
  cancelled: 'gray',
}

const AGENT_COLORS: readonly ColorName[] = ['cyan', 'magenta', 'green', 'yellow']

type Painter = (text: string, color: ColorName) => string

const noPaint: Painter = (text) => text

function makePainter(color: boolean): Painter {
  if (!color) return noPaint
  return (text, name) => paint(text, name, { isTTY: true, env: {} })
}

function agentColor(id: string): ColorName {
  let hash = 0
  for (const char of id) hash = (hash * 31 + char.codePointAt(0)!) >>> 0
  return AGENT_COLORS[hash % AGENT_COLORS.length]
}

/** Текстовый набросок доски §11. Цвет не обязателен; вывод читается в пайпе. */
export function renderNow(data: NowView, options: NowRenderOptions = {}): string {
  const painter = makePainter(options.color === true)
  const lines: string[] = [titleLine(data)]
  if (data.sync?.configured) lines.push(`СИНХРОНИЗАЦИЯ: ${data.sync.summary}`)
  if (data.view === 3) renderOpen(lines, data, painter)
  else if (data.view === 1) renderAgentTasks(lines, data, painter)
  else renderAllTasks(lines, data, painter)
  return lines.join('\n')
}

function titleLine(data: NowView): string {
  return `[${data.view}] ${VIEW_TITLES[data.view]}`
}

function renderAgentTasks(lines: string[], data: NowView, painter: Painter): void {
  if (data.executor === OWNER) {
    lines.push('владельцу — HTML-бэклог')
    return
  }
  renderCards(lines, data.cards ?? [], painter)
  renderProbableRuns(lines, data, painter)
}

function renderProbableRuns(lines: string[], data: NowView, painter: Painter): void {
  const runs = data.probableRuns ?? []
  if (runs.length > 0) {
    lines.push('ВЕРОЯТНЫЕ ЗАБЕГИ')
    for (const run of runs) {
      lines.push(`  ${run.label}`)
      for (const item of run.cards) {
        const mark = item.request ? painter('?', 'yellow') : ' '
        lines.push(`    ${mark}  ${item.card.id.padEnd(7)} ${item.card.title}`)
      }
    }
  }
  if ((data.untagged ?? 0) > 0) lines.push(`  БЕЗ ТЕГА: ${data.untagged}`)
}

function renderAllTasks(lines: string[], data: NowView, painter: Painter): void {
  const executors = data.executors ?? []
  if (executors.length === 0) {
    lines.push('задач нет')
    return
  }
  for (const executor of executors) {
    lines.push('', painter(executor.id, agentColor(executor.id)))
    renderCards(lines, executor.cards, painter)
  }
}

function renderCards(lines: string[], cards: Card[], painter: Painter): void {
  if (cards.length === 0) {
    lines.push('карточек нет')
    return
  }
  lines.push(`КАРТОЧКИ (${cards.length})`)
  for (const card of cards) lines.push(cardLine(card, painter))
}

function cardLine(card: Card, painter: Painter): string {
  const status = painter(STATUS_WORDS[card.status], STATUS_COLORS[card.status] ?? 'gray')
  return `  ${card.id.padEnd(7)} ${card.title}  ${status}`
}

function renderOpen(lines: string[], data: NowView, painter: Painter): void {
  const { header } = data
  lines.push(
    `ГОТОВО ЗА 12 ЧАСОВ: ${header.doneLast12h} · сделано сегодня: ${header.doneToday} · dev опережает main на ${header.devAhead}`,
  )
  lines.push('ПОСЛЕДНИЕ DONE ЗА 12 ЧАСОВ')
  for (const card of header.lastDone) {
    lines.push(`  ${card.id.padEnd(7)} ${card.title}  ${card.skill ?? ''}`)
  }

  if (data.queue && data.queue.length > 0) {
    lines.push(`ОЧЕРЕДЬ (${data.queue.length})`)
    for (const card of data.queue) {
      const holder = card.holder ? ` ${painter(card.holder, agentColor(card.holder))}` : ''
      const position = card.position === null ? '—' : String(card.position)
      lines.push(
        `  ${position.padStart(2)}  ${card.id.padEnd(7)} ${card.title}  ` +
          `${statusWord(card, painter)}${holder}  · ${card.skill ?? 'executors'}`,
      )
    }
    if (data.moreQueue) lines.push('  ...')
  }
  if (data.waiting && data.waiting.length > 0) {
    lines.push(`ЖДУТ (${data.waiting.length})`)
    for (const card of data.waiting) {
      const saved =
        card.savedPosition === null ? '' : ` · вернётся на ${card.savedPosition}`
      lines.push(
        `  ${card.id.padEnd(7)} ${card.title}  ${statusWord(card, painter)}` +
          `${cardWaitCause(card)}${saved}`,
      )
    }
  }
}

function statusWord(card: Card, painter: Painter): string {
  return painter(STATUS_WORDS[card.status], STATUS_COLORS[card.status] ?? 'gray')
}

/** Ручные причины ожидания в текстовом now; зависимость видна в бэклоге. */
function cardWaitCause(card: Card): string {
  const causes: string[] = []
  if (card.waitAnswer) causes.push('ответ')
  if (card.waitExternal) {
    causes.push(card.waitingNote ? `внешнее: ${card.waitingNote}` : 'внешнее')
  }
  return causes.length > 0 ? ` · ${causes.join(' · ')}` : ''
}
