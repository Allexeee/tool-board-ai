import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { editCard, getCard } from '../../src/core/cards.ts'
import { openDb } from '../../src/core/db.ts'
import { hasReviewWaiver } from '../../src/core/review.ts'
import { initProject } from '../../src/core/project.ts'
import { getRun, listRunCards } from '../../src/core/runs.ts'
import { updateSettings } from '../../src/core/settings.ts'
import * as workflow from '../../src/core/workflow.ts'
import { makeBoard, seedCard, seedExecutor, seedRun } from '../helpers/board.ts'
import { commitGenerated, makeRepo } from '../helpers/repo.ts'

type Board = ReturnType<typeof makeBoard>

function board(t: { after: (fn: () => void) => void }): Board {
  const fixture = makeBoard()
  t.after(fixture.close)
  return fixture
}

function clearModelEnv(t: { after: (fn: () => void) => void }): void {
  const saved = {
    variant: process.env.BOARD_MODEL_VARIANT,
    session: process.env.BOARD_SESSION_MODEL,
  }
  delete process.env.BOARD_MODEL_VARIANT
  delete process.env.BOARD_SESSION_MODEL
  t.after(() => {
    if (saved.variant === undefined) delete process.env.BOARD_MODEL_VARIANT
    else process.env.BOARD_MODEL_VARIANT = saved.variant
    if (saved.session === undefined) delete process.env.BOARD_SESSION_MODEL
    else process.env.BOARD_SESSION_MODEL = saved.session
  })
}

function repoBoard(t: { after: (fn: () => void) => void }): { root: string; db: Board['db'] } {
  const repo = makeRepo()
  initProject(repo.root)
  commitGenerated(repo.root)
  const db = openDb(join(repo.root, '.board', 'board.db'))
  t.after(() => {
    db.close()
    repo.close()
  })
  seedExecutor(db, { id: 'developer', skills: ['dev'], runSize: 3 })
  return { root: repo.root, db }
}

