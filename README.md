# tool-board-ai

Доска карточек для владельца и ИИ-агентов. Одна сущность — карточка: сначала запрос, после разбора и утверждения — задача. Карточки берутся в забеги, выполняются, сдаются на ревью и заливаются в `main`.

Требуется Node 24 или новее: встроенный `node:sqlite` и запуск TypeScript без сборки. Внешних зависимостей нет.

## Установка

Глобально нужен только установщик board. В каждом git-проекте `board init`
добавляет свою версию в `tools/board` (git submodule), и дальше проект
работает только с ней.

```powershell
# скопируйте/клонируйте этот репозиторий (ветку с доской) в удобное место
git clone https://github.com/Allexeee/tool-board-ai.git "$env:USERPROFILE\tools\tool-board-ai"
$env:Path += ";$env:USERPROFILE\tools\tool-board-ai"
```

В корне лежит `board.cmd`; он запускает `node bin\board.ts`. Проверка
глобального установщика: `board --version`.

В проекте с `tools/board` глобальный `board` — тонкий диспетчер: он передаёт
команду локальному `tools/board/bin/board.ts`, поэтому `board --version`
показывает версию проекта, а не установщика. Без локального CLI работают
только `init`, `doctor`, `--version`, `help`; операционные команды просят
`board init`.

`BOARD_CLI` — только отладочный override, когда локального CLI нет. Локальный
`tools/board` всегда важнее.

## Своя версия board

```bash
board init --board-version v1.2.0   # добавить submodule или переключить его
board upgrade v1.3.0                # переключить и перегенерировать .opencode
board upgrade --latest              # последний тег источника
board init --refresh                # перегенерировать из текущей версии
board --global --version            # обойти локальный CLI (ремонт, отладка)
```

`board init` без `--board-version` ставит последний тег источника. Указатель
submodule коммитится вместе с `.gitmodules` и `.opencode`. CI-клону нужен
`git submodule update --init` (или `--recurse-submodules`).

Даунгрейд на более старую версию требует `--allow-downgrade`: схема базы
мигрирует только вперёд, поэтому сначала сделайте бэкап `.board/board.db`.

`upgrade` и `init --refresh` печатают блок «Что нового для вас» и отдают его в
`--json` полями `from`, `to`, `whatsNew`. Заметки релиза лежат в
`docs/whats-new/<version>.md`: 3–5 пунктов списка без флагов и CLI-жаргона.
Повторный `init --refresh` не повторяет уже показанное; если изменений нет,
печатается понятное сообщение. После обновления агент пересказывает блок
человеческим языком и предлагает `board adopt --check`.

### План обновления adopt

```bash
board adopt --check       # план по проекту, ничего не создаёт
```

`adopt` смотрит, чего не хватает проекту: областей, словаря тегов, профиля
ревью (`auto` с эффективным профилем текущей модели), правил приёмки,
исполнителей, бэклога и задач в `docs/inbox` и файлах-чеклистах, если они есть. Доска только
показывает план и готовые команды; создаёт всё агент после согласия владельца
обычными `group add`, `tag add`, `setup --profile`, `acceptance rule add`,
`executor add` и `card add`. Повторный `--check` идемпотентен и показывает
остаток, дублей нет.

## Установка в существующий проект

Старый `toolbox-al` или `.toolbox-al` в проекте не нужен. `init` создаёт
новую доску с нуля и не переносит старые данные.

В корне существующего проекта:

```bash
git checkout -b dev          # если ветки dev ещё нет
board init                   # добавит tools/board (submodule) и .opencode
git add -A                   # .gitmodules, tools/board, .opencode
git commit -m "chore: board init"
board setup --defaults       # бэклог, ревью, исполнитель developer
board group add SITE --name Сайт
board backlog --open         # показать бэклог в браузере
board doctor
board now
```

`init` в любом режиме печатает предложение мастера: бэклог, ревью, исполнитель
`developer`, области. Агент показывает его окном выбора «Оставить умолчания /
Поменять / Не сейчас». `board setup --defaults` применяет умолчания разом;
`/setup` и флаги `board setup` меняют отдельные настройки.

Области можно переименовать или слить: `board group rename OLD NEW [--merge] [--dry-run]`.
Переносятся карточки и все ссылки; старые ID остаются в `legacy_ids`, `card show` по ним работает.
Карточки в `in_progress`/`booked`/`shaping` сначала закрываются.

