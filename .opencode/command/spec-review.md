---
description: Проверка полноты spec карточки
subagent: false
---

Проверь spec карточки $1. Не редактируй код.

1. Прочитай `board card show $1 --json` и возьми `specReview.mode`.
2. `none` — скажи, что проверка не требуется. Submit этой командой не делай: карточка идёт обычным путём.
3. `self` — проверь сам: problem/why, результат, критерии приёмки, non-goals,
   ограничения, зависимости, риски и возможность написать plan.
4. `subagent` — проверь `.opencode/agents/board-reviewer.md`. Если файла нет — остановись и скажи: «board-reviewer не создан: задай reviewer.model в setup и выполни init --refresh». Если есть — запусти `board-reviewer` и передай ему карточку, spec и acceptance; он только читает через `board review shell` и возвращает текст.
5. Если spec неполный, сначала дополни его из контекста проекта, затем задай
   вопрос владельцу (`ask`/`block`) и запиши `--verdict reopen`.
6. Запиши результат: `board card spec-review $1 --as <ревьюер> --mode self|subagent --verdict done|reopen --note "..."`.
7. При вердикте `done` проверь `needs_confirmation` и открытые вопросы в `discussion`. Если решений владельца нет и вопросов нет — отправь `board card submit $1 --as <исполнитель> --no-decisions`: карточка сразу в очередь. Если решения или вопросы есть — `board card submit $1 --as <исполнитель>` на утверждение. При `reopen` submit не делай.
8. При обычном submit владелец утверждает spec через `board card approve $1`; при `--no-decisions` approve не нужен.
