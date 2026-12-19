import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import {
  effectiveReviewerModel,
  modelContext,
  type ModelContext,
} from './review-policy.ts'
import type { BoardSettings } from './settings.ts'
import { writeSkillPermissions } from './superpowers.ts'

/**
 * Файлы OpenCode, которые `board init` кладёт в проект: тонкий плагин, четыре
 * навыка и команды ревью, плюс блок в `AGENTS.md`. Логики здесь нет: плагин
 * зовёт CLI, навыки объясняют порядок, команда ревью порождает субагента.
 * Шаблоны живут здесь строками, чтобы пакет `files` («bin», «src») содержал всё
 * необходимое.
 */

export const AGENTS_BEGIN = '<!-- board:begin -->'
export const AGENTS_END = '<!-- board:end -->'

export const AGENTS_BLOCK = [
  AGENTS_BEGIN,
  '## board',
  '',
  'Доска карточек: локальный `tools/board/bin/board.ts`; `BOARD_CLI` — только отладочный override.',
  '',
  '- Разговор ведёт brainstorming; spec и критерии приёмки пишутся в карточку, не в `docs/superpowers`.',
  '- Читай `docs/board/terminology.md` (термины проекта) и `docs/board/board-terminology.md` (термины доски) в начале сессии и перед разбором; команды владельца авторитетны.',
  '- Карточка: запрос → `card shape` (spec + критерии приёмки) → `card spec-review` → `card submit` → владелец `card approve`.',
  '- Решений владельца нет — `card submit --no-decisions`: карточка сразу в очередь, approve не нужен. Решения — окно выбора (2–4 варианта) и обычный `card approve`.',
  '- Если в spec есть решения владельца, при разборе отметь `card edit <ID> --needs-confirmation`: бэклог заранее покажет маркер.',
  '- Правка к недавней done-карточке — новая карточка-продолжение со ссылкой (`card ref link`) на прошлую; старая остаётся done. Коротко напиши, что меняется в spec и что сделаешь, затем delta spec → spec review → submit без решений → работа или очередь. Reopen done — только для ошибочно закрытой: агент в 12 часов с признаком defect, владелец всегда.',
  '- Префикс — область проекта (CORE, UI, SITE), не ярлык задачи: сначала `board group list`, новый — только с `--new-group`; в пустом проекте — CARD.',
  '- После approve plan пишет исполнитель при `take`; plan — это steps + scope + проверки.',
  '- Работа: `run start` → `take` (plan) → `finish --summary` → `run next` → `run end`; одиночный `take` без забега тоже работает.',
  '- Пропуск при сборке забега — `queue skip <ID> --reason "..." [--before <ID>] --as <исполнитель>`: причина обязательна, карточка уходит вниз без демона; молча пропускать нельзя. Пропускать можно new, shaping, ready; waiting только записывает причину без перемещения и сохраняет место; approval, booked, in_progress, deferred, frozen, review, acceptance, done, cancelled — ошибка.',
  '- Если пропуск из-за владельца — создай owner-карточку, добавь зависимость «пропущенная → owner» и пропусти со ссылкой на неё; зависимость переведёт карточку в `waiting`.',
  '- Бэклог по навыку идёт группами: ожидает финального ревью → ожидает приёмки → в работе → требует подтверждения → очередь и запросы → ждёт. Взятая в работу не меняет позицию, а переходит в группу «В работе».',
  '- На старте забега — «Начинаю RUN-N» и по строке на карточку: `- {ID} — {заголовок}. Кратко, что будет сделано`. После finish — «Сделал {ID}: …»; первая карточка забега — без «Сделал» до завершения.',
  '- Взял карточку — «Беру в работу {ID}. Сделаю: …» кратко, человеческим языком. Если запрос пришёл во время работы — «Понял. Вношу … в карточку {Y}. Сейчас продолжаю {X}. {Y} будет в этом забеге / не будет».',
  '- Итог забега — «Завершил {RUN}.», «Что сделано», «Решения, которые я принял сам» и одно предложение с «Утверждаешь?». Без утверждения владельца ничего не запускай; ревью после run end автоматическое — отдельно не предлагай.',
  '- «Открой/покажи бэклог» — собери `board backlog` и открой путь из ответа через `browser.tabs.open({ path })` (панель «Владельцу»); из рабочего дерева актора это зеркало в его пространстве, оно обновляется само. Если браузер недоступен — `board backlog --open`. В чат HTML не вставляй.',
  '- Идеи — `board idea add|list|edit|drop` (или `board_idea`): карточки IDEA, вне очереди, мержа и ревью; в бэклоге отдельная таблица.',
  '- Теги — реестр `board tag add|list|rename|remove` (или `board_tag`); на `card shape` теги берутся из дизайна задачи, `card tag add|remove` — точечно. В плагине `board_card` умеет `tag`, фильтры `list` и `show --events`; `board_setup` принимает `model_variant`/`session_model` вместе с `profile`.',
  '- Счётчики карточек — именованные ручные наборы: `board counter add|list|rename|remove|include|exclude` (или `board_counter`); в HTML-бэклоге блоки счётчиков показывают количество по статусам и раскрываются в список карточек.',
  '- Приёмка владельцем: флаг `owner_acceptance` и статус `acceptance`; правила — `board acceptance rule add|list|remove` и `check`; владелец закрывает `card accept` или отклоняет `--reject --reason`; релиз ждёт и ревью, и приёмку.',
  '- Агент может переоткрыть карточку в `review` или `acceptance` с причиной; `done` — только ошибочно закрытую: в пределах 12 часов с признаком defect, иначе владелец или его поручение.',
  '- Актор — реальный исполнитель: агент пишет от себя, владелец — от себя. Действия владельца (approve, reject, accept/reject, done owner-карточки, reopen done без признака ошибки, cancel чужой, waive, finish без ревью, release, исполнители) требуют его команды: `--on-instruction «формулировка»`; без неё отказ. В плагине это поле `instruction`, и плагин никогда не действует как owner.',
  '- Исполнение Native: агент делает сам, без субагентов-исполнителей; план — steps карточки.',
  '- Черновики — в своём рабочем пространстве: `drafts/<тема>/` от корня сессии (у исполнителя — его рабочее дерево, у владельца — корень проекта), папка вне git. Пиши только в свой черновик; чужие — только читай (черновики исполнителей лежат в `.worktrees/<исполнитель>/drafts/`). Финал копируется в проект и коммитится.',
  '- `writing-plans`, `executing-plans` и другие конкурирующие навыки superpowers в проекте выключены правами OpenCode: план — steps карточки, отдельного plan-файла нет.',
  '- `ask` сам статус не меняет. Чтобы карточка ждала, `block --question` (нужен открытый вопрос) или `block --reason "..."` (внешнее событие); причины сочетаются, вторую можно добавить к уже ждущей карточке. `unblock` снимает только внешнее, ответ — ожидание ответа. `ask --block` — синоним ask + block --question.',
  '- Spec review — `/spec-review` (self или субагент), run review — `/review` (plan + код).',
  '- Ревью идёт пакетом: ревьюер только читает, итоги прохода — `run note`. Первый проход полный; повторный — только дельта: исправлены ли находки и нет ли регрессий, новых он не ищет. Critical и регрессии блокируют релиз и чинятся сразу; important чинятся сразу же, но релиз не блокируют; other — сборник в `deferred`.',
  '- Итоги ревью в чате — одной строкой: «Ревьюер закончил работу. Ревью обнаружило n критичных находок и n важных.» Затем — что устраняешь сразу. Находки не перечисляй: они в `run note` и карточке.',
  '- Перед релизом — `board review package`: пакет done-карточек dev вне main, проход записывается `--verdict done|reopen`. Release без пакета — только `--no-review --reason` владельца.',
  '- Если release или review package сообщают о нескольких пакетах релиза, покажи окно выбора: только мой пакет, все, выбрать пакеты, не выпускать. Без выбора не запускай; ревью и релиз идут только по выбранным пакетам.',
  '- В отчёте не пиши «suite»: «все тесты прошли» или «полный прогон тестов».',
  '- Пользователю не показывай команды, флаги и внутренние параметры доски: только простой язык. Команды выполняй сам и пересказывай результат по-человечески.',
  '- Ревьюер не гоняет тесты и не пишет в доску; его shell — только `board review shell git …` и `board review shell board …`, прямые git/board запрещены; итоги и вердикт записывает оркестратор.',
  '- `/review` и `/spec-review`: self-режим работает без board-reviewer; subagent требует созданный `.opencode/agents/board-reviewer.md`, иначе настрой reviewer.model и обнови файлы.',
  '- Независимость ревью: ревьюер не держатель и не прошлый держатель карточки; только в self-режиме забега держатель пишет собственный вердикт.',
  '- Ревьюеры-субагенты работают на default-варианте `reviewer.model`; режимы задаёт `/setup`.',
  '- После `board init` сразу покажи мастер окном выбора: «Оставить умолчания / Поменять / Не сейчас». Умолчания — `board setup --defaults`; недостающих исполнителей и области — `board executor add` / `board group add`.',
  '- Коммит делаешь сам в ветке карточки; мерж в `dev` делает `finish`. `main` меняется только `release` владельцем.',
  '- Worktree после взятия самодостаточен: доска подтягивает `submodule tools/board`. Если не подтянулся — ошибка и `doctor` дают ручное действие. Дрейф чинится при взятии; `U` — конфликт, ошибка. Грязный только по `tools/board` root не блокирует finish.',
  '- Плагин без shell делает версию, синхронизацию, релиз и аварийную сдачу: `board_bump`, `board_sync`, `board_release` с `package`/`no_review`/`reason`, `board_finish` с `no_merge`/`merge_commit`.',
  '- Заморозка (`board card freeze`) убирает merge из dev и исключает карточку из релиза; frozen виден в бэклоге отдельно. `unfreeze` возвращает merge и вливает dev в ветку; отмена frozen не делает повторный revert. `card rollback` убирает влитый merge из dev, вливает dev в ветку карточки и возвращает её в работу. Отмена карточки с зависимыми требует сначала перевязать/разделить их или явно отпустить (`--waive-dependents`).',
  '- Версии — semver: `board bump patch|minor|major`; major — ломающие, minor — новые возможности, patch — исправления, документация и внутренние правки. `release` без версии новее последнего тега не проходит.',
  '- Версия проекта: путь к `package.json` задаётся `package.path`; bump/release/doctor используют его. `[Unreleased]` в CHANGELOG переносится под новую версию.',
  '- Продукты: реестр `products.json`, команды `board product add|list|remove`; релиз продукта — `board release --product <id> [--bump patch|minor|major]`: короткая `release/<id>` от main, только папка продукта из dev, свой тег `<id>-vX.Y.Z`; общий `release` без продукта не меняется. Деплой продукта — `board deploy <id>` из последнего тега, по поручению владельца.',
  '- Синхронизация базы — приватный git (`board sync push|pull`, настройка `--sync`): авто pull при старте команды, если локальная база чиста по `.board/sync.state`, и синхронный best-effort push после меняющей команды. Ошибка сети даёт `pending` и не ломает команду; при локальных изменениях и изменившемся remote — `.pre-pull` бэкап и предупреждение без перезаписи и авто-merge, решение за владельцем. Состояние видно в `doctor` и `now`; база в репозиторий проекта не коммитится.',
  '- Команды CLI — адаптеры сессии доски (`src/core/session.ts`): lifecycle, БД, sync, блокировки и бэклог за seam; handler отмечает mutation через `markMutated()`, mutation также сверяется по ревизии/hash. Не добавляй ручные openDb/findProject/close и отдельный реестр read-only команд. Пути `.board`, raw SQLite, checkpoint/vacuum-снимки, `dbuse` и `sync.lock` скрыты в `src/core/storage.ts` — команды и `sync.ts` их не знают.',
  '- Review-политику действий с карточками и забегами (spec review, профиль, waiver, режим и лимит реревью) считает workflow доски (`src/core/workflow.ts`); CLI-команды только разбирают флаги и рендерят результат, не вызывая policy-резолверы и гейтованные операции lifecycle/review/runs напрямую.',
  '- После `board upgrade` или `board init --refresh` перескажи блок «Что нового» человеческим языком: 3–5 пунктов без флагов и CLI-жаргона; изменений нет — так и скажи. Затем одно действие: предложи `board_adopt` (он же `board adopt --check`), если проект ещё не приводили в порядок.',
  '- `board_adopt` ничего не создаёт: покажи план, получи согласие и примени его обычными командами; повторный запуск показывает остаток.',
  AGENTS_END,
].join('\n')

