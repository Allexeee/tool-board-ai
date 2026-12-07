import { openDb } from '../../core/db.ts'
import { unblockCard } from '../../core/lifecycle.ts'
import { findProject } from '../../core/project.ts'
import { stringFlag, type ParsedArgs } from '../args.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

export default async function command(args: ParsedArgs) {
  const project = findProject(process.cwd())
  if (!project) throw new UserError(3, 'проект не найден: выполните board init')
  const db = openDb(project.dbPath)

  try {
    const id = args.positionals[0]
    const actor = stringFlag(args, 'as')
    if (!id || !actor) {
      throw new UserError(3, 'использование: board unblock UI-1 --as developer')
    }

    const card = unblockCard(db, { id, actor })
    ok(card, `${card.id}: ${card.status === 'waiting' ? 'осталась ждать' : `снова ${card.status}`}`)
    return 0
  } finally {
    db.close()
  }
}