`init` создаёт:

- `.board/board.db` — базу (истина доски) и исполнителя `owner`;
- `.board/settings.json` — локальные настройки (в git не попадает);
- `docs/board/terminology.md` — термины проекта;
- `docs/board/board-terminology.md` — термины доски и команды владельца (генерируется из версии доски);
- `.opencode/skills/board-spec|board-work|board-run|board-now/SKILL.md`, `.opencode/plugins/board/index.ts`,
  `.opencode/command/review.md`, `.opencode/command/spec-review.md`,
  `.opencode/command/setup.md` — интеграция с OpenCode;
- `.opencode/agents/board-reviewer.md` — локальный read-only ревьюер на
  default-варианте модели (в git не попадает);
- блок `board` в `AGENTS.md`;
- каталог `.drafts/` для личных черновиков агентов — вне git;
- записи `.board/`, `.worktrees/`, `.drafts/` в `.gitignore`.

Скелет нужно закоммитить: `finish` мержит в `dev` и требует чистое основное
дерево. `.board/` в git не попадает, `main` меняется только `release`.

После обновления CLI обновите сгенерированную интеграцию:

```bash
board init --refresh
```

Команда перезапишет четыре навыка в `.opencode/skills/`, плагин и команды
`/review`/`/spec-review`/`/setup` текущими шаблонами, сохранив остальной
`AGENTS.md`. Если вы правили эти файлы руками, изменения будут потеряны.

В примерах ниже `board` — CLI из `PATH`. Если запускаете из исходников,
замените его на `node <путь>\bin\board.ts`.

## Карточка

Создавать может кто угодно, выполнять — только носитель нужного навыка.

```bash
board card add --group UI --title "Форма входа" --skill dev --as developer
```

- **Запрос** (`phase=request`) → разбор: `card shape UI-1 --as developer [--from card.json]`.
- Разбирающий заполняет **spec** (`body`): проблему/why, результат, non-goals, ограничения, риски и **критерии приёмки** (`acceptance`). План (`steps`) здесь не пишется.
- **Spec review** (если включён): `/spec-review` или `card spec-review UI-1 --as developer --mode self|subagent --verdict done`. После `done` без решений владельца и открытых вопросов карточка сразу уходит в очередь (`--no-decisions`); с решениями — на утверждение.
- **Scope** задаётся здесь же: `card edit UI-1 --scope 'src/**' --scope 'tests/**'`.
- **На подтверждение**: `card submit UI-1 --as developer`. Владелец подтверждает **spec**: `card approve UI-1 --as owner`; агент — по поручению: `card approve UI-1 --as developer --on-instruction "владелец сказал: утверждай"` или `card reject UI-1 --reason "..."`.
- После approve менять spec/acceptance/scope нельзя; изменение — `card amend UI-1 --as developer --reason "..."`, затем повторный review и approve.
- `card reopen` — из `review`/`acceptance` агент может вернуть карточку в работу с причиной. `done` переоткрывается только для ошибочно закрытой: агент — с признаком ошибки и в пределах 12 часов, владелец — всегда. Правка к недавней готовой карточке по умолчанию оформляется новой карточкой-продолжением со ссылкой на прошлую; старая остаётся `done`. Ссылка — `card ref link`, дальше обычный путь: delta spec → spec review → submit без решений.

`needs_merge=true` требует непустой `scope`; `importance`/`urgency` — 1–5. Зависимости — `card dep`.

`needs_merge=true` по умолчанию включает ревью (`review_required`). Отказ — решение владельца: `--no-review --reason "..." --on-instruction "формулировка"` (или `--as owner`), пишется событие `card.review_waived`. `release` блокируется, если в dev и не в main есть done без вердикта `done`, waiver или покрытия пакетным проходом.

Профиль ревью: `board setup --profile auto|low|default|high|max|custom`. `auto` берёт профиль по варианту модели (`low/default/high/max`). Встроенные: `low` — spec self, run none, без реревью; `default` — spec auto 500 слов, run auto, реревью 1; `high` — spec auto 250 слов, run subagent, реревью 2; `max` — spec subagent, run subagent, реревью 3, каждая карточка в ревью. Important-находки чинятся сразу во всех профилях и релиз не блокируют; блокирует только critical. Пакетное ревью перед релизом нужно всегда и от профиля не зависит; отменяет его только явный отказ владельца от ревью. Свои профили — `review.profiles` в `.board/settings.json`; старые флаги `--spec-review`/`--run-review` переключают на `custom`.

