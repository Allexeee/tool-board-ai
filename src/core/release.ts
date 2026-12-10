import type { DatabaseSync } from 'node:sqlite'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { UserError } from '../cli/errors.ts'
import { listCards } from './cards.ts'
import { nowIso } from './clock.ts'
import { tx } from './db.ts'
import { appendEvent } from './events.ts'
import type { Basis } from './events.ts'
import { ownerBasis } from './authority.ts'
import {
  refreshMergeState,
  releasePackageToMain,
  releaseToMain,
  runGit,
  tagRelease,
} from './git.ts'
import { compareSemver, parseSemver } from './version.ts'
import { readSettings } from './settings.ts'
import { hasReviewVerdict, hasReviewWaiver, packageCovers } from './review.ts'
import {
  chooseReleaseScope,
  isUnreleasedDone,
  selectReleaseCards,
} from './packages.ts'
import type { Card } from './types.ts'

/** Версия проекта из package.path; явно заданный отсутствующий путь — ошибка. */
function projectVersion(root: string, packagePath: string): string {
  const explicit = packagePath !== 'package.json'
  const local = join(root, packagePath)
  if (!existsSync(local)) {
    if (explicit) {
      throw new UserError(3, `package.json проекта не найден: ${packagePath}`)
    }
    const board = new URL('../../package.json', import.meta.url)
    const parsed = JSON.parse(readFileSync(board, 'utf8')) as { version?: string }
    return parsed.version?.trim() || '0.0.0'
  }
  const parsed = JSON.parse(readFileSync(local, 'utf8')) as { version?: string }
  return parsed.version?.trim() || '0.0.0'
}

/** Самый старший локальный тег vX.Y.Z. */
function latestReleaseTag(root: string): string | null {
  let tags: string[] = []
  try {
    tags = runGit(root, ['tag', '--list', 'v*'])
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((tag) => tag.replace(/^v/, ''))
      .filter((tag) => parseSemver(tag) !== null)
  } catch {
    return null
  }
  return tags.sort(compareSemver).at(-1) ?? null
}

/**
 * Релиз §7.5: команда владельца. Мержит `dev` в `main` и обновляет `in_main`.
 *
 * Гейт:
 * 1. нет карточки с `in_dev=true`, статусом не `done` и без `reverted_at`
 *    (review, переоткрытие, in_progress — код уже в dev и не проверен);
 * 2. нет открытой карточки с `severity=critical` — критическая находка
 *    блокирует `main`, пока не `done`/`cancelled`.
 *
 * Карточки без merge-коммита (`needs_merge=false`) и отменённые
 * (`reverted_at` не null) гейт не трогают.
 */
export interface ReleaseOptions {
  /** Владелец явно отказался от ревью пакета; требуется reason. */
  noReview?: boolean
  reason?: string
  /** Выпустить только выбранные пакеты релиза; остальное остаётся в dev. */
  package?: string | string[] | null
  /** Полное слияние всего dev, включая коммиты вне карточек. */
  all?: boolean
}

/**
 * Карточки без ревью: done в dev вне main, у которых нет вердикта или waiver,
 * либо нет покрытия пакетным проходом. Пакет обязателен всегда.
 */
function reviewGap(db: DatabaseSync, cards: Card[]): Card[] {
  return cards.filter((card) => {
    if (
      !card.inDev ||
      card.inMain ||
      card.status !== 'done' ||
      card.revertedAt !== null
    ) {
      return false
    }
    const reviewMissing = !hasReviewVerdict(db, card.id) && !hasReviewWaiver(db, card.id)
    const waived = hasReviewWaiver(db, card.id)
    const packageMissing =
      !waived && card.mergeCommit !== null && !packageCovers(db, card.mergeCommit)
    return reviewMissing || packageMissing
  })
}

