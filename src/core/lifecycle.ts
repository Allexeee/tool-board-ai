import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../cli/errors.ts'
import { createCard, editCard, getCard, type CardPatch } from './cards.ts'
import { nowIso } from './clock.ts'
import { tx } from './db.ts'
import {
  addDep,
  canResume,
  hasOpenQuestion,
  isSatisfied,
  listDependents,
  listDeps,
  manualWait,
  refreshReadiness,
  unmetDeps,
} from './deps.ts'
import { comment, openQuestions } from './discussion.ts'
import { appendEvent } from './events.ts'
import type { Basis } from './events.ts'
import { ownerBasis } from './authority.ts'
import { getExecutor } from './executors.ts'
import { withFileLock } from './lock.ts'
import { listSteps } from './steps.ts'
import { join } from 'node:path'
import {
  currentBranch,
  ensureWorktree,
  isAncestor,
  mergeCommitFor,
  mergeDevForResume,
  mergeToDev,
  outOfScope,
  refreshMergeState,
  restoreChangesOnDev,
  resolveBranches,
  revertCommit as revertSimple,
  revertMerge,
  runGit,
  startCardBranch,
  syncWithDev,
} from './git.ts'
import {
  bubbleAfterLeave,
  insertIntoQueue,
  reorderQueue,
} from './queue.ts'
import { addRef, type RefKind } from './refs.ts'
import { revalidateDependents } from './review.ts'
import { getActiveRun, listRunCards, requireStandaloneCard, RUN_LEASE_MS } from './runs.ts'
import { readSettings } from './settings.ts'
import { recalculateAcceptance } from './acceptance.ts'
import { assertSpecReview, type SpecReviewGate } from './spec-review.ts'
import type { Card, CardStatus, Run } from './types.ts'

/** Навык owner означает owner-карточку: владелец закрывает её одной командой. */
const OWNER = 'owner'

/** Разбор держит lease 30 минут на карточку (§8.5). */
const SHAPING_LEASE_MS = 30 * 60 * 1000

/** Статусы, из которых блокировка осмысленна: разбор и выполнение. */
const BLOCKABLE_REQUEST: readonly CardStatus[] = ['new', 'shaping']
const BLOCKABLE_TASK: readonly CardStatus[] = ['booked', 'in_progress']

/** Переоткрытие возвращает карточку в работу из ревью или done. */
const REOPENABLE: readonly CardStatus[] = ['review', 'acceptance', 'done']

/** Статусы задачи, которые можно заморозить: код либо не начат, либо уже влит. */
const FREEZABLE: readonly CardStatus[] = [
  'booked',
  'ready',
  'waiting',
  'review',
  'acceptance',
  'done',
]

/** Откат влитого merge обратно в рабочую ветку: после сдачи или заморозки. */
const ROLLBACKABLE: readonly CardStatus[] = ['review', 'acceptance', 'frozen']

/** Агент может переоткрыть ошибочно закрытую done-карточку только в этом окне. */
const DONE_REOPEN_WINDOW_MS = 12 * 60 * 60 * 1000

/** Amend меняет уже утверждённый spec; в работе и ревью сначала block/reopen. */
const AMENDABLE: readonly CardStatus[] = ['approval', 'ready', 'waiting']

/** Отложить можно всё, что не в работе; работающую карточку сначала block. */
const DEFERRABLE: readonly CardStatus[] = [
  'new',
  'shaping',
  'approval',
  'ready',
  'waiting',
  'booked',
]

/** Scope можно расширять у карточки в работе или готовой к ней. */
const SCOPABLE: readonly CardStatus[] = ['in_progress', 'booked', 'ready']

function requireCard(db: DatabaseSync, id: string): Card {
  const card = getCard(db, id)
  if (!card) throw new UserError(3, `карточка ${id} не найдена`)
  return card
}

/**
 * Владелец может отложить и вернуть любую карточку. Агент — только карточку
 * своего навыка, которую не держит другой исполнитель.
 */
function assertCanDefer(db: DatabaseSync, card: Card, actor: string): void {
  if (actor === 'owner') return
  const executor = getExecutor(db, actor)
  if (!executor || card.skill === null || !executor.skills.includes(card.skill)) {
    throw new UserError(
      3,
      `навык карточки ${card.id} (${card.skill ?? '—'}) не подходит исполнителю ${actor}`,
    )
  }
  if (card.holder !== null && card.holder !== actor) {
    throw new UserError(3, `карточку ${card.id} держит другой исполнитель: ${card.holder}`)
  }
}

function requireActor(raw: string | undefined): string {
  const actor = raw?.trim()
  if (!actor) throw new UserError(3, 'нужен --as <исполнитель>')
  return actor
}

function requireReason(raw: string | undefined): string {
  const reason = raw?.trim()
  if (!reason) throw new UserError(3, 'нужна причина: --reason «...»')
  return reason
}

function requireSummary(raw: string | undefined): string {
  const summary = raw?.trim()
  if (!summary) throw new UserError(3, 'нужен отчёт: --summary «что сделано»')
  return summary
}

function assertScore(raw: number | null, label: string): void {
  if (raw === null || !Number.isInteger(raw) || raw < 1 || raw > 5) {
    throw new UserError(3, `${label} — целое число от 1 до 5`)
  }
}

/**
 * Начало разбора: `new` или истёкший `shaping`. Карточка переходит в `shaping`,
 * держатель получает lease на 30 минут, `shaped_at` фиксирует начало разбора.
 */
export function shapeCard(db: DatabaseSync, input: { id: string; actor: string }): Card {
  return tx(db, () => {
    let card = requireCard(db, input.id)
    const actor = requireActor(input.actor)
    const now = new Date()
    const at = now.toISOString()

    if (card.status === 'shaping' && card.leaseUntil !== null && card.leaseUntil < at) {
      db.prepare(
        "update cards set status = 'new', holder = null, lease_until = null, updated_at = ? where id = ?",
      ).run(at, card.id)
      const expired = getCard(db, card.id)!
      appendEvent(db, {
        type: 'card.lease_expired',
        actor: 'system',
        subject: card.id,
        before: card,
        after: expired,
        note: at,
      })
      card = expired
    }

    if (card.status !== 'new') {
      throw new UserError(3, `карточка ${card.id} в статусе ${card.status}: разбирается только new`)
    }

    const leaseUntil = new Date(now.getTime() + SHAPING_LEASE_MS).toISOString()

    db.prepare(
      `update cards set phase = 'request', status = 'shaping', holder = ?, lease_until = ?,
       shaped_at = ?, updated_at = ? where id = ?`,
    ).run(actor, leaseUntil, at, at, card.id)

    const updated = getCard(db, card.id)!
    appendEvent(db, {
      type: 'card.shaped',
      actor,
      subject: card.id,
      before: card,
      after: updated,
    })
    return updated
  })
}

/**
 * Отправка на утверждение: только держатель. Карточка становится задачей в
 * `approval`. Оценки и scope проверяются здесь, чтобы owner-инварианты и
 * обязательный scope для `needs_merge` не проскочили мимо.
 */
export function submitCard(
  db: DatabaseSync,
  input: { id: string; actor: string; requiredSpecReview?: SpecReviewGate; noDecisions?: boolean },
): Card {
  return tx(db, () => {
    const card = requireCard(db, input.id)
    const actor = requireActor(input.actor)
    if (card.skill === OWNER && input.noDecisions !== true) {
      throw new UserError(3, `owner-карточку ${card.id} закрывает владелец, а не submit`)
    }
    if (card.holder !== actor) {
      throw new UserError(
        3,
        `карточку ${card.id} может отправить только держатель (сейчас: ${card.holder ?? '—'})`,
      )
    }
    if (!card.skill) throw new UserError(3, 'у карточки нет навыка: укажите --skill')
    assertScore(card.importance, 'важность')
    assertScore(card.urgency, 'срочность')
    if (card.skill === OWNER && card.needsMerge) {
      throw new UserError(3, 'owner-карточка не мержится: needs_merge должен быть false')
    }
    if (card.needsMerge && card.scope.length === 0) {
      throw new UserError(3, 'для needs_merge=true нужен непустой scope')
    }
    if (card.body.trim() === '') {
      throw new UserError(3, 'у карточки нет spec: заполните body/spec')
    }
    if (card.acceptance.trim() === '') {
      throw new UserError(3, 'у карточки нет критериев приёмки: добавьте acceptance')
    }

    assertSpecReview(
      db,
      card,
      input.requiredSpecReview ?? { mode: 'none', reviewerModel: null },
    )

    const at = nowIso()

    // Решений владельца нет — утверждение не нужно: карточка сразу в очередь.
    if (input.noDecisions === true) {
      const questions = openQuestions(db, card.id)
      if (questions.length > 0) {
        throw new UserError(
          3,
          `у карточки ${card.id} ${questions.length} открытых вопросов: сначала ответьте или снимите их`,
        )
      }
      if (card.skill === OWNER) {
        db.prepare(
          `update cards set phase = 'task', status = 'ready', needs_merge = 0, review_required = 0,
           needs_confirmation = 0, holder = null, lease_until = null, position = null,
           approved_at = ?, updated_at = ? where id = ?`,
        ).run(at, at, card.id)
      } else {
        db.prepare(
          `update cards set phase = 'task', status = 'waiting', holder = null, lease_until = null,
           needs_confirmation = 0, approved_at = ?, updated_at = ? where id = ?`,
        ).run(at, at, card.id)
        if (card.position === null) insertIntoQueue(db, card.id, { bubble: true })
        refreshReadiness(db)
      }
      const updated = getCard(db, card.id)!
      appendEvent(db, {
        type: 'card.approved',
        actor,
        subject: card.id,
        before: card,
        after: updated,
        note: 'авто: решений владельца нет',
        basis: { kind: 'standing-rule', text: 'решений владельца нет' },
      })
      return updated
    }

    db.prepare(
      `update cards set phase = 'task', status = 'approval', needs_confirmation = 1,
       holder = null, lease_until = null, updated_at = ? where id = ?`,
    ).run(at, card.id)

    const updated = getCard(db, card.id)!
    appendEvent(db, {
      type: 'card.submitted',
      actor,
      subject: card.id,
      before: card,
      after: updated,
    })
    return updated
  })
}

