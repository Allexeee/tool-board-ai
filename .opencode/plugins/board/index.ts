// Инструменты: board_now, board_setup, board_card, board_run, board_take,
// board_finish, board_block, board_ask, board_answer, board_review,
// board_decision, board_term.
import { Plugin } from '@opencode/plugin'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

// Внутри OpenCode process.execPath — сам opencode, а не node.
const nodeBin = /node(\.exe)?$/i.test(process.execPath) ? process.execPath : 'node'

function projectRoot(ctx) {
  const canonical = ctx.location && ctx.location.project && ctx.location.project.canonical
  if (canonical && basename(dirname(canonical)) !== '.worktrees') return canonical
  let dir = ctx.location.directory
  for (;;) {
    if (existsSync(join(dir, '.board')) && basename(dirname(dir)) !== '.worktrees') return dir
    if (existsSync(join(dir, '.git'))) {
      return basename(dirname(dir)) === '.worktrees' ? dirname(dirname(dir)) : dir
    }
    const parent = join(dir, '..')
    if (parent === dir) return dir
    dir = parent
  }
}

function resolveCli(ctx) {
  const root = projectRoot(ctx)
  const local = [
    join(root, 'tools', 'board', 'bin', 'board.ts'),
    join(root, 'bin', 'board.ts'),
  ].find((file) => existsSync(file))
  if (local) return { file: nodeBin, args: [local] }
  if (process.env.BOARD_CLI) return { file: nodeBin, args: [process.env.BOARD_CLI] }
  return { file: null, args: [], error: 'board не установлен: выполните board init' }
}

const DEPLOY_TIMEOUT_MS = 30 * 60 * 1000

async function call(ctx, args, context, options = {}) {
  const { file, args: prefix, error } = resolveCli(ctx)
  if (!file) return { content: error, isError: true }
  let env = process.env
  try {
    const session = await ctx.session.get({ sessionID: context.sessionID })
    const model = session.model
    env = {
      ...process.env,
      BOARD_MODEL_VARIANT: model.variant ?? '',
      BOARD_SESSION_MODEL: model.providerID + '/' + model.id,
    }
  } catch {}
  try {
    const { stdout } = await run(file, [...prefix, ...args, '--json'], {
      cwd: ctx.location.directory,
      timeout: options.timeout ?? 120_000,
      maxBuffer: 8 * 1024 * 1024,
      env,
      windowsHide: true,
    })
    return { content: stdout.trim() || '{}' }
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { content: 'CLI board не найден: выполните board init', isError: true }
    }
    // Код 1 — «делать нечего», 2 — «нужно решение владельца»: это не ошибки.
    const status = typeof error.code === 'number' ? error.code : null
    return {
      content: error.stdout?.trim() || error.stderr?.trim() || error.message,
      isError: status === null ? true : status >= 3,
    }
  }
}

const schema = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

function flag(args, name, value) {
  if (value === undefined || value === null || value === '') return
  args.push('--' + name, String(value))
}

// Компактные ответы для агента: CLI печатает карточку целиком, плагин — нет.
function cardRow(card) {
  const row = { id: card.id, status: card.status }
  if (card.title) row.title = card.title
  if (card.skill) row.skill = card.skill
  if (card.group) row.group = card.group
  if (card.holder) row.holder = card.holder
  return row
}

function runRow(run) {
  const row = { id: run.id, status: run.status, executor: run.executorId }
  if (run.createdAt) row.createdAt = run.createdAt
  if (run.endedAt) row.endedAt = run.endedAt
  if (Array.isArray(run.notes)) row.notes = run.notes.length
  return row
}

function compactCard(value) {
  if (Array.isArray(value)) return value.map(compactCard)
  if (!value || typeof value !== 'object') return value
  if (typeof value.id !== 'string' || typeof value.status !== 'string') return value
  const out = { id: value.id, status: value.status }
  if (value.branch) out.branch = value.branch
  if (value.position !== null && value.position !== undefined) out.position = value.position
  return out
}

function compactNow(value) {
  return stripHeavy(value)
}

// Тяжёлые поля карточки встречаются в любом вложенном месте now: approvals,
// queue, requests, executors[].cards, probableRuns[].cards[].card.
function isCard(value) {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof value.id === 'string' &&
    typeof value.status === 'string' &&
    'createdAt' in value
  )
}

function stripHeavy(value) {
  const heavy = ['body', 'acceptance', 'scope', 'steps']
  if (Array.isArray(value)) return value.map(stripHeavy)
  if (!value || typeof value !== 'object') return value
  if (isCard(value)) return cardRow(value)
  const out = {}
  for (const key of Object.keys(value)) {
    if (heavy.includes(key)) continue
    out[key] = stripHeavy(value[key])
  }
  return out
}

async function withJson(result, fn) {
  const resolved = await result
  if (!resolved || resolved.isError) return resolved
  try {
    return { ...resolved, content: JSON.stringify(fn(JSON.parse(resolved.content))) }
  } catch {
    return resolved
  }
}

