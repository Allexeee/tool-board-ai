import type { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { getCard, listCards, resolveCardId, type CardFilter } from '../../core/cards.ts'
import { addDep, isSatisfied, listDeps, removeDep } from '../../core/deps.ts'
import { listDiscussion, type Discussion } from '../../core/discussion.ts'
import { listEvents, type EventRecord } from '../../core/events.ts'
import {
  acceptCard,
  rejectAcceptance,
  amendCard,
  cancelCard,
  deferCard,
  freezeCard,
  unfreezeCard,
  addScope,
  ownerDone,
  rejectCard,
  reopenCard,
  resumeCard,
  rollbackCard,
  type ShapeFile,
} from '../../core/lifecycle.ts'
import { formatBasis } from '../../core/authority.ts'
import { listGroups, normalizeGroupPrefix } from '../../core/groups.ts'
import { addRef, listRefs, removeRef, type Ref } from '../../core/refs.ts'
import { runSession, type SessionContext } from '../../core/session.ts'
import { assertKnownTags } from '../../core/tags.ts'
import { latestSpecReview, listReviews } from '../../core/spec-review.ts'
import * as workflow from '../../core/workflow.ts'
import {
  addStep,
  doneStep,
  listSteps,
  removeStep,
  stepProgress,
  type Step,
} from '../../core/steps.ts'
import type { Card, CardPhase, CardStatus } from '../../core/types.ts'
import { boolFlag, numberFlag, stringFlag, stringsFlag, type ParsedArgs } from '../args.ts'
import { actorFlag, authorityFlags, instructionFlag } from '../authority.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

export const session = true

export default async function command(args: ParsedArgs) {
  return runSession(args, (ctx) => execute(args, ctx))
}

async function execute(args: ParsedArgs, ctx: SessionContext) {
  const { db, project } = ctx

  const add = (args: ParsedArgs): number => {
    const groups = listGroups(db)
    const known = groups.map((item) => item.prefix)
    const groupFlag = stringFlag(args, 'group')
    const newGroup = boolFlag(args, 'new-group')

    let group: string
    if (!groupFlag) {
      // Пока областей нет, общий префикс — CARD.
      if (groups.length > 0) {
        throw new UserError(
          3,
          `нужен --group: в проекте уже есть ${known.join(', ')}; новая область — --group <P> --new-group`,
        )
      }
      group = 'CARD'
    } else {
      group = normalizeGroupPrefix(groupFlag)
      // Первый префикс в пустом проекте — это и есть определение области.
      if (!known.includes(group) && !newGroup && groups.length > 0) {
        throw new UserError(
          3,
          `префикс ${group} не заведён: есть ${known.join(', ')}; если это новая область — --new-group`,
        )
      }
    }

    const title = stringFlag(args, 'title')
    if (!title) throw new UserError(3, 'нужен --title «короткое название»')
    const skill = stringFlag(args, 'skill')
    if (!skill) throw new UserError(3, 'нужен --skill dev')

    // Оценки валидируются до создания: ошибка ввода не должна оставлять карточку.
    const importance = numberFlag(args, 'importance')
    if (importance !== undefined && (importance < 1 || importance > 5)) {
      throw new UserError(3, 'важность — целое число от 1 до 5')
    }
    const urgency = numberFlag(args, 'urgency')
    if (urgency !== undefined && (urgency < 1 || urgency > 5)) {
      throw new UserError(3, 'срочность — целое число от 1 до 5')
    }

    const actor = actorFlag(args, 'board card add <P> <title> --skill dev --as <исполнитель>')
    const scope = stringsFlag(args, 'scope')
    const created = workflow.addCard(db, project.root, {
      group,
      title,
      body: stringFlag(args, 'spec') ?? stringFlag(args, 'body'),
      acceptance: stringsFlag(args, 'acceptance'),
      tags: assertKnownTags(db, stringsFlag(args, 'tag')),
      skill,
      actor,
      importance,
      urgency,
      scope: scope.length > 0 ? scope : undefined,
      note: stringFlag(args, 'note'),
      needsMerge: switchFlag(args, 'needs-merge', 'no-needs-merge'),
      review: switchFlag(args, 'review', 'no-review'),
      noReviewReason: stringFlag(args, 'reason'),
      instruction: instructionFlag(args),
      ownerAcceptance: switchFlag(args, 'owner-acceptance', 'no-owner-acceptance'),
    })
    ok(created, `${created.id} создана: ${created.title}`)
    return 0
  }

  const list = (args: ParsedArgs): number => {
    const filter: CardFilter = {}
    if (boolFlag(args, 'acceptance-only')) filter.acceptance = true
    const phases = splitFlag(args, 'phase')
    if (phases.length > 0) filter.phase = phases as CardPhase[]
    const statuses = splitFlag(args, 'status')
    if (statuses.length > 0) filter.status = statuses as CardStatus[]

    const skill = stringFlag(args, 'skill')
    if (skill !== undefined) filter.skill = skill
    const holder = stringFlag(args, 'holder')
    if (holder !== undefined) filter.holder = holder
    const group = stringFlag(args, 'group')
    if (group !== undefined) filter.group = group

    const all = listCards(db, filter)
    const visible =
      statuses.length === 0 && !boolFlag(args, 'all')
        ? all.filter((card) => card.status !== 'frozen')
        : all
    const limit = numberFlag(args, 'limit')
    const cards = limit !== undefined && limit >= 0 ? visible.slice(0, limit) : visible
    ok(cards, cards.length === 0 ? 'карточек нет' : formatList(cards))
    return 0
  }

  const requireCard = (id: string | undefined, usage: string) => {
    if (!id) throw new UserError(3, `использование: ${usage}`)
    const card = getCard(db, id)
    if (!card) throw new UserError(3, `карточка ${id} не найдена`)
    return card
  }

  const tag = (args: ParsedArgs): number => {
    const [action, rawId, rawTag] = args.positionals
    const card = requireCard(rawId, 'board card tag add|remove|list <ID> [тег]')
    if (action === 'list') {
      ok(card.tags, card.tags.length > 0 ? card.tags.join(', ') : 'тегов нет')
      return 0
    }
    if (action !== 'add' && action !== 'remove') {
      throw new UserError(3, 'использование: board card tag add|remove|list <ID> [тег]')
    }
    const name = assertKnownTags(db, [rawTag ?? ''])[0]
    const actor = actorFlag(args, 'board card tag add|remove <ID> <тег> --as <исполнитель>')
    const result = workflow.changeCardTag(db, project.root, {
      id: card.id,
      actor,
      action,
      tag: name,
    })
    if (!result.changed) {
      ok(card, `${card.id}: ${action === 'add' ? 'тег' : 'тега'} ${name} ${action === 'add' ? 'уже стоит' : 'нет'}`)
      return 0
    }
    ok(result.card, `${result.card.id}: ${action === 'add' ? '+' : '−'} ${name}`)
    return 0
  }

  const show = (args: ParsedArgs): number => {
    const rawId = args.positionals[0]
    if (!rawId) throw new UserError(3, 'использование: board card show UI-1')
    const card = requireCard(resolveCardId(db, rawId) ?? rawId, 'board card show UI-1')
    const steps = listSteps(db, card.id)
    const { resolution } = workflow.cardReviewInfo(project.root, card)
    // События — только по запросу: в каждом полный снимок before/after.
    const withEvents = args.flags['events'] === true
    const limit = numberFlag(args, 'limit') ?? 5
    if (limit < 0) throw new UserError(3, '--limit — целое число от 0')
    const events = withEvents ? listEvents(db, card.id).slice(-limit) : null
    const detail = {
      ...card,
      spec: card.body,
      plan: steps,
      specReview: {
        mode: resolution.mode,
        reason: resolution.reason,
        reviewerModel: resolution.reviewerModel,
      },
      specReviewLatest: latestSpecReview(db, card.id),
      reviews: listReviews(db, card.id),
      refs: listRefs(db, card.id),
      deps: listDeps(db, card.id),
      discussion: listDiscussion(db, card.id),
      ...(events ? { events } : {}),
    }

    ok(
      detail,
      formatCard(
        db,
        card,
        detail.deps,
        detail.plan,
        detail.refs,
        detail.discussion,
        detail.events ?? [],
      ),
    )
    return 0
  }

  const edit = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) throw new UserError(3, 'использование: board card edit UI-1 --title «...»')
    const actor = actorFlag(args, 'board card edit UI-1 --as <исполнитель>')

    const updated = workflow.editCard(db, project.root, {
      id,
      actor,
      title: stringFlag(args, 'title'),
      body: stringFlag(args, 'spec') ?? stringFlag(args, 'body'),
      acceptance:
        args.flags['acceptance'] !== undefined ? stringsFlag(args, 'acceptance') : undefined,
      skill: stringFlag(args, 'skill'),
      importance: numberFlag(args, 'importance'),
      urgency: numberFlag(args, 'urgency'),
      needsMerge: switchFlag(args, 'needs-merge', 'no-needs-merge'),
      review: switchFlag(args, 'review', 'no-review'),
      noReviewReason: stringFlag(args, 'reason'),
      instruction: instructionFlag(args),
      ownerAcceptance: switchFlag(args, 'owner-acceptance', 'no-owner-acceptance'),
      needsConfirmation: switchFlag(args, 'needs-confirmation', 'no-needs-confirmation'),
      scope: args.flags['scope'] !== undefined ? stringsFlag(args, 'scope') : undefined,
      tags:
        args.flags.tag !== undefined
          ? assertKnownTags(db, stringsFlag(args, 'tag'))
          : undefined,
      clearTags: args.flags['clear-tags'] !== undefined,
      note: stringFlag(args, 'note'),
    })
    ok(updated, `${updated.id} изменена: ${updated.title}`)
    return 0
  }

  const accept = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) throw new UserError(3, 'использование: board card accept UI-1 --as <исполнитель> [--on-instruction «…»] [--note "..."] | --reject --reason "..."')
    const { actor, basis } = authorityFlags(
      args,
      'board card accept UI-1 --as <исполнитель> --on-instruction «…»',
    )
    if (boolFlag(args, 'reject')) {
      const reason = stringFlag(args, 'reason')
      if (!reason) throw new UserError(3, 'отклонение требует --reason «почему»')
      const card = rejectAcceptance(db, { id, actor, reason, basis })
      ok(card, `${card.id} отклонена: ${reason}`)
      return 0
    }
    const card = acceptCard(db, { id, actor, note: stringFlag(args, 'note'), basis })
    ok(card, `${card.id} принята`)
    return 0
  }

  const step = (args: ParsedArgs): number => {
    const action = args.positionals[0]
    const card = requireCard(
      args.positionals[1],
      'использование: board card step add|done|remove|list UI-1 ...',
    )
    const actor =
      action === 'list'
        ? undefined
        : actorFlag(args, 'board card step add|done|remove UI-1 ... --as <исполнитель>')

    if (action === 'add') {
      const text = args.positionals.slice(2).join(' ')
      if (!text) {
        throw new UserError(3, 'использование: board card step add UI-1 "текст шага"')
      }
      const created = addStep(db, { cardId: card.id, text, actor })
      ok(created, `${card.id} · шаг ${created.seq} добавлен: ${created.text}`)
      return 0
    }

    if (action === 'done') {
      const updated = doneStep(db, {
        cardId: card.id,
        seq: positiveNumber(args.positionals[2], 'номер шага'),
        actor,
      })
      ok(
        updated,
        `${card.id} · шаг ${updated.seq} ${updated.done ? 'отмечен' : 'снова открыт'}: ${updated.text}`,
      )
      return 0
    }

    if (action === 'remove') {
      const removed = removeStep(db, {
        cardId: card.id,
        seq: positiveNumber(args.positionals[2], 'номер шага'),
        actor,
      })
      ok(removed, `${card.id} · шаг ${removed.seq} удалён: ${removed.text}`)
      return 0
    }

    if (action === 'list') {
      const steps = listSteps(db, card.id)
      ok(steps, formatSteps(steps, stepProgress(db, card.id)))
      return 0
    }

    throw new UserError(3, 'использование: board card step add|done|remove|list UI-1 ...')
  }

  const ref = (args: ParsedArgs): number => {
    const action = args.positionals[0]
    const card = requireCard(
      args.positionals[1],
      'использование: board card ref add|remove|list UI-1 ...',
    )
    const actor =
      action === 'list'
        ? undefined
        : actorFlag(args, 'board card ref add|remove UI-1 ... --as <исполнитель>')

    if (action === 'add') {
      const kind = stringFlag(args, 'kind')
      if (!kind) throw new UserError(3, 'нужен --kind link|doc|spec')
      const value = stringFlag(args, 'value')
      if (!value) throw new UserError(3, 'нужен --value «ссылка или путь»')

      const added = addRef(db, {
        cardId: card.id,
        kind: kind as Ref['kind'],
        value,
        title: stringFlag(args, 'title'),
        actor,
      })
      ok(added, `${card.id} · ссылка #${added.id} добавлена: ${added.kind} ${added.value}`)
      return 0
    }

    if (action === 'remove') {
      const removed = removeRef(db, {
        cardId: card.id,
        id: positiveNumber(args.positionals[2], 'номер ссылки'),
        actor,
      })
      ok(removed, `${card.id} · ссылка #${removed.id} удалена: ${removed.value}`)
      return 0
    }

    if (action === 'list') {
      const refs = listRefs(db, card.id)
      ok(refs, formatRefs(refs))
      return 0
    }

    throw new UserError(3, 'использование: board card ref add|remove|list UI-1 ...')
  }

  const dep = (args: ParsedArgs): number => {
    const action = args.positionals[0]
    const card = requireCard(
      args.positionals[1],
      'использование: board card dep add|remove|list UI-1 UI-5',
    )
    const actor =
      action === 'list'
        ? undefined
        : actorFlag(args, 'board card dep add|remove UI-1 UI-5 --as <исполнитель>')
    const reason = stringFlag(args, 'reason')

    if (action === 'add' || action === 'remove') {
      const other = args.positionals[2]
      if (!other) {
        throw new UserError(3, `использование: board card dep ${action} ${card.id} UI-5`)
      }

      if (action === 'add') {
        addDep(db, card.id, other, actor, reason)
        ok({ from: card.id, to: other }, `${card.id} теперь зависит от ${other}`)
      } else {
        removeDep(db, card.id, other, actor, reason)
        ok({ from: card.id, to: other }, `${card.id} больше не зависит от ${other}`)
      }
      return 0
    }

    if (action === 'list') {
      const deps = listDeps(db, card.id)
      ok(deps, formatDeps(db, deps))
      return 0
    }

    throw new UserError(3, 'использование: board card dep add|remove|list UI-1 UI-5')
  }

  const shape = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) {
      throw new UserError(3, 'использование: board card shape UI-1 --as developer [--from card.json]')
    }
    const actor = stringFlag(args, 'as')
    if (!actor) throw new UserError(3, 'нужен --as <исполнитель>')

    // Разбираем и проверяем файл до любых изменений: невалидный JSON или
    // новая карточка без группы оставляют карточку в покое.
    const from = stringFlag(args, 'from')
    const file = from ? parseShapeFile(from) : undefined
    const tags = assertKnownTags(db, stringsFlag(args, 'tag'))
    if (file?.tags) assertKnownTags(db, file.tags)
    for (const item of file?.new_cards ?? []) {
      if (item.tags) assertKnownTags(db, item.tags)
    }

    // shape + apply — одна транзакция: ошибка внутри applyShapeFile
    // откатывает и переход в shaping.
    const result = workflow.shapeCard(db, project.root, {
      id,
      actor,
      file,
      tags,
    })

    if (file) {
      const created = result.newCards.length > 0
        ? `; создано: ${result.newCards.map((item) => item.id).join(', ')}`
        : ''
      ok(result, `${result.card.id} разобрана из ${from}${created}`)
      return 0
    }

    ok(result.card, `${result.card.id} в разборе: ${result.card.title}`)
    return 0
  }

  const submit = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) throw new UserError(3, 'использование: board card submit UI-1 --as developer')
    const actor = stringFlag(args, 'as')
    if (!actor) throw new UserError(3, 'нужен --as <исполнитель>')

    const noDecisions = boolFlag(args, 'no-decisions')
    const card = workflow.submitCard(db, project.root, { id, actor, noDecisions })
    ok(
      card,
      noDecisions
        ? `${card.id} в очереди сразу: решений владельца нет`
        : `${card.id} ТРЕБУЕТ ПОДТВЕРЖДЕНИЯ: ${card.title}`,
    )
    return 0
  }

  const specReview = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) {
      throw new UserError(
        3,
        'использование: board card spec-review UI-1 --as developer --mode self|subagent --verdict done|reopen',
      )
    }
    const actor = stringFlag(args, 'as')
    if (!actor) throw new UserError(3, 'нужен --as <ревьюер>')
    const mode = stringFlag(args, 'mode')
    if (mode !== 'self' && mode !== 'subagent') {
      throw new UserError(3, 'нужен --mode self|subagent')
    }
    const verdict = stringFlag(args, 'verdict')
    if (verdict !== 'done' && verdict !== 'reopen') {
      throw new UserError(3, 'нужен --verdict done|reopen')
    }

    const review = workflow.recordSpecReview(db, project.root, {
      id,
      reviewer: actor,
      mode,
      verdict,
      note: stringFlag(args, 'note'),
    })
    ok(review, `${id} spec review: ${verdict} (${mode})`)
    return 0
  }

  const approve = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) throw new UserError(3, 'использование: board card approve UI-1 --as <исполнитель> --on-instruction «…»')
    requireCard(id, 'board card approve UI-1')

    const { actor, basis } = authorityFlags(
      args,
      'board card approve UI-1 --as <исполнитель> --on-instruction «…»',
    )
    const card = workflow.approveCard(db, project.root, { id, actor, basis })
    ok(card, `${card.id} утверждена: ${card.status}`)
    return 0
  }

  const reject = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) throw new UserError(3, 'использование: board card reject UI-1 --reason «...»')

    const { actor, basis } = authorityFlags(
      args,
      'board card reject UI-1 --as <исполнитель> --on-instruction «…» --reason «...»',
    )
    const card = rejectCard(db, {
      id,
      actor,
      basis,
      reason: stringFlag(args, 'reason') ?? '',
    })
    ok(card, `${card.id} отклонена: ${card.status}`)
    return 0
  }

  const amend = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) {
      throw new UserError(3, 'использование: board card amend UI-1 --as developer --reason «...»')
    }
    const actor = stringFlag(args, 'as')
    if (!actor) throw new UserError(3, 'нужен --as <исполнитель>')
    const reason = stringFlag(args, 'reason')
    if (!reason) throw new UserError(3, 'нужна причина: --reason «...»')

    const card = amendCard(db, { id, actor, reason })
    ok(card, `${card.id} снова в разборе: spec_rev ${card.specRev}`)
    return 0
  }

  const done = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) throw new UserError(3, 'использование: board card done UI-9 --summary «...»')

    const { actor, basis } = authorityFlags(
      args,
      'board card done UI-9 --as <исполнитель> --on-instruction «…» --summary «...»',
    )
    const card = ownerDone(db, {
      id,
      actor,
      basis,
      summary: stringFlag(args, 'summary') ?? '',
    })
    ok(card, `${card.id} закрыта: ${card.title}`)
    return 0
  }

  const cancel = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) {
      throw new UserError(
        3,
        'использование: board card cancel UI-1 --reason «...» [--waive-dependents] --as ...',
      )
    }

    const { actor, basis } = authorityFlags(
      args,
      'board card cancel UI-1 --as <исполнитель> --reason «...»',
    )
    const card = cancelCard(db, {
      id,
      actor,
      basis,
      reason: stringFlag(args, 'reason') ?? '',
      waiveDeps: boolFlag(args, 'waive-dependents'),
      root: project.root,
    })
    ok(card, `${card.id} отменена: ${card.title}`)
    return 0
  }

  const reopen = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) throw new UserError(3, 'использование: board card reopen UI-1 --reason «...» [--defect]')

    const { actor, basis } = authorityFlags(
      args,
      'board card reopen UI-1 --as <исполнитель> --reason «...»',
    )
    const card = reopenCard(db, {
      id,
      actor,
      basis,
      reason: stringFlag(args, 'reason') ?? '',
      root: project.root,
      defect: boolFlag(args, 'defect'),
    })
    ok(card, `${card.id} переоткрыта: попытка ${card.attempt}`)
    return 0
  }

  const freeze = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) throw new UserError(3, 'использование: board card freeze UI-1 --reason «...» --as ...')
    const { actor, basis } = authorityFlags(
      args,
      'board card freeze UI-1 --reason «...» --as <исполнитель> --on-instruction «…»',
    )
    const card = freezeCard(db, {
      id,
      actor,
      basis,
      reason: stringFlag(args, 'reason') ?? '',
      root: project.root,
    })
    ok(card, `${card.id} заморожена: код исключён из релиза`)
    return 0
  }

  const unfreeze = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) throw new UserError(3, 'использование: board card unfreeze UI-1 --as ...')
    const { actor, basis } = authorityFlags(
      args,
      'board card unfreeze UI-1 --as <исполнитель> --on-instruction «…»',
    )
    const card = unfreezeCard(db, { id, actor, basis, root: project.root })
    ok(card, `${card.id} разморожена: ${card.status}`)
    return 0
  }

  const rollback = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) {
      throw new UserError(
        3,
        'использование: board card rollback UI-1 --reason «...» --as <исполнитель>',
      )
    }
    const { actor, basis } = authorityFlags(
      args,
      'board card rollback UI-1 --reason «...» --as <исполнитель> [--on-instruction «…»]',
    )
    const card = rollbackCard(db, {
      id,
      actor,
      basis,
      reason: stringFlag(args, 'reason') ?? '',
      root: project.root,
    })
    ok(card, `${card.id} возвращена в работу: dev очищен, ветка обновлена`)
    return 0
  }

  const verdict = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) {
      throw new UserError(
        3,
        'использование: board card verdict UI-1 --done|--reopen --note «...» --as reviewer-1',
      )
    }
    const done = boolFlag(args, 'done')
    const reopened = boolFlag(args, 'reopen')
    if (done === reopened) {
      throw new UserError(3, 'укажите ровно одно: --done или --reopen')
    }
    const reviewer = stringFlag(args, 'as')
    if (!reviewer) throw new UserError(3, 'нужен --as <ревьюер>')
    const planCompliance = stringFlag(args, 'plan')
    if (planCompliance !== 'done' && planCompliance !== 'failed') {
      throw new UserError(3, 'нужен --plan done|failed')
    }
    const acceptance = stringFlag(args, 'acceptance')
    if (acceptance !== undefined && acceptance !== 'done' && acceptance !== 'failed') {
      throw new UserError(3, '--acceptance done|failed')
    }
    const requestedMode = stringFlag(args, 'mode')
    if (requestedMode !== undefined && requestedMode !== 'self' && requestedMode !== 'subagent') {
      throw new UserError(3, '--mode self|subagent')
    }

    const result = workflow.submitVerdict(db, project.root, {
      cardId: id,
      reviewer,
      actor: reviewer,
      basis: instructionFlag(args),
      verdict: done ? 'done' : 'reopen',
      note: stringFlag(args, 'note') ?? '',
      planCompliance,
      acceptance: acceptance as 'done' | 'failed' | undefined,
      mode: requestedMode as 'self' | 'subagent' | undefined,
    })
    ok(result, `${id} ${result.card.status} · plan ${planCompliance}`)
    return 0
  }

  const scope = (args: ParsedArgs): number => {
    const action = args.positionals[0]
    const usage = 'использование: board card scope add UI-1 src/x.ts [src/y.ts] --as <исполнитель>'
    if (action !== 'add') throw new UserError(3, usage)
    const card = requireCard(args.positionals[1], usage)
    const paths = args.positionals.slice(2)
    if (paths.length === 0) throw new UserError(3, 'нужен хотя бы один путь')
    const updated = addScope(db, {
      id: card.id,
      actor: actorFlag(args, usage),
      paths,
    })
    ok(updated, `${updated.id} · scope: ${updated.scope.join(', ')}`)
    return 0
  }

  const defer = (args: ParsedArgs): number => {
    const card = requireCard(
      args.positionals[0],
      'использование: board card defer UI-1 --as <исполнитель>',
    )
    const updated = deferCard(db, {
      id: card.id,
      actor: actorFlag(args, 'board card defer UI-1 --as <исполнитель>'),
      note: stringFlag(args, 'note'),
    })
    ok(updated, `${updated.id} отложена: ${updated.title}`)
    return 0
  }

  const resume = (args: ParsedArgs): number => {
    const card = requireCard(
      args.positionals[0],
      'использование: board card resume UI-1 --as <исполнитель>',
    )
    const updated = resumeCard(db, {
      id: card.id,
      actor: actorFlag(args, 'board card resume UI-1 --as <исполнитель>'),
    })
    ok(updated, `${updated.id} возвращена: ${updated.status}`)
    return 0
  }

  if (args.sub === 'add') return add(args)
  if (args.sub === 'list') return list(args)
  if (args.sub === 'show') return show(args)
  if (args.sub === 'edit') return edit(args)
  if (args.sub === 'step') return step(args)
  if (args.sub === 'ref') return ref(args)
  if (args.sub === 'dep') return dep(args)
  if (args.sub === 'shape') return shape(args)
  if (args.sub === 'submit') return submit(args)
  if (args.sub === 'spec-review') return specReview(args)
  if (args.sub === 'approve') return approve(args)
  if (args.sub === 'amend') return amend(args)
  if (args.sub === 'reject') return reject(args)
  if (args.sub === 'verdict') return verdict(args)
  if (args.sub === 'done') return done(args)
  if (args.sub === 'cancel') return cancel(args)
  if (args.sub === 'reopen') return reopen(args)
  if (args.sub === 'freeze') return freeze(args)
  if (args.sub === 'unfreeze') return unfreeze(args)
  if (args.sub === 'rollback') return rollback(args)
  if (args.sub === 'defer') return defer(args)
  if (args.sub === 'scope') return scope(args)
  if (args.sub === 'resume') return resume(args)
  if (args.sub === 'tag') return tag(args)
  if (args.sub === 'accept') return accept(args)
  throw new UserError(
    3,
    'использование: board card add|list|show|edit|step|ref|dep|shape|submit|spec-review|approve|amend|reject|verdict|done|cancel|reopen|freeze|unfreeze|rollback|defer|resume|scope|tag|accept',
  )
}

