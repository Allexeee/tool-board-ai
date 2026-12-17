import type { DatabaseSync } from 'node:sqlite'
import { nowIso } from './clock.ts'

export const SCHEMA_VERSION = 22

/** Схема v2: spec/acceptance, версии spec и режимы ревью. */
const DDL = `
create table meta (key text primary key, value text not null);

create table executors (
  id text primary key,
  kind text not null,
  skills text not null default '[]',
  run_size integer not null default 3,
  worktree text,
  last_seen text
);

create table groups (
  prefix text primary key,
  next_seq integer not null default 1,
  name text,
  created_at text not null
);

create table tags (
  name text primary key,
  description text,
  created_at text not null
);

create table cards (
  id text primary key,
  group_prefix text not null,
  group_seq integer not null,
  title text not null,
  body text not null default '',
  acceptance text not null default '',
  phase text not null default 'request',
  status text not null,
  skill text,
  importance integer,
  urgency integer,
  position integer,
  saved_position integer,
  needs_merge integer not null default 1,
  review_required integer not null default 0,
  plan_waived integer not null default 0,
  scope text not null default '[]',
  tags text not null default '[]',
  legacy_ids text not null default '[]',
  severity text,
  origin_card_id text,
  summary text,
  holder text,
  run_id text,
  branch text,
  attempt integer not null default 1,
  spec_rev integer not null default 1,
  review_reopens integer not null default 0,
  merge_commit text,
  main_commit text,
  owner_acceptance integer not null default 0,
  owner_acceptance_manual integer not null default 0,
  needs_confirmation integer not null default 0,
  demons integer not null default 0,
  bubbles integer not null default 0,
  in_dev integer not null default 0,
  in_main integer not null default 0,
  reverted_at text,
  revert_commit text,
  waive_deps integer not null default 0,
  lease_until text,
  previous_holder text,
  created_at text not null,
  updated_at text not null,
  shaped_at text,
  approved_at text,
  done_at text,
  cancel_reason text,
  note text,
  skip_reason text,
  skipped_at text,
  wait_answer integer not null default 0,
  wait_external integer not null default 0,
  waiting_note text
);
create index idx_cards_status on cards(status);
create index idx_cards_phase on cards(phase, position);

create table steps (
  card_id text not null references cards(id) on delete cascade,
  seq integer not null,
  text text not null,
  done integer not null default 0,
  done_at text,
  primary key (card_id, seq)
);

create table refs (
  id integer primary key autoincrement,
  card_id text not null references cards(id) on delete cascade,
  kind text not null,
  value text not null,
  title text,
  created_at text not null
);

create table deps (
  from_id text not null,
  to_id text not null,
  primary key (from_id, to_id)
);

create table discussion (
  id integer primary key autoincrement,
  card_id text not null references cards(id) on delete cascade,
  author text not null,
  kind text not null,
  text text not null,
  status text not null default 'open',
  answer_to integer,
  created_at text not null,
  answered_at text
);

create table events (
  id integer primary key autoincrement,
  at text not null,
  type text not null,
  actor text not null,
  subject text not null,
  before text,
  after text,
  note text,
  basis text
);
create index idx_events_subject on events(subject, id);

create table runs (
  id text primary key,
  executor_id text not null,
  status text not null,
  created_at text not null,
  started_at text,
  ended_at text,
  lease_until text,
  review integer not null default 0,
  review_mode text,
  note text
);
create unique index idx_runs_active on runs(executor_id)
  where status = 'active';

create table run_cards (
  run_id text not null references runs(id) on delete cascade,
  card_id text not null,
  position integer not null,
  status text not null,
  primary key (run_id, card_id)
);

create table run_notes (
  id integer primary key autoincrement,
  run_id text not null,
  actor text not null,
  text text not null,
  at text not null
);
create index idx_run_notes_run on run_notes(run_id, id);

create table decisions (
  id text primary key,
  card_id text,
  kind text not null,
  text text not null,
  status text not null default 'actual',
  superseded_by text,
  author text not null,
  created_at text not null,
  updated_at text not null
);

create table reviews (
  id integer primary key autoincrement,
  card_id text not null,
  reviewer text not null,
  verdict text not null,
  note text,
  at text not null,
  kind text not null default 'run',
  mode text,
  spec_rev integer,
  plan_compliance text,
  acceptance text
);

create table review_packages (
  id integer primary key autoincrement,
  at text not null,
  actor text not null,
  since text,
  verdict text not null,
  note text,
  cards text not null default '[]',
  commits text not null default '[]',
  findings text not null default '[]'
);

create table counters (
  id integer primary key autoincrement,
  name text not null unique,
  created_at text not null
);

create table counter_cards (
  counter_id integer not null references counters(id) on delete cascade,
  card_id text not null references cards(id) on delete cascade,
  added_at text not null,
  primary key (counter_id, card_id)
);
`