Из shell контекст модели не виден: `setup --profile auto` и `adopt --check` принимают `--model-variant low|default|high|max` и `--session-model provider/model`. Без варианта `setup --profile auto` завершается ошибкой, `setup --show` поясняет «вариант модели не передан», а `adopt --check` не советует `auto`, пока вариант неизвестен.

## Актор и основание

У действия два разных поля: **кто его выполнил** и **по чьему решению**. Агент всегда пишет от себя, владелец — от себя. Действия, которые по смыслу принадлежат владельцу — approve, reject, accept и отклонение приёмки, done owner-карточки, reopen done без признака ошибки, cancel чужой карточки, waive ревью, finish без ревью, release, изменение исполнителей, — требуют явного основания: прямой команды владельца в чате, постоянного правила или действия самого владельца. Без основания команда падает.

```bash
board card accept UI-1 --as developer --on-instruction "владелец сказал в чате: принимай"
board release --as developer --on-instruction "владелец сказал: выпускай"
```

В плагине то же основание передаётся полем `instruction`. В журнале и `card show --events` видно: «по поручению владельца: …», «постоянное правило: …», «своё решение» или «владелец». Неявного владельца по умолчанию нет: без `--as` (или настроенного `BOARD_ACTOR`) команда, которая пишет журнал, завершается ошибкой. `BOARD_ACTOR` не подставляет `owner`: владельца нужно назвать явно.

Постоянные правила, которые уже объявлены настройками: запрос в забеге, `submit --no-decisions`, профиль ревью (`review.profile`) и исполнитель по умолчанию при setup. Новых правил в этой модели нет.

Запись основания — декларация агента, а не криптографическое доказательство. Её ценность в том, что действие нельзя сделать молча и владелец видит его в журнале.

## Очередь и забег

После подтверждения карточка возвращается на своё место в общей очереди навыка. Огромный пузырь — важность × срочность не ниже 20 — сразу встаёт на позицию 4, вход в первые три. `now 0` (по умолчанию) показывает владельцу подтверждения, owner-задачи и вопросы; `now 1` — задачи указанного `--as`; `now 2` — других агентов; `now 3` — общую очередь.

```bash
board run start --as developer --cards UI-1,UI-7   # или --suggest 1
board queue skip UI-3 --reason "сложная: сначала мелкие" --as developer
board take UI-1 --as developer
board card step add UI-1 "Написать форму + тест"   # plan пишется при take
board card scope add UI-1 src/extra.ts --as developer  # новый файл в работе
board finish UI-1 --as developer --summary "готово"
board run next --as developer
board run end --as developer [--review|--no-review]
board run note RUN-1 --text "итоги прохода" --as developer
```

На старте забега агент пишет «Начинаю RUN-N» и по строке на карточку: `- ID — задача. Кратко, что будет сделано`. При взятии карточки — «Беру в работу ID. Сделаю: …»; если запрос пришёл во время работы — «Понял. Вношу … в карточку Y. Сейчас продолжаю X. Y будет в этом забеге / не будет». После finish — «Сделал ID: …». Ревью после `run end` запускается автоматически, отдельно его предлагать не нужно; любое следующее действие агент предлагает и ждёт утверждения владельца.

`run start --suggest` берёт карточки исполнителя в порядке `position`; ручной `queue move` меняет состав следующего Рана. Карточки без позиции идут после позиционных — по score и дате. `run next` идёт по составу уже начатого забега. Owner-карточки и ручные ожидания в предложение не попадают; `waiting` попадает, когда её зависимости закрыты, в том числе внутри забега.

Пропуск карточки при сборке забега — `queue skip <ID> --reason "..." [--before <ID>] --as <исполнитель>`: причина обязательна, карточка уходит в конец или перед указанной, демон не растёт. Молча пропускать нельзя. Если причина — действие владельца, агент создаёт owner-карточку, добавляет зависимость «пропущенная → owner» и пропускает со ссылкой на неё; зависимость переводит карточку в `waiting` и сохраняет место, после закрытия owner-карточки она возвращается.

