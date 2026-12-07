export type CardPhase = 'request' | 'task'

export type CardStatus =
  | 'new'
  | 'shaping'
  | 'approval'
  | 'waiting'
  | 'ready'
  | 'booked'
  | 'in_progress'
  | 'deferred'
  | 'frozen'
  | 'review'
  | 'acceptance'
  | 'done'
  | 'cancelled'

export type Severity = 'critical' | 'important' | 'other'

export type ExecutorKind = 'human' | 'agent'

export type RunStatus = 'active' | 'ended' | 'cancelled' | 'lease_expired'
export type RunReviewMode = 'none' | 'self' | 'subagent' | 'auto'

export type RunCardStatus =
  | 'planned'
  | 'booked'
  | 'in_progress'
  | 'waiting'
  | 'dropped'
  | 'done'
  | 'review'
  | 'reviewed'
  | 'acceptance'

export interface Run {
  id: string
  executorId: string
  status: RunStatus
  createdAt: string
  startedAt: string | null
  endedAt: string | null
  leaseUntil: string | null
  review: boolean
  reviewMode: RunReviewMode | null
  note: string | null
  notes?: RunNote[]
}

/** Один проход ревью по забегу: append-only история. */
export interface RunNote {
  id: number
  runId: string
  actor: string
  text: string
  at: string
}

export interface RunCard {
  runId: string
  cardId: string
  position: number
  status: RunCardStatus
}

export type ReviewKind = 'spec' | 'run'
export type PlanCompliance = 'done' | 'failed'

export interface Review {
  id: number
  cardId: string
  reviewer: string
  verdict: 'done' | 'reopen'
  note: string | null
  at: string
  kind: ReviewKind
  mode: 'self' | 'subagent' | null
  specRev: number | null
  planCompliance: PlanCompliance | null
  acceptance: PlanCompliance | null
}

export interface Executor {
  id: string
  kind: ExecutorKind
  skills: string[]
  runSize: number
  worktree: string | null
  lastSeen: string | null
}

/** Карточка из §3.1: запрос и задача — две фазы одной сущности. */
export interface Card {
  id: string
  group: string
  groupSeq: number
  legacyIds: string[]
  title: string
  body: string
  acceptance: string
  phase: CardPhase
  status: CardStatus
  skill: string | null
  importance: number | null
  urgency: number | null
  position: number | null
  /** Место, с которого карточка ушла в waiting; вернётся туда после зависимости. */
  savedPosition: number | null
  /** Сколько раз владелец вручную понизил карточку. */
  demons: number
  /** Прогресс пузыря: шаги к следующему подъёму. */
  bubbles: number
  needsMerge: boolean
  reviewRequired: boolean
  /** Осознанно без плана: маленькая задача, шаги не нужны. */
  planWaived: boolean
  scope: string[]
  tags: string[]
  severity: Severity | null
  originCardId: string | null
  summary: string | null
  holder: string | null
  runId: string | null
  branch: string | null
  attempt: number
  specRev: number
  reviewReopens: number
  mergeCommit: string | null
  mainCommit: string | null
  ownerAcceptance: boolean
  ownerAcceptanceManual: boolean
  /** Понадобится подтверждение владельца до старта работы. */
  needsConfirmation: boolean
  inDev: boolean
  inMain: boolean
  revertedAt: string | null
  revertCommit: string | null
  waiveDeps: boolean
  leaseUntil: string | null
  previousHolder: string | null
  createdAt: string
  updatedAt: string
  shapedAt: string | null
  approvedAt: string | null
  doneAt: string | null
  cancelReason: string | null
  note: string | null
  /** Причина пропуска при сборке забега; null — не пропускали. */
  skipReason: string | null
  /** Когда карточку пропустили; null — не пропускали. */
  skippedAt: string | null
  /** Ручное ожидание ответа: держит, пока открыт хотя бы один вопрос. */
  waitAnswer: boolean
  /** Ручное ожидание внешнего события; текст — в waitingNote. */
  waitExternal: boolean
  /** Причина внешнего ожидания; note карточки не используется. */
  waitingNote: string | null
}

export interface RunSuggestion {
  executorId: string
  cards: Card[]
  group: string | null
  tag?: string | null
  label?: string | null
}
