import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../cli/errors.ts'
import { recalculateAcceptance } from './acceptance.ts'
import { createCard, editCard as editCardDomain, getCard, type CardPatch } from './cards.ts'
import { tx } from './db.ts'
import type { Basis } from './events.ts'
import {
  applyShapeFile,
  approveCard as approveCardDomain,
  finishCard as finishCardDomain,
  shapeCard as shapeCardDomain,
  submitCard as submitCardDomain,
  takeCard as takeCardDomain,
  type ShapeFile,
} from './lifecycle.ts'
import { insertIntoQueue, reorderQueue } from './queue.ts'
import { submitVerdict as submitVerdictDomain, waiveReview, type SubmitVerdictInput } from './review.ts'
import {
  effectiveReviewerModel,
  modelContext,
  profileRunMode,
  resolveReviewProfile,
  resolveRunReviewMode,
  resolveSpecReviewMode,
  reviewReopensLimit,
  type ModelContext,
  type ReviewResolution,
  type ResolvedReviewProfile,
} from './review-policy.ts'
import { endRun as endRunDomain, getActiveRun, getRun, isLightRun, listRunCards, startRun as startRunDomain } from './runs.ts'
import { readSettings, type BoardSettings } from './settings.ts'
import { recordSpecReview as recordSpecReviewDomain, type SpecReviewGate } from './spec-review.ts'
import type { Card, Review, Run, RunReviewMode } from './types.ts'

export interface CardReviewInfo {
  gate: SpecReviewGate
  resolution: ReviewResolution
}

function policyContext(root: string): { settings: BoardSettings; context: ModelContext } {
  return { settings: readSettings(root), context: modelContext(process.env) }
}

function requireCard(db: DatabaseSync, id: string): Card {
  const card = getCard(db, id)
  if (!card) throw new UserError(3, `карточка ${id} не найдена`)
  return card
}

function requireNoReviewReason(reason: string | undefined): string {
  if (!reason) throw new UserError(3, '--no-review требует --reason «почему без ревью»')
  return reason
}

function reviewDefault(profile: ResolvedReviewProfile, effectiveNeedsMerge: boolean): boolean {
  return profile.profile.card === 'always'
    ? true
    : profile.profile.card === 'never'
      ? false
      : effectiveNeedsMerge
}

function autoAcceptance(
  db: DatabaseSync,
  root: string,
  settings: BoardSettings,
  card: Card,
): Card {
  return recalculateAcceptance(db, root, card, settings)
}

/** Разрешение spec review и gate для карточки; читает настройки и model context. */
export function cardReviewInfo(root: string, card: Pick<Card, 'body' | 'acceptance'>): CardReviewInfo {
  const { settings, context } = policyContext(root)
  const resolution = resolveSpecReviewMode({
    settings,
    specLength: card.body.length + card.acceptance.length,
    specText: `${card.body}\n${card.acceptance}`,
    context,
  })
  return {
    gate: { mode: resolution.mode, reviewerModel: resolution.reviewerModel },
    resolution,
  }
}

export interface AddCardInput {
  group: string
  title: string
  body?: string
  acceptance?: string[]
  tags?: string[]
  skill: string
  actor: string
  importance?: number
  urgency?: number
  scope?: string[]
  note?: string
  needsMerge?: boolean
  review?: boolean
  noReviewReason?: string
  instruction?: Basis | null
  ownerAcceptance?: boolean
}