/**
 * Утверждение владельца. Обычная карточка встаёт в очередь и пересчитывает
 * готовность; owner-карточка становится `ready` без очереди, мержа и ревью.
 */
export function approveCard(
  db: DatabaseSync,
  input: { id: string; actor: string; requiredSpecReview?: SpecReviewGate; basis?: Basis | null },
): Card {
  return tx(db, () => {
    const card = requireCard(db, input.id)
    const actor = requireActor(input.actor)
    const basis = ownerBasis(actor, input.basis, 'утверждение карточки')
    if (card.status !== 'approval') {
      throw new UserError(3, `карточка ${card.id} не в approval: ${card.status}`)
    }

    assertSpecReview(
      db,
      card,
      input.requiredSpecReview ?? { mode: 'none', reviewerModel: null },
    )

    const at = nowIso()
    if (card.skill === OWNER) {
      db.prepare(
        `update cards set status = 'ready', needs_merge = 0, review_required = 0,
         needs_confirmation = 0, position = null, approved_at = ?, updated_at = ? where id = ?`,
      ).run(at, at, card.id)
    } else {
      db.prepare(
        `update cards set status = 'waiting', approved_at = ?, needs_confirmation = 0,
         updated_at = ? where id = ?`,
      ).run(at, at, card.id)
      if (card.position === null) insertIntoQueue(db, card.id, { bubble: true })
      refreshReadiness(db)
    }

    const updated = getCard(db, card.id)!
    appendEvent(db, {
      type: 'card.approved',
      actor,
      subject: card.id,
      before: card,
      after: updated,
      basis,
    })
    return updated
  })
}

/** Отказ владельца: карточка возвращается в `new`, содержимое сохраняется. */
export function rejectCard(
  db: DatabaseSync,
  input: { id: string; actor: string; reason: string; basis?: Basis | null },
): Card {
  return tx(db, () => {
    const card = requireCard(db, input.id)
    const actor = requireActor(input.actor)
    const basis = ownerBasis(actor, input.basis, 'отклонение карточки')
    if (card.status !== 'approval') {
      throw new UserError(3, `карточка ${card.id} не в approval: ${card.status}`)
    }
    const reason = requireReason(input.reason)

    const at = nowIso()
    db.prepare(
      `update cards set status = 'new', phase = 'request', holder = null, lease_until = null,
       approved_at = null, needs_confirmation = 1, spec_rev = spec_rev + 1,
       updated_at = ? where id = ?`,
    ).run(at, card.id)
    if (card.position === null) insertIntoQueue(db, card.id, { bubble: true, index: Number.MAX_SAFE_INTEGER })

    // Причина отказа остаётся в обсуждении, как требует §10.1.
    comment(db, { cardId: card.id, author: actor, text: reason })

    const updated = getCard(db, card.id)!
    appendEvent(db, {
      type: 'card.rejected',
      actor,
      subject: card.id,
      before: card,
      after: updated,
      note: reason,
      basis,
    })
    return updated
  })
}

/**
 * Изменение утверждённого spec: версия растёт, review сбрасывается, карточка
 * возвращается в shaping. В работе/ревью сначала block/reopen.
 */
export function amendCard(
  db: DatabaseSync,
  input: { id: string; actor: string; reason: string },
): Card {
  return tx(db, () => {
    const card = requireCard(db, input.id)
    const actor = requireActor(input.actor)
    const reason = requireReason(input.reason)
    if (!AMENDABLE.includes(card.status)) {
      throw new UserError(
        3,
        `карточку ${card.id} нельзя изменить из ${card.status}: сначала block или reopen`,
      )
    }
    if (openQuestions(db, card.id).length > 0) {
      throw new UserError(
        3,
        `у карточки ${card.id} есть открытые вопросы: сначала ответьте на них`,
      )
    }

    const now = new Date()
    const at = now.toISOString()
    if (card.skill === 'owner') {
      // Owner-карточку не держит shaping-lease: владелец сам решит, когда брать.
      db.prepare(
        `update cards set phase = 'request', status = 'new', holder = null, lease_until = null,
         approved_at = null, needs_confirmation = 1, spec_rev = spec_rev + 1, position = null,
         saved_position = null, shaped_at = null, updated_at = ? where id = ?`,
      ).run(at, card.id)
    } else {
      const leaseUntil = new Date(now.getTime() + SHAPING_LEASE_MS).toISOString()
      db.prepare(
        `update cards set phase = 'request', status = 'shaping', holder = ?, lease_until = ?,
         approved_at = null, needs_confirmation = 1, spec_rev = spec_rev + 1,
         saved_position = null, shaped_at = ?, updated_at = ? where id = ?`,
      ).run(actor, leaseUntil, at, at, card.id)
      // Возвращённый в разбор запрос остаётся на своём месте в общей очереди.
      if (card.position === null) insertIntoQueue(db, card.id, { bubble: true, index: Number.MAX_SAFE_INTEGER })
    }

    comment(db, {
      cardId: card.id,
      author: actor,
      text: `spec amendment: ${reason}`,
    })

    const updated = getCard(db, card.id)!
    appendEvent(db, {
      type: 'card.amended',
      actor,
      subject: card.id,
      before: card,
      after: updated,
      note: reason,
    })
    return updated
  })
}

/**
 * Владелец закрывает owner-карточку одной командой: `ready` → `done`.
 * Ни бронирования, ни git — owner-карточка не мержится.
 */
export function ownerDone(
  db: DatabaseSync,
  input: { id: string; actor: string; summary: string; basis?: Basis | null },
): Card {
  return tx(db, () => {
    const card = requireCard(db, input.id)
    const actor = requireActor(input.actor)
    const basis = ownerBasis(actor, input.basis, 'закрытие owner-карточки')
    if (card.skill !== OWNER) {
      throw new UserError(3, `карточка ${card.id} — не owner-карточка: её закрывает finish`)
    }
    if (card.status !== 'ready') {
      throw new UserError(3, `карточка ${card.id} не в ready: ${card.status}`)
    }
    const summary = requireSummary(input.summary)

    const at = nowIso()
    db.prepare(
      `update cards set status = 'done', done_at = ?, summary = ?, updated_at = ? where id = ?`,
    ).run(at, summary, at, card.id)

    refreshReadiness(db)

    const updated = getCard(db, card.id)!
    appendEvent(db, {
      type: 'card.done',
      actor,
      subject: card.id,
      before: card,
      after: updated,
      basis,
    })
    return updated
  })
}

/**
 * Ожидание вместо blocked. `question` требует открытый вопрос и держит карточку
 * до ответа на все; `reason` — внешнее событие с текстом. Обе причины могут
 * быть одновременно, в том числе у уже ждущей карточки. Карточка сохраняет
 * место, задачу снимает с забега, запрос оставляет в забеге.
 */
export function blockCard(
  db: DatabaseSync,
  input: { id: string; actor: string; question?: boolean; reason?: string; note?: string },
): Card {
  return tx(db, () => {
    const card = requireCard(db, input.id)
    const actor = requireActor(input.actor)
    const question = input.question === true
    const reason = (input.reason ?? input.note ?? '').trim()

    if (!question && reason === '') {
      throw new UserError(3, 'нужна причина: --reason «...» или --question')
    }

    const blockable =
      card.status === 'waiting' ||
      (card.phase === 'request'
        ? BLOCKABLE_REQUEST.includes(card.status)
        : BLOCKABLE_TASK.includes(card.status))
    if (!blockable) {
      throw new UserError(3, `карточку ${card.id} в статусе ${card.status} нельзя поставить ждать`)
    }
    if (question && openQuestions(db, card.id).length === 0) {
      throw new UserError(
        3,
        `у карточки ${card.id} нет открытого вопроса: сначала ask, затем block --question`,
      )
    }

    const at = nowIso()
    const eventNote = [question ? 'ответ' : null, reason === '' ? null : `внешнее: ${reason}`]
      .filter(Boolean)
      .join(' · ')

    // Уже ждущей карточке добавляем недостающую причину, не трогая место и
    // действующие причины.
    if (card.status === 'waiting') {
      const sets = ['updated_at = ?']
      const params: string[] = [at]
      if (question) sets.push('wait_answer = 1')
      if (reason !== '') {
        sets.push('wait_external = 1', 'waiting_note = ?')
        params.push(reason)
      }
      params.push(card.id)
      db.prepare(`update cards set ${sets.join(', ')} where id = ?`).run(...params)
      const updated = getCard(db, card.id)!
      appendEvent(db, {
        type: 'card.waiting',
        actor,
        subject: card.id,
        before: card,
        after: updated,
        note: eventNote,
      })
      return updated
    }

    const runId = card.phase === 'request' ? card.runId : null
    db.prepare(
      `update cards set status = 'waiting', holder = null,
       previous_holder = coalesce(previous_holder, ?), position = null,
       saved_position = coalesce(saved_position, position), run_id = ?,
       lease_until = null, wait_answer = ?, wait_external = ?, waiting_note = ?,
       updated_at = ? where id = ?`,
    ).run(card.holder, runId, question ? 1 : 0, reason === '' ? 0 : 1, reason || null, at, card.id)

    // Задача ждёт вне забега; запрос остаётся в забеге до снятия причины.
    if (card.runId) {
      db.prepare('update run_cards set status = ? where run_id = ? and card_id = ?').run(
        card.phase === 'request' ? 'waiting' : 'dropped',
        card.runId,
        card.id,
      )
    }

    reorderQueue(db)
    const updated = getCard(db, card.id)!
    appendEvent(db, {
      type: 'card.waiting',
      actor,
      subject: card.id,
      before: card,
      after: updated,
      note: eventNote,
    })
    return updated
  })
}

