#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, boolFlag } from '../src/cli/args.ts'
import { isReadOnlyCommand } from '../src/cli/flush-policy.ts'
import { setJsonMode } from '../src/cli/output.ts'
import { UserError } from '../src/cli/errors.ts'
import { findLocalBoardCli, findProjectRootForCli } from '../src/core/git.ts'

const VERSION = (JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version?: string }).version ?? '0.0.0'

const HELP = `board — доска карточек для людей и агентов

  init [каталог] [--yes] [--refresh]
                          создать .board/board.db и docs/board/; --refresh
                          перезаписывает сгенерированные .opencode-файлы
  upgrade <ref>|--latest [--allow-downgrade]
                          переключить tools/board на другую версию
  adopt --check           план обновления проекта; ничего не создаёт
  setup                   мастер настроек: --show, --review-after-run,
                          --no-review-after-run

  executor add|list|edit|remove
  group list|add|rename     области проекта (префиксы карточек)
  card add|list|show|edit  карточки
  card shape|submit|spec-review|approve|amend|reject|verdict
  card done|cancel|reopen|freeze|unfreeze|rollback|defer|resume
  card scope add <ID> <path>
  card step add|done|remove|list
  card ref add|remove|list
  card dep add|remove|list
  queue move|reorder|skip
  run start|add|drop|next|end|release|note|list
  take / finish / touch
  block [--question | --reason "..."] / unblock
  ask / answer
  decision add|list|supersede|obsolete
  term add|list|show
  command list
  review list|package|finding|submit|waive|shell
  acceptance rule add|list|remove / check   правила приёмки владельцем
  idea add|list|edit|drop   идеи: карточки вне очереди, мержа и ревью
  tag add|list|rename|remove  реестр тегов карточек
  counter add|list|rename|remove|include|exclude  счётчики карточек
  now [1|2|3] [--as <id>]  задачи агента и очередь; владельцу — HTML-бэклог
  release [--product <id> [--bump patch|minor|major]] [--package <executor|skill>] [--no-review --reason "..."] / now / doctor / backup / export / sync
  deploy <product> [--timeout <sec>]  выкатить последний тег продукта по поручению владельца
  product add|list|remove   продукты: папки, версия, тег
  bump patch|minor|major  поднять версию проекта и CHANGELOG
  backlog [--out <path.html>] [--open]  HTML-бэклог; --open — в браузере

  --json                  машинный вывод
  --version               версия инструмента
  --as <id>               кто действует (журнал и проверки)
  --on-instruction "..."  формулировка поручения владельца для owner-действий
  --scope <path>          файлы, которые карточке разрешено менять
  --acceptance "..."      критерий приёмки (можно несколько)
  --tag <tag>             тег карточки из реестра (board tag list; можно несколько)
  --review / --no-review  обязательное ревью после finish
  --importance 1..5       важность
  --urgency 1..5          срочность

  «board card add --help» и подобные печатают справку по подкоманде.

  коды выхода: 0 — успех, 1 — делать нечего, 2 — нужно решение, 3 — ошибка ввода
`