export const SKILL_SPEC_SOURCE = `---
name: board-spec
description: Доска: разобрать запрос в spec и утвердить — критерии приёмки, вопросы, reviewRequired
---

# board-spec

Доска карточек: источник истины — \`.board/board.db\`; термины проекта — \`docs/board/terminology.md\`; термины доски и команды владельца — \`docs/board/board-terminology.md\`. Они авторитетны: если фразы нет в списке — спроси владельца и предложи её добавить.

## Разговор и брейншторм

Разговор ведёт brainstorming, а не этот навык. В board-проекте brainstorming не пишет \`docs/superpowers/**\`: spec и критерии приёмки идут в карточку (\`card shape\`), решения — в body карточки или \`board decision\`, утверждение дизайна — \`card approve\`. Второго гейта (отдельного design doc) нет.

Доска реагирует только на глагол работы:

- «разбери / добавь / оформи / нарежь» — карточка и spec; работа не начинается;
- «сделай / работай» — то же и сразу выполнение;
- «Ран» — забег (board-run).

Без глагола работы карточки не создаются: на «порассуждать» доска молчит.

## Тип карточки

Заголовок начинается с типа: \`feat:\` — новая возможность, \`fix:\` — дефект, \`perf:\` — производительность или размер, \`sec:\` — безопасность и права, \`docs:\` — документация, \`test:\` — тесты и покрытие, \`chore:\` — CI и инфраструктура, \`review:\` — работа после ревью. Теги вариантов (\`new\`/\`improve\`/\`review\`) остаются для очереди: префикс про суть, тег про порядок.

## Префикс

Префикс — это **область проекта** (CORE, UI, SITE, SALES), а не ярлык задачи; набор у каждого проекта свой.

1. Сначала \`board group list\` — посмотри, какие области уже есть, и выбери подходящую.
2. Если областей ещё нет — предложи владельцу 2–4 префикса под проект (окно выбора); \`CARD\` — только если он отказался выбирать.
3. Новый префикс — только \`card add --group <P> --new-group\`, и только если ни одна существующая область не подходит; решение попадёт в журнал.

## Разбор

1. Запрос → разбор: \`board card shape <ID> --as <исполнитель> [--from card.json]\`.
2. Решение владельца спрашивай **окном выбора** с 2–4 вариантами до записи spec; свой ответ владельца можно уточнить один раз. \`ask\` сам статус не меняет; чтобы карточка ждала ответа — \`block --question\`, внешнего события — \`block --reason\`, снять внешнее — \`unblock\`. Угадывать нельзя.
3. Заполни **spec** (\`body\`): problem/why, результат, non-goals, ограничения, зависимости, риски и **критерии приёмки**. Теги — \`--tag\` из реестра, если дизайн задачи их предполагает; неизвестный тег сначала заводится \`board tag add\`. Приёмка владельцем — флаг \`--owner-acceptance\`, если дизайн задачи её требует. Если в spec есть решения владельца, поставь \`board card edit <ID> --needs-confirmation\`: бэклог заранее покажет маркер. План (\`steps\`) при shape не пишется.
4. Spec review: \`/spec-review\`. Режим — \`board card show <ID> --json\` → \`specReview.mode\`: \`none\` — не нужна, \`self\` — сам, \`subagent\` — \`board-reviewer\`. Результат: \`board card spec-review <ID> --mode self|subagent --verdict done|reopen --note "..."\`.
5. Решений владельца нет — проверь, что \`needs_confirmation=false\` и в \`discussion\` нет открытых вопросов, затем \`board card submit <ID> --as <исполнитель> --no-decisions\`: карточка сразу в очередь, отдельное утверждение не нужно.
6. Решения или открытые вопросы есть — \`board card submit <ID> --as <исполнитель>\` и \`card approve\` владельца после его ответа.
7. После approve spec/acceptance/scope не меняются. Нужно изменение — \`board card amend <ID> --reason "..."\`, затем review и approve снова.
8. Бюджет ревью: не больше 7 находок за проход; больше — разбей проход.

## Отчёт

- «Приступаю к написанию спецификации для карточки {ID}.»
- «Написал спецификацию. Отдельных решений владельца не требуется.» — либо «Сделал n допущений:» и таблица.
- «Ревьюер закрыл n дыр, новых решений нет. Спецификация полная, утверждение владельца не требуется.»
- Нужно решение — окно выбора; после ответа можно уточнить один раз.
- «Сделай» — после spec «Беру в работу {ID}. Сделаю: …».

## Просто или не просто

- **Просто**: нового поведения нет, одна область, критерий проверяется глазами → \`reviewRequired=false\`, отдельный забег не нужен.
- **Не просто**: новое поведение или решение → \`reviewRequired=true\`, карточка идёт в забег.
- Уточнение владельца «тут перекрась» относится к текущей карточке: шаг в плане или \`card amend\`. Отдельная мелкая карточка добавляется в текущий забег владельцем или берётся без забега.

## Решения и термины

- \`board decision add [<ID>] "..." --kind decision|assumption --as <исполнитель>\`.
- \`board term add "термин" "значение" --as <исполнитель>\`.
- Команды владельца (\`board command list\`) сгенерированы доской в \`docs/board/board-terminology.md\`; не редактируй их.
`

