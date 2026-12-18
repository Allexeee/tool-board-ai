import { addTag, listTags, removeTag, renameTag, type Tag } from '../../core/tags.ts'
import { runSession, type SessionContext } from '../../core/session.ts'
import { stringFlag, type ParsedArgs } from '../args.ts'
import { actorFlag } from '../authority.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

const USAGE =
  'board tag add <name> [--description "..."] | list | rename <old> <new> | remove <name>'

export const session = true

export default async function command(args: ParsedArgs) {
  return runSession(args, (ctx) => execute(args, ctx))
}

async function execute(args: ParsedArgs, ctx: SessionContext) {
  const project = ctx.project
  const db = ctx.db
  const actor = (): string => actorFlag(args, `${USAGE} --as <исполнитель>`)

  const add = (args: ParsedArgs): number => {
    const name = args.positionals[0]
    if (!name) throw new UserError(3, USAGE)
    const tag = addTag(db, { name, description: stringFlag(args, 'description'), actor: actor() })
    ok(tag, `${tag.name} добавлен${tag.description ? ': ' + tag.description : ''}`)
    return 0
  }

  const list = (): number => {
    const tags = listTags(db)
    ok(tags, formatTags(tags))
    return 0
  }

  const rename = (args: ParsedArgs): number => {
    const [from, to] = args.positionals
    if (!from || !to) throw new UserError(3, USAGE)
    const tag = renameTag(db, { from, to, actor: actor(), root: project.root })
    ok(tag, `${from} → ${tag.name}`)
    return 0
  }

  const remove = (args: ParsedArgs): number => {
    const name = args.positionals[0]
    if (!name) throw new UserError(3, USAGE)
    const tag = removeTag(db, { name, actor: actor() })
    ok(tag, `${tag.name} удалён`)
    return 0
  }

  {
    if (args.sub === 'add') return add(args)
    if (args.sub === 'list') return list()
    if (args.sub === 'rename') return rename(args)
    if (args.sub === 'remove') return remove(args)
    throw new UserError(3, USAGE)
  }
}

function formatTags(tags: Tag[]): string {
  if (tags.length === 0) return 'тегов нет'
  return tags
    .map((tag) => `${tag.name} · карточек ${tag.count}${tag.description ? ` · ${tag.description}` : ''}`)
    .join('\n')
}
