import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isIdeaCard, listCards } from './cards.ts'
import { isSatisfied, listDeps, waitingReasons } from './deps.ts'
import { openQuestions } from './discussion.ts'
import { listCounters } from './counters.ts'
import { STATUS_LABEL } from './status-labels.ts'
import { normalizeBacklogPath, readSettings, type BoardSettings } from './settings.ts'
import { renderBacklogPage } from './backlog-view.ts'
import type { Card, CardStatus } from './types.ts'

export { STATUS_LABEL } from './status-labels.ts'

const HIDDEN: CardStatus[] = ['cancelled', 'deferred', 'frozen', 'done']

/** Сколько часов назад считаем «недавно готово» (примерно сессия). */
const DONE_WINDOW_HOURS = 12

export type BacklogGroupKey =
  | 'review'
  | 'acceptance'
  | 'work'
  | 'approval'
  | 'queue'
  | 'waiting'
  | 'other'

interface BacklogGroupDef {
  key: BacklogGroupKey
  label: string
  statuses: readonly CardStatus[]
}

/** Порядок групп внутри навыка: группа важнее зависимостей и позиции. */
export const BACKLOG_GROUPS: readonly BacklogGroupDef[] = [
  { key: 'review', label: 'Ожидает финального ревью', statuses: ['review'] },
  { key: 'acceptance', label: 'Ожидает приёмки', statuses: ['acceptance'] },
  { key: 'work', label: 'В работе', statuses: ['booked', 'in_progress'] },
  { key: 'approval', label: 'Требует подтверждения', statuses: ['approval'] },
  { key: 'queue', label: 'Очередь и запросы', statuses: ['new', 'shaping', 'ready'] },
  { key: 'waiting', label: 'Ждёт', statuses: ['waiting'] },
  { key: 'other', label: 'Прочее', statuses: [] },
]

const GROUP_BY_STATUS = new Map<CardStatus, BacklogGroupDef>()
for (const group of BACKLOG_GROUPS) {
  for (const status of group.statuses) GROUP_BY_STATUS.set(status, group)
}

function groupOf(card: Card): BacklogGroupDef {
  return GROUP_BY_STATUS.get(card.status) ?? BACKLOG_GROUPS[BACKLOG_GROUPS.length - 1]
}

function groupRank(card: Card): number {
  const key = groupOf(card).key
  return BACKLOG_GROUPS.findIndex((group) => group.key === key)
}

const SKILL_LABEL: Record<string, string> = {
  owner: 'владельца',
}

export interface BacklogRow {
  id: string
  title: string
  status: string
  statusKey: CardStatus
  note: string
  group: BacklogGroupKey
  groupLabel: string
  /** Счётчик ручных понижений. */
  demons: number
  /** Будущие действия владельца: подтверждение и/или приёмка. */
  ownerActions: Array<'confirmation' | 'acceptance'>
  /** Короткая причина для HTML: первая фраза до 90 символов. */
  reason?: string
  /** Навык — граница секции для номера и свежести. */
  skill: string
  createdAt: string
  /** Порядковый номер в активной очереди секции; null — «—». */
  queueNumber: number | null
  /** Возраст от createdAt до generatedAt, минут. */
  ageMinutes: number
  /** Короткая подпись возраста. */
  ageLabel: string
  /** Точная фраза для tooltip: «добавлена 5 минут назад». */
  ageTitle: string
  /** Перцентиль свежести 0..100; null — нет маркера. */
  freshnessPercent: number | null
  /** 0..4 — от самых давних к самым свежим; null — нет маркера. */
  freshnessBand: number | null
  /** Текстовая часть tooltip про свежесть. */
  freshnessTitle: string
}

export interface BacklogDone {
  id: string
  title: string
  doneAt: string
  createdAt: string
  ageMinutes: number
  ageLabel: string
  ageTitle: string
}

export interface BacklogIdea {
  id: string
  /** Короткий заголовок для HTML без spec. */
  title: string
  /** Полный текст для md. */
  text: string
  updatedAt: string
}

export interface BacklogSkill {
  skill: string
  label: string
  rows: BacklogRow[]
}

export interface BacklogCounterStatusCount {
  status: CardStatus
  label: string
  count: number
}