function splitFlag(args: ParsedArgs, name: string): string[] {
  return stringsFlag(args, name)
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean)
}

/** Читает и разбирает JSON пакетного разбора §10.1; ошибка — код 3. */
function parseShapeFile(path: string): ShapeFile {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    throw new UserError(3, `файл ${path} не найден`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new UserError(3, `файл ${path}: невалидный JSON`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new UserError(3, `файл ${path}: ожидался объект JSON`)
  }
  if ('steps' in parsed) {
    throw new UserError(3, `файл ${path}: steps пишутся при take, не при shape`)
  }

  const file = parsed as ShapeFile
  // Минимальная проверка до изменения карточки: новая карточка без группы
  // не должна оставлять карточку в shaping.
  for (const item of file.new_cards ?? []) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new UserError(3, 'new_cards: каждая запись — объект')
    }
    if (typeof item.group !== 'string' || !item.group.trim()) {
      throw new UserError(3, 'у новой карточки нет группы')
    }
    if (typeof item.title !== 'string' || !item.title.trim()) {
      throw new UserError(3, `новая карточка в ${item.group}: нет title`)
    }
    for (const field of ['acceptance', 'scope', 'tags'] as const) {
      const value = item[field]
      if (value !== undefined && (!Array.isArray(value) || value.some((row) => typeof row !== 'string'))) {
        throw new UserError(3, `новая карточка ${item.key ?? item.group}: ${field} — массив строк`)
      }
    }
    for (const field of ['spec', 'body', 'skill'] as const) {
      const value = item[field]
      if (value !== undefined && typeof value !== 'string') {
        throw new UserError(3, `новая карточка ${item.key ?? item.group}: ${field} — строка`)
      }
    }
  }
  return file
}

