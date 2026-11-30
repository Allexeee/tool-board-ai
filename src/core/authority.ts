import { UserError } from '../cli/errors.ts'
import type { Basis } from './events.ts'

export const OWNER = 'owner'

/**
 * Объявленные постоянные правила: запрос в забеге, submit без решений,
 * профиль ревью и setup исполнителя по умолчанию. Новых правил владелец
 * не вводит — они заданы настройками доски.
 */

/**
 * Основание действия владельца. Агент действует по поручению, постоянному
 * правилу или не действует вовсе; владелец действует сам. Без основания
 * owner-действие не выполняется.
 */
export function ownerBasis(
  actor: string,
  basis: Basis | null | undefined,
  action: string,
): Basis {
  if (actor === OWNER) return { kind: 'owner' }

  if (basis?.kind === 'owner-instruction') {
    const text = basis.text?.trim()
    if (!text) {
      throw new UserError(3, `${action}: в поручении владельца нет формулировки`)
    }
    return { kind: 'owner-instruction', text }
  }

  if (basis?.kind === 'standing-rule') {
    const text = basis.text?.trim()
    if (!text) {
      throw new UserError(3, `${action}: у постоянного правила нет описания`)
    }
    return { kind: 'standing-rule', text }
  }

  throw new UserError(
    3,
    `${action}: только владелец или его поручение (--on-instruction «…»); без поручения нельзя`,
  )
}

/** Показывает основание в журнале и карточке. */
export function formatBasis(basis: Basis | null): string {
  if (basis === null) return ''
  if (basis.kind === 'owner-instruction') {
    return basis.text ? `по поручению владельца: «${basis.text}»` : 'по поручению владельца'
  }
  if (basis.kind === 'standing-rule') {
    return basis.text ? `постоянное правило: ${basis.text}` : 'постоянное правило'
  }
  return 'владелец'
}