export interface BacklogCounterCard {
  id: string
  title: string
  status: string
  statusKey: CardStatus
  statusLabel: string
  skill: string
}

export interface BacklogCounter {
  id: number
  name: string
  counts: BacklogCounterStatusCount[]
  cards: BacklogCounterCard[]
}

export interface BacklogOwnerCard {
  id: string
  title: string
  status: string
  statusKey: CardStatus
  skill: string
  importance: number | null
  urgency: number | null
}

export interface BacklogQuestion {
  cardId: string
  cardTitle: string
  text: string
  author: string
  createdAt: string
  ageMinutes: number
  ageLabel: string
  ageTitle: string
}

export interface BacklogOwnerPanel {
  questions: BacklogQuestion[]
  approvals: BacklogOwnerCard[]
  acceptances: BacklogOwnerCard[]
  ownerCards: BacklogOwnerCard[]
  counts: { review: number; acceptance: number; deferred: number }
}

export interface BacklogData {
  generatedAt: string
  skills: BacklogSkill[]
  counters: BacklogCounter[]
  ownerPanel: BacklogOwnerPanel
  deferred: BacklogRow[]
  frozen: BacklogRow[]
  done: BacklogDone[]
  ideas: BacklogIdea[]
}

function cell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim()
}

/** Причина в HTML: первая фраза, не длиннее 90 символов. */
function shortReason(note: string | null): string {
  const text = cell(note ?? '')
  if (text === '') return ''
  const first = text.split(/(?<=[.!?])\s+/)[0] ?? text
  if (first.length <= 90) return first
  const cut = first.slice(0, 89)
  const safe = cut.replace(/\s+\S*$/, '')
  return `${safe || cut}…`
}

function score(card: Card): number {
  return (card.importance ?? 0) * 4 + (card.urgency ?? 0)
}

const MINUTE = 60 * 1000

/** Возраст в минутах от createdAt до generatedAt; будущее и мусор — 0. */
export function ageMinutesOf(createdAt: string, reference: Date): number {
  const created = Date.parse(createdAt)
  if (!Number.isFinite(created)) return 0
  return Math.max(0, Math.floor((reference.getTime() - created) / MINUTE))
}

/** Короткая подпись возраста по шкале из spec. */
export function ageLabel(minutes: number): string {
  if (minutes < 1) return 'только что'
  if (minutes < 5) return '1 мин'
  if (minutes < 15) return '5 мин'
  if (minutes < 30) return '15 мин'
  if (minutes < 60) return '30 мин'
  if (minutes < 120) return '1 ч'
  if (minutes < 240) return '2 ч'
  if (minutes < 480) return '4 ч'
  if (minutes < 720) return '8 ч'
  if (minutes < 1440) return '12 ч'
  return `${Math.floor(minutes / 1440)} дн.`
}

function plural(value: number, forms: [string, string, string]): string {
  const mod100 = value % 100
  const mod10 = value % 10
  if (mod100 >= 11 && mod100 <= 14) return forms[2]
  if (mod10 === 1) return forms[0]
  if (mod10 >= 2 && mod10 <= 4) return forms[1]
  return forms[2]
}

/** Точная фраза для tooltip: «добавлена 5 минут назад». */
export function ageTitle(minutes: number): string {
  if (minutes < 1) return 'добавлена только что'
  const ago = (value: number, forms: [string, string, string]): string =>
    `${value} ${plural(value, forms)} назад`
  if (minutes < 60) return `добавлена ${ago(minutes, ['минуту', 'минуты', 'минут'])}`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `добавлена ${ago(hours, ['час', 'часа', 'часов'])}`
  const days = Math.floor(hours / 24)
  return `добавлена ${ago(days, ['день', 'дня', 'дней'])}`
}

export interface Freshness {
  percent: number
  band: number
  title: string
}

function bandOf(percent: number): number {
  if (percent < 20) return 0
  if (percent < 40) return 1
  if (percent < 60) return 2
  if (percent < 80) return 3
  return 4
}

/**
 * Перцентиль возраста среди открытых карточек одной секции. Равные возраста
 * получают одну полосу; m=1 — нейтральная середина без сравнения.
 */
