import { openDb } from '../../core/db.ts'
import {
  createCounter,
  excludeCounterCard,
  includeCounterCard,
  listCounters,
  removeCounter,
  renameCounter,
  type Counter,
} from '../../core/counters.ts'
import { findProject } from '../../core/project.ts'
import { STATUS_LABEL } from '../../core/status-labels.ts'
import { stringFlag, type ParsedArgs } from '../args.ts'
import { actorFlag } from '../authority.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

const USAGE =
  'board counter add <name> | list | rename <old> <new> | remove <name> | include <name> <ID> | exclude <name> <ID>'

export default async function command(args: ParsedArgs) {
  const project = findProject(process.cwd())
  if (!project) throw new UserError(3, 'проект не найден: выполните board init')
  const db = openDb(project.dbPath)
  const actor = (): string => actorFlag(args, `${USAGE} --as <исполнитель>`)

  const add = (): number => {
    const name = args.positionals[0]
    if (!name) throw new UserError(3, USAGE)
    const counter = createCounter(db, { name, actor: actor() })
    ok(counter, `счётчик «${counter.name}» создан`)
    return 0
  }

  const list = (): number => {
    const counters = listCounters(db)
    ok(counters, formatCounters(counters))
    return 0
  }

  const rename = (): number => {
    const [from, to] = args.positionals
    if (!from || !to) throw new UserError(3, USAGE)
    const counter = renameCounter(db, { name: from, to, actor: actor() })
    ok(counter, `${from} → ${counter.name}`)
    return 0
  }

  const remove = (): number => {
    const name = args.positionals[0]
    if (!name) throw new UserError(3, USAGE)
    const counter = removeCounter(db, { name, actor: actor() })
    ok(counter, `счётчик «${counter.name}» удалён`)
    return 0
  }

  const include = (): number => {
    const [name, cardId] = args.positionals
    if (!name || !cardId) throw new UserError(3, USAGE)
    const counter = includeCounterCard(db, { name, cardId, actor: actor() })
    ok(counter, `${cardId} добавлена в счётчик «${counter.name}»`)
    return 0
  }

  const exclude = (): number => {
    const [name, cardId] = args.positionals
    if (!name || !cardId) throw new UserError(3, USAGE)
    const counter = excludeCounterCard(db, { name, cardId, actor: actor() })
    ok(counter, `${cardId} убрана из счётчика «${counter.name}»`)
    return 0
  }

  try {
    if (args.sub === 'add') return add()
    if (args.sub === 'list') return list()
    if (args.sub === 'rename') return rename()
    if (args.sub === 'remove') return remove()
    if (args.sub === 'include') return include()
    if (args.sub === 'exclude') return exclude()
    throw new UserError(3, USAGE)
  } finally {
    db.close()
  }
}

function formatCounters(counters: Counter[]): string {
  if (counters.length === 0) return 'счётчиков нет'
  return counters
    .map((counter) => {
      const cards = counter.cards
        .map((card) => `${card.id} (${STATUS_LABEL[card.status] ?? card.status})`)
        .join(', ')
      return `${counter.name} · карточек ${counter.cards.length}${cards ? `: ${cards}` : ''}`
    })
    .join('\n')
}
