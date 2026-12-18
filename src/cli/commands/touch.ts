import { touchCard } from '../../core/lifecycle.ts'
import { runSession, type SessionContext } from '../../core/session.ts'
import { stringFlag, type ParsedArgs } from '../args.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

export const session = true

export default async function command(args: ParsedArgs) {
  return runSession(args, (ctx) => execute(args, ctx))
}

async function execute(args: ParsedArgs, ctx: SessionContext) {
  const project = ctx.project
  const db = ctx.db

  {
    const id = args.positionals[0]
    const actor = stringFlag(args, 'as')
    if (!id || !actor) {
      throw new UserError(3, 'использование: board touch UI-1 --as developer')
    }

    const card = touchCard(db, { id, actor })
    ok(card, `${card.id} · аренда продлена до ${card.leaseUntil}`)
    return 0
  }
}
