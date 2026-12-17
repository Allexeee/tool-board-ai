import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openDb } from '../../src/core/db.ts'
import { seedCard, seedExecutor } from '../helpers/board.ts'

const bin = resolve('bin/board.ts')
const ANSI = /\u001b\[[0-9;]*m/

function run(dir: string, args: string[]) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, BOARD_ALLOW_GLOBAL: '1' },
    windowsHide: true,
  })
  return { code: result.status, out: result.stdout, err: result.stderr }
}

function project(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'board-now-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const init = run(dir, ['init'])
  assert.equal(init.code, 0, init.err)
  return dir
}

function json(dir: string, args: string[]) {
  const result = run(dir, [...args, '--json'])
  assert.equal(result.code, 0, result.err)
  return JSON.parse(result.out)
}

function open(dir: string) {
  return openDb(join(dir, '.board', 'board.db'))
}

test('now --json: без номера — вкладка 1 с указанным агентом', (t) => {
  const dir = project(t)
  const db = open(dir)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  seedCard(db, { phase: 'task', status: 'in_progress', holder: 'developer', skill: 'dev' })
  db.close()

  const data = json(dir, ['now', '--as', 'developer'])
  assert.equal(data.view, 1)
  assert.equal(data.executor, 'developer')
  assert.equal(typeof data.header.doneToday, 'number')
  assert.equal(typeof data.header.doneLast12h, 'number')
  assert.equal(typeof data.header.devAhead, 'number')
  assert.equal('approvals' in data, false)
  assert.equal('ownerCards' in data, false)
})

test('now печатает вкладку 1 и требует --as для 1–2, а now 0 ведёт в HTML-бэклог', (t) => {
  const dir = project(t)
  const db = open(dir)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  db.close()

  const noAs = run(dir, ['now'])
  assert.equal(noAs.code, 3)
  assert.match(noAs.err, /--as/)

  const zero = run(dir, ['now', '0'])
  assert.equal(zero.code, 3)
  assert.match(zero.err, /HTML-бэклог/)

  const out = run(dir, ['now', '--as', 'developer'])
  assert.equal(out.code, 0, out.err)
  assert.match(out.out, /\[1\] МОИ ЗАДАЧИ/)
})

test('now 0 --json: ошибка с подсказкой про HTML-бэклог', (t) => {
  const dir = project(t)
  const result = run(dir, ['now', '0', '--json'])
  assert.equal(result.code, 3)
  assert.match(result.err, /HTML-бэклог/)
})

test('now 1 --json: только задачи указанного агента, без забегов', (t) => {
  const dir = project(t)
  const db = open(dir)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  seedExecutor(db, { id: 'marketer', skills: ['marketing'] })
  seedCard(db, { phase: 'task', status: 'in_progress', holder: 'developer' })
  seedCard(db, { phase: 'task', status: 'ready', position: 1, skill: 'dev' })
  seedCard(db, { phase: 'task', status: 'ready', position: 2, skill: 'marketing', group: 'IM' })
  seedCard(db, { phase: 'request', status: 'new', skill: 'dev', title: 'Запрос dev' })
  db.close()

  const data = json(dir, ['now', '1', '--as', 'developer'])
  assert.equal(data.view, 1)
  assert.equal(data.executor, 'developer')
  assert.deepEqual(data.skills, ['dev'])
  assert.equal(data.cards.length, 3)
  assert.ok(data.cards.some((card: { title: string }) => card.title === 'Запрос dev'))
  assert.ok(Array.isArray(data.probableRuns))
  assert.equal(typeof data.untagged, 'number')
  assert.equal(data.suggestions, undefined)
  assert.equal(data.runs, undefined)
  assert.equal(data.currentRun, undefined)
})

