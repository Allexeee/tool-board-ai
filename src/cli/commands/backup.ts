import { backupDatabase } from '../../core/backup.ts'
import { runSession, type SessionContext } from '../../core/session.ts'
import type { ParsedArgs } from '../args.ts'
import { ok } from '../output.ts'

export const session = true

export default async function command(args: ParsedArgs) {
  return runSession(args, (ctx) => execute(args, ctx))
}

async function execute(args: ParsedArgs, ctx: SessionContext) {
  const project = ctx.project
  const db = ctx.db

  {
    const path = backupDatabase(db, project.dbPath, args.positionals[0])
    ok({ path }, `бэкап: ${path}`)
    return 0
  }
}