/** Пара --x/--no-x: одновременный вызов — ошибка, иначе непонятно, что выбрали. */
function switchFlag(args: ParsedArgs, positive: string, negative: string): boolean | undefined {
  const yes = boolFlag(args, positive)
  const no = boolFlag(args, negative)
  if (yes && no) {
    throw new UserError(3, `--${positive} и --${negative} взаимоисключающие`)
  }
  if (yes) return true
  if (no) return false
  return undefined
}

function positiveNumber(raw: string | undefined, label: string): number {
  const value = Number(raw)
  if (raw === undefined || raw.trim() === '' || !Number.isInteger(value) || value < 1) {
    throw new UserError(3, `${label} — целое число от 1`)
  }
  return value
}

function value(text: string | number | null): string {
  return text === null || text === '' ? '—' : String(text)
}

function shortTime(iso: string): string {
  return iso.slice(0, 16).replace('T', ' ')
}

function formatCard(
  db: DatabaseSync,
  card: Card,
  deps: string[],
  steps: Step[],
  refs: Ref[],
  discussion: Discussion[],
  events: EventRecord[],
): string {
  const lines = [
    `${card.id} · ${card.title}`,
    `статус: ${card.status} · фаза: ${card.phase} · навык: ${value(card.skill)}`,
    `важность: ${value(card.importance)} · срочность: ${value(card.urgency)}`,
    `мерж: ${card.needsMerge ? 'да' : 'нет'} · ревью: ${card.reviewRequired ? 'да' : 'нет'} · приёмка владельца: ${card.ownerAcceptance ? 'да' : 'нет'}${card.ownerAcceptanceManual ? ' (вручную)' : ''}`,
    `scope: ${card.scope.length > 0 ? card.scope.join(', ') : '-'}`,
    `tags: ${card.tags.length > 0 ? card.tags.join(', ') : '-'}`,
  ]
  if (card.note !== null && card.note !== '') lines.push(`заметка: ${card.note}`)
  if (card.skipReason !== null && card.skipReason !== '') {
    lines.push(
      `пропуск: ${card.skipReason}${card.skippedAt === null ? '' : ` (${shortTime(card.skippedAt)})`}`,
    )
  }
  if (card.body !== '') lines.push('', card.body)
  if (card.acceptance !== '') {
    lines.push('', 'КРИТЕРИИ ПРИЁМКИ', ...card.acceptance.split('\n').map((line) => `  - ${line}`))
  }

  lines.push('', formatDeps(db, deps))
  lines.push('', formatSteps(steps, progressOf(steps)))
  lines.push('', formatRefs(refs))
  lines.push('', formatDiscussion(discussion))
  lines.push('', formatEvents(events))
  return lines.join('\n')
}