/**
 * Снять ручные причины и вернуть карточку, когда ничего не держит: задачи — в
 * ready (или остаются waiting на зависимость), запросы — в new. Возврат идёт
 * на сохранённое место; без него — в конец очереди.
 */
function resumeWaiting(
  db: DatabaseSync,
  cardId: string,
  actor: string,
  note: string,
): Card | null {
  const card = requireCard(db, cardId)
  if (card.status !== 'waiting') return null

  // Ответ на последний вопрос снимает ожидание ответа даже при внешней причине.
  if (card.waitAnswer && !hasOpenQuestion(db, cardId)) {
    db.prepare('update cards set wait_answer = 0 where id = ?').run(cardId)
  }
  const fresh = requireCard(db, cardId)
  if (manualWait(db, fresh)) return null
  if (fresh.phase === 'task' && unmetDeps(db, cardId).length > 0) return null

  const status: CardStatus = fresh.phase === 'request' ? 'new' : 'ready'
  const at = nowIso()
  db.prepare(
    'update cards set status = ?, position = null, saved_position = null, updated_at = ? where id = ?',
  ).run(status, at, cardId)

  if (fresh.skill !== OWNER) {
    const index =
      fresh.savedPosition === null
        ? Number.MAX_SAFE_INTEGER
        : Math.max(0, fresh.savedPosition - 1)
    insertIntoQueue(db, cardId, { bubble: true, index })
  }

  refreshReadiness(db)
  const updated = requireCard(db, cardId)
  appendEvent(db, {
    type: 'card.resumed',
    actor,
    subject: cardId,
    before: card,
    after: updated,
    note,
  })
  return updated
}

/** `unblock` снимает только внешнее ожидание; ответ снимает ожидание ответа. */
export function unblockCard(
  db: DatabaseSync,
  input: { id: string; actor: string },
): Card {
  return tx(db, () => {
    const card = requireCard(db, input.id)
    const actor = requireActor(input.actor)
    if (card.status !== 'waiting') {
      throw new UserError(3, `карточка ${card.id} не ждёт: ${card.status}`)
    }
    if (!card.waitExternal) {
      throw new UserError(3, `у карточки ${card.id} нет внешнего ожидания`)
    }

    db.prepare(
      'update cards set wait_external = 0, waiting_note = null, updated_at = ? where id = ?',
    ).run(nowIso(), card.id)

    const resumed = resumeWaiting(db, card.id, actor, 'внешнее ожидание снято')
    if (resumed) return resumed

    const updated = requireCard(db, card.id)
    appendEvent(db, {
      type: 'card.waiting',
      actor,
      subject: card.id,
      before: card,
      after: updated,
      note: 'внешнее ожидание снято, остались другие причины',
    })
    return updated
  })
}

/**
 * Отложить карточку: `deferred` — состояние, а не приоритет. Снимает с забега,
 * очищает держателя, бронь и позицию в очереди; из now 1/2 и `--suggest` пропадает.
 * Работающую карточку сначала блокируют или сдают.
 */
export function deferCard(
  db: DatabaseSync,
  input: { id: string; actor: string; note?: string },
): Card {
  return tx(db, () => {
    const card = requireCard(db, input.id)
    const actor = requireActor(input.actor)
    if (!DEFERRABLE.includes(card.status)) {
      throw new UserError(
        3,
        `карточку ${card.id} в статусе ${card.status} нельзя отложить: сначала finish или block`,
      )
    }
    assertCanDefer(db, card, actor)

    if (card.runId) {
      db.prepare("update run_cards set status = 'dropped' where run_id = ? and card_id = ?").run(
        card.runId,
        card.id,
      )
    }

    db.prepare(
      `update cards set status = 'deferred', holder = null, run_id = null, lease_until = null,
       position = null, note = ?, updated_at = ? where id = ?`,
    ).run(input.note?.trim() || null, nowIso(), card.id)

    // Отложенная карточка выпадает из очереди — дыр в позициях не оставляем.
    reorderQueue(db)

    const updated = getCard(db, card.id)!
    appendEvent(db, {
      type: 'card.deferred',
      actor,
      subject: card.id,
      before: card,
      after: updated,
      note: input.note?.trim() || undefined,
    })
    return updated
  })
}

/**
 * Вернуть отложенную карточку туда, где она была по смыслу: запрос — в `new`,
 * неутверждённая задача — в `approval` (гейт сохраняется), задача с ручными
 * причинами или зависимостями — в `waiting`, иначе `ready`.
 */
export function resumeCard(db: DatabaseSync, input: { id: string; actor: string }): Card {
  return tx(db, () => {
    const card = requireCard(db, input.id)
    const actor = requireActor(input.actor)
    if (card.status !== 'deferred') {
      throw new UserError(3, `карточка ${card.id} не отложена: ${card.status}`)
    }
    assertCanDefer(db, card, actor)

    const at = nowIso()
    let next: CardStatus
    if (card.phase === 'request') {
      next = 'new'
    } else if (card.approvedAt === null) {
      next = 'approval'
    } else if (manualWait(db, card) || unmetDeps(db, card.id).length > 0) {
      next = 'waiting'
    } else {
      next = 'ready'
    }

    db.prepare('update cards set status = ?, updated_at = ? where id = ?').run(next, at, card.id)
    if (next === 'new' || next === 'ready' || next === 'waiting') {
      insertIntoQueue(db, card.id, { bubble: true, middle: true })
    }

    refreshReadiness(db)
    const updated = getCard(db, card.id)!
    appendEvent(db, {
      type: 'card.resumed',
      actor,
      subject: card.id,
      before: card,
      after: updated,
    })
    return updated
  })
}

/**
 * Расширение scope у карточки в работе: пути добавляются без дублей, body и
 * acceptance не меняются — для них нужен amend. Права: держатель или владелец.
 */
export function addScope(
  db: DatabaseSync,
  input: { id: string; actor: string; paths: string[] },
): Card {
  return tx(db, () => {
    const card = requireCard(db, input.id)
    const actor = requireActor(input.actor)
    if (!SCOPABLE.includes(card.status)) {
      throw new UserError(
        3,
        `карточку ${card.id} в статусе ${card.status} нельзя расширить: сначала take`,
      )
    }
    if (actor !== 'owner' && card.holder !== actor) {
      throw new UserError(
        3,
        `расширить scope карточки ${card.id} может держатель или владелец`,
      )
    }

    const paths = input.paths.map((path) => path.trim()).filter(Boolean)
    if (paths.length === 0) throw new UserError(3, 'нужен хотя бы один путь')

    const scope = [...new Set([...card.scope, ...paths])]
    if (scope.length === card.scope.length) return card

    const at = nowIso()
    db.prepare('update cards set scope = ?, updated_at = ? where id = ?').run(
      JSON.stringify(scope),
      at,
      card.id,
    )
    comment(db, { cardId: card.id, author: actor, text: `scope: добавлено ${paths.join(', ')}` })

    const updated = getCard(db, card.id)!
    appendEvent(db, {
      type: 'card.scope_extended',
      actor,
      subject: card.id,
      before: card,
      after: updated,
      note: paths.join(', '),
    })
    return updated
  })
}

/**
 * Отмена: держатель — только свою, владелец — любую. Причина обязательна.
 * `waiveDeps` закрывает карточку для зависимых. Если передан `root` и у карточки
 * есть `merge_commit` в dev, отмена создаёт revert-коммит (§7.8): конфликт
 * останавливает команду и оставляет карточку в прежнем статусе.
 */