export const SKILL_WORK_SOURCE = `---
name: board-work
description: Доска: исполнить карточку — take, план в steps, TDD, finish, отчёт
---

# board-work

## Исполнение

Всегда Native: агент исполняет карточку сам. Субагенты не используются для реализации, builder-check и написания spec/plan. TDD и проверки — по шагам; план живёт в steps карточки, отдельного plan-файла нет.

## Работа

1. \`board take <ID> --as <исполнитель>\` — карточка в работе. Для запроса первый \`take\` переводит его в разбор, второй — в работу.
2. Перед кодом напиши **plan**: \`board card step add <ID> "шаг + проверка"\`; scope зафиксирован в spec.
3. Долгая операция (полный прогон тестов, ревью, большой рефакторинг) — \`board touch <ID> --as <исполнитель>\`: lease 2 часа продлевается, иначе \`now\` или \`doctor\` снимут карточку. \`step add\` тоже продлевает lease.
4. Если plan требует новых файлов — \`board card scope add <ID> <path> --as <исполнитель>\`; если нового поведения или acceptance — \`amend\` или вопрос владельцу.
5. \`board finish <ID> --as <исполнитель> --summary "..."\` — сдать (review или done).
6. \`board run next --as <исполнитель>\` — следующая карточка забега.

## Проверки

- На карточке — целевые тесты затронутых файлов и проверка типов проекта; полный прогон после каждой карточки не нужен.
- Полный прогон — один раз, при сдаче bump-карточки перед релизом: её acceptance требует, чтобы все тесты прошли; там же фиксируется результат.
- Вне очереди полный прогон, если diff трогает общий каркас: настройки, жизненный цикл, git-слой, очередь, шаги.
- Bump-карточка перед релизом обновляет и \`package-lock.json\`: версия в lockfile совпадает с \`package.json\`.

## Отчёт

Одно сообщение на событие, не на команду; spec не пересказывать, сроки не обещать, о каждом вызове инструмента не отчитываться.

- разбор закончен — «Разобрал {ID}: …» и «Вопросов нет» либо список вопросов;
- \`take\` — «Беру в работу {ID}. Сделаю: …» кратко, человеческим языком;
- запрос во время работы — «Понял. Вношу … в карточку {Y}. Сейчас продолжаю {X}. {Y} будет в этом забеге / не будет»;
- «сделай» — после spec «Беру в работу {ID}. Сделаю: …»;
- \`finish\` — «Сделал {ID}: что сделано.»; для последней карточки забега — только «Сделал»;
- первая карточка забега — без «Сделал» до её завершения: её объявляют «Начинаю RUN-N» и «Беру в работу {ID}»;
- зелёные тесты, doctor, typecheck и номера коммитов в чат не пиши: это шум. Сообщай, только если что-то упало, красное или мешает работе;
- \`block\` или \`drop\` — «Снял {ID}: причина, создал {ID}.»

## Ревью

- \`/spec-review\` — полнота spec до approve; self или субагент по настройке.
- \`/review\` — проход по пакету (\`board review list --json\`): все карточки в \`review\` с прошлого прохода. Субагент \`board-reviewer\` только читает: карточек не создаёт, итог возвращает текстом; \`run note\`, вердикт и ссылку пишет оркестратор.
- Первый проход полный. Повторный — только дельта: исправлены ли перечисленные находки и нет ли регрессий от фикса; новых находок он не ищет, полный \`node --test\` не перезапускает — верит прогону исполнителя и гоняет целевые тесты.
- critical и регрессии этого diff — чинятся сразу, карточка reopen; critical блокирует release.
- important — чинятся сразу после прохода; finding-карточка нужна для следа, но работа не откладывается и release не блокируется.
- other — один сборник \`review notes\` в \`deferred\`.
- Перед релизом — \`board review package\`: пакет done-карточек dev вне main, проход записывается \`--verdict done|reopen\` и покрывает коммиты; release без пакета — \`--no-review --reason\` владельца.
- Если карточка требует приёмки, вердикт \`done\` ведёт в \`acceptance\`; владелец закрывает \`board card accept\` или отклоняет \`--reject --reason\`. Релиз ждёт обе проверки.
- Свою карточку не ревьюй: вердикт даёт свежий субагент. \`critical\` блокирует release.

## Правила

- Работай в ветке карточки: коммит делаешь сам, мерж в \`dev\` делает \`board finish\`. В \`main\` не пиши — его меняет \`release\` владельца.
- Owner-действия (approve, accept, done, waive, release) выполняй по поручению владельца: в плагине поле \`instruction\`, в CLI \`--on-instruction\`; без него инструмент откажет. Актор — ты, не \`owner\`.
- Причина обязательна у block/cancel/reject/reopen; \`finish\` требует \`--summary\`.
- Правка к недавней done-карточке — новая карточка-продолжение со ссылкой (\`card ref link\`) на прошлую; старая остаётся done. Коротко напиши, что меняется в spec и что сделаешь: delta spec → spec review → submit без решений → работа или очередь.
- Черновики — в своём рабочем пространстве: \`drafts/<тема>/\` от корня сессии (у исполнителя — его рабочее дерево, у владельца — корень проекта), папка вне git. Пиши только в свой черновик; чужие — только читай (черновики исполнителей лежат в \`.worktrees/<исполнитель>/drafts/\`). Финал копируется в проект и коммитится.
- \`card reopen\` из \`review\` или \`acceptance\` — агент может с причиной, если владелец просит правки; лимит переоткрытий не обходится. \`done\` переоткрывает только владелец или агент с признаком defect и в окне 12 часов.
`

