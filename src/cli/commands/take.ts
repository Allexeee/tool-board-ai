import { runSession, type SessionContext } from '../../core/session.ts'
import * as workflow from '../../core/workflow.ts'
import { boolFlag, stringFlag, type ParsedArgs } from '../args.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

export const session = true

export default async function command(args: ParsedArgs) {
  return runSession(args, (ctx) => execute(args, ctx))
}

async function execute(args: ParsedArgs, ctx: SessionContext) {
  const { db, project } = ctx
  const id = args.positionals[0]
  const actor = stringFlag(args, 'as')
  if (!id || !actor) {
    throw new UserError(3, 'использование: board take UI-1 --as developer')
  }

  const card = workflow.takeCard(db, project.root, {
    id,
    actor,
    noPlan: boolFlag(args, 'no-plan'),
  })
  const state = card.phase === 'request' ? 'в разборе' : 'в работе'
  ok(card, `${card.id} ${state}: ${card.title}${card.branch ? ` · ветка ${card.branch}` : ''}`)
  return 0
}
