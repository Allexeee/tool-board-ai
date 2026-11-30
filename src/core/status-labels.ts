import type { CardStatus } from './types.ts'

/** Человеческие статусы карточки: только подписи, без зависимостей от доски. */
export const STATUS_LABEL: Record<CardStatus, string> = {
  new: 'новый запрос',
  shaping: 'разбор',
  approval: 'ждёт подтверждения владельцем',
  waiting: 'ждёт другие карточки',
  ready: 'в очереди',
  booked: 'забронирована',
  in_progress: 'в работе',
  review: 'ждёт финального ревью',
  acceptance: 'требует приёмки владельцем',
  blocked: 'заблокирована',
  deferred: 'отложена',
  done: 'готово',
  cancelled: 'отменена',
}