test('workflow.addCard и edit: профиль, waiver, очередь и автоприёмка', (t) => {
  clearModelEnv(t)
  const { root, db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  updateSettings(root, {
    acceptance: { rules: [{ name: 'owner', include: { groups: ['CORE'] } }] },
  })

  const normal = workflow.addCard(db, root, {
    group: 'CORE',
    title: 'Обычная',
    body: 'spec',
    acceptance: ['готово'],
    skill: 'dev',
    actor: 'developer',
    scope: ['src/**'],
    importance: 2,
    urgency: 2,
  })
  assert.equal(normal.reviewRequired, true)
  assert.equal(normal.ownerAcceptance, true)
  assert.equal(normal.position, 1)

  updateSettings(root, {
    review: {
      profile: 'quiet',
      profiles: {
        quiet: {
          spec: 'none',
          specWords: 0,
          card: 'never',
          reopens: 1,
          run: 'none',
          findings: 'critical',
        },
      },
    },
  })
  const quiet = workflow.addCard(db, root, {
    group: 'CORE',
    title: 'Тихая',
    skill: 'dev',
    actor: 'developer',
    scope: ['src/**'],
  })
  assert.equal(quiet.reviewRequired, false)
  assert.equal(hasReviewWaiver(db, quiet.id), true)

  assert.throws(
    () =>
      workflow.addCard(db, root, {
        group: 'CORE',
        title: 'Без причины',
        skill: 'dev',
        actor: 'developer',
        scope: ['src/**'],
        review: false,
      }),
    /--no-review требует --reason/,
  )
  const manual = workflow.addCard(db, root, {
    group: 'CORE',
    title: 'Без ревью',
    skill: 'dev',
    actor: 'developer',
    scope: ['src/**'],
    review: false,
    noReviewReason: 'решение',
    instruction: { kind: 'owner-instruction', text: 'владелец сказал' },
  })
  assert.equal(manual.reviewRequired, false)
  assert.equal(hasReviewWaiver(db, manual.id), true)

  updateSettings(root, { review: { profile: 'auto' } })
  const light = workflow.addCard(db, root, {
    group: 'CORE',
    title: 'Без мержа',
    skill: 'dev',
    actor: 'developer',
    needsMerge: false,
  })
  assert.equal(light.reviewRequired, false)
  const merged = workflow.editCard(db, root, {
    id: light.id,
    actor: 'developer',
    needsMerge: true,
  })
  assert.equal(merged.needsMerge, true)
  assert.equal(merged.reviewRequired, true)
  assert.throws(
    () => workflow.editCard(db, root, { id: light.id, actor: 'developer' }),
    /нечего менять/,
  )
})

test('workflow.editCard: waiver, смена навыка с пересборкой очереди и автоприёмка', (t) => {
  clearModelEnv(t)
  const { root, db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  const first = workflow.addCard(db, root, {
    group: 'CORE',
    title: 'Первая',
    skill: 'dev',
    actor: 'developer',
  })
  const second = workflow.addCard(db, root, {
    group: 'CORE',
    title: 'Вторая',
    skill: 'dev',
    actor: 'developer',
  })
  assert.equal(first.position, 1)
  assert.equal(second.position, 2)

  updateSettings(root, {
    acceptance: { rules: [{ name: 'docs-owner', include: { skills: ['docs'] } }] },
  })
  const moved = workflow.editCard(db, root, {
    id: first.id,
    actor: 'developer',
    skill: 'docs',
  })
  assert.equal(moved.skill, 'docs')
  assert.equal(moved.ownerAcceptance, true)
  assert.equal(getCard(db, first.id)!.position, 1)
  assert.equal(getCard(db, second.id)!.position, 1)

  const card = workflow.addCard(db, root, {
    group: 'CORE',
    title: 'Ревью',
    skill: 'dev',
    actor: 'developer',
  })
  assert.equal(card.reviewRequired, true)
  assert.throws(
    () =>
      workflow.editCard(db, root, {
        id: card.id,
        actor: 'developer',
        title: 'Без причины',
        review: false,
      }),
    /--no-review требует --reason/,
  )
  const waived = workflow.editCard(db, root, {
    id: card.id,
    actor: 'developer',
    title: 'Без ревью',
    review: false,
    noReviewReason: 'маленькая правка',
    instruction: { kind: 'owner-instruction', text: 'владелец сказал' },
  })
  assert.equal(waived.reviewRequired, false)
  assert.equal(hasReviewWaiver(db, card.id), true)

  const noMerge = workflow.addCard(db, root, {
    group: 'CORE',
    title: 'Без мержа',
    skill: 'dev',
    actor: 'developer',
    needsMerge: false,
  })
  assert.equal(noMerge.reviewRequired, false)
  updateSettings(root, {
    review: {
      profile: 'quiet',
      profiles: {
        quiet: {
          spec: 'none',
          specWords: 0,
          card: 'never',
          reopens: 1,
          run: 'none',
          findings: 'critical',
        },
      },
    },
  })
  const waivedByProfile = workflow.editCard(db, root, {
    id: noMerge.id,
    actor: 'developer',
    needsMerge: true,
  })
  assert.equal(waivedByProfile.needsMerge, true)
  assert.equal(waivedByProfile.reviewRequired, false)
  assert.equal(hasReviewWaiver(db, noMerge.id), true)
})

test('workflow.shapeCard и changeCardTag: разбор, теги и автоприёмка', (t) => {
  clearModelEnv(t)
  const { root, db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  updateSettings(root, {
    acceptance: { rules: [{ name: 'tag-owner', include: { tags: ['owner-check'] } }] },
  })
  const card = workflow.addCard(db, root, {
    group: 'CORE',
    title: 'Запрос',
    skill: 'dev',
    actor: 'developer',
  })
  assert.equal(card.ownerAcceptance, false)

  const shaped = workflow.shapeCard(db, root, {
    id: card.id,
    actor: 'developer',
    file: {
      spec: 'spec',
      acceptance: ['готово'],
      importance: 2,
      urgency: 2,
      scope: ['src/**'],
      needs_merge: true,
    },
  })
  assert.equal(shaped.card.status, 'shaping')
  assert.equal(shaped.card.body, 'spec')
  assert.equal(shaped.card.acceptance, 'готово')

  const added = workflow.changeCardTag(db, root, {
    id: card.id,
    actor: 'developer',
    action: 'add',
    tag: 'owner-check',
  })
  assert.equal(added.changed, true)
  assert.equal(added.card.ownerAcceptance, true)
  assert.equal(
    workflow.changeCardTag(db, root, {
      id: card.id,
      actor: 'developer',
      action: 'add',
      tag: 'owner-check',
    }).changed,
    false,
  )
  const removed = workflow.changeCardTag(db, root, {
    id: card.id,
    actor: 'developer',
    action: 'remove',
    tag: 'owner-check',
  })
  assert.equal(removed.changed, true)
  assert.equal(removed.card.ownerAcceptance, false)
  assert.equal(
    workflow.changeCardTag(db, root, {
      id: card.id,
      actor: 'developer',
      action: 'remove',
      tag: 'owner-check',
    }).changed,
    false,
  )
})

test('workflow: spec review gate для submit/approve и показа', (t) => {
  clearModelEnv(t)
  const { root, db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  updateSettings(root, { review: { profile: 'custom' }, specReview: { mode: 'self' } })

  const card = workflow.addCard(db, root, {
    group: 'CORE',
    title: 'С ревью',
    skill: 'dev',
    actor: 'developer',
    body: 'spec',
    acceptance: ['готово'],
    scope: ['src/**'],
    importance: 2,
    urgency: 2,
  })
  workflow.shapeCard(db, root, { id: card.id, actor: 'developer' })
  const info = workflow.cardReviewInfo(root, getCard(db, card.id)!)
  assert.equal(info.gate.mode, 'self')
  assert.equal(info.resolution.mode, 'self')

  assert.throws(
    () => workflow.submitCard(db, root, { id: card.id, actor: 'developer' }),
    /spec review/,
  )
  workflow.recordSpecReview(db, root, {
    id: card.id,
    reviewer: 'reviewer',
    mode: 'self',
    verdict: 'done',
  })
  assert.equal(workflow.submitCard(db, root, { id: card.id, actor: 'developer' }).status, 'approval')
  assert.equal(workflow.approveCard(db, root, { id: card.id, actor: 'owner' }).status, 'ready')

  const noReview = seedCard(db, {
    phase: 'task',
    status: 'approval',
    skill: 'dev',
    needsMerge: true,
    scope: ['src/**'],
    importance: 2,
    urgency: 2,
    body: 'spec',
    acceptance: ['готово'],
  })
  assert.throws(
    () => workflow.approveCard(db, root, { id: noReview.id, actor: 'owner' }),
    /spec review/,
  )
})

test('workflow.takeCard: promotion запроса требует spec review', (t) => {
  clearModelEnv(t)
  const { root, db } = repoBoard(t)
  updateSettings(root, { review: { profile: 'custom' }, specReview: { mode: 'self' } })
  const req = seedCard(db, {
    phase: 'request',
    status: 'new',
    skill: 'dev',
    body: 'spec',
    acceptance: ['готово'],
    scope: ['src/**'],
    importance: 2,
    urgency: 2,
    tags: ['new'],
  })
  workflow.startRun(db, root, { executorId: 'developer', cardIds: [req.id] })
  assert.equal(workflow.takeCard(db, root, { id: req.id, actor: 'developer' }).status, 'shaping')
  assert.throws(
    () => workflow.takeCard(db, root, { id: req.id, actor: 'developer' }),
    /spec review/,
  )
  workflow.recordSpecReview(db, root, {
    id: req.id,
    reviewer: 'reviewer',
    mode: 'self',
    verdict: 'done',
  })
  const promoted = workflow.takeCard(db, root, { id: req.id, actor: 'developer' })
  assert.equal(promoted.phase, 'task')
  assert.equal(promoted.status, 'in_progress')
})

test('workflow.run: start/end разрешают режим ревью из профиля, флагов и модели', (t) => {
  clearModelEnv(t)
  const one = board(t)
  seedExecutor(one.db, { id: 'developer', skills: ['dev'], runSize: 3 })
  const lightCard = seedCard(one.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    needsMerge: false,
    position: 1,
  })
  const lightRun = workflow.startRun(one.db, one.root, {
    executorId: 'developer',
    cardIds: [lightCard.id],
  })
  assert.equal(lightRun.reviewMode, 'auto')
  const lightEnded = workflow.endRun(one.db, one.root, { executorId: 'developer' })
  assert.equal(lightEnded.reviewMode, 'self')
  assert.equal(lightEnded.reviewReason, 'light-run')
  assert.equal(lightEnded.run.review, true)

  const three = board(t)
  seedExecutor(three.db, { id: 'developer', skills: ['dev'], runSize: 3 })
  updateSettings(three.root, { reviewer: { model: 'acme/model' } })
  const cards = [1, 2, 3].map((n) =>
    seedCard(three.db, {
      phase: 'task',
      status: 'ready',
      skill: 'dev',
      needsMerge: false,
      position: n,
    }),
  )
  workflow.startRun(three.db, three.root, {
    executorId: 'developer',
    cardIds: cards.map((card) => card.id),
  })
  const heavyEnded = workflow.endRun(three.db, three.root, { executorId: 'developer' })
  assert.equal(heavyEnded.reviewMode, 'subagent')
  assert.equal(heavyEnded.reviewReason, 'heavy-run')
  assert.equal(heavyEnded.run.reviewMode, 'subagent')

  const missingModel = board(t)
  seedExecutor(missingModel.db, { id: 'developer', skills: ['dev'], runSize: 3 })
  updateSettings(missingModel.root, {
    review: { profile: 'custom' },
    runReview: { mode: 'subagent' },
  })
  const missingRun = seedCard(missingModel.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    needsMerge: false,
    position: 1,
  })
  workflow.startRun(missingModel.db, missingModel.root, {
    executorId: 'developer',
    cardIds: [missingRun.id],
  })
  assert.throws(
    () => workflow.endRun(missingModel.db, missingModel.root, { executorId: 'developer' }),
    /reviewer\.model/,
  )

  const explicit = board(t)
  seedExecutor(explicit.db, { id: 'developer', skills: ['dev'], runSize: 3 })
  updateSettings(explicit.root, {
    reviewer: { model: 'acme/model' },
    review: { profile: 'custom' },
    runReview: { mode: 'none' },
  })
  const exCard = seedCard(explicit.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    needsMerge: false,
    position: 1,
  })
  const exRun = workflow.startRun(explicit.db, explicit.root, {
    executorId: 'developer',
    cardIds: [exCard.id],
    review: true,
  })
  assert.equal(exRun.reviewMode, 'subagent')
  const noReviewEnded = workflow.endRun(explicit.db, explicit.root, {
    executorId: 'developer',
    noReview: true,
  })
  assert.equal(noReviewEnded.reviewMode, 'none')
  assert.equal(noReviewEnded.reviewReason, 'explicit')
  assert.equal(noReviewEnded.run.review, false)

  const startNone = board(t)
  seedExecutor(startNone.db, { id: 'developer', skills: ['dev'], runSize: 3 })
  const startNoneCard = seedCard(startNone.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    needsMerge: false,
    position: 1,
  })
  const startNoneRun = workflow.startRun(startNone.db, startNone.root, {
    executorId: 'developer',
    cardIds: [startNoneCard.id],
    noReview: true,
  })
  assert.equal(startNoneRun.reviewMode, 'none')
  const startNoneEnded = workflow.endRun(startNone.db, startNone.root, {
    executorId: 'developer',
  })
  assert.equal(startNoneEnded.reviewMode, 'none')
  assert.equal(startNoneEnded.run.review, false)

  const forcedEnd = board(t)
  seedExecutor(forcedEnd.db, { id: 'developer', skills: ['dev'], runSize: 3 })
  updateSettings(forcedEnd.root, {
    review: { profile: 'custom' },
    runReview: { mode: 'none' },
  })
  const forcedCard = seedCard(forcedEnd.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    needsMerge: false,
    position: 1,
  })
  workflow.startRun(forcedEnd.db, forcedEnd.root, {
    executorId: 'developer',
    cardIds: [forcedCard.id],
  })
  const forcedEnded = workflow.endRun(forcedEnd.db, forcedEnd.root, {
    executorId: 'developer',
    review: true,
  })
  assert.equal(forcedEnded.reviewMode, 'self')
  assert.equal(forcedEnded.reviewReason, 'no-reviewer-model')
  assert.equal(forcedEnded.run.review, true)

  const heavyNoModel = board(t)
  seedExecutor(heavyNoModel.db, { id: 'developer', skills: ['dev'], runSize: 3 })
  const heavyNoModelCards = [1, 2, 3].map((n) =>
    seedCard(heavyNoModel.db, {
      phase: 'task',
      status: 'ready',
      skill: 'dev',
      needsMerge: false,
      position: n,
    }),
  )
  workflow.startRun(heavyNoModel.db, heavyNoModel.root, {
    executorId: 'developer',
    cardIds: heavyNoModelCards.map((card) => card.id),
  })
  const heavyNoModelEnded = workflow.endRun(heavyNoModel.db, heavyNoModel.root, {
    executorId: 'developer',
  })
  assert.equal(heavyNoModelEnded.reviewMode, 'self')
  assert.equal(heavyNoModelEnded.reviewReason, 'heavy-run')
  assert.equal(heavyNoModelEnded.run.review, true)
})

