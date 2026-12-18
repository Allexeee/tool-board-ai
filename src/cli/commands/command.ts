import { listOwnerCommands, type OwnerCommand } from '../../core/terminology.ts'
import { runSession, type SessionContext } from '../../core/session.ts'
import { type ParsedArgs } from '../args.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

export const session = true

export default async function command(args: ParsedArgs) {
  return runSession(args, (ctx) => execute(args, ctx))
}

async function execute(args: ParsedArgs, ctx: SessionContext) {
  const project = ctx.project

  const list = (): number => {
    const commands = listOwnerCommands(project.root)
    ok(commands, formatCommands(commands))
    return 0
  }

  if (args.sub === 'list') return list()
  throw new UserError(3, 'использование: board command list')
}

function formatCommands(commands: OwnerCommand[]): string {
  if (commands.length === 0) return 'команд владельца нет'
  return commands.map((c) => `${c.command} — ${c.action}`).join('\n')
}
