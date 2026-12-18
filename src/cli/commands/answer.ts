import type { DatabaseSync } from 'node:sqlite'
import { runSession, type SessionContext } from '../../core/session.ts'
import { answer, openQuestions } from '../../core/discussion.ts'
import { resumeAfterAnswer } from '../../core/lifecycle.ts'
import { numberFlag, stringFlag, type ParsedArgs } from '../args.ts'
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
      throw new UserError(3, 'использование: board answer UI-1 "ответ" --as <исполнитель>')
    }

    const actor = actorFlag(args, 'board answer UI-1 "ответ" --as <исполнитель>')
    const reply = answer(db, {
      cardId,
      actor,
      questionId: resolveQuestion(db, cardId, numberFlag(args, 'question')),
      text,
    })
    // Ответ на последний открытый вопрос снимает блокировку карточки (§4.1).
    resumeAfterAnswer(db, cardId, actor)

    ok(
      reply,
      `${reply.cardId} · ответ #${reply.id} на вопрос #${reply.answerTo}: ${reply.text}`,
    )
    return 0
  }
}

/** Без --question отвечаем единственному открытому вопросу; иначе просим номер. */
function resolveQuestion(
  db: DatabaseSync,
  cardId: string,
  explicit: number | undefined,
): number {
  if (explicit !== undefined) return explicit

  const open = openQuestions(db, cardId)
  if (open.length === 0) {
    throw new UserError(3, `у карточки ${cardId} открытых вопросов нет`)
  }
  if (open.length > 1) {
    throw new UserError(
      3,
      `у карточки ${cardId} несколько открытых вопросов: укажите --question <id>`,
    )
  }
  return open[0]!.id
}
