import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AGENTS_BLOCK,
  COMMAND_SOURCE,
  OPENCODE_FILES,
  PLUGIN_SOURCE,
  SPEC_REVIEW_COMMAND_SOURCE,
  auditorAgentSource,
  reviewerAgentSource,
  writeOpenCodeFiles,
  writeReviewerAgent,
} from '../../src/core/opencode.ts'
import { initProject } from '../../src/core/project.ts'
import { normalizeGroupPrefix } from '../../src/core/groups.ts'
import { DEFAULT_SETTINGS } from '../../src/core/settings.ts'

process.env.BOARD_ALLOW_GLOBAL = '1'

const tmp = () => mkdtempSync(join(tmpdir(), 'board-oc-'))

test('initProject создаёт четыре навыка, плагин, команды и блок в AGENTS.md', () => {
  const { created, root } = initProject(tmp())
  for (const name of ['board-spec', 'board-work', 'board-run', 'board-now']) {
    assert.ok(existsSync(join(root, '.opencode', 'skills', name, 'SKILL.md')), name)
  }
  assert.equal(existsSync(join(root, '.opencode', 'skills', 'board', 'SKILL.md')), false)
  assert.ok(existsSync(join(root, '.opencode', 'plugins', 'board', 'index.ts')))
  assert.ok(existsSync(join(root, '.opencode', 'command', 'review.md')))
  assert.ok(existsSync(join(root, '.opencode', 'command', 'setup.md')))
  assert.match(readFileSync(join(root, 'AGENTS.md'), 'utf8'), /board/)
  assert.ok(created.some((p) => p.includes('SKILL.md')))
})

test('writeOpenCodeFiles показывает фактический путь конфига прав', () => {
  const root = tmp()
  writeFileSync(
    join(root, 'opencode.json'),
    JSON.stringify({ plugins: ['superpowers'] }),
    'utf8',
  )
  const result = writeOpenCodeFiles(root)
  assert.ok(
    result.updated.includes('opencode.json (права навыков)'),
    result.updated.join(' | '),
  )
})

test('плагин: submit --no-decisions и setup --defaults', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const plugin = readFileSync(join(root, '.opencode', 'plugins', 'board', 'index.ts'), 'utf8')
  assert.match(plugin, /no_decisions/)
  assert.match(plugin, /--no-decisions/)
  assert.match(plugin, /action === 'defaults'/)
  assert.match(plugin, /--defaults/)
})

test('card verdict передаёт acceptance', () => {
  assert.match(PLUGIN_SOURCE, /acceptance_result/)
  assert.match(PLUGIN_SOURCE, /flag\(args, 'acceptance', input\.acceptance_result\)/)
})

test('аудитор: read-only и чек-лист', () => {
  const source = auditorAgentSource('acme/main')
  assert.match(source, /Только чтение/)
  assert.match(source, /Полнота spec/)
  assert.match(source, /в чат/)
  assert.match(source, /оркестратор/)
  assert.match(source, /resource: "board review shell\*"/)
  assert.match(source, /resource: "board_\*"/)
  assert.match(source, /action: "board_\*"/)
  assert.match(source, /resource: "\*"\n    effect: deny/)
})

test('writeOpenCodeFiles создаёт auditor.md при модели', () => {
  const root = tmp()
  writeOpenCodeFiles(root, {
    settings: { ...DEFAULT_SETTINGS, reviewer: { model: 'acme/main' } },
  })
  assert.ok(existsSync(join(root, '.opencode/agents/auditor.md')))
})

test('закоммиченные .opencode файлы совпадают с шаблонами', () => {
  const eol = (text: string): string => text.replace(/\r\n/g, '\n')
  for (const [relative, source] of OPENCODE_FILES) {
    const committed = readFileSync(new URL(`../../${relative}`, import.meta.url), 'utf8')
    assert.equal(eol(committed), eol(source), relative)
  }
  const agents = readFileSync(new URL('../../AGENTS.md', import.meta.url), 'utf8')
  assert.ok(eol(agents).includes(eol(AGENTS_BLOCK)), 'AGENTS.md: блок board совпадает')
})