/** Создать карточку: профиль ревью, waiver, очередь и автоприёмка — в одном месте. */
export function addCard(db: DatabaseSync, root: string, input: AddCardInput): Card {
  const { settings, context } = policyContext(root)
  const profile = resolveReviewProfile(settings, context)
  const effectiveNeedsMerge = input.needsMerge ?? (input.skill !== 'owner' && settings.git)
  const defaultReview = reviewDefault(profile, effectiveNeedsMerge)
  const patch: CardPatch = {}
  if (input.importance !== undefined) patch.importance = input.importance
  if (input.urgency !== undefined) patch.urgency = input.urgency
  if (input.scope !== undefined) patch.scope = input.scope
  if (input.ownerAcceptance !== undefined) {
    patch.ownerAcceptance = input.ownerAcceptance
    patch.ownerAcceptanceManual = true
  }
  if (input.needsMerge !== undefined) patch.needsMerge = input.needsMerge
  if (input.note !== undefined) patch.note = input.note

  let waiverReason: string | null = null
  let waiverBasis: Basis | undefined
  if (input.review === undefined) {
    if (defaultReview) patch.reviewRequired = true
    else if (profile.profile.card === 'never' && effectiveNeedsMerge) {
      waiverReason = `профиль ${profile.name}`
      waiverBasis = { kind: 'standing-rule', text: waiverReason }
    }
  } else if (input.review === false && effectiveNeedsMerge) {
    waiverReason = requireNoReviewReason(input.noReviewReason)
    waiverBasis = input.instruction ?? undefined
    patch.reviewRequired = false
  } else {
    patch.reviewRequired = input.review
  }

  return tx(db, () => {
    const card = createCard(db, {
      group: input.group,
      title: input.title,
      body: input.body,
      acceptance: input.acceptance,
      tags: input.tags,
      skill: input.skill,
      author: input.actor,
      needsMerge: settings.git ? undefined : false,
    })
    if (Object.keys(patch).length > 0) {
      editCardDomain(db, { id: card.id, actor: input.actor, patch })
    }
    if (waiverReason) {
      waiveReview(db, {
        cardId: card.id,
        actor: input.actor,
        reason: waiverReason,
        basis: waiverBasis,
      })
    }
    insertIntoQueue(db, card.id, { bubble: true })
    let applied = getCard(db, card.id)!
    if (input.ownerAcceptance === undefined) {
      applied = autoAcceptance(db, root, settings, applied)
    }
    return applied
  })
}

export interface EditCardInput {
  id: string
  actor: string
  title?: string
  body?: string
  acceptance?: string[]
  skill?: string
  importance?: number
  urgency?: number
  needsMerge?: boolean
  review?: boolean
  noReviewReason?: string
  instruction?: Basis | null
  ownerAcceptance?: boolean
  needsConfirmation?: boolean
  scope?: string[]
  tags?: string[]
  clearTags?: boolean
  note?: string
}

/** Изменить карточку: профиль ревью, waiver, очередь и автоприёмка. */
export function editCard(db: DatabaseSync, root: string, input: EditCardInput): Card {
  const existing = requireCard(db, input.id)
  const { settings, context } = policyContext(root)
  const profile = resolveReviewProfile(settings, context)
  const patch: CardPatch = {}
  if (input.title !== undefined) patch.title = input.title
  if (input.body !== undefined) patch.body = input.body
  if (input.acceptance !== undefined) patch.acceptance = input.acceptance
  if (input.skill !== undefined) patch.skill = input.skill
  if (input.importance !== undefined) patch.importance = input.importance
  if (input.urgency !== undefined) patch.urgency = input.urgency
  if (input.ownerAcceptance !== undefined) {
    patch.ownerAcceptance = input.ownerAcceptance
    patch.ownerAcceptanceManual = true
  }
  if (input.needsConfirmation !== undefined) patch.needsConfirmation = input.needsConfirmation
  if (input.scope !== undefined) patch.scope = input.scope
  if (input.tags !== undefined) patch.tags = input.tags
  if (input.clearTags === true) patch.tags = []
  if (input.note !== undefined) patch.note = input.note

  const effectiveNeedsMerge = input.needsMerge ?? existing.needsMerge
  const defaultReview = reviewDefault(profile, effectiveNeedsMerge)
  let waiverReason: string | null = null
  let waiverBasis: Basis | undefined
  if (input.review === undefined) {
    if (input.needsMerge !== undefined) {
      patch.reviewRequired = defaultReview
      if (!defaultReview && profile.profile.card === 'never' && effectiveNeedsMerge) {
        waiverReason = `профиль ${profile.name}`
        waiverBasis = { kind: 'standing-rule', text: waiverReason }
      }
    }
  } else if (input.review === false && effectiveNeedsMerge) {
    waiverReason = requireNoReviewReason(input.noReviewReason)
    waiverBasis = input.instruction ?? undefined
    patch.reviewRequired = false
  } else {
    patch.reviewRequired = input.review
  }
  if (input.needsMerge !== undefined) patch.needsMerge = input.needsMerge

  if (Object.keys(patch).length === 0) {
    throw new UserError(3, 'нечего менять: укажите хотя бы одно поле карточки')
  }

  return tx(db, () => {
    const card = editCardDomain(db, { id: input.id, actor: input.actor, patch })
    if (patch.skill !== undefined && patch.skill.trim() !== existing.skill) {
      reorderQueue(db)
    }
    if (waiverReason) {
      waiveReview(db, {
        cardId: card.id,
        actor: input.actor,
        reason: waiverReason,
        basis: waiverBasis,
      })
    }
    return input.ownerAcceptance === undefined
      ? autoAcceptance(db, root, settings, card)
      : card
  })
}

