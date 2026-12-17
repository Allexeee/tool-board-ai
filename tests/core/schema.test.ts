import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { migrate, schemaVersionOf, SCHEMA_VERSION } from '../../src/core/schema.ts'

function columns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name)
}

test('новый файл получает схему v3 с полями spec/review и tags', () => {
  const db = new DatabaseSync(':memory:')
  assert.equal(migrate(db), SCHEMA_VERSION)
  assert.equal(SCHEMA_VERSION, 22)
  assert.ok(columns(db, 'cards').includes('acceptance'))
  assert.ok(columns(db, 'cards').includes('legacy_ids'))
  assert.ok(columns(db, 'cards').includes('main_commit'))
  assert.ok(columns(db, 'cards').includes('owner_acceptance'))
  assert.ok(columns(db, 'cards').includes('owner_acceptance_manual'))
  assert.ok(columns(db, 'tags').includes('description'))
  assert.ok(columns(db, 'cards').includes('spec_rev'))
  assert.ok(columns(db, 'cards').includes('review_reopens'))
  assert.ok(columns(db, 'cards').includes('tags'))
  assert.ok(columns(db, 'reviews').includes('kind'))
  assert.ok(columns(db, 'reviews').includes('plan_compliance'))
  assert.ok(columns(db, 'reviews').includes('acceptance'))
  assert.ok(columns(db, 'runs').includes('review_mode'))
  assert.ok(columns(db, 'review_packages').includes('commits'))
  assert.ok(columns(db, 'events').includes('basis'))
  assert.ok(columns(db, 'cards').includes('saved_position'))
  assert.ok(columns(db, 'cards').includes('skip_reason'))
  assert.ok(columns(db, 'cards').includes('skipped_at'))
  assert.ok(columns(db, 'cards').includes('wait_answer'))
  assert.ok(columns(db, 'cards').includes('wait_external'))
  assert.ok(columns(db, 'cards').includes('waiting_note'))
  assert.ok(columns(db, 'counters').includes('name'))
  assert.ok(columns(db, 'counter_cards').includes('card_id'))
})

test('база v21 получает таблицы счётчиков', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table cards (id text primary key);
    insert into meta values ('schemaVersion', '21');`)
  assert.equal(migrate(db), SCHEMA_VERSION)
  assert.ok(columns(db, 'counters').includes('name'))
  assert.ok(columns(db, 'counter_cards').includes('card_id'))
})

test('база v10 получает поля приёмки владельцем', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table cards (id text primary key);
    insert into meta values ('schemaVersion', '10');
    insert into cards (id) values ('UI-1');`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  assert.ok(columns(db, 'cards').includes('owner_acceptance'))
  assert.ok(columns(db, 'cards').includes('owner_acceptance_manual'))
  const row = db
    .prepare('select owner_acceptance, owner_acceptance_manual from cards where id = ?')
    .get('UI-1') as { owner_acceptance: number; owner_acceptance_manual: number }
  assert.equal(row.owner_acceptance, 0)
  assert.equal(row.owner_acceptance_manual, 0)
})

test('база v7 получает таблицу пакетного ревью', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    insert into meta values ('schemaVersion', '7');`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  assert.ok(columns(db, 'review_packages').includes('findings'))
})

test('база v9 получает реестр тегов из карточек и служебных', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table cards (id text primary key, tags text not null default '[]');
    insert into meta values ('schemaVersion', '9');
    insert into cards (id, tags) values ('UI-1', '["ui","backend"]');`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  const names = (
    db.prepare('select name from tags order by name').all() as Array<{ name: string }>
  ).map((row) => row.name)
  assert.deepEqual(names, ['backend', 'idea', 'improve', 'new', 'review', 'ui'])
})

test('база v1 мигрирует без потери карточки', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table cards (id text primary key, body text not null default '', status text not null);
    create table reviews (id integer primary key autoincrement, card_id text not null,
      reviewer text not null, verdict text not null, note text, at text not null);
    create table runs (id text primary key, executor_id text not null, status text not null,
      created_at text not null, started_at text, ended_at text, lease_until text,
      review integer not null default 0, note text);
    insert into meta values ('schemaVersion', '1');
    insert into cards values ('UI-1', 'spec', 'ready');
    insert into reviews (card_id, reviewer, verdict, at) values ('UI-1', 'review', 'done', '2026-01-01');`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  assert.equal(schemaVersionOf(db), SCHEMA_VERSION)
  assert.equal((db.prepare('select count(*) as n from cards').get() as { n: number }).n, 1)
  assert.equal(columns(db, 'cards').includes('spec_rev'), true)
  assert.equal(columns(db, 'cards').includes('tags'), true)
})

test('база v5 мигрирует acceptance в reviews', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table reviews (id integer primary key autoincrement, card_id text not null,
      reviewer text not null, verdict text not null, note text, at text not null,
      kind text not null default 'run', mode text, spec_rev integer, plan_compliance text);
    insert into meta values ('schemaVersion', '5');
    insert into reviews (card_id, reviewer, verdict, at) values ('UI-1', 'r', 'done', '2026-01-01');`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  assert.ok(columns(db, 'reviews').includes('acceptance'))
  const row = db.prepare('select acceptance from reviews').get() as {
    acceptance: string | null
  }
  assert.equal(row.acceptance, null)
})