/** Добавляет поля v2 к существующей базе v1 без пересоздания таблиц. */
const MIGRATE_V1_TO_V2 = `
alter table cards add column acceptance text not null default '';
alter table cards add column spec_rev integer not null default 1;
alter table cards add column review_reopens integer not null default 0;
alter table reviews add column kind text not null default 'run';
alter table reviews add column mode text;
alter table reviews add column spec_rev integer;
alter table reviews add column plan_compliance text;
alter table runs add column review_mode text;
`

/** Теги; автотег находок ревью выполняется отдельно после проверки колонки. */
const MIGRATE_V2_TO_V3 = `
alter table cards add column tags text not null default '[]';
`

/** История проходов ревью: старый runs.note переезжает первой записью. */
const MIGRATE_V3_TO_V4 = `
create table run_notes (
  id integer primary key autoincrement,
  run_id text not null,
  actor text not null,
  text text not null,
  at text not null
);
create index idx_run_notes_run on run_notes(run_id, id);
`

/** Осознанный отказ от плана: маленькая задача без шагов. */
const MIGRATE_V4_TO_V5 = `
alter table cards add column plan_waived integer not null default 0;
`

/** Результат сверки acceptance в вердикте ревью. */
const MIGRATE_V5_TO_V6 = `
alter table reviews add column acceptance text;
`

/** Старые ID карточки после rekey: поиск и связь с ветками/коммитами. */
const MIGRATE_V6_TO_V7 = `
alter table cards add column legacy_ids text not null default '[]';
`

/** Проход пакетного ревью: карточки, коммиты, вердикт и находки одной записью. */
const MIGRATE_V7_TO_V8 = `
create table review_packages (
  id integer primary key autoincrement,
  at text not null,
  actor text not null,
  since text,
  verdict text not null,
  note text,
  cards text not null default '[]',
  commits text not null default '[]',
  findings text not null default '[]'
);
`

/** Пакетный релиз: коммит main, которым карточка попала в main через cherry-pick. */
const MIGRATE_V8_TO_V9 = `
alter table cards add column main_commit text;
`

/** Реестр тегов: свободные строки карточек получают словарь проекта. */
const MIGRATE_V9_TO_V10 = `
create table if not exists tags (
  name text primary key,
  description text,
  created_at text not null
);
`

/** Приёмка владельцем: флаг, ручной выбор и статус acceptance. */
const MIGRATE_V10_TO_V11 = `
alter table cards add column owner_acceptance integer not null default 0;
alter table cards add column owner_acceptance_manual integer not null default 0;
`

/** Демон: счётчик ручных понижений карточки. */
const MIGRATE_V11_TO_V12 = `
alter table cards add column demons integer not null default 0;
`

/** v12 → v13: шкала важности и срочности 1–5, старые нули становятся 1. */
const MIGRATE_V12_TO_V13 = `
update cards set importance = 1 where importance = 0;
update cards set urgency = 1 where urgency = 0;
`

/** v13 → v14: прогресс пузыря — сколько шагов карточка накопила к подъёму. */
const MIGRATE_V13_TO_V14 = `
alter table cards add column bubbles integer not null default 0;
`

/** v14 → v15: запросы и задачи одного навыка делят одну очередь позиций. */
const MIGRATE_V14_TO_V15 = `
with ranked as (
  select id, row_number() over (
    partition by coalesce(nullif(trim(skill), ''), 'executors')
    order by position, case phase when 'request' then 0 else 1 end, created_at, id
  ) as rn
  from cards
  where position is not null
    and status in ('new', 'shaping', 'waiting', 'ready', 'booked', 'in_progress', 'review', 'approval', 'acceptance')
)
update cards set position = (select rn from ranked where ranked.id = cards.id)
where id in (select id from ranked);
`