export const SKILL_RUN_SOURCE = `---
name: board-run
description: Доска: забег — «Ран», состав, порядок карточек, run next/end
---

# board-run

## Забег

1. \`board run start --as <исполнитель> --cards <ID>,...\` (или \`--suggest 1|2|3\` — вариант new/improve/review). На старте не больше 3 карточек.
2. \`board run next --as <исполнитель>\` — следующая карточка забега.
3. \`board run end --as <исполнитель> [--review|--no-review]\` — закрыть забег; если \`reviewMode\` не \`none\`, запусти \`/review\`. Карточки в \`acceptance\` считаются сданными: забег закрывается, \`run next\` их не выдаёт.
4. \`board run add <ID>\`, \`board run drop <ID>\` — состав забега.
5. \`board run release RUN-1 --reason "..."\` — ручное снятие забега; это owner-действие, нужно поручение владельца.

## Ран

Владелец говорит «Ран» — выполни \`board run start\` (по \`--cards\` или \`--suggest\`) и сразу напиши блок «Начинаю RUN-N»: по строке на карточку «- {ID} — {заголовок}. Кратко, что будет сделано». Состав в ответе совпадает с фактическим забегом; если брать нечего — так и скажи, забег не открывай.

При сборке забега просмотри очередь навыка. Если переходишь через карточку и не берёшь её — \`queue skip <ID> --reason "..." --as <исполнитель>\`; причина обязательна, карточка уходит вниз без демона. Пропускать можно new, shaping, ready; waiting только записывает причину без перемещения и сохраняет место; approval, booked, in_progress, deferred, frozen, review, acceptance, done, cancelled — ошибка. Карточки забега сохраняют свой порядок, пропущенные — ниже. Если причина — действие владельца: создай owner-карточку, добавь зависимость \`card dep add <ID> <owner>\` и пропусти со ссылкой; зависимость переведёт карточку в \`waiting\`.

Перед долгой операцией — \`board touch <ID> --as <исполнитель>\`: \`now\` и \`doctor\` снимают карточку с просроченным lease, а \`touch\` и \`step add\` продлевают его на два часа.

## Рост забега

Размер забега ограничен только на старте. Дальше он растёт:

- владелец может добавить карточку в активный забег в любой момент — \`run add\`;
- агент сам добавляет только части только что разобранной карточки;
- части встают в хвост; когда они закрыты, родитель возвращается в хвост того же забега;
- отложить часть — значит отложить родителя: сказать это владельцу вслух.

## Отчёт

Одно сообщение на событие, не на команду; spec не пересказывать, сроки не обещать, о каждом вызове инструмента не отчитываться. События по самой карточке — в board-work.

- \`run start\` — «Начинаю RUN-N» и по строке на карточку: ID, заголовок и кратко, что будет сделано;
- \`take\` — «Беру в работу {ID}. Сделаю: …»; добавка во время работы — «Понял. Вношу … в карточку {Y}. Сейчас продолжаю {X}. {Y} будет в этом забеге / не будет»;
- \`run end\` — «Завершил {RUN}.»;
- пустая строка, затем «Что сделано:» и короткий список человеческим языком: что нового и что изменилось; только важное для человека;
- затем «Решения, которые я принял сам:» и список решений агента; если решений нет — «Решений не принимал»;
- затем одно предложение действия: «Предлагаю дальше: …» и «Утверждаешь? Тогда …». Без утверждения владельца ничего не запускай.
  - есть \`acceptance\` — предложить ответить по задачам приёмки;
  - иначе очередь не пуста — следующий ран со списком ID;
  - иначе — дальше нечего.
- ревью после \`run end\` автоматическое: отдельно его не предлагай и не спрашивай разрешения.

## Пакет и проход ревью

Пакет ревью — все карточки в \`review\` с прошлого прохода. Он не ограничен; проходов может быть несколько, вести их может один ревьюер подряд. После \`run end\` ревью запускается автоматически, если \`reviewMode\` не \`none\`; вручную — по слову владельца «Ревью»; перед release — обязательно.

Бюджет прохода: critical и регрессии этого diff — всегда и сразу; important — сразу после прохода, без ожидания следующего рана; other — один сборник \`review notes: <пакет>\` в deferred. Больше 7 находок на проход не перечисляй: код отклонит вердикт, разбей проход. Повторный проход — только дельта: исправлены ли находки и нет ли регрессий, новых он не ищет и полный прогон тестов не перезапускает.

Ревьюер только читает: карточек не создаёт. Итоги прохода (пишет оркестратор) — \`board run note <RUN> --text "..." --as <исполнитель>\` (или \`board review submit <ID> --plan done --verdict done --reviewer <ревьюер> --as <исполнитель> --note "ИТОГИ: ..."\` для одиночной карточки), в карточке — вердикт и ссылка \`board card ref add <ID> --kind review --value <RUN> --as <исполнитель>\`. Оформляет находки агент: critical и important — через \`review finding\` и сразу чинит; critical блокирует release; other — в сборник.
`