export interface ShapeCardInput {
  id: string
  actor: string
  file?: ShapeFile
  tags?: string[]
}

/** Разбор карточки: shape-file, теги и автоприёмка одной транзакцией. */
export function shapeCard(
  db: DatabaseSync,
  root: string,
  input: ShapeCardInput,
): { card: Card; newCards: Card[] } {
  const { settings } = policyContext(root)
  const tags = input.tags ?? []
  return tx(db, () => {
    const shaped = shapeCardDomain(db, { id: input.id, actor: input.actor })
    const applied = input.file
      ? applyShapeFile(db, { id: input.id, actor: input.actor, file: input.file })
      : { card: shaped, newCards: [] as Card[] }
    if (tags.length > 0) {
      applied.card = editCardDomain(db, { id: input.id, actor: input.actor, patch: { tags } })
    }
    applied.card = autoAcceptance(db, root, settings, applied.card)
    return applied
  })
}

export interface CardTagInput {
  id: string
  actor: string
  action: 'add' | 'remove'
  tag: string
}

/** Добавить/снять тег и пересчитать приёмку; no-op остаётся прежним. */
export function changeCardTag(
  db: DatabaseSync,
  root: string,
  input: CardTagInput,
): { card: Card; changed: boolean } {
  const card = requireCard(db, input.id)
  if (input.action === 'add' && card.tags.includes(input.tag)) {
    return { card, changed: false }
  }
  if (input.action === 'remove' && !card.tags.includes(input.tag)) {
    return { card, changed: false }
  }
  const { settings } = policyContext(root)
  const tags =
    input.action === 'add'
      ? [...card.tags, input.tag]
      : card.tags.filter((name) => name !== input.tag)
  const updated = tx(db, () => {
    const edited = editCardDomain(db, { id: input.id, actor: input.actor, patch: { tags } })
    return autoAcceptance(db, root, settings, edited)
  })
  return { card: updated, changed: true }
}

export interface SubmitCardInput {
  id: string
  actor: string
  noDecisions?: boolean
}

/** Отправить карточку с spec-гейтом, разрешённым из настроек и модели. */
export function submitCard(db: DatabaseSync, root: string, input: SubmitCardInput): Card {
  const existing = requireCard(db, input.id)
  const { gate } = cardReviewInfo(root, existing)
  return submitCardDomain(db, {
    id: input.id,
    actor: input.actor,
    noDecisions: input.noDecisions,
    requiredSpecReview: gate,
  })
}

export interface ApproveCardInput {
  id: string
  actor: string
  basis?: Basis | null
}

export function approveCard(db: DatabaseSync, root: string, input: ApproveCardInput): Card {
  const existing = requireCard(db, input.id)
  const { gate } = cardReviewInfo(root, existing)
  return approveCardDomain(db, {
    id: input.id,
    actor: input.actor,
    basis: input.basis,
    requiredSpecReview: gate,
  })
}

export interface RecordSpecReviewInput {
  id: string
  reviewer: string
  mode: 'self' | 'subagent'
  verdict: 'done' | 'reopen'
  note?: string
}

export function recordSpecReview(
  db: DatabaseSync,
  root: string,
  input: RecordSpecReviewInput,
): Review {
  const card = requireCard(db, input.id)
  const { gate } = cardReviewInfo(root, card)
  if (gate.mode === 'subagent' && input.mode !== 'subagent') {
    throw new UserError(2, `spec review для ${input.id} требует субагента`)
  }
  if (gate.mode === 'subagent' && gate.reviewerModel === null) {
    throw new UserError(2, 'reviewer.model не задан: board setup --reviewer-model или выберите self')
  }
  return recordSpecReviewDomain(db, {
    cardId: input.id,
    reviewer: input.reviewer,
    mode: input.mode,
    verdict: input.verdict,
    note: input.note,
  })
}

export interface TakeCardInput {
  id: string
  actor: string
  noPlan?: boolean
}

export function takeCard(db: DatabaseSync, root: string, input: TakeCardInput): Card {
  const existing = getCard(db, input.id)
  const { settings, context } = policyContext(root)
  const resolution = resolveSpecReviewMode({
    settings,
    specLength: (existing?.body.length ?? 0) + (existing?.acceptance.length ?? 0),
    specText: existing ? `${existing.body}\n${existing.acceptance}` : '',
    context,
  })
  return takeCardDomain(db, {
    id: input.id,
    actor: input.actor,
    root,
    noPlan: input.noPlan,
    requiredSpecReview: { mode: resolution.mode, reviewerModel: resolution.reviewerModel },
  })
}