/** v15 → v16: флаг «понадобится подтверждение владельца». */
const MIGRATE_V15_TO_V16 = `
alter table cards add column needs_confirmation integer not null default 0;
`

/** v16 → v17: blocked не занимает место в очереди, остальные перенумерованы. */
const MIGRATE_V16_TO_V17 = `
update cards set position = null where status = 'blocked';
with ranked as (
  select id, row_number() over (
    partition by coalesce(nullif(trim(skill), ''), 'executors')
    order by position, case phase when 'request' then 0 else 1 end, created_at, id
  ) as rn
  from cards
  where position is not null
    and status in ('new', 'shaping', 'waiting', 'ready', 'booked', 'in_progress', 'review', 'approval', 'acceptance')
)
update cards set position = (select rn from ranked where ranked.id = cards.id)
where id in (select id from ranked);
`

/** v17 → v18: основание owner-действия в журнале. Старые события остаются без основания. */
const MIGRATE_V17_TO_V18 = `
alter table events add column basis text;
`

/** v18 → v19: waiting не занимает номерную очередь; прежнее место хранится отдельно. */
const MIGRATE_V18_TO_V19 = `
alter table cards add column saved_position integer;
update cards set saved_position = position where status = 'waiting' and position is not null;
update cards set position = null where status in ('waiting', 'blocked');
with ranked as (
  select id, row_number() over (
    partition by coalesce(nullif(trim(skill), ''), 'executors')
    order by position, case phase when 'request' then 0 else 1 end, created_at, id
  ) as rn
  from cards
  where position is not null
    and status in ('new', 'shaping', 'ready', 'booked', 'in_progress', 'review', 'approval', 'acceptance')
)
update cards set position = (select rn from ranked where ranked.id = cards.id)
where id in (select id from ranked);
`

/** v19 → v20: причина пропуска карточки при сборке забега. */
const MIGRATE_V19_TO_V20_SKIP_REASON = `
alter table cards add column skip_reason text;
`

const MIGRATE_V19_TO_V20_SKIPPED_AT = `
alter table cards add column skipped_at text;
`

/** v20 → v21: у waiting две ручные причины; статуса blocked больше нет. */
const MIGRATE_V20_TO_V21_WAIT = `
alter table cards add column wait_answer integer not null default 0;
alter table cards add column wait_external integer not null default 0;
alter table cards add column waiting_note text;
`

/** v21 → v22: именованные счётчики карточек и их состав. */
const MIGRATE_V21_TO_V22_COUNTERS = `
create table if not exists counters (
  id integer primary key autoincrement,
  name text not null unique,
  created_at text not null
);
create table if not exists counter_cards (
  counter_id integer not null references counters(id) on delete cascade,
  card_id text not null references cards(id) on delete cascade,
  added_at text not null,
  primary key (counter_id, card_id)
);
`

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(
    db.prepare("select 1 as found from sqlite_master where type = 'table' and name = ?").get(name),
  )
}

/**
 * Старые blocked-карточки становятся waiting с причиной: открытый вопрос —
 * ожидание ответа; незакрытые зависимости задачи — только зависимость;
 * запрос с зависимостями и любой blocked без вопроса — внешнее ожидание с
 * пометкой. Место blocked не восстанавливается: карточка вернётся в конец.
 * run_cards: wait-запрос остаётся в забеге, задача выходит из него.
 */
