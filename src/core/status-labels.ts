import type { CardStatus } from './types.ts'

/** Человеческие статусы карточки: только подписи, без зависимостей от доски. */
export const STATUS_LABEL: Record<CardStatus, string> = {
  new: 'Новый запрос',
  shaping: 'Разбор',
  approval: 'ТРЕБУЕТ ПОДТВЕРЖДЕНИЯ',
  waiting: 'Ждёт другие карточки',
  ready: 'В очереди',
  booked: 'Забронирована',
  in_progress: 'В работе',
  review: 'Ждёт финального ревью',
  acceptance: 'ТРЕБУЕТ ПРИЕМКИ',
  blocked: 'Заблокирована',
  deferred: 'Отложена',
  frozen: 'Заморожена',
  done: 'Готово',
  cancelled: 'Отменена',
}