test('правило черновиков — в своём рабочем пространстве, чужие только читать', () => {
  const agents = readFileSync(new URL('../../AGENTS.md', import.meta.url), 'utf8')
  const work = readFileSync(new URL('../../.opencode/skills/board-work/SKILL.md', import.meta.url), 'utf8')
  for (const text of [agents, work]) {
    assert.match(text, /Черновики — в своём рабочем пространстве: `drafts\/<тема>\/` от корня сессии/)
    assert.match(text, /у исполнителя — его рабочее дерево, у владельца — корень проекта/)
    assert.match(text, /\.worktrees\/<исполнитель>\/drafts\//)
    assert.match(text, /чужие — только читай/)
    assert.doesNotMatch(text, /\.drafts\/<исполнитель>\/<тема>\/` в корне проекта/)
    assert.doesNotMatch(text, /`\.drafts\/<тема>\/` от корня сессии/)
  }
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')
  assert.match(readme, /`drafts\/<тема>\/` от корня рабочего пространства/)
})

test('документация открывает бэклог через browser.tabs.open, а не preview', () => {
  for (const file of ['AGENTS.md', '.opencode/skills/board-now/SKILL.md', 'README.md']) {
    const text = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(text, /browser\.preview/, file)
  }
  for (const file of ['AGENTS.md', '.opencode/skills/board-now/SKILL.md', 'README.md']) {
    const text = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
    assert.match(text, /browser\.tabs\.open/, file)
    assert.match(text, /зеркал/i, file)
  }
})

test('команды review и spec-review совпадают с шаблонами', () => {
  const eol = (text: string): string => text.replace(/\r\n/g, '\n')
  for (const [relative, source] of [
    ['.opencode/command/review.md', COMMAND_SOURCE],
    ['.opencode/command/spec-review.md', SPEC_REVIEW_COMMAND_SOURCE],
  ] as const) {
    const committed = readFileSync(new URL(`../../${relative}`, import.meta.url), 'utf8')
    assert.equal(eol(committed), eol(source), relative)
  }
})

test('примеры префиксов в AGENTS и навыке проходят валидатор', () => {
  const agents = readFileSync(new URL('../../AGENTS.md', import.meta.url), 'utf8')
  const skill = readFileSync(
    new URL('../../.opencode/skills/board-spec/SKILL.md', import.meta.url),
    'utf8',
  )
  const examples = [
    /Префикс — область проекта \(([^)]+)\)/.exec(agents),
    /область проекта\*\* \(([^)]+)\)/.exec(skill),
  ]
  for (const match of examples) {
    assert.ok(match, 'нет примеров префиксов')
    for (const prefix of match[1].split(',')) {
      assert.doesNotThrow(() => normalizeGroupPrefix(prefix.trim()), prefix)
    }
  }
})

test('после обновления агент пересказывает «Что нового» и предлагает adopt', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const plugin = pluginSource(root)
  const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8')
  const hook = plugin.slice(
    plugin.indexOf("ctx.session.hook('context'"),
    plugin.indexOf('ctx.tool.transform'),
  )

  for (const text of [hook, agents]) {
    assert.match(text, /board upgrade/)
    assert.match(text, /init --refresh/)
    assert.match(text, /Что нового/)
    assert.match(text, /без флагов и CLI-жаргона/)
    assert.match(text, /изменений нет/i)
    assert.match(text, /board adopt --check/)
    assert.match(text, /ничего не создаёт/)
    assert.match(text, /остаток/)
  }
})

test('навыки ссылаются на terminology.md и на порядок работы', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const read = (name: string) =>
    readFileSync(join(root, '.opencode', 'skills', name, 'SKILL.md'), 'utf8')
  assert.match(read('board-spec'), /terminology\.md/)
  assert.match(read('board-spec'), /card shape/)
  assert.match(read('board-now'), /board now/)
  assert.match(read('board-work'), /review list/)
})

test('плагин добавляет brainstorming в системный промпт', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const plugin = readFileSync(join(root, '.opencode', 'plugins', 'board', 'index.ts'), 'utf8')
  assert.match(plugin, /ctx\.session\.hook\('context'/)
  assert.match(plugin, /Перед любой работой по доске используй brainstorming/)
  assert.match(plugin, /Разговор без глагола работы карточек не создаёт/)
})

test('плагин объявляет board_now и board_setup и зовёт CLI', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const plugin = readFileSync(join(root, '.opencode', 'plugins', 'board', 'index.ts'), 'utf8')
  assert.match(plugin, /board_now/)
  assert.match(plugin, /board_setup/)
  assert.match(plugin, /board_adopt/)
  assert.match(plugin, /name: 'adopt'/)
  assert.match(plugin, /'adopt', '--check'/)
  assert.match(plugin, /name: 'setup'/)
  assert.match(plugin, /name: 'idea'/)
  assert.match(plugin, /ideaArgs/)
  assert.match(plugin, /name: 'tag'/)
  assert.match(plugin, /tagArgs/)
  assert.match(plugin, /name: 'acceptance'/)
  assert.match(plugin, /acceptanceArgs/)
  assert.match(plugin, /input\.reject/)
  assert.match(plugin, /'setup', '--show'/)
  assert.match(plugin, /review-after-run/)
  assert.match(plugin, /no-review-after-run/)
  assert.match(plugin, /board\.ts/)
  assert.match(plugin, /BOARD_CLI/)
  assert.match(plugin, /Plugin\.define/)
  assert.match(plugin, /windowsHide: true/)
  assert.match(plugin, /error\.stdout\?\.trim\(\)\s*\|\|\s*error\.stderr\?\.trim\(\)\s*\|\|\s*error\.message/)
})

test('плагин ищет tools/board раньше BOARD_CLI и не зовёт глобальный board', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const plugin = readFileSync(join(root, '.opencode', 'plugins', 'board', 'index.ts'), 'utf8')
  const local = plugin.indexOf("'tools', 'board'")
  const override = plugin.indexOf('process.env.BOARD_CLI')
  assert.ok(local > 0)
  assert.ok(local < override)
  assert.doesNotMatch(plugin, /file: 'board'/)
  assert.match(plugin, /board не установлен/)
})

test('плагин держит правила отчёта в системном промпте', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const plugin = pluginSource(root)
  const start = plugin.indexOf("ctx.session.hook('context'")
  const end = plugin.indexOf('ctx.tool.transform')
  assert.ok(start > 0 && end > start)
  const hook = plugin.slice(start, end)

  for (const rule of [
    'Начинаю RUN-',
    'Беру в работу {ID}',
    'Понял. Вношу',
    'Сделал {ID}',
    'только «Сделал»',
    'Завершил {RUN}',
    'Что сделано',
    'Решения, которые я принял сам',
    'Решений не принимал',
    'Предлагаю дальше',
    'Утверждаешь? Тогда',
    'без утверждения',
    'автоматическое',
    'только важное для человека',
    'до следующего вызова инструмента',
    'не заменяет',
    'не пиши',
  ]) {
    assert.ok(hook.includes(rule), rule)
  }
  assert.doesNotMatch(hook, /Перехожу/)
  assert.doesNotMatch(hook, /7–10 карточк|больше 10|Настоятельно рекомендую/)
})

test('навыки говорят, когда продлевать lease', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const read = (name: string) =>
    readFileSync(join(root, '.opencode', 'skills', name, 'SKILL.md'), 'utf8')
  assert.match(read('board-work'), /touch/)
  assert.match(read('board-run'), /touch/)
})

test('команда ревью упоминает review list, review submit и оркестратор', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const command = readFileSync(join(root, '.opencode', 'command', 'review.md'), 'utf8')
  assert.match(command, /review list/)
  assert.match(command, /review submit/)
  assert.match(command, /board run note/)
  assert.match(command, /reviewMode/)
  assert.match(command, /reviewMode=none/)
  assert.match(command, /--as <исполнитель>/)
  assert.match(command, /на весь пакет/)
  assert.match(command, /перечисли ID и остановись без вердикта/)
  assert.match(command, /board-reviewer\.md/)
  assert.doesNotMatch(command, /Ты — ревьюер/)
})

test('плагин передаёт модель сессии в CLI', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const plugin = readFileSync(join(root, '.opencode', 'plugins', 'board', 'index.ts'), 'utf8')
  assert.match(plugin, /ctx\.session\.get/)
  assert.match(plugin, /context\.sessionID/)
  assert.match(plugin, /BOARD_MODEL_VARIANT/)
  assert.match(plugin, /BOARD_SESSION_MODEL/)
  assert.match(plugin, /execute: \(input, context\)/)
  assert.match(plugin, /name: 'setup'/)
  assert.match(plugin, /reviewer-model/)
  assert.match(plugin, /spec-review/)
  assert.match(plugin, /amend/)
  assert.match(plugin, /plan/)
})

function pluginSource(root: string): string {
  return readFileSync(join(root, '.opencode', 'plugins', 'board', 'index.ts'), 'utf8')
}

/** Вырезает функцию из сгенерированного плагина: он не импортируется в тестах. */
function extractFunction(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `нет функции ${name}`)
  const rest = source.slice(start)
  const end = rest.search(/\n}\r?\n/)
  assert.ok(end > 0, `нет конца функции ${name}`)
  return rest.slice(0, end + 2)
}

function buildArgs(source: string, name: string): (input: Record<string, unknown>) => string[] {
  const code = `${extractFunction(source, 'flag')}\n${extractFunction(source, name)}\nreturn ${name}`
  return new Function(code)() as (input: Record<string, unknown>) => string[]
}

test('плагин собирает аргументы подкоманд карточки', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const cardArgs = buildArgs(pluginSource(root), 'cardArgs')

  assert.deepEqual(cardArgs({ action: 'step', sub: 'add', id: 'UI-1', text: 'шаг' }), [
    'card', 'step', 'add', 'UI-1', 'шаг',
  ])
  assert.deepEqual(cardArgs({ action: 'step', sub: 'done', id: 'UI-1', index: 2 }), [
    'card', 'step', 'done', 'UI-1', '2',
  ])
  assert.deepEqual(cardArgs({ action: 'reopen', id: 'UI-1', reason: 'ошибка', defect: true, as: 'developer' }), [
    'card', 'reopen', 'UI-1', '--reason', 'ошибка', '--defect', '--as', 'developer',
  ])
  assert.deepEqual(
    cardArgs({ action: 'freeze', id: 'UI-1', reason: 'следующий релиз', as: 'developer', instruction: 'заморозь' }),
    ['card', 'freeze', 'UI-1', '--reason', 'следующий релиз', '--as', 'developer', '--on-instruction', 'заморозь'],
  )
  assert.deepEqual(
    cardArgs({ action: 'unfreeze', id: 'UI-1', as: 'developer', instruction: 'разморозь' }),
    ['card', 'unfreeze', 'UI-1', '--as', 'developer', '--on-instruction', 'разморозь'],
  )
  assert.deepEqual(
    cardArgs({ action: 'ref', sub: 'add', id: 'UI-1', kind: 'doc', value: 'docs/x.md', title: 't' }),
    ['card', 'ref', 'add', 'UI-1', '--kind', 'doc', '--value', 'docs/x.md', '--title', 't'],
  )
  assert.deepEqual(cardArgs({ action: 'dep', sub: 'add', id: 'UI-1', other: 'UI-2' }), [
    'card', 'dep', 'add', 'UI-1', 'UI-2',
  ])
  assert.deepEqual(cardArgs({ action: 'scope', sub: 'add', id: 'UI-1', paths: ['a.ts', 'b.ts'] }), [
    'card', 'scope', 'add', 'UI-1', 'a.ts', 'b.ts',
  ])
  assert.deepEqual(cardArgs({ action: 'defer', id: 'UI-1', note: 'n', as: 'owner' }), [
    'card', 'defer', 'UI-1', '--note', 'n', '--as', 'owner',
  ])
  assert.deepEqual(cardArgs({ action: 'resume', id: 'UI-1', as: 'owner' }), [
    'card', 'resume', 'UI-1', '--as', 'owner',
  ])
  assert.deepEqual(cardArgs({ action: 'tag', sub: 'add', id: 'UI-1', value: 'new', as: 'developer' }), [
    'card', 'tag', 'add', 'UI-1', 'new', '--as', 'developer',
  ])
  assert.deepEqual(cardArgs({ action: 'tag', sub: 'list', id: 'UI-1' }), [
    'card', 'tag', 'list', 'UI-1',
  ])
  assert.deepEqual(
    cardArgs({
      action: 'list',
      group: 'UI',
      holder: 'developer',
      acceptance_only: true,
      limit: 5,
    }),
    ['card', 'list', '--group', 'UI', '--holder', 'developer', '--acceptance-only', '--limit', '5'],
  )
  assert.deepEqual(cardArgs({ action: 'show', id: 'UI-1', events: true, limit: 5 }), [
    'card', 'show', 'UI-1', '--events', '--limit', '5',
  ])
})

test('плагин собирает аргументы run note, очереди и бэкапа', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const source = pluginSource(root)

  assert.deepEqual(buildArgs(source, 'runArgs')({ action: 'note', id: 'RUN-1', text: 'итоги', as: 'reviewer' }), [
    'run', 'note', 'RUN-1', '--text', 'итоги', '--as', 'reviewer',
  ])
  assert.deepEqual(buildArgs(source, 'queueArgs')({ action: 'move', id: 'UI-4', before: 'UI-2' }), [
    'queue', 'move', 'UI-4', '--before', 'UI-2',
  ])
  assert.deepEqual(buildArgs(source, 'queueArgs')({ action: 'move', id: 'UI-4', top: true }), [
    'queue', 'move', 'UI-4', '--top',
  ])
  assert.deepEqual(buildArgs(source, 'queueArgs')({ action: 'reorder' }), ['queue', 'reorder'])
  assert.deepEqual(
    buildArgs(source, 'queueArgs')({ action: 'skip', id: 'UI-4', reason: 'сложная', as: 'developer' }),
    ['queue', 'skip', 'UI-4', '--reason', 'сложная', '--as', 'developer'],
  )
  assert.deepEqual(
    buildArgs(source, 'queueArgs')({
      action: 'skip',
      id: 'UI-4',
      reason: 'позже',
      before: 'UI-2',
      as: 'developer',
    }),
    ['queue', 'skip', 'UI-4', '--reason', 'позже', '--before', 'UI-2', '--as', 'developer'],
  )
  assert.deepEqual(
    buildArgs(source, 'productArgs')({
      action: 'add',
      id: 'site',
      path: 'site',
      version_file: 'site/package.json',
      tag_prefix: 'site-v',
      deploy: 'npm run deploy',
    }),
    [
      'product', 'add', 'site', '--path', 'site', '--version-file', 'site/package.json',
      '--tag-prefix', 'site-v', '--deploy', 'npm run deploy',
    ],
  )
  assert.deepEqual(buildArgs(source, 'productArgs')({ action: 'list' }), ['product', 'list'])
  assert.deepEqual(
    buildArgs(source, 'deployArgs')({
      id: 'site',
      as: 'developer',
      instruction: 'выкатывай',
    }),
    ['deploy', 'site', '--as', 'developer', '--on-instruction', 'выкатывай'],
  )
  assert.deepEqual(
    buildArgs(source, 'deployArgs')({
      id: 'site',
      as: 'developer',
      instruction: 'выкатывай',
      timeout: 600,
    }),
    ['deploy', 'site', '--as', 'developer', '--on-instruction', 'выкатывай', '--timeout', '600'],
  )
  assert.deepEqual(
    buildArgs(source, 'releaseArgs')({
      as: 'developer',
      instruction: 'выпускай',
      product: 'site',
      bump: 'minor',
    }),
    ['release', '--as', 'developer', '--on-instruction', 'выпускай', '--product', 'site', '--bump', 'minor'],
  )
  assert.deepEqual(buildArgs(source, 'reviewArgs')({ action: 'package', path: 'site' }), [
    'review', 'package', '--path', 'site',
  ])
  assert.deepEqual(
    buildArgs(source, 'reviewArgs')({ action: 'package', package: 'developer', all: true }),
    ['review', 'package', '--package', 'developer', '--all'],
  )
  assert.deepEqual(
    buildArgs(source, 'releaseArgs')({
      as: 'developer',
      instruction: 'выпускай всё',
      all: true,
    }),
    ['release', '--as', 'developer', '--on-instruction', 'выпускай всё', '--all'],
  )
  assert.deepEqual(buildArgs(source, 'backupArgs')({ action: 'export', format: 'md' }), [
    'export', '--format', 'md',
  ])
  assert.deepEqual(buildArgs(source, 'backupArgs')({ action: 'backup' }), ['backup'])
  assert.deepEqual(buildArgs(source, 'backupArgs')({ action: 'backup', out: 'C:/x.db' }), [
    'backup', 'C:/x.db',
  ])
  assert.deepEqual(
    buildArgs(source, 'releaseArgs')({
      as: 'developer',
      instruction: 'выпусти 1.2.0',
      package: 'dev',
      no_review: true,
      reason: 'срочно',
    }),
    [
      'release', '--as', 'developer', '--on-instruction', 'выпусти 1.2.0',
      '--package', 'dev', '--no-review', '--reason', 'срочно',
    ],
  )
  assert.deepEqual(
    buildArgs(source, 'finishArgs')({
      id: 'CORE-1',
      summary: 'сделано',
      as: 'developer',
      no_review: true,
      instruction: 'закрой без ревью',
      no_merge: true,
      merge_commit: 'abc123',
    }),
    [
      'finish', 'CORE-1', '--summary', 'сделано', '--as', 'developer', '--no-review',
      '--on-instruction', 'закрой без ревью', '--no-merge', '--merge-commit', 'abc123',
    ],
  )
})

test('плагин: setup передаёт model_variant/session_model, card add требует skill', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const plugin = pluginSource(root)
  assert.match(plugin, /model_variant/)
  assert.match(plugin, /session_model/)
  assert.match(plugin, /--model-variant/)
  assert.match(plugin, /--session-model/)
  assert.match(plugin, /package-path/)
  assert.match(plugin, /нужен skill/)
})

test('плагин передаёт в card add приоритеты, scope, теги и note', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const args = buildArgs(pluginSource(root), 'cardArgs')({
    action: 'add',
    group: 'UI',
    title: 't',
    spec: 's',
    acceptance: ['a'],
    tags: ['new'],
    importance: 2,
    urgency: 3,
    scope: ['src/**'],
    needs_merge: false,
    review: true,
    note: 'n',
    skill: 'dev',
    as: 'owner',
  })

  const pairs: Array<[string, string | null]> = [
    ['--tag', 'new'],
    ['--importance', '2'],
    ['--urgency', '3'],
    ['--scope', 'src/**'],
    ['--no-needs-merge', null],
    ['--review', null],
    ['--note', 'n'],
  ]
  for (const [flagName, expected] of pairs) {
    if (expected === null) {
      assert.ok(args.includes(flagName), flagName)
    } else {
      assert.equal(args[args.indexOf(flagName) + 1], expected, flagName)
    }
  }
})

test('плагин: sub обязателен, run list компактен, код 1/2 не ошибка', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const source = pluginSource(root)

  assert.match(source, /нужен sub: add\|done\|remove\|list/)
  assert.match(source, /runRow/)
  assert.match(source, /status >= 3/)
  assert.match(source, /'touch'.*\[.id., .as.\]|schema\(\{ id: \{ type: 'string' \}, as: \{ type: 'string' \} \}, \['id', 'as'\]\)/)
})

test('плагин объявляет tool-ы touch, doctor, backup, release, deploy, queue', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const plugin = pluginSource(root)

  for (const name of ['queue', 'product', 'touch', 'doctor', 'backup', 'bump', 'sync', 'release', 'deploy']) {
    assert.match(plugin, new RegExp(`name: '${name}'`), name)
  }
  assert.match(plugin, /name: 'run'/)
  assert.match(plugin, /a === 'note'/)
  assert.match(plugin, /ownerActions/)
  assert.match(plugin, /input\.as === 'owner'/)
  assert.match(plugin, /--on-instruction/)
  assert.match(plugin, /no_review/)
  assert.match(plugin, /--package/)
  assert.match(plugin, /--no-merge/)
  assert.match(plugin, /merge-commit/)
  assert.match(plugin, /function releaseArgs/)
  assert.match(plugin, /function deployArgs/)
  assert.match(plugin, /function finishArgs/)

  const deployBlock = plugin.slice(
    plugin.indexOf("name: 'deploy'"),
    plugin.indexOf("name: 'group'"),
  )
  assert.match(deployBlock, /input\.as === 'owner'/)
  assert.match(deployBlock, /deployArgs/)
  assert.match(deployBlock, /\['id', 'as', 'instruction'\]/)
  assert.match(plugin, /DEPLOY_TIMEOUT_MS = 30 \* 60 \* 1000/)
  assert.match(deployBlock, /timeout: DEPLOY_TIMEOUT_MS/)
  assert.match(deployBlock, /timeout: \{ type: 'number'/)
  assert.match(plugin, /timeout: options\.timeout \?\? 120_000/)
  assert.match(plugin, /release',\s*'--as'/)
})

test('ревьюер: shell только read-only, мутации отклонены', () => {
  const root = tmp()
  writeOpenCodeFiles(root, {
    settings: { ...DEFAULT_SETTINGS, reviewer: { model: 'acme/reviewer' } },
  })
  const agent = readFileSync(join(root, '.opencode', 'agents', 'board-reviewer.md'), 'utf8')

  assert.match(agent, /resource: "board review shell\*"/)
  assert.match(agent, /resource: "board_\*"/)
  assert.doesNotMatch(agent, /resource: "git diff\*"/)
  assert.doesNotMatch(agent, /- action: shell\n {4}resource: "\*"\n {4}effect: allow/)
  assert.match(agent, /Тесты не гоняй/)
  assert.match(agent, /это отклоняется правами/)
  assert.match(agent, /оркестратор/)
  assert.doesNotMatch(agent, /board run note/)
  assert.doesNotMatch(agent, /board review submit/)
})

test('reviewer agent берёт effective-модель сессии, если настройка пуста', () => {
  const root = tmp()
  writeOpenCodeFiles(root, {
    settings: DEFAULT_SETTINGS,
    context: { variant: 'max', sessionModel: 'acme/main#max' },
  })
  const agent = readFileSync(join(root, '.opencode', 'agents', 'board-reviewer.md'), 'utf8')
  assert.match(agent, /model: acme\/main/)
  assert.doesNotMatch(agent, /#max|#high/)
})

test('reviewer agent создаётся с default-моделью и удаляется без неё', () => {
  const root = tmp()
  const settings = {
    ...DEFAULT_SETTINGS,
    reviewer: { model: 'opencode-go/deepseek-v4.1-flash' },
  }
  writeOpenCodeFiles(root, { settings })
  const path = join(root, '.opencode', 'agents', 'board-reviewer.md')
  const agent = readFileSync(path, 'utf8')
  assert.match(agent, /mode: subagent/)
  assert.match(agent, /model: opencode-go\/deepseek-v4\.1-flash/)
  assert.doesNotMatch(agent, /#max|#high/)

  writeReviewerAgent(root, { ...settings, reviewer: { model: null } }, true)
  assert.equal(existsSync(path), false)
})

test('spec-review и review команды — оркестраторы с plan/acceptance', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const spec = readFileSync(join(root, '.opencode', 'command', 'spec-review.md'), 'utf8')
  const review = readFileSync(join(root, '.opencode', 'command', 'review.md'), 'utf8')
  assert.match(spec, /subagent: false/)
  assert.match(spec, /card spec-review/)
  assert.match(spec, /specReview\.mode/)
  assert.match(spec, /board card submit/)
  assert.match(spec, /--no-decisions/)
  assert.match(spec, /needs_confirmation/)
  assert.match(spec, /открытые вопросы/)
  assert.match(spec, /board-reviewer\.md/)
  assert.match(spec, /board review shell/)
  assert.match(spec, /передай ему карточку, spec и acceptance/)
  assert.match(spec, /При `reopen` submit не делай/)
  assert.match(review, /subagent: false/)
  assert.match(review, /--plan done\|failed/)
  assert.match(review, /acceptance|критери/)
  assert.match(review, /board-reviewer\.md/)
  assert.match(review, /reviewMode/)
  assert.match(review, /оркестратор/)
})

test('команда setup описывает режимы ревьюеров', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const command = readFileSync(join(root, '.opencode', 'command', 'setup.md'), 'utf8')
  assert.match(command, /board setup --show/)
  assert.match(command, /--spec-review/)
  assert.match(command, /--large-spec/)
  assert.match(command, /--run-review/)
  assert.match(command, /--reviewer-model/)
})

test('writeOpenCodeFiles идемпотентен: второй вызов ничего не создаёт', () => {
  const root = tmp()
  const first = writeOpenCodeFiles(root)
  assert.ok(first.created.length >= 5)
  assert.deepEqual(first.updated, [])

  const second = writeOpenCodeFiles(root)
  assert.deepEqual(second.created, [])
  assert.deepEqual(second.updated, [])
})

test('writeOpenCodeFiles обновляет сгенерированные файлы только с refresh', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const plugin = join(root, '.opencode', 'plugins', 'board', 'index.ts')
  writeFileSync(plugin, '// старый плагин\n', 'utf8')

  const skipped = writeOpenCodeFiles(root)
  assert.deepEqual(skipped.updated, [])
  assert.equal(readFileSync(plugin, 'utf8'), '// старый плагин\n')

  const refreshed = writeOpenCodeFiles(root, { refresh: true })
  assert.ok(refreshed.updated.some((path) => path.includes('plugins/board/index.ts')))
  assert.match(readFileSync(plugin, 'utf8'), /board_setup/)
})

test('refresh переписывает устаревшие агенты ревьюера и аудитора', () => {
  const root = tmp()
  mkdirSync(join(root, '.opencode', 'agents'), { recursive: true })
  for (const name of ['board-reviewer', 'auditor']) {
    writeFileSync(
      join(root, '.opencode', 'agents', `${name}.md`),
      '---\npermissions:\n  - action: shell\n    resource: "git diff*"\n    effect: allow\n---\nстарый агент\n',
      'utf8',
    )
  }

  const result = writeOpenCodeFiles(root, {
    refresh: true,
    settings: { ...DEFAULT_SETTINGS, reviewer: { model: 'acme/main' } },
  })
  assert.ok(result.updated.some((path) => path.includes('agents/board-reviewer.md')))
  assert.ok(result.updated.some((path) => path.includes('agents/auditor.md')))
  for (const name of ['board-reviewer', 'auditor']) {
    const agent = readFileSync(join(root, '.opencode', 'agents', `${name}.md`), 'utf8')
    assert.match(agent, /resource: "board review shell\*"/, name)
    assert.match(agent, /action: "board_\*"/, name)
    assert.doesNotMatch(agent, /resource: "git diff\*"/, name)
  }
})

test('существующий AGENTS.md сохраняется, блок board добавляется', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const path = join(root, 'AGENTS.md')

  // перезапись блока между маркерами сохраняет текст вокруг
  const withEdit = '# Мой проект\n\n<!-- board:begin -->\nстарое\n<!-- board:end -->\n\nхвост\n'
  writeFileSync(path, withEdit, 'utf8')

  writeOpenCodeFiles(root)

  const after = readFileSync(path, 'utf8')
  assert.match(after, /Мой проект/)
  assert.match(after, /хвост/)
  assert.match(after, /board/)
  assert.doesNotMatch(after, /старое/)
})

test('плагин поднимается из .worktrees в корень', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const plugin = readFileSync(join(root, '.opencode', 'plugins', 'board', 'index.ts'), 'utf8')
  assert.match(plugin, /basename\(dirname\(dir\)\) === '\.worktrees'/)
  assert.match(plugin, /dirname\(dirname\(dir\)\)/)
  assert.match(plugin, /existsSync\(join\(dir, '\.board'\)\) && basename\(dirname\(dir\)\) !== '\.worktrees'/)
  assert.match(plugin, /basename\(dirname\(canonical\)\) !== '\.worktrees'/)
})

test('четыре навыка: разные description и свои правила', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const read = (name: string) =>
    readFileSync(join(root, '.opencode', 'skills', name, 'SKILL.md'), 'utf8')

  const descriptions = ['board-spec', 'board-work', 'board-run', 'board-now'].map((name) => {
    const line = read(name).split('\n').find((item) => item.startsWith('description:'))
    assert.ok(line, name)
    return line
  })
  assert.equal(new Set(descriptions).size, 4)

  assert.match(read('board-spec'), /без глагола работы/i)
  assert.match(read('board-spec'), /«Ран» — забег \(board-run\)/)
  assert.match(read('board-spec'), /«сделай \/ работай»/)
  assert.match(read('board-spec'), /Тип карточки/)
  assert.match(read('board-spec'), /feat:/)
  assert.match(read('board-spec'), /review:/)
  for (const kind of ['feat:', 'fix:', 'perf:', 'sec:', 'docs:', 'test:', 'chore:', 'review:']) {
    assert.match(read('board-spec'), new RegExp(kind), kind)
  }
  assert.match(read('board-work'), /Сделал \{ID\}/)
  assert.match(read('board-work'), /Начинаю RUN-/)
  assert.doesNotMatch(read('board-work'), /Перехожу/)
  assert.match(read('board-run'), /код отклонит/)
  assert.match(read('board-spec'), /не больше 7 находок/)
  assert.match(read('board-run'), /Завершил \{RUN\}/)
  assert.match(read('board-run'), /Что сделано/)
  assert.match(read('board-run'), /Решения, которые я принял сам/)
  assert.match(read('board-run'), /Решений не принимал/)
  assert.doesNotMatch(read('board-run'), /Ревью ожидают задачи/)
  assert.match(read('board-run'), /Предлагаю дальше/)
  assert.match(read('board-run'), /Утверждаешь\? Тогда/)
  assert.match(read('board-run'), /без утверждения/i)
  assert.match(read('board-run'), /автоматическ/)
  assert.doesNotMatch(read('board-run'), /7–10 карточек|больше 10|Настоятельно рекомендую/)
  assert.match(read('board-work'), /первая карточка забега — без «Сделал»/)
  assert.match(read('board-work'), /это шум/)
  assert.match(read('board-work'), /все тесты прошли/)
  assert.doesNotMatch(read('board-work'), /suite/)
  const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8')
  assert.match(agents, /Ревьюер закончил работу/)
  assert.match(agents, /Ревью обнаружило n критичных/)
  assert.match(agents, /не пиши «suite»/)
  assert.match(agents, /Начинаю RUN-/)
  assert.doesNotMatch(agents, /Перехожу/)
  assert.doesNotMatch(agents, /7–10 карточк|больше 10|Настоятельно рекомендую/)
  const review = readFileSync(join(root, '.opencode', 'command', 'review.md'), 'utf8')
  assert.match(review, /Ревьюер закончил работу/)
  assert.match(review, /Находки в чате не перечисляй/)
  assert.match(read('board-spec'), /reviewRequired/)
  assert.match(read('board-run'), /не больше 3/)
  assert.match(read('board-run'), /только части только что разобранной/)
  assert.match(read('board-run'), /Пакет и проход ревью/)
  assert.match(read('board-run'), /7 находок/)
  assert.match(read('board-run'), /## Ран/)
  assert.match(read('board-run'), /queue skip/)
  assert.match(read('board-run'), /owner-карточ/)
  assert.match(agents, /queue skip/)
  assert.match(agents, /очередь и запросы/)
  assert.match(agents, /owner-карточ/)
  assert.match(agents, /submodule tools\/board/)
  assert.match(read('board-run'), /Начинаю RUN-/)
  assert.doesNotMatch(read('board-run'), /Перехожу/)
  assert.match(read('board-work'), /Разобрал/)
  assert.match(read('board-work'), /Беру в работу \{ID\}/)
  assert.match(read('board-work'), /Понял\. Вношу/)
  assert.match(read('board-spec'), /Беру в работу \{ID\}/)
  assert.doesNotMatch(read('board-spec'), /Приступаю к выполнению/)
})

test('отчёт: шесть моментов и запрет отчёта по вызовам инструментов', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const read = (name: string) =>
    readFileSync(join(root, '.opencode', 'skills', name, 'SKILL.md'), 'utf8')

  const report = `${read('board-work')}\n${read('board-run')}`
  assert.match(report, /Начинаю RUN-/)
  assert.doesNotMatch(report, /Перехожу/)
  assert.match(report, /Разобрал/)
  assert.match(report, /Беру в работу/)
  assert.match(report, /Сделал/)
  assert.match(report, /Снял/)
  assert.match(report, /Завершил \{RUN\}/)

  for (const name of ['board-work', 'board-run']) {
    assert.match(read(name), /о каждом вызове инструмента не отчитываться/)
  }
})

test('refresh удаляет старый единый навык board, обычный init — нет', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const legacy = join(root, '.opencode', 'skills', 'board', 'SKILL.md')
  mkdirSync(join(root, '.opencode', 'skills', 'board'), { recursive: true })
  writeFileSync(legacy, '---\nname: board\n---\n', 'utf8')

  writeOpenCodeFiles(root)
  assert.equal(existsSync(legacy), true)

  writeOpenCodeFiles(root, { refresh: true })

  assert.equal(existsSync(legacy), false)
  assert.equal(existsSync(join(root, '.opencode', 'skills', 'board')), false)
})

test('разговор у brainstorming, исполнение Native: навыки и AGENTS без правил разговора', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const skill = ['board-spec', 'board-work', 'board-run', 'board-now']
    .map((name) => readFileSync(join(root, '.opencode', 'skills', name, 'SKILL.md'), 'utf8'))
    .join('\n')
  const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8')

  for (const text of [skill, agents]) {
    assert.match(text, /brainstorming/i)
    assert.match(text, /docs\/superpowers/)
    assert.match(text, /Native/)
    assert.doesNotMatch(text, /subagent-driven|subagent driven/i)
  }

  assert.match(skill, /spec и критерии приёмки идут в карточку/)
  assert.match(skill, /отдельного plan-файла нет/)
  assert.match(skill, /block --question/)
  assert.match(skill, /block --reason/)
  assert.match(agents, /ask` сам статус не меняет/)
  assert.match(agents, /block --question/)
  assert.match(agents, /вторую можно добавить к уже ждущей карточке/)
  assert.match(agents, /без субагентов-исполнителей/)
})

test('card схема принимает verdict для spec-review', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const plugin = readFileSync(join(root, '.opencode', 'plugins', 'board', 'index.ts'), 'utf8')
  const start = plugin.indexOf("name: 'card'")
  const end = plugin.indexOf("name: 'run'", start)
  assert.ok(start > 0 && end > start)
  assert.match(plugin.slice(start, end), /verdict: \{ type: 'string' \}/)
})

test('ревьюер не пишет в доску, итог возвращает текстом', () => {
  const source = reviewerAgentSource('acme/main')
  assert.match(source, /не создавай карточки/i)
  assert.match(source, /оркестратор/)
  assert.doesNotMatch(source, /board run note/)
  assert.match(source, /не больше 7/)
  assert.match(source, /done.*reopen/s)
})

test('ревьюер: shell deny * до allowlist', () => {
  const source = reviewerAgentSource('acme/main')
  const denyAll = source.indexOf('  - action: shell\n    resource: "*"\n    effect: deny')
  const allowDiff = source.indexOf(
    '  - action: shell\n    resource: "board review shell*"\n    effect: allow',
  )
  assert.ok(denyAll >= 0, 'deny * есть')
  assert.ok(allowDiff > denyAll, 'deny * идёт до allowlist')
  assert.match(source, /resource: "board review shell\*"/)
  assert.match(source, /resource: "board_\*"/)
  assert.match(source, /action: "board_\*"/)
})

test('board-work: целевые тесты на карточке, полный прогон перед релизом', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const work = readFileSync(join(root, '.opencode', 'skills', 'board-work', 'SKILL.md'), 'utf8')
  assert.match(work, /целевые тесты/)
  assert.match(work, /bump-карточки перед релизом/)
  assert.match(work, /настройки, жизненный цикл, git-слой/)
  assert.doesNotMatch(work, /перед `run end`/)
  assert.doesNotMatch(work, /node --test` и `tsc/)

  const readme = readFileSync(join(process.cwd(), 'README.md'), 'utf8')
  assert.match(readme, /повторный — только дельта/)
  assert.match(readme, /important чинится сразу/)
  assert.doesNotMatch(readme, /до 3 important/)
})

