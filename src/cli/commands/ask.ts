import { ask } from '../../core/discussion.ts'
import { runSession, type SessionContext } from '../../core/session.ts'
import { blockCard } from '../../core/lifecycle.ts'
import { boolFlag, stringFlag, type ParsedArgs } from '../args.ts'
import { actorFlag } from '../authority.ts'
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
    const cardId = args.positionals[0]
    const text = args.positionals.slice(1).join(' ')
    if (!cardId || !text) {
      throw new UserError(3, 'использование: board ask UI-1 "вопрос" --as developer [--block]')
    }

    const actor = actorFlag(args, 'board ask UI-1 "вопрос" --as <исполнитель> [--block]')
    const question = ask(db, {
      cardId,
      author: actor,
      text,
    })
    // --block остаётся синонимом ask + block --question: ждём ответа на вопрос.
    if (boolFlag(args, 'block')) {
      blockCard(db, { id: cardId, actor, question: true })
    }
    ok(
      question,
      `${question.cardId} · вопрос #${question.id} задан: ${question.text} (спрашивает ${question.author})`,
    )
    return 0
  }
}