function migrateBlockedToWaiting(db: DatabaseSync): void {
  if (!hasTable(db, 'cards')) return
  const columns = (db.prepare('pragma table_info(cards)').all() as Array<{ name: string }>).map(
    (row) => row.name,
  )
  if (!columns.includes('wait_answer')) return

  const hasDiscussion = hasTable(db, 'discussion')
  const hasDeps = hasTable(db, 'deps')
  const hasEvents = hasTable(db, 'events')
  const has = (name: string): boolean => columns.includes(name)

  // Синтетические базы старых версий могут не иметь части колонок: без фазы
  // и статуса конвертировать нечего, остальные отсутствующие считаем null.
  if (!has('status') || !has('phase')) return

  // Синтетические базы старых версий могут не иметь части колонок: берём
  // только существующие, отсутствующие считаем null.
  const select = [
    'id',
    'phase',
    has('note') ? 'note' : 'null as note',
    has('previous_holder') ? 'previous_holder' : 'null as previous_holder',
  ].join(', ')
  const rows = db
    .prepare(`select ${select} from cards where status = 'blocked' order by id`)
    .all() as Array<{
    id: string
    phase: string
    note: string | null
    previous_holder: string | null
  }>

  const openQuestion = hasDiscussion
    ? db.prepare(
        "select 1 as found from discussion where card_id = ? and kind = 'question' and status = 'open' limit 1",
      )
    : null
  const depsOf = hasDeps
    ? db.prepare('select to_id from deps where from_id = ?')
    : null
  const dependency = db.prepare(
    `select status, ${has('waive_deps') ? 'waive_deps' : '0 as waive_deps'} from cards where id = ?`,
  )
  const lastTaker = hasEvents
    ? db.prepare(
        "select actor from events where subject = ? and type = 'card.taken' order by id desc limit 1",
      )
    : null

  const depsSatisfied = (id: string): boolean => {
    if (!depsOf) return true
    for (const dep of depsOf.all(id) as Array<{ to_id: string }>) {
      const row = dependency.get(dep.to_id) as
        | { status: string; waive_deps: number }
        | undefined
      if (!row) continue
      if (row.status === 'review' || row.status === 'done') continue
      if (row.status === 'cancelled' && row.waive_deps === 1) continue
      return false
    }
    return true
  }

  for (const row of rows) {
    const question = openQuestion ? Boolean(openQuestion.get(row.id)) : false
    const depsReady = depsSatisfied(row.id)
    let waitAnswer = 0
    let waitExternal = 0
    let waitingNote: string | null = null

    if (question) {
      waitAnswer = 1
    } else if (row.phase === 'task' && !depsReady) {
      // причина — только зависимость, ручных причин нет
    } else if (row.phase === 'request' && !depsReady) {
      waitExternal = 1
      waitingNote = 'перенесено из blocked: запрос ждёт зависимость'
    } else if (row.note && row.note.trim() !== '') {
      waitExternal = 1
      waitingNote = row.note.trim()
    } else {
      waitExternal = 1
      waitingNote = 'перенесено из blocked'
    }

    const taker = lastTaker?.get(row.id) as { actor: string } | undefined
    const sets = ["status = 'waiting'"]
    const params: Array<string | number | null> = []

    if (has('holder')) sets.push('holder = null')
    if (has('lease_until')) sets.push('lease_until = null')
    if (has('run_id')) {
      sets.push("run_id = case when phase = 'request' then run_id else null end")
    }
    if (has('position')) sets.push('position = null')
    if (has('saved_position')) sets.push('saved_position = null')
    if (has('previous_holder')) {
      sets.push('previous_holder = coalesce(previous_holder, ?, ?)')
      params.push(row.previous_holder, taker?.actor ?? null)
    }
    sets.push('wait_answer = ?', 'wait_external = ?', 'waiting_note = ?')
    params.push(waitAnswer, waitExternal, waitingNote)
    if (has('updated_at')) {
      sets.push('updated_at = ?')
      params.push(nowIso())
    }
    params.push(row.id)

    db.prepare(`update cards set ${sets.join(', ')} where id = ?`).run(...params)
  }

  if (hasTable(db, 'run_cards')) {
    db.prepare(
      `update run_cards set status = case
         when (select phase from cards where cards.id = run_cards.card_id) = 'request'
           then 'waiting'
         else 'dropped'
       end
       where status = 'blocked'`,
    ).run()
  }

  // blocked больше не занимает место; очередь перенумеровывается без дыр.
  db.exec(`
    with ranked as (
      select id, row_number() over (
        partition by coalesce(nullif(trim(skill), ''), 'executors')
        order by position, case phase when 'request' then 0 else 1 end, created_at, id
      ) as rn
      from cards
      where position is not null
        and status in ('new', 'shaping', 'ready', 'booked', 'in_progress', 'review', 'approval', 'acceptance')
    )
    update cards set position = (select rn from ranked where ranked.id = cards.id)
    where id in (select id from ranked);
  `)
}