test('команда ревью описывает пакет, бюджет и итоги прохода', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const command = readFileSync(join(root, '.opencode', 'command', 'review.md'), 'utf8')
  assert.match(command, /оркестратор/)
  assert.match(command, /board run note/)
  assert.match(command, /--reviewer/)
  assert.match(command, /не больше 7/)
  assert.match(command, /--kind review/)
  assert.match(command, /только дельта/)
  assert.match(command, /board review shell/)
  assert.match(command, /reviewMode/)
  assert.doesNotMatch(command, /Ты — ревьюер/)
  assert.doesNotMatch(command, /Запусти субагента/)
})

test('AGENTS и board-work: продолжение done-карточки и defect', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8')
  const work = readFileSync(join(root, '.opencode', 'skills', 'board-work', 'SKILL.md'), 'utf8')
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8')

  for (const text of [agents, work]) {
    assert.match(text, /карточка-продолжение/)
    assert.match(text, /ref link/)
    assert.match(text, /spec review/)
    assert.match(text, /defect/)
    assert.match(text, /12 часов/)
  }
  assert.match(agents, /что меняется в spec/)
  assert.match(readme, /карточкой-продолжением/)
  assert.match(readme, /12 часов/)
})

test('AGENTS и board-work описывают ревью пакетом', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8')
  const work = readFileSync(join(root, '.opencode', 'skills', 'board-work', 'SKILL.md'), 'utf8')

  assert.match(agents, /Ревью идёт пакетом/)
  assert.match(agents, /одиночный `take` без забега/)
  assert.match(agents, /сборник в `deferred`/)
  assert.match(agents, /important чинятся сразу же/)
  assert.doesNotMatch(agents, /findings становятся карточками/)

  assert.match(work, /только читает/)
  assert.match(work, /сборник/)
  assert.match(work, /только дельта/)
  assert.match(work, /important — чинятся сразу/)
  assert.doesNotMatch(work, /до 3 important/)
})