В бэклоге по навыку карточки идут группами: ожидает финального ревью → ожидает приёмки → в работе → требует подтверждения → очередь и запросы → заблокировано → ждёт. Взятая в работу не меняет позицию: она просто переходит в группу «В работе», поэтому карточки забега сохраняют свой порядок, а пропущенные оказываются ниже.

Очередь у каждого навыка своя: `position` нумеруется `1..N` внутри `owner`, `dev`, `marketing` и т.д. Запросы и задачи делят одну очередь навыка. `queue move --top/--bottom/--before` работает внутри навыка; владелец может двигать карточку любого навыка. `now` и бэклог показывают очереди по навыкам, `owner` первым; `run --suggest` берёт кандидатов из очередей навыков исполнителя. Карточка в `waiting` не занимает номерную очередь: она в блоке «Ждут» и возвращается на сохранённое место после закрытия зависимости; `queue move` для неё даёт понятную ошибку.

Первые три позиции — зона следующих: баллы и пузыри её не переставляют, войти туда без ручного переноса может только огромный пузырь. Когда карточка уходит (сделана, отменена, вышла из ревью), карточки ниже поднимаются на шаг. Каждый демон добавляет пропущенный шаг: с одним демоном карточка поднимается через один уход, с двумя — через два.

Ручное понижение карточки (`queue move --bottom` или `--before` ниже) увеличивает счётчик «демон». В бэклоге он виден как `ID 👿 N` и замедляет подъём; ручной подъём работает как раньше. После ревью и приёмки карточка возвращается на своё место.

`take` создаёт ветку `card/UI-1` и worktree `.worktrees/developer`; `finish` проверяет `scope` и мержит ветку в `dev` (`--no-ff`), затем ставит `review` или `done`. Worktree самодостаточен: доска подтягивает submodule `tools/board`; если не удалось, ошибка называет путь и ручное действие, а `doctor` предупреждает. Дрейф указателя submodule чинится при взятии; конфликт `U` — понятная ошибка. Грязный только по `tools/board` основной worktree не блокирует `finish`; остальные файлы блокируют. Если `runReview.mode != none`, `finish` отправляет в review все карточки забега, включая `review_required=false`. Если plan требует нового файла, `card scope add` расширяет scope у карточки в работе; если нового поведения или acceptance — `block`/`ask`, затем `card amend` и повторное утверждение.

`ask` сам статус не меняет. Чтобы карточка ждала, `block UI-1 --as developer --question` (нужен открытый вопрос) или `block UI-1 --as developer --reason "внешнее событие"`; причины сочетаются. `unblock UI-1 --as developer` снимает только внешнее ожидание, ответ на последний вопрос — ожидание ответа. `ask UI-1 "вопрос" --as developer --block` — синоним `ask` + `block --question`. Ответ — `answer UI-1 "ответ"`.

## Ревью

`board review list --json` отдаёт пакет: карточки в `review` с spec, acceptance, plan, scope и **командой** `git diff <merge>^1 <merge>` — diff ревьюер выполняет через `board review shell git diff …`. `/spec-review` проверяет полноту spec до approve, `/review` — проход по пакету. Режим берётся из забега: `self` работает без субагента, `subagent` требует созданного `board-reviewer`; если агента нет — задайте модель ревьюера и обновите файлы.

```bash
board run note RUN-1 --text "ИТОГИ: покрытые карточки, вердикты, находки" --as developer
board review submit UI-1 --plan done --verdict done --note "итоги: RUN-1" --reviewer reviewer --as developer
board card ref add UI-1 --kind review --value RUN-1 --as developer --title "итоги прохода"
```

Ревьюер только читает: карточек не создаёт, в доску не пишет и возвращает итог текстом. Команды выше выполняет оркестратор. Обёртка `board review shell` разрешает только чтение git и доски по allow-list, внешний diff из `.git/config` отключён. Бюджет прохода: первый проход полный; повторный — только дельта (исправлены ли находки и нет ли регрессий от фикса), новых он не ищет. Critical чинится сразу и блокирует релиз; important чинится сразу же, но релиз не блокирует; other — сборник `review notes` в `deferred`. Код принимает не больше 7 находок за проход; больше — ошибка «разбей проход», а не молчаливое обрезание. Вердикт проверяет независимость: ревьюер не держатель и не прошлый держатель карточки; только в self-режиме забега держатель пишет собственный вердикт.