export function cancelCard(
  db: DatabaseSync,
  input: {
    id: string
    actor: string
    reason: string
    waiveDeps?: boolean
    root?: string
    basis?: Basis | null
  },
): Card {
  return tx(db, () => {
    const card = requireCard(db, input.id)
    const actor = requireActor(input.actor)
    const reason = requireReason(input.reason)

    // Отмена не должна молча оставлять зависимых в подвешенном waiting:
    // сначала их перевязывают/разделяют или явно отпускают.
    const dependents = listDependents(db, card.id)
    if (dependents.length > 0 && input.waiveDeps !== true) {
      throw new UserError(
        3,
        `у карточки ${card.id} есть зависимые: ${dependents.join(', ')}; ` +
          'сначала перевяжите или разделите их, либо отмените с --waive-dependents',
      )
    }

    // Свою карточку держатель отменяет сам; любую чужую — только владелец
    // или агент по его поручению.
    const basis = card.holder === actor ? null : ownerBasis(actor, input.basis, 'отмена чужой карточки')
    if (card.status === 'cancelled') {
      throw new UserError(3, `карточка ${card.id} уже отменена`)
    }

    // Revert до записи статуса: конфликт откатывает транзакцию, карточка не меняется.
    // Frozen уже откатан при заморозке — второй revert не делаем.
    let revertedAt: string | null = card.revertedAt
    let revertCommit: string | null = card.revertCommit
    if (card.status !== 'frozen' && input.root && card.mergeCommit && card.inDev) {
      revertCommit = revertMerge(input.root, card.mergeCommit)
      revertedAt = nowIso()
    }

    if (card.runId) {
      db.prepare("update run_cards set status = 'dropped' where run_id = ? and card_id = ?").run(
        card.runId,
        card.id,
      )
    }

    const at = nowIso()
    db.prepare(
      `update cards set status = 'cancelled', cancel_reason = ?, waive_deps = ?,
       reverted_at = ?, revert_commit = ?, holder = null, run_id = null, lease_until = null,
       updated_at = ? where id = ?`,
    ).run(reason, input.waiveDeps === true ? 1 : 0, revertedAt, revertCommit, at, card.id)

    if (card.skill !== OWNER) bubbleAfterLeave(db, card)
    refreshReadiness(db)
    if (!input.waiveDeps) revalidateDependents(db, card.id)

    const updated = getCard(db, card.id)!
    appendEvent(db, {
      type: 'card.cancelled',
      actor,
      subject: card.id,
      before: card,
      after: updated,
      note: reason,
      basis,
    })
    return updated
  })
}

/**
 * Переоткрытие из `review`/`acceptance`/`done`: статус `ready` (или `waiting`,
 * если зависимости не закрыты), попытка растёт, `reverted_at` очищается, прежний
 * держатель запоминается в `previous_holder`, карточка возвращается на своё
 * сохранённое место в очереди. Done-карточку агент переоткрывает только как
 * ошибочно закрытую, в окне 12 часов и с признаком defect; владелец — всегда.
 * Старый merge, ещё не попавший в main, откатывается в dev до короткой транзакции.
 */
export function reopenCard(
  db: DatabaseSync,
  input: {
    id: string
    actor: string
    reason: string
    basis?: Basis | null
    root?: string
    defect?: boolean
  },
): Card {
  const card = requireCard(db, input.id)
  const actor = requireActor(input.actor)
  const reason = requireReason(input.reason)
  if (!REOPENABLE.includes(card.status)) {
    throw new UserError(3, `карточку ${card.id} в статусе ${card.status} нельзя переоткрыть`)
  }

  const isDone = card.status === 'done'
  const delegated = actor !== OWNER && input.basis?.kind === 'owner-instruction'
  let basis: Basis | null = null

  if (isDone) {
    if (card.skill === OWNER && actor !== OWNER && !delegated) {
      throw new UserError(3, `owner-карточку ${card.id} переоткрывает только владелец`)
    }
    if (actor !== OWNER && !delegated) {
      if (input.defect !== true) {
        throw new UserError(
          3,
          `переоткрытие done ${card.id}: нужен признак ошибочного закрытия (defect)`,
        )
      }
      assertDoneWindow(card)
      basis = { kind: 'standing-rule', text: 'ошибочно закрытая карточка в окне 12 часов' }
    } else {
      basis = ownerBasis(actor, input.basis, 'переоткрытие завершённой карточки')
    }
  }

  // Revert — git-операция, она идёт вне транзакции базы.
  let revertCommit: string | null = null
  if (isDone && input.root && card.mergeCommit && card.needsMerge) {
    const refreshed = refreshMergeState(db, input.root, card)
    if (refreshed.inDev && !refreshed.inMain) {
      revertCommit = revertMerge(input.root, card.mergeCommit)
    }
  }

  try {
    return tx(db, () => {
      const fresh = requireCard(db, card.id)
      if (fresh.status !== card.status) {
        throw new UserError(3, `карточка ${fresh.id} уже изменилась: ${fresh.status}`)
      }
      if (isDone && actor !== OWNER && !delegated) {
        if (input.defect !== true) {
          throw new UserError(
            3,
            `переоткрытие done ${fresh.id}: нужен признак ошибочного закрытия (defect)`,
          )
        }
        assertDoneWindow(fresh)
      }

      const ready = listDeps(db, fresh.id).every((dep) => isSatisfied(db, dep))
      const status = ready ? 'ready' : 'waiting'
      const at = nowIso()
      // Позиция done уже пересобрана без него; возвращать её нельзя.
      const saved = fresh.status === 'done' ? null : fresh.position

      db.prepare(
        `update cards set status = ?, attempt = attempt + 1, reverted_at = null,
         previous_holder = ?, holder = null, run_id = null, lease_until = null,
         position = ?, merge_commit = case when ? then null else merge_commit end,
         in_dev = case when ? then 0 else in_dev end, updated_at = ? where id = ?`,
      ).run(
        status,
        fresh.holder,
        saved,
        revertCommit ? 1 : 0,
        revertCommit ? 1 : 0,
        at,
        fresh.id,
      )

      // Owner-карточка не встаёт в очередь: её закрывает и переоткрывает владелец.
      if (fresh.skill !== OWNER && saved === null) {
        insertIntoQueue(db, fresh.id, { bubble: true, index: Number.MAX_SAFE_INTEGER })
      }

      refreshReadiness(db)
      revalidateDependents(db, fresh.id)

      const updated = getCard(db, fresh.id)!
      appendEvent(db, {
        type: 'card.reopened',
        actor,
        subject: fresh.id,
        before: fresh,
        after: updated,
        note: revertCommit ? `${reason} · revert ${revertCommit}` : reason,
        basis,
      })
      if (revertCommit) {
        comment(db, {
          cardId: fresh.id,
          author: actor,
          text: `Старый merge откатан в dev: ${revertCommit}`,
        })
      }
      return updated
    })
  } catch (error) {
    if (revertCommit && input.root) {
      try {
        // Компенсация: возвращаем старый merge в dev, чтобы карточка осталась done.
        revertSimple(input.root, revertCommit)
      } catch {
        throw new UserError(
          3,
          `reopen ${card.id} не удался после revert ${revertCommit}: обратный revert не прошёл, dev требует ручной проверки`,
        )
      }
    }
    throw error
  }
}

/** Окно для агента: done_at есть и прошло не больше 12 часов. */
function assertDoneWindow(card: Card): void {
  const doneAt = card.doneAt ? Date.parse(card.doneAt) : Number.NaN
  if (!Number.isFinite(doneAt)) {
    throw new UserError(3, `у карточки ${card.id} нет done_at: переоткрывает владелец`)
  }
  if (Date.now() - doneAt > DONE_REOPEN_WINDOW_MS) {
    throw new UserError(3, `окно 12 часов для ${card.id} истекло: переоткрывает владелец`)
  }
}

/**
 * Заморозка: карточка уходит из очереди и релиза, а её merge, если он уже в dev,
 * откатывается revert-коммитом. Ветка остаётся, чтобы разморозка продолжила её.
 */