/** Наполняет реестр служебными тегами и тегами существующих карточек. */
function seedTags(db: DatabaseSync): void {
  const hasCards = db
    .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'cards'")
    .get()
  const hasTags = hasCards
    ? (db.prepare('pragma table_info(cards)').all() as Array<{ name: string }>).some(
        (row) => row.name === 'tags',
      )
    : false

  const insert = db.prepare(
    'insert or ignore into tags (name, description, created_at) values (?, null, ?)',
  )
  const at = nowIso()
  for (const name of ['new', 'improve', 'review', 'idea']) insert.run(name, at)

  if (!hasTags) return
  const rows = db
    .prepare('select distinct value from cards, json_each(cards.tags)')
    .all() as Array<{ value: string }>
  for (const row of rows) {
    if (row.value.trim() !== '') insert.run(row.value.trim().toLowerCase(), at)
  }
}

export function schemaVersionOf(db: DatabaseSync): number {
  const hasMeta = db
    .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'meta'")
    .get()
  if (!hasMeta) return 0

  const row = db.prepare("select value from meta where key = 'schemaVersion'").get() as
    | { value: string }
    | undefined
  return row ? Number(row.value) : 0
}

/** Создаёт схему v2 или обновляет v1; на актуальной базе ничего не делает. */
export function migrate(db: DatabaseSync): number {
  const from = schemaVersionOf(db)
  if (from >= SCHEMA_VERSION) return from

  db.exec('begin immediate')
  try {
    if (from === 0) db.exec(DDL)
    else if (from === 1) {
      db.exec(MIGRATE_V1_TO_V2)
      db.exec(MIGRATE_V2_TO_V3)
      db.exec(MIGRATE_V3_TO_V4)
      db.exec(MIGRATE_V4_TO_V5)
    } else if (from === 2) {
      db.exec(MIGRATE_V2_TO_V3)
      db.exec(MIGRATE_V3_TO_V4)
      db.exec(MIGRATE_V4_TO_V5)
    } else if (from === 3) {
      db.exec(MIGRATE_V3_TO_V4)
      db.exec(MIGRATE_V4_TO_V5)
    } else if (from === 4) {
      db.exec(MIGRATE_V4_TO_V5)
    } else if (
      from !== 5 &&
      from !== 6 &&
      from !== 7 &&
      from !== 8 &&
      from !== 9 &&
      from !== 10 &&
      from !== 11 &&
      from !== 12 &&
      from !== 13 &&
      from !== 14 &&
      from !== 15 &&
      from !== 16 &&
      from !== 17 &&
      from !== 18 &&
      from !== 19 &&
      from !== 20 &&
      from !== 21
    ) {
      throw new Error(`нет миграции схемы ${from} → ${SCHEMA_VERSION}`)
    }

    // Синтетические базы тестов могут не иметь reviews/cards: тогда колонку некуда добавить.
    if (from >= 1 && from < 6) {
      const hasReviews = db
        .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'reviews'")
        .get()
      if (hasReviews) db.exec(MIGRATE_V5_TO_V6)
    }
    if (from >= 1 && from < 7) {
      const hasCards = db
        .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'cards'")
        .get()
      if (hasCards) db.exec(MIGRATE_V6_TO_V7)
    }
    if (from >= 1 && from < 8) db.exec(MIGRATE_V7_TO_V8)
    if (from >= 1 && from < 9) {
      const hasCards = db
        .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'cards'")
        .get()
      if (hasCards) db.exec(MIGRATE_V8_TO_V9)
    }
    if (from < 10) {
      db.exec(MIGRATE_V9_TO_V10)
      seedTags(db)
    }
    if (from >= 1 && from < 11) {
      const hasCards = db
        .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'cards'")
        .get()
      if (hasCards) db.exec(MIGRATE_V10_TO_V11)
    }
    if (from >= 1 && from < 12) {
      const hasCards = db
        .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'cards'")
        .get()
      if (hasCards) db.exec(MIGRATE_V11_TO_V12)
    }
    if (from >= 1 && from < 13) {
      const columns = (
        db.prepare('pragma table_info(cards)').all() as Array<{ name: string }>
      ).map((row) => row.name)
      if (columns.includes('importance') && columns.includes('urgency')) {
        db.exec(MIGRATE_V12_TO_V13)
      }
    }
    if (from >= 1 && from < 14) {
      const columns = (
        db.prepare('pragma table_info(cards)').all() as Array<{ name: string }>
      ).map((row) => row.name)
      if (columns.includes('demons') && !columns.includes('bubbles')) {
        db.exec(MIGRATE_V13_TO_V14)
      }
    }
    if (from >= 1 && from < 15) {
      const hasCards = db
        .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'cards'")
        .get()
      if (hasCards) {
        const columns = (
          db.prepare('pragma table_info(cards)').all() as Array<{ name: string }>
        ).map((row) => row.name)
        const needed = ['id', 'phase', 'status', 'skill', 'position', 'created_at']
        if (needed.every((name) => columns.includes(name))) {
          db.exec(MIGRATE_V14_TO_V15)
        }
      }
    }
    if (from >= 1 && from < 16) {
      const hasCards = db
        .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'cards'")
        .get()
      if (hasCards) {
        const columns = (
          db.prepare('pragma table_info(cards)').all() as Array<{ name: string }>
        ).map((row) => row.name)
        if (!columns.includes('needs_confirmation')) {
          db.exec(MIGRATE_V15_TO_V16)
        }
      }
    }
    if (from >= 1 && from < 17) {
      const hasCards = db
        .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'cards'")
        .get()
      if (hasCards) {
        const columns = (
          db.prepare('pragma table_info(cards)').all() as Array<{ name: string }>
        ).map((row) => row.name)
        if (columns.includes('status') && columns.includes('position')) {
          db.exec(MIGRATE_V16_TO_V17)
        }
      }
    }
    if (from >= 1 && from < 18) {
      const hasEvents = db
        .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'events'")
        .get()
      if (hasEvents) {
        const columns = (
          db.prepare('pragma table_info(events)').all() as Array<{ name: string }>
        ).map((row) => row.name)
        if (!columns.includes('basis')) db.exec(MIGRATE_V17_TO_V18)
      }
    }
    if (from >= 1 && from < 19) {
      const hasCards = db
        .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'cards'")
        .get()
      if (hasCards) {
        const columns = (
          db.prepare('pragma table_info(cards)').all() as Array<{ name: string }>
        ).map((row) => row.name)
        if (columns.includes('position') && !columns.includes('saved_position')) {
          db.exec(MIGRATE_V18_TO_V19)
        }
      }
    }
    if (from >= 1 && from < 20) {
      const hasCards = db
        .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'cards'")
        .get()
      if (hasCards) {
        const columns = (
          db.prepare('pragma table_info(cards)').all() as Array<{ name: string }>
        ).map((row) => row.name)
        if (!columns.includes('skip_reason')) db.exec(MIGRATE_V19_TO_V20_SKIP_REASON)
        if (!columns.includes('skipped_at')) db.exec(MIGRATE_V19_TO_V20_SKIPPED_AT)
      }
    }
    if (from >= 1 && from < 21) {
      const hasCards = db
        .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'cards'")
        .get()
      if (hasCards) {
        const columns = (
          db.prepare('pragma table_info(cards)').all() as Array<{ name: string }>
        ).map((row) => row.name)
        if (!columns.includes('wait_answer')) db.exec(MIGRATE_V20_TO_V21_WAIT)
        migrateBlockedToWaiting(db)
      }
    }
    if (from >= 1 && from < 22) {
      db.exec(MIGRATE_V21_TO_V22_COUNTERS)
    }

    if (from === 1 || from === 2) {
      const hasOrigin = (db.prepare('pragma table_info(cards)').all() as Array<{ name: string }>).some(
        (row) => row.name === 'origin_card_id',
      )
      if (hasOrigin) {
        db.exec(`update cards set tags = '["review"]' where origin_card_id is not null`)
      }
    }

    // Старый runs.note — первая запись истории. Таблицы runs может не быть
    // в синтетических базах тестов: тогда переносить нечего.
    if (from < 4) {
      const hasRuns = db
        .prepare("select 1 as found from sqlite_master where type = 'table' and name = 'runs'")
        .get()
      if (hasRuns) {
        db.exec(
          `insert into run_notes (run_id, actor, text, at)
           select id, 'system', note, coalesce(ended_at, started_at, created_at)
           from runs where note is not null and trim(note) != ''`,
        )
      }
    }
    db.prepare(
      "insert into meta (key, value) values ('schemaVersion', ?) " +
        'on conflict(key) do update set value = excluded.value',
    ).run(String(SCHEMA_VERSION))
    db.exec('commit')
  } catch (error) {
    db.exec('rollback')
    throw error
  }

  return SCHEMA_VERSION
}
