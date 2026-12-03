import type { DatabaseSync } from 'node:sqlite'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isIdeaCard, listCards } from './cards.ts'
import { isSatisfied, listDeps } from './deps.ts'
import { STATUS_LABEL } from './status-labels.ts'
import { readSettings, type BoardSettings } from './settings.ts'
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
  | 'blocked'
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
  { key: 'blocked', label: 'Заблокировано', statuses: ['blocked'] },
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
}

export interface BacklogDone {
  id: string
  title: string
  doneAt: string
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

export interface BacklogData {
  generatedAt: string
  skills: BacklogSkill[]
  deferred: BacklogRow[]
  frozen: BacklogRow[]
  done: BacklogDone[]
  ideas: BacklogIdea[]
}

function cell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim()
}

function idLabel(id: string, demons: number): string {
  return demons > 0 ? `${id} 👿 ${demons}` : id
}

function shortTime(iso: string): string {
  const date = new Date(iso)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)} ${pad(date.getHours())}:${pad(date.getMinutes())}`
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

function noteFor(db: DatabaseSync, card: Card): string {
  if (card.status === 'waiting') {
    const deps = listDeps(db, card.id)
    const skip = card.skipReason === null ? '' : ` · ${cell(card.skipReason)}`
    return deps.length > 0 ? `ждёт: ${deps.join(', ')}${skip}` : cell(card.skipReason ?? '')
  }
  if (card.status === 'blocked' || card.status === 'deferred' || card.status === 'frozen') {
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

function row(db: DatabaseSync, card: Card): BacklogRow {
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
  }
}

/** waiting и blocked в конце секции: очередь не разрывается, зависимые не лезут вперёд. */
function statusRank(card: Card): number {
  return card.status === 'waiting' || card.status === 'blocked' ? 1 : 0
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
  const cards = listCards(db).filter(
    (card) => !HIDDEN.includes(card.status) && !isIdeaCard(card),
  )

  const bySkill = new Map<string, Card[]>()
  for (const card of cards) {
    const skill = card.skill ?? 'без навыка'
    const list = bySkill.get(skill) ?? []
    list.push(card)
    bySkill.set(skill, list)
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

  const sections = skills.map((skill) => ({
    skill,
    label: SKILL_LABEL[skill] ?? skill,
    rows: sortCards(db, bySkill.get(skill)!).map((card) => row(db, card)),
  }))

  return {
    generatedAt: reference.toISOString(),
    skills: sections,
    deferred: sortCards(
      db,
      listCards(db, { status: 'deferred' }).filter((card) => !isIdeaCard(card)),
    ).map((card) => ({ ...row(db, card), reason: shortReason(card.note) })),
    frozen: sortCards(db, listCards(db, { status: 'frozen' })).map((card) => ({
      ...row(db, card),
      reason: shortReason(card.note),
    })),
    done: done
      .sort((left, right) => (right.doneAt ?? '').localeCompare(left.doneAt ?? ''))
      .map((card) => ({ id: card.id, title: card.title, doneAt: card.doneAt! })),
    ideas,
  }
}

/** md-бэклог: таблицы по навыкам, отложенные и недавно готовые. */
export function renderBacklog(db: DatabaseSync, reference: Date = new Date()): string {
  const data = buildBacklog(db, reference)
  const lines = [
    '# Бэклог',
    '',
    '> Файл собран из `.board/board.db`. Не редактируйте вручную: изменения перезапишутся.',
    '> Пересобрать: `board backlog`. «ТРЕБУЕТ ПОДТВЕРЖДЕНИЯ» — нужен ваш ответ по spec.',
    '',
  ]

  if (data.skills.length === 0) lines.push('Открытых карточек нет.', '')

  for (const section of data.skills) {
    lines.push(`## Задачи для ${section.label}`, '')
    lines.push('| ID | Заголовок | Статус | Заметка |', '|---|---|---|---|')
    let group = ''
    for (const item of section.rows) {
      if (item.groupLabel !== group) {
        lines.push(`| **${item.groupLabel}** | | | |`)
        group = item.groupLabel
      }
      lines.push(
        `| ${idLabel(item.id, item.demons)} | ${cell(item.title)} | ${item.status} | ${item.note} |`,
      )
    }
    lines.push('')
  }

  if (data.deferred.length > 0) {
    lines.push('## Отложенные', '', '| ID | Заголовок | Причина |', '|---|---|---|')
    for (const item of data.deferred) {
      lines.push(`| ${idLabel(item.id, item.demons)} | ${cell(item.title)} | ${cell(item.note)} |`)
    }
    lines.push('')
  }

  if (data.frozen.length > 0) {
    lines.push('## Замороженные', '', '| ID | Заголовок | Причина |', '|---|---|---|')
    for (const item of data.frozen) {
      lines.push(`| ${idLabel(item.id, item.demons)} | ${cell(item.title)} | ${cell(item.note)} |`)
    }
    lines.push('')
  }

  if (data.done.length > 0) {
    lines.push(
      `## Готово за последние ${DONE_WINDOW_HOURS} часов`,
      '',
      '| ID | Заголовок | Завершено |',
      '|---|---|---|',
    )
    for (const item of data.done) {
      lines.push(`| ${item.id} | ${cell(item.title)} | ${shortTime(item.doneAt)} |`)
    }
    lines.push('')
  }

  if (data.ideas.length > 0) {
    lines.push('## Идеи', '', '| ID | Идея | Изменено |', '|---|---|---|')
    for (const item of data.ideas) {
      lines.push(`| ${item.id} | ${cell(item.text)} | ${shortTime(item.updatedAt)} |`)
    }
    lines.push('')
  }

  return `${lines.join('\n').trimEnd()}\n`
}