Перед релизом — пакетный проход по done-карточкам dev вне main:

```bash
board review package                       # состав: ID, заголовок, merge-коммит
board review package --since <ref>         # другая база вместо main
board review package --verdict done --reviewer reviewer --as developer --note "ИТОГИ: ..."
```

Проход пишется одной записью `review.package`: карточки, коммиты, вердикт, находки. Пакет собирает карточки, чьи коммиты ещё не покрыты проходом с `done`; `release` требует, чтобы все коммиты релиза были покрыты. Отказ владельца — `release --no-review --reason "..."` с событием `release.review_waived`.

Находка пакета — тоже карточка: в `findings.json` у неё обязательный `cardId` из состава пакета. Повтор уже открытой находки той же карточки (текст сравнивается без крайних и повторных пробелов) не создаёт вторую: severity поднимается до максимума. Закрытая находка дублем не считается — повтор заводит новую карточку как регрессию. Критическая находка ставит зависимость исходной карточки.

CLI субагентов не порождает — он готовит пакет и принимает вердикты. Субагент `board-reviewer` работает на default-варианте `reviewer.model`, не в Max; `self` использует модель основной сессии.

## Идеи

Идея — карточка группы `IDEA`: статус `deferred`, тег `idea`, без мержа, ревью и очереди.

```bash
board idea add "Тёмная тема" [--title "..."]
board idea list
board idea edit IDEA-1 --text "..." --title "..."
board idea drop IDEA-1
```

В бэклоге идеи идут отдельной таблицей «Идеи» в конце; в задачи, отложенные и готовые они не попадают. В плагине — `board_idea`.

Бэклог теперь только HTML: `board backlog` собирает его и копирует `Inter.ttf` рядом. В таблицах есть «№» — номер в активной очереди раздела (new/shaping/ready/approval), «Добавлена» — возраст карточки по шкале от «только что» до «2 года+» и маркер свежести: пять оттенков по перцентилю возраста среди открытых карточек раздела. Подпись возраста пересчитывается в браузере, а tooltip показывает точную фразу и «свежее X% открытых в разделе»; deferred/frozen входят в сравнение, done/cancelled — нет. В OpenCode файл открывается через `browser.tabs.open({ path })`. «Отложенные» свёрнуты в раскрывающийся список, причина в таблице — первая фраза до 90 символов, идеи — короткий заголовок без spec. Перед ID — маленькие маркеры: розовая точка — понадобится подтверждение, оранжевая — приёмка; расшифровка в блоке «Маркеры» внизу. Автообновление подтягивает новую версию через `fetch` и заменяет только содержимое, без перезагрузки страницы: прокрутка и открытые «Отложенные» сохраняются. Файл пересобирается после любой команды, меняющей доску, если автообновление включено; без изменений не перезаписывается. Флаг `card edit --needs-confirmation` и поле `needs_confirmation` в shape-файле заранее ставят маркер.

## Приёмка владельцем

Флаг `owner_acceptance` означает, что результат должен посмотреть владелец. Сданная карточка с флагом встаёт в статус `acceptance`; после код-ревью — тоже туда, а не в `done`. Релиз ждёт обе проверки: ревью и приёмку.

```bash
board acceptance rule add visual --include-tag ui --include-path "src/components/**" --exclude-tag no-acceptance
board acceptance rule list
board acceptance check CORE-1
board card accept CORE-1 --as owner [--note "..."]
board card accept CORE-1 --reject --reason "кнопка не та" --as owner
```

Правила живут в `acceptance.rules`: `include`/`exclude` по группам, тегам, навыкам и путям; общий `exclude` снимает приёмку. Проверка идёт по заявленному scope и фактическому diff на `finish`. Явный `--owner-acceptance` / `--no-owner-acceptance` сильнее правил. В бэклоге карточки приёмки — в группе «Ожидает приёмки» своего навыка; в `now` — счётчик и пометка «ТРЕБУЕТ ПРИЕМКИ».

## Настройки

Настройки лежат в `.board/settings.json` и не попадают в git. Мастер
запускается один раз при первом `init`; позже его можно вызвать вручную
командой `/setup` или `board setup`.