const COMMAND_HELP: Record<string, string> = {
  adopt:
    'board adopt --check [--model-variant low|default|high|max] [--session-model provider/model] — план обновления: области, теги, профиль, приёмка, исполнители, бэклог и задачи из docs/inbox. Ничего не создаёт.',
  'card add':
    'board card add [--group <P>] --title "<тип: заголовок>" --skill <s> [--new-group] [--spec "..."] [--acceptance "..."] [--tag new] [--importance 1..5] [--urgency 1..5] [--scope <path>] [--review|--no-review --reason "..." --on-instruction "..."] [--no-needs-merge] --as <id>',
  'card edit':
    'board card edit <ID> --as <id> [--title ...] [--spec ...] [--acceptance ...] [--scope <path>] [--importance 1..5] [--urgency 1..5] [--review|--no-review --on-instruction "..."] [--needs-merge|--no-needs-merge] [--owner-acceptance|--no-owner-acceptance] [--needs-confirmation|--no-needs-confirmation] [--tag ...|--clear-tags]',
  'card shape': 'board card shape <ID> --as <исполнитель> [--from card.json]',
  'card submit': 'board card submit <ID> --as <исполнитель> [--no-decisions]',
  'card spec-review':
    'board card spec-review <ID> --as <ревьюер> --mode self|subagent --verdict done|reopen --note "..."',
  'card approve': 'board card approve <ID> --as <id> --on-instruction "..."',
  'card reopen': 'board card reopen <ID> --as <id> --reason "..."',
  'card rollback': 'board card rollback <ID> --as <id> --reason "..." [--on-instruction "..."]',
  'card cancel': 'board card cancel <ID> --as <id> --reason "..." [--waive-dependents]',
  'card step': 'board card step add <ID> "текст" --as <id> | done <ID> <n> --as <id> | remove <ID> <n> --as <id> | list <ID>',
  'card scope': 'board card scope add <ID> <path> [<path>...] --as <исполнитель>',
  'take': 'board take <ID> --as <исполнитель>',
  'block': 'board block <ID> --as <исполнитель> (--question | --reason "внешнее событие")',
  'unblock': 'board unblock <ID> --as <исполнитель>',
  'finish': 'board finish <ID> --as <исполнитель> --summary "..." [--no-merge] [--merge-commit <sha>] [--no-review --on-instruction "..."]',
  'run start': 'board run start --as <исполнитель> (--cards ID,ID | --suggest 1|2|3)',
  'run release': 'board run release <RUN> --as <id> --on-instruction "..." --reason "..."',
  'run note': 'board run note <RUN> --text "..." --as <исполнитель>',
  'queue move': 'board queue move <ID> --before <ID> | --top | --bottom',
  'queue skip': 'board queue skip <ID> --reason "..." [--before <ID> | --bottom] --as <исполнитель>',
  'group add': 'board group add <PREFIX> [--name <название>] [--as <id>]',
  'group rename':
    'board group rename <OLD> <NEW> [--merge] [--name <название>] [--dry-run] [--as <id>]',
  'review submit':
    'board review submit <ID> --plan done|failed [--acceptance done|failed] --verdict done|reopen --reviewer <id> --as <id> --note "..."',
  'review package':
    'board review package [--since <ref>] [--path <dir>] [--package <name[,name]> | --all] [--verdict done|reopen --reviewer <id> --as <id> --note "..." --findings findings.json]',
  'review waive': 'board review waive <ID> --as <id> --on-instruction "..." --reason "..."',
  'idea add': 'board idea add "текст" [--title "..."] [--as <id>]',
  'idea list': 'board idea list [--json]',
  'idea edit': 'board idea edit <ID> [--text "..."] [--title "..."] [--as <id>]',
  'idea drop': 'board idea drop <ID> [--as <id>]',
  'tag add': 'board tag add <name> [--description "..."] [--as <id>]',
  'tag list': 'board tag list [--json]',
  'tag rename': 'board tag rename <old> <new> [--as <id>]',
  'tag remove': 'board tag remove <name> [--as <id>]',
  'counter add': 'board counter add <name> [--as <id>]',
  'counter list': 'board counter list [--json]',
  'counter rename': 'board counter rename <old> <new> [--as <id>]',
  'counter remove': 'board counter remove <name> [--as <id>]',
  'counter include': 'board counter include <name> <ID> [--as <id>]',
  'counter exclude': 'board counter exclude <name> <ID> [--as <id>]',
  'now': 'board now [1|2|3] [--as <id>] — задачи агента; 1–2 требуют --as, 3 без актора; владельцу — HTML-бэклог',
  'card accept': 'board card accept <ID> --as <id> --on-instruction "..." [--note "..."] | --reject --reason "..."',
  'executor add': 'board executor add <id> --kind agent|human --skills <s> --as <id> --on-instruction "..."',
  'executor edit': 'board executor edit <id> --as <id> --on-instruction "..." [--skills ...] [--run-size 1..3]',
  'executor remove': 'board executor remove <id> --as <id> --on-instruction "..."',
  'acceptance rule':
    'board acceptance rule add <name> [--include-group G] [--include-tag T] [--include-skill S] [--include-path P] [--exclude-tag T] ... | list | remove <name>',
  'acceptance check': 'board acceptance check <ID>',
  'card tag': 'board card tag add|remove|list <ID> [тег] [--as <id>]',
  'release': 'board release --as <id> --on-instruction "..." [--product <id> [--bump patch|minor|major]] [--package <name[,name]> | --all] [--no-review --reason "..."]',
  'product': 'board product add <id> --path <dir> [--version-file <file>] [--tag-prefix <prefix>] [--deploy "<cmd>"] | list | remove <id>',
  'deploy': 'board deploy <product> --as <id> --on-instruction "..." [--timeout <sec>] — выкатить последний тег продукта; 0 — без таймаута, по умолчанию 900; --as owner действует сам',
  'bump': 'board bump patch|minor|major',
  setup:
    'board setup [--show] [--defaults] [--profile auto|low|default|high|max|custom] [--model-variant low|default|high|max] [--session-model provider/model] [--spec-review auto|none|self|subagent] [--max-spec N] [--large-spec N] [--branch-main NAME] [--branch-dev NAME] [--sync <git-url>] [--backlog-path <path>] [--package-path <path>] [--backlog-refresh <sec>] [--backlog-auto|--no-backlog-auto] [--run-review ...] [--reviewer-model provider/model]',
  backup: 'board backup [path]',
  export: 'board export [--format json|md] [--out path] [--md]',
  'sync push': 'board sync push — копия базы в приватный git и обновление .board/sync.state (авто push после меняющих команд; ошибка сети → pending)',
  'sync pull': 'board sync pull — обновить базу из приватного git (с бэкапом .pre-pull; авто pull на старте, если локально чисто по sync.state)',
  backlog:
    'board backlog [--out <path.html>] [--open] — HTML-бэклог; --open открывает в браузере (BOARD_OPEN=echo — только URL); --md — ошибка',
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv)
  if (boolFlag(args, 'json')) setJsonMode(true)

  if (boolFlag(args, 'help') || args.command === 'help') {
    const key = args.sub ? `${args.command} ${args.sub}` : args.command
    const text = COMMAND_HELP[key] ?? HELP
    process.stdout.write(text.endsWith('\n') ? text : text + '\n')
    return 0
  }

  if (boolFlag(args, 'version') || args.command === 'version') {
    process.stdout.write(VERSION + '\n')
    return 0
  }

  await autoSyncBeforeCommand(args)
  const module = await loadCommand(args.command)
  if (!module) throw new UserError(3, `неизвестная команда ${args.command}`)
  let code = 0
  let failure: unknown = null
  try {
    code = (await module.default(args)) ?? 0
  } catch (error) {
    failure = error
  }
  if (failure === null) await flushAfterCommand(args)
  // Даже упавшая команда могла успеть записать базу: best-effort push по факту
  // изменившегося hash, но исходная ошибка команды сохраняется.
  await autoSyncAfterCommand(args)
  if (failure !== null) throw failure
  return code
}