export function release(
  db: DatabaseSync,
  root: string,
  actor: string,
  options: ReleaseOptions = {},
  basis?: Basis | null,
): { commit: string; cards: Card[]; reviewWaived: boolean } {
  const authority = ownerBasis(actor, basis, 'релиз')
  const reason = options.reason?.trim() ?? ''
  if (options.noReview && reason === '') {
    throw new UserError(3, 'release --no-review требует --reason «почему без ревью»')
  }

  const all = listCards(db)

  // git — источник истины: перед гейтом пересчитываем кэш in_dev/in_main,
  // иначе ручной merge или рассинхрон пропустят непроверенный код в main.
  const fresh = all.map((card) =>
    card.mergeCommit === null ? card : refreshMergeState(db, root, card),
  )

  const selectors =
    options.package === undefined || options.package === null
      ? []
      : Array.isArray(options.package)
        ? options.package
        : [options.package]
  const unreleased = fresh.filter(isUnreleasedDone)
  const scope = chooseReleaseScope(db, unreleased, {
    packages: selectors,
    all: options.all,
  })
  // Явный пакет — cherry-pick только его карточек. Auto и --all — прежнее
  // слияние всего dev, включая коммиты вне карточек.
  const selector =
    scope.mode === 'packages' ? scope.packages.map((item) => item.id).join(', ') : null
  const scoped = scope.mode === 'packages' ? scope.cards : fresh
  // Гейты смотрят на весь пакет в dev, а cherry-pick — только на done-карточки.
  const gateCards =
    scope.mode === 'packages'
      ? selectReleaseCards(
          db,
          fresh,
          scope.packages.map((item) => item.id),
        ).filter(
          (card) =>
            card.status !== 'frozen' &&
            card.mergeCommit !== null &&
            card.revertedAt === null,
        )
      : fresh

  const inDevNotDone = gateCards.filter(
    (card) =>
      card.inDev &&
      card.status !== 'done' &&
      card.status !== 'acceptance' &&
      card.status !== 'frozen' &&
      card.revertedAt === null,
  )
  if (inDevNotDone.length > 0) {
    const detail = inDevNotDone.map((card) => `${card.id} (${card.status})`).join(', ')
    throw new UserError(2, `релиз заблокирован: в dev есть карточки не done: ${detail}`)
  }

  const waitingAcceptance = gateCards.filter(
    (card) => card.inDev && card.status === 'acceptance' && card.revertedAt === null,
  )
  if (waitingAcceptance.length > 0) {
    const detail = waitingAcceptance.map((card) => card.id).join(', ')
    throw new UserError(2, `релиз заблокирован: ждут приёмки владельцем: ${detail}`)
  }

  // Релиз блокируют только критичные находки: важные чинятся сразу, но не ждут.
  const severities = ['critical']
  const selectedIds = new Set(gateCards.map((card) => card.id))
  const byId = new Map(fresh.map((card) => [card.id, card]))
  const blocking = fresh.filter(
    (card) =>
      card.severity !== null &&
      severities.includes(card.severity) &&
      card.status !== 'done' &&
      card.status !== 'cancelled' &&
      card.status !== 'frozen' &&
      card.revertedAt === null &&
      !(
        card.originCardId !== null &&
        byId.get(card.originCardId)?.status === 'frozen'
      ) &&
      (selector === null ||
        selectedIds.has(card.id) ||
        (card.originCardId !== null && selectedIds.has(card.originCardId))),
  )
  if (blocking.length > 0) {
    const detail = blocking.map((card) => `${card.id} (${card.severity})`).join(', ')
    throw new UserError(2, `релиз заблокирован: открыты находки: ${detail}`)
  }

  const unreviewed = options.noReview ? [] : reviewGap(db, scoped)
  if (unreviewed.length > 0) {
    const detail = unreviewed.map((card) => card.id).join(', ')
    throw new UserError(2, `релиз заблокирован: нет ревью, пакета или waiver: ${detail}`)
  }

  const settings = readSettings(root)
  const packageFile = join(root, settings.package.path)
  const hasProjectPackage = existsSync(packageFile)
  const version = projectVersion(root, settings.package.path)
  if (!parseSemver(version)) {
    throw new UserError(2, `версия ${version} не semver: нужен X.Y.Z`)
  }
  if (hasProjectPackage) {
    const last = latestReleaseTag(root)
    if (last !== null && compareSemver(version, last) <= 0) {
      throw new UserError(
        2,
        `версия ${version} не новее последнего тега v${last}: выполните board bump`,
      )
    }
  }

  const commit =
    selector === null
      ? releaseToMain(root)
      : releasePackageToMain(
          root,
          scoped.map((card) => card.mergeCommit!).filter((commit) => commit !== null),
        )
  tagRelease(root, version, commit)

  return tx(db, () => {
    if (selector !== null) {
      const at = nowIso()
      for (const card of scoped) {
        db.prepare('update cards set main_commit = ?, updated_at = ? where id = ?').run(
          commit,
          at,
          card.id,
        )
      }
    }

    const cards: Card[] = []
    for (const card of fresh) {
      if (card.mergeCommit === null || card.status === 'frozen') continue
      const withMain =
        selector !== null && selectedIds.has(card.id) ? { ...card, mainCommit: commit } : card
      cards.push(refreshMergeState(db, root, withMain))
    }

    appendEvent(db, {
      type: 'release',
      actor,
      subject: 'board',
      note: commit,
      before:
        scope.mode === 'packages'
          ? { packages: scope.packages.map((item) => item.id) }
          : scope.mode === 'all'
            ? { all: true }
            : undefined,
      after: cards.filter((card) => card.inMain).map((card) => card.id),
      basis: authority,
    })

    if (options.noReview) {
      appendEvent(db, {
        type: 'release.review_waived',
        actor,
        subject: 'board',
        note: reason,
        after: { commit },
        basis: authority,
      })
    }

    return { commit, cards, reviewWaived: options.noReview === true }
  })
}