test('база v6 мигрирует legacy_ids', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table cards (id text primary key);
    insert into meta values ('schemaVersion', '6');
    insert into cards (id) values ('UI-1');`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  assert.ok(columns(db, 'cards').includes('legacy_ids'))
  const row = db.prepare('select legacy_ids from cards where id = ?').get('UI-1') as {
    legacy_ids: string
  }
  assert.equal(row.legacy_ids, '[]')
})

test('база v2 мигрирует tags и помечает находки review', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table cards (id text primary key, origin_card_id text);
    insert into meta values ('schemaVersion', '2');
    insert into cards values ('UI-1', 'UI-9');
    insert into cards values ('UI-2', null);`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  const rows = db.prepare('select id, tags from cards order by id').all() as Array<{
    id: string
    tags: string
  }>
  assert.deepEqual(JSON.parse(rows[0].tags), ['review'])
  assert.deepEqual(JSON.parse(rows[1].tags), [])
})

test('база v11 получает cards.demons=0', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table cards (id text primary key);
    insert into meta values ('schemaVersion', '11');
    insert into cards (id) values ('UI-1');`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  assert.ok(columns(db, 'cards').includes('demons'))
  const row = db.prepare('select demons from cards where id = ?').get('UI-1') as {
    demons: number
  }
  assert.equal(row.demons, 0)
})

test('база v12 переводит нулевые оценки в 1', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table cards (id text primary key, importance integer, urgency integer);
    insert into meta values ('schemaVersion', '12');
    insert into cards values ('UI-1', 0, 0);
    insert into cards values ('UI-2', 3, 0);
    insert into cards values ('UI-3', 5, 5);`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  const rows = db
    .prepare('select id, importance, urgency from cards order by id')
    .all() as Array<{ id: string; importance: number; urgency: number }>
  assert.deepEqual(
    rows.map((row) => [row.importance, row.urgency]),
    [
      [1, 1],
      [3, 1],
      [5, 5],
    ],
  )
})

test('база v14 сливает позиции запросов и задач', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table cards (
      id text primary key, phase text, status text, skill text,
      position integer, created_at text, importance integer, urgency integer
    );
    insert into meta values ('schemaVersion', '14');
    insert into cards values ('DEV-R', 'request', 'new', 'dev', 1, '2026-01-01', 1, 1);
    insert into cards values ('DEV-T1', 'task', 'ready', 'dev', 1, '2026-01-02', 1, 1);
    insert into cards values ('DEV-T2', 'task', 'ready', 'dev', 2, '2026-01-03', 1, 1);
    insert into cards values ('DEV-A', 'task', 'approval', 'dev', 3, '2026-01-04', 1, 1);
    insert into cards values ('DEV-ACC', 'task', 'acceptance', 'dev', 4, '2026-01-05', 1, 1);
    insert into cards values ('DEV-B', 'task', 'blocked', 'dev', 2, '2026-01-06', 1, 1);
    insert into cards values ('MKT', 'task', 'ready', 'marketing', 1, '2026-01-07', 1, 1);`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  const dev = (
    db
      .prepare(
        "select id, position from cards where skill = 'dev' and status not in ('blocked', 'waiting') order by position",
      )
      .all() as Array<{ id: string; position: number }>
  ).map((row) => ({ id: row.id, position: row.position }))
  assert.deepEqual(dev, [
    { id: 'DEV-R', position: 1 },
    { id: 'DEV-T1', position: 2 },
    { id: 'DEV-T2', position: 3 },
    { id: 'DEV-A', position: 4 },
    { id: 'DEV-ACC', position: 5 },
  ])
  assert.equal((db.prepare('select count(*) as n from cards').get() as { n: number }).n, 7)
  const waiting = db
    .prepare("select status, position from cards where id = 'DEV-B'")
    .get() as { status: string; position: number | null }
  assert.equal(waiting.status, 'waiting')
  assert.equal(waiting.position, null)
  const mkt = db.prepare("select position from cards where id = 'MKT'").get() as {
    position: number
  }
  assert.equal(mkt.position, 1)
})

test('база v16 переводит blocked в waiting и перенумеровывает', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table cards (
      id text primary key, phase text, status text, skill text,
      position integer, created_at text
    );
    insert into meta values ('schemaVersion', '16');
    insert into cards values ('DEV-1', 'task', 'ready', 'dev', 1, '2026-01-01');
    insert into cards values ('DEV-B', 'task', 'blocked', 'dev', 2, '2026-01-02');
    insert into cards values ('DEV-2', 'task', 'ready', 'dev', 3, '2026-01-03');`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  const migrated = db
    .prepare("select status, position from cards where id = 'DEV-B'")
    .get() as { status: string; position: number | null }
  assert.equal(migrated.status, 'waiting')
  assert.equal(migrated.position, null)
  const dev = (
    db
      .prepare(
        "select id, position from cards where status not in ('blocked', 'waiting') order by position",
      )
      .all() as Array<{ id: string; position: number }>
  ).map((row) => ({ id: row.id, position: row.position }))
  assert.deepEqual(dev, [
    { id: 'DEV-1', position: 1 },
    { id: 'DEV-2', position: 2 },
  ])
})

