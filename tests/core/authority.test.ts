import test from 'node:test'
import assert from 'node:assert/strict'
import { ownerBasis } from '../../src/core/authority.ts'
import { editCard } from '../../src/core/cards.ts'
import { listEvents } from '../../src/core/events.ts'
import {
  acceptCard,
  approveCard,
  cancelCard,
  finishCard,
  ownerDone,
  rejectAcceptance,
  reopenCard,
} from '../../src/core/lifecycle.ts'
import { waiveReview, submitPackage, submitVerdict } from '../../src/core/review.ts'
import { endRun, startRun } from '../../src/core/runs.ts'
import { makeBoard, seedCard, seedExecutor } from '../helpers/board.ts'

const instruction = { kind: 'owner-instruction' as const, text: 'владелец сказал в чате: можно' }

function lastBasis(db: ReturnType<typeof makeBoard>['db'], cardId: string) {
  const events = listEvents(db, cardId)
  return events.at(-1)?.basis ?? null
}

test('ownerBasis: без основания отказ, с поручением — запись', () => {
  assert.throws(() => ownerBasis('developer', undefined, 'приёмка'), /владелец/)
  assert.deepEqual(
    ownerBasis('developer', instruction, 'приёмка'),
    { kind: 'owner-instruction', text: instruction.text },
  )
  assert.deepEqual(ownerBasis('owner', undefined, 'приёмка'), { kind: 'owner' })
  assert.throws(
    () => ownerBasis('developer', { kind: 'owner-instruction', text: '  ' }, 'приёмка'),
    /формулировк/,
  )
})

test('approve: агент по поручению, без поручения — отказ', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  const card = seedCard(db, { phase: 'task', status: 'approval' })

  assert.throws(() => approveCard(db, { id: card.id, actor: 'developer' }), /владелец/)
  const approved = approveCard(db, { id: card.id, actor: 'developer', basis: instruction })
  assert.notEqual(approved.status, 'approval')
  assert.deepEqual(lastBasis(db, card.id), instruction)
})

test('accept: агент по поручению, без поручения — отказ', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  const card = seedCard(db, { phase: 'task', status: 'acceptance' })

  assert.throws(() => acceptCard(db, { id: card.id, actor: 'developer' }), /владелец/)
  const accepted = acceptCard(db, { id: card.id, actor: 'developer', basis: instruction })
  assert.equal(accepted.status, 'done')
  assert.deepEqual(lastBasis(db, card.id), instruction)
})

test('reject acceptance: агент по поручению, без поручения — отказ', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  const card = seedCard(db, { phase: 'task', status: 'acceptance' })

  assert.throws(
    () => rejectAcceptance(db, { id: card.id, actor: 'developer', reason: 'нет' }),
    /владелец/,
  )
  rejectAcceptance(db, {
    id: card.id,
    actor: 'developer',
    reason: 'нет',
    basis: instruction,
  })
  assert.deepEqual(lastBasis(db, card.id), instruction)
})

test('ownerDone и reopen done: агент по поручению', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  const ownerCard = seedCard(db, { skill: 'owner', status: 'ready' })

  assert.throws(
    () => ownerDone(db, { id: ownerCard.id, actor: 'developer', summary: 'готово' }),
    /владелец/,
  )
  const done = ownerDone(db, {
    id: ownerCard.id,
    actor: 'developer',
    summary: 'готово',
    basis: instruction,
  })
  assert.equal(done.status, 'done')
  assert.deepEqual(lastBasis(db, ownerCard.id), instruction)

  assert.throws(
    () => reopenCard(db, { id: ownerCard.id, actor: 'developer', reason: 'ещё' }),
    /владелец/,
  )
  const reopened = reopenCard(db, {
    id: ownerCard.id,
    actor: 'developer',
    reason: 'ещё',
    basis: instruction,
  })
  assert.equal(reopened.status, 'ready')
  assert.deepEqual(lastBasis(db, ownerCard.id), instruction)
})

test('waiveReview: агент по поручению, без поручения — отказ', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  const card = seedCard(db, { phase: 'task', status: 'done' })

  assert.throws(
    () => waiveReview(db, { cardId: card.id, actor: 'developer', reason: 'нет ревью' }),
    /владелец/,
  )
  waiveReview(db, {
    cardId: card.id,
    actor: 'developer',
    reason: 'нет ревью',
    basis: instruction,
  })
  assert.deepEqual(lastBasis(db, card.id), instruction)
})

