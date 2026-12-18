import { spawnSync } from 'node:child_process'
import { runSession, type SessionContext } from '../../core/session.ts'
import { pathToFileURL } from 'node:url'
import { writeBacklogHtml } from '../../core/backlog.ts'
import { validateBacklogPath } from '../../core/settings.ts'
import { boolFlag, stringFlag, type ParsedArgs } from '../args.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

/** Открывалка страницы: системный браузер. BOARD_OPEN=echo — только печать URL. */
function openInBrowser(url: string): { error?: string } {
  if (process.env.BOARD_OPEN === 'echo') return {}

  const command =
    process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  const result = spawnSync(command, args, { stdio: 'ignore', windowsHide: true })
  if (result.error) return { error: result.error.message }
  if (result.status !== 0) return { error: `код ${result.status ?? '—'}` }
  return {}
}

export const session = true

export default async function command(args: ParsedArgs) {
  return runSession(args, (ctx) => execute(args, ctx), { dbOptions: { allowOutdated: true, allowNewer: true } })
}

async function execute(args: ParsedArgs, ctx: SessionContext) {
  const project = ctx.project

  const settings = ctx.settings
  if (boolFlag(args, 'md')) {
    throw new UserError(3, 'бэклог теперь только HTML: флаг --md больше не нужен')
  }
  const out = stringFlag(args, 'out')
  if (out) settings.backlog = { ...settings.backlog, path: validateBacklogPath(out) }

  const db = ctx.db
  {
    const open = boolFlag(args, 'open')
    const path = writeBacklogHtml(db, project.root, settings, ctx.workspace)
    if (!open) {
      ok({ path }, `бэклог собран: ${path}`)
      return 0
    }

    const url = pathToFileURL(path).href
    const opened = openInBrowser(url)
    if (opened.error) {
      ok(
        { path, url, opened: false, error: opened.error },
        `бэклог собран: ${path}\nоткрыть вручную: ${url}\nбраузер не открылся: ${opened.error}`,
      )
      return 0
    }

    ok({ path, url, opened: true }, `бэклог открыт: ${url}`)
    return 0
  }
}
