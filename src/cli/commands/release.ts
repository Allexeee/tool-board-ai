import { openDb } from '../../core/db.ts'
import { findProject } from '../../core/project.ts'
import { release } from '../../core/release.ts'
import { releaseProduct } from '../../core/product-release.ts'
import type { BumpKind } from '../../core/version.ts'
import type { Card } from '../../core/types.ts'
import { boolFlag, packageSelectors, stringFlag, type ParsedArgs } from '../args.ts'
import { authorityFlags } from '../authority.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

export default async function command(args: ParsedArgs) {
  const project = findProject(process.cwd())
  if (!project) throw new UserError(3, 'проект не найден: выполните board init')
  const db = openDb(project.dbPath)

  try {
    const { actor, basis } = authorityFlags(
      args,
      'board release --as <исполнитель> --on-instruction «…»',
    )
    const product = stringFlag(args, 'product')?.trim()
    const bumpRaw = stringFlag(args, 'bump')?.trim()
    if (bumpRaw !== undefined && !['patch', 'minor', 'major'].includes(bumpRaw)) {
      throw new UserError(3, '--bump: patch, minor или major')
    }
    if (product !== undefined && product !== '') {
      if (stringFlag(args, 'package') !== undefined || boolFlag(args, 'all')) {
        throw new UserError(3, '--product не сочетается с --package и --all')
      }
      const result = releaseProduct(db, project.root, actor, product, {
        bump: bumpRaw as BumpKind | undefined,
        noReview: boolFlag(args, 'no-review'),
        reason: stringFlag(args, 'reason'),
      }, basis)
      ok(result, formatProductRelease(result))
      return 0
    }
    if (bumpRaw !== undefined) {
      throw new UserError(3, '--bump используется только с --product')
    }
    const result = release(db, project.root, actor, {
      noReview: boolFlag(args, 'no-review'),
      reason: stringFlag(args, 'reason'),
      package: packageSelectors(args),
      all: boolFlag(args, 'all'),
    }, basis)
    ok(result, formatRelease(result))
    return 0
  } finally {
    db.close()
  }
}

function formatProductRelease(result: {
  product: { id: string }
  version: string
  tag: string
  commit: string
}): string {
  return `продукт ${result.product.id} · ${result.tag} · main ← release/${result.product.id}: ${result.commit}`
}

function formatRelease(result: { commit: string; cards: Card[]; reviewWaived: boolean }): string {
  const lines = [`main ← dev: ${result.commit}`]
  if (result.reviewWaived) lines.push('  ревью пропущено владельцем')
  if (result.cards.length === 0) {
    lines.push('  карточек в main нет')
  } else {
    for (const card of result.cards) lines.push(`  ${card.id}  ${card.title}`)
  }
  return lines.join('\n')
}