test('сгенерированный плагин синтаксически валиден', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const plugin = readFileSync(join(root, '.opencode', 'plugins', 'board', 'index.ts'), 'utf8')
  const copy = join(root, 'plugin-check.mjs')
  writeFileSync(copy, plugin, 'utf8')
  const result = spawnSync(process.execPath, ['--check', copy], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
})

test('плагин сокращает карточку до id, статуса и ветки', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const compactCard = new Function(`${extractFunction(pluginSource(root), 'compactCard')}; return compactCard`)()
  const card = {
    id: 'UI-1', status: 'review', title: 'x', body: 'b', acceptance: 'a',
    branch: 'card/UI-1', position: 3, scope: ['src/**'],
  }
  assert.deepEqual(compactCard(card), {
    id: 'UI-1', status: 'review', branch: 'card/UI-1', position: 3,
  })
  assert.deepEqual(compactCard([card]), [{
    id: 'UI-1', status: 'review', branch: 'card/UI-1', position: 3,
  }])
  const step = { seq: 1, text: 'шаг', done: false }
  assert.deepEqual(compactCard(step), step)
})

test('плагин сокращает now и list, show остаётся полным', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const source = pluginSource(root)
  const compactNow = new Function(
    `${extractFunction(source, 'cardRow')}\n${extractFunction(source, 'isCard')}\n${extractFunction(source, 'stripHeavy')}\n${extractFunction(source, 'compactNow')}\nreturn compactNow`,
  )()
  const big = {
    id: 'CORE-21',
    status: 'done',
    title: 't',
    skill: 'dev',
    group: 'CORE',
    holder: 'developer',
    body: 'big',
    acceptance: 'a',
    scope: ['src/**'],
    steps: [{ seq: 1, text: 's' }],
    summary: 's',
    branch: 'card/CORE-21',
    createdAt: '2026-01-01T00:00:00.000Z',
  }
  const row = { id: 'CORE-21', status: 'done', title: 't', skill: 'dev', group: 'CORE', holder: 'developer' }
  const now = {
    view: 1,
    header: { doneToday: 2, lastDone: [big] },
    cards: [big],
    ownerCards: [big],
    approvals: [big],
    queue: [big],
    requests: [big],
    executors: [{ id: 'developer', cards: [big] }],
    probableRuns: [{ id: 'RUN-1', cards: [{ card: big, status: 'planned' }] }],
    deferredCount: 1,
  }
  const compacted = compactNow(now)
  assert.equal(compacted.view, 1)
  assert.equal(compacted.header.doneToday, 2)
  assert.equal(compacted.deferredCount, 1)
  assert.deepEqual(compacted.header.lastDone[0], row)
  assert.deepEqual(compacted.cards[0], row)
  assert.deepEqual(compacted.ownerCards[0], row)
  assert.deepEqual(compacted.approvals[0], row)
  assert.deepEqual(compacted.queue[0], row)
  assert.deepEqual(compacted.requests[0], row)
  assert.deepEqual(compacted.executors[0].cards[0], row)
  assert.deepEqual(compacted.probableRuns[0].cards[0].card, row)
  assert.equal(compacted.probableRuns[0].cards[0].status, 'planned')

  const serialized = JSON.stringify(compacted)
  for (const heavy of ['"body"', '"acceptance"', '"scope"', '"steps"', '"summary"', '"branch"']) {
    assert.equal(serialized.includes(heavy), false, heavy)
  }

  assert.match(source, /withJson/)
  assert.match(source, /if \(input\.action === 'show'\) return result/)
  assert.match(source, /compactNow/)
})