/** init/upgrade/setup/sync сами управляют реестром и базой: автосинк их не трогает. */
const AUTO_SYNC_SKIP = new Set(['init', 'upgrade', 'setup', 'sync', 'help', 'version'])

/** Автосинк выключен только для обёрток ревьюера/аудитора (review shell и её потомки). */
function autoSyncEnabled(args: ReturnType<typeof parseArgs>): boolean {
  if (!args.command || AUTO_SYNC_SKIP.has(args.command)) return false
  if (process.env.BOARD_REVIEW_SHELL === '1') return false
  if (args.command === 'review' && args.sub === 'shell') return false
  return true
}

async function autoSyncBeforeCommand(args: ReturnType<typeof parseArgs>): Promise<void> {
  if (!autoSyncEnabled(args)) return
  try {
    const [{ findProject }, { readSettings }, { autoSyncBefore }] = await Promise.all([
      import('../src/core/project.ts'),
      import('../src/core/settings.ts'),
      import('../src/core/sync.ts'),
    ])
    const project = findProject(process.cwd())
    if (!project) return
    const remote = readSettings(project.root).sync.remote
    if (!remote) return
    const result = autoSyncBefore(project.root, project.dbPath, remote)
    if (result.warning) process.stderr.write(`${result.warning}\n`)
  } catch {
    // автоподтягивание не должно ломать команду
  }
}