test('база v17 получает basis у событий и не теряет журнал', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table events (id integer primary key autoincrement, at text not null, type text not null,
      actor text not null, subject text not null, before text, after text, note text);
    insert into meta values ('schemaVersion', '17');
    insert into events (at, type, actor, subject) values ('2026-01-01', 'card.taken', 'developer', 'UI-1');`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  assert.ok(columns(db, 'events').includes('basis'))
  const row = db.prepare('select actor, basis from events').get() as {
    actor: string
    basis: string | null
  }
  assert.equal(row.actor, 'developer')
  assert.equal(row.basis, null)
})

test('база v18 получает saved_position и убирает waiting из очереди', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table cards (id text primary key, status text not null, position integer,
      phase text not null, skill text, created_at text not null);
    insert into meta values ('schemaVersion', '18');
    insert into cards values ('UI-1', 'waiting', 1, 'task', 'dev', '2026-01-01');
    insert into cards values ('UI-2', 'ready', 2, 'task', 'dev', '2026-01-02');`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  const waiting = db.prepare("select position, saved_position from cards where id = 'UI-1'").get() as {
    position: number | null
    saved_position: number | null
  }
  assert.equal(waiting.position, null)
  assert.equal(waiting.saved_position, 1)
  const ready = db.prepare("select position from cards where id = 'UI-2'").get() as {
    position: number
  }
  assert.equal(ready.position, 1)
})

test('база v19 получает причину пропуска', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table cards (id text primary key, status text not null, position integer,
      phase text not null, skill text, created_at text not null);
    insert into meta values ('schemaVersion', '19');
    insert into cards values ('UI-1', 'ready', 1, 'task', 'dev', '2026-01-01');`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  assert.ok(columns(db, 'cards').includes('skip_reason'))
  assert.ok(columns(db, 'cards').includes('skipped_at'))
  const row = db
    .prepare("select skip_reason, skipped_at from cards where id = 'UI-1'")
    .get() as { skip_reason: string | null; skipped_at: string | null }
  assert.equal(row.skip_reason, null)
  assert.equal(row.skipped_at, null)
})

test('база v19 с частичным skip_reason получает skipped_at', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table cards (id text primary key, status text not null, position integer,
      phase text not null, skill text, created_at text not null, skip_reason text);
    insert into meta values ('schemaVersion', '19');
    insert into cards values ('UI-1', 'ready', 1, 'task', 'dev', '2026-01-01', 'старая причина');`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  assert.ok(columns(db, 'cards').includes('skip_reason'))
  assert.ok(columns(db, 'cards').includes('skipped_at'))
  const row = db
    .prepare("select skip_reason, skipped_at from cards where id = 'UI-1'")
    .get() as { skip_reason: string | null; skipped_at: string | null }
  assert.equal(row.skip_reason, 'старая причина')
  assert.equal(row.skipped_at, null)
})

