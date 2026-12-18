import { blockCard } from '../../core/lifecycle.ts'
import { runSession, type SessionContext } from '../../core/session.ts'
import { boolFlag, stringFlag, type ParsedArgs } from '../args.ts'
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
    const question = boolFlag(args, 'question')
    const reason = stringFlag(args, 'reason') ?? stringFlag(args, 'note')
    if (!id || !actor || (!question && !reason)) {
      throw new UserError(
        3,
        'использование: board block UI-1 --as developer (--question | --reason "внешнее событие")',
      )
    }

    const card = blockCard(db, { id, actor, question, reason })
    const causes = [
      card.waitAnswer ? 'ответ' : null,
      card.waitExternal ? `внешнее: ${card.waitingNote ?? reason}` : null,
    ].filter(Boolean)
    ok(card, `${card.id} ждёт: ${causes.join(' · ')}`)
    return 0
  }
}