function cardArgs(input) {
  const a = input.action
  if (a === 'accept') {
    const args = ['card', 'accept']
    if (input.id) args.push(input.id)
    if (input.reject === true) args.push('--reject')
    flag(args, 'reason', input.reason)
    flag(args, 'note', input.note)
    flag(args, 'as', input.as)
    flag(args, 'on-instruction', input.instruction)
    return args
  }
  if (a === 'tag') {
    const args = ['card', 'tag', input.sub]
    if (input.id) args.push(input.id)
    if (input.sub !== 'list' && input.value) args.push(input.value)
    flag(args, 'as', input.as)
    return args
  }
  if (a === 'step' || a === 'ref' || a === 'dep' || a === 'scope') {
    const args = ['card', a, input.sub]
    if (input.id) args.push(input.id)
    if (a === 'step' && input.sub === 'add') {
      if (input.text) args.push(input.text)
    } else if (a === 'step' || a === 'ref') {
      if (input.index !== undefined) args.push(String(input.index))
    }
    if (a === 'ref' && input.sub === 'add') {
      flag(args, 'kind', input.kind)
      flag(args, 'value', input.value)
      flag(args, 'title', input.title)
    }
    if (a === 'dep' && (input.sub === 'add' || input.sub === 'remove')) {
      const other = input.other ?? input.value
      if (other) args.push(String(other))
    }
    if (a === 'scope' && Array.isArray(input.paths)) {
      for (const path of input.paths) args.push(String(path))
    }
    flag(args, 'reason', input.reason)
    flag(args, 'as', input.as)
    return args
  }

  const args = ['card', input.action]
  if (a === 'add') {
    flag(args, 'group', input.group)
    flag(args, 'title', input.title)
    flag(args, 'spec', input.spec ?? input.body)
    if (Array.isArray(input.acceptance)) for (const item of input.acceptance) args.push('--acceptance', String(item))
    if (Array.isArray(input.tags)) for (const tag of input.tags) args.push('--tag', String(tag))
    if (input.importance !== undefined) args.push('--importance', String(input.importance))
    if (input.urgency !== undefined) args.push('--urgency', String(input.urgency))
    if (Array.isArray(input.scope)) for (const path of input.scope) args.push('--scope', String(path))
    if (input.needs_merge !== undefined) args.push(input.needs_merge ? '--needs-merge' : '--no-needs-merge')
    if (input.review !== undefined) args.push(input.review ? '--review' : '--no-review')
    if (input.owner_acceptance !== undefined) {
      args.push(input.owner_acceptance ? '--owner-acceptance' : '--no-owner-acceptance')
    }
    if (input.new_group) args.push('--new-group')
    flag(args, 'note', input.note)
    flag(args, 'skill', input.skill)
    flag(args, 'as', input.as)
    flag(args, 'on-instruction', input.instruction)
  } else if (a === 'list') {
    flag(args, 'phase', input.phase)
    flag(args, 'status', input.status)
    flag(args, 'skill', input.skill)
    flag(args, 'group', input.group)
    flag(args, 'holder', input.holder)
    if (input.acceptance_only) args.push('--acceptance-only')
    if (input.limit !== undefined) args.push('--limit', String(input.limit))
  } else if (a === 'show') {
    if (input.id) args.push(input.id)
    if (input.events) args.push('--events')
    if (input.limit !== undefined) args.push('--limit', String(input.limit))
  } else if (a === 'edit') {
    if (input.id) args.push(input.id)
    flag(args, 'title', input.title)
    flag(args, 'spec', input.spec ?? input.body)
    if (Array.isArray(input.acceptance)) for (const item of input.acceptance) args.push('--acceptance', String(item))
    flag(args, 'skill', input.skill)
    if (input.importance !== undefined) args.push('--importance', String(input.importance))
    if (input.urgency !== undefined) args.push('--urgency', String(input.urgency))
    if (input.needs_merge !== undefined) args.push(input.needs_merge ? '--needs-merge' : '--no-needs-merge')
    if (input.review !== undefined) args.push(input.review ? '--review' : '--no-review')
    if (input.owner_acceptance !== undefined) {
      args.push(input.owner_acceptance ? '--owner-acceptance' : '--no-owner-acceptance')
    }
    if (input.needs_confirmation !== undefined) {
      args.push(input.needs_confirmation ? '--needs-confirmation' : '--no-needs-confirmation')
    }
    if (Array.isArray(input.scope)) for (const s of input.scope) args.push('--scope', String(s))
    if (Array.isArray(input.tags)) for (const tag of input.tags) args.push('--tag', String(tag))
    if (input.clear_tags) args.push('--clear-tags')
    flag(args, 'note', input.note)
    flag(args, 'as', input.as)
    flag(args, 'on-instruction', input.instruction)
  } else if (a === 'defer' || a === 'resume') {
    if (input.id) args.push(input.id)
    if (a === 'defer') flag(args, 'note', input.note)
    flag(args, 'as', input.as)
  } else if (a === 'shape' || a === 'submit') {
    if (input.id) args.push(input.id)
    flag(args, 'from', input.from)
    if (a === 'submit' && input.no_decisions) args.push('--no-decisions')
    flag(args, 'as', input.as)
  } else if (a === 'spec-review') {
    if (input.id) args.push(input.id)
    flag(args, 'mode', input.mode)
    flag(args, 'verdict', input.verdict)
    flag(args, 'note', input.note)
    flag(args, 'as', input.as)
  } else if (a === 'amend') {
    if (input.id) args.push(input.id)
    flag(args, 'reason', input.reason)
    flag(args, 'as', input.as)
  } else if (a === 'approve' || a === 'done' || a === 'reopen') {
    if (input.id) args.push(input.id)
    if (a === 'done') flag(args, 'summary', input.summary)
    if (a === 'reopen') {
      flag(args, 'reason', input.reason)
      if (input.defect) args.push('--defect')
    }
    flag(args, 'as', input.as)
    flag(args, 'on-instruction', input.instruction)
  } else if (a === 'reject' || a === 'cancel') {
    if (input.id) args.push(input.id)
    flag(args, 'reason', input.reason)
    if (input.waive_dependents) args.push('--waive-dependents')
    flag(args, 'as', input.as)
    flag(args, 'on-instruction', input.instruction)
  } else if (a === 'freeze') {
    if (input.id) args.push(input.id)
    flag(args, 'reason', input.reason)
    flag(args, 'as', input.as)
    flag(args, 'on-instruction', input.instruction)
  } else if (a === 'unfreeze') {
    if (input.id) args.push(input.id)
    flag(args, 'as', input.as)
    flag(args, 'on-instruction', input.instruction)
  } else if (a === 'rollback') {
    if (input.id) args.push(input.id)
    flag(args, 'reason', input.reason)
    flag(args, 'as', input.as)
    flag(args, 'on-instruction', input.instruction)
  } else if (a === 'verdict') {
    if (input.id) args.push(input.id)
    flag(args, 'plan', input.plan)
    flag(args, 'acceptance', input.acceptance_result)
    if (input.done) args.push('--done')
    if (input.reopen) args.push('--reopen')
    flag(args, 'mode', input.mode)
    flag(args, 'note', input.note)
    flag(args, 'as', input.as)
    flag(args, 'on-instruction', input.instruction)
  }
  return args
}