test('плагин board_now: по умолчанию 1, вид 0 отклоняет, 1–2 требуют as', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const source = pluginSource(root)
  const start = source.indexOf("name: 'now',")
  assert.ok(start >= 0)
  const chunk = source.slice(start, source.indexOf('\n      })', start))
  assert.match(chunk, /description: '.*HTML-бэклог/)
  const marker = 'execute: (input, context) => {'
  const execStart = chunk.indexOf(marker)
  assert.ok(execStart >= 0)
  const rest = chunk.slice(execStart + marker.length)
  const end = rest.lastIndexOf('\n        },')
  assert.ok(end > 0)
  const calls: string[][] = []
  const flag = (args: string[], name: string, value: unknown) => {
    if (typeof value === 'string' && value.length > 0) args.push(`--${name}`, value)
  }
  const call = (_ctx: unknown, args: string[]) => {
    calls.push(args)
    return { ok: true }
  }
  const withJson = (result: unknown) => result
  const compactNow = (value: unknown) => value
  const execute = new Function(
    'flag',
    'call',
    'withJson',
    'compactNow',
    'ctx',
    `return (input, context) => {${rest.slice(0, end)}\n}`,
  )(flag, call, withJson, compactNow, {}) as (
    input: Record<string, unknown>,
    context: unknown,
  ) => { content?: string; isError?: boolean }

  const noAs = execute({}, {})
  assert.equal(noAs.isError, true)
  assert.match(noAs.content ?? '', /--as/)

  const zero = execute({ tab: '0', as: 'developer' }, {})
  assert.equal(zero.isError, true)
  assert.match(zero.content ?? '', /HTML-бэклог/)

  const two = execute({ tab: '2' }, {})
  assert.equal(two.isError, true)
  assert.match(two.content ?? '', /--as/)

  execute({ tab: '1', as: 'developer' }, {})
  execute({ tab: '3' }, {})
  execute({ tab: '3', mine: true, as: 'developer' }, {})
  assert.deepEqual(calls, [
    ['now', '1', '--as', 'developer'],
    ['now', '3'],
    ['now', '3', '--mine', '--as', 'developer'],
  ])
})

test('плагин: counter собирает аргументы подкоманд', () => {
  const root = tmp()
  writeOpenCodeFiles(root)
  const source = pluginSource(root)
  assert.match(source, /name: 'counter'/)
  assert.match(source, /counterArgs/)
  const counterArgs = buildArgs(source, 'counterArgs')
  assert.deepEqual(counterArgs({ action: 'add', name: 'Запуск', as: 'developer' }), [
    'counter', 'add', 'Запуск', '--as', 'developer',
  ])
  assert.deepEqual(counterArgs({ action: 'list' }), ['counter', 'list'])
  assert.deepEqual(counterArgs({ action: 'rename', name: 'A', to: 'B' }), [
    'counter', 'rename', 'A', 'B',
  ])
  assert.deepEqual(counterArgs({ action: 'remove', name: 'A' }), ['counter', 'remove', 'A'])
  assert.deepEqual(counterArgs({ action: 'include', name: 'A', id: 'UI-1', as: 'developer' }), [
    'counter', 'include', 'A', 'UI-1', '--as', 'developer',
  ])
  assert.deepEqual(counterArgs({ action: 'exclude', name: 'A', id: 'UI-1' }), [
    'counter', 'exclude', 'A', 'UI-1',
  ])
})
