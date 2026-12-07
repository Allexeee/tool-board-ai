import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { UserError } from '../cli/errors.ts'
import { nowIso } from './clock.ts'

export type SpecReviewSetting = 'auto' | 'none' | 'self' | 'subagent'
export type RunReviewSetting = 'auto' | 'none' | 'self' | 'subagent'

export type ReviewCardMode = 'never' | 'needs_merge' | 'always'
export type ReviewFindings = 'critical' | 'critical+important'

/** Условие правила приёмки: любое из перечисленных совпадений. */
export interface AcceptanceConditions {
  groups?: string[]
  tags?: string[]
  skills?: string[]
  paths?: string[]
}

export interface AcceptanceRule {
  name: string
  include: AcceptanceConditions
  exclude?: AcceptanceConditions
}

export interface AcceptanceSettings {
  rules: AcceptanceRule[]
  /** Общее исключение: совпало — приёмка не нужна. */
  exclude?: AcceptanceConditions
}

/** Профиль ревью: один набор правил вместо разрозненных настроек. */
export interface ReviewProfile {
  spec: 'auto' | 'none' | 'self' | 'subagent'
  /** Порог auto в словах; 0 — всегда self. */
  specWords: number
  card: ReviewCardMode
  /** Сколько раз не-владелец может переоткрыть карточку; -1 — без лимита. */
  reopens: number
  run: 'auto' | 'none' | 'self' | 'subagent'
  findings: ReviewFindings
}

export interface ReviewSettings {
  profile: 'auto' | 'custom' | string
  modelMap: { low: string; default: string; high: string; max: string }
  profiles: Record<string, ReviewProfile>
}

/** Локальные настройки доски: файл `.board/settings.json`, не база. */
export interface BoardSettings {
  version: 2
  reviewer: { model: string | null }
  specReview: { mode: SpecReviewSetting; maxSpecChars: number; largeSpecChars: number }
  runReview: { mode: RunReviewSetting }
  review: ReviewSettings
  /** Правила приёмки владельцем: включают и исключают по группе, тегу, навыку и пути. */
  acceptance: AcceptanceSettings
  /** Имена веток; null — определить по git. */
  branches: { main: string | null; dev: string | null }
  /** Ведётся ли проект в git; false — доска без мержа и веток. */
  git: boolean
  /** Путь к package.json проекта относительно корня; по умолчанию package.json. */
  package: { path: string }
  /** Приватный git-репозиторий для копии базы; null — sync выключен. */
  sync: { remote: string | null }
  /** HTML-бэклог: путь относительно корня и автосборка после finish/run end. */
  backlog: { path: string; auto: boolean; refreshSeconds: number }
  /** Когда мастер настроек последний раз завершался; null — ещё не запускался. */
  setupAt: string | null
}

export const DEFAULT_REVIEW: ReviewSettings = {
  profile: 'auto',
  modelMap: { low: 'low', default: 'default', high: 'high', max: 'max' },
  profiles: {},
}

export const DEFAULT_ACCEPTANCE: AcceptanceSettings = { rules: [] }

const DEFAULT_BACKLOG_PATH = 'docs/board/BACKLOG.html'

export const DEFAULT_SETTINGS: BoardSettings = {
  version: 2,
  reviewer: { model: null },
  specReview: { mode: 'auto', maxSpecChars: 1500, largeSpecChars: 6000 },
  runReview: { mode: 'none' },
  review: structuredClone(DEFAULT_REVIEW),
  acceptance: structuredClone(DEFAULT_ACCEPTANCE),
  branches: { main: null, dev: null },
  git: true,
  package: { path: 'package.json' },
  sync: { remote: null },
  backlog: { path: DEFAULT_BACKLOG_PATH, auto: true, refreshSeconds: 5 },
  setupAt: null,
}