test('ревьюер не ревьюит свою карточку', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  const card = seedCard(db, { phase: 'task', status: 'review', holder: 'developer' })

  assert.throws(
    () =>
      submitVerdict(db, {
        cardId: card.id,
        reviewer: 'developer',
        actor: 'developer',
        verdict: 'done',
        planCompliance: 'done',
      }),
    /независим/,
  )
  assert.throws(
    () =>
      submitPackage(db, {
        actor: 'developer',
        reviewer: 'developer',
        verdict: 'done',
        cards: [{ id: card.id, title: card.title, commit: 'abc' }],
      }),
    /независим/,
  )

  // Без забега записанный mode self не даёт держателю подписать вердикт.
  const noRun = seedCard(db, { phase: 'task', status: 'review', holder: 'developer' })
  assert.throws(
    () =>
      submitVerdict(db, {
        cardId: noRun.id,
        reviewer: 'developer',
        actor: 'developer',
        verdict: 'done',
        planCompliance: 'done',
        mode: 'self',
      }),
    /независим/,
  )

  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const selfRunCard = seedCard(db, { phase: 'task', status: 'ready', needsMerge: false })
  const selfRun = startRun(db, {
    executorId: 'developer',
    cardIds: [selfRunCard.id],
    actor: 'developer',
  })
  db.prepare("update runs set review_mode = 'self' where id = ?").run(selfRun.id)
  db.prepare("update cards set status = 'review', holder = 'developer' where id = ?").run(selfRunCard.id)
  const selfVerdict = submitVerdict(db, {
    cardId: selfRunCard.id,
    reviewer: 'developer',
    actor: 'developer',
    verdict: 'done',
    planCompliance: 'done',
    mode: 'self',
  })
  assert.equal(selfVerdict.card.status, 'done')
  endRun(db, { executorId: 'developer', actor: 'developer' })

  // Забег subagent: mode self не обходит независимость.
  const subRunCard = seedCard(db, { phase: 'task', status: 'ready', needsMerge: false })
  const subRun = startRun(db, {
    executorId: 'developer',
    cardIds: [subRunCard.id],
    actor: 'developer',
  })
  db.prepare("update runs set review_mode = 'subagent' where id = ?").run(subRun.id)
  db.prepare("update cards set status = 'review', holder = 'developer' where id = ?").run(subRunCard.id)
  assert.throws(
    () =>
      submitVerdict(db, {
        cardId: subRunCard.id,
        reviewer: 'developer',
        actor: 'developer',
        verdict: 'done',
        planCompliance: 'done',
        mode: 'self',
      }),
    /независим/,
  )

  // previousHolder тоже блокирует независимого ревьюера.
  const handed = seedCard(db, { phase: 'task', status: 'review' })
  db.prepare("update cards set previous_holder = 'developer' where id = ?").run(handed.id)
  assert.throws(
    () =>
      submitVerdict(db, {
        cardId: handed.id,
        reviewer: 'developer',
        actor: 'developer',
        verdict: 'done',
        planCompliance: 'done',
        mode: 'subagent',
      }),
    /независим/,
  )
})

test('вердикт и пакет с ревьюером owner требуют поручения', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  const card = seedCard(db, { phase: 'task', status: 'review' })

  assert.throws(
    () =>
      submitVerdict(db, {
        cardId: card.id,
        reviewer: 'owner',
        actor: 'developer',
        verdict: 'done',
        planCompliance: 'done',
      }),
    /владелец/,
  )
  const verdict = submitVerdict(db, {
    cardId: card.id,
    reviewer: 'owner',
    actor: 'developer',
    verdict: 'done',
    planCompliance: 'done',
    basis: instruction,
  })
  assert.equal(verdict.card.status, 'done')
  const event = listEvents(db, card.id).at(-1)
  assert.equal(event?.actor, 'developer')
  assert.deepEqual(event?.basis, instruction)

  const packageCards = [{ id: 'UI-9', title: 'x', commit: 'abc' }]
  assert.throws(
    () =>
      submitPackage(db, {
        actor: 'developer',
        reviewer: 'owner',
        verdict: 'done',
        cards: packageCards,
      }),
    /владелец/,
  )
  const pkg = submitPackage(db, {
    actor: 'developer',
    reviewer: 'owner',
    verdict: 'done',
    cards: packageCards,
    basis: instruction,
  })
  assert.equal(pkg.actor, 'owner')
  const pkgEvent = listEvents(db, `package/${pkg.id}`).at(-1)
  assert.equal(pkgEvent?.actor, 'developer')
  assert.deepEqual(pkgEvent?.basis, instruction)
})

test('cancel чужой карточки: агент по поручению', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  const card = seedCard(db, { status: 'ready', holder: 'worker-0' })

  assert.throws(
    () => cancelCard(db, { id: card.id, actor: 'developer', reason: 'не надо' }),
    /владелец/,
  )
  const cancelled = cancelCard(db, {
    id: card.id,
    actor: 'developer',
    reason: 'не надо',
    basis: instruction,
  })
  assert.equal(cancelled.status, 'cancelled')
  assert.deepEqual(lastBasis(db, card.id), instruction)
})

test('finish без ревью: агент по поручению снимает ревью', (t) => {
  const { db, close } = makeBoard()
  t.after(close)
  const card = seedCard(db, { phase: 'task', status: 'in_progress', holder: 'developer' })
  editCard(db, { id: card.id, actor: 'owner', patch: { reviewRequired: true, needsMerge: false } })

  assert.throws(
    () =>
      finishCard(db, {
        id: card.id,
        actor: 'developer',
        summary: 'готово',
        root: '',
        noReview: true,
      }),
    /владелец|ревью/,
  )
  const finished = finishCard(db, {
    id: card.id,
    actor: 'developer',
    summary: 'готово',
    root: '',
    noReview: true,
    basis: instruction,
  })
  assert.equal(finished.status, 'done')
  const waived = listEvents(db, card.id).find((event) => event.type === 'card.review_waived')
  assert.deepEqual(waived?.basis, instruction)
})
