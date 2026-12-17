import { numberFlag, type ParsedArgs } from '../args.ts'
import { openDb } from '../../core/db.ts'
import { findProject } from '../../core/project.ts'
import { deployProduct } from '../../core/product-deploy.ts'
import { authorityFlags } from '../authority.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

const USAGE =
  'board deploy <product> --as <исполнитель> --on-instruction «…» [--timeout <sec>]'

export default async function command(args: ParsedArgs) {
  const project = findProject(process.cwd())
  if (!project) throw new UserError(3, 'проект не найден: выполните board init')
  const id = args.positionals[0]?.trim()
  if (!id) throw new UserError(3, `использование: ${USAGE}`)

  const db = openDb(project.dbPath)
  try {
    const { actor, basis } = authorityFlags(args, USAGE)
    const timeoutSec = numberFlag(args, 'timeout') ?? 900
    const result = deployProduct(db, project.root, actor, id, basis, timeoutSec)
    const lines = [`деплой ${result.product.id} из ${result.tag}: ${result.commit}`]
    if (result.stdout.trim() !== '') lines.push(result.stdout.trimEnd())
    if (result.stderr.trim() !== '') lines.push(result.stderr.trimEnd())
    ok(result, lines.join('\n'))
    return 0
  } finally {
    db.close()
  }
}