export interface FinishCardInput {
  id: string
  actor: string
  summary: string
  noMerge?: boolean
  mergeCommit?: string
  noReview?: boolean
  basis?: Basis | null
}

export function finishCard(db: DatabaseSync, root: string, input: FinishCardInput): Card {
  const existing = requireCard(db, input.id)
  const run = existing.runId ? getRun(db, existing.runId) : null
  const { settings, context } = policyContext(root)
  const resolvedMode =
    run?.reviewMode ?? resolveRunReviewMode({ settings, context }).mode
  const forceReview = run !== null && resolvedMode !== 'none' && resolvedMode !== 'auto'
  return finishCardDomain(db, {
    ...input,
    root,
    forceReview,
  })
}

export interface StartRunInput {
  executorId: string
  cardIds: string[]
  review?: boolean
  noReview?: boolean
}

export function startRun(db: DatabaseSync, root: string, input: StartRunInput): Run {
  const { settings, context } = policyContext(root)
  let reviewMode: RunReviewMode = profileRunMode(settings, context)
  if (input.noReview === true) {
    reviewMode = 'none'
  } else if (input.review === true) {
    reviewMode = effectiveReviewerModel(settings, context) ? 'subagent' : 'self'
  }
  return startRunDomain(db, {
    executorId: input.executorId,
    cardIds: input.cardIds,
    actor: input.executorId,
    reviewMode,
  })
}

export interface EndRunInput {
  executorId: string
  review?: boolean
  noReview?: boolean
}

export interface EndRunResult {
  run: Run
  reviewMode: RunReviewMode
  reviewReason: string
  reviewCards: number
}

export function endRun(db: DatabaseSync, root: string, input: EndRunInput): EndRunResult {
  const { settings, context } = policyContext(root)
  const run = getActiveRun(db, input.executorId)
  if (!run) {
    throw new UserError(3, `у исполнителя ${input.executorId} нет активного забега`)
  }
  let reviewMode: RunReviewMode
  let reviewReason: string
  if (input.noReview === true) {
    reviewMode = 'none'
    reviewReason = 'explicit'
  } else if (input.review === true) {
    const forced = {
      ...settings,
      runReview: {
        mode: settings.runReview.mode === 'none' ? ('auto' as const) : settings.runReview.mode,
      },
    }
    const resolution = resolveRunReviewMode({ settings: forced, context })
    reviewMode = resolution.mode
    reviewReason = resolution.reason
  } else {
    const resolution = resolveRunReviewMode({ settings, context })
    reviewMode = run.reviewMode ?? resolution.mode
    reviewReason = run.reviewMode ? 'explicit' : resolution.reason
  }
  if (reviewMode === 'auto') {
    reviewMode = isLightRun(db, run, root) ? 'self' : 'subagent'
    reviewReason = reviewMode === 'self' ? 'light-run' : 'heavy-run'
    if (reviewMode === 'subagent' && effectiveReviewerModel(settings, context) === null) {
      reviewMode = 'self'
    }
  }
  if (reviewMode === 'subagent' && effectiveReviewerModel(settings, context) === null) {
    throw new UserError(
      2,
      'run review требует субагента, но reviewer.model не задан: board setup --reviewer-model или выберите self',
    )
  }
  const ended = endRunDomain(db, {
    executorId: input.executorId,
    actor: input.executorId,
    reviewMode,
  })
  const reviewCards = listRunCards(db, run.id).filter(
    (row) => row.status === 'review' || getCard(db, row.cardId)?.status === 'review',
  ).length
  return { run: ended, reviewMode, reviewReason, reviewCards }
}

export type SubmitVerdictWorkflowInput = Omit<SubmitVerdictInput, 'reopensLimit' | 'mode'> & {
  mode?: 'self' | 'subagent'
}

export function submitVerdict(
  db: DatabaseSync,
  root: string,
  input: SubmitVerdictWorkflowInput,
): { card: Card; findings: Card[] } {
  const { settings, context } = policyContext(root)
  const card = getCard(db, input.cardId)
  const run = card?.runId ? getRun(db, card.runId) : null
  const mode =
    input.mode ??
    (run?.reviewMode === 'self' || run?.reviewMode === 'subagent' ? run.reviewMode : undefined)
  return submitVerdictDomain(db, {
    ...input,
    mode,
    reopensLimit: reviewReopensLimit(settings, context),
  })
}