async function autoSyncAfterCommand(args: ReturnType<typeof parseArgs>): Promise<void> {
  if (!autoSyncEnabled(args)) return
  try {
    const [{ findProject }, { readSettings }, { autoSyncAfter }] = await Promise.all([
      import('../src/core/project.ts'),
      import('../src/core/settings.ts'),
      import('../src/core/sync.ts'),
    ])
    const project = findProject(process.cwd())
    if (!project) return
    const remote = readSettings(project.root).sync.remote
    if (!remote) return
    const result = autoSyncAfter(project.root, project.dbPath, remote, {
      mutated: !isReadOnlyCommand(args),
    })
    if (result.warning) process.stderr.write(`${result.warning}\n`)
  } catch {
    // автоотправка best-effort: команда уже успешна
  }
}

/** После команды, меняющей доску, пересобрать бэклог при автообновлении. */
async function flushAfterCommand(args: ReturnType<typeof parseArgs>): Promise<void> {
  if (isReadOnlyCommand(args)) return
  try {
    const [{ findProject }, { openDb }, { refreshBacklogIfAuto }] = await Promise.all([
      import('../src/core/project.ts'),
      import('../src/core/db.ts'),
      import('../src/core/backlog.ts'),
    ])
    const project = findProject(process.cwd())
    if (!project) return
    // Старый CLI не должен переписывать бэклог по базе новее своей схемы.
    const db = openDb(project.dbPath, { allowOutdated: true })
    try {
      refreshBacklogIfAuto(db, project.root)
    } finally {
      db.close()
    }
  } catch {
    // Пересборка бэклога не должна валить саму команду.
  }
}

const COMMANDS_DIR = fileURLToPath(new URL('../src/cli/commands/', import.meta.url))

async function loadCommand(command: string) {
  if (!command) return null
  const file = join(COMMANDS_DIR, `${command}.ts`)
  if (!existsSync(file)) return null

  try {
    return await import(pathToFileURL(file).href)
  } catch (error) {
    if ((error as { code?: string }).code !== 'ERR_MODULE_NOT_FOUND') throw error
    throw new UserError(
      3,
      `команда ${command} не загрузилась: её модуль не найден — ${(error as Error).message}`,
    )
  }
}

const rawArgs = process.argv.slice(2)
const globalFlag = rawArgs.includes('--global')
const argv = rawArgs.filter((arg) => arg !== '--global')
const allowGlobal = process.env.BOARD_ALLOW_GLOBAL === '1'
const self = realpathSync(fileURLToPath(import.meta.url))
const projectRoot = findProjectRootForCli(process.cwd())
const local = projectRoot ? findLocalBoardCli(projectRoot) : null
const installerOverride = argv[0] === 'init' && argv.includes('--board-version')

if (
  !globalFlag &&
  !allowGlobal &&
  !process.env.BOARD_DELEGATED &&
  local &&
  realpathSync(local) !== self &&
  !installerOverride
) {
  const result = spawnSync(process.execPath, [local, ...argv], {
    stdio: 'inherit',
    env: { ...process.env, BOARD_DELEGATED: '1' },
    windowsHide: true,
  })
  process.exit(result.status ?? 3)
}

if (!globalFlag && !allowGlobal && !process.env.BOARD_DELEGATED && !local) {
  const command = argv[0]
  const allowed =
    command === undefined ||
    ['init', 'doctor', 'help', 'version'].includes(command) ||
    argv.includes('--version') ||
    argv.includes('--help')
  if (!allowed) {
    process.stderr.write('board не установлен: выполните board init\n')
    process.exit(2)
  }
}

try {
  const code = await main(argv)
  process.exitCode = code
} catch (error) {
  if (error instanceof UserError) {
    process.stderr.write(error.message + '\n')
    process.exitCode = error.code
  } else {
    process.stderr.write(String((error as Error)?.stack ?? error) + '\n')
    process.exitCode = 3
  }
}