/** Путь файла бэклога относительно корня проекта. */
export function backlogPath(root: string, settings: BoardSettings): string {
  return join(root, settings.backlog.path)
}

/** HTML-бэклог лежит рядом с md: BACKLOG.md → BACKLOG.html. */
export function backlogHtmlPath(root: string, settings: BoardSettings): string {
  return backlogPath(root, settings).replace(/\.md$/i, '.html')
}

/** Атомарная запись: читатель видит либо старый файл, либо новый, но не половину. */
function writeAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temp, content, 'utf8')
    renameSync(temp, path)
  } catch {
    try {
      rmSync(temp, { force: true })
    } catch {
      // временный файл не создался — чистить нечего
    }
    writeFileSync(path, content, 'utf8')
  }
}

export function writeBacklog(
  db: DatabaseSync,
  root: string,
  settings: BoardSettings,
): string {
  const path = backlogPath(root, settings)
  writeAtomic(path, renderBacklog(db))
  return path
}

/** Шрифт панели OpenCode: копируется рядом с HTML, чтобы страница была самодостаточной. */
const BACKLOG_FONT_SOURCE = fileURLToPath(new URL('../../assets/Inter.ttf', import.meta.url))
export const BACKLOG_FONT_NAME = 'Inter.ttf'

function copyBacklogFont(htmlPath: string): void {
  if (!existsSync(BACKLOG_FONT_SOURCE)) return
  try {
    copyFileSync(BACKLOG_FONT_SOURCE, join(dirname(htmlPath), BACKLOG_FONT_NAME))
  } catch {
    // без шрифта HTML остаётся читаемым: системный fallback из CSS
  }
}

/** HTML-снимок рядом с md: открывается в браузере, обновляется по F5. */
export function writeBacklogHtml(
  db: DatabaseSync,
  root: string,
  settings: BoardSettings,
): string {
  const path = backlogHtmlPath(root, settings)
  writeAtomic(path, renderBacklogPage(buildBacklog(db), settings.backlog.refreshSeconds))
  copyBacklogFont(path)
  return path
}

/** Отметка «бэклог собран на такой-то ревизии»: лежит рядом с базой. */
export interface BacklogState {
  revision: number
  path: string
  refreshSeconds: number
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
  const stale =
    options.force === true ||
    state === null ||
    state.revision !== backlogRevision(db) ||
    state.path !== settings.backlog.path ||
    state.refreshSeconds !== settings.backlog.refreshSeconds
  if (!stale) return { path: null }

  const revision = backlogRevision(db)
  try {
    const path = writeBacklog(db, root, settings)
    writeBacklogHtml(db, root, settings)
    writeAtomic(
      backlogStatePath(root),
      JSON.stringify(
        {
          revision,
          path: settings.backlog.path,
          refreshSeconds: settings.backlog.refreshSeconds,
        },
        null,
        2,
      ) + '\n',
    )
    return { path }
  } catch (error) {
    return { path: null, error: (error as Error).message }
  }
}

/** Автосборка после любой команды, меняющей доску. */
export function refreshBacklogIfAuto(db: DatabaseSync, root: string): string | null {
  return flushBacklog(db, root).path
}