```bash
board setup --show                                  # текущие настройки
board setup --spec-review auto|none|self|subagent   # проверка spec
board setup --large-spec 6000                       # порог большого spec
board setup --max-spec 1500                         # порог для max-модели
board setup --run-review none|self|subagent|auto    # run review: plan + код
board setup --reviewer-model provider/model         # default-вариант ревьюера
board setup --backlog-path docs/board/BACKLOG.html  # путь HTML-бэклога
board setup --package-path app/package.json         # package.json проекта, если он вложенный
board setup --backlog-refresh 5                     # автообновление HTML, сек (0 — выкл.)
```

`specReview.mode=auto` (по умолчанию) выбирает субагента по длине spec:
для варианта `max` — порог `maxSpecChars` (1500), для `high` и остальных —
`largeSpecChars` (6000); ниже порога — self. `runReview.mode=none` по
умолчанию. `self` — модель
основной сессии; `subagent` — `reviewer.model` без `#variant`. Флаги
`run end --review/--no-review` перекрывают настройку на один забег.

`package.path` задаёт `package.json` проекта, если он лежит во вложенной папке; по умолчанию `package.json` в корне. `bump` обновляет версию и lock рядом с ним, а CHANGELOG берёт рядом или в корне. `release` сравнивает с тегом версию этого пакета, `doctor` предупреждает, если заданный путь не найден или версия не semver. Если в CHANGELOG есть `[Unreleased]`, его содержимое становится новой версией, а пустой раздел остаётся сверху.

Старые `--review-after-run`/`--no-review-after-run` остаются алиасами
`runReview.mode=subagent|none`.

## Границы продукта

Доска — **local-only**: одна машина, один владелец. База `.board/board.db` живёт локально и не шарится; `--as` называет реального исполнителя, а не аутентифицирует его; owner-действия требуют поручения, но запись поручения — декларация, а не доказательство. Ограничения ревьюера держатся на правах harness, а не на песочнице.

Чего здесь нет и не планируется: синхронизации базы между машинами, ролей и доступа для команды, сервера. Копию базы для доступа с другого ПК держите в приватном git-репозитории (`sync push/pull`) или в облачной папке; публичный репозиторий проекта для данных не годится.

Командный режим — общая база, аутентификация вместо `--as`, роли — отдельный проект.

## Релиз

`release` — команда владельца: проверяет, что в `dev` нет незавершённых карточек и открытых `critical`-находок, и мержит `dev` в `main` (`--no-ff`). Агент выпускает релиз по поручению: `--as developer --on-instruction "..."`.

Версия проекта — semver: major — ломающие изменения, minor — новые возможности, patch — исправления, документация и внутренние правки. `board bump patch|minor|major` обновляет `package.json`, lock и CHANGELOG; `release` требует версию новее последнего тега.

```bash
board bump minor
board release --as owner
board release --as owner --package developer   # только карточки навыков исполнителя
board release --as owner --package content     # или навык, если исполнителя с таким id нет
```

`--package` собирает временную ветку от `main`, переносит в неё только merge-коммиты выбранных карточек (`cherry-pick -m 1`) и мержит в `main`. Невыбранные изменения остаются в `dev`; `in_main` и тег отражают только пакет. При конфликте релиз откатывается, `main` не меняется. Гейты ревью и находок считаются по выбранному набору.

Заморозка — действие владельца или агента по поручению: `board card freeze UI-1 --reason "..."`. Если merge карточки уже в `dev`, он откатывается; карточка получает статус `frozen`, уходит из очереди, ревью и релиза и показывается отдельным списком «Замороженные» в бэклоге. `board card unfreeze UI-1` возвращает merge в `dev` и ставит карточку в очередь; при взятии в ветку вливается актуальный `dev`, конфликт разрешает агент. Отмена замороженной карточки не делает повторный revert. `board card rollback UI-1 --reason "..."` убирает влитый merge из `dev`, вливает `dev` в ветку карточки и возвращает её в работу — без `frozen` и без ручной возни с git.

## Продукты

В одном репозитории может быть несколько продуктов: приложение, сайт, мобильное. `dev` и `main` остаются общими, продукты — папки. Реестр `products.json` в корне (коммитится) хранит `id`, `path`, `versionFile`, `tagPrefix` и `deploy`.

```bash
board product add site --path site
board product add app --path apps/app --version-file apps/app/package.json --tag-prefix app-
board product list
board review package --path site
board release --product site --bump minor --as owner --on-instruction "выпускай сайт"
board deploy site --as owner --on-instruction "выкатывай сайт"
```