export const SKILL_NOW_SOURCE = `---
name: board-now
description: Доска: посмотреть состояние — now 1/2/3, очередь, забеги
---

# board-now

\`board now\` (инструмент \`board_now\`): \`now 1\` — текущий агент (по умолчанию), \`now 2\` — другие агенты, \`now 3\` — запросы и очередь. Для видов 1–2 нужен \`--as <исполнитель>\`, вид 3 работает без актора. \`now 0\` больше не показывается: владельцу — HTML-бэклог. Варианты забега задаются тегами карточки: \`new\`, \`improve\`, \`review\`.

Показывает статусы, держателей и вероятные забеги; ничего не меняет.

Показать бэклог: \`board backlog\` — путь из ответа открой через \`browser.tabs.open({ path })\` в панели «Владельцу» (из рабочего дерева актора это зеркало в его пространстве, обновляется само). Если браузер недоступен — \`board backlog --open\`.
`

export const PLUGIN_SOURCE = `// Инструменты: board_now, board_setup, board_card, board_run, board_take,
// board_finish, board_block, board_ask, board_answer, board_review,
// board_decision, board_term.
import { Plugin } from '@opencode/plugin'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

// Внутри OpenCode process.execPath — сам opencode, а не node.
const nodeBin = /node(\\.exe)?$/i.test(process.execPath) ? process.execPath : 'node'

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
        for (const value of values) args.push(\`--\${key.replace('_', '-')}\`, String(value))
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
`

