import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { UserError } from '../cli/errors.ts'
import { nowIso } from './clock.ts'
import { withFileLock } from './lock.ts'

export interface Term {
  term: string
  definition: string
  example: string
  author: string
  date: string
}

export interface OwnerCommand {
  command: string
  action: string
}

export interface AddResult {
  added: boolean
  duplicate: boolean
}

const DOC = 'terminology.md'
const BOARD_DOC = 'board-terminology.md'
const TERMS_SECTION = '## Термины'
const COMMANDS_SECTION = '## Команды владельца'
const TERMS_HEADER = '| Термин | Значение | Пример | Автор | Дата |'
const TERMS_SEPARATOR = '|---|---|---|---|---|'

const BOARD_VERSION = (JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { version?: string }).version ?? '0.0.0'

const PROJECT_INITIAL = [
  '# Терминология',
  '',
  TERMS_SECTION,
  '',
  TERMS_HEADER,
  TERMS_SEPARATOR,
  '',
].join('\n')

/** Термины самой доски: общие для всех проектов, версия — из установленной доски. */
const BOARD_TERMS: Array<{ term: string; definition: string; example: string }> = [
  {
    term: 'Карточка',
    definition: 'Одна сущность доски: сначала запрос, после разбора и подтверждения — задача.',
    example: 'CORE-1',
  },
  {
    term: 'Запрос',
    definition: 'Карточка до разбора: новая или в shaping.',
    example: 'card add',
  },
  {
    term: 'Спецификация (spec)',
    definition: 'Что и зачем нужно, границы, ограничения и критерии приёмки.',
    example: '«Нужен вход по email»',
  },
  {
    term: 'Допущение',
    definition: 'Решение исполнителя внутри spec, которое не меняет просьбу владельца.',
    example: '«Сделал 2 допущения»',
  },
  {
    term: 'Критерий приёмки',
    definition: 'Проверяемое утверждение, по которому принимается результат.',
    example: '«Вход работает»',
  },
  {
    term: 'Очередь',
    definition: 'Общий порядок запросов и задач одного навыка; позиции 1..N.',
    example: 'dev: 1, 2, 3',
  },
  {
    term: 'Позиция',
    definition: 'Место карточки в очереди навыка; задаёт порядок работы.',
    example: 'position = 4',
  },
  {
    term: 'Пропуск',
    definition: 'Карточка, через которую агент перешёл при сборке забега; причина обязательна, карточка уходит вниз без демона.',
    example: 'queue skip UI-4 --reason «сложная»',
  },
  {
    term: 'Пузырь',
    definition: 'Подъём карточки по событиям: уход верхних, демоны, огромный пузырь.',
    example: 'новая карточка внизу',
  },
  {
    term: 'Демон',
    definition: 'Задержка подъёма за ручное понижение карточки.',
    example: 'ID 👿 2',
  },
  {
    term: 'Ожидание',
    definition: 'Карточка ждёт ответа или внешнего события; место сохраняется, в номерной очереди её нет.',
    example: 'block --reason «нет доступа»',
  },
  {
    term: 'Ран (забег)',
    definition: 'Набор карточек на один заход исполнителя.',
    example: 'RUN-1',
  },
  {
    term: 'Продукт',
    definition: 'Папка проекта с отдельной версией, CHANGELOG и тегом; релиз идёт через release/<id>.',
    example: 'site-v1.2.0',
  },
  {
    term: 'Пакет релиза',
    definition: 'Непересекающаяся группа done-карточек исполнителя или навыка для пакетного релиза и ревью; не путать с пакетом ревью.',
    example: 'developer (dev)',
  },
  {
    term: 'Ревью',
    definition: 'Проверка плана и кода; итоги прохода — в run note.',
    example: '/review',
  },
  {
    term: 'Приёмка',
    definition: 'Подтверждение результата владельцем после ревью.',
    example: 'card accept',
  },
  {
    term: 'Подтверждение',
    definition: 'Согласие владельца на spec до начала работы.',
    example: 'ПОДТВЕРДИТЕ',
  },
  {
    term: 'Основание',
    definition: 'Запись, по чьему решению выполнено действие: поручение владельца, постоянное правило или сам владелец.',
    example: 'по поручению владельца: «принимай»',
  },
  {
    term: 'Поручение владельца',
    definition: 'Прямая команда владельца в чате, на которую ссылается агент при owner-действии.',
    example: '--on-instruction «выпускай»',
  },
  {
    term: 'Находка',
    definition: 'Замечание ревью, оформленное отдельной карточкой.',
    example: 'review finding',
  },
  {
    term: 'Отложение',
    definition: 'Карточка вне очереди до возврата; место не занимает.',
    example: 'card defer',
  },
]