test('workflow.finishCard: forceReview забега и обычная приёмка', (t) => {
  clearModelEnv(t)
  const first = board(t)
  seedExecutor(first.db, { id: 'developer', skills: ['dev'], runSize: 3 })
  const card = seedCard(first.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    needsMerge: false,
    position: 1,
  })
  workflow.startRun(first.db, first.root, {
    executorId: 'developer',
    cardIds: [card.id],
    review: true,
  })
  workflow.takeCard(first.db, first.root, { id: card.id, actor: 'developer' })
  const finished = workflow.finishCard(first.db, first.root, {
    id: card.id,
    actor: 'developer',
    summary: 'готово',
  })
  assert.equal(finished.status, 'review')

  const second = board(t)
  seedExecutor(second.db, { id: 'developer', skills: ['dev'], runSize: 3 })
  const acceptedCard = seedCard(second.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    needsMerge: false,
    position: 1,
  })
  editCard(second.db, {
    id: acceptedCard.id,
    actor: 'owner',
    patch: { reviewRequired: false, ownerAcceptance: true, ownerAcceptanceManual: true },
  })
  workflow.takeCard(second.db, second.root, { id: acceptedCard.id, actor: 'developer' })
  const accepted = workflow.finishCard(second.db, second.root, {
    id: acceptedCard.id,
    actor: 'developer',
    summary: 'готово',
  })
  assert.equal(accepted.status, 'acceptance')

  const third = board(t)
  seedExecutor(third.db, { id: 'developer', skills: ['dev'], runSize: 3 })
  const doneCard = seedCard(third.db, {
    phase: 'task',
    status: 'ready',
    skill: 'dev',
    needsMerge: false,
    position: 1,
  })
  workflow.startRun(third.db, third.root, {
    executorId: 'developer',
    cardIds: [doneCard.id],
    noReview: true,
  })
  workflow.takeCard(third.db, third.root, { id: doneCard.id, actor: 'developer' })
  const done = workflow.finishCard(third.db, third.root, {
    id: doneCard.id,
    actor: 'developer',
    summary: 'готово',
  })
  assert.equal(done.status, 'done')
})