export function freezeCard(
  db: DatabaseSync,
  input: { id: string; actor: string; reason: string; basis?: Basis | null; root?: string },
): Card {
  const card = requireCard(db, input.id)
  const actor = requireActor(input.actor)
  const reason = requireReason(input.reason)
  const basis = ownerBasis(actor, input.basis, 'заморозка карточки')

  if (card.status === 'frozen') {
    throw new UserError(3, `карточка ${card.id} уже заморожена`)
  }
  if (card.phase !== 'task') {
    throw new UserError(3, `заморозить можно только задачу, а ${card.id} — ${card.phase}`)
  }
  if (!FREEZABLE.includes(card.status)) {
    throw new UserError(
      3,
      `карточку ${card.id} в статусе ${card.status} нельзя заморозить: сначала finish или block`,
    )
  }

  let refreshed = card
  if (card.mergeCommit !== null) {
    if (!input.root) {
      throw new UserError(3, `для заморозки ${card.id} нужен git-репозиторий`)
    }
    refreshed = refreshMergeState(db, input.root, card)
    if (refreshed.inMain) {
      throw new UserError(3, `карточка ${card.id} уже в main: замораживать нечего`)
    }
  }

  let revertCommit: string | null = null
  let revertedAt: string | null = null
  if (refreshed.mergeCommit !== null && refreshed.inDev) {
    revertCommit = revertMerge(input.root!, refreshed.mergeCommit)
    revertedAt = nowIso()
  }

  try {
    return tx(db, () => {
      const fresh = requireCard(db, card.id)
      if (fresh.status !== card.status) {
        throw new UserError(3, `карточка ${fresh.id} уже изменилась: ${fresh.status}`)
      }
      db.prepare(
        `update run_cards set status = 'dropped'
         where card_id = ? and status not in ('done', 'reviewed', 'dropped')`,
      ).run(fresh.id)

      const at = nowIso()
      db.prepare(
        `update cards set status = 'frozen', holder = null, run_id = null, lease_until = null,
         position = null, saved_position = null, note = ?, previous_holder = ?,
         reverted_at = ?, revert_commit = ?, in_dev = 0, updated_at = ? where id = ?`,
      ).run(reason, fresh.holder ?? fresh.previousHolder, revertedAt, revertCommit, at, fresh.id)

      reorderQueue(db)
      refreshReadiness(db)
      revalidateDependents(db, fresh.id)

      const updated = getCard(db, fresh.id)!
      appendEvent(db, {
        type: 'card.frozen',
        actor,
        subject: fresh.id,
        before: fresh,
        after: updated,
        note: revertCommit ? `${reason} · revert ${revertCommit}` : reason,
        basis,
      })
      if (revertCommit) {
        comment(db, {
          cardId: fresh.id,
          author: actor,
          text: `Merge откатан при заморозке: ${revertCommit}`,
        })
      }
      return updated
    })
  } catch (error) {
    if (revertCommit && input.root) {
      try {
        // Компенсация: возвращаем код в dev, если статус не успел стать frozen.
        revertSimple(input.root, revertCommit)
      } catch {
        throw new UserError(
          3,
          `заморозка ${card.id} не удалась после revert ${revertCommit}: обратный revert не прошёл, dev требует ручной проверки`,
        )
      }
    }
    throw error
  }
}

/**
 * Разморозка: возвращает старый merge в dev, ставит карточку в очередь и
 * оставляет маркер revert_commit. Take вольёт dev в ветку и снимет маркер.
 */
export function unfreezeCard(
  db: DatabaseSync,
  input: { id: string; actor: string; basis?: Basis | null; root?: string },
): Card {
  const card = requireCard(db, input.id)
  const actor = requireActor(input.actor)
  const basis = ownerBasis(actor, input.basis, 'разморозка карточки')
  if (card.status !== 'frozen') {
    throw new UserError(3, `карточка ${card.id} не заморожена: ${card.status}`)
  }

  let restoreCommit: string | null = null
  if (card.revertCommit !== null && card.mergeCommit !== null) {
    if (!input.root) {
      throw new UserError(3, `для разморозки ${card.id} нужен git-репозиторий`)
    }
    restoreCommit = revertSimple(input.root, card.revertCommit)
  }

  try {
    return tx(db, () => {
      const fresh = requireCard(db, card.id)
      if (fresh.status !== 'frozen') {
        throw new UserError(3, `карточка ${fresh.id} уже не заморожена: ${fresh.status}`)
      }
      const ready = listDeps(db, fresh.id).every((dep) => isSatisfied(db, dep))
      const status = ready ? 'ready' : 'waiting'
      const at = nowIso()
      db.prepare(
        `update cards set status = ?, holder = null, run_id = null, lease_until = null,
         reverted_at = null, in_dev = case when ? then 1 else in_dev end,
         position = null, updated_at = ? where id = ?`,
      ).run(status, restoreCommit ? 1 : 0, at, fresh.id)

      if (fresh.skill !== OWNER) {
        insertIntoQueue(db, fresh.id, { bubble: true, index: Number.MAX_SAFE_INTEGER })
      }
      refreshReadiness(db)

      const updated = getCard(db, fresh.id)!
      appendEvent(db, {
        type: 'card.unfrozen',
        actor,
        subject: fresh.id,
        before: fresh,
        after: updated,
        note: restoreCommit ? `merge возвращён в dev: ${restoreCommit}` : undefined,
        basis,
      })
      return updated
    })
  } catch (error) {
    if (restoreCommit && input.root) {
      try {
        // Компенсация: снова убираем код из dev, карточка остаётся frozen.
        revertSimple(input.root, restoreCommit)
      } catch {
        throw new UserError(
          3,
          `разморозка ${card.id} не удалась после восстановления ${restoreCommit}: обратный revert не прошёл, dev требует ручной проверки`,
        )
      }
    }
    throw error
  }
}

/**
 * Откат влитого merge: убирает изменения карточки из dev, вливает dev в её
 * ветку и возвращает карточку в работу. Для frozen merge уже откатан
 * заморозкой — повторного revert нет.
 */
export function rollbackCard(
  db: DatabaseSync,
  input: { id: string; actor: string; reason: string; root: string; basis?: Basis | null },
): Card {
  const card = requireCard(db, input.id)
  const actor = requireActor(input.actor)
  const reason = requireReason(input.reason)
  if (!input.root) throw new UserError(3, `для отката ${card.id} нужен git-репозиторий`)
  if (!card.needsMerge) throw new UserError(3, `карточка ${card.id} не мержится: откатывать нечего`)
  if (!ROLLBACKABLE.includes(card.status)) {
    throw new UserError(
      3,
      `карточку ${card.id} в статусе ${card.status} нельзя вернуть в работу: нужен review, acceptance или frozen`,
    )
  }
  if (!card.branch) throw new UserError(3, `у карточки ${card.id} нет ветки: откат невозможен`)
  if (!card.mergeCommit) throw new UserError(3, `у карточки ${card.id} нет merge-коммита`)

  const basis = card.holder === actor ? null : ownerBasis(actor, input.basis, 'откат карточки')

  const refreshed = refreshMergeState(db, input.root, card)
  if (refreshed.inMain) {
    throw new UserError(3, `карточка ${card.id} уже в main: откат из dev невозможен`)
  }
  if (card.status !== 'frozen' && !refreshed.inDev) {
    throw new UserError(3, `merge ${card.mergeCommit} карточки ${card.id} уже не в dev`)
  }

  // Ветку после finish держит worktree исполнителя, а не владельца:
  // откат идёт в его дереве, чтобы не переключать чужую занятую ветку.
  const workHolder = card.holder ?? card.previousHolder ?? actor
  const worktree = ensureWorktree(input.root, workHolder)
  if (runGit(worktree, ['status', '--porcelain']) !== '') {
    throw new UserError(
      3,
      `рабочее дерево ${worktree} грязное: сначала закоммитьте или откатите изменения`,
    )
  }
  if (currentBranch(worktree) !== card.branch) {
    runGit(worktree, ['checkout', card.branch])
  }
  const branchTip = runGit(worktree, ['rev-parse', 'HEAD'])

  let reverted: string | null = null
  if (card.status !== 'frozen') {
    reverted = revertMerge(input.root, card.mergeCommit)
  }
  try {
    restoreChangesOnDev(input.root, worktree, card.branch, card.mergeCommit)
  } catch (error) {
    if (reverted) {
      try {
        revertSimple(input.root, reverted)
      } catch {
        throw new UserError(
          3,
          `откат ${card.id} не удался после revert ${reverted}: вернуть dev не получилось, нужна ручная проверка`,
        )
      }
    }
    throw error
  }

  try {
    return tx(db, () => {
      const fresh = requireCard(db, card.id)
      if (fresh.status !== card.status) {
        throw new UserError(3, `карточка ${fresh.id} уже изменилась: ${fresh.status}`)
      }
      const at = nowIso()
      const leaseUntil = new Date(Date.now() + RUN_LEASE_MS).toISOString()
      db.prepare(
        `update cards set status = 'in_progress', holder = ?, run_id = null, lease_until = ?,
         merge_commit = null, in_dev = 0, reverted_at = null, revert_commit = null,
         done_at = null, summary = null, note = null, updated_at = ? where id = ?`,
      ).run(workHolder, leaseUntil, at, fresh.id)
      db.prepare("update run_cards set status = 'dropped' where card_id = ?").run(fresh.id)

      refreshReadiness(db)
      revalidateDependents(db, fresh.id)

      const updated = getCard(db, fresh.id)!
      appendEvent(db, {
        type: 'card.rolled_back',
        actor,
        subject: fresh.id,
        before: card,
        after: updated,
        note: reverted ? `${reason} · revert ${reverted}` : reason,
        basis,
      })
      return updated
    })
  } catch (error) {
    // БД не приняла откат — возвращаем и git к прежнему состоянию.
    try {
      runGit(worktree, ['reset', '--hard', branchTip])
      if (reverted) revertSimple(input.root, reverted)
    } catch {
      throw new UserError(
        3,
        `откат ${card.id} не удался после git-операций: вернуть dev и ветку не получилось, нужна ручная проверка`,
      )
    }
    throw error
  }
}

/**
 * После ответа на последний открытый вопрос снимается ожидание ответа;
 * карточка возвращается, только если других причин не осталось.
 */
export function resumeAfterAnswer(db: DatabaseSync, cardId: string, actor: string): Card | null {
  return tx(db, () => {
    const card = requireCard(db, cardId)
    if (card.status !== 'waiting') return null
    const actorName = requireActor(actor)
    if (openQuestions(db, cardId).length > 0) return null

    if (card.waitAnswer) {
      db.prepare('update cards set wait_answer = 0 where id = ?').run(cardId)
    }

    const resumed = resumeWaiting(db, cardId, actorName, 'вопросы закрыты')
    if (resumed) return resumed

    if (card.waitAnswer) {
      const updated = requireCard(db, cardId)
      appendEvent(db, {
        type: 'card.waiting',
        actor: actorName,
        subject: cardId,
        before: card,
        after: updated,
        note: 'ответ получен, остались другие причины',
      })
    }
    return null
  })
}