`release --product <id>` — команда владельца: создаёт короткую `release/<id>` от `main`, переносит только папку продукта из `dev` (включая удалённые в `dev` файлы), поднимает версию продукта и его CHANGELOG, коммитит `chore: release <id>-vX.Y.Z`, вливает ветку в `main`, ставит тег `<id>-vX.Y.Z`, удаляет ветку и вливает `main` обратно в `dev`. Другие продукты не попадают в `main`. Общий `release` без продукта работает как раньше; продуктовые теги не влияют на его `vX.Y.Z`.

`deploy <id>` — тоже команда владельца: берёт последний semver-тег продукта, проверяет, что он в истории `main`, и разворачивает временный checkout тега в системном temp. Команда `deploy` из `products.json` запускается через shell в папке продукта этого checkout; переменные окружения `BOARD_PRODUCT`, `BOARD_TAG`, `BOARD_VERSION`, `BOARD_ROOT` и `BOARD_PRODUCT_PATH` указывают на продукт и абсолютные пути. Рабочее дерево проекта не переключается, правки в нём на выкатку не влияют; успех и сбой пишутся в журнал, временный checkout и регистрация worktree удаляются. Остаток прерванного запуска снимается при следующем деплое; одновременно выкатывать один продукт нельзя.

Перед релизом продукта нужен пакет ревью по его папке: `board review package --path <path>` собирает карточки, чьи фактические изменения затрагивают папку. Карточки других продуктов релиз не блокируют.

## Доска

```bash
board now      # вкладка 0: задачи для меня
board now 0    # владельцу: подтверждения, owner-задачи ready/waiting, вопросы
board now 1    # задачи текущего --as: на руках, очередь, вероятные забеги
board now 2    # задачи других агентов
board now 3    # общая очередь
```

`now 0` — по умолчанию: подтверждения, owner-задачи в `ready`/`waiting` и открытые вопросы; имя исполнителя в строках не печатается. `now 1` показывает задачи текущего `--as` на руках и в очереди, а также три вероятных забега по тегам: «НОВОЕ», «УЛУЧШЕНИЕ», «ПОСЛЕ РЕВЬЮ». Запрос в забеге помечен `?`; каждая карточка — отдельная строка. `now 2` показывает только других агентов, без текущего и без забегов. `now 3` — общая очередь; отменённые и закрытые не попадают.

Теги — реестр: `board tag add|list|rename|remove`. На `card shape --tag` теги берутся из дизайна задачи, `card tag add|remove|list` меняют точечно; `card edit --tag` заменяет список, `--clear-tags` очищает. Находки ревью получают `review`, идеи — `idea`. Карточка без вариантного тега в вероятные забеги не попадает — `now 1` показывает счётчик «БЕЗ ТЕГА».

Запрос может входить в забег: `run start --cards` принимает его как `planned`, `run next` возвращает первым, `take` сначала переводит в разбор, а повторный `take` после spec — в работу с веткой и lease. Approve владельца для такого запроса не требуется; spec показывается, забег можно остановить. Цвета статусов, имён агентов и маркера `?` включаются только в живом терминале: в `--json`, пайпе и при `NO_COLOR` ANSI нет.

Фильтры `now 3`: `--group UI`, `--skill dev`, `--status ready,waiting`, `--mine`, `--phase request`, `--limit`, `--all`; в `now 1/2` — `--group` и `--skill`. Все команды принимают `--json`.

## Superpowers

Superpowers — локальная настройка пользователя, а не часть проекта. Проект не
коммитит `.opencode/opencode.json` и не задаёт путь к пакету; каждая машина
решает сама, включать ли его.

Остальные глобальные скиллы (`frontend-design`, `ui-ux-pro-max`, `unity-2022`)
продолжают работать.

## Решения и терминология

- `docs/board/decisions.md` — общий журнал решений и допущений; пишется командой `decision` и перезаписывается атомарно.
- `docs/board/terminology.md` — живой документ проекта: термины пишут все, читают все.
- `docs/board/board-terminology.md` — термины доски и команды владельца; генерируется из установленной версии доски, вручную не редактируется и обновляется при обновлении доски.

```bash
board decision add UI-1 "Используем VK API" --kind decision --as developer
board term add "забег" "сессия агента над 1–3 карточками" --as developer
```

## Git (вариант B)

