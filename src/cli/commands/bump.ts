import { bumpVersion, type BumpKind } from '../../core/version.ts'
import { runSession, type SessionContext } from '../../core/session.ts'
import type { ParsedArgs } from '../args.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

const USAGE = 'board bump patch|minor|major'

export const session = true

export default async function command(args: ParsedArgs) {
  return runSession(args, (ctx) => execute(args, ctx))
}

async function execute(args: ParsedArgs, ctx: SessionContext) {
  const project = ctx.project
  const kind = args.positionals[0] as BumpKind | undefined
  if (kind !== 'patch' && kind !== 'minor' && kind !== 'major') {
    throw new UserError(3, USAGE)
  }

  const result = bumpVersion(project.root, kind, ctx.settings.package.path)
  ok(result, `${result.from} → ${result.to}`)
  return 0
}