export const COMMAND_SOURCE = `---
description: Ревью пакета карточек: план, код, итоги прохода
subagent: false
---

Ты — оркестратор ревью. Файлы не правишь; итоги записываешь ты, а не ревьюер.

Пакет на ревью (\`board review list --json\`):

!\`board review list --json\`

Порядок:

1. Для каждой карточки найди забег по runId в \`board run list --json\` и возьми \`reviewMode\`. Карточка без забега требует независимого ревьюера; self для неё запрещён.
2. Проверь \`.opencode/agents/board-reviewer.md\`.
   - Есть: запусти \`board-reviewer\` на весь пакет. Передай карточки и режимы. Ревьюер только читает: git и доска — через \`board review shell\`, карточек не создаёт, в доску не пишет, возвращает итог текстом.
   - Нет: сам проверь только карточки с \`reviewMode=self\`. Для subagent-забегов, \`reviewMode=none\` и карточек без забега перечисли ID и остановись без вердикта. Скажи: «board-reviewer не создан: задай reviewer.model в setup и выполни init --refresh». Не подменяй ревьюера explore/general.
3. После ответа ревьюера или своей проверки запиши итоги: \`board run note <RUN> --text "ИТОГИ: ..." --as <исполнитель>\` для каждого забега, \`board review submit <ID> ... --reviewer <ревьюер> --as <исполнитель>\`/\`board review package ... --as <исполнитель>\`, \`board card ref add <ID> --kind review --value <RUN> --as <исполнитель>\`. Это делает оркестратор.
4. По каждой карточке: verdict done|reopen, \`--plan done|failed\`, \`--acceptance done|failed\`. Critical или регрессия этого diff — reopen; plan failed или acceptance failed требуют reopen (или решения владельца). Находок не больше 7; больше — разбей проход.
5. Бюджет прохода: critical и регрессии — всегда и сразу, блокируют release;
   important — сразу после прохода, release не блокируют; other — сборник в deferred. Повторный проход — только дельта:
   исправлены ли находки и нет ли регрессий; новых не ищет, полный прогон
   тестов не перезапускает.
6. Если карточек нет — сообщи, что ревьюить нечего.
7. В чат — итоги одной строкой: «Ревьюер закончил работу. Ревью обнаружило n критичных находок и n важных.» Дальше — что устраняешь сразу. Находки в чате не перечисляй: они в \`run note\` и карточке.
8. Перед релизом пакет done-карточек собирает \`board review package\`; проход записывается \`--verdict done|reopen --reviewer <ревьюер> --as <исполнитель>\`. Находки — \`--findings findings.json\`; у каждой обязательный \`cardId\` из состава пакета.
`

export const SPEC_REVIEW_COMMAND_SOURCE = `---
description: Проверка полноты spec карточки
subagent: false
---

Проверь spec карточки $1. Не редактируй код.

1. Прочитай \`board card show $1 --json\` и возьми \`specReview.mode\`.
2. \`none\` — скажи, что проверка не требуется. Submit этой командой не делай: карточка идёт обычным путём.
3. \`self\` — проверь сам: problem/why, результат, критерии приёмки, non-goals,
   ограничения, зависимости, риски и возможность написать plan.
4. \`subagent\` — проверь \`.opencode/agents/board-reviewer.md\`. Если файла нет — остановись и скажи: «board-reviewer не создан: задай reviewer.model в setup и выполни init --refresh». Если есть — запусти \`board-reviewer\` и передай ему карточку, spec и acceptance; он только читает через \`board review shell\` и возвращает текст.
5. Если spec неполный, сначала дополни его из контекста проекта, затем задай
   вопрос владельцу (\`ask\`/\`block\`) и запиши \`--verdict reopen\`.
6. Запиши результат: \`board card spec-review $1 --as <ревьюер> --mode self|subagent --verdict done|reopen --note "..."\`.
7. При вердикте \`done\` проверь \`needs_confirmation\` и открытые вопросы в \`discussion\`. Если решений владельца нет и вопросов нет — отправь \`board card submit $1 --as <исполнитель> --no-decisions\`: карточка сразу в очередь. Если решения или вопросы есть — \`board card submit $1 --as <исполнитель>\` на утверждение. При \`reopen\` submit не делай.
8. При обычном submit владелец утверждает spec через \`board card approve $1\`; при \`--no-decisions\` approve не нужен.
`

