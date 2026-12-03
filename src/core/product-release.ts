import type { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { UserError } from '../cli/errors.ts'
import { ownerBasis } from './authority.ts'
import { listCards } from './cards.ts'
import { cardTouchesPath } from './diff.ts'
import { appendEvent } from './events.ts'
import type { Basis } from './events.ts'
import { refreshMergeState, resolveBranches, runGit, tagRelease } from './git.ts'
import { readProducts, type Product } from './products.ts'
import { hasReviewVerdict, hasReviewWaiver, packageCovers } from './review.ts'
import { bumpVersion, compareSemver, parseSemver, type BumpKind } from './version.ts'

export interface ProductReleaseOptions {
  /** По умолчанию patch. */
  bump?: BumpKind
  noReview?: boolean
  reason?: string
}

export interface ProductReleaseResult {
  product: Product
  version: string
  tag: string
  commit: string
}

function requireClean(root: string): void {
  if (runGit(root, ['status', '--porcelain']) !== '') {
    throw new UserError(3, 'рабочее дерево грязное: закоммитьте или откатите изменения перед релизом')
  }
}

function currentBranch(root: string): string {
  return runGit(root, ['branch', '--show-current']).trim()
}

function branchExists(root: string, branch: string): boolean {
  try {
    runGit(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
    return true
  } catch {
    return false
  }
}

export function lastProductVersion(root: string, prefix: string): string | null {
  let tags: string[] = []
  try {
    tags = runGit(root, ['tag', '--list', `${prefix}*`])
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  } catch {
    return null
  }
  const versions = tags
    .map((tag) => tag.slice(prefix.length))
    .filter((version) => parseSemver(version) !== null)
  return versions.sort(compareSemver).at(-1) ?? null
}

function treeFiles(root: string, ref: string, path: string): string[] {
  return runGit(root, ['ls-tree', '-r', '--name-only', ref, '--', path])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

/**
 * Релиз одного продукта: короткая release/<id> от main, в неё переносится
 * только папка продукта из dev, версия/CHANGELOG поднимаются на ветке,
 * затем ветка вливается в main, ставится тег <tagPrefix><version>,
 * main вливается обратно в dev.
 */
export function releaseProduct(
  db: DatabaseSync,
  root: string,
  actor: string,
  productId: string,
  options: ProductReleaseOptions = {},
  basis?: Basis | null,
): ProductReleaseResult {
  const authority = ownerBasis(actor, basis, 'релиз продукта')
  const product = readProducts(root).find((item) => item.id === productId)
  if (!product) throw new UserError(3, `продукт ${productId} не найден в products.json`)

  const bump = options.bump ?? 'patch'
  if (bump !== 'patch' && bump !== 'minor' && bump !== 'major') {
    throw new UserError(3, '--bump: patch, minor или major')
  }
  const reason = options.reason?.trim() ?? ''
  if (options.noReview && reason === '') {
    throw new UserError(3, 'release --product --no-review требует --reason «почему без ревью»')
  }

  requireClean(root)
  const { main, dev } = resolveBranches(root)

  // Гейт по фактическим изменениям карточек в папке продукта.
  const fresh = listCards(db).map((card) =>
    card.mergeCommit === null ? card : refreshMergeState(db, root, card),
  )
  const productCards = fresh.filter(
    (card) => card.mergeCommit !== null && cardTouchesPath(root, card.mergeCommit, product.path),
  )
  const inDevNotDone = productCards.filter(
    (card) =>
      card.inDev &&
      card.revertedAt === null &&
      card.status !== 'done' &&
      card.status !== 'acceptance' &&
      card.status !== 'frozen',
  )
  if (inDevNotDone.length > 0) {
    const detail = inDevNotDone.map((card) => `${card.id} (${card.status})`).join(', ')
    throw new UserError(2, `релиз продукта ${product.id} заблокирован: в dev не done: ${detail}`)
  }
  const waitingAcceptance = productCards.filter(
    (card) => card.inDev && card.status === 'acceptance' && card.revertedAt === null,
  )
  if (waitingAcceptance.length > 0) {
    const detail = waitingAcceptance.map((card) => card.id).join(', ')
    throw new UserError(2, `релиз продукта ${product.id} заблокирован: ждут приёмки: ${detail}`)
  }

  const productIds = new Set(productCards.map((card) => card.id))
  const blocking = fresh.filter(
    (card) =>
      card.severity === 'critical' &&
      card.status !== 'done' &&
      card.status !== 'cancelled' &&
      card.status !== 'frozen' &&
      card.revertedAt === null &&
      (productIds.has(card.id) ||
        (card.originCardId !== null && productIds.has(card.originCardId))),
  )
  if (blocking.length > 0) {
    const detail = blocking.map((card) => card.id).join(', ')
    throw new UserError(2, `релиз продукта ${product.id} заблокирован: открыты находки: ${detail}`)
  }

  if (!options.noReview) {
    const done = productCards.filter(
      (card) =>
        card.inDev && !card.inMain && card.status === 'done' && card.revertedAt === null,
    )
    const unreviewed = done.filter((card) => {
      const waived = hasReviewWaiver(db, card.id)
      const reviewMissing = !hasReviewVerdict(db, card.id) && !waived
      const packageMissing =
        !waived && card.mergeCommit !== null && !packageCovers(db, card.mergeCommit)
      return reviewMissing || packageMissing
    })
    if (unreviewed.length > 0) {
      const detail = unreviewed.map((card) => card.id).join(', ')
      throw new UserError(
        2,
        `релиз продукта ${product.id} заблокирован: нет ревью, пакета или waiver: ${detail}`,
      )
    }
  }

  const original = currentBranch(root)
  const releaseBranch = `release/${product.id}`
  if (branchExists(root, releaseBranch)) {
    throw new UserError(3, `ветка ${releaseBranch} уже есть: удалите её перед релизом`)
  }
  const mainFiles = treeFiles(root, main, product.path)
  const devFiles = treeFiles(root, dev, product.path)
  if (devFiles.length === 0) {
    throw new UserError(3, `path ${product.path} не найден в ${dev}`)
  }

  let commit = ''
  try {
    runGit(root, ['checkout', '-b', releaseBranch, main])
    runGit(root, ['checkout', dev, '--', product.path])
    for (const file of mainFiles.filter((item) => !devFiles.includes(item))) {
      runGit(root, ['rm', '--ignore-unmatch', file])
    }
    if (runGit(root, ['status', '--porcelain']) !== '') {
      runGit(root, ['add', '-A'])
      runGit(root, ['commit', '-m', `chore: sync ${product.id} from ${dev}`])
    }

    const changelog = join(root, dirname(product.versionFile), 'CHANGELOG.md')
    if (!existsSync(changelog)) {
      throw new UserError(
        3,
        `у продукта ${product.id} нет CHANGELOG.md рядом с ${product.versionFile}`,
      )
    }
    const bumped = bumpVersion(root, bump, product.versionFile)
    const version = bumped.to
    runGit(root, ['add', '-A'])
    runGit(root, ['commit', '-m', `chore: release ${product.id}-v${version}`])

    const last = lastProductVersion(root, product.tagPrefix)
    if (last !== null && compareSemver(version, last) <= 0) {
      throw new UserError(
        2,
        `версия ${version} не новее последнего тега ${product.tagPrefix}${last}`,
      )
    }
    const tag = `${product.tagPrefix}${version}`

    runGit(root, ['checkout', main])
    runGit(root, ['merge', '--no-ff', releaseBranch, '-m', `release ${tag}`])
    commit = runGit(root, ['rev-parse', 'HEAD'])
    if (!tagRelease(root, version, commit, product.tagPrefix)) {
      throw new UserError(2, `тег ${tag} уже существует`)
    }
    runGit(root, ['branch', '-D', releaseBranch])

    try {
      runGit(root, ['checkout', dev])
      // Продукт пришёл на release-ветку из dev, поэтому main→dev даёт
      // add/add на файлах продукта. Для продукта выигрывает выпущенная main.
      runGit(root, ['merge', '--no-ff', '-X', 'theirs', main, '-m', `merge ${tag}`])
    } catch (error) {
      try {
        runGit(root, ['merge', '--abort'])
      } catch {
        /* не merge */
      }
      try {
        runGit(root, ['checkout', original])
      } catch {
        /* ветку вернуть не удалось */
      }
      const detail = error instanceof Error ? error.message : String(error)
      throw new UserError(2, `main выпущен ${tag}, но ${dev} не обновлён: ${detail}`)
    }
    runGit(root, ['checkout', original])

    appendEvent(db, {
      type: 'product.released',
      actor,
      subject: product.id,
      after: { tag, version, commit },
      note: tag,
      basis: authority,
    })
    if (options.noReview) {
      appendEvent(db, {
        type: 'product.release.review_waived',
        actor,
        subject: product.id,
        after: { tag, commit },
        note: reason,
        basis: authority,
      })
    }

    return { product, version, tag, commit }
  } catch (error) {
    if (commit === '') {
      try {
        runGit(root, ['merge', '--abort'])
      } catch {
        /* не merge */
      }
      try {
        runGit(root, ['checkout', original])
      } catch {
        /* ветку вернуть не удалось */
      }
      if (branchExists(root, releaseBranch)) {
        try {
          runGit(root, ['branch', '-D', releaseBranch])
        } catch {
          /* ветку удалить не удалось */
        }
      }
    }
    throw error
  }
}