export function freshnessByAge(ages: number[]): Map<number, Freshness> {
  const result = new Map<number, Freshness>()
  if (ages.length === 0) return result
  // index 0 — самый давний (0%), последний — самый свежий (100%).
  const unique = [...new Set(ages)].sort((left, right) => right - left)
  const m = unique.length
  for (const age of unique) {
    const index = unique.indexOf(age)
    const percent = m === 1 ? 50 : Math.round((index / (m - 1)) * 100)
    const band = m === 1 ? 2 : bandOf(percent)
    const title =
      m === 1
        ? ages.length === 1
          ? 'единственная открытая'
          : 'без сравнения'
        : `свежее ${percent}% открытых в разделе`
    result.set(age, { percent, band, title })
  }
  return result
}

const ACTIVE_QUEUE: readonly CardStatus[] = ['new', 'shaping', 'ready', 'approval']

function ageFields(card: Card, reference: Date, fresh: Freshness | undefined): Pick<
  BacklogRow,
  | 'createdAt'
  | 'ageMinutes'
  | 'ageLabel'
  | 'ageTitle'
  | 'freshnessPercent'
  | 'freshnessBand'
  | 'freshnessTitle'
> {
  const minutes = ageMinutesOf(card.createdAt, reference)
  return {
    createdAt: card.createdAt,
    ageMinutes: minutes,
    ageLabel: ageLabel(minutes),
    ageTitle: ageTitle(minutes),
    freshnessPercent: fresh?.percent ?? null,
    freshnessBand: fresh?.band ?? null,
    freshnessTitle: fresh?.title ?? '',
  }
}

function noteFor(db: DatabaseSync, card: Card): string {
  if (card.status === 'waiting') {
    const reasons = waitingReasons(db, card)
    const skip = card.skipReason === null ? '' : ` · ${cell(card.skipReason)}`
    return reasons.length > 0 ? `ждёт: ${reasons.join(' · ')}${skip}` : cell(card.skipReason ?? '')
  }
  if (card.status === 'deferred' || card.status === 'frozen') {
    return cell(card.note ?? card.skipReason ?? '')
  }
  return cell(card.skipReason ?? '')
}

function ownerActions(card: Card): BacklogRow['ownerActions'] {
  if (card.status === 'done' || card.status === 'cancelled' || card.status === 'deferred') {
    return []
  }
  const actions: BacklogRow['ownerActions'] = []
  if (card.status === 'approval' || card.needsConfirmation) actions.push('confirmation')
  if (card.status === 'acceptance' || card.ownerAcceptance) actions.push('acceptance')
  return actions
}

function row(
  db: DatabaseSync,
  card: Card,
  reference: Date,
  queueNumber: number | null,
  fresh: Freshness | undefined,
): BacklogRow {
  const group = groupOf(card)
  return {
    id: card.id,
    title: card.title,
    status: STATUS_LABEL[card.status] ?? String(card.status),
    statusKey: card.status,
    note: noteFor(db, card),
    group: group.key,
    groupLabel: group.label,
    demons: card.demons,
    ownerActions: ownerActions(card),
    skill: card.skill ?? 'без навыка',
    queueNumber,
    ...ageFields(card, reference, fresh),
  }
}

/** waiting в конце секции: очередь не разрывается, зависимые не лезут вперёд. */
function statusRank(card: Card): number {
  return card.status === 'waiting' ? 1 : 0
}

function sortCards(db: DatabaseSync, cards: Card[]): Card[] {
  const ids = new Set(cards.map((card) => card.id))
  const byId = new Map(cards.map((card) => [card.id, card]))
  // Зависимость в другой таблице здесь не поставить: такая карточка ждёт
  // и уходит в конец своей секции. Закрытая внешняя зависимость не в счёт.
  const external = new Set(
    cards
      .filter(
        (card) =>
          card.status === 'waiting' &&
          listDeps(db, card.id).some((id) => !ids.has(id) && !isSatisfied(db, id)),
      )
      .map((card) => card.id),
  )
  const base = [...cards].sort(
    (left, right) =>
      groupRank(left) - groupRank(right) ||
      Number(external.has(left.id)) - Number(external.has(right.id)) ||
      (left.position ?? Number.MAX_SAFE_INTEGER) -
        (right.position ?? Number.MAX_SAFE_INTEGER) ||
      statusRank(left) - statusRank(right) ||
      score(right) - score(left) ||
      (left.importance ?? 0) - (right.importance ?? 0) ||
      left.id.localeCompare(right.id),
  )
  const result: Card[] = []
  for (const group of BACKLOG_GROUPS) {
    const members = base.filter((card) => groupOf(card).key === group.key)
    result.push(...dependencyOrder(db, members, ids, external, byId))
  }
  return result
}