test('now 2 --json: по блоку на агента', (t) => {
  const dir = project(t)
  const db = open(dir)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  seedExecutor(db, { id: 'marketer', skills: ['marketing'] })
  const devCard = seedCard(db, { phase: 'task', status: 'in_progress', holder: 'developer' })
  seedCard(db, { phase: 'task', status: 'ready', position: 1, skill: 'dev' })
  seedCard(db, { phase: 'task', status: 'ready', position: 2, skill: 'marketing', group: 'IM' })
  db.close()

  const data = json(dir, ['now', '2', '--as', 'developer'])
  assert.equal(data.view, 2)
  assert.deepEqual(data.executors.map((item: { id: string }) => item.id), ['marketer'])
  assert.equal(
    data.executors.some((item: { cards: Array<{ id: string }> }) =>
      item.cards.some((card) => card.id === devCard.id),
    ),
    false,
  )
  assert.equal('executor' in data, false)
})

test('now 3: фильтры --group, --status, --skill и --mine через CLI', (t) => {
  const dir = project(t)
  const db = open(dir)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  seedCard(db, { phase: 'task', status: 'ready', position: 1 }) // UI-1
  seedCard(db, { phase: 'task', status: 'ready', position: 2, group: 'IM', skill: 'marketing' }) // IM-1
  seedCard(db, { phase: 'task', status: 'review', position: 3, holder: 'developer', group: 'OPS' }) // OPS-1
  db.close()

  const byGroup = json(dir, ['now', '3', '--group', 'IM'])
  assert.deepEqual(byGroup.queue.map((card: { id: string }) => card.id), ['IM-1'])

  const bySkill = json(dir, ['now', '3', '--skill', 'marketing'])
  assert.deepEqual(bySkill.queue.map((card: { id: string }) => card.id), ['IM-1'])

  const byStatus = json(dir, ['now', '3', '--status', 'review'])
  assert.deepEqual(byStatus.queue.map((card: { id: string }) => card.id), ['OPS-1'])

  const mine = json(dir, ['now', '3', '--mine', '--as', 'developer'])
  assert.deepEqual(mine.queue.map((card: { id: string }) => card.id), ['OPS-1'])
})

test('now 3: отменённые запросы не показываются', (t) => {
  const dir = project(t)
  const db = open(dir)
  seedCard(db, { phase: 'request', status: 'new', title: 'Открытый' })
  seedCard(db, { phase: 'request', status: 'cancelled', title: 'Отменённый' })
  db.close()

  const data = json(dir, ['now', '3'])
  assert.deepEqual(data.queue.map((card: { title: string }) => card.title), ['Открытый'])
})

test('now с неизвестной вкладкой — код 3', (t) => {
  const dir = project(t)
  const out = run(dir, ['now', '9'])
  assert.equal(out.code, 3)
  assert.match(out.err, /вкладка/)
})

test('now 3: --phase, --limit и --all через CLI', (t) => {
  const dir = project(t)
  const db = open(dir)
  for (let i = 1; i <= 3; i++) seedCard(db, { phase: 'task', status: 'ready', position: i })
  seedCard(db)
  seedCard(db)
  db.close()

  const phaseRequest = json(dir, ['now', '3', '--phase', 'request'])
  assert.equal(phaseRequest.queue.length, 2)

  const phaseTask = json(dir, ['now', '3', '--phase', 'task'])
  assert.equal(phaseTask.queue.length, 3)

  const limited = json(dir, ['now', '3', '--limit', '1'])
  assert.equal(limited.queue.length, 1)

  const all = json(dir, ['now', '3', '--all'])
  assert.equal(all.queue.length, 5)

  const bad = run(dir, ['now', '3', '--phase', 'wat'])
  assert.equal(bad.code, 3)
  assert.match(bad.err, /--phase/)
})

test('now не печатает ANSI в пайпе и в --json', (t) => {
  const dir = project(t)
  const db = open(dir)
  seedExecutor(db, { id: 'developer', skills: ['dev'] })
  seedCard(db, { phase: 'task', status: 'in_progress', holder: 'developer' })
  db.close()

  const pipe = run(dir, ['now', '2', '--as', 'developer'])
  assert.equal(pipe.code, 0, pipe.err)
  assert.doesNotMatch(pipe.out, ANSI)

  const asJson = run(dir, ['now', '2', '--as', 'developer', '--json'])
  assert.equal(asJson.code, 0, asJson.err)
  assert.doesNotMatch(asJson.out, ANSI)
})