/** JSON-схема пакетного разбора §10.1: поля карточки, шаги, ссылки и новые карточки. */
export interface ShapeFileNewCard {
  key: string
  group: string
  title: string
  skill: string
  spec?: string
  body?: string
  acceptance?: string[]
  needs_merge?: boolean
  review_required?: boolean
  needs_confirmation?: boolean
  scope?: string[]
  tags?: string[]
}

export interface ShapeFile {
  spec?: string
  /** Старый алиас spec. */
  body?: string
  acceptance?: string[]
  skill?: string
  importance?: number
  urgency?: number
  needs_merge?: boolean
  review_required?: boolean
  needs_confirmation?: boolean
  scope?: string[]
  tags?: string[]
  refs?: Array<{ kind: string; value: string; title?: string }>
  deps?: string[]
  new_cards?: ShapeFileNewCard[]
  new_deps?: Array<[string, string]>
}

/**
 * Пакетный разбор: применяет поля карточки, шаги, ссылки, зависимости и создаёт
 * новые карточки-запросы одной транзакцией. Любая ошибка откатывает всё.
 */
export function applyShapeFile(
  db: DatabaseSync,
  input: { id: string; actor: string; file: ShapeFile },
): { card: Card; newCards: Card[] } {
  return tx(db, () => {
    const card = requireCard(db, input.id)
    const actor = requireActor(input.actor)
    if (card.status !== 'shaping') {
      throw new UserError(3, `карточка ${card.id} не в shaping: сначала board card shape`)
    }
    if (card.holder !== actor) {
      throw new UserError(
        3,
        `карточку ${card.id} может разбирать только держатель (сейчас: ${card.holder ?? '—'})`,
      )
    }

    const file = input.file
    if (typeof file !== 'object' || file === null || Array.isArray(file)) {
      throw new UserError(3, 'файл разбора — объект JSON')
    }
    if ('steps' in file) {
      throw new UserError(3, 'steps пишутся при take, не при shape')
    }

    // Поля карточки — через editCard: он переиспользует валидацию оценок,
    // owner-инвариантов и неизменяемости навыка.
    const patch: CardPatch = {}
    const spec = file.spec ?? file.body
    if (spec !== undefined) patch.body = spec
    if (file.acceptance !== undefined) patch.acceptance = file.acceptance
    if (file.skill !== undefined) patch.skill = file.skill
    if (file.importance !== undefined) patch.importance = file.importance
    if (file.urgency !== undefined) patch.urgency = file.urgency
    if (file.needs_merge !== undefined) patch.needsMerge = file.needs_merge
    if (file.review_required !== undefined) patch.reviewRequired = file.review_required
    if (file.needs_confirmation !== undefined) patch.needsConfirmation = file.needs_confirmation
    if (file.scope !== undefined) patch.scope = file.scope
    if (file.tags !== undefined) patch.tags = file.tags
    if (Object.keys(patch).length > 0) editCard(db, { id: card.id, actor, patch })
    if (file.skill !== undefined && file.skill !== card.skill) reorderQueue(db)
    for (const ref of file.refs ?? []) {
      addRef(db, {
        cardId: card.id,
        kind: ref.kind as RefKind,
        value: ref.value,
        title: ref.title,
        actor,
      })
    }
    for (const dep of file.deps ?? []) addDep(db, card.id, dep, actor)

    // Новые карточки — отдельные запросы; key → выданный ID.
    const newIds = new Map<string, string>()
    const newCards: Card[] = []
    for (const item of file.new_cards ?? []) {
      const key = item.key?.trim()
      if (!key) throw new UserError(3, 'у новой карточки нет key')
      if (!item.group) throw new UserError(3, 'у новой карточки нет группы')
      const created = createCard(db, {
        group: item.group,
        title: item.title,
        body: item.spec ?? item.body,
        acceptance: item.acceptance,
        skill: item.skill,
        author: actor,
        tags: item.tags,
      })
      const createdPatch: CardPatch = {}
      if (item.needs_merge !== undefined) createdPatch.needsMerge = item.needs_merge
      if (item.review_required !== undefined) createdPatch.reviewRequired = item.review_required
      if (item.needs_confirmation !== undefined) {
        createdPatch.needsConfirmation = item.needs_confirmation
      }
      if (item.scope !== undefined) createdPatch.scope = item.scope
      if (Object.keys(createdPatch).length > 0) {
        editCard(db, { id: created.id, actor, patch: createdPatch })
      }
      insertIntoQueue(db, created.id, { bubble: true })
      newIds.set(key, created.id)
      newCards.push(getCard(db, created.id)!)
    }

    // new_deps: пары [от, к] — локальные key новых карточек и ID карточек.
    const resolve = (ref: string): string => newIds.get(ref) ?? ref
    for (const [from, to] of file.new_deps ?? []) {
      addDep(db, resolve(from), resolve(to), actor)
    }

    return { card: getCard(db, card.id)!, newCards }
  })
}

/**
 * Взятие карточки в работу §8.3: `booked` → `in_progress`. Держатель, закрытые
 * зависимости и активный забег обязательны. Для `needs_merge=true` создаётся
 * worktree и ветка карточки от свежего `dev`; грязный worktree или ошибка
 * создания откатывают переход. Lease забега продлевается на два часа.
 */
export function takeCard(
  db: DatabaseSync,
  input: {
    id: string
    actor: string
    root: string
    requiredSpecReview?: SpecReviewGate
    /** Маленькая задача: план осознанно не нужен. */
    noPlan?: boolean
    /** Тестовый шов: по умолчанию настоящий git; продакшн не передаёт. */
    startBranch?: typeof startCardBranch
  },
): Card {
  const card = requireCard(db, input.id)
  const actor = requireActor(input.actor)

  if (card.phase === 'request') {
    return takeRequest(db, card, actor, input.root, input.requiredSpecReview, input.noPlan, input.startBranch)
  }

  // Одиночная карточка: без брони и забега, если она готова к работе.
  if (card.status === 'ready' || card.status === 'waiting') {
    const standalone = requireStandaloneCard(db, actor, card.id)
    return startWork(db, standalone, actor, input.root, null, input.noPlan, input.startBranch)
  }

  if (card.status !== 'booked') {
    throw new UserError(3, `карточка ${card.id} не забронирована: ${card.status}`)
  }
  if (card.holder !== actor) {
    throw new UserError(
      3,
      `карточку ${card.id} может взять только держатель (сейчас: ${card.holder ?? '—'})`,
    )
  }
  const unmet = listDeps(db, card.id).filter((dep) => !isSatisfied(db, dep))
  if (unmet.length > 0) {
    throw new UserError(3, `зависимость ${unmet.join(', ')} карточки ${card.id} не закрыта`)
  }
  const run = getActiveRun(db, actor)
  if (!run || run.id !== card.runId) {
    throw new UserError(3, `у исполнителя ${actor} нет активного забега с карточкой ${card.id}`)
  }

  return startWork(db, card, actor, input.root, run, input.noPlan, input.startBranch)
}

/**
 * Запрос в забеге: первый take разбирает, второй — продвигает в работу.
 * Approve владельца не требуется: spec показывается, забег можно остановить.
 */
function takeRequest(
  db: DatabaseSync,
  card: Card,
  actor: string,
  root: string,
  requiredSpecReview: SpecReviewGate = { mode: 'none', reviewerModel: null },
  noPlan = false,
  startBranch: typeof startCardBranch = startCardBranch,
): Card {
  const run = getActiveRun(db, actor)
  if (!run || run.id !== card.runId) {
    throw new UserError(3, `у исполнителя ${actor} нет активного забега с запросом ${card.id}`)
  }
  const row = listRunCards(db, run.id).find((item) => item.cardId === card.id)
  if (!row || (row.status !== 'planned' && row.status !== 'waiting')) {
    throw new UserError(3, `запрос ${card.id} не в забеге ${run.id}`)
  }
  if (!canResume(db, card)) {
    throw new UserError(3, `запрос ${card.id} ждёт: причина ещё не снята`)
  }
  if (unmetDeps(db, card.id).length > 0) {
    throw new UserError(
      3,
      `зависимость ${unmetDeps(db, card.id).join(', ')} запроса ${card.id} не закрыта`,
    )
  }

  if (card.status === 'new') {
    return shapeCard(db, { id: card.id, actor })
  }
  if (card.status !== 'shaping' || card.holder !== actor) {
    throw new UserError(3, `запрос ${card.id} не в разборе у ${actor}: ${card.status}`)
  }
  if (card.body.trim() === '') throw new UserError(3, `у запроса ${card.id} нет spec`)
  if (card.acceptance.trim() === '') {
    throw new UserError(3, `у запроса ${card.id} нет критериев приёмки`)
  }
  if (!card.skill) throw new UserError(3, `у запроса ${card.id} нет навыка`)
  assertScore(card.importance, 'важность')
  assertScore(card.urgency, 'срочность')
  if (card.needsMerge && card.scope.length === 0) {
    throw new UserError(3, `для needs_merge=true нужен непустой scope`)
  }
  // Spec review — тот же гейт, что у submitCard: promotion не обходит настройку.
  assertSpecReview(db, card, requiredSpecReview)

  const prepared = prepareStartWork(db, card, actor, root, run, noPlan, startBranch)
  return takeTx(db, () => {
    let promoted = applyStartWork(db, prepared, actor, run, noPlan)
    // Правило забега — авторизация вместо approve: фиксируем её, чтобы resume
    // вернул карточку в работу, а не в approval.
    if (promoted.approvedAt === null || promoted.position !== null) {
      db.prepare(
        'update cards set approved_at = coalesce(approved_at, ?), position = null where id = ?',
      ).run(nowIso(), card.id)
      promoted = getCard(db, card.id)!
    }
    appendEvent(db, {
      type: 'card.promoted',
      actor,
      subject: card.id,
      before: card,
      after: promoted,
      note: `забег ${run.id}: approve пропущен по правилу запроса в забеге`,
      basis: { kind: 'standing-rule', text: `правило запроса в забеге ${run.id}` },
    })
    return promoted
  })
}

