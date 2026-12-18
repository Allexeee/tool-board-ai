import { getCard } from '../../core/cards.ts'
import { finishCard } from '../../core/lifecycle.ts'
import { modelContext, resolveRunReviewMode } from '../../core/review-policy.ts'
import { getRun } from '../../core/runs.ts'
import { runSession, type SessionContext } from '../../core/session.ts'
import { boolFlag, stringFlag, type ParsedArgs } from '../args.ts'
import { authorityFlags } from '../authority.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

export const session = true

export default async function command(args: ParsedArgs) {
  return runSession(args, (ctx) => execute(args, ctx))
}

async function execute(args: ParsedArgs, ctx: SessionContext) {
  const { db, project, settings, root } = ctx
  const id = args.positionals[0]
  const { actor, basis } = authorityFlags(
    args,
    'board finish UI-1 --as developer --summary «...»',
  )
  if (!id) {
    throw new UserError(3, 'использование: board finish UI-1 --as developer --summary «...» [--no-review --on-instruction «…»]')
  }

  const existing = getCard(db, id)
  if (!existing) throw new UserError(3, `карточка ${id} не найдена`)
  const run = existing.runId ? getRun(db, existing.runId) : null
  const resolvedMode = run?.reviewMode ?? resolveRunReviewMode({
    settings,
    context: modelContext(process.env),
  }).mode
  const forceReview = run !== null && resolvedMode !== 'none' && resolvedMode !== 'auto'

  const card = finishCard(db, {
    id,
    actor,
    summary: stringFlag(args, 'summary') ?? '',
    root: project.root,
    noMerge: boolFlag(args, 'no-merge'),
    mergeCommit: stringFlag(args, 'merge-commit'),
    noReview: boolFlag(args, 'no-review'),
    basis,
    forceReview,
  })
  ctx.markMutated()
  const state =
    card.status === 'review'
      ? 'Ждёт финального ревью'
      : card.status === 'acceptance'
        ? 'ТРЕБУЕТ ПРИЕМКИ'
        : 'Закрыта'
  ok(card, `${card.id} ${state}: ${card.title}`)
  return 0
}