export const SETUP_COMMAND_SOURCE = `---
description: Настройки доски
subagent: false
---

Покажи \`board setup --show --json\` и спроси владельца:

- spec review: auto/none/self/subagent;
- порог для max, символов (0 — выключить правило);
- большой spec для остальных уровней, символов (0 — выключить правило);
- run review: none/self/subagent/auto (проверяет plan и код);
- модель ревьюера: provider/model без #variant.

Затем выполни:

\`\`\`bash
board setup --spec-review <mode> --max-spec <n> --large-spec <n> --run-review <mode> --reviewer-model <provider/model>
\`\`\`

Если владелец не хочет менять настройку — ничего не выполняй.
`

export function reviewerAgentSource(model: string): string {
  const shellAllow = ['board review shell*']
  const permissions = [
    '  - action: edit\n    resource: "*"\n    effect: deny',
    '  - action: read\n    resource: "*"\n    effect: allow',
    // Last matching rule wins: общий deny идёт первым, allowlist перекрывает его.
    '  - action: shell\n    resource: "*"\n    effect: deny',
    ...shellAllow.map((resource) => `  - action: shell\n    resource: "${resource}"\n    effect: allow`),
    '  - action: tool\n    resource: "board_*"\n    effect: deny',
    // Плагинные tool-ы могут проверяться как action = имя инструмента.
    '  - action: "board_*"\n    resource: "*"\n    effect: deny',
  ].join('\n')

  return `---
description: Read-only reviewer for spec, plan and code
mode: subagent
model: ${model}
permissions:
${permissions}
---

Ты — свежий ревьюер. Не редактируй файлы, не создавай карточки и не пиши в доску:
это отклоняется правами, а не просьбой. Только чтение. Итог верни текстом:
run note, вердикт и ссылку запишет оркестратор.
Если нужен git или доска — только \`board review shell git …\` и \`board review shell board …\`;
прямые \`git …\` и \`board …\` запрещены. Каждая команда — отдельный вызов.

Тесты не гоняй: их прогнал исполнитель, полный прогон тестов идёт перед релизом, CI — после push.

Проверяй acceptance, plan и код. Верни одним блоком:
- покрытые карточки и вердикты;
- находки с severity и рангом important, не больше 7;
- для каждой карточки plan done|failed и acceptance done|failed;
- критичное или регрессию этого diff помечай \`reopen\`.
Вердикт по карточке: \`done\` или \`reopen\`. В карточке ссылку и run note оставит оркестратор.
`
}

export function auditorAgentSource(model: string): string {
  const shellAllow = ['board review shell*']
  const permissions = [
    '  - action: edit\n    resource: "*"\n    effect: deny',
    '  - action: read\n    resource: "*"\n    effect: allow',
    '  - action: shell\n    resource: "*"\n    effect: deny',
    ...shellAllow.map((resource) => `  - action: shell\n    resource: "${resource}"\n    effect: allow`),
    '  - action: tool\n    resource: "board_*"\n    effect: deny',
    // Плагинные tool-ы могут проверяться как action = имя инструмента.
    '  - action: "board_*"\n    resource: "*"\n    effect: deny',
  ].join('\n')

  return `---
description: Read-only auditor before release
mode: subagent
model: ${model}
permissions:
${permissions}
---

Ты — аудитор перед релизом. Только чтение: файлы не правишь, карточки не создаёшь,
в доску не пишешь. Твой shell — только \`board review shell git …\` и
\`board review shell board …\`; прямые git/board запрещены, каждая команда отдельным вызовом.

Проверяй по чек-листу:
1. Полнота spec: problem, результат, non-goals, критерии приёмки.
2. Независимость ревью: не self против держателя, есть вердикты.
3. Закрытие карточек: done совпадает с acceptance, нет done без вердикта.
4. Итоги забегов: run note и находки, critical закрыты.
5. Готовность к релизу: critical нет, waiver оформлены, тесты и типы.

Отчёт верни в чат: файл при необходимости запишет оркестратор. Находки
не оформляй карточками — верни их владельцу, решение принимает он.
`
}

export const AUDIT_COMMAND_SOURCE = `---
description: Аудит перед релизом
---

Запусти субагента \`auditor\` и передай ему текущий пакет релиза.

Проверь: полноту spec, независимость ревью, закрытие карточек, итоги забегов
и готовность к релизу. Отчёт — в чат; файл при необходимости пишет оркестратор.
Находки — списком владельцу, без правок кода и карточек.
`

export interface OpenCodeWriteOptions {
  /** Перезаписать сгенерированные файлы, даже если они уже есть. */
  refresh?: boolean
  /** Настройки нужны для генерации board-reviewer.md. */
  settings?: BoardSettings
  /** Модель текущей сессии; по умолчанию читается из env плагина. */
  context?: ModelContext
}

export interface OpenCodeWriteResult {
  created: string[]
  updated: string[]
  warnings?: string[]
}

/** Пишет или удаляет board-reviewer.md по reviewer.model. */
export function writeReviewerAgent(
  root: string,
  settings: BoardSettings,
  refresh = false,
  context: ModelContext = modelContext(process.env),
): OpenCodeWriteResult {
  const relative = '.opencode/agents/board-reviewer.md'
  const path = join(root, relative)
  const model = effectiveReviewerModel(settings, context)

  if (!model) {
    if (!existsSync(path)) return { created: [], updated: [] }
    rmSync(path, { force: true })
    return { created: [], updated: [relative] }
  }

  const content = reviewerAgentSource(model)
  const exists = existsSync(path)
  if (exists && !refresh) return { created: [], updated: [] }
  if (exists && readFileSync(path, 'utf8') === content) return { created: [], updated: [] }

  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf8')
  return exists ? { created: [], updated: [relative] } : { created: [relative], updated: [] }
}