test('база v20 переводит blocked в waiting с причинами', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table cards (
      id text primary key, phase text not null, status text not null, skill text,
      position integer, saved_position integer, created_at text not null, updated_at text not null,
      note text, previous_holder text, holder text, run_id text, lease_until text
    );
    create table discussion (
      id integer primary key autoincrement, card_id text not null, author text not null,
      kind text not null, text text not null, status text not null,
      answer_to integer, created_at text not null, answered_at text
    );
    create table deps (from_id text not null, to_id text not null);
    create table events (
      id integer primary key autoincrement, at text not null, type text not null,
      actor text not null, subject text not null, before text, after text, note text
    );
    create table run_cards (run_id text not null, card_id text not null, position integer, status text not null);
    insert into meta values ('schemaVersion', '20');

    insert into cards values ('BLOCKER', 'task', 'ready', 'dev', 1, null, '2026-01-01', '2026-01-01', null, null, null, null, null);
    insert into cards values ('A', 'task', 'blocked', 'dev', 2, null, '2026-01-02', '2026-01-02', null, null, 'dev', 'RUN-1', null);
    insert into cards values ('B', 'task', 'blocked', 'dev', 3, null, '2026-01-03', '2026-01-03', 'заметка B', null, null, null, null);
    insert into cards values ('C', 'task', 'blocked', 'dev', 4, null, '2026-01-04', '2026-01-04', 'нет стенда', null, null, null, null);
    insert into cards values ('D', 'request', 'blocked', 'dev', 5, null, '2026-01-05', '2026-01-05', null, null, null, 'RUN-1', null);
    insert into cards values ('E', 'task', 'blocked', 'dev', 6, null, '2026-01-06', '2026-01-06', null, null, null, null, null);

    insert into discussion (card_id, author, kind, text, status, created_at)
      values ('A', 'dev', 'question', 'что?', 'open', '2026-01-02');
    insert into deps values ('B', 'BLOCKER');
    insert into deps values ('D', 'BLOCKER');
    insert into events (at, type, actor, subject) values ('2026-01-06', 'card.taken', 'developer', 'E');
    insert into run_cards values ('RUN-1', 'A', 1, 'blocked');
    insert into run_cards values ('RUN-1', 'D', 2, 'blocked');`)

  assert.equal(migrate(db), SCHEMA_VERSION)

  const rows = db
    .prepare(
      'select id, status, position, saved_position, wait_answer, wait_external, waiting_note, previous_holder, run_id from cards order by position, id',
    )
    .all() as Array<{
    id: string
    status: string
    position: number | null
    saved_position: number | null
    wait_answer: number
    wait_external: number
    waiting_note: string | null
    previous_holder: string | null
    run_id: string | null
  }>
  const byId = new Map(rows.map((row) => [row.id, row]))

  assert.equal(byId.get('A')!.status, 'waiting')
  assert.equal(byId.get('A')!.wait_answer, 1)
  assert.equal(byId.get('A')!.wait_external, 0)
  assert.equal(byId.get('A')!.position, null)
  assert.equal(byId.get('A')!.saved_position, null)

  // незакрытая зависимость задачи — только зависимость, note не становится причиной
  assert.equal(byId.get('B')!.status, 'waiting')
  assert.equal(byId.get('B')!.wait_answer, 0)
  assert.equal(byId.get('B')!.wait_external, 0)
  assert.equal(byId.get('B')!.waiting_note, null)

  // note без вопроса и зависимостей — внешнее ожидание
  assert.equal(byId.get('C')!.wait_external, 1)
  assert.equal(byId.get('C')!.waiting_note, 'нет стенда')

  // запрос с зависимостью — внешнее ожидание с пометкой
  assert.equal(byId.get('D')!.wait_external, 1)
  assert.match(byId.get('D')!.waiting_note ?? '', /запрос ждёт зависимость/)
  assert.equal(byId.get('D')!.run_id, 'RUN-1')

  // пустой blocked — внешнее ожидание с пометкой, previous_holder из истории
  assert.equal(byId.get('E')!.wait_external, 1)
  assert.equal(byId.get('E')!.waiting_note, 'перенесено из blocked')
  assert.equal(byId.get('E')!.previous_holder, 'developer')
  assert.equal(byId.get('E')!.run_id, null)

  const runRows = db
    .prepare('select card_id, status from run_cards order by card_id')
    .all() as Array<{ card_id: string; status: string }>
  assert.deepEqual(
    runRows.map((row) => ({ card_id: row.card_id, status: row.status })),
    [
      { card_id: 'A', status: 'dropped' },
      { card_id: 'D', status: 'waiting' },
    ],
  )
})

test('база v13 получает bubbles=0', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`create table meta (key text primary key, value text not null);
    create table cards (id text primary key, demons integer not null default 0);
    insert into meta values ('schemaVersion', '13');
    insert into cards values ('UI-1', 2);`)

  assert.equal(migrate(db), SCHEMA_VERSION)
  assert.ok(columns(db, 'cards').includes('bubbles'))
  const row = db.prepare('select bubbles from cards where id = ?').get('UI-1') as {
    bubbles: number
  }
  assert.equal(row.bubbles, 0)
})