- Ветки: `main` и `dev`. Карточка живёт в `card/<ID>` внутри worktree `.worktrees/<executor>`.
- `finish` мержит в `dev`; `release` — в `main`. Состояние `in_dev`/`in_main` читается из git.
- `card cancel` на влитой карточке создаёт revert-коммит; `card reopen` открывает новую попытку с новой веткой; `card freeze` убирает merge из `dev`, а `unfreeze` возвращает его и вливает актуальный `dev` в ветку; `card rollback` оставляет `dev` чистым, а работу возвращает в ветку и в статус «в работе».
- Карточки без мержа (`needs_merge=false`) git не трогают.
- `finish --no-merge` — аварийный путь для нестандартного мержа; проверки scope остаются.

## Команды

| Команда | Что делает |
|---|---|
| `init [каталог] [--yes] [--refresh] [--board-version <ref>] [--board-source <url>]` | скелет проекта, submodule `tools/board`, мастер настроек и обновление `.opencode` |
| `upgrade <ref>\|--latest [--allow-downgrade]` | переключить `tools/board` и перегенерировать `.opencode` |
| `adopt --check` | план обновления проекта: области, теги, профиль, приёмка, исполнители, бэклог и задачи; ничего не создаёт |
| `setup [--show\|--spec-review\|--max-spec\|--large-spec\|--run-review\|--reviewer-model]` | настройки доски |
| `executor add\|list\|edit\|remove` | исполнители и навыки |
| `card add\|list\|show\|edit` | карточки |
| `card shape\|spec-review\|submit\|approve\|amend\|reject\|verdict\|done\|cancel\|reopen` | жизненный цикл |
| `card step add\|done\|remove\|list` | шаги-чек-лист |
| `card ref add\|remove\|list` | ссылки и документы |
| `card dep add\|remove\|list` | зависимости |
| `queue move\|reorder\|skip` | порядок очереди и пропуск с причиной |
| `run start\|add\|drop\|next\|end\|release\|list` | забеги |
| `take\|finish\|block\|unblock\|touch` | выполнение |
| `ask\|answer` | вопросы владельцу |
| `decision add\|list\|supersede\|obsolete` | журнал решений |
| `term add\|list\|show` | терминология |
| `command list` | команды владельца из терминологии доски |
| `review list\|finding\|submit --plan done\|failed` | пакет и вердикты ревью |
| `release [--product <id>]` | слить `dev` в `main` или выпустить продукт |
| `product add\|list\|remove` | реестр продуктов |
| `backup [path]` | копия `.board/board.db` |
| `export [--format json\|md] [--out path]` | выгрузка карточек |
| `backlog [--out path.html] [--open]` | HTML-бэклог (сам перезагружается); --md — ошибка |
| `now [0\|1\|2\|3]` | терминальная доска |
| `doctor` | диагностика |

Коды выхода: `0` — успех, `1` — делать нечего, `2` — нужно решение владельца, `3` — ошибка.

## OpenCode

`init` создаёт скилл `board`, плагин с инструментами `board_now`, `board_setup`, `board_adopt`, `board_card`, `board_run`, `board_take`, `board_finish`, `board_block`, `board_unblock`, `board_ask`, `board_answer`, `board_review`, `board_decision`, `board_term`, `board_queue`, `board_product`, `board_touch`, `board_doctor`, `board_backup`, `board_release`, `board_bump`, `board_sync`, команды `/review`, `/spec-review`, `/setup` и read-only агентов `board-reviewer` и `auditor` (если задан `reviewer.model`). `board_card` умеет теги, фильтры списка и `show --events`; `board_setup` принимает `model_variant`/`session_model` вместе с `profile`. Ревьюер и аудитор ходят в git и доску только через `board review shell …` с allow-list команд и опций; внешний diff отключён, а итог они возвращают текстом — `run note`, вердикт и ссылку пишет оркестратор. `setup` и `init --refresh` перегенерируют обоих агентов; `.opencode/agents` локальны и в git не попадают. Остальные файлы исполнителей-агентов настраиваются руками в `.opencode/agents/<id>.md`. Плагин не содержит логики: он вызывает `board … --json`, отдаёт записи компактно (`id`, `status`, `branch`, `position`; списки и `now` — строками) и передаёт модели сессии `BOARD_MODEL_VARIANT`/`BOARD_SESSION_MODEL`.
