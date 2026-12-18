import { getCard } from '../../core/cards.ts'
import { runSession, type SessionContext } from '../../core/session.ts'
import { takeCard } from '../../core/lifecycle.ts'
import { modelContext, resolveSpecReviewMode } from '../../core/review-policy.ts'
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
    if (!id || !actor) {
      throw new UserError(3, 'использование: board take UI-1 --as developer')
    }

    // Тот же spec-гейт, что у submit: promotion запроса его не обходит.
    const existing = getCard(db, id)
    const resolution = resolveSpecReviewMode({
      settings: ctx.settings,
      specLength: (existing?.body.length ?? 0) + (existing?.acceptance.length ?? 0),
      specText: existing ? `${existing.body}\n${existing.acceptance}` : '',
      context: modelContext(process.env),
    })

    const card = takeCard(db, {
      id,
      actor,
      root: project.root,
      noPlan: boolFlag(args, 'no-plan'),
      requiredSpecReview: {
        mode: resolution.mode,
        reviewerModel: resolution.reviewerModel,
      },
    })
    const state = card.phase === 'request' ? 'в разборе' : 'в работе'
    ok(card, `${card.id} ${state}: ${card.title}${card.branch ? ` · ветка ${card.branch}` : ''}`)
    return 0
  }
}