export function settingsPath(root: string): string {
  return join(root, '.board', 'settings.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const PROFILE_NAME = /^[a-z][a-z0-9-]*$/

function profileValue(raw: unknown): ReviewProfile | null {
  if (!isRecord(raw)) return null
  const spec = raw.spec
  if (spec !== 'auto' && spec !== 'none' && spec !== 'self' && spec !== 'subagent') return null
  const card = raw.card
  if (card !== 'never' && card !== 'needs_merge' && card !== 'always') return null
  const run = raw.run
  if (run !== 'auto' && run !== 'none' && run !== 'self' && run !== 'subagent') return null
  const findings = raw.findings
  if (findings !== 'critical' && findings !== 'critical+important') return null
  const specWords =
    typeof raw.specWords === 'number' && Number.isInteger(raw.specWords) && raw.specWords >= 0
      ? raw.specWords
      : 0
  const reopens =
    typeof raw.reopens === 'number' && Number.isInteger(raw.reopens) && (raw.reopens >= -1 && raw.reopens <= 100)
      ? raw.reopens
      : 1
  return {
    spec,
    specWords,
    card,
    reopens,
    run,
    findings,
  }
}

function normalizeReview(raw: unknown): ReviewSettings {
  // Старый settings.json без review сохраняет поведение прежних настроек.
  if (!isRecord(raw)) return { ...structuredClone(DEFAULT_REVIEW), profile: 'custom' }

  const profile =
    typeof raw.profile === 'string' && PROFILE_NAME.test(raw.profile.trim())
      ? raw.profile.trim()
      : 'auto'
  const map = isRecord(raw.modelMap) ? raw.modelMap : {}
  const name = (value: unknown, fallback: string): string =>
    typeof value === 'string' && PROFILE_NAME.test(value.trim()) ? value.trim() : fallback
  const profiles: Record<string, ReviewProfile> = {}
  if (isRecord(raw.profiles)) {
    for (const [key, value] of Object.entries(raw.profiles)) {
      if (!PROFILE_NAME.test(key)) continue
      const profileValueResult = profileValue(value)
      if (profileValueResult) profiles[key] = profileValueResult
    }
  }
  return {
    profile,
    modelMap: {
      low: name(map.low, 'low'),
      default: name(map.default, 'default'),
      high: name(map.high, 'high'),
      max: name(map.max, 'max'),
    },
    profiles,
  }
}

function normalizeAcceptance(raw: unknown): AcceptanceSettings {
  if (!isRecord(raw)) return structuredClone(DEFAULT_ACCEPTANCE)
  const strings = (value: unknown): string[] =>
    Array.isArray(value)
      ? [...new Set(value.filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean))]
      : []
  const conditions = (value: unknown): AcceptanceConditions => {
    if (!isRecord(value)) return {}
    const result: AcceptanceConditions = {}
    const groups = strings(value.groups)
    const tags = strings(value.tags)
    const skills = strings(value.skills)
    const paths = strings(value.paths)
    if (groups.length > 0) result.groups = groups
    if (tags.length > 0) result.tags = tags
    if (skills.length > 0) result.skills = skills
    if (paths.length > 0) result.paths = paths
    return result
  }
  const rules: AcceptanceRule[] = []
  if (Array.isArray(raw.rules)) {
    for (const item of raw.rules) {
      if (!isRecord(item)) continue
      const name = typeof item.name === 'string' ? item.name.trim() : ''
      if (name === '') continue
      const include = conditions(item.include)
      if (Object.keys(include).length === 0) continue
      rules.push({ name, include, exclude: conditions(item.exclude) })
    }
  }
  const exclude = conditions(raw.exclude)
  return Object.keys(exclude).length > 0 ? { rules, exclude } : { rules }
}

function setupAtValue(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() !== '' ? raw : null
}

function specModeValue(raw: unknown, fallback: SpecReviewSetting): SpecReviewSetting {
  return raw === 'auto' || raw === 'none' || raw === 'self' || raw === 'subagent' ? raw : fallback
}

function runModeValue(raw: unknown, fallback: RunReviewSetting): RunReviewSetting {
  return raw === 'auto' || raw === 'none' || raw === 'self' || raw === 'subagent' ? raw : fallback
}

function charLimitValue(raw: unknown, fallback: number): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : fallback
}

function branchValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  return /^[A-Za-z0-9._/-]+$/.test(value) ? value : null
}

function syncRemoteValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  return value === '' ? null : value
}

/** Старые сохранённые .md-пути безопасно становятся .html. */
export function normalizeBacklogPath(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_BACKLOG_PATH
  let value = raw.trim().replace(/\\/g, '/')
  if (value === '') return DEFAULT_BACKLOG_PATH
  if (/\.md$/i.test(value)) value = value.replace(/\.md$/i, '.html')
  if (!/\.html$/i.test(value)) value = `${value}.html`
  return value
}

/** Явный новый путь: .md — ошибка с подсказкой, остальное нормализуется в HTML. */
export function validateBacklogPath(raw: string): string {
  const value = raw.trim().replace(/\\/g, '/')
  if (value === '') {
    throw new UserError(3, 'backlog.path: нужен путь к HTML-файлу бэклога')
  }
  if (/\.md$/i.test(value)) {
    throw new UserError(3, 'бэклог теперь только HTML: укажите путь с .html вместо .md')
  }
  return normalizeBacklogPath(value)
}

function backlogPathValue(raw: unknown): string {
  return normalizeBacklogPath(raw)
}

const DEFAULT_PACKAGE_PATH = 'package.json'

/** package.path: только относительный путь внутри проекта, без .. и абсолютных путей. */
export function normalizePackagePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!value || value.startsWith('/') || /^[A-Za-z]:/.test(value)) return null
  const parts = value.split('/')
  if (parts.some((part) => part === '' || part === '..' || part === '.')) return null
  return value
}

function packagePathValue(raw: unknown): string {
  if (!isRecord(raw)) return DEFAULT_PACKAGE_PATH
  return normalizePackagePath(raw.path) ?? DEFAULT_PACKAGE_PATH
}

function validatePackagePath(raw: string): string {
  const value = normalizePackagePath(raw)
  if (!value) {
    throw new UserError(3, 'package.path: нужен относительный путь внутри проекта без ..')
  }
  return value
}

/** Интервал автообновления HTML: 0 — выключено, по умолчанию 5 секунд. */
function refreshSecondsValue(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 3600) return 5
  return raw
}