/** Занятая база — не ошибка ввода: подсказываем повторить, а не менять команду. */
function takeTx<T>(db: DatabaseSync, fn: () => T): T {
  try {
    return tx(db, fn)
  } catch (error) {
    if (isSqliteBusy(error)) {
      throw new UserError(3, 'база занята другим процессом: повторите take')
    }
    throw error
  }
}

function isSqliteBusy(error: unknown): boolean {
  const value = error as { code?: string; message?: string }
  return (
    value.code === 'ERR_SQLITE_BUSY' ||
    /SQLITE_BUSY|database is locked/i.test(value.message ?? '')
  )
}

/**
 * Проверки и git — вне транзакции: worktree/checkout могут идти секунды, и
 * держать на них блокировку базы нельзя. План проверяется до git.
 */
function prepareStartWork(
  db: DatabaseSync,
  card: Card,
  actor: string,
  root: string,
  run: Run | null,
  noPlan = false,
  startBranch: typeof startCardBranch = startCardBranch,
): { card: Card; branch: string | null } {
  assertStartable(db, card, actor, run, noPlan)
  let branch = card.branch
  if (card.needsMerge) {
    const started = startBranch(root, actor, card)
    branch = started.branch
    // Размороженную ветку подтягиваем к dev; конфликт остаётся агенту.
    if (card.revertCommit) mergeDevForResume(root, started.worktree)
  }
  return { card, branch }
}

/** Короткая транзакция: повторно проверяет состояние и пишет все события take. */
function applyStartWork(
  db: DatabaseSync,
  prepared: { card: Card; branch: string | null },
  actor: string,
  run: Run | null,
  noPlan = false,
): Card {
  const card = requireCard(db, prepared.card.id)
  if (card.status !== prepared.card.status || card.holder !== prepared.card.holder) {
    throw new UserError(
      3,
      `карточку ${card.id} уже взяли: ${card.status}${card.holder ? ` · ${card.holder}` : ''}`,
    )
  }
  assertStartable(db, card, actor, run, noPlan)

  const hasPlan = listSteps(db, card.id).length > 0
  const at = nowIso()
  const leaseUntil = new Date(Date.now() + RUN_LEASE_MS).toISOString()
  db.prepare(
    `update cards set phase = 'task', status = 'in_progress', holder = ?, branch = ?, lease_until = ?,
     plan_waived = ?, revert_commit = null, skip_reason = null, skipped_at = null, updated_at = ? where id = ?`,
  ).run(actor, prepared.branch, leaseUntil, card.reviewRequired && !hasPlan && noPlan ? 1 : card.planWaived ? 1 : 0, at, card.id)
  if (run) {
    db.prepare('update runs set lease_until = ? where id = ?').run(leaseUntil, run.id)
    db.prepare("update run_cards set status = 'in_progress' where run_id = ? and card_id = ?").run(
      run.id,
      card.id,
    )
  }

  const updated = getCard(db, card.id)!
  appendEvent(db, {
    type: 'card.taken',
    actor,
    subject: card.id,
    before: card,
    after: updated,
  })
  if (card.reviewRequired && !hasPlan && noPlan) {
    appendEvent(db, {
      type: 'card.plan_waived',
      actor,
      subject: card.id,
      after: updated,
      note: 'план не требуется: маленькая задача',
    })
  }
  return updated
}

/** Общие проверки до git и повторно в короткой транзакции: занятость и план. */
function assertStartable(
  db: DatabaseSync,
  card: Card,
  actor: string,
  run: Run | null,
  noPlan: boolean,
): void {
  // Одна карточка в работе на держателя: worktree один, две ветки не живут.
  if (run) {
    const otherInProgress = listRunCards(db, run.id).some(
      (row) => row.status === 'in_progress' && row.cardId !== card.id,
    )
    if (otherInProgress) {
      throw new UserError(
        3,
        `в забеге ${run.id} уже есть карточка в работе: сначала finish или block`,
      )
    }
  }
  const busy = db
    .prepare("select id from cards where holder = ? and status = 'in_progress' and id != ?")
    .get(actor, card.id) as { id: string } | undefined
  if (busy) {
    throw new UserError(
      3,
      `у исполнителя ${actor} уже есть карточка в работе: ${busy.id} — сначала finish или block`,
    )
  }

  // План — часть контракта для ревьюируемых карточек. Молча пропустить нельзя:
  // либо шаг, либо осознанный --no-plan для маленькой задачи.
  const hasPlan = listSteps(db, card.id).length > 0
  if (card.reviewRequired && !hasPlan && !noPlan) {
    throw new UserError(
      3,
      `у карточки ${card.id} нет шагов плана: добавьте board card step add или возьмите с --no-plan, если задача маленькая`,
    )
  }
}

function startWork(
  db: DatabaseSync,
  card: Card,
  actor: string,
  root: string,
  run: Run | null,
  noPlan = false,
  startBranch: typeof startCardBranch = startCardBranch,
): Card {
  const prepared = prepareStartWork(db, card, actor, root, run, noPlan, startBranch)
  return takeTx(db, () => applyStartWork(db, prepared, actor, run, noPlan))
}

export interface FinishInput {
  id: string
  actor: string
  summary: string
  root: string
  noMerge?: boolean
  mergeCommit?: string
  forceReview?: boolean
  /** Владелец снимает ревью при сдаче; нужна формулировка поручения. */
  noReview?: boolean
  basis?: Basis | null
}

/**
 * Сдача карточки §7.2: `in_progress` → `review`/`done`. Для `needs_merge=true`
 * worktree должен быть чистым, затем `syncWithDev`, проверка `scope` и мерж в
 * `dev` без fast-forward; конфликт останавливает команду. `--no-merge` не
 * мержит, но требует чистый worktree, scope и merge-коммит в `dev`.
 */
interface FinishPlan {
  card: Card
  actor: string
  summary: string
  mergeCommit: string | null
  inDev: boolean
  waiver: Basis | null
}

/**
 * Валидация и git-часть finish — вне транзакции: merge может идти секунды,
 * и держать на нём блокировку базы нельзя.
 */
