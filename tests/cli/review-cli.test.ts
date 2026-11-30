import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { makeBoard, seedCard } from '../helpers/board.ts'
import { initProject } from '../../src/core/project.ts'
import { makeRepo } from '../helpers/repo.ts'

const bin = resolve('bin/board.ts')

interface Result {
  code: number | null
  out: string
  err: string
}

function run(dir: string, args: string[]): Result {
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, BOARD_ALLOW_GLOBAL: '1' },
    windowsHide: true,
  })
  return { code: result.status, out: result.stdout ?? '', err: result.stderr ?? '' }
}

function fixture(t: { after: (fn: () => void) => void }) {
  const board = makeBoard()
  t.after(board.close)
  return board
}

test('review shell: allow-list git/board и запрет обхода', (t) => {
  const repo = makeRepo()
  t.after(repo.close)
  initProject(repo.root)

  const head = run(repo.root, ['review', 'shell', 'git', 'rev-parse', 'HEAD'])
  assert.equal(head.code, 0, head.err)
  assert.match(head.out, /^[0-9a-f]{40}/)

  const list = run(repo.root, ['review', 'shell', 'board', 'card', 'list', '--json'])
  assert.equal(list.code, 0, list.err)

  const difftool = run(repo.root, ['review', 'shell', 'git', 'difftool'])
  assert.equal(difftool.code, 3)
  assert.match(difftool.err, /запрещена|git diff/)

  const output = run(repo.root, ['review', 'shell', 'git', 'diff', '--output=x'])
  assert.equal(output.code, 3)
  assert.match(output.err, /--output/)

  const add = run(repo.root, [
    'review', 'shell', 'board', 'card', 'add',
    '--group', 'UI', '--title', 'x', '--skill', 'dev',
  ])
  assert.equal(add.code, 3)
  assert.match(add.err, /не разрешена/)
})

test('review list отдаёт reopens, прошлые вердикты и открытые findings', (t) => {
  const { root, db } = fixture(t)
  const card = seedCard(db, { phase: 'task', status: 'review', position: 1 })
  db.prepare('update cards set review_reopens = 1 where id = ?').run(card.id)
  db.prepare(
    `insert into reviews (card_id, reviewer, verdict, note, at, kind, mode, spec_rev, plan_compliance)
     values (?, 'review', 'reopen', 'план не выполнен', '2026-01-01', 'run', 'subagent', 1, 'failed')`,
  ).run(card.id)
  const finding = run(root, [
    'review', 'finding', card.id,
    '--severity', 'important',
    '--text', 'добавить тест',
  ])
  assert.equal(finding.code, 0, finding.err)

  const items = JSON.parse(run(root, ['review', 'list', '--json']).out) as Array<{
    reviewReopens: number
    reviews: Array<{ verdict: string; planCompliance: string }>
    findings: Array<{ severity: string; title: string }>
    runId: string | null
  }>
  assert.equal(items[0].reviewReopens, 1)
  assert.equal(items[0].reviews[0].verdict, 'reopen')
  assert.equal(items[0].reviews[0].planCompliance, 'failed')
  assert.equal(items[0].findings[0].severity, 'important')
  assert.equal('body' in items[0], false)
  assert.equal('steps' in items[0], false)
  assert.ok('runId' in items[0])
})

test('review submit требует --plan', (t) => {
  const { root, db } = fixture(t)
  const card = seedCard(db, { phase: 'task', status: 'review', position: 1 })

  const missing = run(root, ['review', 'submit', card.id, '--verdict', 'done', '--reviewer', 'r'])
  assert.equal(missing.code, 3)
  assert.match(missing.err, /--plan/)

  const failedDone = run(root, [
    'review', 'submit', card.id,
    '--plan', 'failed',
    '--verdict', 'done',
    '--reviewer', 'r',
  ])
  assert.equal(failedDone.code, 3)
  assert.match(failedDone.err, /reopen/)

  const done = run(root, [
    'review', 'submit', card.id,
    '--plan', 'done',
    '--verdict', 'done',
    '--reviewer', 'r',
  ])
  assert.equal(done.code, 0, done.err)
})

test('card verdict — алиас review submit с --plan', (t) => {
  const { root, db } = fixture(t)
  const card = seedCard(db, { phase: 'task', status: 'review', position: 1 })

  const missing = run(root, ['card', 'verdict', card.id, '--done', '--as', 'r'])
  assert.equal(missing.code, 3)
  assert.match(missing.err, /--plan/)

  const done = run(root, ['card', 'verdict', card.id, '--plan', 'done', '--done', '--as', 'r'])
  assert.equal(done.code, 0, done.err)
})

test('второй review reopen через CLI требует владельца', (t) => {
  const { root, db } = fixture(t)
  const card = seedCard(db, { phase: 'task', status: 'review', position: 1 })

  const first = run(root, [
    'review', 'submit', card.id,
    '--plan', 'failed',
    '--verdict', 'reopen',
    '--note', 'первый',
    '--reviewer', 'r',
  ])
  assert.equal(first.code, 0, first.err)
  db.prepare("update cards set status = 'review' where id = ?").run(card.id)

  const second = run(root, [
    'review', 'submit', card.id,
    '--plan', 'failed',
    '--verdict', 'reopen',
    '--note', 'второй',
    '--reviewer', 'r',
  ])
  assert.equal(second.code, 2)
  assert.match(second.err, /владельц/)

  const owner = run(root, [
    'review', 'submit', card.id,
    '--plan', 'failed',
    '--verdict', 'reopen',
    '--note', 'решение',
    '--reviewer', 'owner',
    '--as', 'owner',
  ])
  assert.equal(owner.code, 0, owner.err)
})

test('review package: пустой пакет и запись без карточек', (t) => {
  const { root } = fixture(t)
  const empty = run(root, ['review', 'package', '--json'])
  assert.equal(empty.code, 0, empty.err)
  assert.deepEqual(JSON.parse(empty.out), [])

  const submit = run(root, ['review', 'package', '--verdict', 'done', '--reviewer', 'reviewer'])
  assert.equal(submit.code, 2)
  assert.match(submit.err, /пуст/)
})

test('review package: пустой cardId в findings.json — ошибка', (t) => {
  const { root } = fixture(t)
  const file = join(root, 'findings.json')
  writeFileSync(
    file,
    JSON.stringify([{ severity: 'other', text: 'мелочь', cardId: '  ' }]),
    'utf8',
  )

  const result = run(root, [
    'review', 'package', '--verdict', 'done', '--reviewer', 'reviewer', '--findings', file,
  ])
  assert.equal(result.code, 3)
  assert.match(result.err, /cardId/)
})

test('review submit считает уникальные находки при слиянии', (t) => {
  const { root, db } = fixture(t)
  const card = seedCard(db, { phase: 'task', status: 'review' })
  const file = join(root, 'findings.json')
  writeFileSync(
    file,
    JSON.stringify([
      { severity: 'other', text: 'одна и та же' },
      { severity: 'important', text: 'одна  и  та же' },
    ]),
    'utf8',
  )

  const result = run(root, [
    'review', 'submit', card.id, '--verdict', 'done', '--plan', 'done', '--reviewer', 'reviewer', '--findings', file,
  ])
  assert.equal(result.code, 0, result.err)
  assert.match(result.out, /находок: 1/)
})
