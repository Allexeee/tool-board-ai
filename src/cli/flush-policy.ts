import { boolFlag, type ParsedArgs } from './args.ts'

/** Команды, которые не меняют карточки и не требуют пересборки бэклога. */
const READ_ONLY_COMMANDS = new Set([
  'adopt',
  'backlog',
  'backup',
  'bump',
  'doctor',
  'export',
  'help',
  'init',
  'now',
  'upgrade',
  'version',
])

const READ_ONLY_SUBS = new Set([
  'acceptance check',
  'acceptance rule list',
  'card dep list',
  'card list',
  'card ref list',
  'card show',
  'card step list',
  'card tag list',
  'command list',
  'counter list',
  'executor list',
  'group list',
  'review list',
  'review shell',
  'run list',
  'tag list',
  'term list',
  'term show',
])

/**
 * Читает ли команда доску, не меняя её. Пересборка бэклога нужна только после
 * меняющих команд; запуск на `now`, `card show` или `review list` — лишняя
 * запись и шанс для старого CLI переписать бэклог по новой базе.
 */
export function isReadOnlyCommand(args: ParsedArgs): boolean {
  if (READ_ONLY_COMMANDS.has(args.command)) return true
  if (args.command === 'review' && args.sub === 'package' && args.flags.verdict === undefined) {
    return true
  }
  if (args.command === 'setup' && boolFlag(args, 'show')) return true
  if (!args.sub) return false
  const key = `${args.command} ${args.sub}`
  const nested = args.positionals[0] ? `${key} ${args.positionals[0]}` : ''
  return READ_ONLY_SUBS.has(key) || (nested !== '' && READ_ONLY_SUBS.has(nested))
}
