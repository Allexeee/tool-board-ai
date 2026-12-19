import {
  addToRun,
  dropFromRun,
  getActiveRun,
  listRunCards,
  listRuns,
  nextCard,
  noteRun,
  reclaimExpired,
  releaseRun,
  suggestVariantRuns,
} from '../../core/runs.ts'
import { getCard } from '../../core/cards.ts'
import { runSession, type SessionContext } from '../../core/session.ts'
import { RUN_VARIANTS } from '../../core/tags.ts'
import type { Run } from '../../core/types.ts'
import * as workflow from '../../core/workflow.ts'
import {
  boolFlag,
  numberFlag,
  stringFlag,
  stringsFlag,
  type ParsedArgs,
} from '../args.ts'
import { actorFlag, instructionFlag } from '../authority.ts'
import { UserError } from '../errors.ts'
import { fail, ok } from '../output.ts'

const USAGE =
  'использование: board run start --as developer --cards UI-1,UI-2 | --suggest 1; ' +
  'run add|drop UI-1 --as developer; run next --as developer; ' +
  'run end --as developer [--review|--no-review]; run release RUN-1 --reason "..."; ' +
  'run note RUN-1 --text "итоги прохода" --as reviewer; run list'

export const session = true

export default async function command(args: ParsedArgs) {
  return runSession(args, (ctx) => execute(args, ctx))
}

