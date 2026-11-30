import type { Basis } from '../core/events.ts'
import { stringFlag, type ParsedArgs } from './args.ts'
import { UserError } from './errors.ts'

/** Актор обязателен: команды, которые пишут журнал, не подставляют владельца. */
export function actorFlag(args: ParsedArgs, usage?: string): string {
  const configured = process.env.BOARD_ACTOR?.trim()
  // Владельца нельзя назначить окружением: только явный --as owner.
  const fallback = configured && configured !== 'owner' ? configured : undefined
  const actor = stringFlag(args, 'as')?.trim() || fallback
  if (!actor) {
    throw new UserError(
      3,
      usage ? `использование: ${usage}` : 'нужен --as <исполнитель>',
    )
  }
  return actor
}

/** Прямая команда владельца в чате; для owner-действий без неё нужен --as owner. */
export function instructionFlag(args: ParsedArgs): Basis | undefined {
  const text = stringFlag(args, 'on-instruction')?.trim()
  return text ? { kind: 'owner-instruction', text } : undefined
}

export function authorityFlags(
  args: ParsedArgs,
  usage?: string,
): { actor: string; basis: Basis | undefined } {
  return { actor: actorFlag(args, usage), basis: instructionFlag(args) }
}
