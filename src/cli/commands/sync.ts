import { runSyncCommand } from '../../core/session.ts'
import type { ParsedArgs } from '../args.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

const USAGE = 'board sync push|pull'

export const session = true

export default async function command(args: ParsedArgs) {
  return runSyncCommand(args, (ctx) => {
    const action = args.sub
    if (action !== 'push' && action !== 'pull') throw new UserError(3, USAGE)

    if (action === 'pull') {
      const result = ctx.syncPull()
      ok({ ...result }, `база обновлена${result.backup ? `, копия: ${result.backup}` : ''}`)
      return 0
    }

    const result = ctx.syncPush()
    ok(result, result.changed ? `база отправлена в ${ctx.root}` : 'без изменений')
    return 0
  })
}