async function execute(args: ParsedArgs, ctx: SessionContext) {
  const { db, project } = ctx

  // Любая команда забега снимает просроченные lease (§8.5).
  reclaimExpired(db)

  const actorOf = (args: ParsedArgs): string => {
    const actor = stringFlag(args, 'as')
    if (!actor) throw new UserError(3, 'нужен --as <исполнитель>')
    return actor
  }

  const cardArgument = (args: ParsedArgs, usage: string): string => {
    const id = args.positionals[0]
    if (!id) throw new UserError(3, `использование: ${usage}`)
    return id
  }

  const start = (args: ParsedArgs): number => {
    const executorId = actorOf(args)
    const cardFlags = stringsFlag(args, 'cards')
      .flatMap((value) => value.split(','))
      .map((id) => id.trim())
      .filter(Boolean)
    const suggest = args.flags['suggest'] === undefined ? undefined : numberFlag(args, 'suggest')

    if ((cardFlags.length === 0) === (suggest === undefined)) {
      throw new UserError(3, 'укажите одно из: --cards UI-1,UI-2 или --suggest 1')
    }

    let cardIds: string[]
    if (suggest !== undefined) {
      if (suggest < 1) throw new UserError(3, '--suggest — целое число от 1')
      const variant = RUN_VARIANTS[suggest - 1]
      if (!variant) throw new UserError(3, '--suggest — 1 (new), 2 (improve) или 3 (review)')
      const suggestion = suggestVariantRuns(db, executorId).find(
        (run) => run.tag === variant.tag,
      )
      if (!suggestion) fail(1, `вариант ${variant.label} пуст: подходящих карточек нет`)
      cardIds = suggestion.cards.map((card) => card.id)
    } else {
      cardIds = cardFlags
    }

    const run = workflow.startRun(db, project.root, {
      executorId,
      cardIds,
      review: boolFlag(args, 'review'),
      noReview: boolFlag(args, 'no-review'),
    })
    ok(run, `${run.id} · ${run.executorId} · ${cardIds.join(', ')}`)
    return 0
  }

  const add = (args: ParsedArgs): number => {
    const executorId = actorOf(args)
    const cardId = cardArgument(args, 'board run add UI-12 --as developer')
    addToRun(db, { executorId, cardId, actor: executorId })

    const run = getActiveRun(db, executorId)!
    const card = getCard(db, cardId)!
    ok({ run, card }, `${card.id} добавлена в ${run.id}`)
    return 0
  }

  const drop = (args: ParsedArgs): number => {
    const executorId = actorOf(args)
    const cardId = cardArgument(args, 'board run drop UI-12 --as developer')
    dropFromRun(db, { executorId, cardId, actor: executorId })

    const run = getActiveRun(db, executorId)!
    const card = getCard(db, cardId)!
    ok({ run, card }, `${card.id} снята с ${run.id}: снова ${card.status}`)
    return 0
  }

  const next = (args: ParsedArgs): number => {
    const executorId = actorOf(args)
    const card = nextCard(db, { executorId })
    if (!card) {
      const run = getActiveRun(db, executorId)
      fail(
        1,
        run
          ? `в забеге ${run.id} нет доступных карточек`
          : `у исполнителя ${executorId} нет активного забега`,
      )
    }
    ok(card, `${card.id} · ${card.title}`)
    return 0
  }

  const end = (args: ParsedArgs): number => {
    const executorId = actorOf(args)
    const run = getActiveRun(db, executorId)
    if (!run) {
      throw new UserError(3, `у исполнителя ${executorId} нет активного забега`)
    }

    const count = listRunCards(db, run.id).length
    const strictBoolean = (name: string): boolean => {
      const value = args.flags[name]
      if (value === undefined) return false
      if (value === true) return true
      throw new UserError(3, `флаг --${name} не принимает значение`)
    }
    const reviewFlag = strictBoolean('review')
    const noReviewFlag = strictBoolean('no-review')
    if (reviewFlag && noReviewFlag) {
      throw new UserError(3, 'укажите только один флаг: --review или --no-review')
    }

    const result = workflow.endRun(db, project.root, {
      executorId,
      review: reviewFlag,
      noReview: noReviewFlag,
    })
    const reviewCards = result.reviewCards
    const human = [
      `${result.run.id} закрыт · карточек ${count}`,
      result.run.review
        ? `ревью: ${result.reviewMode} · карточек на ревью: ${reviewCards}`
        : 'ревью после забега выключено',
    ].join('\n')
    ok({ ...result.run, reviewCards, reviewReason: result.reviewReason }, human)
    ctx.markMutated()
    return 0
  }

  const release = (args: ParsedArgs): number => {
    const runId = cardArgument(args, 'board run release RUN-1 --reason "..."')
    const reason = stringFlag(args, 'reason')
    if (reason === undefined) {
      throw new UserError(3, 'нужна причина снятия забега: --reason «...»')
    }

    const released = releaseRun(db, {
      runId,
      actor: actorFlag(args, 'board run release RUN-1 --as <исполнитель> --on-instruction «…» --reason "..."'),
      basis: instructionFlag(args),
      reason,
    })
    ok(released, `${released.id} снят · причина: ${released.note}`)
    return 0
  }

  const list = (): number => {
    const runs = listRuns(db).map((run) => ({
      ...run,
      cards: listRunCards(db, run.id),
    }))
    ok(runs, runs.length === 0 ? 'забегов нет' : runs.map(formatRun).join('\n'))
    return 0
  }

  const note = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) throw new UserError(3, 'использование: board run note RUN-1 --text "..." --as <исполнитель>')
    const text = stringFlag(args, 'text')
    if (!text) throw new UserError(3, 'нужен текст итогов: --text «...»')
    const updated = noteRun(db, {
      runId: id,
      text,
      actor: actorFlag(args, 'board run note RUN-1 --text "..." --as <исполнитель>'),
    })
    ok(updated, `${updated.id} · итоги записаны`)
    return 0
  }

  if (args.sub === 'start') return start(args)
  if (args.sub === 'add') return add(args)
  if (args.sub === 'drop') return drop(args)
  if (args.sub === 'next') return next(args)
  if (args.sub === 'end') return end(args)
  if (args.sub === 'release') return release(args)
  if (args.sub === 'note') return note(args)
  if (args.sub === 'list') return list()
  throw new UserError(3, USAGE)
}

function formatRun(run: Run & { cards: Array<{ cardId: string }> }): string {
  const cards = run.cards.length === 0 ? '—' : run.cards.map((card) => card.cardId).join(', ')
  return `  ${run.id.padEnd(7)} ${run.status.padEnd(14)} ${run.executorId.padEnd(12)} ${cards}`
}