/** Читает модель без варианта; невалидное значение при чтении считается пустым. */
function reviewerModelValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (value === '' || !/^[^/\s#]+\/[^/\s#]+$/.test(value)) return null
  return value
}

function normalizeSettings(raw: unknown): BoardSettings {
  if (!isRecord(raw)) return structuredClone(DEFAULT_SETTINGS)

  const version = Number(raw.version)
  if (version === 1 || typeof raw.reviewAfterRun === 'boolean') {
    return {
      version: 2,
      reviewer: { model: null },
      specReview: { mode: 'auto', maxSpecChars: 1500, largeSpecChars: 6000 },
      runReview: { mode: raw.reviewAfterRun === true ? 'subagent' : 'none' },
      review: { ...structuredClone(DEFAULT_REVIEW), profile: 'custom' },
      acceptance: structuredClone(DEFAULT_ACCEPTANCE),
      branches: { main: null, dev: null },
      git: true,
      package: { path: 'package.json' },
      sync: { remote: null },
      backlog: { path: DEFAULT_BACKLOG_PATH, auto: true, refreshSeconds: 5 },
      setupAt: setupAtValue(raw.setupAt),
    }
  }

  const reviewer = isRecord(raw.reviewer) ? raw.reviewer : {}
  const spec = isRecord(raw.specReview) ? raw.specReview : {}
  const run = isRecord(raw.runReview) ? raw.runReview : {}
  const branches = isRecord(raw.branches) ? raw.branches : {}
  return {
    version: 2,
    reviewer: { model: reviewerModelValue(reviewer.model) },
    specReview: {
      mode: specModeValue(spec.mode, 'auto'),
      maxSpecChars: charLimitValue(spec.maxSpecChars, 1500),
      largeSpecChars: charLimitValue(spec.largeSpecChars, 6000),
    },
    runReview: { mode: runModeValue(run.mode, 'none') },
    review: normalizeReview(raw.review),
    acceptance: normalizeAcceptance(raw.acceptance),
    branches: {
      main: branchValue(branches.main),
      dev: branchValue(branches.dev),
    },
    git: raw.git === false ? false : true,
    package: { path: packagePathValue(raw.package) },
    sync: { remote: syncRemoteValue(isRecord(raw.sync) ? raw.sync.remote : null) },
    backlog: {
      path: backlogPathValue(isRecord(raw.backlog) ? raw.backlog.path : null),
      auto: isRecord(raw.backlog) && raw.backlog.auto === false ? false : true,
      refreshSeconds: refreshSecondsValue(
        isRecord(raw.backlog) ? raw.backlog.refreshSeconds : null,
      ),
    },
    setupAt: setupAtValue(raw.setupAt),
  }
}

/**
 * Читает настройки. Отсутствующий или испорченный файл — это дефолт:
 * доска не должна падать из-за локального конфига.
 */
export function readSettings(root: string): BoardSettings {
  const path = settingsPath(root)
  if (!existsSync(path)) return structuredClone(DEFAULT_SETTINGS)

  try {
    // PowerShell и часть редакторов пишут UTF-8 BOM: для JSON это мусор.
    return normalizeSettings(
      JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')),
    )
  } catch {
    return structuredClone(DEFAULT_SETTINGS)
  }
}

/** Атомарная запись: temp + rename, чтобы не оставить половину файла. */
export function writeSettings(root: string, settings: BoardSettings): void {
  mkdirSync(join(root, '.board'), { recursive: true })
  const path = settingsPath(root)
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', 'utf8')
  renameSync(tmp, path)
}

/** Создаёт дефолтный файл, если его нет; существующий не трогает. */
export function ensureSettings(root: string): { settings: BoardSettings; created: boolean } {
  if (existsSync(settingsPath(root))) {
    return { settings: readSettings(root), created: false }
  }
  const settings = structuredClone(DEFAULT_SETTINGS)
  writeSettings(root, settings)
  return { settings, created: true }
}

export function validateReviewerModel(raw: string | null): string | null {
  if (raw === null) return null
  const value = raw.trim()
  if (value === '') return null
  if (!/^[^/\s#]+\/[^/\s#]+$/.test(value)) {
    throw new UserError(3, 'reviewer.model — provider/model без #variant')
  }
  return value
}

function validateSpecMode(raw: string): SpecReviewSetting {
  if (raw === 'auto' || raw === 'none' || raw === 'self' || raw === 'subagent') return raw
  throw new UserError(3, 'spec-review — auto|none|self|subagent')
}

function validateRunMode(raw: string): RunReviewSetting {
  if (raw === 'auto' || raw === 'none' || raw === 'self' || raw === 'subagent') return raw
  throw new UserError(3, 'run-review — auto|none|self|subagent')
}

function validateLargeSpec(raw: number): number {
  if (!Number.isInteger(raw) || raw < 0) {
    throw new UserError(3, 'large-spec — целое число от 0')
  }
  return raw
}

function validateMaxSpec(raw: number): number {
  if (!Number.isInteger(raw) || raw < 0) {
    throw new UserError(3, 'max-spec — целое число от 0')
  }
  return raw
}

/** Пустая строка — сброс на автоопределение по git. */
function validateBranchInput(raw: string | null): string | null {
  if (raw === null) return null
  const value = raw.trim()
  if (value === '') return null
  if (!/^[A-Za-z0-9._/-]+$/.test(value)) {
    throw new UserError(3, 'имя ветки: буквы, цифры, точка, дефис, слэш, подчёркивание')
  }
  return value
}

function validateRefreshSeconds(raw: number): number {
  if (!Number.isInteger(raw) || raw < 0 || raw > 3600) {
    throw new UserError(3, 'backlog-refresh — целое число от 0 до 3600')
  }
  return raw
}

const BUILTIN_PROFILE_NAMES = ['low', 'default', 'high', 'max']

function validateProfileName(raw: string): string {
  const value = raw.trim()
  if (value === 'auto' || value === 'custom' || BUILTIN_PROFILE_NAMES.includes(value)) return value
  if (!PROFILE_NAME.test(value)) {
    throw new UserError(3, 'профиль: auto|low|default|high|max|custom или имя из review.profiles')
  }
  return value
}

/** Меняет выбранные поля и отмечает, что мастер настроек завершён. */
export function updateSettings(
  root: string,
  patch: {
    reviewer?: { model?: string | null }
    specReview?: { mode?: SpecReviewSetting; maxSpecChars?: number; largeSpecChars?: number }
    runReview?: { mode?: RunReviewSetting }
    branches?: { main?: string | null; dev?: string | null }
    git?: boolean
    package?: { path?: string }
    sync?: { remote?: string | null }
    backlog?: { path?: string; auto?: boolean; refreshSeconds?: number }
    review?: {
      profile?: string
      modelMap?: Partial<ReviewSettings['modelMap']>
      profiles?: Record<string, ReviewProfile>
    }
    acceptance?: AcceptanceSettings
  },
  now: () => string = nowIso,
): BoardSettings {
  const current = readSettings(root)
  const profileName =
    patch.review?.profile !== undefined
      ? validateProfileName(patch.review.profile)
      : current.review.profile
  const profileMap = { ...current.review.profiles, ...patch.review?.profiles }
  if (
    profileName !== 'auto' &&
    profileName !== 'custom' &&
    !BUILTIN_PROFILE_NAMES.includes(profileName) &&
    !profileMap[profileName]
  ) {
    throw new UserError(3, `профиль ${profileName} не определён в review.profiles`)
  }
  const next: BoardSettings = {
    version: 2,
    reviewer: {
      model:
        patch.reviewer?.model !== undefined
          ? validateReviewerModel(patch.reviewer.model)
          : current.reviewer.model,
    },
    specReview: {
      mode:
        patch.specReview?.mode !== undefined
          ? validateSpecMode(patch.specReview.mode)
          : current.specReview.mode,
      maxSpecChars:
        patch.specReview?.maxSpecChars !== undefined
          ? validateMaxSpec(patch.specReview.maxSpecChars)
          : current.specReview.maxSpecChars,
      largeSpecChars:
        patch.specReview?.largeSpecChars !== undefined
          ? validateLargeSpec(patch.specReview.largeSpecChars)
          : current.specReview.largeSpecChars,
    },
    runReview: {
      mode:
        patch.runReview?.mode !== undefined
          ? validateRunMode(patch.runReview.mode)
          : current.runReview.mode,
    },
    review: {
      profile: profileName,
      modelMap: { ...current.review.modelMap, ...patch.review?.modelMap },
      profiles: profileMap,
    },
    acceptance:
      patch.acceptance !== undefined
        ? normalizeAcceptance(patch.acceptance)
        : current.acceptance,
    branches: {
      main:
        patch.branches?.main !== undefined
          ? validateBranchInput(patch.branches.main)
          : current.branches.main,
      dev:
        patch.branches?.dev !== undefined
          ? validateBranchInput(patch.branches.dev)
          : current.branches.dev,
    },
    git: patch.git !== undefined ? patch.git : current.git,
    package: {
      path:
        patch.package?.path !== undefined
          ? validatePackagePath(patch.package.path)
          : current.package.path,
    },
    sync: {
      remote:
        patch.sync?.remote !== undefined ? syncRemoteValue(patch.sync.remote) : current.sync.remote,
    },
    backlog: {
      path:
        patch.backlog?.path !== undefined
          ? validateBacklogPath(patch.backlog.path)
          : current.backlog.path,
      auto: patch.backlog?.auto !== undefined ? patch.backlog.auto : current.backlog.auto,
      refreshSeconds:
        patch.backlog?.refreshSeconds !== undefined
          ? validateRefreshSeconds(patch.backlog.refreshSeconds)
          : current.backlog.refreshSeconds,
    },
    setupAt: now(),
  }
  writeSettings(root, next)
  return next
}