test('workflow.submitVerdict: лимит реревью из профиля и режим из забега', (t) => {
  clearModelEnv(t)
  const { root, db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  updateSettings(root, { review: { profile: 'low' } })
  const card = seedCard(db, {
    phase: 'task',
    status: 'review',
    skill: 'dev',
    holder: 'developer',
    needsMerge: false,
  })
  assert.throws(
    () =>
      workflow.submitVerdict(db, root, {
        cardId: card.id,
        reviewer: 'reviewer',
        actor: 'reviewer',
        verdict: 'reopen',
        note: 'нужно исправить',
        planCompliance: 'done',
      }),
    /лимит реревью/,
  )

  updateSettings(root, { review: { profile: 'high' } })
  const reopened = workflow.submitVerdict(db, root, {
    cardId: card.id,
    reviewer: 'reviewer',
    actor: 'reviewer',
    verdict: 'reopen',
    note: 'нужно исправить',
    planCompliance: 'done',
  })
  assert.equal(reopened.card.status, 'ready')
  assert.equal(reopened.card.reviewReopens, 1)

  const selfCard = seedCard(db, {
    phase: 'task',
    status: 'review',
    skill: 'dev',
    holder: 'developer',
    needsMerge: false,
  })
  const run = seedRun(db, { executorId: 'developer', cardIds: [selfCard.id] })
  db.prepare("update cards set status = 'review', holder = 'developer', run_id = ? where id = ?").run(
    run.id,
    selfCard.id,
  )
  db.prepare("update runs set review_mode = 'self' where id = ?").run(run.id)
  const selfVerdict = workflow.submitVerdict(db, root, {
    cardId: selfCard.id,
    reviewer: 'developer',
    actor: 'developer',
    verdict: 'reopen',
    note: 'своя проверка',
    planCompliance: 'done',
  })
  assert.equal(selfVerdict.card.status, 'ready')
})

test('workflow: subagent spec review без модели и контекст из окружения', (t) => {
  clearModelEnv(t)
  const { root, db } = board(t)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  updateSettings(root, { review: { profile: 'custom' }, specReview: { mode: 'subagent' } })
  const card = workflow.addCard(db, root, {
    group: 'CORE',
    title: 'Модель',
    skill: 'dev',
    actor: 'developer',
    body: 'spec',
    acceptance: ['готово'],
    scope: ['src/**'],
    importance: 2,
    urgency: 2,
  })
  workflow.shapeCard(db, root, { id: card.id, actor: 'developer' })
  assert.equal(workflow.cardReviewInfo(root, getCard(db, card.id)!).gate.mode, 'subagent')
  assert.throws(
    () =>
      workflow.recordSpecReview(db, root, {
        id: card.id,
        reviewer: 'reviewer',
        mode: 'subagent',
        verdict: 'done',
      }),
    /reviewer\.model/,
  )
  process.env.BOARD_SESSION_MODEL = 'acme/session-model'
  const review = workflow.recordSpecReview(db, root, {
    id: card.id,
    reviewer: 'reviewer',
    mode: 'subagent',
    verdict: 'done',
  })
  assert.equal(review.mode, 'subagent')
  assert.equal(review.verdict, 'done')
})

test('граница: CLI-команды не резолвят review-политику и не зовут гейтованные операции напрямую', () => {
  const dir = resolve('src/cli/commands')
  const files = readdirSync(dir).filter((name) => name.endsWith('.ts'))
  const allowedPolicy = new Set(['adopt.ts', 'init.ts', 'setup.ts'])
  const gated = [
    'submitCard',
    'approveCard',
    'takeCard',
    'finishCard',
    'startRun',
    'endRun',
    'submitVerdict',
    'recordSpecReview',
  ]
  for (const name of files) {
    const source = readFileSync(join(dir, name), 'utf8')
    if (!allowedPolicy.has(name)) {
      assert.doesNotMatch(source, /review-policy\.ts/, name)
    }
    for (const fn of gated) {
      assert.doesNotMatch(
        source,
        new RegExp(`(?<![.\\w])${fn}\\s*\\(`),
        `${name}: прямой вызов ${fn}`,
      )
    }
  }
  for (const name of ['card.ts', 'finish.ts', 'review.ts', 'run.ts', 'take.ts']) {
    const source = readFileSync(join(dir, name), 'utf8')
    assert.match(source, /core\/workflow\.ts/, name)
  }
})
