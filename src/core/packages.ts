import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../cli/errors.ts'
import type { Card } from './types.ts'
import { getExecutor, listExecutors } from './executors.ts'

export type ReleasePackageKind = 'executor' | 'skill'
export type ReleaseScopeMode = 'auto' | 'all' | 'packages'

/** Пакет релиза: непересекающаяся группа done-карточек для release. */
export interface ReleasePackage {
  id: string
  label: string
  kind: ReleasePackageKind
  skills: string[]
  cards: Card[]
  commits: string[]
}

export interface ReleaseScope {
  mode: ReleaseScopeMode
  packages: ReleasePackage[]
  cards: Card[]
}

/** Карточка готова к релизу: done, merge в dev, не в main и не откатана. */
export function isUnreleasedDone(card: Card): boolean {
  return (
    card.status === 'done' &&
    card.mergeCommit !== null &&
    card.revertedAt === null &&
    card.inDev &&
    !card.inMain
  )
}

/**
 * Делит карточки на непересекающиеся пакеты релиза. Навык одного исполнителя —
 * пакет исполнителя; общий или безымянный навык — пакет-навык; без навыка —
 * отдельный пакет.
 */
export function groupReleasePackages(db: DatabaseSync, cards: Card[]): ReleasePackage[] {
  const executors = listExecutors(db).filter((executor) => executor.id !== 'owner')
  const byId = new Map<string, ReleasePackage>()

  for (const card of cards) {
    const skill = card.skill?.trim() ?? ''
    const owners = skill === '' ? [] : executors.filter((executor) => executor.skills.includes(skill))
    const key =
      owners.length === 1
        ? `executor:${owners[0].id}`
        : skill === ''
          ? 'skill:'
          : `skill:${skill}`

    const current = byId.get(key) ?? {
      id: owners.length === 1 ? owners[0].id : skill === '' ? 'Без навыка' : skill,
      label: '',
      kind: owners.length === 1 ? ('executor' as const) : ('skill' as const),
      skills: owners.length === 1 ? owners[0].skills : skill === '' ? [] : [skill],
      cards: [],
      commits: [],
    }
    current.cards.push(card)
    if (card.mergeCommit !== null) current.commits.push(card.mergeCommit)
    byId.set(key, current)
  }

  const packages = [...byId.values()]
  for (const item of packages) {
    item.cards.sort((left, right) => left.id.localeCompare(right.id))
    item.commits = [...new Set(item.commits)]
    if (item.kind === 'executor') {
      const executor = getExecutor(db, item.id)
      const skills = executor?.skills ?? item.skills
      item.label = `${item.id} (${skills.join(', ') || 'без навыков'})`
    } else if (item.id === 'Без навыка') {
      item.label = 'Без навыка'
    } else {
      const shared = executors.filter((executor) => executor.skills.includes(item.id)).length > 1
      item.label = shared ? `${item.id} (общий навык)` : `${item.id} (нет исполнителя)`
    }
  }

  return packages.sort(
    (left, right) =>
      left.kind.localeCompare(right.kind) || left.label.localeCompare(right.label),
  )
}

/** Явные селекторы пакетов: повторяемый флаг и/или список через запятую. */
export function releasePackageSelectors(raw: string[]): string[] {
  return [
    ...new Set(
      raw
        .flatMap((value) => value.split(','))
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ]
}

/**
 * Карточки выбранных пакетов. Исполнитель даёт только свои уникальные навыки:
 * общий навык выбирается отдельным пакетом-навыком.
 */
export function selectReleaseCards(
  db: DatabaseSync,
  cards: Card[],
  selectors: string[],
): Card[] {
  const executors = listExecutors(db).filter((executor) => executor.id !== 'owner')
  const skills = new Set<string>()
  let noSkill = false

  for (const selector of selectors) {
    if (selector === 'Без навыка') {
      noSkill = true
      continue
    }
    const executor = getExecutor(db, selector)
    if (executor && executor.id !== 'owner') {
      for (const skill of executor.skills) {
        const owners = executors.filter((item) => item.skills.includes(skill)).length
        if (owners === 1) skills.add(skill)
      }
      continue
    }
    skills.add(selector)
  }

  return cards.filter(
    (card) =>
      (noSkill && card.skill === null) ||
      (card.skill !== null && skills.has(card.skill)),
  )
}

export function formatReleasePackages(packages: ReleasePackage[]): string {
  const lines = ['В dev невыпущенные изменения от нескольких пакетов релиза:']
  for (const item of packages) {
    const ids = item.cards.map((card) => card.id)
    const shown = ids.slice(0, 6).join(', ')
    const more = ids.length > 6 ? ` и ещё ${ids.length - 6}` : ''
    lines.push(`  ${item.label}: ${item.cards.length} — ${shown}${more}`)
  }
  lines.push('Выберите пакет: --package <имя> (можно несколько или через запятую) или --all.')
  return lines.join('\n')
}

/**
 * Выбор области релиза и пакетного ревью. Без явного выбора нескольких
 * пакетов — ошибка со списком; один пакет остаётся прежним поведением.
 */
export function chooseReleaseScope(
  db: DatabaseSync,
  cards: Card[],
  options: { packages?: string[]; all?: boolean } = {},
): ReleaseScope {
  const selectors = releasePackageSelectors(options.packages ?? [])
  if (options.all === true && selectors.length > 0) {
    throw new UserError(3, 'нельзя одновременно выбрать --all и --package')
  }

  const available = groupReleasePackages(db, cards)
  if (options.all === true) {
    return { mode: 'all', packages: available, cards }
  }
  if (selectors.length > 0) {
    const selected = selectReleaseCards(db, cards, selectors)
    if (selected.length === 0) {
      throw new UserError(
        1,
        `в пакетах ${selectors.join(', ')} нет карточек в dev вне main`,
      )
    }
    const ids = new Set(selected.map((card) => card.id))
    return {
      mode: 'packages',
      packages: available.filter((item) => item.cards.some((card) => ids.has(card.id))),
      cards: selected,
    }
  }
  if (available.length > 1) {
    throw new UserError(2, formatReleasePackages(available))
  }
  return { mode: 'auto', packages: available, cards }
}