/**
 * Dependency-first внутри группы: карточка не встаёт раньше своей незакрытой
 * зависимости, но только если зависимость в той же группе. Группа важнее:
 * ревью не уезжает вниз к готовой карточке из очереди.
 */
function dependencyOrder(
  db: DatabaseSync,
  cards: Card[],
  ids: Set<string>,
  external: Set<string>,
  byId: Map<string, Card>,
): Card[] {
  const placed = new Set<string>()
  const pending = cards.filter((card) => !external.has(card.id))
  const result: Card[] = []
  while (pending.length > 0) {
    const index = pending.findIndex((card) =>
      listDeps(db, card.id)
        .filter((id) => {
          const dep = byId.get(id)
          return dep !== undefined && ids.has(id) && groupOf(dep).key === groupOf(card).key
        })
        .every((id) => placed.has(id)),
    )
    if (index === -1) {
      result.push(...pending)
      break
    }
    const [next] = pending.splice(index, 1)
    result.push(next)
    placed.add(next.id)
  }
  return [...result, ...cards.filter((card) => external.has(card.id))]
}

/** Данные бэклога: таблицы по навыкам, отложенные и недавно готовые. */
export function buildBacklog(db: DatabaseSync, reference: Date = new Date()): BacklogData {
  const open = listCards(db).filter(
    (card) => card.status !== 'cancelled' && card.status !== 'done' && !isIdeaCard(card),
  )
  const cards = open.filter((card) => !HIDDEN.includes(card.status))

  const bySkill = new Map<string, Card[]>()
  for (const card of cards) {
    const skill = card.skill ?? 'без навыка'
    const list = bySkill.get(skill) ?? []
    list.push(card)
    bySkill.set(skill, list)
  }

  // Свежесть считается по всем открытым карточкам навыка, включая deferred/frozen.
  const freshByCard = new Map<string, Freshness>()
  const openBySkill = new Map<string, Card[]>()
  for (const card of open) {
    const skill = card.skill ?? 'без навыка'
    openBySkill.set(skill, [...(openBySkill.get(skill) ?? []), card])
  }
  for (const list of openBySkill.values()) {
    const fresh = freshnessByAge(list.map((card) => ageMinutesOf(card.createdAt, reference)))
    for (const card of list) {
      const item = fresh.get(ageMinutesOf(card.createdAt, reference))
      if (item) freshByCard.set(card.id, item)
    }
  }

  const skills = [...bySkill.keys()].sort((left, right) =>
    left === 'owner' ? -1 : right === 'owner' ? 1 : left.localeCompare(right),
  )

  const cut = reference.getTime() - DONE_WINDOW_HOURS * 60 * 60 * 1000
  const done = listCards(db, { status: 'done' }).filter((card) => {
    if (isIdeaCard(card)) return false
    if (card.doneAt === null) return false
    return new Date(card.doneAt).getTime() >= cut
  })

  const ideas = listCards(db, { status: 'deferred', tag: 'idea' })
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .map((card) => ({
      id: card.id,
      title: card.title.replace(/^(feat|fix|perf|sec|docs|test|chore|review):\s*/i, ''),
      text: card.body.trim() || card.title,
      updatedAt: card.updatedAt,
    }))

  const sections = skills.map((skill) => {
    let number = 0
    const rows = sortCards(db, bySkill.get(skill)!).map((card) => {
      const queueNumber = ACTIVE_QUEUE.includes(card.status) ? ++number : null
      return row(db, card, reference, queueNumber, freshByCard.get(card.id))
    })
    return { skill, label: SKILL_LABEL[skill] ?? skill, rows }
  })

  const allForOwner = listCards(db)
  const cardTitles = new Map(allForOwner.map((card) => [card.id, card.title]))
  const toOwnerCard = (card: Card): BacklogOwnerCard => ({
    id: card.id,
    title: card.title,
    status: STATUS_LABEL[card.status] ?? String(card.status),
    statusKey: card.status,
    skill: card.skill ?? '',
    importance: card.importance,
    urgency: card.urgency,
  })
  const acceptanceCards = listCards(db, { status: 'acceptance' }).sort(
    (left, right) =>
      (right.importance ?? -1) - (left.importance ?? -1) ||
      left.createdAt.localeCompare(right.createdAt),
  )
  const ownerCards = listCards(db, { skill: 'owner', status: ['ready', 'waiting'] }).sort(
    (left, right) =>
      (left.position ?? Number.MAX_SAFE_INTEGER) -
        (right.position ?? Number.MAX_SAFE_INTEGER) ||
      (right.importance ?? -1) - (left.importance ?? -1) ||
      left.createdAt.localeCompare(right.createdAt),
  )
  const ownerPanel: BacklogOwnerPanel = {
    questions: openQuestions(db)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id - right.id)
      .map((question) => {
        const minutes = ageMinutesOf(question.createdAt, reference)
        return {
          cardId: question.cardId,
          cardTitle: cardTitles.get(question.cardId) ?? '',
          text: question.text,
          author: question.author,
          createdAt: question.createdAt,
          ageMinutes: minutes,
          ageLabel: ageLabel(minutes),
          ageTitle: ageTitle(minutes),
        }
      }),
    approvals: listCards(db, { status: 'approval' }).map(toOwnerCard),
    acceptances: acceptanceCards.map(toOwnerCard),
    ownerCards: ownerCards.map(toOwnerCard),
    counts: {
      review: listCards(db, { status: 'review' }).length,
      acceptance: acceptanceCards.length,
      deferred: listCards(db, { status: 'deferred' }).length,
    },
  }

  const counters = listCounters(db).map((counter) => {
    const counts = new Map<CardStatus, number>()
    for (const card of counter.cards) {
      counts.set(card.status, (counts.get(card.status) ?? 0) + 1)
    }
    const known = Object.keys(STATUS_LABEL) as CardStatus[]
    const order: CardStatus[] = [
      ...known,
      ...[...counts.keys()].filter((status) => !known.includes(status)),
    ]
    return {
      id: counter.id,
      name: counter.name,
      counts: order
        .filter((status) => (counts.get(status) ?? 0) > 0)
        .map((status) => ({
          status,
          label: STATUS_LABEL[status] ?? String(status),
          count: counts.get(status)!,
        })),
      cards: counter.cards.map((card) => ({
        id: card.id,
        title: card.title,
        status: card.status,
        statusKey: card.status,
        statusLabel: STATUS_LABEL[card.status] ?? String(card.status),
        skill: card.skill ?? '',
      })),
    }
  })

  return {
    generatedAt: reference.toISOString(),
    skills: sections,
    counters,
    ownerPanel,
    deferred: sortCards(
      db,
      listCards(db, { status: 'deferred' }).filter((card) => !isIdeaCard(card)),
    ).map((card) => ({
      ...row(db, card, reference, null, freshByCard.get(card.id)),
      reason: shortReason(card.note),
    })),
    frozen: sortCards(db, listCards(db, { status: 'frozen' })).map((card) => ({
      ...row(db, card, reference, null, freshByCard.get(card.id)),
      reason: shortReason(card.note),
    })),
    done: done
      .sort((left, right) => (right.doneAt ?? '').localeCompare(left.doneAt ?? ''))
      .map((card) => {
        const minutes = ageMinutesOf(card.createdAt, reference)
        return {
          id: card.id,
          title: card.title,
          doneAt: card.doneAt!,
          createdAt: card.createdAt,
          ageMinutes: minutes,
          ageLabel: ageLabel(minutes),
          ageTitle: ageTitle(minutes),
        }
      }),
    ideas,
  }
}