function runArgs(input) {
  const args = ['run', input.action]
  const a = input.action
  if (a === 'start') {
    flag(args, 'cards', input.cards)
    if (input.suggest !== undefined) args.push('--suggest', String(input.suggest))
    if (input.review === true) args.push('--review')
    else if (input.review === false) args.push('--no-review')
    flag(args, 'as', input.as)
  } else if (a === 'add' || a === 'drop') {
    if (input.id) args.push(input.id)
    flag(args, 'as', input.as)
  } else if (a === 'next') {
    flag(args, 'as', input.as)
  } else if (a === 'note') {
    if (input.id) args.push(input.id)
    flag(args, 'text', input.text)
    flag(args, 'as', input.as)
  } else if (a === 'end') {
    flag(args, 'as', input.as)
    if (input.review === true) args.push('--review')
    else if (input.review === false) args.push('--no-review')
  } else if (a === 'release') {
    if (input.id) args.push(input.id)
    flag(args, 'reason', input.reason)
    flag(args, 'as', input.as)
    flag(args, 'on-instruction', input.instruction)
  }
  return args
}

function queueArgs(input) {
  const args = ['queue', input.action]
  if (input.action === 'move') {
    if (input.id) args.push(input.id)
    flag(args, 'before', input.before)
    if (input.top) args.push('--top')
    if (input.bottom) args.push('--bottom')
  }
  if (input.action === 'skip') {
    if (input.id) args.push(input.id)
    flag(args, 'reason', input.reason)
    flag(args, 'before', input.before)
    if (input.bottom) args.push('--bottom')
    flag(args, 'as', input.as)
  }
  return args
}

function backupArgs(input) {
  if (input.action === 'export') {
    const args = ['export']
    flag(args, 'format', input.format)
    flag(args, 'out', input.out)
    if (input.md) args.push('--md')
    return args
  }
  const args = ['backup']
  if (input.out) args.push(String(input.out))
  return args
}

function releaseArgs(input) {
  const args = ['release', '--as', input.as, '--on-instruction', input.instruction]
  if (input.product) args.push('--product', input.product)
  if (input.bump) args.push('--bump', input.bump)
  if (input.package) args.push('--package', input.package)
  if (input.all) args.push('--all')
  if (input.no_review) args.push('--no-review')
  flag(args, 'reason', input.reason)
  return args
}

function deployArgs(input) {
  const args = ['deploy', input.id, '--as', input.as, '--on-instruction', input.instruction]
  if (input.timeout !== undefined) args.push('--timeout', String(input.timeout))
  return args
}

function productArgs(input) {
  const args = ['product', input.action]
  if (input.action === 'add') {
    if (input.id) args.push(input.id)
    flag(args, 'path', input.path)
    flag(args, 'version-file', input.version_file)
    flag(args, 'tag-prefix', input.tag_prefix)
    flag(args, 'deploy', input.deploy)
  } else if (input.action === 'remove') {
    if (input.id) args.push(input.id)
  }
  return args
}

function finishArgs(input) {
  const args = ['finish', input.id, '--summary', input.summary, '--as', input.as]
  if (input.no_review) args.push('--no-review')
  flag(args, 'on-instruction', input.instruction)
  if (input.no_merge) args.push('--no-merge')
  flag(args, 'merge-commit', input.merge_commit)
  return args
}

function ideaArgs(input) {
  const args = ['idea', input.action]
  const a = input.action
  if (a === 'add') {
    if (input.text) args.push(String(input.text))
    flag(args, 'title', input.title)
    flag(args, 'as', input.as)
  } else if (a === 'edit') {
    if (input.id) args.push(input.id)
    flag(args, 'text', input.text)
    flag(args, 'title', input.title)
    flag(args, 'as', input.as)
  } else if (a === 'drop') {
    if (input.id) args.push(input.id)
    flag(args, 'as', input.as)
  }
  return args
}

function acceptanceArgs(input) {
  const args = ['acceptance', input.action]
  if (input.action === 'check') {
    if (input.id) args.push(input.id)
    return args
  }
  if (input.action === 'rule') {
    if (input.sub) args.push(input.sub)
    if (input.name) args.push(input.name)
    for (const key of [
      'include_group',
      'include_tag',
      'include_skill',
      'include_path',
      'exclude_group',
      'exclude_tag',
      'exclude_skill',
      'exclude_path',
    ]) {
      const values = input[key]
      if (Array.isArray(values)) {
        for (const value of values) args.push(`--${key.replace('_', '-')}`, String(value))
      }
    }
  }
  return args
}

function tagArgs(input) {
  const args = ['tag', input.action]
  const a = input.action
  if (a === 'add') {
    if (input.name) args.push(String(input.name))
    flag(args, 'description', input.description)
  } else if (a === 'rename') {
    if (input.name) args.push(String(input.name))
    if (input.to) args.push(String(input.to))
  } else if (a === 'remove') {
    if (input.name) args.push(String(input.name))
  }
  flag(args, 'as', input.as)
  return args
}

