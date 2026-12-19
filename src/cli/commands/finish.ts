import { runSession, type SessionContext } from '../../core/session.ts'
import * as workflow from '../../core/workflow.ts'
import { boolFlag, stringFlag, type ParsedArgs } from '../args.ts'
import { authorityFlags } from '../authority.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

export const session = true

export default async function command(args: ParsedArgs) {
  return runSession(args, (ctx) => execute(args, ctx))
}

async function execute(args: ParsedArgs, ctx: SessionContext) {
  const { db, project } = ctx
  const id = args.positionals[0]
  const { actor, basis } = authorityFlags(
    args,
    'board finish UI-1 --as developer --summary «...»',
  )
  if (!id) {
    throw new UserError(3, 'использование: board finish UI-1 --as developer --summary «...» [--no-review --on-instruction «…»]')
  }

  const card = workflow.finishCard(db, project.root, {
    id,
    actor,
    summary: stringFlag(args, 'summary') ?? '',
    noMerge: boolFlag(args, 'no-merge'),
    mergeCommit: stringFlag(args, 'merge-commit'),
    noReview: boolFlag(args, 'no-review'),
    basis,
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