function formatDeps(db: DatabaseSync, deps: string[]): string {
  const lines = ['ЗАВИСИМОСТИ']
  if (deps.length === 0) lines.push('  зависимостей нет')
  for (const id of deps) {
    const card = getCard(db, id)
    if (!card) {
      lines.push(`  ${id} · не найдена`)
      continue
    }
    const satisfied = isSatisfied(db, id) ? 'закрыта' : 'не закрыта'
    lines.push(`  ${id} · ${card.status} · ${satisfied}`)
  }
  return lines.join('\n')
}

function progressOf(steps: Step[]): { done: number; total: number } {
  return { done: steps.filter((step) => step.done).length, total: steps.length }
}

function formatSteps(steps: Step[], progress: { done: number; total: number }): string {
  const lines = [`ШАГИ (${progress.done}/${progress.total})`]
  if (steps.length === 0) lines.push('  шагов нет')
  for (const step of steps) {
    lines.push(`  ${step.done ? '[x]' : '[ ]'} ${step.seq}. ${step.text}`)
  }
  return lines.join('\n')
}

function formatRefs(refs: Ref[]): string {
  const lines = ['ССЫЛКИ']
  if (refs.length === 0) lines.push('  ссылок нет')
  for (const ref of refs) {
    const title = ref.title === null ? '' : ` — ${ref.title}`
    lines.push(`  ${ref.id}. ${ref.kind} ${ref.value}${title}`)
  }
  return lines.join('\n')
}

