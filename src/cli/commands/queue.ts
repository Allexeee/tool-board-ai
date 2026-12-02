import { getCard } from '../../core/cards.ts'
import { openDb } from '../../core/db.ts'
import { findProject } from '../../core/project.ts'
import {
  cardQueueClass,
  listQueue,
  moveCard,
  reorderQueue,
  skipCard,
} from '../../core/queue.ts'
import type { Card } from '../../core/types.ts'
import { actorFlag } from '../authority.ts'
import { boolFlag, stringFlag, type ParsedArgs } from '../args.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

const USAGE = 'использование: board queue move UI-4 --before UI-2|--top|--bottom | queue skip UI-4 --reason "..." --as <исполнитель>'
const SKIP_USAGE =
  'использование: board queue skip UI-4 --reason «почему пропущена» [--before UI-2|--bottom] --as <исполнитель>'

export default async function command(args: ParsedArgs) {
  const project = findProject(process.cwd())
  if (!project) throw new UserError(3, 'проект не найден: выполните board init')
  const db = openDb(project.dbPath)

  const move = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) throw new UserError(3, USAGE)

    const before = stringFlag(args, 'before')
    if (args.flags['before'] !== undefined && before === undefined) {
      throw new UserError(3, '--before требует ID карточки')
    }

    moveCard(db, id, { before, top: boolFlag(args, 'top'), bottom: boolFlag(args, 'bottom') })

    const card = getCard(db, id)!
    ok(card, `${card.id} · позиция ${card.position} · ${cardQueueClass(card)}`)
    return 0
  }

  const reorder = (): number => {
    reorderQueue(db)
    const cards = listQueue(db)
    ok(
      cards,
      [`очередь пересобрана: ${cards.length}`, ...cards.map(formatQueueRow)].join('\n'),
    )
    return 0
  }

  const skip = (args: ParsedArgs): number => {
    const id = args.positionals[0]
    if (!id) throw new UserError(3, SKIP_USAGE)

    const reason = stringFlag(args, 'reason')
    if (reason === undefined) {
      throw new UserError(3, 'нужна причина пропуска: --reason «почему пропущена»')
    }
    const before = stringFlag(args, 'before')
    if (args.flags['before'] !== undefined && before === undefined) {
      throw new UserError(3, '--before требует ID карточки')
    }
    const actor = actorFlag(args, SKIP_USAGE)

    const card = skipCard(db, {
      id,
      actor,
      reason,
      before,
      bottom: boolFlag(args, 'bottom'),
    })
    ok(
      card,
      `${card.id} · позиция ${card.position ?? '—'} · пропуск: ${card.skipReason}`,
    )
    return 0
  }

  try {
    if (args.sub === 'move') return move(args)
    if (args.sub === 'reorder') return reorder()
    if (args.sub === 'skip') return skip(args)
    throw new UserError(3, USAGE)
  } finally {
    db.close()
  }
}

function formatQueueRow(card: Card): string {
  return `  ${String(card.position).padStart(2)}  ${card.id.padEnd(8)} ${card.status}  · ${cardQueueClass(card)}`
}