function counterArgs(input) {
  const args = ['counter', input.action]
  const a = input.action
  if (a === 'add' || a === 'remove') {
    if (input.name) args.push(String(input.name))
  } else if (a === 'rename') {
    if (input.name) args.push(String(input.name))
    if (input.to) args.push(String(input.to))
  } else if (a === 'include' || a === 'exclude') {
    if (input.name) args.push(String(input.name))
    if (input.id) args.push(String(input.id))
  }
  flag(args, 'as', input.as)
  return args
}

function reviewArgs(input) {
  const args = ['review', input.action]
  const a = input.action
  if (a === 'submit') {
    if (input.id) args.push(input.id)
    flag(args, 'plan', input.plan)
    flag(args, 'acceptance', input.acceptance)
    flag(args, 'verdict', input.verdict)
    flag(args, 'mode', input.mode)
    flag(args, 'note', input.note)
    flag(args, 'reviewer', input.reviewer)
    flag(args, 'findings', input.findings)
    flag(args, 'as', input.as)
    flag(args, 'on-instruction', input.instruction)
  } else if (a === 'finding') {
    if (input.id) args.push(input.id)
    flag(args, 'severity', input.severity)
    flag(args, 'text', input.text)
    flag(args, 'reviewer', input.reviewer)
  } else if (a === 'waive') {
    if (input.id) args.push(input.id)
    flag(args, 'reason', input.reason)
    flag(args, 'as', input.as)
    flag(args, 'on-instruction', input.instruction)
  } else if (a === 'package') {
    flag(args, 'since', input.since)
    flag(args, 'path', input.path)
    flag(args, 'package', input.package)
    if (input.all) args.push('--all')
    flag(args, 'verdict', input.verdict)
    flag(args, 'note', input.note)
    flag(args, 'reviewer', input.reviewer)
    flag(args, 'findings', input.findings)
    flag(args, 'as', input.as)
    flag(args, 'on-instruction', input.instruction)
  }
  return args
}

function decisionArgs(input) {
  const args = ['decision', input.action]
  const a = input.action
  if (a === 'add') {
    if (input.id) args.push(input.id)
    if (input.text) args.push(input.text)
    flag(args, 'kind', input.kind)
    flag(args, 'as', input.as)
  } else if (a === 'supersede') {
    if (input.id) args.push(input.id)
    flag(args, 'by', input.by)
    flag(args, 'reason', input.reason)
    flag(args, 'as', input.as)
  } else if (a === 'obsolete') {
    if (input.id) args.push(input.id)
    flag(args, 'reason', input.reason)
    flag(args, 'as', input.as)
  }
  return args
}

function termArgs(input) {
  const args = ['term', input.action]
  const a = input.action
  if (a === 'add') {
    if (input.term) args.push(input.term)
    if (input.definition) args.push(input.definition)
    flag(args, 'example', input.example)
    flag(args, 'as', input.as)
  } else if (a === 'show') {
    if (input.term) args.push(input.term)
  }
  return args
}