/** Путь HTML-бэклога относительно корня проекта; старое .md нормализуется. */
export function backlogPath(root: string, settings: BoardSettings): string {
  return join(root, normalizeBacklogPath(settings.backlog.path))
}

/** Путь из настроек безопасен для зеркала внутри рабочего пространства. */
function isSafeBacklogPath(value: string): boolean {
  if (value === '' || value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false
  return !value.split('/').some((part) => part === '..')
}

/** Зеркало бэклога в рабочем дереве актора по тому же относительному пути. */
function workspaceBacklogPath(workspaceRoot: string, settings: BoardSettings): string | null {
  const value = normalizeBacklogPath(settings.backlog.path)
  if (!isSafeBacklogPath(value)) return null
  return join(workspaceRoot, value)
}

/** Атомарная запись: читатель видит либо старый файл, либо новый, но не половину. */
function writeAtomic(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  const write = (file: string): void => {
    if (typeof content === 'string') writeFileSync(file, content, 'utf8')
    else writeFileSync(file, content)
  }
  try {
    write(temp)
    renameSync(temp, path)
  } catch {
    try {
      rmSync(temp, { force: true })
    } catch {
      // временный файл не создался — чистить нечего
    }
    write(path)
  }
}

/** Шрифт панели OpenCode: копируется рядом с HTML, чтобы страница была самодостаточной. */
const BACKLOG_FONT_SOURCE = fileURLToPath(new URL('../../assets/Inter.ttf', import.meta.url))
export const BACKLOG_FONT_NAME = 'Inter.ttf'

function copyBacklogFont(htmlPath: string): void {
  if (!existsSync(BACKLOG_FONT_SOURCE)) return
  const target = join(dirname(htmlPath), BACKLOG_FONT_NAME)
  try {
    if (existsSync(target) && statSync(target).size === statSync(BACKLOG_FONT_SOURCE).size) return
    copyFileSync(BACKLOG_FONT_SOURCE, target)
  } catch {
    // без шрифта HTML остаётся читаемым: системный fallback из CSS
  }
}

/** Итоговый HTML: один рендер для записи и проверки отпечатка. */
function renderBacklogHtml(db: DatabaseSync, settings: BoardSettings): string {
  return renderBacklogPage(buildBacklog(db), settings.backlog.refreshSeconds)
}

/** Побайтовая копия канонического HTML в зеркало; best-effort для вызывающего. */
function syncBacklogFile(source: string, destination: string): void {
  const bytes = readFileSync(source)
  let current: Buffer | null = null
  try {
    current = readFileSync(destination)
  } catch {
    current = null
  }
  if (current === null || !current.equals(bytes)) writeAtomic(destination, bytes)
  copyBacklogFont(destination)
}

/** Обновляет уже существующие зеркала в worktree; отсутствующие не создаёт. */
function syncExistingBacklogMirrors(root: string, settings: BoardSettings): void {
  const relative = normalizeBacklogPath(settings.backlog.path)
  if (!isSafeBacklogPath(relative)) return
  const source = join(root, relative)
  if (!existsSync(source)) return
  const worktrees = join(root, '.worktrees')
  let names: string[] = []
  try {
    names = readdirSync(worktrees)
  } catch {
    return
  }
  for (const name of names) {
    const mirror = join(worktrees, name, relative)
    if (!existsSync(mirror)) continue
    try {
      syncBacklogFile(source, mirror)
    } catch {
      // ошибка одного зеркала не ломает команду и остальные зеркала
    }
  }
}

/**
 * HTML-снимок: открывается в браузере, обновляется по F5. Из рабочего дерева
 * актора пишет канонический файл в корень и зеркало для его пространства;
 * возвращает путь, видимый текущему рабочему пространству.
 */
export function writeBacklogHtml(
  db: DatabaseSync,
  root: string,
  settings: BoardSettings,
  workspaceRoot: string | null = null,
): string {
  const path = backlogPath(root, settings)
  writeAtomic(path, renderBacklogHtml(db, settings))
  copyBacklogFont(path)
  const workspace = workspaceRoot ? resolve(workspaceRoot) : null
  if (workspace && workspace !== resolve(root)) {
    const mirror = workspaceBacklogPath(workspace, settings)
    if (mirror) {
      let mirrored = true
      try {
        syncBacklogFile(path, mirror)
      } catch {
        mirrored = false
      }
      syncExistingBacklogMirrors(root, settings)
      if (mirrored) return mirror
    }
    return path
  }
  syncExistingBacklogMirrors(root, settings)
  return path
}

/** Отпечаток содержимого: ловит старый файл после merge/checkout. */
export function backlogDigest(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

/** Видимое содержимое без отметки сборки: она меняется на каждом рендере. */
function contentWithoutStamp(html: string): string {
  return html
    .replace(/<meta name="board-revision" content="[^"]*">/, '<meta name="board-revision" content="">')
    .replace(/<span class="updated">[\s\S]*?<\/span>/, '<span class="updated"></span>')
}

/** Отметка «бэклог собран на такой-то ревизии»: лежит рядом с базой. */
export interface BacklogState {
  revision: number
  path: string
  refreshSeconds: number
  /** sha256 записанного HTML; старый state без него пересобирается один раз. */
  digest?: string
}

export function backlogStatePath(root: string): string {
  return join(root, '.board', 'backlog.state')
}

/** Ревизия доски — последнее событие. Любое изменение карточки или забега её двигает. */
export function backlogRevision(db: DatabaseSync): number {
  const row = db
    .prepare('select coalesce(max(id), 0) as revision from events')
    .get() as { revision: number }
  return row.revision
}

function readBacklogState(root: string): BacklogState | null {
  try {
    const parsed = JSON.parse(readFileSync(backlogStatePath(root), 'utf8')) as Partial<BacklogState>
    if (
      typeof parsed.revision !== 'number' ||
      typeof parsed.path !== 'string' ||
      typeof parsed.refreshSeconds !== 'number'
    ) {
      return null
    }
    return {
      revision: parsed.revision,
      path: parsed.path,
      refreshSeconds: parsed.refreshSeconds,
      ...(typeof parsed.digest === 'string' ? { digest: parsed.digest } : {}),
    }
  } catch {
    return null
  }
}

export interface BacklogFlush {
  path: string | null
  error?: string
}

/**
 * Пересборка «по флагу»: отметка хранит ревизию и настройки, поэтому команда
 * без изменений файлы не трогает. Ошибка пересборки не роняет команду —
 * отметка остаётся, следующая команда повторит.
 */
export function flushBacklog(
  db: DatabaseSync,
  root: string,
  options: { force?: boolean } = {},
): BacklogFlush {
  const settings = readSettings(root)
  if (!settings.backlog.auto) return { path: null }

  const state = readBacklogState(root)
  const revision = backlogRevision(db)
  const path = backlogPath(root, settings)

  let current: string | null = null
  try {
    current = readFileSync(path, 'utf8')
  } catch {
    current = null
  }
  const currentDigest = current === null ? null : backlogDigest(current)

  // Файл мог замениться старым через merge/checkout: ревизия совпадает,
  // а содержимое — нет. Сверяем отпечаток, а не только state.revision.
  const stale =
    options.force === true ||
    state === null ||
    state.revision !== revision ||
    state.path !== settings.backlog.path ||
    state.refreshSeconds !== settings.backlog.refreshSeconds ||
    state.digest === undefined ||
    current === null ||
    state.digest !== currentDigest
  if (!stale) return { path: null }

  try {
    const html = renderBacklogHtml(db, settings)
    // Ревизия могла измениться без изменения видимого бэклога: отметка сборки
    // меняется всегда, поэтому сравниваем содержимое без неё.
    const same = current !== null && contentWithoutStamp(current) === contentWithoutStamp(html)
    if (!same) writeAtomic(path, html)
    copyBacklogFont(path)
    writeAtomic(
      backlogStatePath(root),
      JSON.stringify(
        {
          revision,
          path: settings.backlog.path,
          refreshSeconds: settings.backlog.refreshSeconds,
          digest: backlogDigest(same ? current! : html),
        },
        null,
        2,
      ) + '\n',
    )
    syncExistingBacklogMirrors(root, settings)
    return { path }
  } catch (error) {
    return { path: null, error: (error as Error).message }
  }
}

/** Автосборка после любой команды, меняющей доску. */
export function refreshBacklogIfAuto(db: DatabaseSync, root: string): string | null {
  return flushBacklog(db, root).path
}