const OWNER_COMMANDS: Array<{ command: string; action: string }> = [
  { command: 'Ран', action: 'Запускает забег и печатает «Начинаю RUN-N»: номер, состав и что будет сделано.' },
  { command: 'Ревью', action: 'Проводит проход по пакету карточек в review: вердикты, итоги в run note, находки.' },
  { command: 'Подтвердить', action: 'Согласует spec карточки, которая ждёт подтверждения.' },
  { command: 'Принять', action: 'Закрывает карточку, ожидающую приёмки.' },
  { command: 'Отклонить', action: 'Возвращает карточку в работу с причиной.' },
  { command: 'Выпустить', action: 'Мержит dev в main и ставит тег версии.' },
]

function boardInitial(): string {
  const termRows = BOARD_TERMS.map(
    (item) => `| ${escapeCell(item.term)} | ${escapeCell(item.definition)} | ${escapeCell(item.example)} |`,
  )
  const commandRows = OWNER_COMMANDS.map(
    (item) => `| ${escapeCell(item.command)} | ${escapeCell(item.action)} |`,
  )
  return [
    '# Терминология доски',
    '',
    `Версия доски ${BOARD_VERSION}. Файл сгенерирован из установленной доски; не редактируйте вручную.`,
    '',
    TERMS_SECTION,
    '',
    '| Термин | Значение | Пример |',
    '|---|---|---|',
    ...termRows,
    '',
    COMMANDS_SECTION,
    '',
    '| Команда | Что делает агент |',
    '|---|---|',
    ...commandRows,
    '',
  ].join('\n')
}

function docsDir(root: string): string {
  return join(root, 'docs', 'board')
}

function docPath(root: string): string {
  return join(docsDir(root), DOC)
}

function boardDocPath(root: string): string {
  return join(docsDir(root), BOARD_DOC)
}

function lockPath(root: string): string {
  return join(root, '.board', 'terminology.lock')
}

/** Создаёт проектный файл, если его нет; существующие проектные термины не трогает. */
export function ensureTerminology(root: string): void {
  mkdirSync(docsDir(root), { recursive: true })
  const path = docPath(root)
  if (existsSync(path)) migrateProjectTerminology(root)
  else writeFileSync(path, PROJECT_INITIAL, 'utf8')
  // Терминология доски всегда соответствует установленной версии.
  const board = boardInitial()
  const boardPath = boardDocPath(root)
  if (!existsSync(boardPath) || readFileSync(boardPath, 'utf8') !== board) {
    writeFileSync(boardPath, board, 'utf8')
  }
}

/** Убирает из проектного файла только досковые строки и старый раздел команд. */
function migrateProjectTerminology(root: string): void {
  const path = docPath(root)
  const text = readFileSync(path, 'utf8')
  const definitions = new Map(BOARD_TERMS.map((item) => [item.term, item.definition]))
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const kept: string[] = []
  let section = ''
  let skipping = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^##\s/.test(trimmed)) {
      section = trimmed
      if (trimmed === COMMANDS_SECTION) {
        skipping = true
        continue
      }
      skipping = false
      kept.push(line)
      continue
    }
    if (skipping) continue
    if (section === TERMS_SECTION && trimmed.startsWith('|')) {
      const cells = trimmed.split('|').slice(1, -1).map((cell) => cell.trim())
      const [term, definition] = cells
      if (term && definitions.get(term) === definition) continue
    }
    kept.push(line)
  }
  const next = kept.join(eol).replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '') + '\n'
  if (next !== text) writeFileSync(path, next, 'utf8')
}

