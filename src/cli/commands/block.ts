import { openDb } from '../../core/db.ts'
import { blockCard } from '../../core/lifecycle.ts'
import { findProject } from '../../core/project.ts'
import { boolFlag, stringFlag, type ParsedArgs } from '../args.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

export default async function command(args: ParsedArgs) {
  const project = findProject(process.cwd())
  if (!project) throw new UserError(3, 'проект не найден: выполните board init')
  const db = openDb(project.dbPath)

  try {
    const id = args.positionals[0]
    const actor = stringFlag(args, 'as')
    const question = boolFlag(args, 'question')
    const reason = stringFlag(args, 'reason') ?? stringFlag(args, 'note')
    if (!id || !actor || (!question && !reason)) {
      throw new UserError(
        3,
        'использование: board block UI-1 --as developer (--question | --reason "внешнее событие")',
      )
    }

    const card = blockCard(db, { id, actor, question, reason })
    const causes = [
      card.waitAnswer ? 'ответ' : null,
      card.waitExternal ? `внешнее: ${card.waitingNote ?? reason}` : null,
    ].filter(Boolean)
    ok(card, `${card.id} ждёт: ${causes.join(' · ')}`)
    return 0
  } finally {
    db.close()
  }
}
