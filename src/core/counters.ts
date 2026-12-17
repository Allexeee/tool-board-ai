import type { DatabaseSync } from 'node:sqlite'
import { UserError } from '../cli/errors.ts'
import { nowIso } from './clock.ts'
import { tx } from './db.ts'
import { appendEvent } from './events.ts'
import type { CardStatus } from './types.ts'

export interface CounterCard {
  id: string
  title: string
  status: CardStatus
  skill: string | null
}

export interface Counter {
  id: number
  name: string
  createdAt: string
  cards: CounterCard[]
}

interface CounterRow {
  id: number
  name: string
  created_at: string
}

function cleanName(raw: string, message = 'нужно название счётчика'): string {
  const name = raw.trim()
  if (!name) throw new UserError(3, message)
  return name
}

function cleanActor(raw: string): string {
  const actor = raw.trim()
  if (!actor) throw new UserError(3, 'нужен исполнитель')
  return actor
}

function cardsOf(db: DatabaseSync, counterId: number): CounterCard[] {
  return db
    .prepare(
      `select cards.id as id, cards.title as title, cards.status as status, cards.skill as skill
       from counter_cards join cards on cards.id = counter_cards.card_id
       where counter_cards.counter_id = ?
       order by cards.id`,
    )
    .all(counterId) as unknown as CounterCard[]
}

function toCounter(db: DatabaseSync, row: CounterRow): Counter {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    cards: cardsOf(db, row.id),
  }
}

function findRow(db: DatabaseSync, raw: string): CounterRow | undefined {
  const name = cleanName(raw)
  return db.prepare('select id, name, created_at from counters where name = ?').get(name) as
    | CounterRow
    | undefined
}

function requireRow(db: DatabaseSync, raw: string): CounterRow {
  const name = cleanName(raw)
  const row = findRow(db, name)
  if (!row) throw new UserError(3, `счётчик «${name}» не найден`)
  return row
}

function requireCardId(db: DatabaseSync, raw: string): string {
  const id = raw.trim()
  if (!id) throw new UserError(3, 'нужен ID карточки')
  const found = db.prepare('select 1 as found from cards where id = ?').get(id)
  if (!found) throw new UserError(3, `карточка ${id} не найдена`)
  return id
}

export function listCounters(db: DatabaseSync): Counter[] {
  const rows = db
    .prepare('select id, name, created_at from counters order by id')
    .all() as unknown as CounterRow[]
  return rows.map((row) => toCounter(db, row))
}

export function createCounter(
  db: DatabaseSync,
  input: { name: string; actor: string },
): Counter {
  const name = cleanName(input.name)
  const actor = cleanActor(input.actor)
  return tx(db, () => {
    if (findRow(db, name)) throw new UserError(3, `счётчик «${name}» уже есть`)
    const at = nowIso()
    const result = db
      .prepare('insert into counters (name, created_at) values (?, ?)')
      .run(name, at)
    const row = db
      .prepare('select id, name, created_at from counters where id = ?')
      .get(Number(result.lastInsertRowid)) as unknown as CounterRow
    const counter = toCounter(db, row)
    appendEvent(db, {
      type: 'counter.created',
      actor,
      subject: `counter:${counter.id}`,
      after: counter,
    })
    return counter
  })
}

export function renameCounter(
  db: DatabaseSync,
  input: { name: string; to: string; actor: string },
): Counter {
  const actor = cleanActor(input.actor)
  const to = cleanName(input.to, 'нужно новое название счётчика')
  return tx(db, () => {
    const row = requireRow(db, input.name)
    if (row.name === to) return toCounter(db, row)
    if (findRow(db, to)) throw new UserError(3, `счётчик «${to}» уже есть`)
    const before = toCounter(db, row)
    db.prepare('update counters set name = ? where id = ?').run(to, row.id)
    const after = toCounter(db, { ...row, name: to })
    appendEvent(db, {
      type: 'counter.renamed',
      actor,
      subject: `counter:${row.id}`,
      before,
      after,
      note: `${row.name} → ${to}`,
    })
    return after
  })
}

export function removeCounter(
  db: DatabaseSync,
  input: { name: string; actor: string },
): Counter {
  const actor = cleanActor(input.actor)
  return tx(db, () => {
    const row = requireRow(db, input.name)
    const before = toCounter(db, row)
    db.prepare('delete from counter_cards where counter_id = ?').run(row.id)
    db.prepare('delete from counters where id = ?').run(row.id)
    appendEvent(db, {
      type: 'counter.removed',
      actor,
      subject: `counter:${row.id}`,
      before,
    })
    return before
  })
}

export function includeCounterCard(
  db: DatabaseSync,
  input: { name: string; cardId: string; actor: string },
): Counter {
  const actor = cleanActor(input.actor)
  return tx(db, () => {
    const row = requireRow(db, input.name)
    const cardId = requireCardId(db, input.cardId)
    const exists = db
      .prepare('select 1 as found from counter_cards where counter_id = ? and card_id = ?')
      .get(row.id, cardId)
    if (exists) return toCounter(db, row)
    db.prepare('insert into counter_cards (counter_id, card_id, added_at) values (?, ?, ?)').run(
      row.id,
      cardId,
      nowIso(),
    )
    const after = toCounter(db, row)
    appendEvent(db, {
      type: 'counter.card_added',
      actor,
      subject: `counter:${row.id}`,
      after,
      note: cardId,
    })
    return after
  })
}

export function excludeCounterCard(
  db: DatabaseSync,
  input: { name: string; cardId: string; actor: string },
): Counter {
  const actor = cleanActor(input.actor)
  return tx(db, () => {
    const row = requireRow(db, input.name)
    const cardId = requireCardId(db, input.cardId)
    const before = toCounter(db, row)
    const result = db
      .prepare('delete from counter_cards where counter_id = ? and card_id = ?')
      .run(row.id, cardId)
    if (result.changes === 0) return before
    const after = toCounter(db, row)
    appendEvent(db, {
      type: 'counter.card_removed',
      actor,
      subject: `counter:${row.id}`,
      before,
      after,
      note: cardId,
    })
    return after
  })
}