function readText(root: string): string {
  const path = docPath(root)
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

function readBoardText(root: string): string {
  const path = boardDocPath(root)
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

/** Строки данных таблицы раздела (без заголовка и разделителя), каждая — ячейки. */
function tableRows(text: string, section: string): string[][] {
  const lines = text.split(/\r?\n/)
  const sectionIdx = lines.findIndex((line) => line.trim() === section)
  if (sectionIdx === -1) return []

  let headerIdx = -1
  for (let i = sectionIdx + 1; i < lines.length; i++) {
    if (lines[i].trim().startsWith('|')) {
      headerIdx = i
      break
    }
  }
  if (headerIdx === -1) return []

  let sepIdx = -1
  for (let i = headerIdx + 1; i < lines.length; i++) {
    if (lines[i].trim().startsWith('|')) {
      sepIdx = i
      break
    }
  }
  if (sepIdx === -1) return []

  const rows: string[][] = []
  for (let i = sepIdx + 1; i < lines.length; i++) {
    const line = lines[i].trim()
    if (/^##\s/.test(line)) break
    if (!line.startsWith('|')) continue
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
    if (cells.length > 0) rows.push(cells)
  }
  return rows
}

/** Вставляет строку после последней строки таблицы раздела, сохраняя остальное. */
function appendRow(text: string, section: string, row: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)

  const sectionIdx = lines.findIndex((line) => line.trim() === section)
  if (sectionIdx === -1) {
    throw new UserError(3, `раздел «${section}» не найден в terminology.md`)
  }

  // Первая строка таблицы — заголовок, вторая — разделитель.
  let headerIdx = -1
  for (let i = sectionIdx + 1; i < lines.length; i++) {
    if (lines[i].trim().startsWith('|')) {
      headerIdx = i
      break
    }
  }
  if (headerIdx === -1) throw new UserError(3, `таблица раздела «${section}» не найдена`)

  let sepIdx = -1
  for (let i = headerIdx + 1; i < lines.length; i++) {
    if (lines[i].trim().startsWith('|')) {
      sepIdx = i
      break
    }
  }
  if (sepIdx === -1) throw new UserError(3, `таблица раздела «${section}» не найдена`)

  let endIdx = lines.length
  for (let i = sectionIdx + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      endIdx = i
      break
    }
  }

  let insertIdx = sepIdx
  for (let i = sepIdx + 1; i < endIdx; i++) {
    if (lines[i].trim().startsWith('|')) insertIdx = i
  }

  lines.splice(insertIdx + 1, 0, row)
  return lines.join(eol)
}

function escapeCell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|')
}

export function addTerm(
  root: string,
  input: { term: string; definition: string; example?: string; author: string },
): AddResult {
  const term = input.term.trim()
  const definition = input.definition.trim()
  const author = input.author.trim()
  if (!term) throw new UserError(3, 'нужен термин')
  if (!definition) throw new UserError(3, 'нужно значение термина')
  if (!author) throw new UserError(3, 'нужен автор термина')

  return withFileLock(lockPath(root), () => {
    ensureTerminology(root)
    const text = readText(root)
    const duplicate = tableRows(text, TERMS_SECTION).some((cells) => cells[0] === term)
    const cells = [term, definition, input.example?.trim() ?? '', author, nowIso().slice(0, 10)]
    const row = `| ${cells.map(escapeCell).join(' | ')} |`
    writeFileSync(docPath(root), appendRow(text, TERMS_SECTION, row), 'utf8')
    return { added: true, duplicate }
  })
}

export function listTerms(root: string): Term[] {
  return tableRows(readText(root), TERMS_SECTION).map((cells) => ({
    term: cells[0] ?? '',
    definition: cells[1] ?? '',
    example: cells[2] ?? '',
    author: cells[3] ?? '',
    date: cells[4] ?? '',
  }))
}

export function showTerm(root: string, term: string): Term | null {
  ensureTerminology(root)
  const project = listTerms(root).find((item) => item.term === term)
  if (project) return project
  const board = tableRows(readBoardText(root), TERMS_SECTION).find(
    (cells) => cells[0] === term,
  )
  if (!board) return null
  return {
    term: board[0] ?? '',
    definition: board[1] ?? '',
    example: board[2] ?? '',
    author: 'доска',
    date: BOARD_VERSION,
  }
}

/** Команды владельца теперь часть терминологии доски и генерируются в ней. */
export function addOwnerCommand(
  _root: string,
  _input: { command: string; action: string; author: string },
): AddResult {
  throw new UserError(
    3,
    'команды владельца задаются доской и лежат в docs/board/board-terminology.md',
  )
}

export function listOwnerCommands(root: string): OwnerCommand[] {
  ensureTerminology(root)
  return tableRows(readBoardText(root), COMMANDS_SECTION).map((cells) => ({
    command: cells[0] ?? '',
    action: cells[1] ?? '',
  }))
}