function formatDiscussion(discussion: Discussion[]): string {
  const lines = ['ОБСУЖДЕНИЕ']
  if (discussion.length === 0) lines.push('  обсуждения нет')
  for (const item of discussion) {
    if (item.kind === 'answer') {
      lines.push(
        `  ответ #${item.id} → вопрос #${value(item.answerTo)} · ${item.author} · ${shortTime(item.createdAt)}`,
      )
    } else if (item.kind === 'question') {
      lines.push(
        `  вопрос #${item.id} · ${item.author} · ${shortTime(item.createdAt)} · ${item.status}`,
      )
    } else {
      lines.push(`  ${item.kind} #${item.id} · ${item.author} · ${shortTime(item.createdAt)}`)
    }
    lines.push(`      ${item.text}`)
  }
  return lines.join('\n')
}

function formatEvents(events: EventRecord[]): string {
  const lines = ['ЖУРНАЛ']
  if (events.length === 0) lines.push('  событий нет')
  for (const event of events) {
    const note = event.note === null ? '' : ` — ${event.note}`
    lines.push(`  ${shortTime(event.at)} ${event.type} ${event.actor} · ${basisLabel(event)}${note}`)
  }
  return lines.join('\n')
}

/** События, которые без основания означают действие владельца. */
const OWNER_EVENTS = new Set([
  'card.approved',
  'card.rejected',
  'card.accepted',
  'card.acceptance_rejected',
  'card.done',
  'card.review_waived',
  'release',
  'release.review_waived',
  'executor.added',
  'executor.updated',
  'executor.removed',
])

function beforeOf(raw: string | null): { status?: string; holder?: string | null } | null {
  if (raw === null) return null
  try {
    return JSON.parse(raw) as { status?: string; holder?: string | null }
  } catch {
    return null
  }
}

function isOwnerEvent(event: EventRecord): boolean {
  if (event.type === 'card.reopened') return beforeOf(event.before)?.status === 'done'
  if (event.type === 'card.cancelled') return beforeOf(event.before)?.holder !== event.actor
  return OWNER_EVENTS.has(event.type)
}

/** Основание в журнале: явное, владелец, «своё решение» или старый след без записи. */
function basisLabel(event: EventRecord): string {
  if (event.basis !== null) return formatBasis(event.basis)
  if (isOwnerEvent(event)) return 'основание не записано'
  if (event.actor === 'owner') return 'владелец'
  return 'своё решение'
}

function formatList(cards: Card[]): string {
  const rows = cards.map(
    (card) =>
      `${card.id.padEnd(8)} ${card.status.padEnd(12)} ${card.phase.padEnd(8)} ` +
      `${value(card.skill).padEnd(10)} ${card.title}`,
  )
  return [...rows, '', `всего: ${cards.length}`].join('\n')
}
