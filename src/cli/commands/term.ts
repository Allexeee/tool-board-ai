import { addTerm, listTerms, showTerm, type Term } from '../../core/terminology.ts'
import { runSession, type SessionContext } from '../../core/session.ts'
import { stringFlag, type ParsedArgs } from '../args.ts'
import { actorFlag } from '../authority.ts'
import { UserError } from '../errors.ts'
import { ok } from '../output.ts'

export const session = true

export default async function command(args: ParsedArgs) {
  return runSession(args, (ctx) => execute(args, ctx))
}

async function execute(args: ParsedArgs, ctx: SessionContext) {
  const project = ctx.project

  const add = (args: ParsedArgs): number => {
    const term = args.positionals[0]?.trim()
    const definition = args.positionals.slice(1).join(' ').trim()
    if (!term || !definition) {
      throw new UserError(
        3,
        'использование: board term add «термин» «значение» [--example «...»] --as developer',
      )
    }

    const result = addTerm(project.root, {
      term,
      definition,
      example: stringFlag(args, 'example'),
      author: actorFlag(args, 'board term add «термин» «значение» --as <исполнитель>'),
    })
    ok(
      result,
      result.duplicate
        ? `термин «${term}» уже есть — строка добавлена, выберите какую оставить`
        : `термин «${term}» добавлен`,
    )
    return 0
  }

  const list = (): number => {
    const terms = listTerms(project.root)
    ok(terms, formatTerms(terms))
    return 0
  }

  const show = (args: ParsedArgs): number => {
    const term = args.positionals[0]?.trim()
    if (!term) throw new UserError(3, 'использование: board term show «термин»')
    const found = showTerm(project.root, term)
    if (found) {
      ok(found, formatTerm(found))
      return 0
    }
    ok(null, `термин «${term}» не найден`)
    return 1
  }

  if (args.sub === 'add') return add(args)
  if (args.sub === 'list') return list()
  if (args.sub === 'show') return show(args)
  throw new UserError(3, 'использование: board term add|list|show')
}

function formatTerms(terms: Term[]): string {
  if (terms.length === 0) return 'терминов нет'
  return terms
    .map(
      (t) =>
        `${t.term} — ${t.definition}${t.example ? ` (пример: ${t.example})` : ''} · ${t.author} · ${t.date}`,
    )
    .join('\n')
}

function formatTerm(term: Term): string {
  const lines = [`${term.term} — ${term.definition}`]
  if (term.example) lines.push(`пример: ${term.example}`)
  lines.push(`автор: ${term.author} · ${term.date}`)
  return lines.join('\n')
}
