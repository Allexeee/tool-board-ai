import { numberFlag, type ParsedArgs } from '../args.ts'
import { runSession, type SessionContext } from '../../core/session.ts'
import { deployProduct } from '../../core/product-deploy.ts'
import { authorityFlags } from '../authority.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

const USAGE =
  'board deploy <product> --as <исполнитель> --on-instruction «…» [--timeout <sec>]'

export const session = true

export default async function command(args: ParsedArgs) {
  return runSession(args, (ctx) => execute(args, ctx))
}

async function execute(args: ParsedArgs, ctx: SessionContext) {
  const project = ctx.project
  const id = args.positionals[0]?.trim()
  if (!id) throw new UserError(3, `использование: ${USAGE}`)

  const db = ctx.db
  {
    const { actor, basis } = authorityFlags(args, USAGE)
    const timeoutSec = numberFlag(args, 'timeout') ?? 900
    const result = deployProduct(db, project.root, actor, id, basis, timeoutSec)
    const lines = [`деплой ${result.product.id} из ${result.tag}: ${result.commit}`]
    if (result.stdout.trim() !== '') lines.push(result.stdout.trimEnd())
    if (result.stderr.trim() !== '') lines.push(result.stderr.trimEnd())
    ok(result, lines.join('\n'))
    return 0
  }
}