function prepareFinish(db: DatabaseSync, input: FinishInput): FinishPlan {
  const card = requireCard(db, input.id)
  const actor = requireActor(input.actor)
  const summary = requireSummary(input.summary)
  const waiver = input.noReview ? ownerBasis(actor, input.basis, 'сдача без ревью') : null
  const { dev } = resolveBranches(input.root)

  if (card.holder !== actor) {
    throw new UserError(
      3,
      `карточку ${card.id} может закрыть только держатель (сейчас: ${card.holder ?? '—'})`,
    )
  }
  if (card.status !== 'in_progress') {
    throw new UserError(3, `карточка ${card.id} не в работе: ${card.status}`)
  }
  // Переоткрытая зависимость не даёт сдать работу, пока не вернётся в review/done.
  const unmet = listDeps(db, card.id).filter((dep) => !isSatisfied(db, dep))
  if (unmet.length > 0) {
    throw new UserError(
      3,
      `зависимость ${unmet.join(', ')} карточки ${card.id} не закрыта: finish невозможен`,
    )
  }
  if (input.noMerge && !card.needsMerge) {
    throw new UserError(3, `--no-merge применим только к needs_merge=true (карточка ${card.id})`)
  }

  let mergeCommit: string | null = null
  let inDev = false

  if (card.needsMerge) {
    // Два finish в одном корневом worktree не должны пересекаться на checkout/merge.
    withFileLock(join(input.root, '.board', 'finish.lock'), () => {
    if (!card.branch) {
      throw new UserError(3, `у карточки ${card.id} нет ветки: сначала board take`)
    }
    const worktree = ensureWorktree(input.root, actor)
    const checkedOut = currentBranch(worktree)
    if (checkedOut !== card.branch) {
      throw new UserError(
        3,
        `рабочее дерево ${worktree} на ветке ${checkedOut ?? 'без ветки'}, а карточка ${card.id} — на ${card.branch}: сначала board take`,
      )
    }
    if (runGit(worktree, ['status', '--porcelain']) !== '') {
      throw new UserError(
        3,
        `рабочее дерево ${worktree} грязное: сначала закоммитьте или откатите изменения`,
      )
    }

    if (input.noMerge) {
      const out = outOfScope(input.root, card.branch, card.scope)
      if (out.length > 0) {
        throw new UserError(3, `файлы вне scope карточки ${card.id}: ${out.join(', ')}`)
      }
      mergeCommit = input.mergeCommit ?? mergeCommitFor(input.root, card.branch)
      if (!mergeCommit) {
        throw new UserError(3, `merge-коммит ветки ${card.branch} не найден в dev`)
      }
      inDev = isAncestor(input.root, mergeCommit, dev)
      if (!inDev) {
        throw new UserError(3, `коммит ${mergeCommit} не является предком dev`)
      }
    } else {
      // Ветка целиком в dev: повтор после падения между git и БД — не мержим снова.
      // Сверяем кончик ветки, а не только записанный merge: после reopen в ветке
      // могут быть новые коммиты, и их надо влить.
      const tip = runGit(input.root, ['rev-parse', card.branch])
      if (isAncestor(input.root, tip, dev)) {
        mergeCommit = mergeCommitFor(input.root, card.branch) ?? card.mergeCommit
        inDev = true
      } else if (card.mergeCommit !== null && !isAncestor(input.root, card.mergeCommit, dev)) {
        throw new UserError(
          2,
          `рассинхрон git и БД: merge-коммит ${card.mergeCommit} карточки ${card.id} не предок dev; проверьте board doctor`,
        )
      } else {
        syncWithDev(input.root, worktree, card.branch)
        const out = outOfScope(input.root, card.branch, card.scope)
        if (out.length > 0) {
          throw new UserError(3, `файлы вне scope карточки ${card.id}: ${out.join(', ')}`)
        }
        mergeCommit = mergeToDev(input.root, card.branch, `merge ${card.id}: ${summary}`)
        inDev = isAncestor(input.root, mergeCommit, dev)
      }
    }
    })
  }

  return { card, actor, summary, mergeCommit, inDev, waiver }
}

export function finishCard(db: DatabaseSync, input: FinishInput): Card {
  const plan = prepareFinish(db, input)

  return tx(db, () => {
    const current = requireCard(db, input.id)
    if (current.status !== 'in_progress' || current.holder !== plan.actor) {
      throw new UserError(
        3,
        `карточка ${input.id} изменилась за время finish: ${current.status}`,
      )
    }

    const statusCard = recalculateAcceptance(
      db,
      input.root,
      { ...current, mergeCommit: plan.mergeCommit },
      readSettings(input.root),
    )
    const status =
      (current.reviewRequired && plan.waiver === null) ||
      (input.forceReview === true && plan.waiver === null)
        ? 'review'
        : statusCard.ownerAcceptance
          ? 'acceptance'
          : 'done'
    const at = nowIso()
    db.prepare(
      `update cards set status = ?, summary = ?, done_at = ?, merge_commit = ?, in_dev = ?, in_main = 0,
       updated_at = ? where id = ?`,
    ).run(status, plan.summary, status === 'done' ? at : null, plan.mergeCommit, plan.inDev ? 1 : 0, at, current.id)

    if (current.runId) {
      db.prepare('update run_cards set status = ? where run_id = ? and card_id = ?').run(
        status,
        current.runId,
        current.id,
      )
    }

    // Ревью и приёмка остаются в очереди на своём месте; done освобождает его.
    if (status === 'done' && current.skill !== OWNER) bubbleAfterLeave(db, current)

    refreshReadiness(db)

    const updated = getCard(db, current.id)!
    if (plan.waiver !== null) {
      appendEvent(db, {
        type: 'card.review_waived',
        actor: plan.actor,
        subject: current.id,
        note: `сдача без ревью: ${plan.summary}`,
        basis: plan.waiver,
      })
    }
    appendEvent(db, {
      type: 'card.finished',
      actor: plan.actor,
      subject: current.id,
      before: plan.card,
      after: updated,
      note: plan.summary,
    })
    return updated
  })
}

/**
 * Приёмка владельцем: acceptance → done. Только owner.
 */
export function acceptCard(
  db: DatabaseSync,
  input: { id: string; actor: string; note?: string; basis?: Basis | null },
): Card {
  return tx(db, () => {
    const actor = requireActor(input.actor)
    const basis = ownerBasis(actor, input.basis, 'приёмка карточки')
    const card = requireCard(db, input.id)
    if (card.status !== 'acceptance') {
      throw new UserError(3, `карточка ${card.id} не ждёт приёмки: ${card.status}`)
    }
    const at = nowIso()
    const note = input.note?.trim() || null
    db.prepare(
      `update cards set status = 'done', done_at = ?, updated_at = ?,
       note = coalesce(?, note) where id = ?`,
    ).run(at, at, note, card.id)
    if (card.runId) {
      db.prepare("update run_cards set status = 'done' where run_id = ? and card_id = ?").run(
        card.runId,
        card.id,
      )
    }
    if (card.skill !== OWNER) bubbleAfterLeave(db, card)
    db.prepare('update cards set position = null where id = ?').run(card.id)
    refreshReadiness(db)
    const updated = getCard(db, card.id)!
    appendEvent(db, {
      type: 'card.accepted',
      actor: input.actor,
      subject: card.id,
      before: card,
      after: updated,
      note: note ?? undefined,
      basis,
    })
    return updated
  })
}

/**
 * Отклонение приёмки: возвращает карточку в работу к прошлому держателю,
 * если он свободен; иначе — на сохранённое место в очереди.
 */
export function rejectAcceptance(
  db: DatabaseSync,
  input: { id: string; actor: string; reason: string; basis?: Basis | null },
): Card {
  return tx(db, () => {
    const actor = requireActor(input.actor)
    const basis = ownerBasis(actor, input.basis, 'отклонение приёмки')
    const card = requireCard(db, input.id)
    if (card.status !== 'acceptance') {
      throw new UserError(3, `карточка ${card.id} не ждёт приёмки: ${card.status}`)
    }
    const reason = requireReason(input.reason)

    const previous = card.previousHolder
    const busy =
      previous === null
        ? true
        : db
            .prepare(
              "select 1 as found from cards where holder = ? and status = 'in_progress' and id != ? limit 1",
            )
            .get(previous, card.id) !== undefined

    const run = previous !== null && card.runId ? getActiveRun(db, previous) : null
    const restoreRun = previous !== null && !busy && run !== null && run.id === card.runId
    const at = nowIso()
    const leaseUntil = new Date(Date.now() + RUN_LEASE_MS).toISOString()

    if (previous !== null && !busy) {
      db.prepare(
        `update cards set status = 'in_progress', holder = ?, run_id = ?, lease_until = ?,
         done_at = null, note = ?, updated_at = ? where id = ?`,
      ).run(previous, restoreRun ? card.runId : null, leaseUntil, reason, at, card.id)
      if (restoreRun) {
        db.prepare(
          "update run_cards set status = 'in_progress' where run_id = ? and card_id = ?",
        ).run(run.id, card.id)
      }
    } else {
      db.prepare(
        `update cards set status = 'ready', holder = null, run_id = null, lease_until = null,
         done_at = null, note = ?, updated_at = ? where id = ?`,
      ).run(reason, at, card.id)
      if (card.position === null) insertIntoQueue(db, card.id, { bubble: true, index: Number.MAX_SAFE_INTEGER })
    }

    refreshReadiness(db)
    const updated = getCard(db, card.id)!
    appendEvent(db, {
      type: 'card.acceptance_rejected',
      actor: input.actor,
      subject: card.id,
      before: card,
      after: updated,
      note: reason,
      basis,
    })
    return updated
  })
}

/**
 * Продление lease §8.5: для `shaping` — 30 минут, для `booked`/`in_progress` —
 * два часа (вместе с забегом). Остальные статусы продлить нельзя.
 */
export function touchCard(db: DatabaseSync, input: { id: string; actor: string }): Card {
  return tx(db, () => {
    const card = requireCard(db, input.id)
    const actor = requireActor(input.actor)

    if (
      card.status !== 'shaping' &&
      card.status !== 'booked' &&
      card.status !== 'in_progress'
    ) {
      throw new UserError(
        3,
        `карточку ${card.id} в статусе ${card.status} нельзя продлить: touch применим только к shaping, booked и in_progress`,
      )
    }
    if (card.holder !== actor) {
      throw new UserError(
        3,
        `карточку ${card.id} может продлить только держатель (сейчас: ${card.holder ?? '—'})`,
      )
    }

    const leaseMs = card.status === 'shaping' ? SHAPING_LEASE_MS : RUN_LEASE_MS
    const leaseUntil = new Date(Date.now() + leaseMs).toISOString()
    db.prepare('update cards set lease_until = ?, updated_at = ? where id = ?').run(
      leaseUntil,
      nowIso(),
      card.id,
    )
    if (card.runId) {
      db.prepare('update runs set lease_until = ? where id = ?').run(leaseUntil, card.runId)
    }

    const updated = getCard(db, card.id)!
    appendEvent(db, {
      type: 'card.touched',
      actor,
      subject: card.id,
      before: card,
      after: updated,
    })
    return updated
  })
}