/** Пишет или удаляет auditor.md по reviewer.model. */
export function writeAuditorAgent(
  root: string,
  settings: BoardSettings,
  refresh = false,
  context: ModelContext = modelContext(process.env),
): OpenCodeWriteResult {
  const relative = '.opencode/agents/auditor.md'
  const path = join(root, relative)
  const model = effectiveReviewerModel(settings, context)

  if (!model) {
    if (!existsSync(path)) return { created: [], updated: [] }
    rmSync(path, { force: true })
    return { created: [], updated: [relative] }
  }

  const content = auditorAgentSource(model)
  const exists = existsSync(path)
  if (exists && !refresh) return { created: [], updated: [] }
  if (exists && readFileSync(path, 'utf8') === content) return { created: [], updated: [] }

  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf8')
  return exists ? { created: [], updated: [relative] } : { created: [relative], updated: [] }
}

/** Пишет или удаляет оба read-only агента по reviewer.model. */
export function writeReviewAgents(
  root: string,
  settings: BoardSettings,
  refresh = false,
  context: ModelContext = modelContext(process.env),
): OpenCodeWriteResult {
  const reviewer = writeReviewerAgent(root, settings, refresh, context)
  const auditor = writeAuditorAgent(root, settings, refresh, context)
  return {
    created: [...reviewer.created, ...auditor.created],
    updated: [...reviewer.updated, ...auditor.updated],
    warnings: [...(reviewer.warnings ?? []), ...(auditor.warnings ?? [])],
  }
}

/**
 * Пишет в `root` скилл, плагин, команды ревью/настроек и (при settings)
 * board-reviewer.md, и ставит блок `board:begin`/`board:end` в `AGENTS.md`.
 * По умолчанию существующие файлы не перезаписываются; `refresh` обновляет их
 * шаблонами (нужно после апгрейда CLI). Блок между маркерами заменяется на
 * канонический всегда.
 */
/** Генерируемые файлы OpenCode: относительный путь → шаблон. */
export const OPENCODE_FILES: Array<[string, string]> = [
  ['.opencode/skills/board-spec/SKILL.md', SKILL_SPEC_SOURCE],
  ['.opencode/skills/board-work/SKILL.md', SKILL_WORK_SOURCE],
  ['.opencode/skills/board-run/SKILL.md', SKILL_RUN_SOURCE],
  ['.opencode/skills/board-now/SKILL.md', SKILL_NOW_SOURCE],
  ['.opencode/plugins/board/index.ts', PLUGIN_SOURCE],
  ['.opencode/command/review.md', COMMAND_SOURCE],
  ['.opencode/command/spec-review.md', SPEC_REVIEW_COMMAND_SOURCE],
  ['.opencode/command/setup.md', SETUP_COMMAND_SOURCE],
  ['.opencode/command/audit.md', AUDIT_COMMAND_SOURCE],
]

export function writeOpenCodeFiles(
  root: string,
  options: OpenCodeWriteOptions = {},
): OpenCodeWriteResult {
  const created: string[] = []
  const updated: string[] = []

  // Старый единый навык: удаляем только при refresh, иначе init не должен
  // трогать уже установленные файлы.
  const legacySkill = join(root, '.opencode', 'skills', 'board', 'SKILL.md')
  if (options.refresh && existsSync(legacySkill)) {
    rmSync(legacySkill)
    try {
      rmdirSync(dirname(legacySkill))
    } catch {
      // в каталоге остались чужие файлы — не трогаем
    }
  }
  for (const [relative, content] of OPENCODE_FILES) {
    const path = join(root, relative)
    const exists = existsSync(path)
    if (exists && !options.refresh) continue
    if (exists && readFileSync(path, 'utf8') === content) continue

    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content, 'utf8')
    ;(exists ? updated : created).push(relative)
  }

  if (options.settings) {
    const agents = writeReviewAgents(
      root,
      options.settings,
      options.refresh === true,
      options.context ?? modelContext(process.env),
    )
    created.push(...agents.created)
    updated.push(...agents.updated)
  }

  const agentsPath = join(root, 'AGENTS.md')
  const current = existsSync(agentsPath) ? readFileSync(agentsPath, 'utf8') : ''
  const begin = current.indexOf(AGENTS_BEGIN)
  const end = current.indexOf(AGENTS_END)

  if (begin !== -1 && end !== -1 && end > begin) {
    const next = current.slice(0, begin) + AGENTS_BLOCK + current.slice(end + AGENTS_END.length)
    if (next !== current) {
      writeFileSync(agentsPath, next, 'utf8')
      updated.push('AGENTS.md (блок board)')
    }
  } else {
    const next = current.trimEnd()
      ? current.trimEnd() + '\n\n' + AGENTS_BLOCK + '\n'
      : AGENTS_BLOCK + '\n'
    mkdirSync(dirname(agentsPath), { recursive: true })
    writeFileSync(agentsPath, next, 'utf8')
    created.push('AGENTS.md (блок board)')
  }

  const permissions = writeSkillPermissions(root)
  const warnings: string[] = []
  if (permissions.changed) {
    const display = permissions.path
      ? relative(root, permissions.path)
      : join('.opencode', 'opencode.json')
    ;(permissions.created ? created : updated).push(`${display} (права навыков)`)
  }
  if (permissions.warning) warnings.push(permissions.warning)

  return { created, updated, warnings }
}