export default Plugin.define({
  id: 'board',
  async setup(ctx) {
    // Брейншторм — часть работы по доске; строка в системном промпте не зависит
    // от того, загрузился ли навык, и от содержимого AGENTS.md.
    const boardConnected = existsSync(join(projectRoot(ctx), '.board', 'board.db'))
    await ctx.session.hook('context', (event) => {
      if (!boardConnected) return
      if (boardConnected) {
        event.system.push({
          type: 'text',
          text: 'В проекте подключена доска карточек. Правила — в AGENTS.md. Не говори, что не знаком с доской: сначала посмотри её состояние через board_now 1 с --as <исполнитель>. Владельцу — HTML-бэклог. В чат — простой язык без команд и внутренних параметров.',
        })
      }
      event.system.push({
        type: 'text',
        text: 'Перед любой работой по доске используй brainstorming; в этом проекте его spec пишется в карточку. Разговор без глагола работы карточек не создаёт.',
      })
      event.system.push({
        type: 'text',
        text: 'Отчёт по ходу работы обязателен: каждое событие — отдельным сообщением сразу после него, до следующего вызова инструмента; финальный ответ эти сообщения не заменяет. «Начинаю RUN-N» — на старте забега, затем по строке на карточку: «- {ID} — {заголовок}. Кратко, что будет сделано». Взял карточку — «Беру в работу {ID}. Сделаю: …» кратко, человеческим языком; если запрос пришёл во время работы — «Понял. Вношу … в карточку {Y}. Сейчас продолжаю {X}. {Y} будет в этом забеге / не будет». После finish — «Сделал {ID}: …»; для последней карточки забега — только «Сделал». Первая карточка забега — без «Сделал» до её завершения. Итог забега: «Завершил {RUN}.»; затем «Что сделано:» и короткий список человеческим языком — что нового и что изменилось, только важное для человека; затем «Решения, которые я принял сам:» и список решений агента (если решений нет — «Решений не принимал»); затем одно предложение действия: «Предлагаю дальше: …» и «Утверждаешь? Тогда …»; без утверждения владельца ничего не запускай (есть приёмка → ответить по задачам; иначе непустая очередь → следующий ран со списком ID). Ревью после run end автоматическое — отдельно его не предлагай. Зелёные тесты, doctor, typecheck и номера коммитов в чат не пиши — только если упало. Пользователю не показывай команды, флаги, ID настроек и внутренние параметры: только простой язык; команды выполняй сам и пересказывай результат.',
      })
      event.system.push({
        type: 'text',
        text: 'После board upgrade или board init --refresh перескажи блок «Что нового» в чате человеческим языком: 3–5 пунктов, без флагов и CLI-жаргона. Если изменений нет — так и скажи. Затем одно действие: предложи board_adopt (он же board adopt --check), если проект ещё не приводили в порядок. adopt --check ничего не создаёт: покажи план, получи согласие и примени его обычными командами; повторный --check показывает остаток.',
      })
      event.system.push({
        type: 'text',
        text: 'Правка владельца к уже сделанной работе — это та же карточка: верни её в работу из review/acceptance или измени spec, но не заводи новую. Новая карточка — только для отдельной задачи.',
      })
    })

    await ctx.tool.transform((editor) => {
      editor.namespace({ name: 'board', description: 'Доска карточек board' })

      editor.add({
        name: 'now',
        description: 'Доска: задачи агента (вкладки 1–3), очередь и забеги; владельцу — HTML-бэклог',
        input: schema({ tab: { type: 'string' }, as: { type: 'string' }, mine: { type: 'boolean' } }),
        execute: (input, context) => {
          const tab = input.tab ?? '1'
          if (tab === '0') {
            return {
              content: 'now 0 больше не для владельца: владельцу — HTML-бэклог',
              isError: true,
            }
          }
          if ((tab === '1' || tab === '2') && !input.as) {
            return {
              content: 'для now 1 и 2 нужен --as <исполнитель>',
              isError: true,
            }
          }
          const args = [tab]
          if (input.mine) args.push('--mine')
          flag(args, 'as', input.as)
          return withJson(call(ctx, ['now', ...args], context), compactNow)
        },
      })

      editor.add({
        name: 'setup',
        description: 'Настройки доски: show|defaults|profile|reviewer-model|spec-review|max-spec|large-spec|run-review|package-path; model_variant/session_model — вместе с profile',
        input: schema({
          action: { type: 'string' },
          value: { type: 'string' },
          model_variant: { type: 'string', description: 'Вариант модели для profile auto' },
          session_model: { type: 'string', description: 'Модель сессии для profile auto' },
        }),
        execute: (input, context) => {
          const action = input.action ?? 'show'
          if (action === 'show') return call(ctx, ['setup', '--show'], context)
          if (action === 'defaults') return call(ctx, ['setup', '--defaults'], context)
          const value = input.value
          if (!value) return { content: 'для ' + action + ' нужен value', isError: true }
          const extra = []
          if (input.model_variant) extra.push('--model-variant', input.model_variant)
          if (input.session_model) extra.push('--session-model', input.session_model)
          if (['profile', 'reviewer-model', 'spec-review', 'max-spec', 'large-spec', 'branch-main', 'branch-dev', 'sync', 'backlog-path', 'backlog-refresh', 'run-review', 'package-path'].includes(action)) {
            return call(ctx, ['setup', '--' + action, value, ...extra], context)
          }
          if (action === 'review-after-run' || action === 'no-review-after-run' || action === 'backlog-auto' || action === 'no-backlog-auto') {
            return call(ctx, ['setup', '--' + action], context)
          }
          return { content: 'неизвестное действие setup: ' + action, isError: true }
        },
      })

      editor.add({
        name: 'adopt',
        description: 'Доска: план обновления проекта (adopt --check), ничего не создаёт',
        input: schema({}),
        execute: (_input, context) => call(ctx, ['adopt', '--check'], context),
      })

      editor.add({
        name: 'card',
        description: 'Карточки: add|list|show|edit|shape|submit|spec-review|approve|amend|reject|done|cancel|reopen|freeze|unfreeze|rollback|verdict|step|ref|dep|scope|tag|defer|resume',
        input: schema({
          action: { type: 'string' },
          sub: { type: 'string', description: 'Подкоманда для step/ref/dep/scope/tag: add|done|remove|list' },
          id: { type: 'string' },
          group: { type: 'string' },
          holder: { type: 'string', description: 'list: фильтр по держателю' },
          acceptance_only: { type: 'boolean', description: 'list: только ждущие приёмки' },
          limit: { type: 'number', description: 'list/show: лимит строк или событий' },
          events: { type: 'boolean', description: 'show: полный журнал событий' },
          other: { type: 'string', description: 'Вторая карточка для dep' },
          text: { type: 'string', description: 'Текст шага' },
          index: { type: 'number', description: 'Номер шага или ссылки' },
          kind: { type: 'string', description: 'Вид ссылки: link|doc|spec' },
          value: { type: 'string', description: 'Значение ссылки или тег' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Пути для scope add' },
          title: { type: 'string' },
          body: { type: 'string' },
          spec: { type: 'string' },
          acceptance: { type: 'array', items: { type: 'string' } },
          acceptance_result: { type: 'string', description: 'verdict: done|failed' },
          skill: { type: 'string' },
          summary: { type: 'string' },
          reason: { type: 'string' },
          note: { type: 'string' },
          from: { type: 'string' },
          as: { type: 'string' },
          instruction: {
            type: 'string',
            description: 'Поручение владельца для owner-действия: его формулировка',
          },
          importance: { type: 'number' },
          urgency: { type: 'number' },
          needs_merge: { type: 'boolean' },
          review: { type: 'boolean' },
          owner_acceptance: { type: 'boolean' },
          needs_confirmation: { type: 'boolean' },
          reject: { type: 'boolean' },
          no_decisions: { type: 'boolean', description: 'submit: решений владельца нет' },
          scope: { type: 'array', items: { type: 'string' } },
          tags: { type: 'array', items: { type: 'string' } },
          clear_tags: { type: 'boolean' },
          new_group: { type: 'boolean', description: 'Префикс — новая область проекта' },
          waive_dependents: { type: 'boolean' },
          done: { type: 'boolean' },
          reopen: { type: 'boolean' },
          defect: { type: 'boolean', description: 'reopen done: карточка закрыта ошибочно' },
          mode: { type: 'string' },
          verdict: { type: 'string' },
          plan: { type: 'string' },
          phase: { type: 'string' },
          status: { type: 'string' },
        }, ['action']),
        execute: (input, context) => {
          if (input.action === 'add' && !input.skill) {
            return { content: 'нужен skill: укажите навык карточки (dev, frontend, …)', isError: true }
          }
          const readOnly =
            input.action === 'list' ||
            input.action === 'show' ||
            (input.action === 'tag' && input.sub === 'list') ||
            (['step', 'ref', 'dep'].includes(input.action) && input.sub === 'list')
          if (!readOnly && !input.as) {
            return { content: 'нужен as: <исполнитель>', isError: true }
          }
          if (!readOnly && input.as === 'owner') {
            return {
              content: 'плагин не действует от имени владельца: укажите исполнителя и поручение',
              isError: true,
            }
          }
          const ownerActions = ['approve', 'reject', 'accept', 'done']
          if (ownerActions.includes(input.action) && !input.instruction) {
            return {
              content: 'нужно поручение владельца: передайте instruction с его формулировкой',
              isError: true,
            }
          }
          if (
            (input.action === 'add' || input.action === 'edit') &&
            input.review === false &&
            input.needs_merge !== false &&
            !input.instruction
          ) {
            return {
              content: 'снятие ревью — действие владельца: передайте instruction с его формулировкой',
              isError: true,
            }
          }
          if (['step', 'ref', 'dep', 'scope', 'tag'].includes(input.action) && !input.sub) {
            return { content: 'нужен sub: add|done|remove|list', isError: true }
          }
          // shape со spec/acceptance/scope: сначала разбор, затем edit — одним действием.
          if (
            input.action === 'shape' &&
            (input.spec || Array.isArray(input.acceptance) || Array.isArray(input.scope))
          ) {
            return (async () => {
              const shaped = await call(ctx, cardArgs(input), context)
              if (shaped.isError) return shaped
              const edit = ['card', 'edit']
              if (input.id) edit.push(input.id)
              flag(edit, 'spec', input.spec)
              if (Array.isArray(input.acceptance)) {
                for (const item of input.acceptance) edit.push('--acceptance', String(item))
              }
              if (Array.isArray(input.scope)) {
                for (const path of input.scope) edit.push('--scope', String(path))
              }
              flag(edit, 'as', input.as)
              return call(ctx, edit, context)
            })()
          }
          const result = call(ctx, cardArgs(input), context)
          if (input.action === 'show') return result
          if (input.action === 'list') {
            return withJson(result, (value) => (Array.isArray(value) ? value.map(cardRow) : value))
          }
          return withJson(result, compactCard)
        },
      })

      editor.add({
        name: 'run',
        description: 'Забег: start|add|drop|next|note|end|release|list',
        input: schema({
          action: { type: 'string' },
          id: { type: 'string' },
          cards: { type: 'string' },
          text: { type: 'string', description: 'Итоги прохода для run note' },
          suggest: { type: 'number' },
          reason: { type: 'string' },
          review: {
            type: 'boolean',
            description: 'Не указывайте, чтобы взять настройку доски; true/false перекрывают её для этого забега',
          },
          as: { type: 'string' },
          instruction: {
            type: 'string',
            description: 'Поручение владельца для снятия забега',
          },
        }, ['action']),
        execute: (input, context) => {
          if (input.action === 'release') {
            if (!input.as || input.as === 'owner') {
              return {
                content: 'снятие забега — действие владельца: укажите исполнителя и поручение',
                isError: true,
              }
            }
            if (!input.instruction) {
              return {
                content: 'нужно поручение владельца: передайте instruction с его формулировкой',
                isError: true,
              }
            }
          }
          const result = call(ctx, runArgs(input), context)
          if (input.action === 'list') {
            return withJson(result, (value) => (Array.isArray(value) ? value.map(runRow) : value))
          }
          return result
        },
      })

      editor.add({
        name: 'queue',
        description: 'Очередь: move|reorder|skip',
        input: schema({
          action: { type: 'string' },
          id: { type: 'string' },
          before: { type: 'string' },
          top: { type: 'boolean' },
          bottom: { type: 'boolean' },
          reason: { type: 'string' },
          as: { type: 'string' },
        }, ['action']),
        execute: (input, context) => call(ctx, queueArgs(input), context),
      })

      editor.add({
        name: 'product',
        description: 'Продукты: add|list|remove',
        input: schema({
          action: { type: 'string' },
          id: { type: 'string' },
          path: { type: 'string' },
          version_file: { type: 'string' },
          tag_prefix: { type: 'string' },
          deploy: { type: 'string' },
        }, ['action']),
        execute: (input, context) => call(ctx, productArgs(input), context),
      })

      editor.add({
        name: 'touch',
        description: 'Продлить lease карточки в работе',
        input: schema({ id: { type: 'string' }, as: { type: 'string' } }, ['id', 'as']),
        execute: (input, context) =>
          call(ctx, ['touch', input.id, ...(input.as ? ['--as', input.as] : [])], context),
      })

      editor.add({
        name: 'doctor',
        description: 'Проверка целостности доски',
        input: schema({}),
        execute: (_input, context) => call(ctx, ['doctor'], context),
      })

      editor.add({
        name: 'backup',
        description: 'Бэкап базы доски или экспорт карточек: backup|export',
        input: schema({
          action: { type: 'string' },
          format: { type: 'string' },
          out: { type: 'string' },
          md: { type: 'boolean' },
        }),
        execute: (input, context) => call(ctx, backupArgs(input), context),
      })

      editor.add({
        name: 'bump',
        description: 'Поднять версию проекта: patch|minor|major',
        input: schema({ kind: { type: 'string' } }, ['kind']),
        execute: (input, context) => {
          if (!['patch', 'minor', 'major'].includes(input.kind)) {
            return { content: 'kind: patch|minor|major', isError: true }
          }
          return call(ctx, ['bump', input.kind], context)
        },
      })

      editor.add({
        name: 'sync',
        description: 'Синхронизация базы через приватный git: push|pull (автосинк: pull на старте, push после команд; pending и конфликты видны в doctor/now)',
        input: schema({ action: { type: 'string' } }, ['action']),
        execute: (input, context) => {
          if (!['push', 'pull'].includes(input.action)) {
            return { content: 'action: push|pull', isError: true }
          }
          return call(ctx, ['sync', input.action], context)
        },
      })

      editor.add({
        name: 'release',
        description: 'Релиз: dev в main или продукт, по поручению владельца',
        input: schema({
          as: { type: 'string', description: 'Исполнитель, который выпускает релиз' },
          instruction: { type: 'string', description: 'Формулировка поручения владельца' },
          product: { type: 'string', description: 'Id продукта из products.json' },
          bump: { type: 'string', description: 'patch|minor|major для версии продукта' },
          package: { type: 'string', description: 'Пакет релиза: исполнитель или навык; можно список через запятую' },
          all: { type: 'boolean', description: 'Выпустить весь dev, включая коммиты вне карточек' },
          no_review: { type: 'boolean', description: 'Выпустить без пакетного ревью' },
          reason: { type: 'string', description: 'Причина отказа от ревью' },
        }, ['as', 'instruction']),
        execute: (input, context) => {
          if (input.as === 'owner') {
            return {
              content: 'плагин не действует от имени владельца: укажите исполнителя и поручение',
              isError: true,
            }
          }
          const args = releaseArgs(input)
          return call(ctx, args, context)
        },
      })

      editor.add({
        name: 'deploy',
        description: 'Деплой продукта из последнего тега, по поручению владельца',
        input: schema({
          id: { type: 'string', description: 'Id продукта из products.json' },
          as: { type: 'string', description: 'Исполнитель, который выкатывает' },
          instruction: { type: 'string', description: 'Формулировка поручения владельца' },
          timeout: { type: 'number', description: 'Таймаут команды в секундах (0 — без таймаута; по умолчанию 900; плагин ограничивает вызов 30 минутами)' },
        }, ['id', 'as', 'instruction']),
        execute: (input, context) => {
          if (input.as === 'owner') {
            return {
              content: 'плагин не действует от имени владельца: укажите исполнителя и поручение',
              isError: true,
            }
          }
          return call(ctx, deployArgs(input), context, { timeout: DEPLOY_TIMEOUT_MS })
        },
      })

      editor.add({
        name: 'group',
        description: 'Области проекта: список префиксов',
        input: schema({ action: { type: 'string' } }),
        execute: (input, context) => call(ctx, ['group', input.action ?? 'list'], context),
      })

      editor.add({
        name: 'take',
        description: 'Взять карточку в работу',
        input: schema({ id: { type: 'string' }, as: { type: 'string' } }, ['id']),
        execute: (input, context) =>
          call(ctx, ['take', input.id, ...(input.as ? ['--as', input.as] : [])], context),
      })

      editor.add({
        name: 'finish',
        description: 'Сдать карточку с отчётом',
        input: schema({
          id: { type: 'string' },
          summary: { type: 'string' },
          as: { type: 'string' },
          no_review: { type: 'boolean', description: 'Сдать без ревью по поручению владельца' },
          instruction: { type: 'string', description: 'Формулировка поручения владельца' },
          no_merge: { type: 'boolean', description: 'Не мержить: merge-коммит уже в dev' },
          merge_commit: { type: 'string', description: 'Merge-коммит для аварийного finish' },
        }, ['id', 'summary', 'as']),
        execute: (input, context) => {
          if (input.as === 'owner') {
            return {
              content: 'плагин не действует от имени владельца: укажите исполнителя и поручение',
              isError: true,
            }
          }
          if (input.no_review && !input.instruction) {
            return {
              content: 'сдача без ревью — действие владельца: передайте instruction с его формулировкой',
              isError: true,
            }
          }
          const args = finishArgs(input)
          return call(ctx, args, context)
        },
      })

      editor.add({
        name: 'block',
        description: 'Поставить карточку ждать ответа (question) или внешнего события (reason)',
        input: schema(
          {
            id: { type: 'string' },
            question: { type: 'boolean', description: 'Ждать ответа на открытый вопрос' },
            reason: { type: 'string', description: 'Внешняя причина ожидания' },
            as: { type: 'string' },
          },
          ['id'],
        ),
        execute: (input, context) => {
          if (input.question !== true && !input.reason) {
            return {
              content: 'укажите question (ждём ответ) или reason (внешнее событие)',
              isError: true,
            }
          }
          return call(ctx, [
            'block',
            input.id,
            ...(input.question ? ['--question'] : []),
            ...(input.reason ? ['--reason', input.reason] : []),
            ...(input.as ? ['--as', input.as] : []),
          ], context)
        },
      })

      editor.add({
        name: 'unblock',
        description: 'Снять внешнее ожидание карточки',
        input: schema({ id: { type: 'string' }, as: { type: 'string' } }, ['id']),
        execute: (input, context) =>
          call(ctx, [
            'unblock',
            input.id,
            ...(input.as ? ['--as', input.as] : []),
          ], context),
      })

      editor.add({
        name: 'ask',
        description: 'Задать вопрос владельцу по карточке',
        input: schema(
          { id: { type: 'string' }, text: { type: 'string' }, as: { type: 'string' }, block: { type: 'boolean' } },
          ['id', 'text'],
        ),
        execute: (input, context) =>
          call(ctx, [
            'ask',
            input.id,
            input.text,
            ...(input.block ? ['--block'] : []),
            ...(input.as ? ['--as', input.as] : []),
          ], context),
      })

      editor.add({
        name: 'answer',
        description: 'Ответить на вопрос по карточке',
        input: schema(
          { id: { type: 'string' }, text: { type: 'string' }, as: { type: 'string' }, question: { type: 'number' } },
          ['id', 'text'],
        ),
        execute: (input, context) =>
          call(ctx, [
            'answer',
            input.id,
            input.text,
            ...(input.question !== undefined ? ['--question', String(input.question)] : []),
            ...(input.as ? ['--as', input.as] : []),
          ], context),
      })

      editor.add({
        name: 'review',
        description: 'Ревью: list|package|submit|finding|waive',
        input: schema({
          action: { type: 'string' },
          id: { type: 'string' },
          verdict: { type: 'string' },
          note: { type: 'string' },
          reviewer: { type: 'string' },
          severity: { type: 'string' },
          text: { type: 'string' },
          findings: { type: 'string' },
          plan: { type: 'string' },
          acceptance: { type: 'string' },
          reason: { type: 'string' },
          since: { type: 'string' },
          path: { type: 'string' },
          package: { type: 'string', description: 'Пакет релиза для ревью; можно список через запятую' },
          all: { type: 'boolean', description: 'Ревью всех пакетов' },
          as: { type: 'string' },
          instruction: {
            type: 'string',
            description: 'Поручение владельца для waive или вердикта от его имени',
          },
          mode: { type: 'string' },
        }, ['action']),
        execute: (input, context) => {
          if (
            ['submit', 'finding', 'waive', 'package'].includes(input.action) &&
            input.as === 'owner'
          ) {
            return {
              content: 'плагин не действует от имени владельца: укажите исполнителя и поручение',
              isError: true,
            }
          }
          if (input.action === 'waive') {
            if (!input.as) return { content: 'нужен as: <исполнитель>', isError: true }
            if (!input.instruction) {
              return {
                content: 'снятие ревью — действие владельца: передайте instruction с его формулировкой',
                isError: true,
              }
            }
          }
          if (
            ['submit', 'finding', 'package'].includes(input.action) &&
            !input.as
          ) {
            return { content: 'нужен as: <исполнитель>', isError: true }
          }
          if (
            (input.action === 'submit' || input.action === 'package') &&
            input.reviewer === 'owner' &&
            !input.instruction
          ) {
            return {
              content: 'вердикт от имени владельца требует instruction с его формулировкой',
              isError: true,
            }
          }
          return call(ctx, reviewArgs(input), context)
        },
      })

      editor.add({
        name: 'idea',
        description: 'Идеи: add|list|edit|drop',
        input: schema({
          action: { type: 'string' },
          id: { type: 'string' },
          text: { type: 'string' },
          title: { type: 'string' },
          as: { type: 'string' },
        }, ['action']),
        execute: (input, context) => call(ctx, ideaArgs(input), context),
      })

      editor.add({
        name: 'tag',
        description: 'Реестр тегов: add|list|rename|remove',
        input: schema({
          action: { type: 'string' },
          name: { type: 'string' },
          to: { type: 'string' },
          description: { type: 'string' },
          as: { type: 'string' },
        }, ['action']),
        execute: (input, context) => call(ctx, tagArgs(input), context),
      })

      editor.add({
        name: 'counter',
        description: 'Счётчики карточек: add|list|rename|remove|include|exclude',
        input: schema({
          action: { type: 'string' },
          name: { type: 'string' },
          to: { type: 'string' },
          id: { type: 'string' },
          as: { type: 'string' },
        }, ['action']),
        execute: (input, context) => call(ctx, counterArgs(input), context),
      })

      editor.add({
        name: 'acceptance',
        description: 'Приёмка владельцем: rule|check',
        input: schema({
          action: { type: 'string' },
          sub: { type: 'string', description: 'rule: add|list|remove' },
          id: { type: 'string' },
          name: { type: 'string' },
          include_group: { type: 'array', items: { type: 'string' } },
          include_tag: { type: 'array', items: { type: 'string' } },
          include_skill: { type: 'array', items: { type: 'string' } },
          include_path: { type: 'array', items: { type: 'string' } },
          exclude_group: { type: 'array', items: { type: 'string' } },
          exclude_tag: { type: 'array', items: { type: 'string' } },
          exclude_skill: { type: 'array', items: { type: 'string' } },
          exclude_path: { type: 'array', items: { type: 'string' } },
        }, ['action']),
        execute: (input, context) => call(ctx, acceptanceArgs(input), context),
      })

      editor.add({
        name: 'decision',
        description: 'Решения и допущения: add|list|supersede|obsolete',
        input: schema({
          action: { type: 'string' },
          id: { type: 'string' },
          text: { type: 'string' },
          kind: { type: 'string' },
          by: { type: 'string' },
          reason: { type: 'string' },
          as: { type: 'string' },
        }, ['action']),
        execute: (input, context) => call(ctx, decisionArgs(input), context),
      })

      editor.add({
        name: 'term',
        description: 'Терминология: add|list|show',
        input: schema({
          action: { type: 'string' },
          term: { type: 'string' },
          definition: { type: 'string' },
          example: { type: 'string' },
          as: { type: 'string' },
        }, ['action']),
        execute: (input, context) => call(ctx, termArgs(input), context),
      })
    })
  },
})
